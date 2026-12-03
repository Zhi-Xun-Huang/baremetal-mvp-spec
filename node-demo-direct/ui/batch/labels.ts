// Shared batch reason-code table and issue/result formatting (S1).
// Values are raw zh-TW source strings; callers pass their own tr() (from
// ui/i18n) so this module stays free of Vue/i18n imports and remains directly
// testable from node (type-stripping needs explicit .ts on relative imports,
// while vue-tsc forbids them without allowImportingTsExtensions — so this
// module imports nothing). Where the same code previously carried different
// texts, the batch board's (BatchProgressBoard.vue) wording is canonical.

import type { BatchPreflightIssue } from '../../contracts/demo-api'

export const BATCH_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  // Auto-deploy chain
  AUTO_DISKS_NOT_APPROVED: '請先核定這台機器的磁碟',
  AUTO_DISKS_MISMATCH: '本次盤點與核定的磁碟 WWN、序號或顆數不符',
  AUTO_REQUIRES_MANAGEABLE_OFF: '全自動部署需要 manageable 或 available、關機的機器；已部署的機器請先退役回收',
  AUTO_PREPARE_REQUIRED: '請先完成第 2 步回收至可管理',
  AUTO_IP_CONFLICT: '請核對部署 IP 與網卡，批次部署 IP 不可重複',
  AUTO_CYCLE_DECOMMISSIONED: '這台機器已退出或正在退出，不能開始新一輪',
  AUTO_RECONCILIATION_REQUIRED: '本段有結果待核對，已停止後續步驟',
  AUTO_CHAIN_EXPIRED: '全自動流程已達 12 小時上限',
  AUTO_STAGE_EXPIRED: '已超過下一段的 30 分鐘啟動期限',
  AUTO_STAGE_FAILED: '無法安全完成階段切換，請核對狀態',
  AUTO_NO_MEMBERS: '沒有機器符合後續步驟資格',
  AUTO_MEMBER_FAILED: '本段操作未完成',
  // Naming / image / template / ConfigDrive
  BATCH_NAMING_INVALID: '請核對主機命名規則或逐台主機名稱格式與唯一性',
  BATCH_IMAGE_INCONSISTENT: '各節點映像基準不一致，請更新映像目錄',
  BATCH_CONFIGDRIVE_INVALID: '無法產生部署 ConfigDrive',
  BATCH_TEMPLATE_INVALID: '共用範本無效；請檢查 YAML、登入設定及密碼雜湊',
  // Framework (plan / store / dispatch / recovery)
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  BATCH_IN_PROGRESS: '批次進行中或待核對，其他寫入暫停',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  BATCH_STOPPED_BEFORE_EXECUTE: '批次已停止，這台未送出',
  BATCH_STORAGE_TARGET_INVALID: '所選儲存目標無效或不相容',
  BATCH_MEMBER_DRIFT: '本機部署基準已變更',
  BATCH_PLAN_DRIFT: '批次基準已變更，請重新準備整批計畫',
  BATCH_CHILD_PLAN_MISMATCH: '子計畫與批次凍結值不符',
  BATCH_JOB_UNKNOWN: '單機部署工作結果不明（unknown）',
  BATCH_JOB_FAILED_NO_WRITES: '單機部署失敗（未發生寫入）',
  BATCH_JOB_FAILED_WRITES_UNCERTAIN: '單機部署失敗（寫入狀態需人工核對）',
  BATCH_LOCAL_RESULT_UNCERTAIN: '本機派發結果未確認',
  BATCH_DIGEST_MISMATCH: '批次計畫摘要不符',
  BATCH_MEMBER_BLOCKED: '本機部署前檢查未通過',
  BATCH_CONFIGDRIVE_MISMATCH: '批次 ConfigDrive 內容與凍結摘要不符',
  BATCH_CONFIGDRIVE_VERSIONS_FULL: '節點的 ConfigDrive 版本已達上限，請先刪除舊版本',
  BATCH_DISPATCH_EXPIRED: '批次派發期限已過',
  BATCH_HARDWARE_DISABLED: '操作服務已停用',
  BATCH_MEMBER_MISSING: '找不到批次節點',
  BATCH_LIVE_READ_FAILED: '無法取得節點最新狀態',
  BATCH_INVENTORY_RUN_REQUIRED: '盤點缺少可追溯的 run ID，請重新盤點',
  BATCH_JOB_BINDING_MISMATCH: '單機工作綁定與批次凍結值不符',
  BATCH_CHILD_PRECHECK_FAILED: '單機部署前置檢查未通過',
  BATCH_CANCELLED: '已取消（尚未開始派發）',
  BATCH_RESTART_PAUSED: '服務曾重啟，批次已暫停自動派發',
  BATCH_ADMISSION_INTERRUPTED: '派發入場時服務中斷',
  BATCH_JOB_RESTART_UNKNOWN: '服務重啟時單機部署結果未確認',
  BATCH_ADMISSION_NOT_STARTED: '服務中斷前尚未送出部署（未啟動）',
  BATCH_JOB_STILL_UNRESOLVED: '單機部署工作尚未結束或仍待核對',
  BATCH_RESUME_FAILED: '單機工作續等核對失敗',
  BATCH_RECOVERY_READ_FAILED: '核對時讀取節點紀錄失敗',
  BATCH_CLOSED_NOT_STARTED: '批次結案時尚未啟動，已取消',
  BATCH_ACTION_UNKNOWN: '批次動作未註冊或結果待核對',
  BATCH_INPUT_INVALID: '批次輸入欄位不符，請核對後重試',
  BATCH_CONSENT_REQUIRED: '請輸入確認碼並勾選所需的批次同意',
  BATCH_CONFIRMATION_INVALID: '批次確認欄位或冪等識別碼格式不符',
  BATCH_IDEMPOTENCY_CONFLICT: '冪等識別碼已用於其他請求，請改用新的識別碼',
  BATCH_OPERATOR_MISMATCH: '只能確認自己建立的計畫',
  BATCH_OPERATOR_REQUIRED: '需要可核對的操作者身分',
  BATCH_PLAN_EXPIRED: '計畫已過期，請重新準備',
  BATCH_PLAN_UNAVAILABLE: '計畫不存在或已使用，請重新準備',
  BATCH_NOT_FOUND: '找不到指定批次',
  BATCH_CAPTURE_INVALID: '批次擷取結果不符合框架邊界',
  BATCH_RECOVERY_BUSY: '批次目前不可核對或已有核對進行中',
  BATCH_RECOVERY_STOPPED: '核對服務已停止',
  BATCH_CONCURRENCY_INVALID: '批次並行設定不符',
  BATCH_CLOSE_BUSY: '請先完成核對並等待入場或執行中的成員停止',
  BATCH_CLOSE_CONFIRMATION_INVALID: '請確認未知機器的轉交並輸入正確確認碼',
  BATCH_CLOSE_UNFENCED: '未知機器缺少有效的單機圍欄，請先核對',
  BATCH_CANCEL_INVALID: '取消只接受指定批次，不接受其他參數',
  BATCH_CHAIN_NOT_CANCELLABLE: '流程已結束',
  // Batch prepare (step 2)
  BATCH_PREPARE_FAILED: '回收失敗；請到單機頁查看',
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  PREPARE_RETRY_SINGLE_NODE: '上次回收未完成，請到單機頁重新嘗試',
  ACTIVE_OS_WILL_STOP: '這台目前是 active，回收會結束現有 OS',
  POWER_ON_SHUTDOWN: '這台開機中，回收會先要求正常關機',
  // Batch inspect (step 3)
  BATCH_INSPECT_FAILED: '盤點失敗；請到單機頁查看並重試',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  INSPECT_RETRY_SINGLE_NODE: '上次盤點未完成，請到單機頁重新嘗試',
  INVENTORY_EXPIRING: '盤點快過期，請盡快送出；過期的機器會在入場時被擋下',
  // Batch disk approval (3b)
  APPROVAL_PILOT_FIXED: '固定試點機器使用既有磁碟設定，不需要核定',
  APPROVAL_ALREADY_APPROVED: '這台機器的磁碟已核定',
  APPROVAL_DISKS_INVALID: '無法核對本次盤點的完整磁碟清單，請檢查第 3 步硬體盤點',
  APPROVAL_REPORT_CHANGED: '盤點報告已變更，請重新核定',
  APPROVAL_CHILD_CHANGED: '單機核定計畫已失效，請重新準備',
  BATCH_APPROVE_FAILED: '磁碟核定未完成，請更新節點狀態後核對',
  BATCH_APPROVE_RESULT_UNCERTAIN: '批次核定結果待核對，請更新節點狀態，本計畫不可重送執行',
  BATCH_PLAN_NOT_FOUND: '找不到指定的批次核定計畫',
  // Batch erase (step 4)
  BATCH_ERASE_FAILED: '擦除失敗；請到單機頁查看',
  ERASE_STAGE_UNAVAILABLE: '目前狀態不可執行擦除',
  ERASE_RETRY_SINGLE_NODE: '上次擦除未完成，請到單機頁重新嘗試',
  ERASE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  ERASE_REQUIRES_MANAGEABLE_OFF: '擦除需要 manageable、關機且非 maintenance 的機器',
  BATCH_DUPLICATE_BMC_SYSTEM: '同一批有多台機器指向相同的 BMC 系統',
  BATCH_DUPLICATE_DISK_WWN: '同一批有多台機器的核定磁碟 WWN 重複',
  // Batch ready (step 5)
  BATCH_READY_FAILED: '網路準備失敗；請到單機頁查看並重試',
  READY_STAGE_UNAVAILABLE: '目前狀態不可執行網路與部署準備',
  READY_RETRY_SINGLE_NODE: '上次網路準備未完成，請到單機頁重新嘗試',
  // Batch deploy (step 6)
  DEPLOY_STAGE_UNAVAILABLE: '請在單機頁完成部署前步驟或處理原部署工作',
  NODE_NOT_READY: '需要閒置、關機且可部署的 available 節點',
  INVENTORY_STALE: '請重新取得本機硬體盤點',
  INVENTORY_IDENTITY_MISMATCH: '盤點報告不屬於這台機器',
  STORAGE_TARGET_UNAVAILABLE: '缺少可用的已核定儲存目標',
  RAID_TOPOLOGY_UNSUPPORTED: '目前 IPA 不支援此 RAID1 部署拓撲',
  IMAGE_CATALOG_UNAVAILABLE: '請先更新核准映像目錄',
  IMAGE_NOT_APPROVED: '所選映像不在本機目前的核准目錄',
  RAID_IMAGE_NOT_READY: '映像尚未核對 RAID1 開機需求',
  // Batch accept (step 7)
  BATCH_ACCEPT_FAILED: '驗收失敗；請到單機頁查看',
  ACCEPT_STAGE_UNAVAILABLE: '目前狀態不可執行驗收',
  ALREADY_ACCEPTED: '本輪已驗收',
  BATCH_ACCEPT_RAID_REQUIRED: '目前儲存模式需要 OS RAID 驗收',
  // Batch recycle (step 8)
  BATCH_RECYCLE_FAILED: '退役回收失敗；請到單機頁查看',
  RECYCLE_STAGE_UNAVAILABLE: '目前狀態不可執行退役回收',
  RECYCLE_RETRY_SINGLE_NODE: '上次退役回收未完成，請到單機頁重新嘗試',
  RECYCLE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  RECYCLE_STORAGE_MODE_INVALID: '目前儲存模式無法核對',
  RECYCLE_ACCEPTANCE_INVALID: '驗收紀錄不完整或不屬於這台機器的本輪流程，請先重新完成第 7 步驗收。',
  EARLY_RECYCLE: '本輪尚未交付驗收，回收會中止本輪',
  // Batch IP
  BATCH_IP_FAILED: '部署 IP 設定失敗；請到單機頁查看',
  IP_REQUIRES_IDLE_NODE: '已部署或使用中的機器不能改部署 IP',
  IP_PILOT_FIXED: '固定試點機的部署 IP 不可變更',
  BATCH_DUPLICATE_IP: '同一批次不可使用重複的 IP',
  IP_IN_USE_BY_NODE: '新 IP 已登記給另一台機器',
  IP_IN_USE_BY_PORT: '新 IP 已由其他 Neutron port 使用',
  IP_INVALID: '請輸入私有 IPv4 位址',
  IP_OUTSIDE_SUBNET: '新 IP 不在此機器的子網內',
  IP_SUBNET_MISMATCH: '新 IP 與指定的部署子網不符',
  IP_SUBNET_UNKNOWN: '部署子網尚未同步，請先到部署網路分頁讀取子網',
  IP_RESERVED_ADDRESS: '新 IP 是網路、廣播或閘道位址',
  IP_OUTSIDE_ALLOCATION_POOL: '新 IP 不在可配置範圍內',
  IP_SUBNET_UNAVAILABLE: '無法核對 Neutron 子網與可配置範圍',
  IP_NETWORK_DRIFT: '部署 IP 或網路基準已改變，請重新準備',
  IP_NETWORK_READ_FAILED: '無法核對部署 IP 與網路狀態',
  IP_OLD_PORT_IDENTITY_CHANGED: '無法證明舊 port 屬於這台機器',
  IP_OLD_PORT_AMBIGUOUS: '舊 MAC 無法唯一對應已綁定的 port',
  IP_VIF_DETACH_NOT_CONFIRMED: '解除舊 VIF 狀態未確認',
  IP_PORT_DELETE_NOT_CONFIRMED: '刪除舊 port 狀態未確認',
  IP_MANAGE_NOT_CONFIRMED: '轉為可管理狀態未確認',
  IP_NETWORK_PARTIALLY_RELEASED: '舊網路已部分解除',
  // Batch local (accept / cycle shared)
  BATCH_LOCAL_FAILED: '本機操作未完成，請更新狀態後核對',
  BATCH_LOCAL_REJECTED: '本機操作被拒絕，請核對目前狀態',
  CYCLE_CHANGED: '輪次已改變，請重新檢查',
  CYCLE_NOT_READY: '尚未準備好開始新一輪',
  // Preflight / node codes
  ADMINISTRATIVE_PENDING: '行政工作進行中',
  NODE_NOT_FOUND: '找不到指定節點',
  NODE_NOT_ENROLLED: '請先完成機器入庫',
  INVENTORY_ONLY: '請先核定這台機器的儲存與部署設定',
  HARDWARE_DISABLED: '操作服務尚未啟用',
  JOB_UNKNOWN: '上次操作結果不明，請先逐台核對',
  JOB_IN_PROGRESS: '本機正在受理或執行工作',
  BURNIN_OPEN: '請先收尾 GPU 跑測',
  CUSTOMER_HOLD: '客戶機圍欄中',
  SNAPSHOT_REFRESH_REQUIRED: '需更新狀態',
  SNAPSHOT_IDENTITY_MISMATCH: '節點快照身分不符',
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
  DUPLICATE_FIXED_IP: '所選節點使用相同的固定 IP',
  DUPLICATE_VIF: '所選節點使用相同的 VIF',
  DUPLICATE_MAC: '所選節點使用相同的部署網卡 MAC',
  // Burn-in gate
  BURNIN_NONE: '尚無自動 GPU 跑測判定',
  BURNIN_MANUAL_ONLY: 'Level 0 手動模式沒有自動判定',
  BURNIN_WARN: '最近一次 GPU 跑測有警告',
  BURNIN_FAIL: '最近一次 GPU 跑測未通過',
  BURNIN_INCOMPLETE: '最近一次 GPU 跑測判定不完整',
  // Deploy preflight identities
  VIF_REQUIRED: '節點需要單一有效的部署 VIF',
  NETWORK_IDENTITY_UNAVAILABLE: '本機缺少有效的固定 IP 或部署網卡 MAC',
})

