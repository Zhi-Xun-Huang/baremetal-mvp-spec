<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import { isPrivateV4, parseIpv4 } from '../ip-utils'
import type {
  BatchPreflightIssue,
  BatchReadyPlan,
  BatchReadyPlanRequest,
  BatchReadyPreflightNode,
  BatchReadyIpPlan,
  BatchReadyIpPlanRequest,
  BatchReadyIpPreflightNode,
  BatchReadyIpRequestMember,
  BatchReadyIpConfirmRequest,
  DemoState,
} from '../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    open: boolean
    assets: DemoState['assets']
    hardwareEnabled: boolean
    busy: boolean
    readyWithIpEnabled?: boolean
  }>(),
  {
    readyWithIpEnabled: false,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', batchId: string): void
  (e: 'submitted-chain', chainId: string): void
  (e: 'select-node', nodeUuid: string): void
}>()

const BATCH_REASON_LABELS: Record<string, string> = {
  // Batch Ready reasons
  BATCH_READY_FAILED: '網路準備失敗；請到單機頁查看並重試',
  READY_STAGE_UNAVAILABLE: '目前狀態不可執行網路與部署準備',
  READY_RETRY_SINGLE_NODE: '上次網路準備未完成，請到單機頁重新嘗試',
  // Batch IP reasons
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
  // Stages
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  INSPECT_RETRY_SINGLE_NODE: '上次盤點未完成，請到單機頁重新嘗試',
  ERASE_STAGE_UNAVAILABLE: '目前狀態不可執行擦除',
  DEPLOY_STAGE_UNAVAILABLE: '請在單機頁完成部署前步驟或處理原部署工作',
  // Common reasons
  INVENTORY_EXPIRING: '盤點快過期，請盡快送出；過期的機器會在入場時被擋下',
  BATCH_INSPECT_FAILED: '盤點失敗；請到單機頁查看並重試',
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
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
  NODE_NOT_READY: '需要閒置、關機且可部署的 available 節點',
  INVENTORY_STALE: '請重新取得本機硬體盤點',
  INVENTORY_IDENTITY_MISMATCH: '盤點報告不屬於這台機器',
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
  const known = BATCH_REASON_LABELS[issue.code]
  if (issue.code === 'INVENTORY_EXPIRING' && issue.message && issue.message !== issue.code) {
    return `${tr(known!)}：${translateIssueMessage(issue.message)}（${issue.code}）`
  }
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${translateIssueMessage(issue.message)}（${issue.code}）`
  return issue.code
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

/* ---------- Feature Toggle State ---------- */
const withIp = ref(false)

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, BatchReadyPreflightNode>>(new Map())
const preflightReadyIpNodes = ref<Map<string, BatchReadyIpPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})

// IP Editing State (when withIp is true)
const nodeIpMap = ref<Record<string, string>>({})
const manuallyEdited = ref<Record<string, boolean>>({})
const startIp = ref('')
const startIpOverflow = ref(false)

// Select all only covers machines the latest preflight found eligible.
const eligibleIds = computed(() => {
  if (withIp.value) {
    return props.assets
      .map(asset => asset.machine.id)
      .filter(id => preflightReadyIpNodes.value.get(id)?.eligible === true)
  }
  return props.assets
    .map(asset => asset.machine.id)
    .filter(id => preflightNodes.value.get(id)?.eligible === true)
})

const allSelected = computed(() => eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true))
const someSelected = computed(() => !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true))

function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}

// Two at once is what has been run on real machines; any further selection waits in line.
const MAX_CONCURRENCY = 2

/* ---------- Frozen Plan & Confirmation State ---------- */
const frozenPlan = ref<BatchReadyPlan | null>(null)
const frozenReadyIpPlan = ref<BatchReadyIpPlan | null>(null)
const confirmWindow = ref(false)
const confirmRelease = ref(false)
const planIdempotencyKey = ref('')
const dialogError = ref('')
const localBusy = ref(false)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null
let requestSeq = 0
let preflightSeq = 0
let suppressInvalidate = false

const activePlan = computed(() => withIp.value ? frozenReadyIpPlan.value : frozenPlan.value)
const anyBusy = computed(() => props.busy || localBusy.value)

function stopCountdown() {
  if (countdownTimer !== null) {
    window.clearInterval(countdownTimer)
    countdownTimer = null
  }
}

function startCountdown() {
  stopCountdown()
  nowMs.value = Date.now()
  countdownTimer = window.setInterval(() => {
    nowMs.value = Date.now()
  }, 1000)
}

const remainingSeconds = computed(() => {
  const plan = activePlan.value
  if (!plan) return 0
  const expires = Date.parse(plan.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(activePlan.value && remainingSeconds.value <= 0))

function resetConfirmationGates() {
  confirmWindow.value = false
  confirmRelease.value = false
}

function invalidatePlan() {
  if (suppressInvalidate) return
  requestSeq++
  if (frozenPlan.value || frozenReadyIpPlan.value) {
    frozenPlan.value = null
    frozenReadyIpPlan.value = null
    planIdempotencyKey.value = ''
    resetConfirmationGates()
    stopCountdown()
  }
}

function resetAllState() {
  requestSeq++
  preflightSeq++
  stopCountdown()
  withIp.value = false
  preflightNodes.value = new Map()
  preflightReadyIpNodes.value = new Map()
  selectedNodeMap.value = {}
  nodeIpMap.value = {}
  manuallyEdited.value = {}
  startIp.value = ''
  startIpOverflow.value = false
  frozenPlan.value = null
  frozenReadyIpPlan.value = null
  planIdempotencyKey.value = ''
  resetConfirmationGates()
  dialogError.value = ''
  localBusy.value = false
  preflightLoading.value = false
}

async function runPreflight() {
  const nodeUuids = props.assets.map(a => a.machine.id).filter(Boolean)
  if (!nodeUuids.length) {
    preflightNodes.value = new Map()
    preflightReadyIpNodes.value = new Map()
    return
  }
  const seq = ++preflightSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    if (withIp.value) {
      const res = await demoApi.batchReadyIpPreflight({ nodeUuids })
      if (seq !== preflightSeq || !props.open) return
      const nextMap = new Map<string, BatchReadyIpPreflightNode>()
      suppressInvalidate = true
      try {
        for (const row of res.nodes) {
          nextMap.set(row.nodeUuid, row)
          if (!row.eligible) {
            selectedNodeMap.value[row.nodeUuid] = false
          }
          if (nodeIpMap.value[row.nodeUuid] === undefined && row.ip?.currentIp) {
            nodeIpMap.value[row.nodeUuid] = row.ip.currentIp
          }
        }
        preflightReadyIpNodes.value = nextMap
      } finally {
        suppressInvalidate = false
      }
    } else {
      const res = await demoApi.batchReadyPreflight({ nodeUuids })
      if (seq !== preflightSeq || !props.open) return
      const nextMap = new Map<string, BatchReadyPreflightNode>()
      suppressInvalidate = true
      try {
        for (const row of res.nodes) {
          nextMap.set(row.nodeUuid, row)
          if (!row.eligible) {
            selectedNodeMap.value[row.nodeUuid] = false
          }
        }
        preflightNodes.value = nextMap
      } finally {
        suppressInvalidate = false
      }
    }
  } catch (err) {
    if (seq === preflightSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
      if (withIp.value) {
        preflightReadyIpNodes.value = new Map()
      } else {
        preflightNodes.value = new Map()
      }
    }
  } finally {
    if (seq === preflightSeq) preflightLoading.value = false
  }
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    suppressInvalidate = true
    resetAllState()
    suppressInvalidate = false
    void runPreflight()
  } else {
    resetAllState()
  }
}, { immediate: true })

watch(withIp, () => {
  invalidatePlan()
  void runPreflight()
})

watch(selectedNodeMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

/* ---------- Auto-increment IP Logic (when withIp is true) ---------- */
function applyStartIp(force = true) {
  startIpOverflow.value = false
  const parsed = parseIpv4(startIp.value)
  if (!parsed) return
  const [a, b, c, d] = parsed
  const selected = props.assets
    .filter(asset => selectedNodeMap.value[asset.machine.id] === true && preflightReadyIpNodes.value.get(asset.machine.id)?.eligible === true)

  let offset = 0
  for (const asset of selected) {
    const uuid = asset.machine.id
    const nextLast = d + offset
    if (nextLast > 254) {
      startIpOverflow.value = true
      break
    }
    if (force || !manuallyEdited.value[uuid]) {
      nodeIpMap.value[uuid] = `${a}.${b}.${c}.${nextLast}`
    }
    offset++
  }
  if (force) {
    for (const asset of selected) {
      manuallyEdited.value[asset.machine.id] = false
    }
  }
  invalidatePlan()
}

function onStartIpInput() {
  const parsed = parseIpv4(startIp.value)
  if (parsed) {
    applyStartIp(false)
  }
}

function onNodeIpInput(uuid: string) {
  manuallyEdited.value[uuid] = true
  invalidatePlan()
}

function isUnchangedIp(nodeUuid: string): boolean {
  const customIp = nodeIpMap.value[nodeUuid]?.trim()
  const current = preflightReadyIpNodes.value.get(nodeUuid)?.ip?.currentIp || props.assets.find(a => a.machine.id === nodeUuid)?.machine.deploymentIp || ''
  return !customIp || customIp === current
}

function formatAllocationPools(pools: Array<{ start: string; end: string }> | undefined): string {
  if (!pools || !pools.length) return '—'
  return pools.map(p => `${p.start} ~ ${p.end}`).join(', ')
}

function hasIneligibleReasons(nodeUuid: string): boolean {
  if (withIp.value) {
    const node = preflightReadyIpNodes.value.get(nodeUuid)
    return Boolean(node?.ip?.reasons?.length || node?.ready?.reasons?.length)
  }
  return Boolean(preflightNodes.value.get(nodeUuid)?.reasons?.length)
}

function hasWarnings(nodeUuid: string): boolean {
  if (withIp.value) {
    const node = preflightReadyIpNodes.value.get(nodeUuid)
    return Boolean(node?.ip?.warnings?.length || node?.ready?.warnings?.length)
  }
  return Boolean(preflightNodes.value.get(nodeUuid)?.warnings?.length)
}

function isNodeEligible(nodeUuid: string): boolean {
  if (withIp.value) {
    return preflightReadyIpNodes.value.get(nodeUuid)?.eligible === true
  }
  return preflightNodes.value.get(nodeUuid)?.eligible === true
}

const selectedNodeUuids = computed(() => {
  if (withIp.value) {
    return props.assets
      .map(a => a.machine.id)
      .filter(id => selectedNodeMap.value[id] === true && preflightReadyIpNodes.value.get(id)?.eligible === true)
  }
  return props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true)
})

const hasInvalidFormatIps = computed(() => {
  if (!withIp.value) return false
  return selectedNodeUuids.value.some(id => {
    const ip = nodeIpMap.value[id]?.trim()
    return Boolean(ip && !isPrivateV4(ip))
  })
})

const hasDuplicateIps = computed(() => {
  if (!withIp.value) return false
  const selected = selectedNodeUuids.value
  const seen = new Set<string>()
  for (const id of selected) {
    const ip = nodeIpMap.value[id]?.trim()
    if (!ip) continue
    if (seen.has(ip)) return true
    seen.add(ip)
  }
  return false
})

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length) return false
  if (withIp.value) {
    if (hasInvalidFormatIps.value || hasDuplicateIps.value) return false
  }
  return true
})

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    if (withIp.value) {
      const members: BatchReadyIpRequestMember[] = selectedNodeUuids.value.map(nodeUuid => {
        const customIp = nodeIpMap.value[nodeUuid]?.trim()
        const current = preflightReadyIpNodes.value.get(nodeUuid)?.ip?.currentIp || props.assets.find(a => a.machine.id === nodeUuid)?.machine.deploymentIp || ''
        if (!customIp || customIp === current) {
          return { nodeUuid }
        }
        return { nodeUuid, ip: customIp }
      })

      // Step 1: Preflight with members
      const preflightRes = await demoApi.batchReadyIpPreflight({ members })
      if (seq !== requestSeq || !props.open) return

      const nextMap = new Map(preflightReadyIpNodes.value)
      let hasIneligible = false
      suppressInvalidate = true
      try {
        for (const node of preflightRes.nodes) {
          nextMap.set(node.nodeUuid, node)
          if (!node.eligible) {
            hasIneligible = true
            selectedNodeMap.value[node.nodeUuid] = false
          }
        }
        preflightReadyIpNodes.value = nextMap
      } finally {
        suppressInvalidate = false
      }

      if (hasIneligible || !preflightRes.eligible) {
        dialogError.value = tr('部分所選機器未通過預檢，已取消勾選不合格機器，請檢視原因後重新產生計畫。')
        frozenReadyIpPlan.value = null
        planIdempotencyKey.value = ''
        resetConfirmationGates()
        return
      }

      // Step 2: Plan
      const payload: BatchReadyIpPlanRequest = {
        members,
        concurrency: Math.min(members.length, MAX_CONCURRENCY),
      }
      const planRes = await demoApi.batchReadyIpPlan(payload)
      if (seq !== requestSeq || !props.open) return

      if (!planRes.eligible || !planRes.plan) {
        suppressInvalidate = true
        try {
          const mapAfterPlan = new Map(preflightReadyIpNodes.value)
          for (const node of planRes.nodes) {
            mapAfterPlan.set(node.nodeUuid, node)
            if (!node.eligible) selectedNodeMap.value[node.nodeUuid] = false
          }
          preflightReadyIpNodes.value = mapAfterPlan
        } finally {
          suppressInvalidate = false
        }
        dialogError.value = tr('產生計畫失敗，部分機器狀態可能已改變，請檢視原因後重試。')
        frozenReadyIpPlan.value = null
        planIdempotencyKey.value = ''
        resetConfirmationGates()
        return
      }

      frozenReadyIpPlan.value = planRes.plan
      planIdempotencyKey.value = operationId()
      resetConfirmationGates()
      startCountdown()
    } else {
      const members: BatchReadyPlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => ({ nodeUuid }))
      const payload: BatchReadyPlanRequest = {
        concurrency: Math.min(members.length, MAX_CONCURRENCY),
        members,
      }
      const response = await demoApi.batchReadyPlan(payload)
      if (seq !== requestSeq || !props.open) return
      if (!response.eligible || !response.plan) {
        suppressInvalidate = true
        try {
          const nextMap = new Map(preflightNodes.value)
          for (const node of response.nodes) {
            nextMap.set(node.nodeUuid, node)
            if (!node.eligible) selectedNodeMap.value[node.nodeUuid] = false
          }
          preflightNodes.value = nextMap
        } finally {
          suppressInvalidate = false
        }
        dialogError.value = tr('部分所選機器未通過網路準備前檢查，請檢視各台原因後重新準備。')
        frozenPlan.value = null
        planIdempotencyKey.value = ''
        resetConfirmationGates()
        return
      }
      frozenPlan.value = response.plan
      planIdempotencyKey.value = operationId()
      resetConfirmationGates()
      startCountdown()
    }
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
    }
  } finally {
    if (seq === requestSeq) localBusy.value = false
  }
}

function onBackToSelection() {
  if (localBusy.value) return
  invalidatePlan()
  dialogError.value = ''
}

const confirmSubmitReady = computed(() => {
  const plan = activePlan.value
  if (!plan || !props.hardwareEnabled || anyBusy.value || planExpired.value) return false
  if (!confirmWindow.value) return false
  if (withIp.value && frozenReadyIpPlan.value) {
    if (frozenReadyIpPlan.value.releaseNetworkRequired && !confirmRelease.value) return false
  }
  return true
})

async function onSubmitConfirm() {
  const plan = activePlan.value
  if (!plan || !confirmSubmitReady.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  const idemKey = planIdempotencyKey.value || (planIdempotencyKey.value = operationId())
  localBusy.value = true
  dialogError.value = ''
  try {
    if (withIp.value && frozenReadyIpPlan.value) {
      const payload: BatchReadyIpConfirmRequest = {
        planId: frozenReadyIpPlan.value.id,
        digest: frozenReadyIpPlan.value.digest,
        confirmation: frozenReadyIpPlan.value.confirmation,
        exclusiveWindow: true,
        idempotencyKey: idemKey,
      }
      if (frozenReadyIpPlan.value.releaseNetworkRequired) {
        payload.releaseNetwork = true
      }
      const res = await demoApi.batchReadyIpConfirm(payload)
      resetAllState()
      emit('submitted-chain', res.chainId)
    } else if (frozenPlan.value) {
      const res = await demoApi.batchConfirm({
        planId: frozenPlan.value.id,
        digest: frozenPlan.value.digest,
        confirmation: frozenPlan.value.confirmation,
        exclusiveWindow: confirmWindow.value,
        idempotencyKey: idemKey,
      })
      resetAllState()
      emit('submitted', res.batchId)
    }
  } catch (err) {
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  resetAllState()
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  resetAllState()
  emit('select-node', nodeUuid)
}

onBeforeUnmount(() => {
  resetAllState()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="activePlan ? tr('批次網路與部署準備 · 核對凍結計畫') : tr('批次網路與部署準備 · 選擇機器')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-ready-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次網路準備建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-ready-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div v-if="!activePlan" class="batch-stage-select">
      <!-- Toggle for Batch Ready with IP -->
      <div v-if="readyWithIpEnabled" class="batch-ready-toggle-box">
        <el-switch
          v-model="withIp"
          data-testid="batch-ready-with-ip"
          :disabled="anyBusy || preflightLoading"
          :active-text="tr('同時設定部署 IP')"
        />
      </div>

      <!-- Start IP auto-increment section (when withIp is true) -->
      <div v-if="withIp" class="batch-ip-start-box">
        <div class="batch-field-label">{{ tr('起始 IP（自動遞增配置）') }}</div>
        <div class="batch-ip-start-row">
          <el-input
            v-model="startIp"
            data-testid="batch-ready-ip-start"
            placeholder="10.0.0.10"
            :disabled="anyBusy || preflightLoading"
            class="start-ip-input"
            @input="onStartIpInput"
          />
          <el-button
            data-testid="batch-ready-ip-apply-start"
            :disabled="anyBusy || preflightLoading || !parseIpv4(startIp)"
            @click="applyStartIp(true)"
          >
            {{ tr('重新套用起始 IP') }}
          </el-button>
        </div>
        <div v-if="startIpOverflow" class="batch-ip-overflow-warn">
          {{ tr('IP 末碼超過 254，部分機器未能自動配置，請手動調整。') }}
        </div>
      </div>

      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選網路準備機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          data-testid="batch-ready-recheck"
          :loading="preflightLoading"
          :disabled="anyBusy"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>
      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的網路準備資格…') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-ready-select-all"
        :disabled="anyBusy || preflightLoading"
        @change="onToggleAll"
      >
        {{ tr('全部勾選（可執行的 {count} 台）', { count: eligibleIds.length }) }}
      </el-checkbox>
      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-node-card"
          :class="{
            'is-selected': selectedNodeMap[asset.machine.id] && isNodeEligible(asset.machine.id),
            'is-ineligible': (withIp ? preflightReadyIpNodes.get(asset.machine.id) : preflightNodes.get(asset.machine.id)) && !isNodeEligible(asset.machine.id),
          }"
          :data-testid="`batch-ready-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="anyBusy || preflightLoading || !isNodeEligible(asset.machine.id)"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag size="small" type="primary" effect="light">
                {{ (withIp ? preflightReadyIpNodes.get(asset.machine.id)?.ready?.provisionState : preflightNodes.get(asset.machine.id)?.provisionState) ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag size="small" type="info" effect="light">{{ asset.machine.powerState }}</el-tag>
              <el-button
                size="small"
                link
                type="primary"
                :disabled="anyBusy"
                @click="onSwitchToNode(asset.machine.id)"
              >
                {{ tr('切換至此機') }}
              </el-button>
            </div>
          </div>

          <!-- Per-node IP input field and network details (when withIp is true) -->
          <div v-if="withIp" class="batch-node-ip-details">
            <div class="node-ip-input-row">
              <span class="node-ip-label">{{ tr('部署 IP：') }}</span>
              <el-input
                v-model="nodeIpMap[asset.machine.id]"
                :data-testid="`batch-ready-ip-value-${asset.machine.id}`"
                :placeholder="preflightReadyIpNodes.get(asset.machine.id)?.ip?.currentIp || tr('沿用原 IP')"
                size="small"
                class="node-ip-field"
                :disabled="anyBusy || preflightLoading || !isNodeEligible(asset.machine.id)"
                @input="onNodeIpInput(asset.machine.id)"
              />
              <el-tag
                v-if="isUnchangedIp(asset.machine.id)"
                size="small"
                type="info"
                effect="plain"
              >
                {{ tr('沿用原 IP') }}
              </el-tag>
              <el-tag
                v-else-if="nodeIpMap[asset.machine.id]?.trim()"
                size="small"
                type="primary"
                effect="plain"
              >
                {{ tr('變更 IP') }}
              </el-tag>
            </div>
            <div class="node-ip-net-meta">
              <span>{{ tr('目前 IP：') }}<strong class="mono">{{ preflightReadyIpNodes.get(asset.machine.id)?.ip?.currentIp || tr('無') }}</strong></span>
              <span>·</span>
              <span>{{ preflightReadyIpNodes.get(asset.machine.id)?.ip?.networkAttached ? tr('已掛載網路') : tr('未掛載網路') }}</span>
              <template v-if="preflightReadyIpNodes.get(asset.machine.id)?.ip?.subnetCidr">
                <span>·</span>
                <span>CIDR: <span class="mono">{{ preflightReadyIpNodes.get(asset.machine.id)?.ip?.subnetCidr }}</span></span>
              </template>
              <template v-if="preflightReadyIpNodes.get(asset.machine.id)?.ip?.allocationPools?.length">
                <span>·</span>
                <span>{{ tr('可用範圍：') }}<span class="mono">{{ formatAllocationPools(preflightReadyIpNodes.get(asset.machine.id)?.ip?.allocationPools) }}</span></span>
              </template>
            </div>
          </div>

          <!-- Ineligible reasons -->
          <div
            v-if="hasIneligibleReasons(asset.machine.id)"
            class="batch-node-issues is-error"
            :data-testid="`batch-ready-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <template v-if="withIp">
              <div v-if="preflightReadyIpNodes.get(asset.machine.id)?.ip?.reasons?.length" class="sub-reasons-block">
                <div class="sub-reasons-title">{{ tr('IP：') }}</div>
                <ul>
                  <li v-for="r in preflightReadyIpNodes.get(asset.machine.id)!.ip.reasons" :key="r.code">
                    {{ formatIssue(r) }}
                  </li>
                </ul>
              </div>
              <div v-if="preflightReadyIpNodes.get(asset.machine.id)?.ready?.reasons?.length" class="sub-reasons-block">
                <div class="sub-reasons-title">{{ tr('網路準備：') }}</div>
                <ul>
                  <li v-for="r in preflightReadyIpNodes.get(asset.machine.id)!.ready.reasons" :key="r.code">
                    {{ formatIssue(r) }}
                  </li>
                </ul>
              </div>
            </template>
            <template v-else>
              <ul>
                <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                  {{ formatIssue(reason) }}
                </li>
              </ul>
            </template>
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="hasWarnings(asset.machine.id)"
            class="batch-node-issues is-warning"
            :data-testid="`batch-ready-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ isNodeEligible(asset.machine.id) ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <template v-if="withIp">
              <div v-if="preflightReadyIpNodes.get(asset.machine.id)?.ip?.warnings?.length" class="sub-reasons-block">
                <div class="sub-reasons-title">{{ tr('IP：') }}</div>
                <ul>
                  <li v-for="warn in preflightReadyIpNodes.get(asset.machine.id)!.ip.warnings" :key="warn.code">
                    {{ formatIssue(warn) }}
                  </li>
                </ul>
              </div>
              <div v-if="preflightReadyIpNodes.get(asset.machine.id)?.ready?.warnings?.length" class="sub-reasons-block">
                <div class="sub-reasons-title">{{ tr('網路準備：') }}</div>
                <ul>
                  <li v-for="warn in preflightReadyIpNodes.get(asset.machine.id)!.ready.warnings" :key="warn.code">
                    {{ formatIssue(warn) }}
                  </li>
                </ul>
              </div>
            </template>
            <template v-else>
              <ul>
                <li v-for="warn in preflightNodes.get(asset.machine.id)!.warnings" :key="warn.code">
                  {{ formatIssue(warn) }}
                </li>
              </ul>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- Stage 2: Frozen Plan Confirmation -->
    <div v-else class="batch-stage-confirm" data-testid="batch-ready-review">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ activePlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('同時準備：') }}</strong>{{ tr('{n} 台', { n: activePlan.concurrency }) }}
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-ready-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        v-if="planExpired"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        :title="tr('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')"
      />

      <!-- When withIp is true: 2-stage Review Screen -->
      <template v-if="frozenReadyIpPlan">
        <el-alert
          class="demo-alert"
          type="info"
          :closable="false"
          show-icon
          :title="tr('改 IP 失敗的機器不會進行網路準備，其他機器照常；任何一台結果不明，流程會停在第一段，核對後需重新開一次批次網路準備；第二段開始前會重新檢查，盤點過期的機器會被排除。')"
        />

        <!-- Section 1: Batch IP -->
        <div class="confirm-subhead">
          {{ tr('第一段：設定部署 IP（共 {count} 台）', { count: frozenReadyIpPlan.ipMembers.length }) }}
        </div>
        <div class="batch-plan-members">
          <div
            v-for="member in frozenReadyIpPlan.ipMembers"
            :key="member.nodeUuid"
            class="batch-plan-member-card"
          >
            <div class="batch-plan-member-chain">
              <strong>{{ member.nodeName }}</strong>
              <span>·</span>
              <span class="mono">{{ member.oldIp || tr('無原 IP') }} ➔ {{ member.newIp }}</span>
              <span>·</span>
              <el-tag size="small" :type="member.releaseNetwork ? 'warning' : 'info'">
                {{ member.releaseNetwork ? tr('釋放舊網路') : tr('保留舊網路') }}
              </el-tag>
            </div>
            <div v-if="member.warnings?.length" class="batch-node-issues is-warning">
              <ul>
                <li v-for="warn in member.warnings" :key="warn.code">{{ formatIssue(warn) }}</li>
              </ul>
            </div>
          </div>
          <div v-if="!frozenReadyIpPlan.ipMembers.length" class="empty-note">
            {{ tr('無變更 IP 機器，將直接進入第二段。') }}
          </div>
        </div>

        <!-- Section 2: Ready -->
        <div class="confirm-subhead">
          {{ tr('第二段：網路準備（共 {count} 台）', { count: frozenReadyIpPlan.readyMembers.length }) }}
        </div>
        <div class="batch-plan-members">
          <div
            v-for="member in frozenReadyIpPlan.readyMembers"
            :key="member.nodeUuid"
            class="batch-plan-member-card"
          >
            <div class="batch-plan-member-chain">
              <strong>{{ member.nodeName }}</strong>
              <span>·</span>
              <span class="mono">{{ member.provisionState }}</span>
              <span>·</span>
              <span class="mono">{{ member.expectedIp }}</span>
            </div>
            <div v-if="member.warnings?.length" class="batch-node-issues is-warning">
              <ul>
                <li v-for="warn in member.warnings" :key="warn.code">{{ formatIssue(warn) }}</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="batch-confirm-gates">
          <el-checkbox
            v-model="confirmWindow"
            data-testid="batch-ready-confirm-window"
            class="confirm-check"
            :disabled="anyBusy || planExpired"
          >
            {{ tr('我了解此批次網路準備在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenReadyIpPlan.expiresAt) }) }}
          </el-checkbox>

          <el-checkbox
            v-if="frozenReadyIpPlan.releaseNetworkRequired"
            v-model="confirmRelease"
            data-testid="batch-ready-ip-confirm-release"
            class="confirm-check"
            :disabled="anyBusy || planExpired"
          >
            {{ tr('我確認釋放舊 Neutron port 與解除舊 VIF（此動作不可逆）。') }}
          </el-checkbox>
        </div>
      </template>

      <!-- Standard Batch Ready Review Screen -->
      <template v-else-if="frozenPlan">
        <el-alert
          class="demo-alert"
          type="info"
          :closable="false"
          show-icon
          :title="tr('核對或建立固定 IP 的 Neutron port、掛上 VIF 後把機器轉為 available；不擦除磁碟、不部署、不開機進 OS、不變更 ConfigDrive；盤點須在 30 分鐘內有效，過期的機器入場時會被擋下，需要回第 3 步重新盤點；批次進行中其他機器的單機操作暫停；失敗的機器不會自動重試。')"
        />

        <div class="confirm-subhead">{{ tr('逐台網路準備明細（共 {count} 台）', { count: frozenPlan.members.length }) }}</div>
        <div class="batch-plan-members">
          <div
            v-for="member in frozenPlan.members"
            :key="member.nodeUuid"
            class="batch-plan-member-card"
          >
            <div class="batch-plan-member-chain">
              <strong>{{ member.nodeName }}</strong>
              <span>·</span>
              <span class="mono">{{ member.provisionState }}</span>
            </div>
            <div v-if="member.warnings?.length" class="batch-node-issues is-warning">
              <ul>
                <li v-for="warn in member.warnings" :key="warn.code">{{ formatIssue(warn) }}</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="batch-confirm-gates">
          <el-checkbox
            v-model="confirmWindow"
            data-testid="batch-ready-confirm-window"
            class="confirm-check"
            :disabled="anyBusy || planExpired"
          >
            {{ tr('我了解此批次網路準備在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
          </el-checkbox>
        </div>
      </template>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="activePlan">
          <el-button
            data-testid="batch-ready-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-ready-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次網路準備') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-ready-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ tr('產生網路準備計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-ready-toggle-box {
  margin-bottom: 12px;
  padding: 8px 12px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.batch-ip-start-box {
  margin-bottom: 14px;
  padding: 10px 14px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.batch-ip-start-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.start-ip-input {
  max-width: 220px;
}
.batch-ip-overflow-warn {
  margin-top: 6px;
  font-size: 12px;
  color: var(--danger);
}
.batch-subhead-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 8px 0 14px;
}
.batch-node-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--card);
}
.batch-node-card.is-selected {
  border-color: var(--teal-500);
  background: var(--surface-tint);
}
.batch-node-card.is-ineligible {
  opacity: 0.85;
  background: var(--surface-subtle);
}
.batch-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-node-uuid {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
}
.batch-node-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.batch-node-ip-details {
  margin-top: 10px;
  padding: 8px 10px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 6px;
}
.node-ip-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.node-ip-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
}
.node-ip-field {
  max-width: 180px;
}
.node-ip-net-meta {
  margin-top: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
}
.batch-node-issues {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.batch-node-issues.is-error {
  border: 1px solid var(--danger);
  color: var(--danger);
  background: var(--surface-subtle);
}
.batch-node-issues.is-warning {
  border: 1px solid var(--asset-dirty-warning);
  color: var(--ink);
  background: var(--surface-subtle);
}
.sub-reasons-block {
  margin-top: 4px;
}
.sub-reasons-title {
  font-weight: 600;
  margin-bottom: 2px;
}
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.batch-field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
  margin-bottom: 4px;
}
.batch-plan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}
.batch-plan-sep {
  margin: 0 6px;
  color: var(--muted);
}
.batch-plan-members {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}
.batch-plan-member-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  overflow-wrap: anywhere;
}
.batch-plan-member-chain {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.empty-note {
  font-size: 13px;
  color: var(--muted);
  padding: 6px 8px;
}
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.batch-select-all {
  margin-bottom: 8px;
}
</style>
