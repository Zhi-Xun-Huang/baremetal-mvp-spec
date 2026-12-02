import type { ActionId, ActionPlan, Acceptance, AssetMetadata, BatchApproveRequest, BatchApproveResponse, BatchApprovePlanRequest, BatchApprovePlanResponse, BatchApprovePreflightRequest, BatchApprovePreflightResponse, BatchAcceptPreflightRequest, BatchAcceptPreflightResponse, BatchAcceptRequest, BatchAcceptResponse, BatchAutoDeployConfirmRequest, BatchAutoDeployConfirmResponse, BatchAutoDeployPlanResponse, BatchAutoDeployPreflightResponse, BatchAutoDeployRequest, BatchAutoDeployStatus, BatchCloseRequest, BatchConfirmRequest, BatchConfirmResponse, BatchCyclePreflightRequest, BatchCyclePreflightResponse, BatchCycleRequest, BatchCycleResponse, BatchDeployBatch, BatchErasePlanRequest, BatchErasePlanResponse, BatchErasePreflightRequest, BatchErasePreflightResponse, BatchInspectPlanRequest, BatchInspectPlanResponse, BatchInspectPreflightRequest, BatchInspectPreflightResponse, BatchIpPlanRequest, BatchIpPlanResponse, BatchIpPreflightRequest, BatchIpPreflightResponse, BatchListResponse, BatchPlanRequest, BatchPlanResponse, BatchPreflightRequest, BatchPreflightResponse, BatchPreparePlanRequest, BatchPreparePlanResponse, BatchPreparePreflightRequest, BatchPreparePreflightResponse, BatchReadyPlanRequest, BatchReadyPlanResponse, BatchReadyPreflightRequest, BatchReadyPreflightResponse, BatchRecyclePlanRequest, BatchRecyclePlanResponse, BatchRecyclePreflightRequest, BatchRecyclePreflightResponse, ConfigDriveDocument, DemoState, PowerTarget, StorageMode, StorageTarget } from '../contracts/demo-api'
import type { BatchConfigDriveTemplate, BatchConfigDriveTemplateList, BatchConfigDriveTemplateSummary } from '../contracts/demo-api'
import type { KvmRetentionStatus, KvmSessionTicket } from '../contracts/demo-api'

export type GlanceApprovalStatus = 'builtin' | 'approved' | 'revoked' | 'none'

export interface GlanceIssue {
  code: string
  message: string
}

export interface GlanceImageItem {
  id: string
  name: string
  status: string
  diskFormat: string | null
  containerFormat: string | null
  sizeBytes: number | null
  sha512: string | null
  osDistro: string | null
  rootfsUuid: string | null
  architecture: string | null
  createdAt: string | null
  approval: GlanceApprovalStatus
  eligible: boolean
  reasons: GlanceIssue[]
  warnings: GlanceIssue[]
}

export interface GlanceImageListResponse {
  images: GlanceImageItem[]
}

export interface ApproveGlanceImageRequest {
  imageId: string
  distro: string
  variant: string
  raid1: boolean
}

export interface DeploySubnetPool {
  start: string
  end: string
}

export interface DeploySubnetInfo {
  id: string
  name: string
  cidr: string
  gatewayIp: string | null
  dnsNameservers: string[]
  ipVersion: number
  allocationPools: DeploySubnetPool[]
  isPrimary?: boolean
}

export interface DeploySubnetUsage {
  poolSize: number
  used: number
  free: number
}

export interface DeploySubnetSummary {
  id: string
  name: string
  cidr: string
  netmask: string
  gatewayIp: string | null
  dnsNameservers: string[]
  ipVersion: number
  allocationPools: DeploySubnetPool[]
  usage: DeploySubnetUsage
  machineCount: number
  portCount: number
  isPrimary: boolean
  deletable: boolean
  deleteBlockReason: string | null
}

export interface DeploySubnetPortMachine {
  nodeUuid: string
  nodeName: string
}