export type Tr = (source: string, params?: Record<string, string | number>) => string

// Inventory-expiry warnings embed a dynamic minute count; translate them as a
// parameterised message so English renders naturally.
export function translateIssueMessage(message: string, tr: Tr): string {
  const m = /^盤點將於 (\d+) 分鐘內過期，過期後這台會在入場時被擋下$/.exec(message)
  if (m) {
    return tr('盤點將於 {minutes} 分鐘內過期，過期後這台會在入場時被擋下', { minutes: m[1]! })
  }
  return tr(message)
}

export function formatIssue(issue: BatchPreflightIssue, tr: Tr): string {
  if (issue.code.endsWith('_STAGE_UNAVAILABLE') && issue.message && issue.message !== issue.code) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  // Duplicate-collision reasons carry per-batch node lists in the message;
  // they must render verbatim (message wins), matching the recycle dialog's
  // existing special case. The static label only covers code-only rendering.
  if ((issue.code === 'BATCH_DUPLICATE_BMC_SYSTEM' || issue.code === 'BATCH_DUPLICATE_DISK_WWN')
      && issue.message && issue.message !== issue.code) {
    return `${issue.message}（${issue.code}）`
  }
  const known = BATCH_REASON_LABELS[issue.code]
  if (issue.code === 'INVENTORY_EXPIRING' && issue.message && issue.message !== issue.code) {
    return `${tr(known!)}：${translateIssueMessage(issue.message, tr)}（${issue.code}）`
  }
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${translateIssueMessage(issue.message, tr)}（${issue.code}）`
  return issue.code
}

// Result row of a local batch write (accept / cycle). Backend messages pass
// through tr(); known codes without a message fall back to the shared table.
export function formatResultError(res: { code?: string; message?: string }, tr: Tr): string {
  if (res.message) {
    return res.code ? `${tr(res.message)}（${res.code}）` : tr(res.message)
  }
  const label = res.code ? BATCH_REASON_LABELS[res.code] : undefined
  if (label) {
    return `${tr(label)}（${res.code}）`
  }
  return res.code || tr('操作失敗')
}

// Lifecycle step names and numbers (ui/batch shared). Source of truth:
// server/domain.mjs `actions` order — step 2 prepare, 3 inspect, 4 erase,
// 5 ready, 6 deploy, 7 accept, 8 recycle. approve (3b) and ip are not numbered
// lifecycle steps.
export interface BatchStepInfo {
  id: string
  step: number | null
  title: string
}

export const BATCH_STEPS: Readonly<Record<string, BatchStepInfo>> = Object.freeze({
  prepare: { id: 'prepare', step: 2, title: '回收至可管理' },
  inspect: { id: 'inspect', step: 3, title: '盤點' },
  approve: { id: 'approve', step: null, title: '磁碟核定' },
  erase: { id: 'erase', step: 4, title: '擦除' },
  reinspect: { id: 'reinspect', step: 3, title: '重新盤點' },
  ip: { id: 'ip', step: null, title: '設定 IP' },
  ready: { id: 'ready', step: 5, title: '網路準備' },
  deploy: { id: 'deploy', step: 6, title: '部署' },
  accept: { id: 'accept', step: 7, title: '驗收' },
  recycle: { id: 'recycle', step: 8, title: '退役回收' },
})

// Step heading with lifecycle step number (retained for existing consumers/unit tests).
export function batchStepHeading(stage: string, tr: Tr): string {
  const info = BATCH_STEPS[stage]
  if (!info) return stage
  return info.step === null ? tr(info.title) : tr(`第 ${info.step} 步：${info.title}`)
}

// Plain stage title without lifecycle step number, used by the auto-deploy chain progress card (T207b).
export function batchStepTitle(stage: string, tr: Tr): string {
  const info = BATCH_STEPS[stage]
  if (!info) return stage
  return tr(info.title)
}
