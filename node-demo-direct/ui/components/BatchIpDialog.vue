<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId, type DeploySubnetSummary } from '../client'
import { normalizePoolList, formatSubnetPoolsText } from '../deploy-subnet-utils'
import type {
  BatchIpPlan,
  BatchIpPlanRequest,
  BatchIpPreflightNode,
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
  IP_NETWORK_READ_FAILED: '無法核對部署 IP 與網路狀態',
  IP_NETWORK_DRIFT: '部署 IP 或網路基準已改變，請重新準備',
  IP_OLD_PORT_IDENTITY_CHANGED: '無法證明舊 port 屬於這台機器',
  IP_OLD_PORT_AMBIGUOUS: '舊 MAC 無法唯一對應已綁定的 port',
  BATCH_IP_FAILED: '部署 IP 設定失敗；請到單機頁查看',
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  ADMINISTRATIVE_PENDING: '行政工作進行中',
  NODE_NOT_FOUND: '找不到指定節點',
  NODE_NOT_ENROLLED: '請先完成機器入庫',
  HARDWARE_DISABLED: '操作服務尚未啟用',
  JOB_UNKNOWN: '上次操作結果不明，請先逐台核對',
  JOB_IN_PROGRESS: '本機正在受理或執行工作',
  BURNIN_OPEN: '請先收尾 GPU 跑測',
  SNAPSHOT_REFRESH_REQUIRED: '需更新狀態',
  SNAPSHOT_IDENTITY_MISMATCH: '節點快照身分不符',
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

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, BatchIpPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const subnetIdMap = ref<Record<string, string>>({})
const ipMap = ref<Record<string, string>>({})
// Members-mode recheck results keyed by nodeUuid (filled after an IP is typed).
const memberPreflightNodes = ref<Map<string, BatchIpPreflightNode>>(new Map())

// Checkbox availability is gated by the whole-fleet preflight only; a per-IP
// members recheck failure shows as a reason on the card but keeps the node
// selectable so the operator can correct the IP without re-selecting.
const fleetEligible = (nodeUuid: string) => preflightNodes.value.get(nodeUuid)?.eligible === true

const eligibleIds = computed(() =>
  props.assets.map(asset => asset.machine.id).filter(id => fleetEligible(id)),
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

const MAX_CONCURRENCY = 2

/* ---------- Subnet options (same source as BatchAutoDeployDialog) ---------- */
const availableSubnets = ref<DeploySubnetSummary[]>([])
const primarySubnetId = ref('')

async function loadAvailableSubnets() {
  try {
    const res = await demoApi.deploySubnet()
    if (!props.open || !res || typeof res !== 'object') return
    const list: DeploySubnetSummary[] = Array.isArray(res.subnets) && res.subnets.length
      ? res.subnets
      : res.subnet
        ? [{
            ...res.subnet,
            netmask: res.configDrive?.netmask ?? '',
            allocationPools: normalizePoolList(res.subnet.allocationPools),
            usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
            machineCount: res.machines?.length ?? 0,
            portCount: res.ports?.length ?? 0,
            isPrimary: true,
            deletable: false,
            deleteBlockReason: null,
          }]
        : []
    availableSubnets.value = list
    primarySubnetId.value = res.primarySubnetId || list[0]?.id || ''
    for (const asset of props.assets) {
      const id = asset.machine.id
      if (!subnetIdMap.value[id]) {
        subnetIdMap.value[id] = (rowFor(id)?.currentSubnetId ?? primarySubnetId.value) || list[0]?.id || ''
      }
    }
  } catch {
    availableSubnets.value = []
    primarySubnetId.value = ''
  }
}

function subnetById(id?: string | null): DeploySubnetSummary | null {
  if (!id) return null
  return availableSubnets.value.find(s => s.id === id) ?? null
}

function subnetLabel(id?: string | null): string {
  const sub = subnetById(id)
  return sub ? `${sub.name} (${sub.cidr})` : (id ?? '—')
}

function formatSubnetPools(id?: string | null): string {
  const sub = subnetById(id)
  return sub ? formatSubnetPoolsText(sub.allocationPools) : ''
}

/* ---------- Member preflight: whole-fleet vs per-IP recheck ---------- */
// Before any IP is typed the dialog shows the whole-fleet preflight; once an IP
// is entered, the members-mode recheck for that node replaces its row so
// per-IP problems (port in use, outside pool, duplicates) surface per machine.
const currentPreflightNodes = computed(() => {
  if (!memberPreflightNodes.value.size) return preflightNodes.value
  const merged = new Map(preflightNodes.value)
  for (const [nodeUuid, row] of memberPreflightNodes.value) merged.set(nodeUuid, row)
  return merged
})

function rowFor(nodeUuid: string): BatchIpPreflightNode | undefined {
  return memberPreflightNodes.value.get(nodeUuid) ?? preflightNodes.value.get(nodeUuid)
}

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

const planNeedsRelease = computed(() =>
  Boolean(frozenPlan.value?.members.some(member => member.releaseNetwork)),
)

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
  memberPreflightNodes.value = new Map()
  selectedNodeMap.value = {}
  subnetIdMap.value = {}
  ipMap.value = {}
  availableSubnets.value = []
  primarySubnetId.value = ''
  frozenPlan.value = null
  planIdempotencyKey.value = ''
  resetConfirmationGates()
  dialogError.value = ''
  localBusy.value = false
  preflightLoading.value = false
}

function isPrivateIpv4(value: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) return false
  if (!value.split('.').every(n => Number(n) <= 255)) return false
  return /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value)
}

