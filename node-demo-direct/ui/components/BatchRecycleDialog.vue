<script setup lang="ts">
import { ref, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import type {
  BatchRecycleMember,
  BatchRecyclePlan,
  BatchRecyclePlanRequest,
  BatchRecyclePreflightNode,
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

function nodeEarlyRecycle(node: BatchRecyclePreflightNode | undefined): boolean {
  return node?.earlyRecycle === true
}

function memberEarlyRecycle(member: BatchRecycleMember): boolean {
  return member.earlyRecycle === true
}

function earlyRecycleCountFor(plan: BatchRecyclePlan): number {
  return plan.members.filter(m => m.earlyRecycle === true).length
}

function resetExtra() {
  forceOffFallback.value = false
}

function fetchPreflight(nodeUuids: string[]) {
  return demoApi.batchRecyclePreflight({ nodeUuids })
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchRecyclePlanRequest['members'] = selectedNodeUuids.map(nodeUuid => ({ nodeUuid }))
  return demoApi.batchRecyclePlan({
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
    testid-prefix="batch-recycle"
    recheck-testid="batch-recycle-preflight-reload"
    node-checkbox-testid-prefix="batch-recycle-check"
    selected-count-testid="batch-recycle-selected-count"
    expired-alert-testid="batch-recycle-expired-notice"
    review-member-testid-prefix="batch-recycle-review"
    dialog-class="batch-dialog-root"
    destructive
    select-all-always-visible
    :select-all-text="() => tr('全部勾選')"
    :show-switch-button="false"
    :select-title="tr('批次退役回收 · 選擇機器')"
    :review-title="tr('批次退役回收 · 凍結確認')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次回收建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('已選 {count} / {total} 台', { count, total })"
    :ineligible-plan-message="tr('部分所選機器未通過回收前檢查，請檢視各台原因後重新準備。')"
    :concurrency-text="n => tr('同時處理：{n} 台', { n })"
    :countdown-text="seconds => tr('計畫有效時間剩餘：{seconds} 秒', { seconds })"
    :expired-countdown-text="tr('計畫已到期，請重新準備。')"
    explain-type="warning"
    :explain-title="tr('這些機器會被關機、退役，全部已核定磁碟的資料會被永久清除；RAID1 的機器會先移除 RAID；完成後重新盤點並準備網路，回到 available；任一台失敗或結果不明，其餘機器停止派發，需到看板核對後結案；不自動重試；完成後每台仍需「開始新一輪」才能重新跑流程')"
    :window-consent-text="() => tr('我已確認目前為維護時段，此批機器可立即下線退役')"
    :overwrite-consent-text="n => tr('我了解這 {n} 台的現有系統會被結束，全部已核定磁碟的資料會被永久清除，無法復原', { n })"
    :create-plan-button-text="tr('下一步：核對退役回收計畫')"
    :confirm-button-text="tr('確認批次退役回收')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    :on-reset="resetExtra"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #batch-config="{ anyBusy }">
      <div class="batch-options-box">
        <el-checkbox
          v-model="forceOffFallback"
          data-testid="batch-recycle-force-off"
          :disabled="anyBusy"
        >
          {{ tr('OS 未回應 ACPI 正常關機時，改為強制關機（整批適用）') }}
        </el-checkbox>
      </div>
    </template>

    <template #node-badges="{ asset, node }: { asset: DemoState['assets'][number]; node: BatchRecyclePreflightNode | undefined }">
      <el-tag
        size="small"
        :type="node?.storageMode === 'raid1' ? 'warning' : 'info'"
        effect="plain"
      >
        {{ node?.storageMode === 'raid1' ? tr('OS RAID1（會先移除 RAID）') : tr('單碟') }}
      </el-tag>
      <el-tag size="small" type="info" effect="plain">
        {{ tr('{n} 顆核定磁碟', { n: node?.diskCount ?? asset.machine.disks.length }) }}
      </el-tag>
      <el-tag
        size="small"
        :type="node?.accepted ? 'success' : 'info'"
        effect="light"
      >
        {{ node?.accepted ? tr('已驗收') : tr('未驗收') }}
      </el-tag>
      <el-tag
        v-if="node"
        size="small"
        :type="nodeEarlyRecycle(node) ? 'warning' : 'success'"
        effect="plain"
        :data-testid="`batch-recycle-mode-${asset.machine.id}`"
      >
        {{ nodeEarlyRecycle(node) ? tr('中止本輪') : tr('已交付') }}
      </el-tag>
    </template>

    <template #reasons-extra="{ node }: { node: BatchRecyclePreflightNode | undefined }">
      <div
        v-if="!node?.accepted && node?.earlyRecycle !== true"
        class="recycle-unaccepted-hint"
      >
        {{ tr('尚未驗收的機器請先完成第 7 步驗收') }}
      </div>
    </template>

    <template #plan-header-extra="{ plan }: { plan: BatchRecyclePlan }">
      <span>
        {{ tr('強制關機備援：') }}<strong>{{ plan.forceOffFallback ? tr('開') : tr('關') }}</strong>
      </span>
    </template>

    <template #review-extra="{ plan }: { plan: BatchRecyclePlan }">
      <el-alert
        v-if="earlyRecycleCountFor(plan) > 0"
        type="warning"
        :closable="false"
        show-icon
        class="demo-alert"
        data-testid="batch-recycle-early-notice"
        :title="tr('其中 {count} 台尚未交付驗收，回收將中止其本輪流程並擦除全部已核定磁碟。', { count: earlyRecycleCountFor(plan) })"
      />
    </template>

    <template #review-member="{ member }: { member: BatchRecycleMember }">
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
    </template>
  </BatchStepShell>
</template>

<style scoped>
.recycle-unaccepted-hint {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--danger);
  font-size: 12px;
  color: var(--danger);
  font-weight: 600;
}
</style>
