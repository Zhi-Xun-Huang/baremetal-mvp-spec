<script setup lang="ts">
import { computed } from 'vue'
import { tr } from '../i18n'
import {
  isKnownOfflineRemovalCode,
  offlineRemovalDiffText,
  offlineRemovalReasonText,
} from '../api/offline-removal'
import type {
  Job,
  OfflineRemovalReceipt,
  OfflineRemovalReconcile,
} from '../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    job: Job
    reconcileResult?: OfflineRemovalReconcile | null
    reconcileErrorCode?: string | null
    reconciling?: boolean
    hardwareEnabled: boolean
    busy?: boolean
    suppressFollowupsTestId?: boolean
  }>(),
  {
    reconcileResult: null,
    reconcileErrorCode: null,
    reconciling: false,
    busy: false,
    suppressFollowupsTestId: false,
  },
)

const emit = defineEmits<{
  (e: 'reconcile', jobId: string): void
  (e: 'retry', jobId: string): void
  (e: 'resolve', jobId: string): void
}>()

const isUnknown = computed(() => props.job.status === 'unknown' && !props.job.retriedBy)

const receipt = computed<OfflineRemovalReceipt | null>(() => {
  if (props.reconcileResult?.status === 'completed') {
    return props.reconcileResult.receipt
  }
  return props.job.offlineRemovalReceipt ?? null
})

const showCompletedReceipt = computed(() =>
  (props.job.status === 'completed' || props.reconcileResult?.status === 'completed') && Boolean(receipt.value),
)

const isOperatorClosedPartial = computed(() =>
  props.job.status === 'failed' && props.job.resolution === 'operator_closed_partial',
)

const isNoWriteFailure = computed(() =>
  props.job.status === 'failed'
  && (props.job.result === 'OFFLINE_WRITE_REJECTED' || props.job.result === 'OFFLINE_FAILED_NO_WRITE'),
)

const failedReasonText = computed(() => {
  if (props.job.status !== 'failed') return ''
  if (isOperatorClosedPartial.value) return tr('操作者已終結')
  if (isKnownOfflineRemovalCode(props.job.result)) {
    return offlineRemovalReasonText(props.job.result, tr)
  }
  return props.job.result ? tr(props.job.result) : tr('操作失敗')
})

const canRetry = computed(() => {
  if (!isUnknown.value) return false
  if (props.reconcileResult?.status === 'unknown') {
    return props.reconcileResult.retryAllowed === true
  }
  return props.job.offlineRemovalRetryAllowed === true
})

const canResolve = computed(() =>
  isUnknown.value
  && props.reconcileResult?.status === 'unknown'
  && props.reconcileResult.resolutionAllowed === true
  && Boolean(props.reconcileResult.partialEffects)
  && Boolean(props.reconcileResult.resolutionConfirmation)
  && Boolean(props.reconcileResult.resolutionExpiresAt),
)

const unknownDifferences = computed(() => {
  if (!isUnknown.value) return []
  if (props.reconcileResult?.status === 'unknown') {
    return props.reconcileResult.differences ?? []
  }
  return props.job.offlineRemovalReceipt?.differences ?? []
})

const showAdminFallback = computed(() =>
  isUnknown.value
  && props.reconcileResult?.status === 'unknown'
  && !canRetry.value
  && !canResolve.value,
)
</script>

