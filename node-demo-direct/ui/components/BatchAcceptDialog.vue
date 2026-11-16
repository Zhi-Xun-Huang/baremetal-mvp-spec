<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import type {
  BatchAcceptPreflightNode,
  BatchAcceptRequest,
  BatchLocalResult,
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
  (e: 'select-node', nodeUuid: string): void
}>()

const BATCH_REASON_LABELS: Record<string, string> = {
  BATCH_ACCEPT_FAILED: '驗收失敗；請到單機頁查看',
  ACCEPT_STAGE_UNAVAILABLE: '目前狀態不可執行驗收',
  ALREADY_ACCEPTED: '本輪已驗收',
  BATCH_ACCEPT_RAID_REQUIRED: '目前儲存模式需要 OS RAID 驗收',
  BATCH_IN_PROGRESS: '批次進行中或待核對，其他寫入暫停',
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
  CUSTOMER_HOLD: '客戶機圍欄中',
  CYCLE_CHANGED: '輪次已改變，請重新檢查',
}

function formatIssue(issue: BatchPreflightIssue): string {
  if (issue.code === 'ACCEPT_STAGE_UNAVAILABLE') {
    return issue.message ? `${tr(issue.message)}（${issue.code}）` : issue.code
  }
  if (issue.code === 'ALREADY_ACCEPTED') {
    return `${tr('本輪已驗收')}（${issue.code}）`
  }
  const known = BATCH_REASON_LABELS[issue.code]
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${tr(issue.message)}（${issue.code}）`
  return issue.code
}

function formatResultError(res: BatchLocalResult): string {
  if (res.code === 'ALREADY_ACCEPTED') {
    return `${tr('本輪已驗收')}（ALREADY_ACCEPTED）`
  }
  if (res.message) {
    return res.code ? `${tr(res.message)}（${res.code}）` : tr(res.message)
  }
  const label = res.code ? BATCH_REASON_LABELS[res.code] : undefined
  if (label) {
    return `${tr(label)}（${res.code}）`
  }
  return res.code || tr('操作失敗')
}

/* ---------- State ---------- */
const preflightNodes = ref<Map<string, BatchAcceptPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const submitting = ref(false)
const dialogError = ref('')
const executionResults = ref<BatchLocalResult[] | null>(null)
let preflightSeq = 0

// Checkbox items
const checks = ref({
  boot: false,
  network: false,
  rootDisk: false,
  gpu: false,
  excludedDisk: false,
  raid: false,
  attestedEach: false,
})
const notes = ref('')

const localBusy = computed(() => props.busy || submitting.value)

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

const selectedNodes = computed(() =>
  selectedNodeUuids.value
    .map(id => preflightNodes.value.get(id))
    .filter((n): n is BatchAcceptPreflightNode => Boolean(n)),
)

const hasRaidSelected = computed(() =>
  selectedNodes.value.some(n => n.storageMode === 'raid1'),
)

// Budget maxlength against the fixed Chinese suffix actually appended by the server (server/batch-local.mjs).
const rawSuffix = computed(() => `（批次驗收，共 ${selectedNodeUuids.value.length} 台）`)
const suffix = computed(() => tr('（批次驗收，共 {count} 台）', { count: selectedNodeUuids.value.length }))
const maxNotesLength = computed(() => Math.max(0, 2000 - rawSuffix.value.length))

const canSubmit = computed(() => {
  if (!props.hardwareEnabled) return false
  if (selectedNodeUuids.value.length === 0) return false
  if (!checks.value.boot || !checks.value.network || !checks.value.rootDisk || !checks.value.gpu || !checks.value.excludedDisk) return false
  if (hasRaidSelected.value && !checks.value.raid) return false
  if (!checks.value.attestedEach) return false
  const trimmed = notes.value.trim()
  if (trimmed.length < 3 || notes.value.length > maxNotesLength.value) return false
  return true
})

function onToggleAll(val: boolean | string | number) {
  const next = Boolean(val)
  for (const id of eligibleIds.value) {
    selectedNodeMap.value[id] = next
  }
}

function machineName(nodeUuid: string): string {
  const asset = props.assets.find(a => a.machine.id === nodeUuid)
  return asset?.machine.name ?? nodeUuid
}

function resetForm() {
  checks.value = {
    boot: false,
    network: false,
    rootDisk: false,
    gpu: false,
    excludedDisk: false,
    raid: false,
    attestedEach: false,
  }
  notes.value = ''
  dialogError.value = ''
  executionResults.value = null
  selectedNodeMap.value = {}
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
    const res = await demoApi.batchAcceptPreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchAcceptPreflightNode>()
    for (const row of res.results) {
      nextMap.set(row.nodeUuid, row)
      if (!row.eligible) {
        selectedNodeMap.value[row.nodeUuid] = false
      }
    }
    preflightNodes.value = nextMap
  } catch (err) {
    if (seq === preflightSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
      preflightNodes.value = new Map()
    }
  } finally {
    if (seq === preflightSeq) preflightLoading.value = false
  }
}

async function onSubmit() {
  if (!canSubmit.value || localBusy.value) return
  submitting.value = true
  dialogError.value = ''

  const payload: BatchAcceptRequest = {
    members: selectedNodeUuids.value.map(nodeUuid => ({ nodeUuid })),
    boot: true,
    network: true,
    rootDisk: true,
    gpu: true,
    excludedDisk: true,
    ...(hasRaidSelected.value ? { raid: true } : {}),
    notes: notes.value,
    attestedEach: true,
  }

  try {
    const res = await demoApi.batchAccept(payload)
    executionResults.value = res.results
  } catch (err) {
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    submitting.value = false
  }
}

async function onRetryFailed() {
  if (!executionResults.value) return
  const failedUuids = executionResults.value.filter(r => !r.ok).map(r => r.nodeUuid)
  executionResults.value = null
  dialogError.value = ''
  await runPreflight()
  for (const asset of props.assets) {
    const id = asset.machine.id
    selectedNodeMap.value[id] = failedUuids.includes(id) && preflightNodes.value.get(id)?.eligible === true
  }
}

function onCloseDialog() {
  emit('close')
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    resetForm()
    void runPreflight()
  } else {
    resetForm()
  }
}, { immediate: true })
</script>

<template>
  <el-dialog
    :model-value="open"
    width="min(860px, 94vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-accept-dialog"
    class="batch-dialog-root"
    @close="onCloseDialog"
  >
    <template #header>
      <div class="batch-dialog-header">
        <span class="dialog-title">
          {{ executionResults ? tr('批次驗收 · 執行結果') : tr('批次驗收 · 選擇機器') }}
        </span>
      </div>
    </template>

    <div v-if="dialogError" class="batch-error-box">
      <el-alert
        type="error"
        :title="dialogError"
        data-testid="batch-accept-error"
        :closable="true"
        show-icon
        @close="dialogError = ''"
      />
    </div>

    <!-- Execution Results View -->
    <div v-if="executionResults" class="batch-accept-results">
      <el-alert
        :type="executionResults.every(r => r.ok) ? 'success' : 'warning'"
        :closable="false"
        show-icon
        class="batch-result-summary"
        :title="executionResults.every(r => r.ok) ? tr('批次驗收已全數完成') : tr('批次驗收部分完成或有失敗')"
      />

      <div class="batch-result-list">
        <div
          v-for="res in executionResults"
          :key="res.nodeUuid"
          class="batch-result-card"
          :class="res.ok ? 'is-success' : 'is-error'"
          :data-testid="`batch-accept-result-${res.nodeUuid}`"
        >
          <div class="batch-result-head">
            <strong>{{ machineName(res.nodeUuid) }}</strong>
            <span class="batch-node-uuid">({{ res.nodeUuid }})</span>
            <el-tag :type="res.ok ? 'success' : 'danger'" effect="plain">
              {{ res.ok ? tr('成功') : tr('失敗') }}
            </el-tag>
          </div>
          <div class="batch-result-detail">
            <span v-if="res.ok" class="success-msg">{{ tr('驗收紀錄已寫入') }}</span>
            <span v-else class="error-msg">{{ formatResultError(res) }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Form & Selection View -->
    <div v-else class="batch-accept-form">
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        class="batch-accept-notice"
        data-testid="batch-accept-notice"
        :title="tr('這是人工驗收聲明，不是自動化證明')"
        :description="tr('驗收代表你已經逐台透過 KVM 或登入系統確認過。這裡不會替你檢查機器。')"
      />

      <div class="batch-subhead-row">
        <div class="batch-select-all">
          <el-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected"
            :disabled="!eligibleIds.length || localBusy || preflightLoading"
            data-testid="batch-accept-select-all"
            @change="onToggleAll"
          >
            {{ tr('全部勾選') }}
          </el-checkbox>
          <span class="batch-count-tip" data-testid="batch-accept-selected-count">
            {{ tr('已選 {count} / {total} 台', { count: selectedNodeUuids.length, total: assets.length }) }}
          </span>
        </div>
        <div class="batch-preflight-reload">
          <el-button
            size="small"
            :loading="preflightLoading"
            :disabled="localBusy"
            data-testid="batch-accept-preflight-reload"
            @click="runPreflight"
          >
            {{ tr('重新檢查機器狀態') }}
          </el-button>
        </div>
      </div>

      <!-- Node List -->
      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-node-card"
          :class="{
            'is-selected': selectedNodeMap[asset.machine.id],
            'is-ineligible': preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`batch-accept-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="!preflightNodes.get(asset.machine.id)?.eligible || localBusy || preflightLoading"
              :data-testid="`batch-accept-check-${asset.machine.id}`"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="batch-node-uuid">({{ asset.machine.id }})</span>
            </el-checkbox>

            <div class="batch-node-badges">
              <el-tag size="small" type="info" effect="plain">
                {{ preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag
                size="small"
                :type="preflightNodes.get(asset.machine.id)?.storageMode === 'raid1' ? 'warning' : 'info'"
                effect="plain"
              >
                {{ preflightNodes.get(asset.machine.id)?.storageMode === 'raid1' ? tr('OS RAID1') : tr('單碟') }}
              </el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ preflightNodes.get(asset.machine.id)?.cycleNumber != null ? tr('第 {cycle} 輪', { cycle: preflightNodes.get(asset.machine.id)!.cycleNumber! }) : '—' }}
              </el-tag>
            </div>
          </div>

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)!.eligible"
            class="batch-node-issues is-error"
            :data-testid="`batch-accept-reasons-${asset.machine.id}`"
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
          </div>
        </div>
      </div>

      <!-- Human Checklist Section -->
      <div class="batch-checklist-section">
        <div class="checklist-title">{{ tr('人工檢查項目（整批適用）') }}</div>
        <div class="checklist-items">
          <el-checkbox v-model="checks.boot" data-testid="batch-accept-boot">
            {{ tr('開機：節點可完成開機自我測試並進入預期狀態，無致命錯誤。') }}
          </el-checkbox>
          <el-checkbox v-model="checks.network" data-testid="batch-accept-network">
            {{ tr('網路：管理網路與部署網路連線正常，可達預期端點。') }}
          </el-checkbox>
          <el-checkbox v-model="checks.rootDisk" data-testid="batch-accept-root-disk">
            {{ tr('系統碟：由預期的系統碟（root disk）開機，非其他磁碟。') }}
          </el-checkbox>
          <el-checkbox v-model="checks.gpu" data-testid="batch-accept-gpu">
            {{ tr('GPU：所有預期 GPU 已被作業系統列舉且無錯誤。') }}
          </el-checkbox>
          <el-checkbox v-if="hasRaidSelected" v-model="checks.excludedDisk" data-testid="batch-accept-excluded-disk">
            {{ tr('磁碟角色（RAID1）：所選兩顆為預期的 OS RAID1 成員，沒有任何資料碟或 data RAID。') }}
          </el-checkbox>
          <el-checkbox v-else v-model="checks.excludedDisk" data-testid="batch-accept-excluded-disk">
            {{ tr('排除磁碟：另一顆盤仍可列舉，但沒有被當成根磁碟，也沒有被本次 OS 部署寫入。') }}
          </el-checkbox>
          <el-checkbox v-if="hasRaidSelected" v-model="checks.raid" data-testid="batch-accept-raid">
            {{ tr('RAID1：已人工確認 md 成員正確、陣列非降級、同步已完成，且重啟後仍維持；相關證據已記錄於備註。') }}
          </el-checkbox>
        </div>

        <div class="attestation-gate">
          <el-checkbox v-model="checks.attestedEach" data-testid="batch-accept-attested">
            <strong>{{ tr('我已逐台確認以上項目') }}</strong>
          </el-checkbox>
        </div>
      </div>

      <!-- Notes input -->
      <div class="batch-notes-section">
        <el-input
          v-model="notes"
          class="accept-notes"
          type="textarea"
          :rows="3"
          :maxlength="maxNotesLength"
          show-word-limit
          :placeholder="tr('必填（至少 3 字）：請記錄觀察到的現象及證據')"
          data-testid="batch-accept-notes"
        />
        <div class="notes-suffix-hint" data-testid="batch-accept-notes-suffix">
          {{ tr('送出時會自動加上後綴：「{suffix}」；本文上限為 {max} 字。', { suffix: suffix, max: maxNotesLength }) }}
        </div>
      </div>
    </div>

    <!-- Footer -->
    <template #footer>
      <div class="dialog-foot">
        <template v-if="executionResults">
          <el-button
            data-testid="batch-accept-close"
            @click="onCloseDialog"
          >
            {{ tr('關閉') }}
          </el-button>
          <el-button
            v-if="executionResults.some(r => !r.ok)"
            type="primary"
            data-testid="batch-accept-retry"
            @click="onRetryFailed"
          >
            {{ tr('重試失敗機器') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            data-testid="batch-accept-cancel"
            :disabled="localBusy"
            @click="onCloseDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-accept-submit"
            :disabled="!canSubmit || localBusy"
            :loading="submitting"
            @click="onSubmit"
          >
            {{ tr('送出批次驗收') }}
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
.batch-error-box {
  margin-bottom: 12px;
}
.batch-accept-notice {
  margin-bottom: 12px;
}
.batch-accept-notice :deep(.el-alert__title) {
  font-weight: 600;
}
.batch-subhead-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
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
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 38vh;
  overflow-y: auto;
  padding-right: 4px;
  margin-bottom: 12px;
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
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.batch-checklist-section {
  border-top: 1px dashed var(--line);
  padding-top: 12px;
  margin-bottom: 12px;
}
.checklist-title {
  font-weight: 600;
  margin-bottom: 8px;
}
.checklist-items {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.checklist-items :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.checklist-items :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.attestation-gate {
  margin-top: 10px;
  padding: 8px 10px;
  background: var(--surface-subtle);
  border-radius: 6px;
  border: 1px solid var(--line);
}
.attestation-gate :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.attestation-gate :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.batch-notes-section {
  margin-top: 8px;
}
.notes-suffix-hint {
  font-size: 12px;
  color: var(--muted);
  margin-top: 4px;
  line-height: 1.4;
}
.batch-accept-results {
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
