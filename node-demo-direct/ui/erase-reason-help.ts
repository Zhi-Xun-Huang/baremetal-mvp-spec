// Pure bilingual helper mapping audited erase/clean/inventory job result codes
// to zh-TW i18n keys (translated via tr() using ui/locales/components.en.ts).

export interface JobResultHelp {
  summaryKey: string
  hintKey: string
}

const SATA_BLOCKED: JobResultHelp = {
  summaryKey: 'SATA 磁碟身分比對、Sanitize 能力或安全狀態未通過檢查（寫入前阻擋）',
  hintKey: '請確認 SATA 磁碟支援 ATA Sanitize Block Erase、未啟用安全密碼鎖且處於 Sanitize Idle (SD0)，並核對 IPA 映像版本與磁碟型號／序號。',
}

const TOPOLOGY_OR_PATH_UNSUPPORTED: JobResultHelp = {
  summaryKey: '磁碟連接拓樸或裝置路徑不受支援（寫入前阻擋）',
  hintKey: '請確認磁碟為直連 SATA／PCIe NVMe 實體碟，而非經由硬體 RAID 卡、虛擬碟或未支援的多重路徑呈現。',
}

const NVME_SHARED_NS: JobResultHelp = {
  summaryKey: 'NVMe Namespace 處於多控制器共享或 SR-IOV 啟用狀態（寫入前阻擋）',
  hintKey: '請確認該 NVMe 僅單埠連接至本機、SR-IOV VF 為 0 且次要虛擬控制器皆為離線。',
}

const NVME_TOPOLOGY: JobResultHelp = {
  summaryKey: 'NVMe 控制器或多重路徑拓樸無法確認為單機獨占（寫入前阻擋）',
  hintKey: '請確認企業級雙埠 NVMe 僅單一通道連接本機，且未經由不支援的虛擬化交換路徑。',
}

const NVME_SINGLE_NS: JobResultHelp = {
  summaryKey: '無法證明 NVMe 僅含單一有效 Namespace 或 Format 影響範圍（寫入前阻擋）',
  hintKey: '請先檢查該 NVMe 控制器的已配置 Namespace 清單與 FNA 屬性。',
}

const UNSUPPORTED_STACK: JobResultHelp = {
  summaryKey: '磁碟上仍存在不受自動停用支援的既有儲存堆疊或裝置映射（寫入前阻擋）',
  hintKey: '請確認目標磁碟未含加密碟 (dm-crypt)、快照、跨碟區外部 VG 或使用中的掛載點，並確認 IPA 已更新至支援對應 LVM 結構的版本。',
}

const VG_SCOPE_BLOCKED: JobResultHelp = {
  summaryKey: '既有 LVM 磁碟群組跨及未選取磁碟或缺損實體磁碟（寫入前阻擋）',
  hintKey: '請確認全機屬於同一 VG 的實體磁碟皆已納入核定清單且無缺盤。',
}

const BUSY_OR_MOUNTED: JobResultHelp = {
  summaryKey: '目標磁碟或其延伸分割區仍被掛載、Swap 或程序開啟中（寫入前阻擋）',
  hintKey: '請確認救援／盤點環境未掛載目標磁碟或開啟相關區塊裝置後再重試。',
}

const DM_OPEN_UNKNOWN: JobResultHelp = {
  summaryKey: 'LVM 映射的開啟計數與上層映射數不符或無法確認（寫入前阻擋，尚未寫入任何磁碟）',
  hintKey: '常見於 thin pool／cinder-volumes 等多層 LVM 結構。請確認 IPA 映像已更新至支援多層 LVM 停用的版本；若已是新版仍被阻擋，代表有未知程序或核心元件持有該映射，請核對保留的擦除報告（usage_latest）。不要手動執行 dmsetup remove --force，也不要直接重試。',
}

const CLEAN_FAILED: JobResultHelp = {
  summaryKey: 'Ironic 清洗步驟執行失敗（已確定停止）',
  hintKey: '請檢視上方工作日誌與 IPA 清洗紀錄以排除硬體、網路或映像問題後重試。',
}

