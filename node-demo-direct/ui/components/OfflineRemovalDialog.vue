<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr } from '../i18n'
import {
  OfflineRemovalApiError,
  newOfflineRemovalUuid,
  offlineRemovalApi,
  offlineRemovalReasonText,
} from '../api/offline-removal'
import type { OfflineRemovalPlan } from '../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    open: boolean
    retryOf?: string | null
    hardwareEnabled: boolean
    busy?: boolean
  }>(),
  {
    retryOf: null,
    busy: false,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', jobId: string): void
}>()

const plan = ref<OfflineRemovalPlan | null>(null)
const releaseIp = ref<boolean>(false)
const ipModeUserSelected = ref(false)
const confirmWindow = ref(false)
const confirmText = ref('')
const idempotencyKey = ref('')
const loadingPlan = ref(false)
const submitting = ref(false)
const errorCode = ref<string | null>(null)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null
let requestSeq = 0

const isRetry = computed(() => Boolean(props.retryOf))
const anyBusy = computed(() => props.busy || loadingPlan.value || submitting.value)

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
  if (!plan.value) return 0
  const expires = Date.parse(plan.value.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(plan.value && remainingSeconds.value <= 0))

const needsReprepare = computed(() =>
  planExpired.value
  || errorCode.value === 'LIVE_STATE_DRIFTED'
  || errorCode.value === 'OFFLINE_CONFIRMATION_INVALID',
)

const canSubmit = computed(() => {
  if (!props.hardwareEnabled || !plan.value || planExpired.value) return false
  if (loadingPlan.value || submitting.value || props.busy) return false
  if (!confirmWindow.value) return false
  return confirmText.value === plan.value.confirmation
})

function resetAll() {
  requestSeq++
  stopCountdown()
  plan.value = null
  releaseIp.value = false
  ipModeUserSelected.value = false
  confirmWindow.value = false
  confirmText.value = ''
  idempotencyKey.value = ''
  loadingPlan.value = false
  submitting.value = false
  errorCode.value = null
}

async function fetchPlan(explicitReleaseIp?: boolean) {
  const seq = ++requestSeq
  stopCountdown()
  plan.value = null
  confirmWindow.value = false
  confirmText.value = ''
  errorCode.value = null
  loadingPlan.value = true
  try {
    const payload: { releaseIp?: boolean; retryOf?: string } = {}
    if (typeof explicitReleaseIp === 'boolean') {
      payload.releaseIp = explicitReleaseIp
    }
    if (props.retryOf) {
      payload.retryOf = props.retryOf
    }
    const nextPlan = await offlineRemovalApi.preparePlan(payload)
    if (seq !== requestSeq || !props.open) return
    plan.value = nextPlan
    releaseIp.value = nextPlan.releaseIp
    idempotencyKey.value = newOfflineRemovalUuid()
    startCountdown()
  } catch (err) {
    if (seq !== requestSeq || !props.open) return
    errorCode.value = err instanceof OfflineRemovalApiError ? err.code : 'OFFLINE_STATE_UNAVAILABLE'
  } finally {
    if (seq === requestSeq) {
      loadingPlan.value = false
    }
  }
}

watch(
  () => [props.open, props.retryOf] as const,
  ([isOpen]) => {
    if (isOpen) {
      resetAll()
      // Retry mode omits releaseIp on first load so backend inherits the original plan's choice.
      void fetchPlan(props.retryOf ? undefined : false)
    } else {
      resetAll()
    }
  },
  { immediate: true },
)

function onIpModeChange(next: boolean) {
  if (submitting.value) return
  ipModeUserSelected.value = true
  releaseIp.value = next
  void fetchPlan(next)
}

function onReprepare() {
  if (loadingPlan.value || submitting.value) return
  const explicitReleaseIp = isRetry.value && !ipModeUserSelected.value ? undefined : releaseIp.value
  void fetchPlan(explicitReleaseIp)
}

async function onSubmit() {
  if (!canSubmit.value || !plan.value) return
  if (Date.parse(plan.value.expiresAt) <= Date.now()) {
    nowMs.value = Date.now()
    return
  }
  const activePlan = plan.value
  const key = idempotencyKey.value || (idempotencyKey.value = newOfflineRemovalUuid())
  submitting.value = true
  errorCode.value = null
  try {
    const res = await offlineRemovalApi.execute({
      planId: activePlan.id,
      confirmation: activePlan.confirmation,
      exclusiveWindow: true,
      idempotencyKey: key,
    })
    resetAll()
    emit('submitted', res.jobId)
  } catch (err) {
    errorCode.value = err instanceof OfflineRemovalApiError ? err.code : 'OFFLINE_STATE_UNAVAILABLE'
  } finally {
    submitting.value = false
  }
}

