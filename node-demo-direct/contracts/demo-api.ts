// Pure presentation contract. No real node records, addresses or credentials.
export type ActionId = 'enroll' | 'prepare' | 'inspect' | 'erase' | 'ready' | 'deploy' | 'accept' | 'recycle' | 'decommission'
export type StorageMode = 'direct' | 'raid1'
export interface StorageTarget {kind:'disk'|'raid';memberWwns:string[]}
export interface BatchPreflightRequest { nodeUuids: string[]; imageId: string }
export interface BatchPreflightIssue { code: string; message: string }
export type CustomerHoldBatchReason = { code: 'CUSTOMER_HOLD'; message: string }
export interface BatchPreflightNode {
  nodeUuid: string
  eligible: boolean
  reasons: BatchPreflightIssue[]
  warnings: BatchPreflightIssue[]
  storageMode: StorageMode | null
  storageTargets: StorageTarget[]
  configDrive: 'pending-template'
}
export interface BatchPreflightResponse {
  imageId: string
  eligible: boolean
  nodes: BatchPreflightNode[]
}
export interface BatchNamingRule { prefix?: string; startIndex?: number; padWidth?: number }
export interface BatchNodeInput { nodeUuid: string; ip: string; mac: string; hostname?: string; nodeName?: string; networkDefaults?: { netmask?: string; gateway?: string | null; dns?: string[]; mtu?: number } }
// Private generator output. API plans expose only hostname, sha256 and sizeBytes.
export interface BatchConfigDriveItem { nodeUuid: string; hostname: string; text: string; sha256: string; sizeBytes: number }
export interface BatchConfigDriveResult { ok: boolean; errors: string[]; warnings: string[]; items: BatchConfigDriveItem[] | null }
export interface BatchPlanRequest {
  imageId: string; template: string; concurrency?: number; namingRule?: BatchNamingRule;
  members: Array<{ nodeUuid: string; storageTarget: StorageTarget; hostname?: string }>;
}
export interface BatchPlanMember {
  nodeUuid: string; nodeName: string; cycleNumber: number; profileHash: string; snapshotHash: string;
  inventoryRun: string; inventoryCapturedAt: string; inventoryHash: string;
  storageMode: StorageMode; storageTarget: StorageTarget; storageReceiptHash: string;
  vifId: string; ip: string; mac: string; hostname: string;
  configDrive: { sha256: string; sizeBytes: number }; warnings: BatchPreflightIssue[];
}
export interface BatchDeployPlan {
  id: string; action: 'batch_deploy'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; templateSha256: string;
  image: OsImage; ipaBaseline: Record<string, string>; members: BatchPlanMember[];
}
export type BatchPlanResponse = { eligible: false; nodes: BatchPreflightNode[]; plan: null }
  | { eligible: true; nodes: BatchPreflightNode[]; plan: BatchDeployPlan };
export interface BatchInspectPreflightRequest { nodeUuids: string[] }
export interface BatchInspectPreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; warnings: BatchPreflightIssue[];
  mode: 'first'|'refresh'; restoreAvailable: boolean;
}
export interface BatchInspectPreflightResponse { eligible: boolean; nodes: BatchInspectPreflightNode[] }
export interface BatchInspectPlanRequest { members: Array<{nodeUuid: string}>; concurrency?: number }
export interface BatchInspectMember {
  nodeUuid: string; nodeName: string; cycleNumber: number; profileHash: string; snapshotHash: string;
  mode: 'first'|'refresh'; restoreAvailable: boolean; provisionState: string; warnings: BatchPreflightIssue[];
}
export interface BatchInspectPlan {
  id: string; action: 'batch_inspect'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number;
  ipaBaseline: Record<string,string>; members: BatchInspectMember[];
}
export type BatchInspectPlanResponse = {eligible: false; nodes: BatchInspectPreflightNode[]; plan: null}
  | {eligible: true; nodes: BatchInspectPreflightNode[]; plan: BatchInspectPlan};
