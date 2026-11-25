<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { tr, locale } from '../i18n'
import { demoApi } from '../client'
import type {
  BatchDeployBatch,
  BatchMemberStatus,
  BatchPreflightIssue,
  BatchRunStatus,
} from '../../contracts/demo-api'

const props = defineProps<{
  batches: BatchDeployBatch[]
  batchDispatchEnabled: boolean
  hardwareEnabled: boolean
  busy: boolean
  focusBatchId?: string
  focusRequest?: number
}>()

const emit = defineEmits<{
  (e: 'updated', batch: BatchDeployBatch): void
  (e: 'select-node', nodeUuid: string): void
}>()

type BatchActionType = BatchDeployBatch['action']
type ActionFilterValue = 'all' | BatchActionType

const ACTION_LABELS: Record<BatchActionType, string> = {
  batch_prepare: '回收至可管理',
  batch_inspect: '盤點',
  batch_erase: '擦除',
  batch_ip: '設定 IP',
  batch_ready: '網路準備',
  batch_deploy: '部署',
  batch_recycle: '退役回收',
}

const ACTION_FILTER_ORDER: BatchActionType[] = [
  'batch_prepare',
  'batch_inspect',
  'batch_erase',
  'batch_ip',
  'batch_ready',
  'batch_deploy',
  'batch_recycle',
]

const PRIORITY_STATUSES = new Set<BatchRunStatus>([
  'confirmed',
  'dispatching',
  'draining',
  'paused_restart',
  'needs_reconciliation',
])

const DEFAULT_HISTORY_LIMIT = 20

const selectedBatchId = ref('')
const filterAction = ref<ActionFilterValue>('all')
const showAllHistory = ref(false)
const localBusy = ref(false)
const boardError = ref('')

const knownBatchIds = new Set<string>()
let initializedHistory = false

/* ---------- Close unresolved dialog ---------- */
const closeDialogOpen = ref(false)
const closeAcknowledge = ref(false)
const closeCode = ref('')
const closeError = ref('')

function batchTimestamp(batch: BatchDeployBatch): number {
  const parsed = Date.parse(batch.confirmedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function pickNewestBatch(list: BatchDeployBatch[]): BatchDeployBatch | null {
  if (!list.length) return null
  let best = list[0]!
  let bestTs = batchTimestamp(best)
  for (let i = 1; i < list.length; i++) {
    const candidate = list[i]!
    const ts = batchTimestamp(candidate)
    if (ts > bestTs) {
      best = candidate
      bestTs = ts
    }
  }
  return best
}

function isPriorityBatch(batch: BatchDeployBatch): boolean {
  return PRIORITY_STATUSES.has(batch.status)
}

function isReconcileBatch(batch: BatchDeployBatch): boolean {
  return batch.status === 'paused_restart' || batch.status === 'needs_reconciliation'
}

const sortedBatches = computed<BatchDeployBatch[]>(() => {
  return props.batches
    .map((batch, index) => ({
      batch,
      index,
      priority: isPriorityBatch(batch) ? 1 : 0,
      ts: batchTimestamp(batch),
    }))
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority
      if (a.ts !== b.ts) return b.ts - a.ts
      return a.index - b.index
    })
    .map(entry => entry.batch)
})

const filteredSortedBatches = computed<BatchDeployBatch[]>(() => {
  if (filterAction.value === 'all') return sortedBatches.value
  return sortedBatches.value.filter(b => b.action === filterAction.value)
})

const visibleSelectBatches = computed<BatchDeployBatch[]>(() => {
  const list = filteredSortedBatches.value
  if (showAllHistory.value || list.length <= DEFAULT_HISTORY_LIMIT) {
    return list
  }
  const top = list.slice(0, DEFAULT_HISTORY_LIMIT)
  if (!selectedBatchId.value || top.some(b => b.batchId === selectedBatchId.value)) {
    return top
  }
  const selected = list.find(b => b.batchId === selectedBatchId.value)
  return selected ? [...top, selected] : top
})

const remainingHistoryCount = computed(() => {
  if (showAllHistory.value) return 0
  return Math.max(0, filteredSortedBatches.value.length - visibleSelectBatches.value.length)
})

const hasMoreHistory = computed(() => remainingHistoryCount.value > 0)

const selectDisplayValue = computed(() => {
  if (!selectedBatchId.value) return ''
  return visibleSelectBatches.value.some(b => b.batchId === selectedBatchId.value)
    ? selectedBatchId.value
    : ''
})

function onSelectBatch(val: string) {
  if (val) {
    selectedBatchId.value = val
  }
}

function onFilterChange() {
  showAllHistory.value = false
  const filtered = filteredSortedBatches.value
  if (!filtered.length) return
  if (!filtered.some(b => b.batchId === selectedBatchId.value)) {
    const newest = pickNewestBatch(filtered)
    if (newest) {
      selectedBatchId.value = newest.batchId
    }
  }
}

let appliedFocusRequest = 0
function applyFocusedBatch() {
  const targetId = props.focusBatchId
  const req = props.focusRequest ?? 0
  if (!targetId || req <= 0 || req === appliedFocusRequest) return
  const target = props.batches.find(b => b.batchId === targetId)
  if (!target) return
  appliedFocusRequest = req
  if (filterAction.value !== 'all' && filterAction.value !== target.action) {
    filterAction.value = 'all'
    showAllHistory.value = false
  }
  selectedBatchId.value = target.batchId
}

