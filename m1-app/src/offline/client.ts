import { ref } from 'vue'
import type { OfflineActor, OfflineDashboard, Eligibility, PlanInput, SimApproval, SimDetails, SimImage, SimJob, SimNode, SimPlan, SimTemplate, CrashCase, CrashRun } from './types'
export const offlineActor = ref<OfflineActor>('operator')
let nonce: string | null = null
const prefix = '/offline-api/v1'
export class OfflineApiError extends Error {}
async function request<T>(path: string, input?: unknown, key?: string): Promise<T> {
  const headers: Record<string, string> = { 'x-offline-actor': offlineActor.value }
  if (input !== undefined) {
    if (!nonce) throw new OfflineApiError('離線 API 未連線；請先按重新連線。')
    headers['content-type'] = 'application/json'; headers['x-offline-nonce'] = nonce
    if (key) headers['idempotency-key'] = key
  }
  let response: Response
  try { response = await fetch(prefix + path, { method: input === undefined ? 'GET' : 'POST', headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(10_000) }) }
  catch { throw new OfflineApiError('離線 API 無法連線／結果未知；不自動重送。確認 pnpm offline 已啟動，再重新讀取任務。') }
  let data: unknown
  try { data = await response.json() } catch { throw new OfflineApiError('離線 API 回覆不是 JSON；請使用 pnpm offline 啟動，不是只有 pnpm dev。') }
  if (!response.ok) throw new OfflineApiError((data as { error?: string }).error ?? 'OFFLINE_API_ERROR')
  return data as T
}
export const offlineApi = {
  async connect() { const session = await request<{ nonce: string; mode: string }>('/session'); if (session.mode !== 'OFFLINE_SIMULATOR_ONLY') throw new OfflineApiError('非離線服務，拒絕使用'); nonce = session.nonce },
  dashboard: () => request<OfflineDashboard>('/dashboard'),
  crashCases: () => request<CrashCase[]>('/crash-lab/cases'),
  crashRuns: () => request<CrashRun[]>('/crash-lab/runs'),
  runCrashCase: (case_id: string) => request<CrashRun>('/crash-lab/runs', { case_id }),
  eligibility: (nodeId: string) => request<Eligibility[]>('/nodes/' + encodeURIComponent(nodeId) + '/eligibility'),
  details: (jobId: string) => request<SimDetails>('/jobs/' + encodeURIComponent(jobId)),
  register: (name: string) => request<SimNode>('/nodes', { name }),
  observe: (nodeId: string) => request<SimNode>('/nodes/' + nodeId + '/observe', {}),
  addImage: (name: string, purpose: string) => request<SimImage>('/images', { name, purpose }),
  draft: (kind: string, content: Record<string, unknown>, base_id?: string) => request<SimTemplate>('/template-drafts', { kind, content, ...(base_id ? { base_id } : {}) }),
  editDraft: (draft: SimTemplate, content: Record<string, unknown>) => request<SimTemplate>('/template-drafts/' + draft.id + '/edit', { content, revision: draft.revision }),
  publish: (draft: SimTemplate) => request<SimTemplate>('/template-drafts/' + draft.id + '/publish', { digest: draft.digest }),
  retire: (templateId: string) => request<SimTemplate>('/templates/' + templateId + '/retire', {}),
  plan: (input: PlanInput) => request<SimPlan>('/plans', input),
  approve: (plan: SimPlan) => request<SimApproval>('/plans/' + plan.id + '/approve', { digest: plan.digest }),
  submit: (plan: SimPlan, approval: SimApproval, key: string) => request<SimJob>('/jobs', { plan_id: plan.id, approval_id: approval.id }, key),
  advance: (jobId: string) => request<SimJob>('/jobs/' + jobId + '/advance', {}),
  stop: (jobId: string) => request<SimJob>('/jobs/' + jobId + '/stop-after-current-step', {}),
  reconcile: (jobId: string) => request<SimJob>('/jobs/' + jobId + '/reconcile', {}),
  recoveryPlan: (jobId: string, refs: Pick<PlanInput, 'image_id' | 'template_ids'>) => request<SimPlan>('/jobs/' + jobId + '/recovery-plans', { ...refs, fault: 'success' }),
}