export interface BatchConfirmRequest {
  planId: string; digest: string; confirmation: string; exclusiveWindow: boolean; overwriteDisks?: boolean; releaseNetwork?: boolean; idempotencyKey: string;
}
export interface BatchReadyPreflightRequest { nodeUuids: string[] }
export interface BatchReadyPreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; warnings: BatchPreflightIssue[]; provisionState: string|null;
}
export interface BatchReadyPreflightResponse { eligible: boolean; nodes: BatchReadyPreflightNode[] }
export interface BatchReadyPlanRequest { members: Array<{nodeUuid: string}>; concurrency?: number }
export interface BatchReadyMember {
  nodeUuid: string; nodeName: string; cycleNumber: number; profileHash: string; snapshotHash: string;
  provisionState: string; warnings: BatchPreflightIssue[];
}
export interface BatchReadyPlan {
  id: string; action: 'batch_ready'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; ipaBaseline: Record<string,string>; members: BatchReadyMember[];
}
export type BatchReadyPlanResponse = {eligible:false; nodes:BatchReadyPreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchReadyPreflightNode[]; plan:BatchReadyPlan};
export interface BatchPreparePreflightRequest { nodeUuids: string[] }
export interface BatchPreparePreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; warnings: BatchPreflightIssue[];
  provisionState: string|null; powerState: string|null; newMachine: boolean;
}
export interface BatchPreparePreflightResponse { eligible: boolean; nodes: BatchPreparePreflightNode[] }
export interface BatchPreparePlanRequest { members: Array<{nodeUuid: string}>; concurrency?: number; forceOffFallback?: boolean }
export interface BatchPrepareMember extends Omit<BatchReadyMember,'provisionState'> {
  provisionState: string|null; powerState: string|null; newMachine: boolean;
}
export interface BatchPreparePlan {
  id: string; action: 'batch_prepare'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; forceOffFallback: boolean;
  ipaBaseline: Record<string,string>; members: BatchPrepareMember[];
}
export type BatchPreparePlanResponse = {eligible:false; nodes:BatchPreparePreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchPreparePreflightNode[]; plan:BatchPreparePlan};
export interface BatchErasePreflightRequest { nodeUuids: string[] }
export interface BatchErasePreflightNode extends BatchPreparePreflightNode {
  storageModes: StorageMode[]; raidTargets: BatchEraseRaidTarget[]; raidMemberWwns?: string[]; diskCount: number; raidReason: string|null;
}
export interface BatchErasePreflightResponse { eligible: boolean; nodes: BatchErasePreflightNode[] }
export interface BatchEraseRaidTarget extends StorageTarget { kind: 'raid'; memberWwns: [string, string] }
type BatchEraseStorage = { storageMode: 'direct'; storageTarget?: never }
  | { storageMode: 'raid1'; storageTarget: BatchEraseRaidTarget };
export interface BatchErasePlanRequest { members: Array<{ nodeUuid: string } & BatchEraseStorage>; concurrency?: number }
export interface BatchEraseApproval { diskWwns: string[]; reportSha256: string|null }
export type BatchEraseMember = BatchPrepareMember & BatchEraseStorage & {
  storageApproval: BatchEraseApproval; inventoryHash: string; diskCount: number;
};
export interface BatchErasePlan {
  id: string; action: 'batch_erase'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; ipaBaseline: Record<string,string>; members: BatchEraseMember[];
}
export type BatchErasePlanResponse = {eligible:false; nodes:BatchErasePreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchErasePreflightNode[]; plan:BatchErasePlan};
export interface BatchIpRequestMember { nodeUuid: string; ip: string; subnetId?: string }
export type BatchIpPreflightRequest = { nodeUuids: string[] } | { members: BatchIpRequestMember[] };
export interface BatchIpPreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; warnings: BatchPreflightIssue[];
  currentIp: string|null; currentSubnetId?: string|null; subnetId?: string|null; networkAttached: boolean; subnetCidr: string|null; gatewayIp: string|null;
  allocationPools: Array<{ start: string; end: string }>; provisionState: string|null; unchanged: boolean;
}
export interface BatchIpPreflightResponse { eligible: boolean; nodes: BatchIpPreflightNode[] }
export interface BatchIpPlanRequest { members: BatchIpRequestMember[]; concurrency?: number }
export interface BatchIpMember {
  nodeUuid: string; nodeName: string; cycleNumber: number; profileHash: string; snapshotHash: string;
  oldIp: string; newIp: string; oldSubnetId?: string; subnetId?: string; releaseNetwork: boolean; unchanged: boolean; networkHash: string;
  warnings: BatchPreflightIssue[];
}
export interface BatchIpPlan {
  id: string; action: 'batch_ip'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; members: BatchIpMember[];
}
export type BatchIpPlanResponse = {eligible:false; nodes:BatchIpPreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchIpPreflightNode[]; plan:BatchIpPlan};
export interface BatchRecyclePreflightRequest { nodeUuids: string[] }
export interface BatchRecyclePreflightNode {
  earlyRecycle:boolean
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; warnings: BatchPreflightIssue[];
  provisionState: string|null; powerState: string|null; diskCount: number; storageMode: StorageMode|null; accepted: boolean;
}
export interface BatchRecyclePreflightResponse { eligible: boolean; nodes: BatchRecyclePreflightNode[] }
export interface BatchRecyclePlanRequest { members: Array<{nodeUuid: string}>; concurrency?: number; forceOffFallback?: boolean }
export interface BatchRecycleMember extends Omit<BatchPrepareMember, 'newMachine'> {
  earlyRecycle:boolean
  storageMode: StorageMode; storageTarget?: StorageTarget; storageApproval: BatchEraseApproval; inventoryHash: string; diskCount: number; accepted: boolean;
}
export interface BatchRecyclePlan {
  id: string; action: 'batch_recycle'; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; digest: string; concurrency: number; forceOffFallback: boolean;
  ipaBaseline: Record<string,string>; members: BatchRecycleMember[];
}
export type BatchRecyclePlanResponse = {eligible:false; nodes:BatchRecyclePreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchRecyclePreflightNode[]; plan:BatchRecyclePlan};
export interface BatchAcceptPreflightRequest { nodeUuids: string[] }
export interface BatchCyclePreflightRequest { nodeUuids: string[] }
export interface BatchCyclePreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[]; cycleNumber: number|null;
}
export interface BatchAcceptPreflightNode extends BatchCyclePreflightNode {
  storageMode: StorageMode|null; provisionState: string|null;
}
export interface BatchAcceptPreflightResponse { results: BatchAcceptPreflightNode[] }
export interface BatchCyclePreflightResponse { results: BatchCyclePreflightNode[] }
export interface BatchAcceptRequest {
  members: Array<{nodeUuid: string}>; boot: true; network: true; rootDisk: true; gpu: true; excludedDisk: true;
  raid?: true; notes: string; attestedEach: true;
}
export interface BatchCycleRequest { members: Array<{nodeUuid: string; expectedCycleNumber: number}>; confirmed: true }
export interface BatchLocalResult { nodeUuid: string; ok: boolean; code?: string; message?: string }
export interface BatchAcceptResponse { results: BatchLocalResult[] }
export interface BatchCycleResponse { results: BatchLocalResult[] }
export interface BatchApprovePreflightRequest { nodeUuids: string[] }
export interface BatchApprovePreflightNode {
  nodeUuid: string; eligible: boolean; reasons: BatchPreflightIssue[];
  disks: ApprovalDisk[]; reportSha256: string|null; capturedAt: string|null;
}
export interface BatchApprovePreflightResponse { eligible: boolean; nodes: BatchApprovePreflightNode[] }
export type BatchApprovePlanRequest = BatchApprovePreflightRequest
export interface BatchApproveMember {
  nodeUuid: string; childPlanId: string; disks: ApprovalDisk[]; reportSha256: string;
}
export interface BatchApprovePlan {
  id: string; digest: string; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; members: BatchApproveMember[];
}
export type BatchApprovePlanResponse = {eligible:false; nodes:BatchApprovePreflightNode[]; plan:null}
  | {eligible:true; nodes:BatchApprovePreflightNode[]; plan:BatchApprovePlan};
