<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi } from '../client'
import { BATCH_REASON_LABELS as labels, formatIssue as formatIssueShared, formatResultError as formatResultErrorShared } from '../batch/labels'
import { fmtTime as fmtTimeShared } from '../batch/format'
import { applyInitialSelection, writeBatchWorkset } from '../batch/workset'
import type {
  BatchApprovePlan,
  BatchApprovePreflightNode,
  BatchApproveResult,
  BatchPreflightIssue,
  DemoState,
} from '../../contracts/demo-api'

const props = defineProps<{
  open: boolean
  assets: DemoState['assets']
  hardwareEnabled: boolean
  busy: boolean
  initialSelection?: string[]
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const BATCH_REASON_LABELS = labels

// Approval's fence reasons carry approval-specific backend texts that differ
// from the shared table (which serves deploy/erase wording for the same codes);
// show the backend message first for those codes, like BatchAcceptDialog does
// for its stage-unavailable reason.
const APPROVAL_MESSAGE_FIRST = new Set([
  'NODE_NOT_FOUND',
  'ADMINISTRATIVE_PENDING',
  'JOB_IN_PROGRESS',
  'JOB_UNKNOWN',
  'INVENTORY_STALE',
  'CUSTOMER_HOLD',
  'BURNIN_OPEN',
])
const formatIssue = (issue: BatchPreflightIssue): string => {
  if (APPROVAL_MESSAGE_FIRST.has(issue.code) && issue.message && issue.message !== issue.code) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  return formatIssueShared(issue, tr)
}
const formatResultError = (res: BatchApproveResult): string =>
  formatResultErrorShared({ code: res.status === 'failed' ? res.code : undefined, message: res.status === 'failed' ? res.message : undefined }, tr)
const fmtTime = (value: string | null | undefined) => fmtTimeShared(value, tr, () => locale.value)

// Decimal capacity, as disk vendors label it — same formatting as the
// single-node approval card in App.vue (fmtDiskSize).
function fmtDiskSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  return bytes >= 1e12 ? `${(bytes / 1e12).toFixed(2)} TB` : `${(bytes / 1e9).toFixed(1)} GB`
}

/* ---------- State ---------- */
const preflightNodes = ref<Map<string, BatchApprovePreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
// S5: pre-tick (work set ∩ eligible) once, after the first preflight of each open.
let pendingInitialSelection = false
const frozenPlan = ref<BatchApprovePlan | null>(null)
const attestDisks = ref(false)
const submitting = ref(false)
const dialogError = ref('')
const executionResults = ref<BatchApproveResult[] | null>(null)
const capturedAtMap = ref<Map<string, string>>(new Map())
let preflightSeq = 0
let requestSeq = 0
const nowMs = ref(Date.now())
let countdownTimer: number | null = null

const localBusy = computed(() => props.busy || submitting.value)
const anyBusy = computed(() => localBusy.value || preflightLoading.value)

const eligibleIds = computed(() =>
  props.assets.map(asset => asset.machine.id).filter(id => preflightNodes.value.get(id)?.eligible === true),
)
const allSelected = computed(() =>
  eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true),
)
const someSelected = computed(() =>
  !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true),
)

const selectedNodeUuids = computed(() =>
  props.assets.map(asset => asset.machine.id).filter(id => selectedNodeMap.value[id] === true),
)

function machineName(nodeUuid: string): string {
  const asset = props.assets.find(a => a.machine.id === nodeUuid)
  return asset?.machine.name ?? nodeUuid
}

function capturedAtFor(nodeUuid: string): string | null {
  return capturedAtMap.value.get(nodeUuid) ?? null
}

/* ---------- Countdown (120 s plan TTL, same as the batch backend) ---------- */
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

/* ---------- Selection ---------- */
function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value) return false
  return selectedNodeUuids.value.length > 0
})

