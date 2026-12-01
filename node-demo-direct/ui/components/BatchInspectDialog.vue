<script setup lang="ts">
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import type {
  BatchInspectMember,
  BatchInspectPlan,
  BatchInspectPlanRequest,
  BatchInspectPreflightNode,
  DemoState,
} from '../../contracts/demo-api'

defineProps<{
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

const MAX_CONCURRENCY = 2

function formatInspectMode(mode: 'first' | 'refresh' | undefined, restoreAvailable?: boolean): string {
  if (mode === 'refresh') {
    return restoreAvailable ? tr('重新盤點（完成後恢復 available）') : tr('重新盤點')
  }
  return tr('首次盤點')
}

function fetchPreflight(nodeUuids: string[]) {
  return demoApi.batchInspectPreflight({ nodeUuids })
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchInspectPlanRequest['members'] = selectedNodeUuids.map(nodeUuid => ({ nodeUuid }))
  return demoApi.batchInspectPlan({
    concurrency: Math.min(members.length, MAX_CONCURRENCY),
    members,
  })
}
</script>

<template>
  <BatchStepShell
    :open="open"
    :assets="assets"
    :hardware-enabled="hardwareEnabled"
    :busy="busy"
    testid-prefix="batch-inspect"
    :select-title="tr('批次硬體盤點 · 選擇機器')"
    :review-title="tr('批次硬體盤點 · 核對凍結計畫')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次盤點建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('勾選盤點機器（已選 {count} / {total} 台）', { count, total })"
    :preflight-loading-text="tr('正在檢查各台機器的盤點資格…')"
    :ineligible-plan-message="tr('部分所選機器未通過盤點前檢查，請檢視各台原因後重新準備。')"
    :concurrency-label="tr('同時盤點：')"
    :explain-title="tr('機器會開機進入 IPA 採集硬體，不擦除磁碟、不部署；批次進行中其他機器的單機操作暫停；失敗的機器不會自動重試。')"
    :review-subhead-text="count => tr('逐台盤點明細（共 {count} 台）', { count })"
    :window-consent-text="time => tr('我了解此批次盤點在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time })"
    :create-plan-button-text="tr('產生盤點計畫')"
    :confirm-button-text="tr('確認批次盤點')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #node-badges="{ node }: { node: BatchInspectPreflightNode | undefined }">
      <el-tag
        v-if="node"
        size="small"
        :type="node.mode === 'refresh' ? 'warning' : 'success'"
        effect="plain"
      >
        {{ formatInspectMode(node.mode, node.restoreAvailable) }}
      </el-tag>
    </template>

    <template #review-member="{ member }: { member: BatchInspectMember }">
      <strong>{{ member.nodeName }}</strong>
      <span>·</span>
      <span>{{ formatInspectMode(member.mode, member.restoreAvailable) }}</span>
      <span>·</span>
      <span class="mono">{{ member.provisionState }}</span>
    </template>
  </BatchStepShell>
</template>