export interface BatchApproveRequest { planId: string; digest: string; confirmation: string; attestDisks: true }
export type BatchApproveResult = {nodeUuid:string; status:'approved'}
  | ({nodeUuid:string; status:'failed'} & BatchPreflightIssue);
export interface BatchApproveResponse { results: BatchApproveResult[] }
export interface BatchConfirmResponse { batchId: string }
export interface BatchAutoDeployRequest extends Omit<BatchPlanRequest, 'members'> {
  members: Array<BatchPlanRequest['members'][number] & { storageMode: StorageMode; ip?: string; subnetId?: string }>;
}
export interface BatchAutoDeployPreflightNode extends BatchInspectPreflightNode {
  provisionState?: string|null; powerState?: string|null; diskCount?: number;
  originalIp?: string; expectedIp?: string; originalSubnetId?: string; expectedSubnetId?: string; releaseNetwork?: boolean; prepareRequired?: boolean;
  startCycleRequired: boolean;
}
export interface BatchAutoDeployPreflightResponse { eligible: boolean; nodes: BatchAutoDeployPreflightNode[] }
export interface BatchAutoDeployMember {
  nodeUuid: string; nodeName: string; hostname: string; mac: string; cycleNumber: number;
  identityHash: string; registrationRevision: string|null; originalIp: string; expectedIp: string;
  originalSubnetId?: string; expectedSubnetId?: string;
  initialProvisionState: 'available'|'manageable'; initialPowerState: 'power off'; prepareRequired: boolean;
  startCycleRequired: boolean; expectedCycleNumber: number;
  storageMode: StorageMode; storageTarget: StorageTarget; releaseNetwork: boolean; ipNetworkHash: string|null;
  initialIpVif?: string;
  disks: Array<{ wwn: string; serial: string; model: string; transport: string; size_bytes: number }>;
  image: OsImage; imageHash: string; configDriveSha256: string;
}
export interface BatchAutoDeployPlan {
  id: string; action: 'batch_auto_deploy'; digest: string; createdBy: string; createdAt: string; expiresAt: string;
  confirmation: string; ipaHash: string; concurrency: number; imageId: string; templateHash: string;
  releaseNetworkRequired: boolean; members: BatchAutoDeployMember[];
}
export interface BatchAutoDeployPlanResponse extends BatchAutoDeployPreflightResponse { plan: BatchAutoDeployPlan|null }
export interface BatchAutoDeployConfirmRequest { planId: string; digest: string; confirmation: string; idempotencyKey: string; exclusiveWindow: true; releaseNetwork?: true; overwriteDisks: true }
export interface BatchAutoDeployConfirmResponse { chainId: string }
export type BatchAutoDeployStage = 'prepare'|'inspect'|'erase'|'reinspect'|'ip'|'ready'|'deploy';
export interface BatchAutoDeployStatus {
  chainId: string; planId: string; phase: 'running'|'stopped'|'cancelled'|'partial'|'completed';
  deadline: string; stageDeadline: string; reason: string|null; message: string|null;
  steps: Array<{ stage: BatchAutoDeployStage; status: 'started'|'skipped'|BatchRunStatus; batchId: string|null; batch: BatchDeployBatch|null }>;
  members: Array<{ nodeUuid: string; hostname: string; expectedIp: string; stage: BatchAutoDeployStage|null; prepareStatus?: 'skipped';
    status: BatchMemberStatus|'excluded'; exclusion: (BatchPreflightIssue & { nodeUuid: string; stage: BatchAutoDeployStage })|null }>;
}
export type BatchMemberStatus = 'pending'|'admitting'|'running'|'blocked'|'succeeded'|'failed'|'unknown'|'cancelled'
export type BatchRunStatus = 'confirmed'|'dispatching'|'draining'|'paused_restart'|'needs_reconciliation'|'completed'|'partial'|'cancelled'|'closed_unresolved'
export interface BatchListResponse { batches: BatchDeployBatch[]; defaultTemplate: string }
export interface BatchConfigDriveTemplateSummary {
  id: string; name: string; sha256: string; createdAt: string; updatedAt: string;
}
export interface BatchConfigDriveTemplate extends BatchConfigDriveTemplateSummary { text: string }
export interface BatchConfigDriveTemplateList {
  templates: BatchConfigDriveTemplateSummary[]; lastUsedId: string|null;
}
export interface BatchReconcileRequest {}
export interface BatchCloseRequest { acknowledgeUnknown: boolean; confirmation: string }
export interface BatchDeployBatch {
  action: 'batch_deploy'|'batch_inspect'|'batch_ready'|'batch_prepare'|'batch_erase'|'batch_ip'|'batch_recycle';
  batchId: string; planId: string; digest: string; status: BatchRunStatus; operator: string; confirmedAt: string;
  dispatchDeadlineAt: string; stopReason: string|null; cancelledAt: string|null; counts: Record<BatchMemberStatus, number>;
  unresolvedCount: number; reconciling: boolean;
  concurrency: number; image?: OsImage; ipaBaseline: Record<string, string>; forceOffFallback?: boolean;
  members: Array<Pick<BatchPlanMember,'nodeUuid'|'nodeName'|'cycleNumber'|'profileHash'|'snapshotHash'|'warnings'>
    & Partial<Omit<BatchPlanMember,'nodeUuid'|'nodeName'|'cycleNumber'|'profileHash'|'snapshotHash'|'warnings'>>
    & Partial<Pick<BatchInspectMember,'mode'|'restoreAvailable'>>
    & Partial<Pick<BatchEraseMember,'storageApproval'|'inventoryHash'|'diskCount'>>
    & Partial<Pick<BatchIpMember,'oldIp'|'newIp'|'releaseNetwork'|'unchanged'>>
    & Partial<Pick<BatchRecycleMember,'accepted'|'earlyRecycle'>>
    & Partial<Pick<BatchPrepareMember,'provisionState'|'powerState'|'newMachine'>> & { memberId: string; status: BatchMemberStatus; childPlanId: string | null;
    jobId: string | null; resultCode: string | null; startedAt: string | null; finishedAt: string | null; message: string|null }>;
}
export interface ConfigDriveVersion {id:string;sha256:string;sizeBytes?:number;savedAt?:string;label?:string}
// KVM power control; 'check' only reads back the power state (resolves an unknown power job).
export type PowerTarget = 'on' | 'off' | 'soft-off' | 'reboot' | 'soft-reboot' | 'check'
export interface PowerView {enabled:boolean;reason:string;powerState:string|null;targets:PowerTarget[];retryOf:string|null;disablePowerOff:boolean}
export interface ConfigDriveDocument {version:ConfigDriveVersion;text:string}
export type StageStatus = 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'unknown' | 'blocked'
export interface Disk { model: string; serial: string; wwn: string; sizeBytes: number; role: string }
export interface Evidence { id: string; title: string; status: 'verified' | 'partial' | 'pending' | 'completed' | 'failed' | 'unknown'; observedAt: string; summary: string; source: string
  kind?: 'job' | 'inventory' | 'acceptance' | 'historical'; cycleNumber?: number }