<template>
  <section
    class="panel-card offline-job-card"
    :data-testid="`offline-remove-job-${job.id}`"
  >
    <div class="offline-job-head">
      <div class="offline-job-title-wrap">
        <strong>{{ tr('離線強制退出') }}</strong>
        <span class="mono offline-job-id">{{ job.id }}</span>
      </div>
      <el-tag
        size="small"
        :type="showCompletedReceipt ? 'success' : job.status === 'failed' ? 'danger' : 'warning'"
      >
        {{
          showCompletedReceipt
            ? tr('已完成')
            : isOperatorClosedPartial
              ? tr('操作者已終結')
              : job.status === 'failed'
                ? tr('失敗')
                : tr('結果未知')
        }}
      </el-tag>
    </div>

    <!-- Completed Receipt (Part C.2 & D.2) -->
    <div
      v-if="showCompletedReceipt && receipt"
      class="offline-receipt-box"
      :data-testid="`offline-remove-receipt-${job.id}`"
    >
      <dl class="offline-receipt-grid">
        <div class="offline-kv">
          <dt>{{ tr('節點狀態') }}</dt>
          <dd>{{ receipt.deleted ? tr('已刪除節點') : tr('未確認刪除') }}</dd>
        </div>
        <div class="offline-kv">
          <dt>{{ tr('已刪除 port 數') }}</dt>
          <dd class="mono">{{ receipt.deletedPorts.length }}</dd>
        </div>
        <div class="offline-kv">
          <dt>{{ tr('保留的固定 IP port') }}</dt>
          <dd class="mono">
            <template v-if="receipt.reservedPort">
              {{ receipt.reservedPort.ip }} · {{ receipt.reservedPort.id }}
            </template>
            <template v-else>{{ tr('無') }}</template>
          </dd>
        </div>
      </dl>

      <el-alert
        v-if="receipt.leftoverPorts.length"
        class="offline-inner-alert"
        type="warning"
        :closable="false"
        show-icon
        :data-testid="`offline-remove-leftover-${job.id}`"
        :title="tr('以下 port 因權限未清除，請管理員處理')"
        :description="receipt.leftoverPorts.join(', ')"
      />
    </div>

    <!-- Failed job summary (Part C.3) -->
    <div v-else-if="job.status === 'failed'" class="offline-failed-box">
      <el-alert
        class="offline-inner-alert"
        :type="isOperatorClosedPartial ? 'warning' : 'error'"
        :closable="false"
        show-icon
        :data-testid="`offline-remove-failed-${job.id}`"
        :title="failedReasonText"
        :description="isNoWriteFailure ? tr('未發生任何寫入，可重新準備。') : undefined"
      />
      <section
        v-if="isOperatorClosedPartial"
        class="offline-followups-box"
        :data-testid="suppressFollowupsTestId ? undefined : 'offline-remove-followups'"
      >
        <div class="offline-followups-title">{{ tr('後續待辦清單') }}</div>
        <ol class="offline-followups-list">
          <li>{{ tr('在 Ironic 檢查並解除 maintenance。') }}</li>
          <li>{{ tr('若固定 port 為保留狀態，依需要刪除該 port 或改回 description。') }}</li>
          <li>{{ tr('之後依一般第 8／9 步辦理。') }}</li>
        </ol>
      </section>
    </div>

    <!-- Unknown job recovery (Part D) -->
    <div v-else-if="isUnknown" class="offline-unknown-box">
      <p class="offline-unknown-note">
        {{
          isKnownOfflineRemovalCode(job.result)
            ? offlineRemovalReasonText(job.result, tr)
            : tr('離線退出結果未確認，請唯讀核對原工作。')
        }}
      </p>

      <el-alert
        v-if="reconcileErrorCode"
        class="offline-inner-alert"
        type="error"
        :closable="false"
        show-icon
        :data-testid="`offline-remove-reconcile-error-${job.id}`"
        :title="offlineRemovalReasonText(reconcileErrorCode, tr)"
      />

      <div
        v-if="unknownDifferences.length"
        class="offline-diff-box"
        :data-testid="`offline-remove-differences-${job.id}`"
      >
        <div class="offline-diff-title">{{ tr('核對差異清單') }}</div>
        <ul class="offline-diff-list">
          <li v-for="(diff, idx) in unknownDifferences" :key="`${diff.code}-${diff.id}-${idx}`">
            <span>{{ offlineRemovalDiffText(diff.code, tr) }}</span>
            <span v-if="diff.id" class="mono">（{{ diff.id }}）</span>
          </li>
        </ul>
      </div>

      <el-alert
        v-if="showAdminFallback"
        class="offline-inner-alert"
        type="warning"
        :closable="false"
        show-icon
        :data-testid="`offline-remove-admin-hint-${job.id}`"
        :title="tr('請管理員核對後再核對一次')"
      />

      <div class="offline-unknown-actions">
        <el-button
          size="small"
          type="primary"
          plain
          :data-testid="`offline-remove-reconcile-${job.id}`"
          :loading="reconciling"
          :disabled="!hardwareEnabled || busy || reconciling"
          @click="emit('reconcile', job.id)"
        >
          {{ tr('唯讀核對') }}
        </el-button>

        <el-button
          v-if="canRetry"
          size="small"
          type="danger"
          plain
          :data-testid="`offline-remove-retry-${job.id}`"
          :disabled="!hardwareEnabled || busy || reconciling"
          @click="emit('retry', job.id)"
        >
          {{ tr('確認重試') }}
        </el-button>

        <el-button
          v-if="canResolve"
          size="small"
          type="warning"
          :data-testid="`offline-remove-resolve-${job.id}`"
          :disabled="!hardwareEnabled || busy || reconciling"
          @click="emit('resolve', job.id)"
        >
          {{ tr('終結此工作') }}
        </el-button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.offline-job-card {
  margin-top: 12px;
  max-width: 100%;
  box-sizing: border-box;
}
.offline-job-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.offline-job-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  overflow-wrap: anywhere;
}
.offline-job-id {
  font-size: 12px;
  color: var(--muted);
}
.offline-receipt-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 8px 12px;
}
.offline-kv {
  margin: 0;
  min-width: 0;
}
.offline-kv dt {
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 2px;
}
.offline-kv dd {
  margin: 0;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.offline-inner-alert {
  margin-top: 8px;
}
.offline-followups-box {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.offline-followups-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 6px;
}
.offline-followups-list {
  margin: 0;
  padding-left: 20px;
  font-size: 12.5px;
  line-height: 1.55;
}
.offline-unknown-note {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.offline-diff-box {
  margin: 8px 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  font-size: 12.5px;
}
.offline-diff-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.offline-diff-list {
  margin: 0;
  padding-left: 18px;
  overflow-wrap: anywhere;
}
.offline-unknown-actions {
  margin-top: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.offline-unknown-actions .el-button {
  margin-left: 0;
}
</style>
