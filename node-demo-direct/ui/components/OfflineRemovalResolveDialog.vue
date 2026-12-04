<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr } from '../i18n'
import {
  OfflineRemovalApiError,
  offlineRemovalApi,
  offlineRemovalReasonText,
} from '../api/offline-removal'
import type {
  OfflineRemovalPartialEffects,
  OfflineRemovalResolveResult,
} from '../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    open: boolean
    jobId: string
    partialEffects: OfflineRemovalPartialEffects | null
    resolutionConfirmation: string
    resolutionExpiresAt: string
    hardwareEnabled: boolean
    busy?: boolean
  }>(),
  {
    busy: false,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'resolved', result: OfflineRemovalResolveResult): void
  (e: 'reconcile', jobId: string): void
}>()

const confirmText = ref('')
const submitting = ref(false)
const errorCode = ref<string | null>(null)
const resolvedResult = ref<OfflineRemovalResolveResult | null>(null)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null

const FIXED_PORT_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  released: '已釋放刪除',
  missing: '不存在',
  reserved: '已保留註記',
  present: '仍存在（未註記）',
  mismatch: '狀態不符',
})

function fixedPortStatusText(status: string): string {
  return FIXED_PORT_STATUS_LABELS[status] ? tr(FIXED_PORT_STATUS_LABELS[status]!) : status
}