export interface Stage {
  earlyRecycle?:boolean
  id: ActionId; title: string; description: string; status: StageStatus; reason: string;
  destructive: boolean; enabled: boolean; buttonLabel: string; retryOf?: string; networkOnly?: boolean;refreshInventory?:boolean
}
export interface JobEvent { at: string; message: string; kind: 'info' | 'success' | 'warning' | 'error' }
export interface Job {
  earlyRecycle?:boolean
  id: string; action: ActionId | 'power' | 'set_ip' | BurninAction | 'force_remove'; title: string; status: StageStatus | 'queued'; createdAt: string;
  finishedAt: string | null; events: JobEvent[]; result: string; retryOf?: string | null; retriedBy?: string | null; resumeNetworkOnly?: boolean; cycleNumber?:number;refreshInventory?:boolean
  offlineRemovalReceipt?: OfflineRemovalReceipt | null;
  offlineRemovalRetryAllowed?: boolean;
  resolution?: 'operator_closed_partial';
}
export interface AssetMetadata { customer: string; site: string; rack: string; owner: string; notes: string }
export interface OsImage {
  id: string; name: string; distro: string; variant: string; architecture: string;
  sha512: string; virtualSizeBytes: number; minDiskGiB: number; approvalSource: string;
  architectureSource: string; rootfsUuid?: string | null; raidImageReady?: boolean; raidImageReason?: string;
}
export interface GlanceImageCandidate {
  id:string; name:string; status:string; diskFormat:string; containerFormat:string; sizeBytes:number|null;
  hashAlgo:string|null; sha512:string|null; osDistro:string|null; rootfsUuid:string|null;
  architecture:string|null; visibility:string|null; createdAt:string|null;
  approval:'builtin'|'approved'|'revoked'|'none'; eligible:boolean;
  reasons:Array<{code:string;message:string}>; warnings:Array<{code:string;message:string}>;
}
export interface GlanceImageList { images:GlanceImageCandidate[] }
export interface ApproveImageRequest { imageId:string; distro:string; variant:string; raid1:boolean }
export interface ImageApprovalRecord {
  id:string; name:string; distro:string; variant:string; architecture:'x86_64'; sha512:string; diskFormat:string;
  rootfsUuid:string|null; raidImageReady:boolean; raidImageReason:string; approvalSource:string;
  approvedBy:string; approvedAt:string; revokedAt:string|null;
}
export interface ImageCatalog { images: OsImage[]; checkedAt: string | null; error: string | null; notice: string }
export interface ApprovalDisk { wwn: string; serial: string; model: string; transport: string; sizeBytes: number }