function onClose() {
  if (submitting.value) return
  resetAll()
  emit('close')
}

onBeforeUnmount(() => {
  stopCountdown()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="isRetry ? tr('確認重試離線強制退出') : tr('離線強制退出')"
    width="min(680px, 95vw)"
    top="5vh"
    :close-on-click-modal="false"
    :close-on-press-escape="!submitting"
    :show-close="!submitting"
    data-testid="offline-remove-dialog"
    @close="onClose"
  >
    <div v-if="isRetry && retryOf" class="offline-retry-banner" data-testid="offline-remove-retry-source">
      <span>{{ tr('重試原工作 ID：') }}</span>
      <code class="mono">{{ retryOf }}</code>
    </div>

    <el-alert
      v-if="errorCode"
      class="offline-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="offline-remove-error"
      :title="offlineRemovalReasonText(errorCode, tr)"
    />

    <div v-if="loadingPlan" class="offline-loading" data-testid="offline-remove-loading">
      {{ tr('正在核對機器離線證據並建立凍結計畫…') }}
    </div>

    <template v-else-if="plan">
      <div class="offline-plan-header">
        <div class="offline-machine-ident">
          <strong data-testid="offline-remove-node-name">{{ plan.nodeName }}</strong>
          <span class="mono offline-uuid" data-testid="offline-remove-node-uuid">{{ plan.nodeUuid }}</span>
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="offline-remove-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        v-if="planExpired"
        class="offline-alert"
        type="error"
        :closable="false"
        show-icon
        data-testid="offline-remove-expired"
        :title="tr('此凍結計畫已到期，請重新準備計畫。')"
      />

      <!-- Evidence snapshot -->
      <section class="offline-section" data-testid="offline-remove-evidence">
        <div class="offline-section-title">{{ tr('離線證據與網路快照') }}</div>
        <dl class="offline-kv-grid">
          <div class="offline-kv">
            <dt>{{ tr('佈建狀態') }}</dt>
            <dd class="mono">{{ plan.snapshot.node.provision_state }}</dd>
          </div>
          <div class="offline-kv">
            <dt>{{ tr('電源狀態') }}</dt>
            <dd class="mono" data-testid="offline-remove-power-state">
              {{ plan.snapshot.node.power_state ?? tr('未知') }}
            </dd>
          </div>
          <div class="offline-kv">
            <dt>{{ tr('故障（fault）') }}</dt>
            <dd class="mono">{{ plan.snapshot.node.fault || tr('無') }}</dd>
          </div>
          <div class="offline-kv">
            <dt>{{ tr('維護模式（maintenance）') }}</dt>
            <dd class="mono">
              {{ plan.snapshot.node.maintenance ? tr('是') : tr('否') }}
              <span v-if="plan.snapshot.node.maintenance_reason">
                （{{ plan.snapshot.node.maintenance_reason }}）
              </span>
            </dd>
          </div>
          <div class="offline-kv">
            <dt>VIF</dt>
            <dd class="mono">{{ plan.snapshot.vifId || tr('無') }}</dd>
          </div>
          <div class="offline-kv">
            <dt>{{ tr('固定 IP port') }}</dt>
            <dd class="mono" data-testid="offline-remove-fixed-port">
              <template v-if="plan.snapshot.fixedIpPort">
                {{ plan.snapshot.fixedIpPort.ip }} · {{ plan.snapshot.fixedIpPort.id }}
              </template>
              <template v-else>{{ tr('無') }}</template>
            </dd>
          </div>
          <div class="offline-kv">
            <dt>{{ tr('遺留 port 數') }}</dt>
            <dd class="mono" data-testid="offline-remove-orphan-count">
              {{ plan.snapshot.orphanPortIds?.length ?? 0 }}
            </dd>
          </div>
        </dl>
      </section>

      <!-- IP mode selection -->
      <section class="offline-section">
        <div class="offline-section-title">{{ tr('部署 IP 處理方式') }}</div>
        <el-radio-group
          :model-value="releaseIp"
          class="offline-ip-radio-group"
          data-testid="offline-remove-ip-mode"
          :disabled="anyBusy"
          @update:model-value="(val: string | number | boolean | undefined) => onIpModeChange(val === true)"
        >
          <el-radio :value="false" class="offline-ip-option" data-testid="offline-remove-ip-keep">
            <div class="offline-ip-option-body">
              <strong>{{ tr('保留部署 IP') }}</strong>
              <span class="offline-ip-desc">
                {{ tr('port 保留並在 description 註記，避免 IP 被重新分配') }}
              </span>
            </div>
          </el-radio>
          <el-radio :value="true" class="offline-ip-option" data-testid="offline-remove-ip-release">
            <div class="offline-ip-option-body">
              <strong>{{ tr('釋放部署 IP') }}</strong>
              <span class="offline-ip-desc">
                {{ tr('刪除固定 IP port，IP 可被重新分配；若舊機器之後重新接上網路，可能與新機器 IP 衝突') }}
              </span>
            </div>
          </el-radio>
        </el-radio-group>
      </section>

      <!-- Warnings -->
      <section v-if="plan.warnings.length" class="offline-section offline-warnings-box" data-testid="offline-remove-warnings">
        <div class="offline-section-title">{{ tr('風險與注意事項') }}</div>
        <ul class="offline-warnings-list">
          <li v-for="(warn, idx) in plan.warnings" :key="idx">{{ tr(warn) }}</li>
        </ul>
      </section>

      <!-- Confirmation gates -->
      <section class="offline-section offline-confirm-box">
        <el-checkbox
          v-model="confirmWindow"
          data-testid="offline-remove-confirm-window"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我已確認在維護窗內操作') }}
        </el-checkbox>

        <div class="offline-confirm-text-wrap">
          <label class="offline-confirm-label" for="offline-remove-confirm-field">
            {{ tr('請手動輸入以下完整確認文字以啟用送出：') }}
          </label>
          <code class="offline-confirm-code" data-testid="offline-remove-expected-confirmation">{{ plan.confirmation }}</code>
          <el-input
            id="offline-remove-confirm-field"
            v-model="confirmText"
            data-testid="offline-remove-confirm-input"
            :disabled="anyBusy || planExpired"
            :placeholder="tr('請完整輸入上方確認文字')"
            autocomplete="off"
          />
        </div>
      </section>
    </template>

    <template #footer>
      <div class="dialog-foot offline-foot">
        <el-button :disabled="submitting" @click="onClose">{{ tr('取消') }}</el-button>
        <el-button
          v-if="needsReprepare || (!plan && !loadingPlan)"
          type="warning"
          plain
          data-testid="offline-remove-reprepare"
          :disabled="loadingPlan || submitting"
          @click="onReprepare"
        >
          {{ tr('重新準備計畫') }}
        </el-button>
        <el-button
          type="danger"
          data-testid="offline-remove-submit"
          :disabled="!canSubmit"
          :loading="submitting"
          @click="onSubmit"
        >
          {{ isRetry ? tr('確認重試離線強制退出') : tr('確認離線強制退出') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.offline-retry-banner {
  margin-bottom: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.offline-alert {
  margin-bottom: 12px;
}
.offline-loading {
  padding: 20px 8px;
  text-align: center;
  color: var(--muted);
  font-size: 13.5px;
}
.offline-plan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
}
.offline-machine-ident {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.offline-uuid {
  font-size: 12px;
  color: var(--muted);
}
.offline-section {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  box-sizing: border-box;
  max-width: 100%;
}
.offline-section-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
  color: var(--ink);
}
.offline-kv-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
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
.offline-ip-radio-group {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  width: 100%;
}
.offline-ip-option {
  height: auto;
  align-items: flex-start;
  margin-right: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--card);
  white-space: normal;
  box-sizing: border-box;
  max-width: 100%;
}
.offline-ip-option :deep(.el-radio__label) {
  white-space: normal;
  line-height: 1.4;
  min-width: 0;
  overflow-wrap: anywhere;
}
.offline-ip-option-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.offline-ip-desc {
  font-size: 12px;
  color: var(--muted);
}
.offline-warnings-box {
  border-color: var(--el-color-warning-light-5, #f3d19e);
}
.offline-warnings-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12.5px;
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-wrap: anywhere;
}
.offline-confirm-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.offline-confirm-box :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.offline-confirm-box :deep(.el-checkbox__label) {
  white-space: normal;
  line-height: 1.4;
}
.offline-confirm-text-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.offline-confirm-label {
  font-size: 12.5px;
  font-weight: 600;
}
.offline-confirm-code {
  display: block;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--card);
  border: 1px dashed var(--line);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  user-select: all;
  overflow-wrap: anywhere;
}
.offline-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
</style>