function resetForm() {
  preflightSeq++
  requestSeq++
  stopCountdown()
  preflightNodes.value = new Map()
  selectedNodeMap.value = {}
  frozenPlan.value = null
  attestDisks.value = false
  submitting.value = false
  dialogError.value = ''
  executionResults.value = null
  capturedAtMap.value = new Map()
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
    const res = await demoApi.batchApprovePreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchApprovePreflightNode>()
    const nextCapturedAt = new Map<string, string>()
    for (const row of res.nodes) {
      nextMap.set(row.nodeUuid, row)
      if (row.capturedAt) nextCapturedAt.set(row.nodeUuid, row.capturedAt)
      if (!row.eligible) {
        selectedNodeMap.value[row.nodeUuid] = false
      }
    }
    preflightNodes.value = nextMap
    capturedAtMap.value = nextCapturedAt
    if (pendingInitialSelection) {
      pendingInitialSelection = false
      applyInitialSelection(selectedNodeMap, nextMap.values(), props.initialSelection)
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

/* ---------- Plan (freeze) ---------- */
async function onCreatePlan() {
  if (!canCreatePlan.value || localBusy.value) return
  const seq = ++requestSeq
  submitting.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchApprovePlan({ nodeUuids: selectedNodeUuids.value })
    if (seq !== requestSeq || !props.open) return
    if (!res.eligible || !res.plan) {
      const nextMap = new Map<string, BatchApprovePreflightNode>()
      for (const row of res.nodes) {
        nextMap.set(row.nodeUuid, row)
        if (!row.eligible) selectedNodeMap.value[row.nodeUuid] = false
      }
      preflightNodes.value = nextMap
      dialogError.value = tr('部分所選機器未通過批次磁碟核定前檢查，請檢視各台原因後重新準備。')
      frozenPlan.value = null
      return
    }
    frozenPlan.value = res.plan
    attestDisks.value = false
    startCountdown()
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
    }
  } finally {
    if (seq === requestSeq) submitting.value = false
  }
}

function onBackToSelection() {
  if (submitting.value) return
  requestSeq++
  frozenPlan.value = null
  attestDisks.value = false
  stopCountdown()
  dialogError.value = ''
}

/* ---------- Execute (synchronous, no batch run) ---------- */
const canSubmit = computed(() => {
  if (!props.hardwareEnabled) return false
  if (!frozenPlan.value || planExpired.value || anyBusy.value) return false
  return attestDisks.value === true
})

async function onSubmit() {
  const plan = frozenPlan.value
  if (!plan || !canSubmit.value || submitting.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  submitting.value = true
  dialogError.value = ''
  try {
    // Exact consent payload: the backend rejects extra fields and requires the
    // literal attestDisks=true attestation.
    const res = await demoApi.batchApproveExecute({
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      attestDisks: true,
    })
    if (!props.open) return
    executionResults.value = res.results
    const okUuids = res.results.filter(r => r.status === 'approved').map(r => r.nodeUuid)
    if (okUuids.length && props.initialSelection === undefined) writeBatchWorkset(okUuids)
    stopCountdown()
  } catch (err) {
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    submitting.value = false
  }
}

function onCloseDialog() {
  if (submitting.value) return
  resetForm()
  emit('close')
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    resetForm()
    pendingInitialSelection = true
    void runPreflight()
  } else {
    pendingInitialSelection = false
    resetForm()
  }
}, { immediate: true })

