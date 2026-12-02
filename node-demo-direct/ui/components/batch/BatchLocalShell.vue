<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { tr } from '../../i18n'
import { formatIssue as formatIssueShared, formatResultError as formatResultErrorShared } from '../../batch/labels'
import { applyInitialSelection, writeBatchWorkset } from '../../batch/workset'
import type { BatchLocalResult, BatchPreflightIssue, DemoState } from '../../../contracts/demo-api'

// Shared shell for the local batch writes (accept / cycle): dialog frame,
// selection stage with preflight cards, synchronous results view, retry-failed
// footer. The step dialogs keep their per-step forms through the #form slot.
// T178 §5 S3b: selectedNodeUuids counts only machines that are BOTH ticked AND
// currently eligible, so stale or retracted selections never enter the submit
// list or the counter.
export interface LocalPreflightNode {
  nodeUuid: string
  eligible: boolean
  reasons: BatchPreflightIssue[]
  warnings?: BatchPreflightIssue[]
  [key: string]: unknown
}

const props = withDefaults(
  defineProps<{
    open: boolean
    assets: DemoState['assets']
    hardwareEnabled: boolean
    busy: boolean
    testidPrefix: string
    selectTitle: string
    resultsTitle: string
    readonlyNoticeTitle: string
    noticeType?: 'info' | 'warning'
    noticeTitle: string
    noticeDescription?: string
    submitButtonText: string
    successResultText: string
    allDoneText: string
    partialDoneText: string
    canSubmit: boolean
    fetchPreflight: (nodeUuids: string[]) => Promise<{ results: LocalPreflightNode[] }>
    execute: () => Promise<BatchLocalResult[]>
    formatIssue?: (issue: BatchPreflightIssue) => string
    formatResultError?: (res: BatchLocalResult) => string
    initialSelection?: string[]
  }>(),
  {
    noticeType: 'info',
    noticeDescription: undefined,
    formatIssue: undefined,
    formatResultError: undefined,
    initialSelection: undefined,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'select-node', nodeUuid: string): void
  (e: 'selection-changed', nodeUuids: string[]): void
}>()

// Steps with code-specific wording (accept's stage-unavailable / ALREADY_ACCEPTED,
// cycle's message-first CYCLE_NOT_READY and fixed CYCLE_CHANGED text) pass their
// formatters; the defaults render the shared table like the other batch dialogs.
const formatIssue = (issue: BatchPreflightIssue): string =>
  props.formatIssue ? props.formatIssue(issue) : formatIssueShared(issue, tr)
const formatResultError = (res: BatchLocalResult): string =>
  props.formatResultError ? props.formatResultError(res) : formatResultErrorShared(res, tr)

/* ---------- Preflight & selection state ---------- */
const preflightNodes = ref<Map<string, LocalPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
// S5: pre-tick (work set ∩ eligible) once, after the first preflight of each open.
let pendingInitialSelection = false
const submitting = ref(false)
const dialogError = ref('')
const executionResults = ref<BatchLocalResult[] | null>(null)
let preflightSeq = 0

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

// Only ticked AND currently-eligible machines count (T178 §5 S3b gap fix).
const selectedNodeUuids = computed(() =>
  props.assets.map(asset => asset.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
)

watch(selectedNodeUuids, next => {
  emit('selection-changed', [...next])
})

function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}

function machineName(nodeUuid: string): string {
  const asset = props.assets.find(a => a.machine.id === nodeUuid)
  return asset?.machine.name ?? nodeUuid
}

