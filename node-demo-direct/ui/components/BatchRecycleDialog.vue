<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi, operationId } from '../client'
import type {
  BatchPreflightIssue,
  BatchRecyclePlan,
  BatchRecyclePlanRequest,
  BatchRecyclePreflightNode,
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
  BATCH_RECYCLE_FAILED: '退役回收失敗；請到單機頁查看',
  RECYCLE_STAGE_UNAVAILABLE: '目前狀態不可執行退役回收',
  RECYCLE_RETRY_SINGLE_NODE: '上次退役回收未完成，請到單機頁重新嘗試',
  RECYCLE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  RECYCLE_STORAGE_MODE_INVALID: '目前儲存模式無法核對',
  BATCH_CHILD_PLAN_MISMATCH: '子計畫與退役回收凍結值不符',
  BATCH_DUPLICATE_BMC_SYSTEM: '同一批有多台機器指向相同的 BMC 系統',
  BATCH_DUPLICATE_DISK_WWN: '同一批有多台機器的核定磁碟 WWN 重複',
  BATCH_PREPARE_FAILED: '回收失敗；請到單機頁查看',
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  PREPARE_RETRY_SINGLE_NODE: '上次回收未完成，請到單機頁重新嘗試',
  ACTIVE_OS_WILL_STOP: '這台目前是 active，回收會結束現有 OS',
  POWER_ON_SHUTDOWN: '這台開機中，回收會先要求正常關機',
  EARLY_RECYCLE: '本輪尚未交付驗收，回收會中止本輪',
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
  if (issue.code === 'BATCH_DUPLICATE_BMC_SYSTEM' || issue.code === 'BATCH_DUPLICATE_DISK_WWN') {
    return `${issue.message || issue.code}（${issue.code}）`
  }
  const known = BATCH_REASON_LABELS[issue.code]
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${tr(issue.message)}（${issue.code}）`
  return issue.code
}

type ExtendedRecyclePreflightNode = BatchRecyclePreflightNode & { earlyRecycle?: boolean }
type ExtendedRecycleMember = BatchRecyclePlan['members'][number] & { earlyRecycle?: boolean }

function nodeEarlyRecycle(node?: ExtendedRecyclePreflightNode): boolean {
  if (!node) return false
  if (typeof node.earlyRecycle === 'boolean') return node.earlyRecycle
  return !node.accepted
}

function memberEarlyRecycle(member: ExtendedRecycleMember): boolean {
  if (typeof member.earlyRecycle === 'boolean') return member.earlyRecycle
  const preflight = preflightNodes.value.get(member.nodeUuid) as ExtendedRecyclePreflightNode | undefined
  if (preflight && typeof preflight.earlyRecycle === 'boolean') return preflight.earlyRecycle
  return !member.accepted
}

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, ExtendedRecyclePreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const forceOffFallback = ref(false)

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
const frozenPlan = ref<BatchRecyclePlan | null>(null)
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
const earlyRecycleCount = computed(() =>
  frozenPlan.value ? frozenPlan.value.members.filter(member => memberEarlyRecycle(member)).length : 0,
)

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
    const res = await demoApi.batchRecyclePreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchRecyclePreflightNode>()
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
    const members: BatchRecyclePlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => ({ nodeUuid }))
    const payload: BatchRecyclePlanRequest = {
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      members,
      forceOffFallback: forceOffFallback.value,
    }
    const response = await demoApi.batchRecyclePlan(payload)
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
  invalidatePlan()
}

const confirmSubmitReady = computed(() => {
  if (!frozenPlan.value || planExpired.value || anyBusy.value) return false
  if (!confirmWindow.value || !confirmOverwrite.value) return false
  return true
})

async function onSubmitConfirm() {
  const plan = frozenPlan.value
  if (!plan || !confirmSubmitReady.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const response = await demoApi.batchConfirm({
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      exclusiveWindow: true,
      overwriteDisks: true,
      idempotencyKey: planIdempotencyKey.value,
    })
    if (seq !== requestSeq) return
    emit('submitted', response.batchId)
    emit('close')
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
    }
  } finally {
    if (seq === requestSeq) localBusy.value = false
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  emit('close')
}

onBeforeUnmount(() => {
  stopCountdown()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    width="min(860px, 94vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-recycle-dialog"
    class="batch-dialog-root"
    @close="onCloseDialog"
  >
    <template #header>
      <div class="batch-dialog-header">
        <span class="dialog-title">
          {{ frozenPlan ? tr('批次退役回收 · 凍結確認') : tr('批次退役回收 · 選擇機器') }}
        </span>
      </div>
    </template>

    <div v-if="dialogError" class="batch-error-box">
      <el-alert
        type="error"
        :title="dialogError"
        :closable="true"
        show-icon
        @close="dialogError = ''"
      />
    </div>

    <!-- Review Phase -->
    <div v-if="frozenPlan" class="batch-recycle-review" data-testid="batch-recycle-review">
      <div class="batch-countdown-bar">
        <span data-testid="batch-recycle-countdown">
          {{ tr('計畫有效時間剩餘：{seconds} 秒', { seconds: remainingSeconds }) }}
        </span>
        <span v-if="planExpired" class="expired-label" data-testid="batch-recycle-expired-notice">
          {{ tr('計畫已到期，請重新準備。') }}
        </span>
      </div>

      <div class="batch-plan-header">
        <div class="plan-summary-chips">
          <span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">/</span>
          <span>{{ tr('同時處理：{n} 台', { n: frozenPlan.concurrency }) }}</span>
          <span class="batch-plan-sep">/</span>
          <span>{{ tr('強制關機備援：') }}<strong>{{ frozenPlan.forceOffFallback ? tr('開') : tr('關') }}</strong></span>
        </div>
      </div>

      <el-alert
        type="warning"
        :closable="false"
        show-icon
        class="batch-explain-alert"
      >
        <template #title>
          <div class="batch-destructive-warning">
            {{ tr('這些機器會被關機、退役，全部已核定磁碟的資料會被永久清除；RAID1 的機器會先移除 RAID；完成後重新盤點並準備網路，回到 available；任一台失敗或結果不明，其餘機器停止派發，需到看板核對後結案；不自動重試；完成後每台仍需「開始新一輪」才能重新跑流程') }}
          </div>
        </template>
      </el-alert>

      <el-alert
        v-if="earlyRecycleCount > 0"
        type="warning"
        :closable="false"
        show-icon
        class="batch-explain-alert"
        data-testid="batch-recycle-early-notice"
        :title="tr('其中 {count} 台尚未交付驗收，回收將中止其本輪流程並擦除全部已核定磁碟。', { count: earlyRecycleCount })"
      />

      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="`batch-recycle-review-${member.nodeUuid}`"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span v-if="member.provisionState" class="mono">({{ member.provisionState }})</span>
            <span v-if="member.powerState" class="mono">· {{ member.powerState }}</span>
            <el-tag
              size="small"
              :type="member.storageMode === 'raid1' ? 'warning' : 'info'"
              effect="plain"
            >
              {{ member.storageMode === 'raid1' ? tr('OS RAID1（會先移除 RAID）') : tr('單碟') }}
            </el-tag>
            <el-tag size="small" type="info" effect="plain">
              {{ tr('{n} 顆核定磁碟', { n: member.diskCount }) }}
            </el-tag>
            <el-tag
              size="small"
              :type="memberEarlyRecycle(member) ? 'warning' : 'success'"
              effect="light"
              :data-testid="`batch-recycle-review-mode-${member.nodeUuid}`"
            >
              {{ memberEarlyRecycle(member) ? tr('中止本輪') : tr('已交付') }}
            </el-tag>
          </div>

          <div v-if="member.warnings && member.warnings.length" class="batch-node-issues is-warning">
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
          data-testid="batch-recycle-confirm-window"
          :disabled="planExpired || localBusy"
        >
          {{ tr('我已確認目前為維護時段，此批機器可立即下線退役') }}
        </el-checkbox>
        <el-checkbox
          v-model="confirmOverwrite"
          data-testid="batch-recycle-confirm-overwrite"
          :disabled="planExpired || localBusy"
        >
          <span class="overwrite-label">
            {{ tr('我了解這 {n} 台的現有系統會被結束，全部已核定磁碟的資料會被永久清除，無法復原', { n: frozenPlan.members.length }) }}
          </span>
        </el-checkbox>
      </div>
    </div>

    <!-- Selection Phase -->
    <div v-else class="batch-recycle-selection">
      <div class="batch-subhead-row">
        <div class="batch-select-all">
          <el-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected"
            :disabled="!eligibleIds.length || anyBusy || preflightLoading"
            data-testid="batch-recycle-select-all"
            @change="onToggleAll"
          >
            {{ tr('全部勾選') }}
          </el-checkbox>
          <span class="batch-count-tip" data-testid="batch-recycle-selected-count">
            {{ tr('已選 {count} / {total} 台', { count: selectedNodeUuids.length, total: assets.length }) }}
          </span>
        </div>
        <div class="batch-preflight-reload">
          <el-button
            size="small"
            :loading="preflightLoading"
            :disabled="anyBusy"
            data-testid="batch-recycle-preflight-reload"
            @click="runPreflight"
          >
            {{ tr('重新檢查機器狀態') }}
          </el-button>
        </div>
      </div>

      <div class="batch-recycle-options">
        <el-checkbox
          v-model="forceOffFallback"
          data-testid="batch-recycle-force-off"
          :disabled="anyBusy"
        >
          {{ tr('OS 未回應 ACPI 正常關機時，改為強制關機（整批適用）') }}
        </el-checkbox>
      </div>

      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-node-card"
          :class="{
            'is-selected': selectedNodeMap[asset.machine.id],
            'is-ineligible': preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`batch-recycle-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="!preflightNodes.get(asset.machine.id)?.eligible || anyBusy || preflightLoading"
              :data-testid="`batch-recycle-check-${asset.machine.id}`"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="batch-node-uuid">({{ asset.machine.id }})</span>
            </el-checkbox>

            <div class="batch-node-badges">
              <el-tag size="small" type="info" effect="plain">
                {{ preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ preflightNodes.get(asset.machine.id)?.powerState ?? asset.machine.powerState }}
              </el-tag>
              <el-tag
                size="small"
                :type="preflightNodes.get(asset.machine.id)?.storageMode === 'raid1' ? 'warning' : 'info'"
                effect="plain"
              >
                {{ preflightNodes.get(asset.machine.id)?.storageMode === 'raid1' ? tr('OS RAID1（會先移除 RAID）') : tr('單碟') }}
              </el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ tr('{n} 顆核定磁碟', { n: preflightNodes.get(asset.machine.id)?.diskCount ?? asset.machine.disks.length }) }}
              </el-tag>
              <el-tag
                size="small"
                :type="preflightNodes.get(asset.machine.id)?.accepted ? 'success' : 'info'"
                effect="light"
              >
                {{ preflightNodes.get(asset.machine.id)?.accepted ? tr('已驗收') : tr('未驗收') }}
              </el-tag>
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)"
                size="small"
                :type="nodeEarlyRecycle(preflightNodes.get(asset.machine.id)) ? 'warning' : 'success'"
                effect="plain"
                :data-testid="`batch-recycle-mode-${asset.machine.id}`"
              >
                {{ nodeEarlyRecycle(preflightNodes.get(asset.machine.id)) ? tr('中止本輪') : tr('已交付') }}
              </el-tag>
            </div>
          </div>

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)!.eligible"
            class="batch-node-issues is-error"
            :data-testid="`batch-recycle-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li
                v-for="reason in preflightNodes.get(asset.machine.id)!.reasons"
                :key="reason.code"
              >
                {{ formatIssue(reason) }}
              </li>
            </ul>
            <div
              v-if="!preflightNodes.get(asset.machine.id)?.accepted && preflightNodes.get(asset.machine.id)?.earlyRecycle !== true"
              class="recycle-unaccepted-hint"
            >
              {{ tr('尚未驗收的機器請先完成第 7 步驗收') }}
            </div>
          </div>

          <!-- Warnings -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
            :data-testid="`batch-recycle-warnings-${asset.machine.id}`"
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

    <template #footer>
      <div class="dialog-foot">
        <el-button
          data-testid="batch-recycle-cancel"
          :disabled="localBusy"
          @click="onCloseDialog"
        >
          {{ tr('取消') }}
        </el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-recycle-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="batch-recycle-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次退役回收') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-recycle-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy"
            @click="onCreatePlan"
          >
            {{ tr('下一步：核對退役回收計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-dialog-root :deep(.el-dialog) {
  max-width: calc(100vw - 16px);
  box-sizing: border-box;
}
.batch-dialog-root :deep(.el-dialog__body) {
  overflow-x: hidden;
  box-sizing: border-box;
}
.batch-recycle-options .el-checkbox { height: auto; white-space: normal; align-items: flex-start; }
.batch-recycle-options :deep(.el-checkbox__label) { white-space: normal; line-height: 1.5; }

.batch-subhead-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.batch-recycle-options {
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
}
.batch-node-head :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.batch-node-head :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.batch-node-uuid {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
  margin-left: 4px;
}
.batch-node-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.batch-node-badges :deep(.el-tag) {
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.3;
  padding: 3px 6px;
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
.recycle-unaccepted-hint {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--danger);
  font-size: 12px;
  color: var(--danger);
  font-weight: 600;
}
.warn-error {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.warn-warning {
  color: var(--color-warning-500, #f79009);
  font-weight: 600;
}
.batch-countdown-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 13px;
  color: var(--muted);
  flex-wrap: wrap;
}
.expired-label {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.batch-explain-alert {
  margin-bottom: 10px;
}
.batch-destructive-warning {
  font-weight: 600;
  line-height: 1.5;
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
  max-height: 45vh;
  overflow-y: auto;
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
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.batch-select-all {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-count-tip {
  font-size: 13px;
  color: var(--muted);
}
.dialog-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
