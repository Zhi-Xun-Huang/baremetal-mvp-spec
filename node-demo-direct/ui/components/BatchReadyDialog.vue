<script setup lang="ts">
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import type {
  BatchReadyMember,
  BatchReadyPlanRequest,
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

function fetchPreflight(nodeUuids: string[]) {
  return demoApi.batchReadyPreflight({ nodeUuids })
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchReadyPlanRequest['members'] = selectedNodeUuids.map(nodeUuid => ({ nodeUuid }))
  return demoApi.batchReadyPlan({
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
    testid-prefix="batch-ready"
    :select-title="tr('批次網路與部署準備 · 選擇機器')"
    :review-title="tr('批次網路與部署準備 · 核對凍結計畫')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次網路準備建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('勾選網路準備機器（已選 {count} / {total} 台）', { count, total })"
    :preflight-loading-text="tr('正在檢查各台機器的網路準備資格…')"
    :ineligible-plan-message="tr('部分所選機器未通過網路準備前檢查，請檢視各台原因後重新準備。')"
    :concurrency-label="tr('同時準備：')"
    :explain-title="tr('核對或建立固定 IP 的 Neutron port、掛上 VIF 後把機器轉為 available；不擦除磁碟、不部署、不開機進 OS、不變更 ConfigDrive；盤點須在 30 分鐘內有效，過期的機器入場時會被擋下，需要回第 3 步重新盤點；批次進行中其他機器的單機操作暫停；失敗的機器不會自動重試。')"
    :review-subhead-text="count => tr('逐台網路準備明細（共 {count} 台）', { count })"
    :window-consent-text="time => tr('我了解此批次網路準備在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time })"
    :create-plan-button-text="tr('產生網路準備計畫')"
    :confirm-button-text="tr('確認批次網路準備')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #review-member="{ member }: { member: BatchReadyMember }">
      <strong>{{ member.nodeName }}</strong>
      <span>·</span>
      <span class="mono">{{ member.provisionState }}</span>
    </template>
  </BatchStepShell>
</template>
