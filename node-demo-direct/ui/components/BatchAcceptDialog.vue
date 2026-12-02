<script setup lang="ts">
import { computed, ref } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import { formatIssue as formatIssueShared, formatResultError as formatResultErrorShared } from '../batch/labels'
import BatchLocalShell, { type LocalPreflightNode } from './batch/BatchLocalShell.vue'
import AcceptanceChecklist from './shared/AcceptanceChecklist.vue'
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

// Accept's stage-unavailable reason carries the backend's stage reason and
// ALREADY_ACCEPTED carries no label lookup; both render as before.
const formatIssueText = (issue: BatchPreflightIssue): string => {
  if (issue.code === 'ACCEPT_STAGE_UNAVAILABLE') {
    return issue.message ? `${tr(issue.message)}（${issue.code}）` : issue.code
  }
  if (issue.code === 'ALREADY_ACCEPTED') {
    return `${tr('本輪已驗收')}（${issue.code}）`
  }
  return formatIssueShared(issue, tr)
}
const formatResultError = (res: BatchLocalResult): string => {
  if (res.code === 'ALREADY_ACCEPTED') {
    return `${tr('本輪已驗收')}（ALREADY_ACCEPTED）`
  }
  return formatResultErrorShared(res, tr)
}

/* ---------- Form state (step-specific) ---------- */
const preflightNodes = ref<Map<string, BatchAcceptPreflightNode>>(new Map())
const selectedNodeUuids = ref<string[]>([])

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
  selectedNodeUuids.value = []
}

async function fetchPreflight(nodeUuids: string[]) {
  const res = await demoApi.batchAcceptPreflight({ nodeUuids })
  const nextMap = new Map<string, BatchAcceptPreflightNode>()
  for (const row of res.results) nextMap.set(row.nodeUuid, row)
  preflightNodes.value = nextMap
  return res as unknown as { results: LocalPreflightNode[] }
}

async function execute(): Promise<BatchLocalResult[]> {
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
  const res = await demoApi.batchAccept(payload)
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
    testid-prefix="batch-accept"
    :select-title="tr('批次驗收 · 選擇機器')"
    :results-title="tr('批次驗收 · 執行結果')"
    :readonly-notice-title="tr('操作服務尚未啟用（唯讀模式），批次操作已停用。')"
    notice-type="warning"
    :notice-title="tr('這是人工驗收聲明，不是自動化證明')"
    :notice-description="tr('驗收代表你已經逐台透過 KVM 或登入系統確認過。這裡不會替你檢查機器。')"
    :submit-button-text="tr('送出批次驗收')"
    :success-result-text="tr('驗收紀錄已寫入')"
    :all-done-text="tr('批次驗收已全數完成')"
    :partial-done-text="tr('批次驗收部分完成或有失敗')"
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
        {{ node?.provisionState ?? '—' }}
      </el-tag>
      <el-tag
        size="small"
        :type="node?.storageMode === 'raid1' ? 'warning' : 'info'"
        effect="plain"
      >
        {{ node?.storageMode === 'raid1' ? tr('OS RAID1') : tr('單碟') }}
      </el-tag>
      <el-tag size="small" type="info" effect="plain">
        {{ node?.cycleNumber != null ? tr('第 {cycle} 輪', { cycle: node.cycleNumber as number }) : '—' }}
      </el-tag>
    </template>

    <template #form>
      <!-- Shared human acceptance checklist (T178 S6): keeps batch-accept-* testids -->
      <div class="batch-checklist-section">
        <div class="checklist-title">{{ tr('人工檢查項目（整批適用）') }}</div>
        <AcceptanceChecklist
          v-model="checks"
          v-model:notes="notes"
          testid-prefix="batch-accept"
          :show-raid="hasRaidSelected"
          show-attested-each
          show-notes
          :notes-maxlength="maxNotesLength"
          :notes-suffix-text="tr('送出時會自動加上後綴：「{suffix}」；本文上限為 {max} 字。', { suffix: suffix, max: maxNotesLength })"
        />
      </div>
    </template>
  </BatchLocalShell>
</template>

<style scoped>
.batch-checklist-section {
  border-top: 1px dashed var(--line);
  padding-top: 12px;
  margin-bottom: 12px;
}
.checklist-title {
  font-weight: 600;
  margin-bottom: 8px;
}
</style>
