<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import { isPrivateV4, parseIpv4 } from '../ip-utils'
import type {
  BatchConfirmRequest,
  BatchIpMember,
  BatchIpPlan,
  BatchIpPlanRequest,
  BatchIpPreflightNode,
  BatchIpRequestMember,
  BatchPreflightIssue,
  DemoState,
} from '../../contracts/demo-api'

const props = defineProps<{
  open: boolean
  assets: DemoState['assets']
  hardwareEnabled: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', batchId: string): void
  (e: 'select-node', nodeUuid: string): void
}>()

const BATCH_REASON_LABELS: Record<string, string> = {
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
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  READY_STAGE_UNAVAILABLE: '目前狀態不可執行網路與部署準備',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  ERASE_STAGE_UNAVAILABLE: '目前狀態不可執行擦除',
  DEPLOY_STAGE_UNAVAILABLE: '請在單機頁完成部署前步驟或處理原部署工作',
  // Common batch reasons
  INVENTORY_EXPIRING: '盤點快過期，請盡快送出；過期的機器會在入場時被擋下',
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
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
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


/* ---------- Selection & Input State ---------- */
const preflightNodes = ref<Map<string, BatchIpPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const nodeIpMap = ref<Record<string, string>>({})
const manuallyEdited = ref<Record<string, boolean>>({})
const startIp = ref('')
const startIpOverflow = ref(false)

const eligibleIds = computed(() =>
  props.assets.map(asset => asset.machine.id).filter(id => preflightNodes.value.get(id)?.eligible === true),
)
const allSelected = computed(() =>
  eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true),
)
const someSelected = computed(() =>
  !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true),
)

function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}

const selectedNodeUuids = computed(() =>
  props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
)

const MAX_CONCURRENCY = 2

/* ---------- Frozen Plan & Confirmation State ---------- */
const frozenPlan = ref<BatchIpPlan | null>(null)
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
  if (!frozenPlan.value) return 0
  const expires = Date.parse(frozenPlan.value.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(frozenPlan.value && remainingSeconds.value <= 0))

const releaseNetworkCount = computed(() =>
  frozenPlan.value?.members.filter(m => m.releaseNetwork).length ?? 0,
)
const hasReleaseNetwork = computed(() => releaseNetworkCount.value > 0)

function resetConfirmationGates() {
  confirmWindow.value = false
  confirmRelease.value = false
}

function invalidatePlan() {
  if (suppressInvalidate) return
  requestSeq++
  if (frozenPlan.value) {
    frozenPlan.value = null
    planIdempotencyKey.value = ''
    resetConfirmationGates()
    stopCountdown()
  }
}