function resetForm() {
  preflightSeq++
  preflightNodes.value = new Map()
  selectedNodeMap.value = {}
  submitting.value = false
  dialogError.value = ''
  executionResults.value = null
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
    const res = await props.fetchPreflight(nodeUuids)
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, LocalPreflightNode>()
    for (const row of res.results) {
      nextMap.set(row.nodeUuid, row)
      if (!row.eligible) {
        selectedNodeMap.value[row.nodeUuid] = false
      }
    }
    preflightNodes.value = nextMap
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

async function onSubmit() {
  if (!props.canSubmit || localBusy.value) return
  submitting.value = true
  dialogError.value = ''
  try {
    const res = await props.execute()
    executionResults.value = res
    const okUuids = res.filter(r => r.ok).map(r => r.nodeUuid)
    if (okUuids.length) writeBatchWorkset(okUuids)
  } catch (err) {
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    submitting.value = false
  }
}

async function onRetryFailed() {
  if (!executionResults.value || localBusy.value) return
  const failedUuids = executionResults.value.filter(r => !r.ok).map(r => r.nodeUuid)
  executionResults.value = null
  dialogError.value = ''
  await runPreflight()
  if (!props.open) return
  pendingInitialSelection = false
  for (const asset of props.assets) {
    const id = asset.machine.id
    selectedNodeMap.value[id] = failedUuids.includes(id) && preflightNodes.value.get(id)?.eligible === true
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  emit('select-node', nodeUuid)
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
</script>

<template>
  <el-dialog
    :model-value="open"
    width="min(860px, 94vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    :data-testid="`${testidPrefix}-dialog`"
    class="batch-dialog-root"
    @close="onCloseDialog"
  >
    <template #header>
      <div class="batch-dialog-header">
        <span class="dialog-title">
          {{ executionResults ? resultsTitle : selectTitle }}
        </span>
      </div>
    </template>

    <el-alert
      v-if="!hardwareEnabled"
      type="warning"
      :closable="false"
      show-icon
      class="batch-local-readonly"
      :data-testid="`${testidPrefix}-readonly`"
      :title="readonlyNoticeTitle"
    />

    <div v-if="dialogError" class="batch-error-box">
      <el-alert
        type="error"
        :title="dialogError"
        :data-testid="`${testidPrefix}-error`"
        :closable="true"
        show-icon
        @close="dialogError = ''"
      />
    </div>

    <!-- Execution Results View (synchronous; retry failed subset only) -->
    <div v-if="executionResults" class="batch-local-results">
      <el-alert
        :type="executionResults.every(r => r.ok) ? 'success' : 'warning'"
        :closable="false"
        show-icon
        class="batch-result-summary"
        :title="executionResults.every(r => r.ok) ? allDoneText : partialDoneText"
      />

      <div class="batch-result-list">
        <div
          v-for="res in executionResults"
          :key="res.nodeUuid"
          class="batch-result-card"
          :class="res.ok ? 'is-success' : 'is-error'"
          :data-testid="`${testidPrefix}-result-${res.nodeUuid}`"
        >
          <div class="batch-result-head">
            <strong>{{ machineName(res.nodeUuid) }}</strong>
            <span class="batch-node-uuid">({{ res.nodeUuid }})</span>
            <el-tag :type="res.ok ? 'success' : 'danger'" effect="plain">
              {{ res.ok ? tr('成功') : tr('失敗') }}
            </el-tag>
          </div>
          <div class="batch-result-detail">
            <span v-if="res.ok" class="success-msg">{{ successResultText }}</span>
            <span v-else class="error-msg">{{ formatResultError(res) }}</span>
          </div>
          <slot name="result-extra" :result="res" />
        </div>
      </div>
    </div>

    <!-- Form & Selection View -->
    <div v-else class="batch-local-form">
      <el-alert
        v-if="noticeTitle"
        :type="noticeType"
        :closable="false"
        show-icon
        class="batch-local-notice"
        :data-testid="`${testidPrefix}-notice`"
        :title="noticeTitle"
        :description="noticeDescription"
      />

      <div class="batch-subhead-row">
        <div class="batch-select-all">
          <el-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected"
            :disabled="!eligibleIds.length || localBusy || preflightLoading"
            :data-testid="`${testidPrefix}-select-all`"
            @change="onToggleAll"
          >
            {{ tr('全部勾選') }}
          </el-checkbox>
          <span class="batch-count-tip" :data-testid="`${testidPrefix}-selected-count`">
            {{ tr('已選 {count} / {total} 台', { count: selectedNodeUuids.length, total: assets.length }) }}
          </span>
        </div>
        <div class="batch-preflight-reload">
          <el-button
            size="small"
            :loading="preflightLoading"
            :disabled="localBusy"
            :data-testid="`${testidPrefix}-preflight-reload`"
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
          :data-testid="`${testidPrefix}-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="!preflightNodes.get(asset.machine.id)?.eligible || localBusy || preflightLoading"
              :data-testid="`${testidPrefix}-check-${asset.machine.id}`"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="batch-node-uuid">({{ asset.machine.id }})</span>
            </el-checkbox>

            <div class="batch-node-badges">
              <slot name="node-badges" :asset="asset" :node="preflightNodes.get(asset.machine.id)" />
            </div>
          </div>

          <slot name="node-extra" :asset="asset" :node="preflightNodes.get(asset.machine.id)" />

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)!.eligible"
            class="batch-node-issues is-error"
            :data-testid="`${testidPrefix}-reasons-${asset.machine.id}`"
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

      <!-- Step-specific form (checks / notes / confirm gate) -->
      <slot name="form" :selected-node-uuids="selectedNodeUuids" :local-busy="localBusy" />
    </div>

    <!-- Footer -->
    <template #footer>
      <div class="dialog-foot">
        <template v-if="executionResults">
          <el-button
            :data-testid="`${testidPrefix}-close`"
            @click="onCloseDialog"
          >
            {{ tr('關閉') }}
          </el-button>
          <el-button
            v-if="executionResults.some(r => !r.ok)"
            type="primary"
            :data-testid="`${testidPrefix}-retry`"
            @click="onRetryFailed"
          >
            {{ tr('重試失敗機器') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            :data-testid="`${testidPrefix}-cancel`"
            :disabled="localBusy"
            @click="onCloseDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="primary"
            :data-testid="`${testidPrefix}-submit`"
            :disabled="!canSubmit || localBusy"
            :loading="submitting"
            @click="onSubmit"
          >
            {{ submitButtonText }}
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
.batch-local-readonly {
  margin-bottom: 12px;
}
.batch-local-notice {
  margin-bottom: 12px;
}
.batch-local-notice :deep(.el-alert__title) {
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
  max-height: 44vh;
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
.batch-local-results {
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
.dialog-foot .el-button {
  margin-left: 0;
}
</style>