async function runPreflight(mode: 'fleet' | 'members') {
  const seq = ++preflightSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    if (mode === 'fleet') {
      const nodeUuids = props.assets.map(a => a.machine.id).filter(Boolean)
      if (!nodeUuids.length) {
        preflightNodes.value = new Map()
        return
      }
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
        }
        preflightNodes.value = nextMap
        memberPreflightNodes.value = new Map()
      } finally {
        suppressInvalidate = false
      }
    } else {
      const members = selectedNodeUuids.value
        .map(nodeUuid => {
          const ip = ipMap.value[nodeUuid]?.trim()
          if (!ip || !isPrivateIpv4(ip)) return null
          const subnetId = subnetIdMap.value[nodeUuid]?.trim()
          return { nodeUuid, ip, ...(subnetId ? { subnetId } : {}) }
        })
        .filter((member): member is NonNullable<typeof member> => member !== null)
      if (!members.length) {
        memberPreflightNodes.value = new Map()
        return
      }
      const res = await demoApi.batchIpPreflight({ members })
      if (seq !== preflightSeq || !props.open) return
      const nextMap = new Map<string, BatchIpPreflightNode>()
      suppressInvalidate = true
      try {
        for (const row of res.nodes) {
          nextMap.set(row.nodeUuid, row)
          // A per-IP failure (port in use, outside pool, duplicate) shows as a
          // reason on the machine; it must not silently deselect the node.
        }
        memberPreflightNodes.value = nextMap
      } finally {
        suppressInvalidate = false
      }
    }
  } catch (err) {
    if (seq === preflightSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
      if (mode === 'fleet') preflightNodes.value = new Map()
    }
  } finally {
    if (seq === preflightSeq) preflightLoading.value = false
  }
}

async function onRecheck() {
  if (anyBusy.value) return
  await loadAvailableSubnets()
  await runPreflight('fleet')
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    suppressInvalidate = true
    resetAllState()
    suppressInvalidate = false
    void loadAvailableSubnets().then(() => runPreflight('fleet'))
  } else {
    resetAllState()
  }
}, { immediate: true })