function triStateText(val: boolean | null | undefined): string {
  if (val === true) return tr('是')
  if (val === false) return tr('否')
  return tr('未知')
}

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
  if (!props.resolutionExpiresAt) return 0
  const expires = Date.parse(props.resolutionExpiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const expired = computed(() => Boolean(props.resolutionExpiresAt && remainingSeconds.value <= 0))

const needsReadback = computed(() =>
  expired.value || errorCode.value === 'OFFLINE_RESOLUTION_REQUIRES_READBACK',
)

const canSubmit = computed(() => {
  if (!props.hardwareEnabled || !props.jobId || !props.resolutionConfirmation) return false
  if (needsReadback.value || submitting.value || props.busy || resolvedResult.value) return false
  return confirmText.value === props.resolutionConfirmation
})

watch(
  () => [props.open, props.jobId, props.resolutionExpiresAt] as const,
  ([isOpen]) => {
    if (isOpen) {
      confirmText.value = ''
      errorCode.value = null
      resolvedResult.value = null
      submitting.value = false
      startCountdown()
    } else {
      stopCountdown()
      confirmText.value = ''
      errorCode.value = null
      resolvedResult.value = null
      submitting.value = false
    }
  },
  { immediate: true },
)

async function onSubmit() {
  if (!canSubmit.value) return
  if (props.resolutionExpiresAt && Date.parse(props.resolutionExpiresAt) <= Date.now()) {
    nowMs.value = Date.now()
    return
  }
  submitting.value = true
  errorCode.value = null
  try {
    const res = await offlineRemovalApi.resolve({
      jobId: props.jobId,
      confirmation: props.resolutionConfirmation,
    })
    stopCountdown()
    resolvedResult.value = res
    emit('resolved', res)
  } catch (err) {
    errorCode.value = err instanceof OfflineRemovalApiError ? err.code : 'OFFLINE_STATE_UNAVAILABLE'
  } finally {
    submitting.value = false
  }
}

function onTriggerReconcile() {
  if (submitting.value || !props.jobId) return
  emit('reconcile', props.jobId)
}

function onClose() {
  if (submitting.value) return
  stopCountdown()
  emit('close')
}

onBeforeUnmount(() => {
  stopCountdown()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="tr('終結離線強制退出工作')"
    width="min(640px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!submitting"
    :show-close="!submitting"
    data-testid="offline-remove-resolve-dialog"
    @close="onClose"
  >
    <template v-if="resolvedResult">
      <el-alert
        class="resolve-alert"
        type="success"
        :closable="false"
        show-icon
        :title="tr('操作者已終結')"
        :description="tr('已標記為部分變更終結，請依下方待辦清單手動處理。')"
      />
      <section class="resolve-section" data-testid="offline-remove-followups">
        <div class="resolve-section-title">{{ tr('後續待辦清單') }}</div>
        <ol class="resolve-followup-list">
          <li>{{ tr('在 Ironic 檢查並解除 maintenance。') }}</li>
          <li>{{ tr('若固定 port 為保留狀態，依需要刪除該 port 或改回 description。') }}</li>
          <li>{{ tr('之後依一般第 8／9 步辦理。') }}</li>
        </ol>
      </section>
    </template>

    <template v-else>
      <div class="resolve-head-row">
        <div class="resolve-job-id">
          <span>{{ tr('工作 ID：') }}</span>
          <code class="mono">{{ jobId }}</code>
        </div>
        <el-tag
          :type="expired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="offline-remove-resolve-countdown"
        >
          {{ expired ? tr('核對已逾時，請重新唯讀核對') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        v-if="expired"
        class="resolve-alert"
        type="error"
        :closable="false"
        show-icon
        data-testid="offline-remove-resolve-expired"
        :title="tr('唯讀核對結果已逾時，請先重新唯讀核對再終結。')"
      />

      <el-alert
        v-if="errorCode"
        class="resolve-alert"
        type="error"
        :closable="false"
        show-icon
        data-testid="offline-remove-resolve-error"
        :title="offlineRemovalReasonText(errorCode, tr)"
      />

      <section v-if="partialEffects" class="resolve-section" data-testid="offline-remove-partial-effects">
        <div class="resolve-section-title">{{ tr('已生效的部分變更摘要') }}</div>
        <dl class="resolve-kv-grid">
          <div class="resolve-kv">
            <dt>{{ tr('本工作是否曾設為 maintenance') }}</dt>
            <dd>{{ triStateText(partialEffects.maintenanceSetByJob) }}</dd>
          </div>
          <div class="resolve-kv">
            <dt>{{ tr('目前是否仍在 maintenance') }}</dt>
            <dd>{{ triStateText(partialEffects.maintenanceActive) }}</dd>
          </div>
          <div class="resolve-kv">
            <dt>{{ tr('VIF 是否已解除') }}</dt>
            <dd>{{ triStateText(partialEffects.vifDetached) }}</dd>
          </div>
          <div class="resolve-kv">
            <dt>{{ tr('固定 IP port 狀態') }}</dt>
            <dd class="mono">
              <template v-if="partialEffects.fixedPort">
                {{ fixedPortStatusText(partialEffects.fixedPort.status) }} · {{ partialEffects.fixedPort.id }}
                <div v-if="partialEffects.fixedPort.description" class="resolve-port-desc">
                  {{ tr('description：') }}{{ partialEffects.fixedPort.description }}
                </div>
              </template>
              <template v-else>{{ tr('無') }}</template>
            </dd>
          </div>
          <div class="resolve-kv">
            <dt>{{ tr('尚未清除的遺留 port') }}</dt>
            <dd class="mono">
              {{ partialEffects.leftoverPorts.length ? partialEffects.leftoverPorts.join(', ') : tr('無') }}
            </dd>
          </div>
        </dl>
      </section>

      <section class="resolve-section">
        <label class="resolve-confirm-label" for="offline-remove-resolve-field">
          {{ tr('請手動輸入以下完整終結確認文字：') }}
        </label>
        <code class="resolve-confirm-code" data-testid="offline-remove-resolve-expected">{{ resolutionConfirmation }}</code>
        <el-input
          id="offline-remove-resolve-field"
          v-model="confirmText"
          data-testid="offline-remove-resolve-input"
          :disabled="submitting || busy || expired"
          :placeholder="tr('請完整輸入上方確認文字')"
          autocomplete="off"
        />
      </section>
    </template>

    <template #footer>
      <div class="dialog-foot resolve-foot">
        <template v-if="resolvedResult">
          <el-button type="primary" data-testid="offline-remove-resolve-done" @click="onClose">
            {{ tr('關閉') }}
          </el-button>
        </template>
        <template v-else>
          <el-button :disabled="submitting" @click="onClose">{{ tr('取消') }}</el-button>
          <el-button
            v-if="needsReadback"
            type="warning"
            plain
            data-testid="offline-remove-resolve-reconcile"
            :disabled="submitting || busy || !hardwareEnabled"
            @click="onTriggerReconcile"
          >
            {{ tr('重新唯讀核對') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="offline-remove-resolve-submit"
            :disabled="!canSubmit"
            :loading="submitting"
            @click="onSubmit"
          >
            {{ tr('確認終結此工作') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.resolve-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.resolve-job-id {
  font-size: 13px;
  overflow-wrap: anywhere;
}
.resolve-alert {
  margin-bottom: 12px;
}
.resolve-section {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  box-sizing: border-box;
  max-width: 100%;
}
.resolve-section-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
}
.resolve-kv-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 8px 12px;
}
.resolve-kv {
  margin: 0;
  min-width: 0;
}
.resolve-kv dt {
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 2px;
}
.resolve-kv dd {
  margin: 0;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.resolve-port-desc {
  margin-top: 2px;
  font-size: 12px;
  color: var(--muted);
}
.resolve-confirm-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 6px;
}
.resolve-confirm-code {
  display: block;
  margin-bottom: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--card);
  border: 1px dashed var(--line);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  user-select: all;
  overflow-wrap: anywhere;
}
.resolve-followup-list {
  margin: 0;
  padding-left: 20px;
  font-size: 13px;
  line-height: 1.6;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.resolve-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
</style>
