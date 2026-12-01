<script setup lang="ts">
import { ref, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import type {
  BatchPrepareMember,
  BatchPreparePlan,
  BatchPreparePlanRequest,
  BatchPreparePreflightNode,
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
const forceOffFallback = ref(false)
const shellRef = ref<{ invalidatePlan: () => void } | null>(null)

watch(
  forceOffFallback,
  () => {
    shellRef.value?.invalidatePlan()
  },
  { flush: 'sync' },
)

function resetExtra() {
  forceOffFallback.value = false
}

function fetchPreflight(nodeUuids: string[]) {
  return demoApi.batchPreparePreflight({ nodeUuids })
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchPreparePlanRequest['members'] = selectedNodeUuids.map(nodeUuid => ({ nodeUuid }))
  return demoApi.batchPreparePlan({
    concurrency: Math.min(members.length, MAX_CONCURRENCY),
    members,
    forceOffFallback: forceOffFallback.value,
  })
}
</script>

<template>
  <BatchStepShell
    ref="shellRef"
    :open="open"
    :assets="assets"
    :hardware-enabled="hardwareEnabled"
    :busy="busy"
    testid-prefix="batch-prepare"
    destructive
    :select-title="tr('批次回收至可管理 · 選擇機器')"
    :review-title="tr('批次回收至可管理 · 核對凍結計畫')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次回收建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('勾選回收機器（已選 {count} / {total} 台）', { count, total })"
    :preflight-loading-text="tr('正在檢查各台機器的回收資格…')"
    :ineligible-plan-message="tr('部分所選機器未通過回收前檢查，請檢視各台原因後重新準備。')"
    :concurrency-label="tr('同時回收：')"
    explain-type="warning"
    :explain-title="tr('破壞性動作注意')"
    :explain-description="tr('會要求正常關機、退役舊部署（active 機器的 OS 會被結束）、停用自動清洗並轉回 manageable；新機只會轉為 manageable；不擦除磁碟、不部署；任一台失敗或結果不明，其餘機器會停止派發，需要到看板核對後結案；不自動重試。')"
    :review-subhead-text="count => tr('逐台回收明細（共 {count} 台）', { count })"
    :window-consent-text="time => tr('我了解此批次回收在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time })"
    :overwrite-consent-text="count => tr('我了解這 {count} 台的現有部署會被退役，active 機器的 OS 將被結束。', { count })"
    :create-plan-button-text="tr('產生回收計畫')"
    :confirm-button-text="tr('確認批次回收')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    :on-reset="resetExtra"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #batch-config="{ disabled }">
      <div class="batch-options-box">
        <el-checkbox
          v-model="forceOffFallback"
          data-testid="batch-prepare-force-off"
          :disabled="disabled"
        >
          {{ tr('OS 未回應 ACPI 正常關機時，改為強制關機（整批適用）') }}
        </el-checkbox>
      </div>
    </template>

    <template #node-badges="{ node }: { node: BatchPreparePreflightNode | undefined }">
      <el-tag v-if="node?.newMachine" size="small" type="success" effect="light">
        {{ tr('新機') }}
      </el-tag>
    </template>

    <template #reasons-extra="{ asset, node }: { asset: DemoState['assets'][number]; node: BatchPreparePreflightNode | undefined }">
      <div
        v-if="(node?.provisionState ?? asset.machine.provisionState) === 'active' && node?.reasons?.some(r => r.code === 'PREPARE_STAGE_UNAVAILABLE')"
        class="batch-prepare-active-hint"
        data-testid="batch-prepare-active-hint"
      >
        {{ tr('已部署的機器要回收，請使用第 8 步「退役與回收入池」。') }}
      </div>
    </template>

    <template #plan-header-extra="{ plan }: { plan: BatchPreparePlan }">
      <span>
        <strong>{{ tr('強制關機備援：') }}</strong>{{ plan.forceOffFallback ? tr('已開啟（OS 未回應 ACPI 時改為強制關機）') : tr('未開啟（僅正常關機）') }}
      </span>
    </template>

    <template #review-member="{ member }: { member: BatchPrepareMember }">
      <strong>{{ member.nodeName }}</strong>
      <span class="mono">（{{ member.nodeUuid }}）</span>
      <el-tag v-if="member.newMachine" size="small" type="success" effect="light">{{ tr('新機') }}</el-tag>
      <el-tag size="small" type="primary" effect="light">{{ member.provisionState }}</el-tag>
      <el-tag size="small" type="info" effect="light">{{ member.powerState }}</el-tag>
    </template>
  </BatchStepShell>
</template>

<style scoped>
.batch-prepare-active-hint {
  margin-top: 6px;
  font-weight: 500;
  line-height: 1.4;
}
</style>