export type OpenStackEndpointKind = 'daily'|'network'|'onboard'
export interface OpenStackEndpointCatalogEntry {
  service:string; interface:'internal'|'public'|'admin'; url:string
}
export interface OpenStackEndpointIssue { code:string; message:string; kind?:OpenStackEndpointKind; services?:string[] }
export interface OpenStackEndpointView {
  authUrl:string; host:string; scheme:string; port:number|null; path:string
  kinds:Record<OpenStackEndpointKind,{inherits:boolean;host:string}>
  catalog:OpenStackEndpointCatalogEntry[]
  warnings:OpenStackEndpointIssue[]
  previous:{host:string;changedAt:string;operator:string|null}|null
  canEdit:boolean; reason:string|null
}
export interface OpenStackEndpointPlan { id:string; digest:string; confirmation:string; expiresAt:string }
export interface OpenStackEndpointPreviewRequest { host:string }
export interface OpenStackEndpointApplyRequest { planId:string; digest:string; confirmation:string }
export interface OpenStackEndpointRestoreRequest { confirmation:string }
export interface OpenStackEndpointResult {
  ok:boolean; errors:OpenStackEndpointIssue[]; warnings:OpenStackEndpointIssue[]
  before:{authUrl:string}|null; after:{authUrl:string}|null
  catalog:OpenStackEndpointCatalogEntry[]; plan:OpenStackEndpointPlan|null; changedAt?:string
}

