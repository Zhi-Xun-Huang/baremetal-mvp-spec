<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import type {
  BatchPreflightIssue,
  BatchPrepareMember,
  BatchPreparePlan,
  BatchPreparePlanRequest,
  BatchPreparePreflightNode,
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
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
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

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, BatchPreparePreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const forceOffFallback = ref(false)

// Select all only covers machines the latest preflight found eligible.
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

const MAX_CONCURRENCY = 2

/* ---------- Frozen Plan & Confirmation State ---------- */
const frozenPlan = ref<BatchPreparePlan | null>(null)
const confirmWindow = ref(false)
const confirmOverwrite = ref(false)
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
  confirmOverwrite.value = false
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
  forceOffFallback.value = false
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
    const res = await demoApi.batchPreparePreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchPreparePreflightNode>()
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

watch(forceOffFallback, () => {
  invalidatePlan()
})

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
    const members: BatchPreparePlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => ({ nodeUuid }))
    const payload: BatchPreparePlanRequest = {
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      members,
      forceOffFallback: forceOffFallback.value,
    }
    const response = await demoApi.batchPreparePlan(payload)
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
      dialogError.value = tr('部分所選機器未通過回收前檢查，請檢視各台原因後重新準備。')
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
  if (!confirmWindow.value || !confirmOverwrite.value) return false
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
    const res = await demoApi.batchConfirm({
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      exclusiveWindow: confirmWindow.value,
      overwriteDisks: confirmOverwrite.value,
      idempotencyKey: idemKey,
    })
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
    :title="frozenPlan ? tr('批次回收至可管理 · 核對凍結計畫') : tr('批次回收至可管理 · 選擇機器')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-prepare-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次回收建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-prepare-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div v-if="!frozenPlan" class="batch-stage-select">
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選回收機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          plain
          data-testid="batch-prepare-recheck"
          :loading="preflightLoading"
          :disabled="anyBusy"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>

      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的回收資格…') }}
      </p>

      <div class="batch-prepare-options">
        <el-checkbox
          v-model="forceOffFallback"
          data-testid="batch-prepare-force-off"
          :disabled="anyBusy || preflightLoading"
        >
          {{ tr('OS 未回應 ACPI 正常關機時，改為強制關機（整批適用）') }}
        </el-checkbox>
      </div>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-prepare-select-all"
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
          :data-testid="`batch-prepare-node-${asset.machine.id}`"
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
                v-if="preflightNodes.get(asset.machine.id)?.newMachine"
                size="small"
                type="success"
                effect="light"
              >
                {{ tr('新機') }}
              </el-tag>
              <el-tag size="small" type="primary" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag size="small" type="info" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.powerState ?? asset.machine.powerState }}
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
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-prepare-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
            <div
              v-if="(preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState) === 'active' && preflightNodes.get(asset.machine.id)?.reasons?.some(r => r.code === 'PREPARE_STAGE_UNAVAILABLE')"
              class="batch-prepare-active-hint"
              data-testid="batch-prepare-active-hint"
            >
              {{ tr('已部署的機器要回收，請使用第 8 步「退役與回收入池」。') }}
            </div>
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
            :data-testid="`batch-prepare-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <ul>
              <li
                v-for="warn in preflightNodes.get(asset.machine.id)!.warnings"
                :key="warn.code"
                :class="{
                  'warn-error': warn.code === 'ACTIVE_OS_WILL_STOP',
                  'warn-warning': warn.code === 'POWER_ON_SHUTDOWN',
                }"
              >
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <!-- Stage 2: Review Frozen Plan -->
    <div v-else class="batch-stage-confirm" data-testid="batch-prepare-review">
      <div class="batch-plan-header">
        <div>
          <span>{{ tr('計畫 ID：') }}<strong class="mono">{{ frozenPlan.id }}</strong></span>
          <span class="batch-plan-sep">|</span>
          <span>{{ tr('同時回收：') }}<strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}</strong></span>
          <span class="batch-plan-sep">|</span>
          <span>
            {{ tr('強制關機備援：') }}<strong>{{ frozenPlan.forceOffFallback ? tr('已開啟（OS 未回應 ACPI 時改為強制關機）') : tr('未開啟（僅正常關機）') }}</strong>
          </span>
        </div>
        <el-tag
          :type="remainingSeconds > 60 ? 'info' : 'danger'"
          effect="dark"
          data-testid="batch-prepare-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        type="warning"
        :closable="false"
        show-icon
        class="batch-explain-alert"
        :title="tr('破壞性動作注意')"
        :description="tr('會要求正常關機、退役舊部署（active 機器的 OS 會被結束）、停用自動清洗並轉回 manageable；新機只會轉為 manageable；不擦除磁碟、不部署；任一台失敗或結果不明，其餘機器會停止派發，需要到看板核對後結案；不自動重試。')"
      />

      <div class="batch-subhead-row" style="margin-top: 14px">
        <div class="confirm-subhead">
          {{ tr('逐台回收明細（共 {count} 台）', { count: frozenPlan.members.length }) }}
        </div>
      </div>

      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span class="mono">（{{ member.nodeUuid }}）</span>
            <el-tag v-if="member.newMachine" size="small" type="success" effect="light">{{ tr('新機') }}</el-tag>
            <el-tag size="small" type="primary" effect="light">{{ member.provisionState }}</el-tag>
            <el-tag size="small" type="info" effect="light">{{ member.powerState }}</el-tag>
          </div>

          <div v-if="member.warnings?.length" class="batch-node-issues is-warning" style="margin-top: 8px">
            <div class="batch-issue-title">{{ tr('提醒事項：') }}</div>
            <ul>
              <li
                v-for="warn in member.warnings"
                :key="warn.code"
                :class="{
                  'warn-error': warn.code === 'ACTIVE_OS_WILL_STOP',
                  'warn-warning': warn.code === 'POWER_ON_SHUTDOWN',
                }"
              >
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>

      <div class="batch-confirm-gates">
        <el-checkbox
          v-model="confirmWindow"
          data-testid="batch-prepare-confirm-window"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次回收在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <el-checkbox
          v-model="confirmOverwrite"
          data-testid="batch-prepare-confirm-overwrite"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          <span class="overwrite-label">
            {{ tr('我了解這 {count} 台的現有部署會被退役，active 機器的 OS 將被結束。', { count: frozenPlan.members.length }) }}
          </span>
        </el-checkbox>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button
          data-testid="batch-prepare-cancel"
          :disabled="localBusy"
          @click="onCloseDialog"
        >
          {{ tr('取消') }}
        </el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-prepare-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="batch-prepare-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次回收') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-prepare-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy"
            @click="onCreatePlan"
          >
            {{ tr('產生回收計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
/* Long option text must wrap on narrow screens instead of widening the dialog. */
.batch-prepare-options .el-checkbox { height: auto; white-space: normal; align-items: flex-start; }
.batch-prepare-options :deep(.el-checkbox__label) { white-space: normal; line-height: 1.5; }

.batch-subhead-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.confirm-subhead {
  font-weight: 600;
  font-size: 14px;
}
.batch-prepare-options {
  margin-bottom: 10px;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
}
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 52vh;
  overflow-y: auto;
  padding-right: 4px;
}
.batch-node-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  transition: border-color 0.2s, background 0.2s;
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
.warn-error {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.warn-warning {
  color: var(--color-warning-500, #f79009);
  font-weight: 600;
}
.batch-explain-alert {
  margin-bottom: 10px;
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
.overwrite-label {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.batch-select-all {
  margin-bottom: 8px;
}
.batch-prepare-active-hint {
  margin-top: 6px;
  font-weight: 500;
  line-height: 1.4;
}
</style>
