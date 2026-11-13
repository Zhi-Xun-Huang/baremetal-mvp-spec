import { ref } from 'vue'
import type { BatchAssetList, BatchRackInput, BatchList, BatchView, BatchInput, BatchChildAction } from './types'
import type { RecipeList, RecipeDraft, RecipeDraftInput, RecipeDraftEdit, RecipeVersion } from './types'
import type { DeploymentInput, DeploymentList, DeploymentView, DeploymentRecoveryFault, NotificationSinkMode } from './types'
import type { OfflineActor, OfflineDashboard, Eligibility, PlanInput, SimApproval, SimDetails, SimImage, SimJob, SimNode, SimPlan, SimTemplate, CrashCase, CrashRun } from './types'
export const offlineActor = ref<OfflineActor>('operator')
let nonce: string | null = null
const prefix = '/offline-api/v1'
export class OfflineApiError extends Error {}
export async function request<T>(path: string, input?: unknown, key?: string): Promise<T> {
  const headers: Record<string, string> = { 'x-offline-actor': offlineActor.value }
  if (input !== undefined) {
    if (!nonce) throw new OfflineApiError('平台未連線；請先按重新連線。')
    headers['content-type'] = 'application/json'; headers['x-offline-nonce'] = nonce
    if (key) headers['idempotency-key'] = key
  }
  let response: Response
  try { response = await fetch(prefix + path, { method: input === undefined ? 'GET' : 'POST', headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal: AbortSignal.timeout(10_000) }) }
  catch { throw new OfflineApiError('平台無法連線／結果未知；不自動重送。請重新連線，再重新讀取任務。') }
  let data: unknown
  try { data = await response.json() } catch { throw new OfflineApiError('平台回覆格式異常；請確認平台連線，再按重新連線。') }
  if (!response.ok) {
    const code = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : 'OFFLINE_API_ERROR'
    throw new OfflineApiError(code)
  }
  return data as T
}
export const offlineApi = {
  batchAssets: () => request<BatchAssetList>('/batch-assets'),
  registerBatchRack: (input: BatchRackInput, key: string) => request<BatchAssetList>('/batch-assets', input, key),
  batches: () => request<BatchList>('/batches'),
  batch: (id: string) => request<BatchView>('/batches/' + encodeURIComponent(id)),
  createBatch: (input: BatchInput, key: string) => request<BatchView>('/batches', input, key),
  approveBatch: (id: string, digest: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/approve', { digest }),
  releaseBatch: (id: string, digest: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/release', { digest }),
  prepareBatch: (id: string, key: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/prepare', {}, key),
  approveBatchWave: (id: string, wave_id: string, digest: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/approve-wave', { wave_id, digest }),
  runBatch: (id: string, wave_id: string, digest: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/run', { wave_id, digest }),
  stopBatch: (id: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/stop', {}),
  supersedeBatchWave: (id: string, wave_id: string, digest: string) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/supersede-wave', { wave_id, digest }),
  batchChildAction: (id: string, input: BatchChildAction) => request<BatchView>('/batches/' + encodeURIComponent(id) + '/child-action', input),
  recipes: () => request<RecipeList>('/recipes'),
  recipeDraft: (id: string) => request<RecipeDraft>('/recipe-drafts/' + encodeURIComponent(id)),
  createRecipeDraft: (input: RecipeDraftInput, key: string) => request<RecipeDraft>('/recipe-drafts', input, key),
  editRecipeDraft: (id: string, input: RecipeDraftEdit) => request<RecipeDraft>('/recipe-drafts/' + encodeURIComponent(id) + '/edit', input),
  publishRecipeDraft: (id: string, input: { digest: string; revision: number }) => request<RecipeVersion>('/recipe-drafts/' + encodeURIComponent(id) + '/publish', input),
  retireRecipe: (id: string) => request<RecipeVersion>('/recipes/' + encodeURIComponent(id) + '/retire', {}),
  deployments: () => request<DeploymentList>('/deployments'),
  deployment: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id)),
  createDeployment: (input: DeploymentInput, key: string) => request<DeploymentView>('/deployments', input, key),
  prepareDeployment: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/prepare', {}),
  approveDeployment: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/approve', {}),
  runDeployment: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/run', {}),
  stopDeployment: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/stop', {}),
  prepareDeploymentRecovery: (id: string, fault: DeploymentRecoveryFault) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/prepare-recovery', { fault }),
  approveDeploymentRecovery: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/approve-recovery', {}),
  runDeploymentRecovery: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/run-recovery', {}),
  retryDeploymentAcceptance: (id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/retry-acceptance', {}),
  sendDeploymentAlert: (id: string, alert_id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/send-alert', { alert_id }),
  reconcileDeploymentAlert: (id: string, alert_id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/reconcile-alert', { alert_id }),
  acknowledgeDeploymentAlert: (id: string, alert_id: string) => request<DeploymentView>('/deployments/' + encodeURIComponent(id) + '/ack-alert', { alert_id }),
  setNotificationSink: (mode: NotificationSinkMode) => request<{ mode: NotificationSinkMode }>('/notification-sink', { mode }),
  async connect() { const session = await request<{ nonce: string; mode: string }>('/session'); if (session.mode !== 'OFFLINE_SIMULATOR_ONLY') throw new OfflineApiError('平台服務模式不符，拒絕連線'); nonce = session.nonce },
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