export interface DeploySubnetPool { start:string; end:string }
export type DeploySubnetSystemRole = 'dhcp'|'metadata'
export type DeploySubnetSystemIps = Record<DeploySubnetSystemRole,string>
export interface DeploySubnetSystemPort {
  role:DeploySubnetSystemRole; portId:string|null; ip:string|null; expectedIp:string|null; pinned:boolean
}
export interface DeploySubnetOperatorPools {
  operatorPools?:DeploySubnetPool[]; systemPorts?:DeploySubnetSystemPort[]; systemPinned?:boolean
}
export interface DeploySubnetPinRequest { subnetId:string; expectedPoolsDigest:string; confirmed?:boolean }
export interface DeploySubnetUsage { poolSize:number; used:number; free:number }
export interface DeploySubnetSummary {
  id:string; name:string; cidr:string; netmask:string; gatewayIp:string|null; dnsNameservers:string[];
  ipVersion:number; allocationPools:DeploySubnetPool[]; usage:DeploySubnetUsage;
  machineCount:number; portCount:number; isPrimary:boolean; deletable:boolean; deleteBlockReason:string|null;
}
export interface DeploySubnetView {
  controllerVip?:string|null
  primarySubnetId?:string
  subnets?:DeploySubnetSummary[]
  configDrive:{gateway:string|null;dns:string[];netmask:string;source:'database'|'environment'}
  warnings:DeploySubnetIssue[]
  subnet:DeploySubnetOperatorPools & {id:string; name:string; cidr:string; gatewayIp:string|null; dnsNameservers:string[]; ipVersion:number; allocationPools:DeploySubnetPool[]; isPrimary?:boolean; hostRoutes?:Array<{destination:string;nexthop:string}>}
  poolsDigest:string
  usage:DeploySubnetUsage
  ports:{ip:string; subnetId?:string; portId:string; deviceOwner:string; deviceId:string; name:string; status:string; machine:{nodeUuid:string;nodeName:string}|null; inPool:boolean; deletable:boolean; deleteBlockReason:string|null}[]
  machines:{nodeUuid:string;nodeName:string;deployIp:string;subnetId?:string;inSelectedSubnet?:boolean;bmcAddress:string;deployIpInPool:boolean}[]
}
export interface DeploySubnetPoolsRequest { subnetId?:string; name?:string; pools?:DeploySubnetPool[]; gatewayIp?:string|null; dnsNameservers?:string[]; expectedPoolsDigest:string; confirmed:boolean; acknowledgeOutsideRange?:boolean }
export interface DeploySubnetCreateRequest { name:string; cidr:string; pools:DeploySubnetPool[]; gatewayIp?:string|null; dnsNameservers?:string[]; confirmed?:boolean; acknowledgeOutsideRange?:boolean }
export interface DeploySubnetCreateResult {
  ok:boolean; errors:DeploySubnetIssue[]; warnings:DeploySubnetIssue[];
  subnet?:DeploySubnetView['subnet']; netmask?:string; usage:DeploySubnetUsage; poolsDigest?:string;
  after?:DeploySubnetPool[]; afterOperatorPools?:DeploySubnetPool[]; systemIps?:DeploySubnetSystemIps|null;
  requiresOutsideAck?:boolean;
  verifiedNetwork?:{gateway:string|null;dns:string[];netmask:string}
}
export interface DeploySubnetDeleteRequest { expectedCidr:string; confirmed:true }
export interface DeploySubnetDeleteResult { ok:boolean; errors:DeploySubnetIssue[]; warnings:DeploySubnetIssue[] }
export interface DeploySubnetPortDeleteRequest { expectedIp:string; subnetId?:string; confirmed:true }
export interface DeploySubnetPortDeleteResult { ok:boolean; errors:DeploySubnetIssue[]; warnings:DeploySubnetIssue[] }
export interface DeploySubnetIssue { code:string; message:string; ips?:string[]; machines?:{ip:string;nodeName:string|null}[] }
export interface DeploySubnetSettings { name?:string; pools:DeploySubnetPool[]; gatewayIp:string|null; dnsNameservers:string[] }
export interface DeploySubnetPoolsResult {
  beforeSettings?:{name?:string;gatewayIp:string|null;dnsNameservers:string[]}; afterSettings?:{name?:string;gatewayIp:string|null;dnsNameservers:string[]}
  ok:boolean; errors:DeploySubnetIssue[]; warnings:DeploySubnetIssue[]; before:DeploySubnetPool[]|DeploySubnetSettings; after:DeploySubnetPool[]|DeploySubnetSettings; unchanged?:boolean
  usage:DeploySubnetUsage; poolsDigest?:string
  afterOperatorPools?:DeploySubnetPool[]; systemIps?:DeploySubnetSystemIps|null
  requiresOutsideAck?:boolean
}
// New-node storage approval: the full disk set from this node's own fresh report.
export interface StorageApprovalView {
  required: boolean; approved: boolean; approvedAt: string | null; inventoryCapturedAt: string | null;
  eligible: boolean; reason: string; disks: ApprovalDisk[]
}
export interface StorageApprovalPlan { id: string; confirmation: string; expiresAt: string; disks: ApprovalDisk[]; summary: string[] }
export type BurninLevel=0|1|2|3|4
export type BurninAction='burnin'|'burnin_finish'
export type BurninOrigin='available'|'active'|'manageable'
export interface BurninPlan {id:string;action:BurninAction;origin:BurninOrigin;title:string;nodeName:string;level:BurninLevel;confirmation:string;expiresAt:string;destructive:false;effects:string[];disks:Disk[];image:{name:string;version:string}}
type BurninConfirmation = {planId:string;confirmation:string;exclusiveWindow:true;idempotencyKey:string}
export type BurninDefaultConfirm = BurninConfirmation & {overwriteDisks?:false}
export type BurninActiveStartConfirm = BurninConfirmation & {customerDowntime:true;forceOffFallback?:boolean}
export type BurninActiveFinishConfirm = BurninConfirmation & {powerOnAfter?:boolean}
export interface BurninResult {jobId:string;verdict:'pass'|'warn'|'fail'|'incomplete';reasons:string[];level:BurninLevel;startedAt:string;finishedAt:string;inventoryAt:string|null;image:{name:string;version:string};gpus:Array<{aer?:{correctable:number|null;nonfatal:number|null;fatal:number|null;upstream_correctable:number|null}|null;index:number;pci_bus_id:string;serial:string|null;verdict:string;reasons:string[]}>;skipped:Array<{test:string;gpu_index:number|null;reason?:'not_supported'|'skip'|null}>;reportAvailable:boolean}
export interface GpuDetail {
  model:string; pciBdf:string|null; serial:string|null; uuid?:string|null;
  serialSource?:'ipa'|'burnin'|null; serialObservedAt?:string|null;
  burninSerial?:string; burninSerialObservedAt?:string; serialMismatch?:boolean; serialChanged?:boolean;
}
export interface BurninView {configured:boolean;image:{name:string;version:string}|null;enabled:boolean;reason?:string;finishPending?:boolean;finishEnabled:boolean;finishReason?:string;origin:BurninOrigin|null;startMode:BurninOrigin|null;restorePending:boolean;restoreReason:string;releaseEnabled:boolean;running:{jobId:string;level:BurninLevel;checkpoint:string|null;startedAt:string;deadlineAt:string}|null;latest:BurninResult|null;history:Array<Pick<BurninResult,'jobId'|'verdict'|'level'|'finishedAt'>>}
export interface OfflineRemovalPort { id: string; ip: string }
export interface OfflineRemovalEvidence {
  node: { uuid: string; name: string; provision_state: string; power_state: string | null;
    fault: string | null; maintenance: boolean; maintenance_reason: string | null };
  physicalPortId?: string;
  vifId?: string | null;
  fixedIpPort?: (OfflineRemovalPort & { revision: number | null; mac: string | null; deviceId: string | null; bindingHostId: string | null;
    reservationDescription?: string | null }) | null;
  orphanPortIds?: string[];
}
export interface OfflineRemovalView {
  available: boolean; reason: string | null; message: string | null; evidence: OfflineRemovalEvidence | null;
}
export interface OfflineRemovalPlan {
  id: string; action: 'force_remove'; title: string; nodeUuid: string; nodeName: string;
  releaseIp: boolean; snapshot: OfflineRemovalEvidence; snapshotDigest: string;
  confirmation: string; expiresAt: string; warnings: string[]; retryOf?: string;
}
export interface OfflineRemovalDifference { code: string; id: string }
export type OfflineRemovalRecoveryReasonCode =
  | 'OFFLINE_REMOVAL_UNRESOLVED' | 'OFFLINE_FAILED_NO_WRITE' | 'OFFLINE_CLOSED_PARTIAL'
  | 'OFFLINE_RECONCILE_UNAVAILABLE'
  | 'OFFLINE_RESOLUTION_CONFIRMATION_INVALID' | 'OFFLINE_RESOLUTION_REQUIRES_READBACK';