export interface DeploySubnetPort {
  ip: string
  subnetId?: string
  portId: string
  deviceOwner: string
  deviceId: string
  name: string
  status: string
  machine: DeploySubnetPortMachine | null
  inPool: boolean
  deletable?: boolean
  deleteBlockReason?: string | null
}

export interface DeploySubnetMachine {
  nodeUuid: string
  nodeName: string
  deployIp: string | null
  subnetId?: string
  inSelectedSubnet?: boolean
  bmcAddress: string | null
  deployIpInPool: boolean
}

export type DeploySubnetConfigDriveSource = 'database' | 'environment'

export interface DeploySubnetConfigDrive {
  gateway: string | null
  dns: string[]
  netmask: string | null
  source: DeploySubnetConfigDriveSource
}

export interface DeploySubnetResponse {
  primarySubnetId?: string
  subnets?: DeploySubnetSummary[]
  subnet: DeploySubnetInfo
  poolsDigest: string
  usage: DeploySubnetUsage
  ports: DeploySubnetPort[]
  machines: DeploySubnetMachine[]
  configDrive?: DeploySubnetConfigDrive | null
  warnings?: DeploySubnetPoolIssue[]
}

export interface DeploySubnetPoolsRequest {
  subnetId?: string
  name?: string
  pools: DeploySubnetPool[]
  gatewayIp?: string | null
  dnsNameservers?: string[]
  expectedPoolsDigest: string
  confirmed: true
  // T199: sent (true) only when the preview warned USED_IP_OUTSIDE_RANGE and
  // the operator ticked the outside-range acknowledgement.
  acknowledgeOutsideRange?: true
}

export interface DeploySubnetCreateRequest {
  name: string
  cidr: string
  pools: DeploySubnetPool[]
  gatewayIp?: string | null
  dnsNameservers?: string[]
  confirmed?: boolean
  // T199: same rule as the pools update request.
  acknowledgeOutsideRange?: true
}

export interface DeploySubnetCreateResult {
  ok: boolean
  errors: DeploySubnetPoolIssue[]
  warnings: DeploySubnetPoolIssue[]
  subnet?: DeploySubnetInfo
  netmask?: string
  usage: DeploySubnetUsage
  poolsDigest?: string
  // T199: true when the create preview warns USED_IP_OUTSIDE_RANGE.
  requiresOutsideAck?: boolean
}

export interface DeploySubnetDeleteRequest {
  expectedCidr: string
  confirmed: true
}

export interface DeploySubnetDeleteResult {
  ok: boolean
  errors: DeploySubnetPoolIssue[]
  warnings: DeploySubnetPoolIssue[]
}

export interface DeploySubnetPoolIssue {
  code: string
  message: string
  ips?: string[]
  // T199: USED_IP_OUTSIDE_RANGE carries the affected machine per IP.
  machines?: Array<{ ip: string; nodeName: string | null }>
}

// T199: the OUTSIDE_RANGE warning row, unpacked for display.
export interface DeploySubnetOutsideRangeRow {
  ip: string
  nodeName: string | null
}

export interface DeploySubnetPreviewSnapshot {
  name?: string
  pools: DeploySubnetPool[]
  gatewayIp?: string | null
  dnsNameservers?: string[]
}

export type DeploySubnetBeforeAfter = DeploySubnetPool[] | DeploySubnetPreviewSnapshot

export interface DeploySubnetPreviewSettings {
  name?: string
  gatewayIp: string | null
  dnsNameservers: string[]
}

export interface DeploySubnetSystemIps {
  dhcp: string
  metadata: string
}

export interface DeploySubnetPoolsPreviewResponse {
  ok: boolean
  errors: DeploySubnetPoolIssue[]
  warnings: DeploySubnetPoolIssue[]
  before: DeploySubnetBeforeAfter
  after: DeploySubnetBeforeAfter
  beforeSettings?: DeploySubnetPreviewSettings
  afterSettings?: DeploySubnetPreviewSettings
  // T188 system-port pinning: operator ranges after the edit and the two
  // reserved system-port IPs (server-computed; optional until the backend lands).
  afterOperatorPools?: DeploySubnetPool[]
  systemIps?: DeploySubnetSystemIps | null
  // T199: true when the preview warns USED_IP_OUTSIDE_RANGE; the submit must
  // then carry acknowledgeOutsideRange: true.
  requiresOutsideAck?: boolean
  usage: DeploySubnetUsage
}

