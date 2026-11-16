<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import type {
  BatchInspectPlan,
  BatchInspectPlanRequest,
  BatchInspectPreflightNode,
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
  BATCH_INSPECT_FAILED: '盤點失敗；請到單機頁查看並重試',
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  INSPECT_RETRY_SINGLE_NODE: '上次盤點未完成，請到單機頁重新嘗試',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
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

function formatIssue(issue: BatchPreflightIssue): string {
  if (issue.code.endsWith('_STAGE_UNAVAILABLE') && issue.message && issue.message !== issue.code) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  const known = BATCH_REASON_LABELS[issue.code]
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${tr(issue.message)}（${issue.code}）`
  return issue.code
}

function formatInspectMode(mode: 'first' | 'refresh' | undefined, restoreAvailable?: boolean): string {
  if (mode === 'refresh') {
    return restoreAvailable
      ? tr('重新盤點（完成後恢復 available）')
      : tr('重新盤點')
  }
  return tr('首次盤點')
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, BatchInspectPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
// Select all only ever covers machines the latest preflight found eligible.
const eligibleIds = computed(() => props.assets.map(asset => asset.machine.id).filter(id => preflightNodes.value.get(id)?.eligible === true))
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
const frozenPlan = ref<BatchInspectPlan | null>(null)
const confirmWindow = ref(false)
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

function resetConfirmationGates() {
  confirmWindow.value = false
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
    const res = await demoApi.batchInspectPreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchInspectPreflightNode>()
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

const selectedNodeUuids = computed(() =>
  props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
)

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length) return false
  return true
})

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const members: BatchInspectPlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => ({ nodeUuid }))
    const payload: BatchInspectPlanRequest = {
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      members,
    }
    const response = await demoApi.batchInspectPlan(payload)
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
      dialogError.value = tr('部分所選機器未通過盤點前檢查，請檢視各台原因後重新準備。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }
    frozenPlan.value = response.plan
    // New plan gets a fresh idempotencyKey; retrying the same confirmation after a network error reuses it.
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
    // Do NOT send overwriteDisks for batch_inspect; backend rejects extra consent fields.
    const res = await demoApi.batchConfirm({
      planId: plan.id,
      digest: plan.digest,
      // The operator no longer types the code; the frozen plan's own code is sent.
      confirmation: plan.confirmation,
      exclusiveWindow: confirmWindow.value,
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
    :title="frozenPlan ? tr('批次硬體盤點 · 核對凍結計畫') : tr('批次硬體盤點 · 選擇機器')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-inspect-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次盤點建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-inspect-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div v-if="!frozenPlan" class="batch-stage-select">
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選盤點機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          data-testid="batch-inspect-recheck"
          :loading="preflightLoading"
          :disabled="anyBusy"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>
      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的盤點資格…') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-inspect-select-all"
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
            'is-selected': selectedNodeMap[asset.machine.id] && preflightNodes.get(asset.machine.id)?.eligible,
            'is-ineligible': preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`batch-inspect-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="anyBusy || preflightLoading || !preflightNodes.get(asset.machine.id)?.eligible"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)"
                size="small"
                :type="preflightNodes.get(asset.machine.id)?.mode === 'refresh' ? 'warning' : 'success'"
                effect="plain"
              >
                {{ formatInspectMode(preflightNodes.get(asset.machine.id)?.mode, preflightNodes.get(asset.machine.id)?.restoreAvailable) }}
              </el-tag>
              <el-tag size="small" type="primary" effect="light">{{ asset.machine.provisionState }}</el-tag>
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

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-inspect-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
          >
            <div class="batch-issue-title">{{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <ul>
              <li v-for="warn in preflightNodes.get(asset.machine.id)!.warnings" :key="warn.code">
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <!-- Stage 2: Frozen Plan Confirmation -->
    <div v-else class="batch-stage-confirm" data-testid="batch-inspect-review">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('同時盤點：') }}</strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-inspect-countdown"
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
        :title="tr('機器會開機進入 IPA 採集硬體，不擦除磁碟、不部署；批次進行中其他機器的單機操作暫停；失敗的機器不會自動重試。')"
      />

      <div class="confirm-subhead">{{ tr('逐台盤點明細（共 {count} 台）', { count: frozenPlan.members.length }) }}</div>
      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span>·</span>
            <span>{{ formatInspectMode(member.mode, member.restoreAvailable) }}</span>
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
          data-testid="batch-inspect-confirm-window"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次盤點在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-inspect-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-inspect-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次盤點') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-inspect-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ tr('產生盤點計畫') }}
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
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
}
.batch-select-all {
  margin-bottom: 8px;
}
</style>