export interface OfflineRemovalPartialEffects {
  maintenanceSetByJob: boolean;
  maintenanceActive: boolean | null;
  vifDetached: boolean | null;
  fixedPort: { id: string; status: 'released' | 'missing' | 'reserved' | 'present' | 'mismatch'; description?: string } | null;
  leftoverPorts: string[];
}
export interface OfflineRemovalReceipt {
  forced: true; releaseIp: boolean; deleted: boolean; deletedPorts: string[];
  reservedPort: OfflineRemovalPort | null; leftoverPorts: string[]; differences: OfflineRemovalDifference[];
  nodePresent?: boolean;
  offlineEligible?: boolean | null;
  partialEffects?: OfflineRemovalPartialEffects;
}
// The completed response is also used by read-only reconciliation of archived nodes.
export type OfflineRemovalReconcile =
  | { jobId: string; status: 'completed'; receipt: OfflineRemovalReceipt }
  | { jobId: string; status: 'unknown'; differences: OfflineRemovalDifference[]; retryAllowed?: boolean;
      resolutionAllowed?: boolean; resolutionConfirmation?: string; resolutionExpiresAt?: string; partialEffects?: OfflineRemovalPartialEffects };
export interface OfflineRemovalResolveRequest { jobId: string; confirmation: string }
export interface OfflineRemovalResolveResult {
  jobId: string; status: 'failed'; resolution: 'operator_closed_partial'; partialEffects: OfflineRemovalPartialEffects;
}
export interface DemoState {
  offlineRemoval?: OfflineRemovalView | null;
  burnin?:BurninView;
  fleetEnabled?:boolean;
  batchBlocked?:boolean;
  // Blank fleet (AIDC_PILOT_NODE=0) before the first enrollment: placeholder state only.
  noNodes?:boolean;
  storageApproval?: StorageApprovalView;
  ipa?:{expectedKernel:string;expectedRamdisk:string;kernel?:string|null;ramdisk?:string|null;hasEsp?:boolean;hasDeployIso?:boolean};
  fleetBlockers?:Array<{nodeUuid:string;nodeName:string;jobId:string;action:string;status:string}>;
  onboardingStatus?:{pendingOperations:Array<{operationId:string;nodeName:string;status:string;reason?:string}>;oldRemovalPending:string|null;editPending?:string|null;editPendingNodeUuid?:string|null};
  configDrive?:ConfigDriveVersion & {editable:boolean;versions?:ConfigDriveVersion[];pruneWarning?:string};
  power?:PowerView;
  cycle?: {number:number;canStartNext:boolean;decommissioned?:boolean;history:Array<{number:number;closedAt:string;recycleJobId:string}>};
  machine: {
    id: string; name: string; vendor: string; model: string; serial: string;
    managementIp: string; mac: string; bmcUrl: string; cpu: string; cpuThreads: number | null;
    bmcAddress?: string | null; bmcMac?: string | null; deploymentIp?: string; subnetId?: string; pxeMac?: string;
    memoryGiB: number | null; gpus: string[]; disks: Disk[]; provisionState: string;
    gpuDetails?: GpuDetail[];
    powerState: string; lastError: string | null; raidInterface: string; disablePowerOff: boolean;
    enrolled: boolean; metadata: AssetMetadata; hardwareObservedAt?: string; hardwareSource?: string
    record?: { arch: string; bootMode: string; maintenance: boolean; updatedAt: string; source: string }
    raidSummary?: string
  };
  connection: { connected: boolean; checkedAt: string | null; error: string | null; historical: boolean };
  capabilities: { hardwareEnabled: boolean; storageMode: StorageMode; raidEnabled: boolean; raidReason: string;inventoryOnly?:boolean;batchDeploy?:boolean;batchDispatch?:boolean;batchInspect?:boolean;batchReady?:boolean;batchPrepare?:boolean;batchErase?:boolean;batchIp?:boolean;batchRecycle?:boolean;batchAccept?:boolean;batchCycle?:boolean;batchApprove?:boolean;batchReadyWithIp?:boolean;batchAutoDeploy?:boolean;burninFromActive?:boolean;burninFromManageable?:boolean;forceRemoveOffline?:boolean };
  storage?: { mode: StorageMode; configured: boolean; configuredAt: string | null; syncVerified: false; summary: string;target?:StorageTarget|null;deployTarget?:StorageTarget|null };
  stages: Stage[]; jobs: Job[]; evidence: Evidence[];
  assets: Array<{ machine: DemoState['machine']; readOnly: boolean; note: string }>;
  catalog: ImageCatalog;
  quarantine: boolean; updatedAt: string;
}
export interface ActionPlan {
  earlyRecycle?:boolean
  id: string; action: ActionId; title: string; confirmation: string; expiresAt: string;
  destructive: boolean; effects: string[]; disks: Disk[]; nodeName: string; image?: OsImage; storageMode?: StorageMode; retryOf?: string;
  shutdownMayBeNeeded?: boolean; resumeNetworkOnly?: boolean; recycleSourceJobId?: string; recycleReceiptDigest?: string; cycleNumber?:number;storageTarget?:StorageTarget;refreshInventory?:boolean;restoreAvailable?:boolean;configDrive?:ConfigDriveVersion
}
export type CustomerHoldAction = 'hold_start' | 'hold_restore' | 'hold_release'
export interface CustomerHoldSummary {
  imageName: string | null
  raidTarget: Array<{ raidLevel: string; sizeGb: string }>
  disablePowerOff: boolean | null
  vifIds: string[]
}
export interface CustomerHoldView {
  active: boolean
  startedAt: string | null
  savedSummary: CustomerHoldSummary | null
  startEnabled: boolean
  startReason: string
  restoreEnabled: boolean
  restoreReason: string
  releaseEnabled: boolean
  releaseReason: string
  latestJob: (Omit<Job,'action'> & { action: CustomerHoldAction }) | null
}
export type CustomerHoldPlanRequest = { action: CustomerHoldAction }
export type CustomerHoldPlan = Omit<ActionPlan,'action'> & { action: CustomerHoldAction; savedSummary: CustomerHoldSummary | null }
type CustomerHoldConfirmationId = { planId: string; idempotencyKey: string }
export type CustomerHoldStartConfirm = CustomerHoldConfirmationId & {
  confirmation: string; exclusiveWindow: true; customerDowntime: true; forceOffFallback?: boolean
}
export type CustomerHoldRestoreConfirm = CustomerHoldConfirmationId & {
  confirmation: string; exclusiveWindow: true; powerOnAfter?: boolean
}
export type CustomerHoldReleaseConfirm = CustomerHoldConfirmationId & { releaseAcknowledged: true }
export type CustomerHoldConfirmRequest = CustomerHoldStartConfirm | CustomerHoldRestoreConfirm | CustomerHoldReleaseConfirm
export interface Acceptance {
  boot: boolean; network: boolean; rootDisk: boolean; gpu: boolean;
  excludedDisk: boolean; notes: string; raid?: boolean
}