watch(
  () => props.batches,
  list => {
    if (!list.length) {
      selectedBatchId.value = ''
      return
    }
    if (!initializedHistory) {
      for (const b of list) knownBatchIds.add(b.batchId)
      initializedHistory = true
      selectedBatchId.value = pickNewestBatch(list)?.batchId ?? list[0]!.batchId
      applyFocusedBatch()
      return
    }
    const unseen = list.filter(b => !knownBatchIds.has(b.batchId))
    for (const b of list) knownBatchIds.add(b.batchId)
    if (unseen.length > 0) {
      const target = pickNewestBatch(unseen) ?? unseen[0]!
      selectedBatchId.value = target.batchId
      if (filterAction.value !== 'all' && filterAction.value !== target.action) {
        filterAction.value = 'all'
        showAllHistory.value = false
      }
      applyFocusedBatch()
      return
    }
    if (!selectedBatchId.value || !list.some(b => b.batchId === selectedBatchId.value)) {
      const pool = filteredSortedBatches.value.length ? filteredSortedBatches.value : list
      selectedBatchId.value = pickNewestBatch(pool)?.batchId ?? list[0]!.batchId
    }
    applyFocusedBatch()
  },
  { immediate: true },
)

watch(
  [() => props.focusBatchId, () => props.focusRequest],
  () => {
    applyFocusedBatch()
  },
  { immediate: true },
)

const currentBatch = computed<BatchDeployBatch | null>(() => {
  if (!props.batches.length) return null
  return props.batches.find(b => b.batchId === selectedBatchId.value) ?? props.batches[0] ?? null
})

const isInspect = computed(() => currentBatch.value?.action === 'batch_inspect')
const isReady = computed(() => currentBatch.value?.action === 'batch_ready')
const isPrepare = computed(() => currentBatch.value?.action === 'batch_prepare')
const isErase = computed(() => currentBatch.value?.action === 'batch_erase')
const isIp = computed(() => currentBatch.value?.action === 'batch_ip')
const isRecycle = computed(() => currentBatch.value?.action === 'batch_recycle')
const isDeploy = computed(() => !isInspect.value && !isReady.value && !isPrepare.value && !isErase.value && !isIp.value && !isRecycle.value)

const anyBusy = computed(() => props.busy || localBusy.value)

const RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '派發部署中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'warning', label: '全部部署完成（待逐台交付驗收）' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const INSPECT_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '派發盤點中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部盤點完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const READY_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '派發網路準備中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部準備完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const PREPARE_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '派發回收中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部回收完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const ERASE_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '派發擦除中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部擦除完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '部署執行中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'warning', label: '部署完成，待交付驗收' },
  failed: { type: 'danger', label: '部署失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const INSPECT_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '盤點執行中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '盤點完成' },
  failed: { type: 'danger', label: '盤點失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const READY_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '網路準備中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '準備完成' },
  failed: { type: 'danger', label: '準備失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const PREPARE_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '回收中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '回收完成' },
  failed: { type: 'danger', label: '回收失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const ERASE_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '擦除中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '擦除完成' },
  failed: { type: 'danger', label: '擦除失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const IP_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '設定中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部設定完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const IP_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '設定中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '設定完成' },
  failed: { type: 'danger', label: '設定失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

const RECYCLE_RUN_STATUS_META: Record<BatchRunStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  confirmed: { type: 'info', label: '已確認待派發' },
  dispatching: { type: 'warning', label: '回收中' },
  draining: { type: 'warning', label: '停止新派發（等待進行中完成）' },
  paused_restart: { type: 'warning', label: '服務重啟暫停（待核對）' },
  needs_reconciliation: { type: 'danger', label: '待核對或收尾' },
  completed: { type: 'success', label: '全部回收完成' },
  partial: { type: 'warning', label: '部分完成（請逐台核對）' },
  cancelled: { type: 'info', label: '已取消' },
  closed_unresolved: { type: 'danger', label: '已結案（未知機器轉回單機處理）' },
}

const RECYCLE_MEMBER_STATUS_META: Record<BatchMemberStatus, { type: 'info' | 'warning' | 'success' | 'danger' | 'primary'; label: string }> = {
  pending: { type: 'info', label: '排隊待派發' },
  admitting: { type: 'warning', label: '派發前核對中' },
  running: { type: 'warning', label: '回收中' },
  blocked: { type: 'warning', label: '未啟動（前置攔截）' },
  succeeded: { type: 'success', label: '回收完成' },
  failed: { type: 'danger', label: '回收失敗' },
  unknown: { type: 'danger', label: '結果待核對（unknown）' },
  cancelled: { type: 'info', label: '已取消（未送出）' },
}

function runStatusMeta(batch: BatchDeployBatch) {
  if (batch.action === 'batch_ip') return IP_RUN_STATUS_META[batch.status]
  if (batch.action === 'batch_erase') return ERASE_RUN_STATUS_META[batch.status]
  if (batch.action === 'batch_inspect') return INSPECT_RUN_STATUS_META[batch.status]
  if (batch.action === 'batch_ready') return READY_RUN_STATUS_META[batch.status]
  if (batch.action === 'batch_prepare') return PREPARE_RUN_STATUS_META[batch.status]
  if (batch.action === 'batch_recycle') return RECYCLE_RUN_STATUS_META[batch.status]
  return RUN_STATUS_META[batch.status]
}

function memberStatusMeta(status: BatchMemberStatus) {
  if (isIp.value) return IP_MEMBER_STATUS_META[status]
  if (isErase.value) return ERASE_MEMBER_STATUS_META[status]
  if (isInspect.value) return INSPECT_MEMBER_STATUS_META[status]
  if (isReady.value) return READY_MEMBER_STATUS_META[status]
  if (isPrepare.value) return PREPARE_MEMBER_STATUS_META[status]
  if (isRecycle.value) return RECYCLE_MEMBER_STATUS_META[status]
  return MEMBER_STATUS_META[status]
}

function formatInspectMode(mode: 'first' | 'refresh' | undefined, restoreAvailable?: boolean): string {
  if (mode === 'refresh') {
    return restoreAvailable
      ? tr('重新盤點（完成後恢復 available）')
      : tr('重新盤點')
  }
  return tr('首次盤點')
}

const REASON_CODE_LABELS: Record<string, string> = {
  // Batch recycle reason codes
  BATCH_RECYCLE_FAILED: '退役回收失敗；請到單機頁查看',
  RECYCLE_STAGE_UNAVAILABLE: '目前狀態不可執行退役回收',
  RECYCLE_RETRY_SINGLE_NODE: '上次退役回收未完成，請到單機頁重新嘗試',
  RECYCLE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  RECYCLE_STORAGE_MODE_INVALID: '目前儲存模式無法核對',
  // Batch IP reason codes
  BATCH_IP_FAILED: '部署 IP 設定失敗；請到單機頁查看',
  IP_REQUIRES_IDLE_NODE: '已部署或使用中的機器不能改部署 IP',
  IP_PILOT_FIXED: '固定試點機的部署 IP 不可變更',
  BATCH_DUPLICATE_IP: '同一批次不可使用重複的 IP',
  IP_IN_USE_BY_NODE: '新 IP 已登記給另一台機器',
  IP_IN_USE_BY_PORT: '新 IP 已由其他 Neutron port 使用',
  IP_INVALID: '請輸入私有 IPv4 位址',
  IP_OUTSIDE_SUBNET: '新 IP 不在此機器的子網內',
  IP_RESERVED_ADDRESS: '新 IP 是網路、廣播或閘道位址',
  IP_OUTSIDE_ALLOCATION_POOL: '新 IP 不在可配置範圍內',
  IP_SUBNET_UNAVAILABLE: '無法核對 Neutron 子網與可配置範圍',
  IP_OLD_PORT_IDENTITY_CHANGED: '無法證明舊 port 屬於這台機器',
  IP_OLD_PORT_AMBIGUOUS: '舊 MAC 無法唯一對應已綁定的 port',
  IP_VIF_DETACH_NOT_CONFIRMED: '解除舊 VIF 狀態未確認',
  IP_PORT_DELETE_NOT_CONFIRMED: '刪除舊 port 狀態未確認',
  IP_MANAGE_NOT_CONFIRMED: '轉為可管理狀態未確認',
  IP_NETWORK_PARTIALLY_RELEASED: '舊網路已部分解除',
  IP_NETWORK_READ_FAILED: '無法核對部署 IP 與網路狀態',
  // Batch erase, prepare, ready, inspect & action codes
  BATCH_ERASE_FAILED: '擦除失敗；請到單機頁查看',
  ERASE_STAGE_UNAVAILABLE: '目前狀態不可執行擦除',
  ERASE_RETRY_SINGLE_NODE: '上次擦除未完成，請到單機頁重新嘗試',
  ERASE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  ERASE_REQUIRES_MANAGEABLE_OFF: '擦除需要 manageable、關機且非 maintenance 的機器',
  BATCH_DUPLICATE_BMC_SYSTEM: '同一批有多台機器指向相同的 BMC 系統',
  BATCH_DUPLICATE_DISK_WWN: '同一批有多台機器的核定磁碟 WWN 重複',
  BATCH_STORAGE_TARGET_INVALID: '所選儲存目標無效或不相容',
  BATCH_PREPARE_FAILED: '回收失敗；請到單機頁查看',
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  PREPARE_RETRY_SINGLE_NODE: '上次回收未完成，請到單機頁重新嘗試',
  ACTIVE_OS_WILL_STOP: '這台目前是 active，回收會結束現有 OS',
  POWER_ON_SHUTDOWN: '這台開機中，回收會先要求正常關機',
  BATCH_STOPPED_BEFORE_EXECUTE: '批次已停止，這台未送出',
  BATCH_READY_FAILED: '網路準備失敗；請到單機頁查看並重試',
  READY_STAGE_UNAVAILABLE: '目前狀態不可執行網路與部署準備',
  READY_RETRY_SINGLE_NODE: '上次網路準備未完成，請到單機頁重新嘗試',
  INVENTORY_EXPIRING: '盤點快過期，請盡快送出；過期的機器會在入場時被擋下',
  BATCH_INSPECT_FAILED: '盤點失敗；請到單機頁查看並重試',
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  INSPECT_RETRY_SINGLE_NODE: '上次盤點未完成，請到單機頁重新嘗試',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  // Batch dispatch / store / recovery codes
  BATCH_JOB_UNKNOWN: '單機部署工作結果不明（unknown）',
  BATCH_JOB_FAILED_NO_WRITES: '單機部署失敗（未發生寫入）',
  BATCH_JOB_FAILED_WRITES_UNCERTAIN: '單機部署失敗（寫入狀態需人工核對）',
  BATCH_LOCAL_RESULT_UNCERTAIN: '本機派發結果未確認',
  BATCH_DIGEST_MISMATCH: '批次計畫摘要不符',
  BATCH_MEMBER_BLOCKED: '本機部署前檢查未通過',
  BATCH_MEMBER_DRIFT: '本機部署基準已變更',
  BATCH_CONFIGDRIVE_MISMATCH: '批次 ConfigDrive 內容與凍結摘要不符',
  BATCH_DISPATCH_EXPIRED: '批次派發期限已過',
  BATCH_HARDWARE_DISABLED: '操作服務已停用',
  BATCH_MEMBER_MISSING: '找不到批次節點',
  BATCH_LIVE_READ_FAILED: '無法取得節點最新狀態',
  BATCH_CONFIGDRIVE_VERSIONS_FULL: '節點的 ConfigDrive 版本已達上限，請先刪除舊版本',
  BATCH_CHILD_PLAN_MISMATCH: '子計畫與批次凍結值不符',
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
  // Preflight / node codes
  ADMINISTRATIVE_PENDING: '行政工作進行中',
  NODE_NOT_FOUND: '找不到指定節點',
  NODE_NOT_ENROLLED: '請先完成機器入庫',
  INVENTORY_ONLY: '請先核定這台機器的儲存與部署設定',
  HARDWARE_DISABLED: '操作服務尚未啟用',
  JOB_UNKNOWN: '上次操作結果不明，請先逐台核對',
  JOB_IN_PROGRESS: '本機正在受理或執行工作',
  BURNIN_OPEN: '請先收尾 GPU 跑測',
  SNAPSHOT_REFRESH_REQUIRED: '需更新狀態',
  SNAPSHOT_IDENTITY_MISMATCH: '節點快照身分不符',
  NODE_NOT_READY: '需要閒置、關機且可部署的 available 節點',
  INVENTORY_STALE: '請重新取得本機硬體盤點',
  INVENTORY_IDENTITY_MISMATCH: '盤點報告不屬於這台機器',
  DEPLOY_STAGE_UNAVAILABLE: '請在單機頁完成部署前步驟或處理原部署工作',
  STORAGE_TARGET_UNAVAILABLE: '缺少可用的已核定儲存目標',
  RAID_TOPOLOGY_UNSUPPORTED: '目前 IPA 不支援此 RAID1 部署拓撲',
  IMAGE_CATALOG_UNAVAILABLE: '請先更新核准映像目錄',
  IMAGE_NOT_APPROVED: '所選映像不在本機目前的核准目錄',
  RAID_IMAGE_NOT_READY: '映像尚未核對 RAID1 開機需求',
  BURNIN_NONE: '尚無自動 GPU 跑測判定',
  BURNIN_MANUAL_ONLY: 'Level 0 手動模式沒有自動判定',
  BURNIN_WARN: '最近一次 GPU 跑測有警告',
  BURNIN_FAIL: '最近一次 GPU 跑測未通過',
  BURNIN_INCOMPLETE: '最近一次 GPU 跑測判定不完整',
  VIF_REQUIRED: '節點需要單一有效的部署 VIF',
  NETWORK_IDENTITY_UNAVAILABLE: '本機缺少有效的固定 IP 或部署網卡 MAC',
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
  DUPLICATE_FIXED_IP: '所選節點使用相同的固定 IP',
  DUPLICATE_VIF: '所選節點使用相同的 VIF',
  DUPLICATE_MAC: '所選節點使用相同的部署網卡 MAC',
}

function formatCode(code: string | null | undefined): string {
  if (!code) return ''
  const known = REASON_CODE_LABELS[code]
  return known ? `${tr(known)}（${code}）` : code
}

function translateIssueMessage(message: string): string {
  const m = /^盤點將於 (\d+) 分鐘內過期，過期後這台會在入場時被擋下$/.exec(message)
  if (m) {
    return tr('盤點將於 {minutes} 分鐘內過期，過期後這台會在入場時被擋下', { minutes: m[1]! })
  }
  return tr(message)
}

function formatIssue(issue: BatchPreflightIssue): string {
  if (issue.code.endsWith('_STAGE_UNAVAILABLE') && issue.message && issue.message !== issue.code) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  const known = REASON_CODE_LABELS[issue.code]
  if (issue.code === 'INVENTORY_EXPIRING' && issue.message && issue.message !== issue.code) {
    return `${tr(known!)}：${translateIssueMessage(issue.message)}（${issue.code}）`
  }
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${translateIssueMessage(issue.message)}（${issue.code}）`
  return issue.code
}

function formatMemberMessage(message: string): string {
  const m1 = /^部署 IP 已更新為 ([\d.]+)；請重新做網路準備$/.exec(message)
  if (m1) {
    return tr('部署 IP 已更新為 {ip}；請重新做網路準備', { ip: m1[1]! })
  }
  const m2 = /^部署 IP 已更新為 ([\d.]+)$/.exec(message)
  if (m2) {
    return tr('部署 IP 已更新為 {ip}', { ip: m2[1]! })
  }
  return tr(message)
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return '—'
  return new Date(parsed).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

function actionStepLabel(action: BatchActionType): string {
  return tr(ACTION_LABELS[action] ?? action)
}

function formatOptionSummary(item: BatchDeployBatch): string {
  return `${actionStepLabel(item.action)} · ${fmtTime(item.confirmedAt)} · ${tr(runStatusMeta(item).label)} · ${tr('{n} 台', { n: item.members.length })} · #${item.batchId.slice(0, 8)}`
}

const ALL_MEMBER_STATUSES: BatchMemberStatus[] = [
  'pending',
  'admitting',
  'running',
  'blocked',
  'succeeded',
  'failed',
  'unknown',
  'cancelled',
]

const canCancel = computed(() => {
  const b = currentBatch.value
  if (!b || !props.hardwareEnabled || anyBusy.value) return false
  return ['confirmed', 'dispatching', 'draining', 'paused_restart', 'needs_reconciliation'].includes(b.status)
})

const canReconcile = computed(() => {
  const b = currentBatch.value
  if (!b || !props.hardwareEnabled || anyBusy.value || b.reconciling) return false
  return ['paused_restart', 'needs_reconciliation'].includes(b.status)
})

const canClose = computed(() => {
  const b = currentBatch.value
  if (!b || !props.hardwareEnabled || anyBusy.value || b.reconciling) return false
  return ['paused_restart', 'needs_reconciliation'].includes(b.status) && (b.counts.unknown ?? 0) > 0
})

const expectedCloseCode = computed(() => {
  const count = currentBatch.value?.counts.unknown ?? 0
  return `CLOSE ${count}`
})

const closeSubmitReady = computed(() => {
  if (!canClose.value) return false
  return closeAcknowledge.value === true && closeCode.value === expectedCloseCode.value
})

async function onCancelBatch() {
  const b = currentBatch.value
  if (!b || !canCancel.value) return
  try {
    await ElMessageBox.confirm(
      tr('取消只會停止尚未開始派發（pending）的機器；已送出或執行中的機器不會中止、也不會關機。確定取消尚未開始的機器？'),
      tr('取消尚未開始的機器'),
      {
        confirmButtonText: tr('確定取消'),
        cancelButtonText: tr('返回'),
        type: 'warning',
      },
    )
  } catch {
    return
  }
  if (!canCancel.value || currentBatch.value?.batchId !== b.batchId) return
  localBusy.value = true
  boardError.value = ''
  try {
    const updated = await demoApi.batchCancel(b.batchId)
    emit('updated', updated)
    ElMessage.success(tr('已取消尚未開始的機器。'))
  } catch (err) {
    boardError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}

async function onReconcileBatch() {
  const b = currentBatch.value
  if (!b || !canReconcile.value) return
  localBusy.value = true
  boardError.value = ''
  try {
    const updated = await demoApi.batchReconcile(b.batchId)
    emit('updated', updated)
    ElMessage.success(tr('已完成批次狀態核對。'))
  } catch (err) {
    boardError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}

function openCloseDialog() {
  if (!canClose.value) return
  closeAcknowledge.value = false
  closeCode.value = ''
  closeError.value = ''
  closeDialogOpen.value = true
}

async function onSubmitClose() {
  const b = currentBatch.value
  if (!b || !closeSubmitReady.value) return
  localBusy.value = true
  closeError.value = ''
  boardError.value = ''
  try {
    const updated = await demoApi.batchClose(b.batchId, {
      acknowledgeUnknown: closeAcknowledge.value,
      confirmation: closeCode.value,
    })
    closeDialogOpen.value = false
    emit('updated', updated)
    ElMessage.success(tr('已結案批次；unknown 機器請回到單機頁逐台處理。'))
  } catch (err) {
    closeError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}
</script>

<template>
  <section v-if="currentBatch" class="panel-card batch-board" data-testid="batch-board">
    <div class="panel-head">
      <div class="batch-board-title">
        <h3>{{ isRecycle ? tr('批次退役回收看板') : isIp ? tr('批次設定部署 IP 看板') : isErase ? tr('批次擦除看板') : isPrepare ? tr('批次回收看板') : isInspect ? tr('批次盤點看板') : isReady ? tr('批次網路準備看板') : tr('批次部署看板') }}</h3>
        <el-tag :type="runStatusMeta(currentBatch).type" effect="dark">
          {{ tr(runStatusMeta(currentBatch).label) }}
        </el-tag>
        <el-tag v-if="currentBatch.reconciling" type="warning" effect="plain">
          {{ tr('核對進行中…') }}
        </el-tag>
      </div>

      <div class="batch-board-actions">
        <el-select
          v-if="batches.length > 1"
          v-model="filterAction"
          size="small"
          class="batch-filter-select"
          data-testid="batch-step-filter"
          :aria-label="tr('依步驟篩選')"
          @change="onFilterChange"
        >
          <el-option value="all" :label="tr('全部步驟')" />
          <el-option
            v-for="act in ACTION_FILTER_ORDER"
            :key="act"
            :value="act"
            :label="tr(ACTION_LABELS[act])"
          />
        </el-select>

        <el-select
          v-if="batches.length > 1"
          :model-value="selectDisplayValue"
          size="small"
          class="batch-select"
          popper-class="batch-history-popper"
          data-testid="batch-history-select"
          :aria-label="tr('選擇批次紀錄')"
          :placeholder="filteredSortedBatches.length ? tr('選擇批次紀錄') : tr('此步驟目前沒有批次紀錄')"
          :no-data-text="tr('此步驟目前沒有批次紀錄')"
          @update:model-value="onSelectBatch"
        >
          <el-option
            v-for="item in visibleSelectBatches"
            :key="item.batchId"
            :value="item.batchId"
            :label="formatOptionSummary(item)"
            :class="{
              'is-priority-option': isPriorityBatch(item),
              'is-reconcile-option': isReconcileBatch(item),
            }"
          >
            <div class="batch-history-option">
              <div class="batch-history-option-main">
                <strong class="batch-history-step">{{ actionStepLabel(item.action) }}</strong>
                <span class="mono batch-history-id">#{{ item.batchId.slice(0, 8) }}</span>
                <el-tag
                  size="small"
                  :type="runStatusMeta(item).type"
                  :effect="isPriorityBatch(item) ? 'dark' : 'light'"
                >
                  {{ tr(runStatusMeta(item).label) }}
                </el-tag>
              </div>
              <div class="batch-history-option-meta">
                <span>{{ fmtTime(item.confirmedAt) }}</span>
                <span>{{ tr('{n} 台', { n: item.members.length }) }}</span>
              </div>
            </div>
          </el-option>
          <template v-if="hasMoreHistory" #footer>
            <div class="batch-history-footer">
              <el-button
                size="small"
                link
                type="primary"
                data-testid="batch-history-show-more"
                @click.stop="showAllHistory = true"
              >
                {{ tr('顯示更多（還有 {count} 筆）', { count: remainingHistoryCount }) }}
              </el-button>
            </div>
          </template>
        </el-select>

        <el-button
          size="small"
          type="warning"
          plain
          data-testid="batch-cancel"
          :disabled="!canCancel"
          :loading="localBusy"
          @click="onCancelBatch"
        >
          {{ tr('取消未開始機器') }}
        </el-button>

        <el-button
          size="small"
          type="primary"
          plain
          data-testid="batch-reconcile"
          :disabled="!canReconcile"
          :loading="localBusy || currentBatch.reconciling"
          @click="onReconcileBatch"
        >
          {{ tr('核對批次狀態') }}
        </el-button>

        <el-button
          size="small"
          type="danger"
          plain
          data-testid="batch-close"
          :disabled="!canClose"
          :loading="localBusy"
          @click="openCloseDialog"
        >
          {{ tr('結案並轉回單機處理') }}
        </el-button>
      </div>
    </div>

    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="info"
      :closable="false"
      show-icon
      :title="tr('操作服務未啟用（唯讀模式）：取消、核對與結案等寫入動作已停用。')"
    />

    <el-alert
      v-if="!batchDispatchEnabled && currentBatch.status === 'confirmed'"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      data-testid="batch-dispatch-disabled-notice"
      :title="tr('派發功能未開啟，這批不會開始；可取消以釋放機器')"
    />

    <el-alert
      v-if="batchDispatchEnabled && currentBatch.status === 'confirmed'"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      data-testid="batch-dispatch-not-started-notice"
      :title="tr('這批尚未開始派發。若一直停在這個狀態，代表確認當下有其他工作或查詢進行中；請取消後重新準備，不會自動補開始。')"
    />

    <el-alert
      v-if="boardError"
      class="demo-alert"
      type="error"
      :closable="true"
      show-icon
      :title="tr('操作未完成')"
      :description="boardError"
      @close="boardError = ''"
    />

    <div class="batch-board-meta">
      <span>{{ tr('批次 ID：') }}<span class="mono">{{ currentBatch.batchId }}</span></span>
      <span v-if="isDeploy && currentBatch.image">{{ tr('映像：') }}<strong>{{ currentBatch.image.name }}</strong></span>
      <span>{{ isRecycle ? tr('同時回收：') : isIp ? tr('同時設定：') : isErase ? tr('同時擦除：') : isPrepare ? tr('同時回收：') : isInspect ? tr('同時盤點：') : isReady ? tr('同時準備：') : tr('同時部署：') }}{{ tr('{n} 台', { n: currentBatch.concurrency }) }}</span>
      <span v-if="(isPrepare || isRecycle) && currentBatch.forceOffFallback !== undefined">
        {{ tr('強制關機備援：') }}<strong>{{ currentBatch.forceOffFallback ? tr('開') : tr('關') }}</strong>
      </span>
      <span>{{ tr('確認時間：') }}{{ fmtTime(currentBatch.confirmedAt) }}</span>
      <span v-if="currentBatch.stopReason">
        {{ tr('暫停原因：') }}<strong>{{ formatCode(currentBatch.stopReason) }}</strong>
      </span>
    </div>

    <!-- Honest counts per status (no percentages, no single "Success" cover-up) -->
    <div class="batch-counts-row" data-testid="batch-counts">
      <span class="batch-count-chip is-total">
        {{ tr('總計 {n} 台', { n: currentBatch.members.length }) }}
      </span>
      <template v-for="st in ALL_MEMBER_STATUSES" :key="st">
        <span
          v-if="(currentBatch.counts[st] ?? 0) > 0 || ['succeeded', 'running', 'failed', 'unknown', 'pending'].includes(st)"
          class="batch-count-chip"
          :data-testid="`batch-count-${st}`"
        >
          {{ tr(memberStatusMeta(st).label) }} ({{ st }}): <strong>{{ currentBatch.counts[st] ?? 0 }}</strong>
        </span>
      </template>
    </div>

    <!-- Member cards/rows -->
    <div class="batch-member-list">
      <div
        v-for="member in currentBatch.members"
        :key="member.memberId"
        class="batch-member-card"
        :data-testid="`batch-member-${member.nodeUuid}`"
      >
        <div class="batch-member-top">
          <div v-if="isInspect" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span>·</span>
            <span>{{ formatInspectMode(member.mode, member.restoreAvailable) }}</span>
            <span v-if="member.provisionState" class="mono">（{{ member.provisionState }}）</span>
          </div>
          <div v-else-if="isReady" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span v-if="member.provisionState" class="mono">（{{ member.provisionState }}）</span>
          </div>
          <div v-else-if="isPrepare" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span v-if="member.provisionState" class="mono">（{{ member.provisionState }}）</span>
            <span v-if="member.powerState" class="mono">· {{ member.powerState }}</span>
            <el-tag v-if="member.newMachine" size="small" type="success" effect="light">{{ tr('新機') }}</el-tag>
          </div>
          <div v-else-if="isErase" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span>·</span>
            <span>{{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('只擦除') }}</span>
            <span v-if="member.diskCount !== undefined">· {{ tr('{n} 顆磁碟', { n: member.diskCount }) }}</span>
            <span v-if="member.provisionState" class="mono">（{{ member.provisionState }}）</span>
          </div>
          <div v-else-if="isIp" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span class="mono">{{ member.oldIp || '—' }} → {{ member.newIp }}</span>
            <el-tag v-if="member.unchanged" size="small" type="info" effect="plain">{{ tr('不變') }}</el-tag>
            <el-tag v-if="member.releaseNetwork && member.status === 'succeeded'" size="small" type="warning" effect="plain">
              {{ tr('已解除舊網路，需重做第 5 步') }}
            </el-tag>
          </div>
          <div v-else-if="isRecycle" class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span>·</span>
            <span>{{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('單碟') }}</span>
            <span v-if="member.diskCount !== undefined">· {{ tr('{n} 顆磁碟', { n: member.diskCount }) }}</span>
            <span v-if="member.provisionState" class="mono">（{{ member.provisionState }}）</span>
          </div>
          <div v-else class="batch-member-identity">
            <strong>{{ member.nodeName }}</strong>
            <span class="mono">→ {{ member.hostname }}</span>
            <span class="mono">（{{ member.ip }} · {{ member.mac }}）</span>
          </div>
          <div class="batch-member-badges">
            <el-tag :type="memberStatusMeta(member.status).type" size="small" effect="dark">
              {{ isDeploy && member.status === 'succeeded' ? tr('部署完成，待交付驗收') : tr(memberStatusMeta(member.status).label) }}
            </el-tag>
            <el-button
              size="small"
              :type="member.status === 'succeeded' || member.status === 'unknown' || member.status === 'failed' ? 'primary' : 'default'"
              plain
              :data-testid="`batch-switch-${member.nodeUuid}`"
              :disabled="busy"
              @click="emit('select-node', member.nodeUuid)"
            >
              {{ !isDeploy ? tr('切換至此機') : (member.status === 'succeeded' ? tr('切換至此機驗收') : tr('切換至此機查看')) }}
            </el-button>
          </div>
        </div>

        <div v-if="isDeploy" class="batch-member-details">
          <span>{{ tr('儲存模式：') }}{{ member.storageMode }}</span>
          <span v-if="member.storageTarget">{{ tr('目標碟 WWN：') }}<span class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</span></span>
          <span v-if="member.configDrive">ConfigDrive SHA256：<span class="mono">{{ member.configDrive.sha256.slice(0, 12) }}</span></span>
          <span v-if="member.jobId">{{ tr('工作 ID：') }}<span class="mono">{{ member.jobId }}</span></span>
        </div>
        <div v-else-if="isErase" class="batch-member-details">
          <span>{{ tr('儲存模式：') }}{{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('只擦除') }}</span>
          <span v-if="member.storageTarget">{{ tr('目標碟 WWN：') }}<span class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</span></span>
          <span v-if="member.diskCount !== undefined">{{ tr('核定磁碟數：') }}{{ member.diskCount }}</span>
          <span v-if="member.jobId">{{ tr('工作 ID：') }}<span class="mono">{{ member.jobId }}</span></span>
        </div>
        <div v-else-if="isRecycle" class="batch-member-details">
          <span>{{ tr('儲存模式：') }}{{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('單碟') }}</span>
          <span v-if="member.diskCount !== undefined">{{ tr('核定磁碟數：') }}{{ member.diskCount }}</span>
          <span v-if="member.jobId">{{ tr('工作 ID：') }}<span class="mono">{{ member.jobId }}</span></span>
        </div>
        <div v-else-if="member.jobId" class="batch-member-details">
          <span>{{ tr('工作 ID：') }}<span class="mono">{{ member.jobId }}</span></span>
        </div>

        <p v-if="isDeploy && member.status === 'succeeded'" class="batch-member-note is-succeeded">
          {{ tr('部署完成，待交付驗收（人工驗收不提供批量勾選，請切換至該機逐台透過 KVM／OS 查證）。') }}
        </p>

        <p v-if="!isDeploy && member.message" class="batch-member-note">
          {{ formatMemberMessage(member.message) }}
        </p>

        <p v-if="member.resultCode" class="batch-member-note is-reason">
          {{ tr('原因碼：') }}<strong>{{ formatCode(member.resultCode) }}</strong>
        </p>

        <div v-if="member.warnings?.length" class="batch-member-warnings">
          <span v-for="warn in member.warnings" :key="warn.code" class="batch-warn-item">
            ⚠ {{ formatIssue(warn) }}
          </span>
        </div>
      </div>
    </div>

    <!-- Close Unresolved Dialog -->
    <el-dialog
      v-model="closeDialogOpen"
      :title="tr('結案未決批次並轉交單機處理')"
      width="min(560px, 94vw)"
      :close-on-click-modal="false"
      data-testid="batch-close-dialog"
    >
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        :title="tr('unknown 機器要回單機頁處理，系統不會重送')"
        :description="tr('結案後，尚未開始（pending）的機器將標為取消並釋放批次保留鎖；處於 unknown 的機器仍保留其單機隔離圍欄，請切換至各單機頁面核對狀態。')"
      />

      <el-alert
        v-if="closeError"
        class="demo-alert"
        style="margin-top: 10px"
        type="error"
        :closable="false"
        show-icon
        :title="tr('操作未完成')"
        :description="closeError"
      />

      <el-checkbox
        v-model="closeAcknowledge"
        data-testid="batch-close-ack"
        class="confirm-check"
        style="margin-top: 12px"
        :disabled="localBusy"
      >
        {{ tr('我了解 unknown 機器要回單機頁處理，系統不會重送，且未啟動機器將一併取消。') }}
      </el-checkbox>

      <div style="margin-top: 10px">
        <label class="batch-close-label">
          {{ tr('請手動輸入確認碼「{code}」：', { code: expectedCloseCode }) }}
        </label>
        <el-input
          v-model="closeCode"
          data-testid="batch-close-code"
          autocomplete="off"
          :placeholder="expectedCloseCode"
          :disabled="localBusy"
        />
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button :disabled="localBusy" @click="closeDialogOpen = false">{{ tr('取消') }}</el-button>
          <el-button
            type="danger"
            data-testid="batch-close-submit"
            :disabled="!closeSubmitReady"
            :loading="localBusy"
            @click="onSubmitClose"
          >
            {{ tr('確認結案') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.batch-board {
  border-top: 3px solid var(--teal-500);
}
.batch-board-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-board-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-board-actions .el-button + .el-button {
  margin-left: 0;
}
.batch-filter-select {
  width: 148px;
  max-width: 100%;
}
.batch-select {
  width: min(360px, 100%);
  max-width: 100%;
}
@media (max-width: 520px) {
  .batch-board-actions {
    width: 100%;
  }
  .batch-filter-select,
  .batch-select {
    width: 100%;
  }
}
.batch-board-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}
.batch-board-meta strong {
  color: var(--ink);
}
.batch-counts-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}
.batch-count-chip {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  color: var(--ink);
}
.batch-count-chip.is-total {
  background: var(--surface-tint);
  border-color: var(--teal-500);
  font-weight: 700;
}
.batch-member-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.batch-member-card {
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  overflow-wrap: anywhere;
}
.batch-member-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-member-identity {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13.5px;
}
.batch-member-badges {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-member-details {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--muted);
}
.batch-member-note {
  margin: 6px 0 0;
  font-size: 12.5px;
}
.batch-member-note.is-succeeded {
  color: var(--teal-700);
  font-weight: 600;
}
.batch-member-note.is-reason {
  color: var(--danger);
}
.batch-member-warnings {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: var(--asset-dirty-warning);
}
.batch-close-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
  margin-bottom: 4px;
}
</style>

<style>
.batch-history-popper {
  max-width: calc(100vw - 24px);
}
.batch-history-popper .el-select-dropdown__item {
  height: auto;
  min-height: 36px;
  line-height: 1.4;
  padding: 6px 12px;
  white-space: normal;
}
.batch-history-popper .el-select-dropdown__item.is-priority-option {
  border-left: 3px solid var(--asset-dirty-warning);
  padding-left: 9px;
  background-color: var(--surface-tint);
}
.batch-history-popper .el-select-dropdown__item.is-priority-option.is-hovering,
.batch-history-popper .el-select-dropdown__item.is-priority-option:hover {
  background-color: var(--el-fill-color-light);
}
.batch-history-popper .el-select-dropdown__item.is-reconcile-option {
  border-left-color: var(--danger);
}
.batch-history-option {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-width: 100%;
}
.batch-history-option-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.batch-history-step {
  color: var(--ink);
  font-size: 13px;
}
.batch-history-id {
  color: var(--muted);
  font-size: 12px;
}
.batch-history-option-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 12px;
  color: var(--muted);
}
.batch-history-footer {
  display: flex;
  justify-content: center;
  padding: 2px 0;
}
</style>
