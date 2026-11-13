// Pure presentation contract. No real node records, addresses or credentials.
export type ActionId = 'enroll' | 'prepare' | 'inspect' | 'erase' | 'ready' | 'deploy' | 'accept' | 'recycle'
export type StorageMode = 'direct' | 'raid1'
export interface StorageTarget {kind:'disk'|'raid';memberWwns:string[]}
export interface ConfigDriveVersion {id:string;sha256:string;sizeBytes?:number;savedAt?:string}
export interface ConfigDriveDocument {version:ConfigDriveVersion;text:string}
export type StageStatus = 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'unknown' | 'blocked'
export interface Disk { model: string; serial: string; wwn: string; sizeBytes: number; role: string }
export interface Evidence { id: string; title: string; status: 'verified' | 'partial' | 'pending' | 'completed' | 'failed' | 'unknown'; observedAt: string; summary: string; source: string
  kind?: 'job' | 'inventory' | 'acceptance' | 'historical'; cycleNumber?: number }
export interface Stage {
  id: ActionId; title: string; description: string; status: StageStatus; reason: string;
  destructive: boolean; enabled: boolean; buttonLabel: string; retryOf?: string; networkOnly?: boolean;refreshInventory?:boolean
}
export interface JobEvent { at: string; message: string; kind: 'info' | 'success' | 'warning' | 'error' }
export interface Job {
  id: string; action: ActionId; title: string; status: StageStatus | 'queued'; createdAt: string;
  finishedAt: string | null; events: JobEvent[]; result: string; retryOf?: string | null; retriedBy?: string | null; resumeNetworkOnly?: boolean; cycleNumber?:number;refreshInventory?:boolean
}
export interface AssetMetadata { customer: string; site: string; rack: string; owner: string; notes: string }
export interface OsImage {
  id: string; name: string; distro: string; variant: string; architecture: string;
  sha512: string; virtualSizeBytes: number; minDiskGiB: number; approvalSource: string;
  architectureSource: string; rootfsUuid?: string | null; raidImageReady?: boolean; raidImageReason?: string;
}
export interface ImageCatalog { images: OsImage[]; checkedAt: string | null; error: string | null; notice: string }
export interface ApprovalDisk { wwn: string; serial: string; model: string; transport: string; sizeBytes: number }
// New-node storage approval: the full disk set from this node's own fresh report.
export interface StorageApprovalView {
  required: boolean; approved: boolean; approvedAt: string | null; inventoryCapturedAt: string | null;
  eligible: boolean; reason: string; disks: ApprovalDisk[]
}
export interface StorageApprovalPlan { id: string; confirmation: string; expiresAt: string; disks: ApprovalDisk[]; summary: string[] }
export interface DemoState {
  fleetEnabled?:boolean;
  storageApproval?: StorageApprovalView;
  ipa?:{expectedKernel:string;expectedRamdisk:string;kernel?:string|null;ramdisk?:string|null;hasEsp?:boolean;hasDeployIso?:boolean};
  fleetBlockers?:Array<{nodeUuid:string;nodeName:string;jobId:string;action:string;status:string}>;
  onboardingStatus?:{pendingOperations:Array<{operationId:string;nodeName:string;status:string;reason?:string}>;oldRemovalPending:string|null;editPending?:string|null;editPendingNodeUuid?:string|null};
  configDrive?:ConfigDriveVersion & {editable:boolean};
  cycle?: {number:number;canStartNext:boolean;history:Array<{number:number;closedAt:string;recycleJobId:string}>};
  machine: {
    id: string; name: string; vendor: string; model: string; serial: string;
    managementIp: string; mac: string; bmcUrl: string; cpu: string; cpuThreads: number | null;
    bmcAddress?: string | null; bmcMac?: string | null; deploymentIp?: string; pxeMac?: string;
    memoryGiB: number | null; gpus: string[]; disks: Disk[]; provisionState: string;
    gpuDetails?: Array<{model:string;pciBdf:string|null;serial:string|null;uuid?:string|null}>;
    powerState: string; lastError: string | null; raidInterface: string; disablePowerOff: boolean;
    enrolled: boolean; metadata: AssetMetadata; hardwareObservedAt?: string; hardwareSource?: string
    record?: { arch: string; bootMode: string; maintenance: boolean; updatedAt: string; source: string }
    raidSummary?: string
  };
  connection: { connected: boolean; checkedAt: string | null; error: string | null; historical: boolean };
  capabilities: { hardwareEnabled: boolean; storageMode: StorageMode; raidEnabled: boolean; raidReason: string;inventoryOnly?:boolean };
  storage?: { mode: StorageMode; configured: boolean; configuredAt: string | null; syncVerified: false; summary: string;target?:StorageTarget|null;deployTarget?:StorageTarget|null };
  stages: Stage[]; jobs: Job[]; evidence: Evidence[];
  assets: Array<{ machine: DemoState['machine']; readOnly: boolean; note: string }>;
  catalog: ImageCatalog;
  quarantine: boolean; updatedAt: string;
}
export interface ActionPlan {
  id: string; action: ActionId; title: string; confirmation: string; expiresAt: string;
  destructive: boolean; effects: string[]; disks: Disk[]; nodeName: string; image?: OsImage; storageMode?: StorageMode; retryOf?: string;
  resumeNetworkOnly?: boolean; recycleSourceJobId?: string; recycleReceiptDigest?: string; cycleNumber?:number;storageTarget?:StorageTarget;refreshInventory?:boolean;restoreAvailable?:boolean;configDrive?:ConfigDriveVersion
}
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