function resetAllState() {
  requestSeq++
  preflightSeq++
  stopCountdown()
  preflightNodes.value = new Map()
  selectedNodeMap.value = {}
  nodeIpMap.value = {}
  manuallyEdited.value = {}
  startIp.value = ''
  startIpOverflow.value = false
  frozenPlan.value = null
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
    return
  }
  const seq = ++preflightSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchIpPreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchIpPreflightNode>()
    suppressInvalidate = true
    try {
      for (const row of res.nodes) {
        nextMap.set(row.nodeUuid, row)
        if (!row.eligible) {
          selectedNodeMap.value[row.nodeUuid] = false
        }
        // Initialize machine input IP if not yet set
        if (nodeIpMap.value[row.nodeUuid] === undefined && row.currentIp) {
          nodeIpMap.value[row.nodeUuid] = row.currentIp
        }
      }
      preflightNodes.value = nextMap
    } finally {
      suppressInvalidate = false
    }
  } catch (err) {
    if (seq === preflightSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
      preflightNodes.value = new Map()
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

watch(selectedNodeMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

/* ---------- Auto-increment IP Logic ---------- */
function applyStartIp(force = true) {
  startIpOverflow.value = false
  const parsed = parseIpv4(startIp.value)
  if (!parsed) return
  const [a, b, c, d] = parsed
  const selected = props.assets
    .filter(a => selectedNodeMap.value[a.machine.id] === true && preflightNodes.value.get(a.machine.id)?.eligible === true)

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

function isDuplicateInBatch(nodeUuid: string, ip: string | undefined): boolean {
  if (!ip) return false
  const trimmed = ip.trim()
  if (!trimmed) return false
  const selected = selectedNodeUuids.value
  if (!selected.includes(nodeUuid)) return false
  return selected.some(otherUuid => otherUuid !== nodeUuid && nodeIpMap.value[otherUuid]?.trim() === trimmed)
}

const hasDuplicateIps = computed(() => {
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

const hasInvalidFormatIps = computed(() => {
  return selectedNodeUuids.value.some(id => {
    const ip = nodeIpMap.value[id]?.trim()
    return !ip || !isPrivateV4(ip)
  })
})

const allSelectedHaveIps = computed(() => {
  return selectedNodeUuids.value.length > 0
    && selectedNodeUuids.value.every(id => Boolean(nodeIpMap.value[id]?.trim()))
})

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length) return false
  if (!allSelectedHaveIps.value) return false
  if (hasInvalidFormatIps.value) return false
  if (hasDuplicateIps.value) return false
  return true
})

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const members: BatchIpRequestMember[] = selectedNodeUuids.value.map(nodeUuid => ({
      nodeUuid,
      ip: nodeIpMap.value[nodeUuid]!.trim(),
    }))

    // Step 1: Preflight with members
    const preflightRes = await demoApi.batchIpPreflight({ members })
    if (seq !== requestSeq || !props.open) return

    const nextMap = new Map(preflightNodes.value)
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
      preflightNodes.value = nextMap
    } finally {
      suppressInvalidate = false
    }

    if (hasIneligible || !preflightRes.eligible) {
      dialogError.value = tr('部分所選機器未通過 IP 預檢，已取消勾選不合格機器，請檢視原因後重新產生計畫。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }

    // Step 2: Full preflight passed for all selected members -> request plan
    const planPayload: BatchIpPlanRequest = {
      members,
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
    }
    const planRes = await demoApi.batchIpPlan(planPayload)
    if (seq !== requestSeq || !props.open) return

    if (!planRes.eligible || !planRes.plan) {
      suppressInvalidate = true
      try {
        const mapAfterPlan = new Map(preflightNodes.value)
        for (const node of planRes.nodes) {
          mapAfterPlan.set(node.nodeUuid, node)
          if (!node.eligible) selectedNodeMap.value[node.nodeUuid] = false
        }
        preflightNodes.value = mapAfterPlan
      } finally {
        suppressInvalidate = false
      }
      dialogError.value = tr('產生計畫失敗，部分機器狀態可能已改變，請檢視原因後重試。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }

    frozenPlan.value = planRes.plan
    planIdempotencyKey.value = operationId()
    resetConfirmationGates()
    startCountdown()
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
  const plan = frozenPlan.value
  if (!plan || !props.hardwareEnabled || anyBusy.value || planExpired.value) return false
  if (!confirmWindow.value) return false
  if (hasReleaseNetwork.value && !confirmRelease.value) return false
  return true
})

async function onSubmitConfirm() {
  const plan = frozenPlan.value
  if (!plan || !confirmSubmitReady.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  const idemKey = planIdempotencyKey.value || (planIdempotencyKey.value = operationId())
  localBusy.value = true
  dialogError.value = ''
  try {
    const payload: BatchConfirmRequest = {
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      exclusiveWindow: true,
      ...(hasReleaseNetwork.value ? { releaseNetwork: true } : {}),
      idempotencyKey: idemKey,
    }
    const res = await demoApi.batchConfirm(payload)
    resetAllState()
    emit('submitted', res.batchId)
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
    :title="frozenPlan ? tr('批次設定部署 IP · 核對凍結計畫') : tr('批次設定部署 IP · 選擇機器與指定 IP')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-ip-dialog"
    @close="onCloseDialog"
  >
    <!-- Hardware disabled alert -->
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="info"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次設定部署 IP 動作已停用。')"
    />

    <!-- In-dialog errors -->
    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="true"
      show-icon
      data-testid="batch-ip-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
      @close="dialogError = ''"
    />

    <!-- STEP 1: Selection & IP Input -->
    <div v-if="!frozenPlan" class="batch-ip-step-select">
      <!-- Top Actions Bar -->
      <div class="batch-select-bar">
        <div class="batch-select-left">
          <el-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected"
            :disabled="!eligibleIds.length || anyBusy || preflightLoading"
            data-testid="batch-ip-select-all"
            @change="onToggleAll"
          >
            {{ tr('全部勾選') }} ({{ tr('已選 {count} / {total} 台', { count: selectedNodeUuids.length, total: assets.length }) }})
          </el-checkbox>
        </div>
        <div class="batch-select-right">
          <el-button
            size="small"
            plain
            data-testid="batch-ip-recheck"
            :loading="preflightLoading"
            :disabled="anyBusy"
            @click="runPreflight"
          >
            {{ tr('重新檢查機器狀態') }}
          </el-button>
        </div>
      </div>

      <!-- Start IP Auto-increment bar -->
      <div class="batch-ip-start-bar">
        <div class="start-ip-controls">
          <span class="start-ip-label">{{ tr('起始 IP：') }}</span>
          <el-input
            v-model="startIp"
            size="small"
            class="start-ip-input"
            data-testid="batch-ip-start"
            :placeholder="tr('例如 10.0.0.10')"
            :disabled="anyBusy"
            @input="onStartIpInput"
            @keydown.enter="applyStartIp(true)"
          />
          <el-button
            size="small"
            type="primary"
            plain
            data-testid="batch-ip-apply-start"
            :disabled="!startIp || anyBusy"
            @click="applyStartIp(true)"
          >
            {{ tr('套用起始 IP') }}
          </el-button>
        </div>
        <div class="start-ip-hint">
          {{ tr('依所選機器順序自動遞增 IP（末段 +1，至多到 254）；手動修改過的欄位按「套用起始 IP」時將全部覆蓋。') }}
        </div>
        <el-alert
          v-if="startIpOverflow"
          class="start-ip-overflow-alert"
          type="warning"
          :closable="false"
          show-icon
          :title="tr('IP 末段超過 254，已停止後續機器的自動填入，請手動指定或調整起始 IP。')"
        />
      </div>

      <!-- Preflight Loading State -->
      <div v-if="preflightLoading && !preflightNodes.size" class="batch-loading-hint">
        {{ tr('正在檢查各台機器的狀態與子網…') }}
      </div>

      <!-- Node Cards List -->
      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-ip-node-card"
          :class="{
            'is-selected': selectedNodeMap[asset.machine.id],
            'is-ineligible': preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
        >
          <div class="batch-ip-node-header">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :data-testid="'batch-ip-node-' + asset.machine.id"
              :disabled="!preflightNodes.get(asset.machine.id)?.eligible || anyBusy || preflightLoading"
            >
              <strong class="node-name">{{ asset.machine.name }}</strong>
            </el-checkbox>

            <div class="node-status-badges">
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)?.provisionState || asset.machine.provisionState"
                size="small"
                type="info"
                effect="plain"
              >
                {{ preflightNodes.get(asset.machine.id)?.provisionState || asset.machine.provisionState }}
              </el-tag>
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)?.networkAttached"
                size="small"
                type="warning"
                effect="light"
              >
                {{ tr('已掛網路，改 IP 會先解除舊網路，之後需重新做第 5 步') }}
              </el-tag>
            </div>
          </div>

          <div class="batch-ip-node-body">
            <!-- Node Network Info Row -->
            <div class="node-meta-row">
              <span class="meta-item">
                {{ tr('目前 IP：') }}
                <strong class="mono">{{ preflightNodes.get(asset.machine.id)?.currentIp || '—' }}</strong>
              </span>
              <span v-if="preflightNodes.get(asset.machine.id)?.subnetCidr" class="meta-item">
                {{ tr('子網：') }}<span class="mono">{{ preflightNodes.get(asset.machine.id)?.subnetCidr }}</span>
              </span>
              <span v-if="preflightNodes.get(asset.machine.id)?.allocationPools?.length" class="meta-item">
                {{ tr('可用範圍：') }}
                <span class="mono">{{ preflightNodes.get(asset.machine.id)?.allocationPools.map(p => `${p.start} ~ ${p.end}`).join(', ') }}</span>
              </span>
              <span v-if="preflightNodes.get(asset.machine.id)?.gatewayIp" class="meta-item">
                {{ tr('閘道：') }}<span class="mono">{{ preflightNodes.get(asset.machine.id)?.gatewayIp }}</span>
              </span>
            </div>

            <!-- IP Input Row -->
            <div class="node-ip-input-row">
              <span class="input-label">{{ tr('設定 IP：') }}</span>
              <el-input
                v-model="nodeIpMap[asset.machine.id]"
                size="small"
                class="node-ip-field"
                :data-testid="'batch-ip-value-' + asset.machine.id"
                :disabled="!selectedNodeMap[asset.machine.id] || anyBusy || !preflightNodes.get(asset.machine.id)?.eligible"
                :placeholder="tr('例如 10.0.0.10')"
                @input="onNodeIpInput(asset.machine.id)"
              />
              <div class="node-ip-badges">
                <el-tag
                  v-if="selectedNodeMap[asset.machine.id] && nodeIpMap[asset.machine.id] && nodeIpMap[asset.machine.id]?.trim() === preflightNodes.get(asset.machine.id)?.currentIp"
                  size="small"
                  type="info"
                  effect="plain"
                >
                  {{ tr('不變') }}
                </el-tag>
                <el-tag
                  v-if="selectedNodeMap[asset.machine.id] && isDuplicateInBatch(asset.machine.id, nodeIpMap[asset.machine.id])"
                  size="small"
                  type="danger"
                  effect="plain"
                >
                  {{ tr('批次內重複') }}
                </el-tag>
                <el-tag
                  v-if="selectedNodeMap[asset.machine.id] && nodeIpMap[asset.machine.id] && !isPrivateV4(nodeIpMap[asset.machine.id]!.trim())"
                  size="small"
                  type="danger"
                  effect="plain"
                >
                  {{ tr('格式錯誤（需私有 IPv4）') }}
                </el-tag>
                <el-tag
                  v-if="selectedNodeMap[asset.machine.id] && !nodeIpMap[asset.machine.id]?.trim()"
                  size="small"
                  type="warning"
                  effect="plain"
                >
                  {{ tr('請填寫 IP') }}
                </el-tag>
              </div>
            </div>

            <!-- Ineligible reasons -->
            <div
              v-if="preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible"
              class="batch-reasons-list"
              :data-testid="'batch-ip-reasons-' + asset.machine.id"
            >
              <span
                v-for="reason in preflightNodes.get(asset.machine.id)?.reasons"
                :key="reason.code"
                class="batch-reason-item"
              >
                ⚠ {{ formatIssue(reason) }}
              </span>
            </div>

            <!-- Warnings -->
            <div
              v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
              class="batch-warnings-list"
              :data-testid="'batch-ip-warnings-' + asset.machine.id"
            >
              <div class="batch-issue-title">{{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
              <span
                v-for="warn in preflightNodes.get(asset.machine.id)?.warnings"
                :key="warn.code"
                class="batch-warn-item"
              >
                ⚠ {{ formatIssue(warn) }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- STEP 2: Frozen Review Page -->
    <div v-else class="batch-ip-step-review" data-testid="batch-ip-review">
      <!-- Countdown banner -->
      <div class="batch-review-top">
        <el-tag
          :type="planExpired ? 'danger' : remainingSeconds < 30 ? 'warning' : 'info'"
          size="large"
          effect="dark"
          data-testid="batch-ip-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('計畫有效時間剩餘：{seconds} 秒', { seconds: remainingSeconds }) }}
        </el-tag>
        <span class="concurrency-text">
          {{ tr('同時設定：{n} 台', { n: frozenPlan.concurrency }) }}
        </span>
      </div>

      <!-- Description Alert -->
      <el-alert
        type="info"
        :closable="false"
        show-icon
        :title="tr('批次設定部署 IP 說明')"
        :description="tr('只更新 Demo 的部署 IP 設定與 Neutron 固定 IP port，不開機、不擦除、不部署；已掛網路的機器會先解除舊 VIF 並刪除舊 port，完成後需重新做第 5 步網路準備；一台失敗只影響該台。')"
      />

      <!-- Member Cards List -->
      <div class="batch-review-members">
        <div class="review-members-title">
          {{ tr('逐台設定明細（共 {count} 台）', { count: frozenPlan.members.length }) }}
        </div>
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-ip-review-card"
          :data-testid="'batch-ip-plan-member-' + member.nodeUuid"
        >
          <div class="review-member-header">
            <strong class="node-name">{{ member.nodeName }}</strong>
            <el-button
              size="small"
              plain
              @click="onSwitchToNode(member.nodeUuid)"
            >
              {{ tr('切換至此機') }}
            </el-button>
          </div>

          <div class="review-member-body">
            <div class="ip-transition">
              <span class="label">{{ tr('部署 IP：') }}</span>
              <template v-if="member.unchanged">
                <span class="mono">{{ member.newIp || member.oldIp }}</span>
                <el-tag size="small" type="info" effect="plain">{{ tr('不變') }}</el-tag>
              </template>
              <template v-else>
                <span class="mono">{{ member.oldIp || '—' }} → {{ member.newIp }}</span>
              </template>
              <el-tag v-if="member.releaseNetwork" size="small" type="warning" effect="plain">
                {{ tr('已掛網路（將先解除舊網路）') }}
              </el-tag>
            </div>

            <div v-if="member.warnings?.length" class="batch-warnings-list">
              <span v-for="warn in member.warnings" :key="warn.code" class="batch-warn-item">
                ⚠ {{ formatIssue(warn) }}
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- Dual / Conditional Consent Checkboxes -->
      <div class="batch-consent-box">
        <el-checkbox
          v-model="confirmWindow"
          data-testid="batch-ip-confirm-window"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次設定部署 IP 在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <el-checkbox
          v-if="hasReleaseNetwork"
          v-model="confirmRelease"
          data-testid="batch-ip-confirm-release"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解這 {n} 台的舊網路會被解除，之後需重新做網路準備', { n: releaseNetworkCount }) }}
        </el-checkbox>
      </div>
    </div>

    <!-- DIALOG FOOTER -->
    <template #footer>
      <div class="batch-dialog-footer">
        <el-button
          v-if="frozenPlan"
          data-testid="batch-ip-back"
          :disabled="localBusy"
          @click="onBackToSelection"
        >
          {{ tr('回上一步') }}
        </el-button>

        <el-button
          v-if="!frozenPlan"
          type="primary"
          data-testid="batch-ip-plan-create"
          :disabled="!canCreatePlan"
          :loading="localBusy"
          @click="onCreatePlan"
        >
          {{ tr('產生設定 IP 計畫') }}
        </el-button>

        <el-button
          v-else
          type="primary"
          data-testid="batch-ip-confirm-submit"
          :disabled="!confirmSubmitReady"
          :loading="localBusy"
          @click="onSubmitConfirm"
        >
          {{ tr('確認批次設定 IP') }}
        </el-button>

        <el-button
          data-testid="batch-ip-cancel"
          :disabled="localBusy"
          @click="onCloseDialog"
        >
          {{ tr('取消') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
:deep(.el-dialog) {
  max-width: calc(100vw - 16px);
  box-sizing: border-box;
}

:deep(.el-dialog__body) {
  overflow-x: hidden;
  box-sizing: border-box;
}

.demo-alert {
  margin-bottom: 14px;
}

.batch-select-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  background-color: var(--el-fill-color-light);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  margin-bottom: 12px;
}

.batch-select-bar :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
}

.batch-select-bar :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
}

.batch-ip-start-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  background-color: var(--el-fill-color-lighter);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  margin-bottom: 14px;
}

.start-ip-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.start-ip-label {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}

.start-ip-input {
  max-width: 220px;
}

.start-ip-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.start-ip-overflow-alert {
  margin-top: 4px;
}

.batch-loading-hint {
  padding: 24px;
  text-align: center;
  color: var(--el-text-color-secondary);
}

.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 52vh;
  overflow-y: auto;
  padding-right: 4px;
}

.batch-ip-node-card {
  box-sizing: border-box;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 12px;
  background-color: var(--el-bg-color);
  border: 1px solid var(--el-border-color);
  border-radius: 6px;
  transition: border-color 0.15s ease;
}

.batch-ip-node-card.is-selected {
  border-color: var(--el-color-primary);
  background-color: var(--el-color-primary-light-9);
}

.batch-ip-node-card.is-ineligible {
  opacity: 0.75;
  background-color: var(--el-fill-color-extra-light);
}

.batch-ip-node-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.batch-ip-node-header :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
}

.batch-ip-node-header :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
}

.node-name {
  font-size: 14px;
}

.node-status-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.node-status-badges :deep(.el-tag),
.node-ip-badges :deep(.el-tag),
.ip-transition :deep(.el-tag) {
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.3;
  padding: 4px 8px;
}

.node-meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
  color: var(--el-text-color-regular);
  margin-bottom: 8px;
  overflow-wrap: anywhere;
}

.meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  overflow-wrap: anywhere;
}

.node-ip-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.input-label {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}

.node-ip-field {
  max-width: 220px;
}

.node-ip-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.batch-reasons-list,
.batch-warnings-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.batch-issue-title {
  font-weight: 600;
  margin-bottom: 2px;
}

.batch-reason-item {
  color: var(--el-color-danger);
}

.batch-warn-item {
  color: var(--el-color-warning);
}

/* Review Step */
.batch-review-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.concurrency-text {
  font-size: 13px;
  color: var(--el-text-color-regular);
}

.batch-review-members {
  margin-top: 14px;
  margin-bottom: 14px;
}

.review-members-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
}

.batch-ip-review-card {
  box-sizing: border-box;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 10px 12px;
  background-color: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  margin-bottom: 8px;
}

.review-member-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.ip-transition {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
}

.batch-consent-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  background-color: var(--el-fill-color-light);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  margin-top: 14px;
  box-sizing: border-box;
}

.batch-consent-box :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}

.batch-consent-box :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}

.batch-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
</style>