export interface DeploySubnetPoolsApplyResponse extends DeploySubnetPoolsPreviewResponse {
  poolsDigest?: string
}

export interface DeploySubnetPortDeleteRequest {
  expectedIp: string
  subnetId?: string
  confirmed: true
}

export interface DeploySubnetPortDeleteResponse {
  ok: boolean
  errors: DeploySubnetPoolIssue[]
  warnings: DeploySubnetPoolIssue[]
}

export class DeploySubnetApiError extends Error {
  status: number
  code?: string
  issues?: DeploySubnetPoolIssue[]

  constructor(message: string, status: number, code?: string, issues?: DeploySubnetPoolIssue[]) {
    super(message)
    this.name = 'DeploySubnetApiError'
    this.status = status
    this.code = code
    this.issues = issues
  }
}

const templatePath = '/batch-deploy/templates'
let csrf = ''
let selectedNode = ''
let selectionRevision = 0
export function operationId() {
  const bytes=crypto.getRandomValues(new Uint8Array(16))
  bytes[6]=(bytes[6]!&15)|64;bytes[8]=(bytes[8]!&63)|128
  const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}
// CSRF + selected-node headers for callers that need the raw Response (e.g. KVM status codes).
export function demoHeaders(): Record<string,string> { return { 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf,...(selectedNode?{'X-Demo-Node':selectedNode}:{}) } }
async function retainedKvmRequest(operation: 'status' | 'resume' | 'logout', nodeId: string) {
  const response = await fetch('/demo-api/kvm/' + operation, {
    method: 'POST', headers: { ...demoHeaders(), 'X-Demo-Node': nodeId }, body: '{}',
  })
  const value = await response.json().catch(() => null)
  if (response.status === 409 && value?.code === 'KVM_LOGIN_REQUIRED') return null
  if (!response.ok) throw new Error('無法處理 BMC 保留工作階段。')
  return value
}
export async function retainedKvmStatus(nodeId: string): Promise<KvmRetentionStatus> {
  const value = await retainedKvmRequest('status', nodeId)
  return { retained: value?.retained === true, idleMinutes: Number(value?.idleMinutes) || 15,
    idleRemainingMs: typeof value?.idleRemainingMs === 'number' ? value.idleRemainingMs : null }
}
export async function resumeKvmSession(nodeId: string): Promise<KvmSessionTicket | null> {
  const value = await retainedKvmRequest('resume', nodeId)
  if (value === null) return null
  if (value.nodeUuid !== nodeId || !/^[0-9a-f]{64}$/.test(value.ticket ?? ''))
    throw new Error('無法處理 BMC 保留工作階段。')
  return { ticket: value.ticket, expiresAt: String(value.expiresAt ?? ''), bmcHost: String(value.bmcHost ?? ''), nodeUuid: nodeId }
}
export async function logoutKvmSession(nodeId: string): Promise<void> {
  const value = await retainedKvmRequest('logout', nodeId)
  if (value?.loggedOut !== true) throw new Error('無法處理 BMC 保留工作階段。')
}
async function request<T>(path: string, method = 'GET', body?: unknown, ignoreNodeSwitch = false): Promise<T> {
  const nodeAtRequest=selectedNode
  const revisionAtRequest=selectionRevision
  const response = await fetch('/demo-api' + path, {
    method, headers: demoHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const value = await response.json().catch((error: unknown) => {
    if (path.startsWith(templatePath)) throw new Error('無法處理 ConfigDrive 範本，請重新讀取清單。')
    throw error
  })
  if(!ignoreNodeSwitch && (nodeAtRequest!==selectedNode || revisionAtRequest!==selectionRevision))throw new Error('已切換機器，忽略前一台的回應；沒有自動重送')
  // Batch endpoints answer 4xx with fixed text. Anything else is unexpected, so never display it verbatim.
  if (ignoreNodeSwitch && response.status >= 500) throw new Error('批次服務發生錯誤；請查看目前狀態，不要重複送出。')
  if (!response.ok) throw new Error(value.error ?? '操作失敗；請查看目前狀態，不要重複送出。')
  return value as T
}
export const demoRequest=request
async function networkRequest<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  fallbackError = '無法讀取部署網路狀態，請稍後重試。',
  allowStructuredFailure = false,
): Promise<T> {
  const response = await fetch('/demo-api' + path, {
    method,
    headers: demoHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const value = await response.json().catch(() => null)
  if (!response.ok) {
    const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
    if (allowStructuredFailure && obj && obj.ok === false && Array.isArray(obj.errors)) {
      return obj as T
    }
    const code = typeof obj?.code === 'string' ? obj.code : undefined
    const issues = Array.isArray(obj?.errors) ? (obj.errors as DeploySubnetPoolIssue[]) : undefined
    const msg = typeof obj?.error === 'string' && obj.error.trim()
      ? obj.error
      : typeof obj?.message === 'string' && obj.message.trim()
        ? obj.message
        : fallbackError
    throw new DeploySubnetApiError(msg, response.status, code, issues)
  }
  return value as T
}
export const demoApi = {
  async bootstrap() { selectedNode='';++selectionRevision;const value = await request<{ csrf: string; state: DemoState }>('/bootstrap'); csrf = value.csrf;selectedNode=value.state.machine.id; return value.state },
  async selectNode(id:string) {
    const old=selectedNode, revision=++selectionRevision
    selectedNode=id
    try{return await request<DemoState>('/state')}
    catch(error){if(selectionRevision===revision){selectedNode=old;++selectionRevision}throw error}
  },
  state: () => request<DemoState>('/state'),
  // Read-only state lookup for a specific node without changing the active selection.
  async nodeState(nodeId: string): Promise<DemoState> {
    const response = await fetch('/demo-api/state', {
      method: 'GET',
      headers: { ...demoHeaders(), 'X-Demo-Node': nodeId },
    })
    const value = await response.json().catch(() => null)
    if (!response.ok || !value || typeof value !== 'object') {
      throw new Error('無法讀取節點狀態')
    }
    return value as DemoState
  },
  refresh: () => request<DemoState>('/refresh', 'POST', {}),
  images: () => request<DemoState>('/images', 'POST', {}),
  glanceImages: () => request<GlanceImageListResponse>('/images/glance'),
  approveGlanceImage: (input: ApproveGlanceImageRequest) => request<GlanceImageItem>('/images/approve', 'POST', input),
  revokeGlanceImage: (id: string) => request<unknown>('/images/' + encodeURIComponent(id) + '/revoke', 'POST', {}),
  deploySubnet: (subnetId?: string) =>
    networkRequest<DeploySubnetResponse>(
      '/network/deploy-subnet' + (subnetId ? '?subnetId=' + encodeURIComponent(subnetId) : ''),
      'GET',
      undefined,
      '無法讀取部署網路狀態，請稍後重試。',
    ),
  previewDeploySubnetPools: (input: DeploySubnetPoolsRequest) =>
    networkRequest<DeploySubnetPoolsPreviewResponse>('/network/deploy-subnet/pools/preview', 'POST', input, '無法預覽部署網路變更，請稍後重試。', true),
  applyDeploySubnetPools: (input: DeploySubnetPoolsRequest) =>
    networkRequest<DeploySubnetPoolsApplyResponse>('/network/deploy-subnet/pools', 'POST', input, '無法更新部署網路設定，請查看目前狀態後再試。', true),
  pinDeploySubnetPreview: (input: { subnetId: string; expectedPoolsDigest: string }) =>
    networkRequest<DeploySubnetPoolsPreviewResponse>('/network/deploy-subnet/pins/preview', 'POST', input, '無法預覽部署網路變更，請稍後重試。', true),
  pinDeploySubnet: (input: { subnetId: string; expectedPoolsDigest: string; confirmed: true }) =>
    networkRequest<DeploySubnetPoolsApplyResponse>('/network/deploy-subnet/pins', 'POST', input, '無法更新部署網路設定，請查看目前狀態後再試。', true),
  // T197 OpenStack endpoint card. Response shapes follow the T196 interface
  // spec inline (no contract changes in this slice); the card re-declares the
  // same shapes locally for its template.
  openstackEndpointRead: () =>
    networkRequest<{
      authUrl: string; host: string; scheme: string; port: string; path: string;
      kinds: Record<'daily' | 'network' | 'onboard', { inherits: boolean; host: string }>;
      catalog: Array<{ service: string; interface: string; url: string }>;
      previous: { host: string; changedAt: string; operator: string } | null;
      canEdit: boolean; reason: string | null;
      warnings?: Array<{ code?: string; message?: string }>;
    }>('/openstack-endpoint', 'GET', undefined, '無法讀取 OpenStack 連線資訊，請稍後重試。'),
  openstackEndpointPreview: (input: { host: string }) =>
    networkRequest<{
      ok: boolean
      errors: Array<{ code: string; message: string; kind?: string; services?: string[]; ips?: string[] }>
      warnings: Array<{ code?: string; message?: string }>
      before: { authUrl: string }
      after: { authUrl: string }
      catalog: Array<{ service: string; interface: string; url: string }>
      plan: { id: string; digest: string; confirmation: string; expiresAt: string } | null
    }>('/openstack-endpoint/preview', 'POST', input, '無法測試新的 OpenStack 連線位址，請稍後重試。', true),
  openstackEndpointApply: (input: { planId: string; digest: string; confirmation: string }) =>
    networkRequest<Record<string, never>>('/openstack-endpoint', 'POST', input, '無法更新 OpenStack 連線位址，請查看目前狀態後再試。', true),
  openstackEndpointRestore: (input: { confirmation: string }) =>
    networkRequest<Record<string, never>>('/openstack-endpoint/restore', 'POST', input, '無法還原 OpenStack 連線位址，請查看目前狀態後再試。', true),
  previewCreateDeploySubnet: (input: Omit<DeploySubnetCreateRequest, 'confirmed'>) =>
    networkRequest<DeploySubnetCreateResult>('/network/deploy-subnet/subnets/preview', 'POST', input, '無法預覽新增部署子網，請稍後重試。', true),
  createDeploySubnet: (input: DeploySubnetCreateRequest & { confirmed: true }) =>
    networkRequest<DeploySubnetCreateResult>('/network/deploy-subnet/subnets', 'POST', input, '無法建立部署子網，請查看目前狀態後再試。', true),
  deleteDeploySubnet: (subnetId: string, input: DeploySubnetDeleteRequest) =>
    networkRequest<DeploySubnetDeleteResult>(
      '/network/deploy-subnet/subnets/' + encodeURIComponent(subnetId) + '/delete',
      'POST',
      input,
      '無法刪除部署子網，請查看目前狀態後再試。',
      true,
    ),
  deleteDeploySubnetPort: (portId: string, input: DeploySubnetPortDeleteRequest) =>
    networkRequest<DeploySubnetPortDeleteResponse>(
      '/network/deploy-subnet/ports/' + encodeURIComponent(portId) + '/delete',
      'POST',
      input,
      '無法刪除殘留 Port，請查看目前狀態後再試。',
      true,
    ),
  prepare: (action: ActionId, imageId?: string, storageMode?: StorageMode,storageTarget?:StorageTarget) => request<ActionPlan>('/plans', 'POST', { action, ...(imageId ? { imageId } : {}), ...(storageMode ? { storageMode } : {}),...(storageTarget?{storageTarget}:{}) }),
  // forceOffFallback: operator opt-in to a hard power off when the OS ignores the ACPI request.
  execute: (plan: ActionPlan, confirmation: string, exclusiveWindow: boolean, overwriteDisks: boolean, forceOffFallback = false) =>
    request<{ jobId: string }>('/execute', 'POST', { planId: plan.id, confirmation, exclusiveWindow, overwriteDisks, idempotencyKey: operationId(), ...(forceOffFallback ? { forceOffFallback: true } : {}) }),
  saveAsset: (metadata: AssetMetadata) => request<DemoState>('/asset', 'POST', metadata),
  accept: (value: Acceptance) => request<DemoState>('/acceptance', 'POST', value),
  startCycle: (expectedCycleNumber:number) => request<DemoState>('/cycles','POST',{expectedCycleNumber,confirmed:true}),
  readConfigDrive:(versionId?:string)=>request<ConfigDriveDocument>('/configdrive/read','POST',versionId?{versionId}:{}),
  batchTemplates:()=>request<BatchConfigDriveTemplateList>(templatePath,'GET',undefined,true),
  batchTemplate:(id:string)=>request<BatchConfigDriveTemplate>(templatePath+'/'+encodeURIComponent(id),'GET',undefined,true),
  createBatchTemplate:(name:string,text:string)=>request<BatchConfigDriveTemplateSummary>(templatePath,'POST',{name,text},true),
  renameBatchTemplate:(id:string,name:string)=>request<BatchConfigDriveTemplateSummary>(templatePath+'/'+encodeURIComponent(id)+'/rename','POST',{name},true),
  updateBatchTemplate:(id:string,text:string,expectedSha256:string)=>request<BatchConfigDriveTemplateSummary>(templatePath+'/'+encodeURIComponent(id)+'/update','POST',{text,expectedSha256},true),
  deleteBatchTemplate:(id:string)=>request<{deleted:true}>(templatePath+'/'+encodeURIComponent(id)+'/delete','POST',{},true),
  saveConfigDrive:(text:string,expectedVersionId:string,label?:string)=>request<DemoState>('/configdrive/save','POST',{text,expectedVersionId,...(label?{label}:{})}),
  activateConfigDrive:(versionId:string,expectedVersionId:string)=>request<DemoState>('/configdrive/activate','POST',{versionId,expectedVersionId}),
  renameConfigDrive:(versionId:string,label:string)=>request<DemoState>('/configdrive/rename','POST',{versionId,label}),
  deleteConfigDrive:(versionId:string,expectedVersionId:string)=>request<DemoState>('/configdrive/delete','POST',{versionId,expectedVersionId}),
  // One confirmed power job; a lost reply is never resent (state polling shows the outcome).
  power:(target:PowerTarget,expectedPowerState:string|null)=>request<{jobId:string}>('/power','POST',{target,expectedPowerState,confirmed:true,idempotencyKey:operationId()}),
  batchList:()=>request<BatchListResponse>('/batch-deploy/batches','GET',undefined,true),
  batchPreflight:(input:BatchPreflightRequest)=>request<BatchPreflightResponse>('/batch-deploy/preflight','POST',input,true),
  batchPlan:(input:BatchPlanRequest)=>request<BatchPlanResponse>('/batch-deploy/plans','POST',input,true),
  batchInspectPreflight:(input:BatchInspectPreflightRequest)=>request<BatchInspectPreflightResponse>('/batch/inspect/preflight','POST',input,true),
  batchInspectPlan:(input:BatchInspectPlanRequest)=>request<BatchInspectPlanResponse>('/batch/inspect/plans','POST',input,true),
  batchErasePreflight:(input:BatchErasePreflightRequest)=>request<BatchErasePreflightResponse>('/batch/erase/preflight','POST',input,true),
  batchErasePlan:(input:BatchErasePlanRequest)=>request<BatchErasePlanResponse>('/batch/erase/plans','POST',input,true),
  batchReadyPreflight:(input:BatchReadyPreflightRequest)=>request<BatchReadyPreflightResponse>('/batch/ready/preflight','POST',input,true),
  batchReadyPlan:(input:BatchReadyPlanRequest)=>request<BatchReadyPlanResponse>('/batch/ready/plans','POST',input,true),
  batchAutoDeployPreflight:(input:BatchAutoDeployRequest)=>request<BatchAutoDeployPreflightResponse>('/batch/auto-deploy/preflight','POST',input,true),
  batchAutoDeployPlan:(input:BatchAutoDeployRequest)=>request<BatchAutoDeployPlanResponse>('/batch/auto-deploy/plans','POST',input,true),
  batchAutoDeployConfirm:(input:BatchAutoDeployConfirmRequest)=>request<BatchAutoDeployConfirmResponse>('/batch/auto-deploy/execute','POST',input,true),
  batchAutoDeployGet:(chainId:string)=>request<BatchAutoDeployStatus>('/batch/auto-deploy/'+encodeURIComponent(chainId),'GET',undefined,true),
  batchAutoDeployCancel:(chainId:string)=>request<BatchAutoDeployStatus>('/batch/auto-deploy/'+encodeURIComponent(chainId)+'/cancel','POST',{},true),
  batchPreparePreflight:(input:BatchPreparePreflightRequest)=>request<BatchPreparePreflightResponse>('/batch/prepare/preflight','POST',input,true),
  batchPreparePlan:(input:BatchPreparePlanRequest)=>request<BatchPreparePlanResponse>('/batch/prepare/plans','POST',input,true),
  batchIpPreflight:(input:BatchIpPreflightRequest)=>request<BatchIpPreflightResponse>('/batch/ip/preflight','POST',input,true),
  batchIpPlan:(input:BatchIpPlanRequest)=>request<BatchIpPlanResponse>('/batch/ip/plans','POST',input,true),
  batchRecyclePreflight:(input:BatchRecyclePreflightRequest)=>request<BatchRecyclePreflightResponse>('/batch/recycle/preflight','POST',input,true),
  batchRecyclePlan:(input:BatchRecyclePlanRequest)=>request<BatchRecyclePlanResponse>('/batch/recycle/plans','POST',input,true),
  batchApprovePreflight:(input:BatchApprovePreflightRequest)=>request<BatchApprovePreflightResponse>('/batch/approve/preflight','POST',input,true),
  batchApprovePlan:(input:BatchApprovePlanRequest)=>request<BatchApprovePlanResponse>('/batch/approve/plans','POST',input,true),
  batchApproveExecute:(input:BatchApproveRequest)=>request<BatchApproveResponse>('/batch/approve','POST',input,true),
  batchAcceptPreflight:(input:BatchAcceptPreflightRequest)=>request<BatchAcceptPreflightResponse>('/batch/accept/preflight','POST',input,true),
  batchAccept:(input:BatchAcceptRequest)=>request<BatchAcceptResponse>('/batch/accept','POST',input,true),
  batchCyclePreflight:(input:BatchCyclePreflightRequest)=>request<BatchCyclePreflightResponse>('/batch/cycle/preflight','POST',input,true),
  batchCycle:(input:BatchCycleRequest)=>request<BatchCycleResponse>('/batch/cycle','POST',input,true),
  batchConfirm:(input:BatchConfirmRequest)=>request<BatchConfirmResponse>('/batch-deploy/execute','POST',input,true),
  batchCancel:(id:string)=>request<BatchDeployBatch>('/batch-deploy/batches/'+encodeURIComponent(id)+'/cancel','POST',{},true),
  batchReconcile:(id:string)=>request<BatchDeployBatch>('/batch-deploy/batches/'+encodeURIComponent(id)+'/reconcile','POST',{},true),
  batchClose:(id:string,input:BatchCloseRequest)=>request<BatchDeployBatch>('/batch-deploy/batches/'+encodeURIComponent(id)+'/close','POST',input,true),
}
