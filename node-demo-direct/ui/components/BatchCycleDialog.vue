<script setup lang="ts">
import { computed, ref } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import { formatIssue as formatIssueShared, formatResultError as formatResultErrorShared } from '../batch/labels'
import BatchLocalShell, { type LocalPreflightNode } from './batch/BatchLocalShell.vue'
import type {
  BatchCyclePreflightNode,
  BatchCycleRequest,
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

// Cycle's preflight failure reasons and the CYCLE_CHANGED result carry
// backend messages or a fixed literal; both render as before.
const formatIssueText = (issue: BatchPreflightIssue): string => {
  if (issue.code === 'CYCLE_NOT_READY' && issue.message) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  if (issue.code === 'CYCLE_CHANGED') {
    return `${tr('輪次已改變，請重新檢查')}（CYCLE_CHANGED）`
  }
  return formatIssueShared(issue, tr)
}
const formatResultError = (res: BatchLocalResult): string => {
  if (res.code === 'CYCLE_CHANGED') {
    return `${tr('輪次已改變，請重新檢查')}（CYCLE_CHANGED）`
  }
  return formatResultErrorShared(res, tr)
}

/* ---------- Form state (step-specific) ---------- */
const preflightNodes = ref<Map<string, BatchCyclePreflightNode>>(new Map())
const selectedNodeUuids = ref<string[]>([])
const confirmed = ref(false)

const selectedNodes = computed(() =>
  selectedNodeUuids.value
    .map(id => preflightNodes.value.get(id))
    .filter((n): n is BatchCyclePreflightNode => Boolean(n)),
)

const canSubmit = computed(() => {
  if (!props.hardwareEnabled) return false
  if (selectedNodeUuids.value.length === 0) return false
  if (!confirmed.value) return false
  return true
})

async function fetchPreflight(nodeUuids: string[]) {
  const res = await demoApi.batchCyclePreflight({ nodeUuids })
  const nextMap = new Map<string, BatchCyclePreflightNode>()
  for (const row of res.results) nextMap.set(row.nodeUuid, row)
  preflightNodes.value = nextMap
  return res as unknown as { results: LocalPreflightNode[] }
}

async function execute(): Promise<BatchLocalResult[]> {
  const payload: BatchCycleRequest = {
    members: selectedNodes.value.map(n => ({
      nodeUuid: n.nodeUuid,
      expectedCycleNumber: n.cycleNumber ?? 0,
    })),
    confirmed: true,
  }
  const res = await demoApi.batchCycle(payload)
  return res.results
}

async function onClose() {
  emit('close')
}

async function onSelectNode(nodeUuid: string) {
  emit('select-node', nodeUuid)
}
</script>

<template>
  <BatchLocalShell
    :open="open"
    :assets="assets"
    :hardware-enabled="hardwareEnabled"
    :busy="busy"
    testid-prefix="batch-cycle"
    :select-title="tr('批次開始新一輪 · 選擇機器')"
    :results-title="tr('批次開始新一輪 · 執行結果')"
    :readonly-notice-title="tr('操作服務尚未啟用（唯讀模式），批次操作已停用。')"
    notice-type="info"
    :notice-title="tr('生命週期新一輪說明')"
    :notice-description="tr('開始新一輪會封存這一輪的紀錄，讓機器可以重新跑生命週期流程；不碰硬體。只有已完成第 8 步退役回收的機器可以開始新一輪。')"
    :submit-button-text="tr('送出開始新一輪')"
    :success-result-text="tr('已進入新一輪生命週期')"
    :all-done-text="tr('批次開始新一輪已全數完成')"
    :partial-done-text="tr('批次開始新一輪部分完成或有失敗')"
    :can-submit="canSubmit"
    :fetch-preflight="fetchPreflight"
    :execute="execute"
    :format-issue="formatIssueText"
    :format-result-error="formatResultError"
    @close="onClose"
    @select-node="onSelectNode"
    @selection-changed="(next: string[]) => selectedNodeUuids = next"
  >
    <template #node-badges="{ node }">
      <el-tag size="small" type="info" effect="plain">
        {{ node?.cycleNumber != null ? tr('第 {cycle} 輪', { cycle: node.cycleNumber as number }) : '—' }}
      </el-tag>
      <el-tag
        v-if="node?.eligible"
        size="small"
        type="success"
        effect="plain"
      >
        {{ tr('可開始新一輪') }}
      </el-tag>
    </template>

    <template #form>
      <!-- Mandatory Confirmation Gate -->
      <div class="batch-cycle-gate">
        <el-checkbox
          v-model="confirmed"
          data-testid="batch-cycle-confirm"
          :disabled="selectedNodeUuids.length === 0"
        >
          <strong>{{ tr('確認對勾選的機器開始新一輪') }}</strong>
        </el-checkbox>
      </div>
    </template>
  </BatchLocalShell>
</template>

<style scoped>
.batch-cycle-gate {
  border-top: 1px dashed var(--line);
  padding-top: 12px;
  padding-bottom: 4px;
}
.batch-cycle-gate :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.batch-cycle-gate :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
</style>