const INVENTORY_MISSING: JobResultHelp = {
  summaryKey: '未收到與本次作業相符的最新 IPA 盤點報告',
  hintKey: '請確認裸機 PXE 網卡與報告回傳網路路由正常（未被其他網卡 DHCP 預設閘道搶走）後重試。',
}

const WRITE_UNCERTAIN: JobResultHelp = {
  summaryKey: 'OpenStack 寫入或長時等待結果無法確認（非確定失敗）',
  hintKey: '請先重新查詢節點最新狀態或核對 Ironic 實際狀態，切勿在確認前盲目重送破壞性操作。',
}

export const JOB_RESULT_HELP_MAP: Readonly<Record<string, JobResultHelp>> = Object.freeze({
  SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED: SATA_BLOCKED,
  SATA_TOPOLOGY_UNSUPPORTED: TOPOLOGY_OR_PATH_UNSUPPORTED,
  DISK_PATH_UNSUPPORTED: TOPOLOGY_OR_PATH_UNSUPPORTED,
  SHARED_NAMESPACE_NOT_ALLOWED: NVME_SHARED_NS,
  NVME_TOPOLOGY_UNKNOWN: NVME_TOPOLOGY,
  OTHER_OR_UNKNOWN_SUBSYSTEM_CONTROLLER: NVME_TOPOLOGY,
  NVME_SINGLE_NAMESPACE_NOT_PROVEN: NVME_SINGLE_NS,
  FORMAT_SCOPE_UNKNOWN: NVME_SINGLE_NS,
  NOT_A_SIMPLE_LVM_MAP: UNSUPPORTED_STACK,
  UNSUPPORTED_DM_TARGET: UNSUPPORTED_STACK,
  UNSUPPORTED_DM_TABLE: UNSUPPORTED_STACK,
  UNKNOWN_DM_UUID: UNSUPPORTED_STACK,
  UNSUPPORTED_ACTIVE_STACK: UNSUPPORTED_STACK,
  ACTIVE_STORAGE_STACK: UNSUPPORTED_STACK,
  VG_PV_OUTSIDE_ERASE_SCOPE: VG_SCOPE_BLOCKED,
  CROSS_SCOPE_DEPENDENCY: VG_SCOPE_BLOCKED,
  VG_INCOMPLETE_OR_MISSING_PV: VG_SCOPE_BLOCKED,
  MOUNTED: BUSY_OR_MOUNTED,
  MOUNTED_TARGET_OR_DESCENDANT: BUSY_OR_MOUNTED,
  HAS_HOLDERS: BUSY_OR_MOUNTED,
  DEVICE_OPEN_BY_PROCESS: BUSY_OR_MOUNTED,
  DM_OPEN_OR_UNKNOWN: DM_OPEN_UNKNOWN,
  ACTIVE_SWAP: BUSY_OR_MOUNTED,
  ACTIVE_OR_UNKNOWN_SWAP: BUSY_OR_MOUNTED,
  CLEAN_STEP_FAILED: CLEAN_FAILED,
  MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND: INVENTORY_MISSING,
  CLI_WRITE_RESULT_UNCERTAIN: WRITE_UNCERTAIN,
})

function extractReasonCode(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const upper = trimmed.toUpperCase()
  if (Object.hasOwn(JOB_RESULT_HELP_MAP, upper)) return upper
  const match = /^([A-Z][A-Z0-9_]{2,})(?:[\s:(（]|$)/.exec(upper)
  return match ? match[1]! : ''
}

export function getJobResultHelp(
  result: string | null | undefined,
  status?: string,
): JobResultHelp | null {
  if (status === 'completed') return null
  if (typeof result !== 'string' || !result.trim()) return null
  const code = extractReasonCode(result)
  if (!code) return null
  return JOB_RESULT_HELP_MAP[code] ?? null
}