watch(selectedNodeMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

watch(subnetIdMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

watch(ipMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

const selectedNodeUuids = computed(() =>
  props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && fleetEligible(id)),
)

const missingIpCount = computed(() =>
  selectedNodeUuids.value.filter(id => {
    const ip = ipMap.value[id]?.trim()
    return !ip || !isPrivateIpv4(ip)
  }).length,
)

const missingTargetCount = computed(() =>
  selectedNodeUuids.value.filter(id => !currentPreflightNodes.value.get(id)?.eligible).length,
)

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length) return false
  if (missingIpCount.value > 0) return false
  if (missingTargetCount.value > 0) return false
  return true
})

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const members: BatchIpPlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => {
      const ip = ipMap.value[nodeUuid]!.trim()
      const subnetId = subnetIdMap.value[nodeUuid]?.trim()
      return { nodeUuid, ip, ...(subnetId ? { subnetId } : {}) }
    })
    const payload: BatchIpPlanRequest = {
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      members,
    }
    const response = await demoApi.batchIpPlan(payload)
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
        memberPreflightNodes.value = new Map()
      } finally {
        suppressInvalidate = false
      }
      dialogError.value = tr('部分所選機器未通過批次設定部署 IP 前檢查，請檢視各台原因後重新準備。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }
    frozenPlan.value = response.plan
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
  if (planNeedsRelease.value && !confirmRelease.value) return false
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
    // releaseNetwork follows the backend rule (batch-ip.mjs): required and sent
    // as literal true only when any frozen member releases the old network;
    // otherwise the field must be omitted entirely.
    const res = await demoApi.batchConfirm({
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      exclusiveWindow: confirmWindow.value,
      ...(planNeedsRelease.value ? { releaseNetwork: confirmRelease.value } : {}),
      idempotencyKey: idemKey,
    })
    resetAllState()
    emit('submitted', res.batchId)
  } catch (err) {
    // Keep frozenPlan and planIdempotencyKey intact so a retry of the same confirmation reuses the same key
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
    :title="frozenPlan ? tr('批次設定部署 IP · 核對凍結計畫') : tr('批次設定部署 IP · 選擇機器')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-ip-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次設定部署 IP 動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-ip-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div v-if="!frozenPlan" class="batch-stage-select">
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選設定部署 IP 的機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          data-testid="batch-ip-recheck"
          :loading="preflightLoading"
          :disabled="anyBusy"
          @click="onRecheck"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>
      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的部署 IP 資格…') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-ip-select-all"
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
            'is-selected': selectedNodeMap[asset.machine.id] && fleetEligible(asset.machine.id),
            'is-ineligible': currentPreflightNodes.get(asset.machine.id) && !currentPreflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`batch-ip-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="anyBusy || preflightLoading || !fleetEligible(asset.machine.id)"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag size="small" type="info" effect="light" :data-testid="`batch-ip-current-${asset.machine.id}`">
                {{ tr('目前 IP：') }}{{ rowFor(asset.machine.id)?.currentIp ?? asset.machine.deploymentIp ?? '—' }}
              </el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ tr('目前子網：') }}{{ subnetLabel(rowFor(asset.machine.id)?.currentSubnetId) }}
              </el-tag>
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

          <!-- Ineligible reasons -->
          <div
            v-if="currentPreflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-ip-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in currentPreflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="currentPreflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
            :data-testid="`batch-ip-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ currentPreflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <ul>
              <li v-for="warn in currentPreflightNodes.get(asset.machine.id)!.warnings" :key="warn.code">
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>

          <!-- Per-machine target subnet & IP (fleet-eligible, selected machines only) -->
          <div
            v-if="selectedNodeMap[asset.machine.id] && fleetEligible(asset.machine.id)"
            class="batch-node-storage"
          >
            <div
              v-if="availableSubnets.length"
              class="batch-field-row"
              style="margin-top: 6px"
            >
              <label class="batch-field-label">{{ tr('部署子網：') }}</label>
              <el-select
                v-model="subnetIdMap[asset.machine.id]"
                :data-testid="`batch-ip-subnet-${asset.machine.id}`"
                size="small"
                class="batch-subnet-select"
                :placeholder="tr('選擇部署子網')"
                :disabled="anyBusy"
              >
                <el-option
                  v-for="sub in availableSubnets"
                  :key="sub.id"
                  :value="sub.id"
                  :label="`${sub.name} (${sub.cidr})`"
                />
              </el-select>
              <span
                v-if="subnetById(subnetIdMap[asset.machine.id])"
                class="mono batch-subnet-hint"
                :data-testid="`batch-ip-subnet-hint-${asset.machine.id}`"
              >
                {{ tr('分配範圍：{pools}', {
                  pools: formatSubnetPools(subnetIdMap[asset.machine.id]),
                }) }}
              </span>
            </div>
            <div class="batch-field-row" style="margin-top: 6px">
              <label class="batch-field-label">{{ tr('部署 IP：') }}</label>
              <el-input
                v-model="ipMap[asset.machine.id]"
                :data-testid="`batch-ip-value-${asset.machine.id}`"
                size="small"
                class="batch-ip-input"
                :placeholder="tr('新的部署 IP（IPv4）')"
                :disabled="anyBusy"
                @change="runPreflight('members')"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Missing IP / infeasible selection hint -->
      <p
        v-if="selectedNodeUuids.length && missingIpCount"
        class="op-note is-warning"
        data-testid="batch-ip-value-missing"
        style="margin-top: 10px"
      >
        {{ tr('請為每台輸入新的部署 IP') }}
      </p>
      <p
        v-else-if="selectedNodeUuids.length && missingTargetCount"
        class="op-note is-warning"
        data-testid="batch-ip-target-missing"
        style="margin-top: 10px"
      >
        {{ tr('部分所選機器未通過前檢查，請先解除勾選或排除問題後再產生計畫') }}
      </p>
    </div>

    <!-- Stage 2: Frozen Plan Confirmation -->
    <div v-else class="batch-stage-confirm" data-testid="batch-ip-review">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('同時設定：') }}</strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-ip-countdown"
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

      <el-alert
        class="demo-alert"
        type="info"
        :closable="false"
        show-icon
        :title="tr('批次只更新部署 IP，不擦除、不重新盤點、不部署；改 IP 後需重新做網路準備（第 5 步）；任一台失敗或結果不明，其餘機器停止派發，需到看板核對後結案；不自動重試。')"
      />

      <div class="confirm-subhead">{{ tr('逐台設定明細（共 {count} 台）', { count: frozenPlan.members.length }) }}</div>
      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="`batch-ip-plan-member-${member.nodeUuid}`"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span class="mono">（{{ member.nodeUuid }}）</span>
            <span class="mono">{{ member.oldIp }} → {{ member.newIp }}</span>
            <el-tag v-if="member.unchanged" size="small" type="info" effect="plain">{{ tr('不變') }}</el-tag>
            <el-tag v-if="member.releaseNetwork" size="small" type="warning" effect="plain">
              {{ tr('將釋放舊網路；需重做第 5 步') }}
            </el-tag>
          </div>
          <div v-if="member.warnings?.length" class="batch-node-issues is-warning" style="margin-top: 8px">
            <div class="batch-issue-title">{{ tr('提醒事項：') }}</div>
            <ul>
              <li v-for="warn in member.warnings" :key="warn.code">{{ formatIssue(warn) }}</li>
            </ul>
          </div>
        </div>
      </div>

      <div class="batch-confirm-gates">
        <el-checkbox
          v-model="confirmWindow"
          data-testid="batch-ip-confirm-window"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次設定部署 IP 在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <el-checkbox
          v-if="planNeedsRelease"
          v-model="confirmRelease"
          data-testid="batch-ip-confirm-release"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次有機器會釋放舊網路（刪除舊 port／解除 VIF），完成後需重新做網路準備（第 5 步）。') }}
        </el-checkbox>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-ip-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-ip-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次設定部署 IP') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-ip-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ tr('產生設定 IP 計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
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
  overflow-wrap: anywhere;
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
  min-width: 0;
}
.batch-node-head :deep(.el-checkbox) {
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  height: auto;
}
.batch-node-head :deep(.el-checkbox__label) {
  min-width: 0;
  overflow-wrap: anywhere;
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
  min-width: 0;
  max-width: 100%;
}
.batch-node-badges :deep(.el-tag),
.batch-node-badges :deep(.el-tag .el-tag__content) {
  max-width: 100%;
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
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
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.batch-node-storage {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
.batch-field-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.batch-field-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--navy-800);
  min-width: 80px;
}
.batch-subnet-select {
  width: 100%;
  max-width: 240px;
}
.batch-subnet-hint {
  font-size: 12px;
  color: var(--muted);
  min-width: 0;
  overflow-wrap: anywhere;
}
.batch-ip-input {
  width: 100%;
  max-width: 240px;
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
.is-warning {
  color: var(--color-warning-500, #f79009);
}
</style>