onBeforeUnmount(() => {
  resetForm()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-approve-dialog"
    @close="onCloseDialog"
  >
    <template #header>
      <span class="dialog-title">
        {{
          executionResults
            ? tr('批次磁碟核定 · 核定結果')
            : frozenPlan
              ? tr('批次磁碟核定 · 核對凍結計畫')
              : tr('批次磁碟核定 · 選擇機器')
        }}
      </span>
    </template>

    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次磁碟核定動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-approve-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage: Results (synchronous, no retry) -->
    <div v-if="executionResults" class="batch-approve-results">
      <el-alert
        :type="executionResults.every(r => r.status === 'approved') ? 'success' : 'warning'"
        :closable="false"
        show-icon
        class="batch-result-summary"
        :title="executionResults.every(r => r.status === 'approved') ? tr('批次磁碟核定已全數完成') : tr('批次磁碟核定部分完成或有失敗')"
      />
      <div class="batch-result-list">
        <div
          v-for="res in executionResults"
          :key="res.nodeUuid"
          class="batch-result-card"
          :class="res.status === 'approved' ? 'is-success' : 'is-error'"
          :data-testid="`batch-approve-result-${res.nodeUuid}`"
        >
          <div class="batch-result-head">
            <strong>{{ machineName(res.nodeUuid) }}</strong>
            <span class="batch-node-uuid">({{ res.nodeUuid }})</span>
            <el-tag :type="res.status === 'approved' ? 'success' : 'danger'" effect="plain">
              {{ res.status === 'approved' ? tr('已核定') : tr('失敗') }}
            </el-tag>
          </div>
          <div class="batch-result-detail">
            <span v-if="res.status === 'approved'" class="success-msg">{{ tr('核定紀錄已寫入') }}</span>
            <span v-else class="error-msg">{{ formatResultError(res) }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Stage 2: Review frozen plan (all disks per machine, untruncated) -->
    <div v-else-if="frozenPlan" class="batch-stage-confirm" data-testid="batch-approve-review">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <span>{{ tr('確認碼：') }}<strong class="mono">{{ frozenPlan.confirmation }}</strong></span>
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-approve-countdown"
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
        data-testid="batch-approve-expired-alert"
        :title="tr('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')"
      />

      <el-alert
        class="demo-alert"
        type="info"
        :closable="false"
        show-icon
        :title="tr('批次磁碟核定把每台機器本次盤點回報的完整磁碟集合寫入核定紀錄；不擦除、不開關機、不寫入 Ironic；核定後才開放第 4 步擦除與 OS 儲存配置。')"
      />

      <div class="confirm-subhead">{{ tr('逐台核定明細（共 {count} 台）', { count: frozenPlan.members.length }) }}</div>
      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="`batch-approve-plan-member-${member.nodeUuid}`"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ machineName(member.nodeUuid) }}</strong>
            <span class="mono batch-node-uuid">（{{ member.nodeUuid }}）</span>
            <el-tag size="small" type="info" effect="plain">
              {{ tr('{n} 顆核定磁碟', { n: member.disks.length }) }}
            </el-tag>
          </div>
          <p class="approval-meta">
            {{ tr('盤點時間：{time}', { time: fmtTime(capturedAtFor(member.nodeUuid)) }) }}
          </p>
          <ul
            class="approve-disk-list"
            :data-testid="`batch-approve-member-disks-${member.nodeUuid}`"
          >
            <li v-for="disk in member.disks" :key="disk.wwn" class="approve-disk-row">
              <span class="disk-main">
                <strong class="disk-model">{{ disk.model }}</strong>
                <span class="batch-plan-sep">·</span>
                <span>{{ fmtDiskSize(disk.sizeBytes) }}</span>
                <span class="batch-plan-sep">·</span>
                <span class="disk-transport">{{ disk.transport }}</span>
              </span>
              <span class="mono disk-identity">{{ tr('序號：') }}{{ disk.serial }} · {{ disk.wwn }}</span>
            </li>
          </ul>
        </div>
      </div>

      <div class="batch-confirm-gates">
        <el-checkbox
          v-model="attestDisks"
          data-testid="batch-approve-confirm-attest"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          <span class="overwrite-label">{{ tr('我已逐台核對以上磁碟清單為該機完整擦除範圍') }}</span>
        </el-checkbox>
      </div>
    </div>

    <!-- Stage 1: Selection -->
    <div v-else class="batch-stage-select">
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選核定磁碟的機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          data-testid="batch-approve-recheck"
          :loading="preflightLoading"
          :disabled="localBusy"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>
      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的核定資格…') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-approve-select-all"
        :disabled="localBusy || preflightLoading"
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
          :data-testid="`batch-approve-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="localBusy || preflightLoading || !preflightNodes.get(asset.machine.id)?.eligible"
              :data-testid="`batch-approve-check-${asset.machine.id}`"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)?.eligible"
                size="small"
                type="info"
                effect="plain"
              >
                {{ tr('{n} 顆核定磁碟', { n: preflightNodes.get(asset.machine.id)!.disks.length }) }}
              </el-tag>
            </div>
          </div>

          <div
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-approve-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="executionResults">
          <el-button
            data-testid="batch-approve-close"
            type="primary"
            @click="onCloseDialog"
          >
            {{ tr('關閉') }}
          </el-button>
        </template>
        <template v-else-if="frozenPlan">
          <el-button
            data-testid="batch-approve-back"
            :disabled="submitting"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-approve-confirm-submit"
            :disabled="!canSubmit"
            :loading="submitting"
            @click="onSubmit"
          >
            {{ tr('送出批次核定') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-approve-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ tr('產生核定計畫') }}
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
  max-width: 100%;
  box-sizing: border-box;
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
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.batch-select-all {
  margin-bottom: 8px;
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
  max-width: 100%;
  box-sizing: border-box;
}
.batch-plan-member-chain {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.approval-meta {
  margin: 6px 0 4px;
  font-size: 12.5px;
  color: var(--muted);
}
.approve-disk-list {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.approve-disk-row {
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--card);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.disk-main {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px;
  min-width: 0;
}
.disk-identity {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
  overflow-wrap: anywhere;
}
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.batch-confirm-gates :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.batch-confirm-gates :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.overwrite-label {
  font-weight: 600;
}
.batch-approve-results {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.batch-result-summary {
  margin-bottom: 4px;
}
.batch-result-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 48vh;
  overflow-y: auto;
}
.batch-result-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  overflow-wrap: anywhere;
}
.batch-result-card.is-success {
  border-color: var(--color-success-500, #12b76a);
}
.batch-result-card.is-error {
  border-color: var(--danger);
}
.batch-result-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.batch-result-detail {
  font-size: 13px;
}
.success-msg {
  color: var(--color-success-500, #12b76a);
}
.error-msg {
  color: var(--danger);
  font-weight: 500;
}
.dialog-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