// KVM (2026-10-28). The BMC page cannot be framed (X-Frame-Options DENY /
// frame-ancestors 'none'); the Demo relays only the RFB WebSocket instead.
// POST /demo-api/kvm/session  (x-demo-csrf + x-demo-node; loopback peers only,
//   same rule as onboarding credentials). Credentials are used once to create a
//   Redfish session on the node's registered bmcAddress and are never stored.
export interface KvmSessionRequest { username: string; password: string }
export interface KvmSessionTicket {
  ticket: string          // one-time, 32+ random bytes hex, bound to the node, consumed on first use
  expiresAt: string       // unused tickets expire after 60 s; the Redfish session is then deleted
  bmcHost: string         // display only, e.g. "192.168.1.244"
  nodeUuid: string        // echo of the bound node; the client rejects a mismatch
}
// WebSocket GET /demo-api/kvm/stream?ticket=<ticket>  (same Host/Origin allowlist).
//   Relays raw WebSocket bytes to wss://<bmc>/kvm/0 with X-Auth-Token; the browser
//   speaks RFB (noVNC). Closing either side closes both and deletes the session.
// POST /demo-api/kvm/close { ticket }  best-effort early teardown (idempotent).
export interface KvmCloseRequest { ticket: string }
// POST /demo-api/kvm/status, /resume and /logout use the screen's node header and an empty body.
export interface KvmRetentionStatus { retained: boolean; idleMinutes: number; idleRemainingMs?: number | null; code?: 'KVM_LOGIN_REQUIRED' }
