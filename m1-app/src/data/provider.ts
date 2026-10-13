import type { DeepReadonly, Result, ReadonlyProvider, Scenario, ListQuery, Page, StateVector, Observation } from '../domain/models'
import * as synthetic from './records'
import * as snapshot from './localSnapshot'
import type { Dataset } from '../domain/models'
import { redactSyntheticLog } from '../domain/format'
function freeze<T>(value: T): DeepReadonly<T> {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value) }
  return value as DeepReadonly<T>
}
function ok<T>(data: T): Result<T> { return { ok: true, data: freeze(structuredClone(data)) } }
function fail(kind: 'not-found' | 'denied' | 'scope-unknown' | 'read-error' | 'invalid-cursor'): Extract<Result<never>, { ok: false }> {
  return { ok: false, kind, message: kind === 'not-found' ? '沒有可顯示的資料。' : kind === 'invalid-cursor' ? '合成 cursor 不適用／有缺口；請從清單起點讀取。' : kind === 'read-error' ? '合成資料讀取失敗。' : '無法確認讀取範圍；不提供明細。（模擬，非正式 RBAC）' }
}
export function createProvider(scenario: Scenario = 'normal', delayMs = scenario === 'loading' ? 1500 : 0, dataset: Dataset = 'synthetic'): ReadonlyProvider {
  const { assets, nodes, inventories, images, templates, jobs, events } = dataset === 'snapshot' ? snapshot : synthetic
  function projectObservation(original: Observation): Observation {
    const item = { ...original }
    if (dataset === 'synthetic' && scenario === 'stale' && item.source_observed_at !== null) { item.stale = true; item.source_observed_at = '2026-10-12T00:00:00Z' }
    if (dataset === 'synthetic' && scenario === 'missing-time') item.source_observed_at = null
    return item
  }
  function projectStates(original: StateVector): StateVector {
    const states = structuredClone(original)
    for (const key of Object.keys(states) as (keyof StateVector)[]) states[key] = projectObservation(states[key])
    if (scenario === 'awaiting-operator' && states.job_state.raw === 'reconciling') states.job_state.raw = states.job_state.normalized = 'awaiting_operator'
    return states
  }
  async function read<T>(compute: () => Result<T>): Promise<Result<T>> {
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    // Guard before lookup/projection; no detail or identifiers in the error result.
    if (scenario === 'denied' || scenario === 'scope-unknown' || scenario === 'read-error') return fail(scenario)
    return compute()
  }
  function page<T>(items: T[], query: ListQuery = {}, namespace = 'list'): Result<Page<T>> {
    const limit = query.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail('read-error')
    // Local query/scenario namespace only; not cryptographic scope authorization.
    const fingerprint = JSON.stringify([dataset === 'snapshot' ? 'snapshot:' + namespace : namespace, scenario, query.location ?? '', query.state ?? '', query.needsAttention ?? false])
    let hash = 2166136261
    for (const char of fingerprint) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0
    const prefix = 'syn-cursor-' + hash.toString(16) + '-'
    const suffix = query.after?.startsWith(prefix) ? query.after.slice(prefix.length) : null
    const offset = query.after ? suffix && /^\d+$/.test(suffix) ? Number(suffix) : NaN : 0
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) return fail('invalid-cursor')
    const list = scenario === 'empty' ? [] : items
    return ok({ items: list.slice(offset, offset + limit), next_after: offset + limit < list.length ? prefix + (offset + limit) : null })
  }
  return Object.freeze({
    listAssets: (query: ListQuery = {}) => read(() => page(assets.map(a => ({ ...a, node_id: scenario === 'unresolved-binding' && a.asset_id === 'syn-asset-001' ? 'syn-unresolved-node' : a.node_id, states: projectStates(a.states) })).filter(a => (!query.location || a.location.includes(query.location)) && (!query.state || Object.values(a.states).some(s => s.raw === query.state)) && (!query.needsAttention || a.needsAttention)), query, 'assets')),
    getNode: (nodeId: string) => read(() => {
      const node = nodes.find(n => n.node_id === nodeId)
      if (!node) return fail('not-found')
      const power_sources = node.power_sources.map(projectObservation)
      const projectFields = (fields: typeof node.hardware_fields) => fields.map(field => ({ ...field, observation: projectObservation(field.observation) }))
      return ok({ ...node, states: projectStates(node.states), power_sources, hardware_fields: projectFields(node.hardware_fields), network_fields: projectFields(node.network_fields) })
    }),
    getEligibility: (nodeId: string) => read(() => nodes.some(n => n.node_id === nodeId) ? ok({ node_id: nodeId, operations: [{ operation_id: 'power_on', allowed: false, reason: 'CAPABILITY_UNVERIFIED／shared-domain unverified' }, { operation_id: 'inventory_inspect', allowed: dataset === 'synthetic', reason: dataset === 'snapshot' ? '歷史快照不授權實機盤點' : '合成 eligibility 提示；Mock 仍禁止執行' }], ui_execution_enabled: false as const }) : fail('not-found')),
    getInventory: (nodeId: string) => read(() => { const item = inventories.find(i => i.node_id === nodeId); return item ? ok({ ...item, fields: item.fields.map(field => ({ ...field, observation: projectObservation(field.observation) })) }) : fail('not-found') }),
    listImages: (query: ListQuery = {}) => read(() => page(images.map(i => scenario === 'renamed-image' ? { ...i, name: i.name + '（展示改名）' } : i), query, 'images')),
    listTemplateVersions: (query: ListQuery = {}) => read(() => page(templates, query, 'templates')),
    getJob: (jobId: string) => read(() => { const job = jobs.find(j => j.job_id === jobId); return job ? ok({ ...job, job_state: scenario === 'awaiting-operator' && job.job_state === 'reconciling' ? 'awaiting_operator' as const : job.job_state }) : fail('not-found') }),
    getJobEvents: (jobId: string, cursor: number | null = null) => read(() => {
      if (!jobs.some(j => j.job_id === jobId)) return fail('not-found')
      const ordered = events.filter(e => e.job_id === jobId).sort((a, b) => a.event_seq - b.event_seq)
      const index = cursor === null ? -1 : ordered.findIndex(e => e.event_seq === cursor)
      if (cursor !== null && (!Number.isSafeInteger(cursor) || index < 0)) return fail('invalid-cursor')
      const batch = ordered.slice(index + 1, index + 2).map(e => ({ ...e, message: redactSyntheticLog(e.message) }))
      return ok({ items: scenario === 'empty' ? [] : batch, next_after: scenario !== 'empty' && index + 2 < ordered.length ? batch[0]?.event_seq ?? null : null })
    }),
  })
}
