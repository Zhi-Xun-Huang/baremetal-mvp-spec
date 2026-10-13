import { describe, it, expect } from 'vitest'
import { createProvider } from '../../src/data/provider'
import { formatTime, freshness, redactSyntheticLog, formatCapacity } from '../../src/domain/format'
import { dimensions, jobStates } from '../../src/domain/models'
import { assets } from '../../src/data/records'
describe('foundation projection provider (UI-only)', () => {
  it('has exactly eight read functions and immutable returned records', async () => {
    const p = createProvider()
    expect(Object.keys(p)).toHaveLength(8)
    const r = await p.listAssets()
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.data.items).toHaveLength(3)
    expect(Object.isFrozen(r.data.items[0]?.states)).toBe(true)
    expect(Object.isFrozen(assets)).toBe(true)
    expect(Object.isFrozen(assets[0]?.states)).toBe(true)
    expect(r.data.items[0]?.asset_id).not.toBe(r.data.items[0]?.node_id)
    expect(Object.keys(r.data.items[0]?.states ?? {})).toEqual(dimensions)
  })
  it('filters locations and cursor is exclusive', async () => {
    const p = createProvider()
    const r = await p.listAssets({ location: 'LAB-A', limit: 1 })
    if (!r.ok) throw Error('expected success')
    const n = await p.listAssets({ location: 'LAB-A', limit: 1, after: r.data.next_after })
    expect(n.ok && n.data.items[0]?.asset_id).toBe('syn-asset-002')
    expect(n.ok && n.data.next_after).toBe(null)
    expect(await p.listAssets({ after: 'foreign-cursor' })).toMatchObject({ ok: false, kind: 'invalid-cursor' })
    expect(await p.listAssets({ location: 'LAB-B', after: r.data.next_after })).toMatchObject({ ok: false, kind: 'invalid-cursor' })
  })
  it.each(['denied', 'scope-unknown', 'read-error'] as const)('guards every read for %s without detail', async scenario => {
    const p = createProvider(scenario)
    const all = await Promise.all([p.listAssets(), p.getNode('syn-node-101'), p.getEligibility('syn-node-101'), p.getInventory('syn-node-101'), p.listImages(), p.listTemplateVersions(), p.getJob('syn-job-failed'), p.getJobEvents('syn-job-failed')])
    for (const result of all) { expect(result).toMatchObject({ ok: false, kind: scenario }); expect(JSON.stringify(result)).not.toContain('syn-node-101'); expect(result).not.toHaveProperty('data') }
  })
  it('missing nodes and bindings are not guessed from asset ID', async () => {
    expect(await createProvider().getNode('syn-asset-001')).toMatchObject({ ok: false, kind: 'not-found' })
    expect(await createProvider().getJobEvents('unknown-job')).toMatchObject({ ok: false, kind: 'not-found' })
  })
  it('keeps original failed after reading successful linked recovery', async () => {
    const p = createProvider()
    expect(await p.getJob('syn-job-recovery')).toMatchObject({ ok: true, data: { job_state: 'succeeded', linked_original_job_id: 'syn-job-failed' } })
    expect(await p.getJob('syn-job-failed')).toMatchObject({ ok: true, data: { original_result: 'failed', job_state: 'failed' } })
  })
  it('unknown snapshots preserve fence and never fake percentage', async () => {
    const r = await createProvider('awaiting-operator').getJob('syn-job-unknown')
    expect(r).toMatchObject({ ok: true, data: { job_state: 'awaiting_operator', outcome: 'unknown', fence: 'held', steps: [{ measured_percent: null }] } })
    expect(jobStates).not.toContain('pending')
  })
  it('filters the projected state, not the previous snapshot state', async () => {
    const r = await createProvider('awaiting-operator').listAssets({ state: 'awaiting_operator' })
    expect(r.ok && r.data.items.map(a => a.asset_id)).toEqual(['syn-asset-002'])
  })
  it('unresolved bindings are explicit and never guessed', async () => {
    const p = createProvider('unresolved-binding')
    const r = await p.listAssets()
    if (!r.ok) throw Error('expected assets')
    expect(r.data.items[0]?.node_id).toBe('syn-unresolved-node')
    expect(await p.getNode('syn-unresolved-node')).toMatchObject({ ok: false, kind: 'not-found' })
  })
  it('active, RAID waiting and required unknown are not ready', async () => {
    expect(await createProvider().getNode('syn-node-102')).toMatchObject({ ok: true, data: { workload_ready: false, overall_readiness: 'validating', checks: [{ result: 'unknown', waiting: true, required: true, reason_code: 'STORAGE_SYNC_PENDING' }] } })
  })
  it('eligibility allowed never enables execution', async () => {
    const r = await createProvider().getEligibility('syn-node-101')
    expect(r).toMatchObject({ ok: true, data: { ui_execution_enabled: false } })
    expect(r.ok && r.data.operations.some(o => o.allowed)).toBe(true)
  })
  it('sorts event_seq, redacts logs before returning, exclusive cursor', async () => {
    const p = createProvider()
    const first = await p.getJobEvents('syn-job-failed')
    if (!first.ok) throw Error('expected events')
    expect(first.data.items[0]?.event_seq).toBe(1)
    const next = await p.getJobEvents('syn-job-failed', first.data.next_after)
    expect(next.ok && next.data.items[0]?.event_seq).toBe(2)
    expect(JSON.stringify(next)).not.toContain('SYNTHETIC_SECRET_DEMO_TOKEN')
    expect(JSON.stringify(next)).toContain('[REDACTED]')
    expect(JSON.stringify(next)).toContain('<script>')
    expect(await p.getJobEvents('syn-job-failed', 99)).toMatchObject({ ok: false, kind: 'invalid-cursor' })
  })
  it('image renaming cannot change content identity, profile remains unresolved', async () => {
    const normal = await createProvider().listImages()
    const renamed = await createProvider('renamed-image').listImages()
    if (!normal.ok || !renamed.ok) throw Error('expected images')
    expect(normal.data.items).toHaveLength(4)
    expect(normal.data.items.map(i => [i.uuid, i.version, i.digest])).toEqual(renamed.data.items.map(i => [i.uuid, i.version, i.digest]))
    expect(normal.data.items[0]?.name).not.toBe(renamed.data.items[0]?.name)
    expect(await createProvider().listTemplateVersions()).toMatchObject({ ok: true, data: { items: [{ profile_publication: null }, { profile_publication: null }] } })
  })
  it('empty and delayed loading are deterministic', async () => {
    expect(await createProvider('empty').listAssets()).toMatchObject({ ok: true, data: { items: [] } })
    expect((await createProvider('loading', 1).listAssets()).ok).toBe(true)
  })
  it('unknown timestamps are not fresh, stale reference clock is fixed', async () => {
    const missing = await createProvider('missing-time').getNode('syn-node-101')
    if (!missing.ok) throw Error('expected node')
    expect(freshness(missing.data.states.power_observation)).toBe('unknown')
    const old = await createProvider('stale').getNode('syn-node-101')
    if (!old.ok) throw Error('expected node')
    expect(freshness(old.data.states.power_observation)).toBe('stale')
    expect(freshness(old.data.states.health)).toBe('unknown')
    expect(formatTime(null)).toContain('unknown')
    expect(formatTime('invalid')).toContain('unknown')
    expect(formatTime('2026-10-13T02:00:00Z')).toContain('Asia/Taipei')
  })
  it('bounded format and synthetic-only masking', () => {
    expect(formatCapacity(1024 ** 3)).toBe('1.0 GiB')
    expect(formatCapacity(-1)).toBe('unknown')
    expect(redactSyntheticLog('SYNTHETIC_SECRET_TEST_1')).toBe('[REDACTED]')
  })
})
