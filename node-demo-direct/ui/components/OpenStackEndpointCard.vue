<script setup lang="ts">
// T197 — OpenStack endpoint card on the deploy network page. Display-only card
// plus an edit dialog (preview → plan → consent → apply) and restore.
// Types follow the T196 interface spec; no secret field exists anywhere.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { locale, tr } from '../i18n'
import { demoApi } from '../client'

/* ---------- Local types (T196 interface spec; backend may land in contracts later) ---------- */
export interface EndpointKindInfo {
  inherits: boolean
  host: string
}

export interface EndpointCatalogEntry {
  service: string
  interface: string
  url: string
}

export interface EndpointPrevious {
  host: string
  changedAt: string
  operator: string
}

export interface EndpointView {
  authUrl: string
  host: string
  scheme: string
  port: string
  path: string
  kinds: { daily: EndpointKindInfo; network: EndpointKindInfo; onboard: EndpointKindInfo }
  catalog: EndpointCatalogEntry[]
  previous: EndpointPrevious | null
  canEdit: boolean
  reason: string | null
  warnings?: Array<{ code?: string; message?: string }>
}

export interface EndpointIssue {
  code: string
  message: string
  kind?: string
  services?: string[]
  ips?: string[]
}

export interface EndpointPlan {
  id: string
  digest: string
  confirmation: string
  expiresAt: string
}

export interface EndpointPreviewResponse {
  ok: boolean
  errors: EndpointIssue[]
  warnings: EndpointIssue[]
  before: { authUrl: string }
  after: { authUrl: string }
  catalog: EndpointCatalogEntry[]
  plan: EndpointPlan | null
}

const props = defineProps<{
  active?: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  (e: 'changed'): void
}>()

/* ---------- Card state (GET) ---------- */
const view = ref<EndpointView | null>(null)
const loading = ref(false)
const loadError = ref('')
let loadSeq = 0

async function loadEndpoint() {
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  try {
    const res = await demoApi.openstackEndpointRead()
    if (seq !== loadSeq) return
    if (!res || typeof res !== 'object' || typeof res.authUrl !== 'string') {
      throw new Error('無法讀取 OpenStack 連線資訊，請稍後重試。')
    }
    view.value = res
  } catch (err) {
    if (seq === loadSeq) {
      loadError.value = err instanceof Error ? tr(err.message) : tr('無法讀取 OpenStack 連線資訊，請稍後重試。')
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(() => props.active, isActive => {
  if (isActive) void loadEndpoint()
}, { immediate: true })

/* ---------- Issue formatting (all ENDPOINT_* fixed codes) ---------- */
const ENDPOINT_ISSUE_LABELS: Record<string, string> = {
  ENDPOINT_HOST_INVALID: '主機格式不符：請輸入有效的私有 IP 或內部主機名稱',
  ENDPOINT_HOST_NOT_PRIVATE: '位址必須是私有 IP（RFC1918）或內部主機名稱，不可使用 loopback、link-local 或 multicast',
  ENDPOINT_UNCHANGED: '新主機與目前相同，沒有需要變更的內容',
  ENDPOINT_AUTH_FAILED: '以新位址建立憑證 session 失敗',
  ENDPOINT_CATALOG_MISMATCH: '新位址的服務目錄與新主機不符',
  ENDPOINT_API_UNREACHABLE: '無法從新位址讀取 Ironic 或 Neutron',
  ENDPOINT_VIP_IN_POOL: '新主機落在部署子網的分配範圍內',
  ENDPOINT_VIP_IN_USE: '新主機已被某個 Neutron port 使用',
  ENDPOINT_PLAN_EXPIRED: '確認計畫已過期，請重新測試',
  ENDPOINT_PLAN_CHANGED: '確認計畫內容不符，請重新測試',
  ENDPOINT_BUSY: '目前有進行中的工作，請先等工作結束再修改 OpenStack 連線',
  ENDPOINT_WRITE_UNCERTAIN: '寫入結果無法核對，請重新讀取；不會自動重試',
  ENDPOINT_CATALOG_UNREADABLE: '無法讀取目前的服務目錄',
}

const ENDPOINT_KIND_LABELS: Record<string, string> = {
  daily: 'daily',
  network: 'network',
  onboard: 'onboard',
}

function issueText(issue: EndpointIssue): string {
  const label = ENDPOINT_ISSUE_LABELS[issue.code] ?? issue.message ?? issue.code
  const msg = locale.value === 'en' ? `${label} (${issue.code})` : `${label}（${issue.code}）`
  const parts: string[] = [msg]
  if (issue.kind) parts.push(tr('憑證：{kind}', { kind: ENDPOINT_KIND_LABELS[issue.kind] ?? issue.kind }))
  if (issue.services?.length) parts.push(tr('服務：{services}', { services: issue.services.join(', ') }))
  if (issue.ips?.length) parts.push(tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }))
  return parts.join(locale.value === 'en' ? ' — ' : '　—　')
}

function kindIssueText(issue: EndpointIssue): string {
  // The three auth-kind rows render kind inline; skip the repeated suffix there.
  const label = ENDPOINT_ISSUE_LABELS[issue.code] ?? issue.message ?? issue.code
  return locale.value === 'en' ? `${label} (${issue.code})` : `${label}（${issue.code}）`
}

function catalogHost(url: string): string {
  try {
    // Compare hostname only — the Keystone view's `host` is the bare host
    // while catalog URLs carry their own service ports.
    return new URL(url).hostname
  } catch {
    return url
  }
}

function catalogMismatch(entry: EndpointCatalogEntry): boolean {
  if (!view.value) return false
  return catalogHost(entry.url) !== view.value.host
}

/* ---------- Edit dialog (preview → plan → consent → apply) ---------- */
const editOpen = ref(false)
const draftHost = ref('')
const preview = ref<EndpointPreviewResponse | null>(null)
const previewing = ref(false)
const applying = ref(false)
const dialogError = ref('')
const dialogErrorTitle = ref('')
const consentAgreed = ref(false)
const confirmCode = ref('')
const confirmed = ref(false)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null
let requestSeq = 0

const localBusy = computed(() => props.busy || previewing.value || applying.value)

function hostValid(value: string): boolean {
  const v = value.trim()
  if (!v) return false
  // Private IPv4 or internal hostname — mirror the server-side rule loosely;
  // the server preview is authoritative.
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(v)) {
    if (/^(?:0\.|127\.|169\.254\.|22[4-9]\.|2[3-9]\d\.)/.test(v)) return false
    return v.split('.').every(n => Number(n) <= 255)
  }
  if (v.includes(':')) return false
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(v) && v.length <= 253
}

const draftValidationError = computed(() => {
  const v = draftHost.value.trim()
  if (!v) return ''
  // Loopback / link-local / multicast get their own wording first (server
  // returns ENDPOINT_HOST_NOT_PRIVATE as the fixed code); the rest fall back
  // to the generic format error.
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(v)
      && /^(?:0\.|127\.|169\.254\.|2[2-9]\d\.)/.test(v)) {
    return tr('位址必須是私有 IP（RFC1918）或內部主機名稱，不可使用 loopback、link-local 或 multicast')
  }
  if (v.includes(':') || !hostValid(v)) return tr('主機格式不符：請輸入有效的私有 IP 或內部主機名稱')
  if (view.value && v === view.value.host) return tr('新主機與目前相同，沒有需要變更的內容')
  return ''
})

const plan = computed<EndpointPlan | null>(() => preview.value?.plan ?? null)

const remainingSeconds = computed(() => {
  if (!plan.value) return 0
  const expires = Date.parse(plan.value.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(plan.value && remainingSeconds.value <= 0))

const previewErrors = computed(() => preview.value?.errors ?? [])
const previewWarnings = computed(() => preview.value?.warnings ?? [])
const previewHasErrors = computed(() => Boolean(preview.value && (!preview.value.ok || previewErrors.value.length > 0)))
const canOpenConsent = computed(() =>
  Boolean(preview.value && preview.value.ok && previewErrors.value.length === 0 && plan.value && !planExpired.value),
)

const expectedConfirmCode = computed(() => {
  const host = draftHost.value.trim()
  return host ? `ENDPOINT ${host}` : ''
})

const confirmCodeMatches = computed(() => confirmCode.value.trim() === expectedConfirmCode.value)

const canSubmit = computed(() =>
  canOpenConsent.value && consentAgreed.value && confirmCodeMatches.value && !localBusy.value,
)

const confirmText = computed(() =>
  tr('我已用 kolla 完成 VIP 變更，並確認目前沒有進行中的工作'),
)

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

function invalidatePreview() {
  preview.value = null
  consentAgreed.value = false
  confirmCode.value = ''
  confirmed.value = false
  stopCountdown()
}

function resetEditState() {
  requestSeq++
  invalidatePreview()
  draftHost.value = ''
  previewing.value = false
  applying.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
}

function openEditDialog() {
  if (!view.value || !view.value.canEdit || localBusy.value) return
  resetEditState()
  draftHost.value = view.value.host
  editOpen.value = true
}

function closeEditDialog() {
  if (localBusy.value) return
  editOpen.value = false
}

function onEditDialogClosed() {
  resetEditState()
}

async function onPreview() {
  const host = draftHost.value.trim()
  if (!host || draftValidationError.value || localBusy.value) return
  const seq = ++requestSeq
  previewing.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  invalidatePreview()
  try {
    const res = await demoApi.openstackEndpointPreview({ host })
    if (seq !== requestSeq || !editOpen.value) return
    preview.value = res as unknown as EndpointPreviewResponse
    if (res.ok && res.plan) startCountdown()
  } catch (err) {
    if (seq === requestSeq) {
      preview.value = null
      dialogErrorTitle.value = tr('測試失敗')
      dialogError.value = err instanceof Error ? tr(err.message) : tr('無法測試新的 OpenStack 連線位址，請稍後重試。')
    }
  } finally {
    if (seq === requestSeq) previewing.value = false
  }
}

async function onApply() {
  const p = plan.value
  if (!p || !canSubmit.value) return
  if (Date.parse(p.expiresAt) <= Date.now()) {
    dialogErrorTitle.value = tr('送出失敗')
    dialogError.value = tr('確認計畫已過期，請重新測試')
    return
  }
  applying.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  try {
    await demoApi.openstackEndpointApply({ planId: p.id, digest: p.digest, confirmation: p.confirmation })
    editOpen.value = false
    ElMessage.success(tr('OpenStack 連線位址已更新。'))
    await loadEndpoint()
    emit('changed')
  } catch (err) {
    dialogErrorTitle.value = tr('送出失敗')
    dialogError.value = err instanceof Error ? tr(err.message) : tr('無法更新 OpenStack 連線位址，請查看目前狀態後再試。')
  } finally {
    applying.value = false
  }
}

/* ---------- Restore ---------- */
const canRestore = computed(() => Boolean(view.value?.previous?.host && view.value.canEdit))
const restoreOpen = ref(false)
const restoreConfirmCode = ref('')
const restoreAgreed = ref(false)
const restoring = ref(false)
const restoreError = ref('')

const restoreExpectedCode = computed(() => {
  const host = view.value?.previous?.host
  return host ? `RESTORE ${host}` : ''
})

const restoreCodeMatches = computed(() => restoreConfirmCode.value.trim() === restoreExpectedCode.value)
const canSubmitRestore = computed(() =>
  restoreAgreed.value && restoreCodeMatches.value && !restoring.value && !props.busy,
)

function openRestoreDialog() {
  if (!canRestore.value || localBusy.value) return
  restoreConfirmCode.value = ''
  restoreAgreed.value = false
  restoreError.value = ''
  restoreOpen.value = true
}

function closeRestoreDialog() {
  if (restoring.value) return
  restoreOpen.value = false
}

function onRestoreDialogClosed() {
  restoreConfirmCode.value = ''
  restoreAgreed.value = false
}

async function onRestore() {
  if (!canSubmitRestore.value) return
  restoring.value = true
  restoreError.value = ''
  try {
    await demoApi.openstackEndpointRestore({ confirmation: restoreExpectedCode.value })
    restoreOpen.value = false
    ElMessage.success(tr('OpenStack 連線位址已還原為 {host}。', { host: view.value?.previous?.host ?? '' }))
    await loadEndpoint()
    emit('changed')
  } catch (err) {
    restoreAgreed.value = false
    restoreError.value = err instanceof Error ? tr(err.message) : tr('無法還原 OpenStack 連線位址，請查看目前狀態後再試。')
  } finally {
    restoring.value = false
  }
}

onBeforeUnmount(() => {
  resetEditState()
})
</script>

<template>
  <section class="panel-card" data-testid="os-endpoint-card">
    <div class="panel-head os-endpoint-head">
      <strong>{{ tr('OpenStack 連線') }}</strong>
      <div class="head-actions">
        <el-button
          size="small"
          data-testid="os-endpoint-refresh"
          :loading="loading"
          :disabled="localBusy"
          @click="loadEndpoint()"
        >
          {{ tr('重新整理') }}
        </el-button>
        <el-tooltip
          v-if="view && !view.canEdit"
          :disabled="!view.reason"
          :content="view.reason ? tr(view.reason) : ''"
          placement="top"
        >
          <span>
            <el-button
              type="primary"
              size="small"
              data-testid="os-endpoint-edit-open"
              disabled
            >
              {{ tr('修改連線位址') }}
            </el-button>
          </span>
        </el-tooltip>
        <el-button
          v-else
          type="primary"
          size="small"
          data-testid="os-endpoint-edit-open"
          :disabled="busy || loading || localBusy || !view"
          @click="openEditDialog"
        >
          {{ tr('修改連線位址') }}
        </el-button>
        <el-button
          v-if="canRestore"
          size="small"
          data-testid="os-endpoint-restore-open"
          :disabled="busy || loading || localBusy"
          @click="openRestoreDialog"
        >
          {{ tr('還原為 {host}', { host: view?.previous?.host ?? '' }) }}
        </el-button>
      </div>
    </div>

    <el-alert
      v-if="loadError"
      type="error"
      show-icon
      :closable="false"
      :title="tr('無法讀取 OpenStack 連線資訊')"
      :description="loadError"
      data-testid="os-endpoint-error"
      style="margin-bottom: 12px"
    />

    <div v-if="loading && !view" class="os-endpoint-loading" data-testid="os-endpoint-loading">
      {{ tr('正在讀取 OpenStack 連線資訊…') }}
    </div>

    <template v-if="view">
      <el-alert
        v-if="!view.canEdit"
        type="warning"
        show-icon
        :closable="false"
        class="os-endpoint-readonly"
        data-testid="os-endpoint-readonly"
        :title="view.reason ? tr(view.reason) : tr('目前無法修改 OpenStack 連線位址')"
      />

      <div class="os-endpoint-grid" data-testid="os-endpoint-summary">
        <div class="os-endpoint-stat">
          <div class="os-endpoint-label">{{ tr('目前 Keystone 位址') }}</div>
          <div class="os-endpoint-value mono" data-testid="os-endpoint-auth-url">{{ view.authUrl }}</div>
        </div>

        <div class="os-endpoint-stat">
          <div class="os-endpoint-label">{{ tr('目前主機') }}</div>
          <div class="os-endpoint-value mono" data-testid="os-endpoint-host">{{ view.host }}</div>
        </div>

        <div class="os-endpoint-stat">
          <div class="os-endpoint-label">{{ tr('三種憑證的位址') }}</div>
          <div
            v-for="kind in (['daily', 'network', 'onboard'] as const)"
            :key="kind"
            class="os-endpoint-kind"
            :data-testid="`os-endpoint-kind-${kind}`"
          >
            <el-tag
              size="small"
              :type="view.kinds[kind]?.inherits ? 'info' : 'warning'"
              effect="plain"
            >
              {{ view.kinds[kind]?.inherits ? tr('沿用頂層') : tr('有自己的位址') }}
            </el-tag>
            <span class="mono os-endpoint-kind-host">{{ view.kinds[kind]?.host ?? '—' }}</span>
          </div>
        </div>

        <div class="os-endpoint-stat os-endpoint-stat-wide">
          <div class="os-endpoint-label">{{ tr('服務目錄（catalog）') }}</div>
          <div v-if="!view.catalog.length" class="os-endpoint-muted" data-testid="os-endpoint-catalog-empty">
            {{ tr('無法讀取目前的服務目錄') }}
          </div>
          <div v-else class="os-endpoint-catalog" data-testid="os-endpoint-catalog">
            <div
              v-for="(entry, idx) in view.catalog"
              :key="`${entry.service}-${entry.interface}-${idx}`"
              class="os-endpoint-catalog-row"
              :class="{ 'is-mismatch': catalogMismatch(entry) }"
              :data-testid="`os-endpoint-catalog-${idx}`"
            >
              <span class="os-endpoint-catalog-service">{{ entry.service }}</span>
              <span class="os-endpoint-catalog-interface">{{ entry.interface }}</span>
              <span class="mono os-endpoint-catalog-url">{{ entry.url }}</span>
              <el-tag
                v-if="catalogMismatch(entry)"
                size="small"
                type="warning"
                effect="light"
                :data-testid="`os-endpoint-catalog-mismatch-${idx}`"
              >
                {{ tr('主機與 Keystone 不一致') }}
              </el-tag>
            </div>
          </div>
        </div>

        <div class="os-endpoint-stat">
          <div class="os-endpoint-label">{{ tr('上次變更') }}</div>
          <div v-if="view.previous" class="os-endpoint-value" data-testid="os-endpoint-previous">
            <span class="mono">{{ view.previous.changedAt }}</span>
            <span>· {{ view.previous.operator }}</span>
            <span>· {{ tr('舊主機：') }}<span class="mono">{{ view.previous.host }}</span></span>
          </div>
          <div v-else class="os-endpoint-muted" data-testid="os-endpoint-previous-empty">{{ tr('尚無變更紀錄') }}</div>
        </div>
      </div>
    </template>

    <!-- Edit dialog: preview → consent → apply -->
    <el-dialog
      v-model="editOpen"
      :title="tr('修改 OpenStack 連線位址')"
      width="min(720px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!localBusy"
      :show-close="!localBusy"
      data-testid="os-endpoint-edit-dialog"
      @closed="onEditDialogClosed"
    >
      <div class="os-endpoint-dialog-body">
        <el-alert
          v-if="dialogError"
          type="error"
          show-icon
          :closable="false"
          :title="dialogErrorTitle || tr('操作失敗')"
          :description="dialogError"
          data-testid="os-endpoint-dialog-error"
        />

        <div class="subnet-dialog-meta">
          {{ tr('只修改主機；通訊協定、連接埠與路徑沿用目前值。目前：{before}', { before: view?.authUrl ?? '' }) }}
        </div>

        <div class="os-endpoint-field-row">
          <span class="mono os-endpoint-fixed">{{ view?.scheme ?? 'http' }}://</span>
          <el-input
            v-model="draftHost"
            :disabled="localBusy || !view?.canEdit"
            :placeholder="tr('新的主機（IP 或內部主機名稱）')"
            data-testid="os-endpoint-host-input"
            class="os-endpoint-host-input"
            @input="invalidatePreview"
          />
          <span class="mono os-endpoint-fixed">:{{ view?.port ?? '' }}{{ view?.path ?? '/v3' }}</span>
        </div>
        <div v-if="draftValidationError" class="os-endpoint-inline-error" data-testid="os-endpoint-host-error">
          {{ draftValidationError }}
        </div>

        <div class="os-endpoint-actions">
          <el-button
            type="primary"
            data-testid="os-endpoint-preview"
            :loading="previewing"
            :disabled="!draftHost.trim() || Boolean(draftValidationError) || localBusy"
            @click="onPreview"
          >
            {{ tr('測試新位址') }}
          </el-button>
        </div>

        <div v-if="preview" class="os-endpoint-preview" data-testid="os-endpoint-preview-result">
          <div class="subnet-preview-title">{{ tr('測試結果') }}</div>

          <div class="subnet-preview-diff">
            <div class="subnet-diff-card" data-testid="os-endpoint-preview-before">
              <div class="subnet-diff-label">{{ tr('修改前') }}</div>
              <div class="subnet-diff-val mono">{{ preview.before?.authUrl || view?.authUrl || '—' }}</div>
            </div>
            <div class="subnet-diff-card is-after" data-testid="os-endpoint-preview-after">
              <div class="subnet-diff-label">{{ tr('修改後') }}</div>
              <div class="subnet-diff-val mono">{{ preview.after?.authUrl || '—' }}</div>
            </div>
          </div>

          <div v-if="previewErrors.length" class="subnet-issue-box is-error" data-testid="os-endpoint-preview-errors">
            <div class="subnet-issue-title">{{ tr('無法送出：請先排除以下錯誤') }}</div>
            <ul class="os-endpoint-issue-list">
              <li v-for="(issue, idx) in previewErrors" :key="`err-${idx}`">
                {{ issueText(issue) }}
              </li>
            </ul>
          </div>

          <div v-if="previewWarnings.length" class="subnet-issue-box is-warning" data-testid="os-endpoint-preview-warnings">
            <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
            <ul class="os-endpoint-issue-list">
              <li v-for="(issue, idx) in previewWarnings" :key="`warn-${idx}`">
                {{ issueText(issue) }}
              </li>
            </ul>
          </div>

          <template v-if="plan">
            <div class="os-endpoint-countdown" data-testid="os-endpoint-countdown">
              <el-tag :type="planExpired ? 'danger' : 'warning'" effect="dark">
                {{ planExpired ? tr('確認計畫已過期，請重新測試') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
              </el-tag>
            </div>

            <el-alert
              v-if="planExpired"
              type="error"
              show-icon
              :closable="false"
              data-testid="os-endpoint-expired-alert"
              :title="tr('確認計畫已過期，請重新測試')"
            />

            <div class="subnet-confirm-box">
              <el-checkbox
                v-model="consentAgreed"
                :disabled="localBusy || planExpired"
                data-testid="os-endpoint-consent"
              >
                <span class="os-endpoint-consent-text">{{ confirmText }}</span>
              </el-checkbox>
              <div class="os-endpoint-confirm-code">
                <label class="os-endpoint-label" for="os-endpoint-confirm-code-input">
                  {{ tr('確認碼：{code}', { code: expectedConfirmCode }) }}
                </label>
                <el-input
                  id="os-endpoint-confirm-code-input"
                  v-model="confirmCode"
                  :disabled="localBusy || planExpired"
                  :placeholder="expectedConfirmCode"
                  data-testid="os-endpoint-confirm-code"
                  class="os-endpoint-code-input"
                />
              </div>
            </div>
          </template>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="os-endpoint-cancel"
            :disabled="localBusy"
            @click="closeEditDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="os-endpoint-submit"
            :loading="applying"
            :disabled="!canSubmit"
            @click="onApply"
          >
            {{ tr('確認送出') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- Restore dialog -->
    <el-dialog
      v-model="restoreOpen"
      :title="tr('還原 OpenStack 連線位址')"
      width="min(560px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!restoring"
      :show-close="!restoring"
      data-testid="os-endpoint-restore-dialog"
      @closed="onRestoreDialogClosed"
    >
      <div class="os-endpoint-dialog-body">
        <div class="subnet-dialog-meta">
          {{ tr('還原為上一個主機：{host}', { host: view?.previous?.host ?? '' }) }}
        </div>

        <el-alert
          v-if="restoreError"
          type="error"
          show-icon
          :closable="false"
          :title="tr('操作失敗')"
          :description="restoreError"
          data-testid="os-endpoint-restore-error"
        />

        <div class="subnet-confirm-box">
          <el-checkbox
            v-model="restoreAgreed"
            :disabled="restoring"
            data-testid="os-endpoint-restore-consent"
          >
            <span class="os-endpoint-consent-text">{{ tr('我了解還原會再次變更 OpenStack 連線位址') }}</span>
          </el-checkbox>
          <div class="os-endpoint-confirm-code">
            <label class="os-endpoint-label" for="os-endpoint-restore-code-input">
              {{ tr('確認碼：{code}', { code: restoreExpectedCode }) }}
            </label>
            <el-input
              id="os-endpoint-restore-code-input"
              v-model="restoreConfirmCode"
              :disabled="restoring"
              :placeholder="restoreExpectedCode"
              data-testid="os-endpoint-restore-confirm-code"
              class="os-endpoint-code-input"
            />
          </div>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="os-endpoint-restore-cancel"
            :disabled="restoring"
            @click="closeRestoreDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="os-endpoint-restore-submit"
            :loading="restoring"
            :disabled="!canSubmitRestore"
            @click="onRestore"
          >
            {{ tr('確認還原') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.os-endpoint-head {
  gap: 10px;
  flex-wrap: wrap;
}
.head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.head-actions .el-button {
  margin-left: 0;
}
.os-endpoint-loading {
  padding: 16px 0;
  font-size: 13px;
  color: var(--muted);
}
.os-endpoint-readonly {
  margin-bottom: 12px;
}
.os-endpoint-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
  min-width: 0;
}
.os-endpoint-stat {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  min-width: 0;
}
.os-endpoint-stat-wide {
  grid-column: 1 / -1;
}
.os-endpoint-label {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 4px;
}
.os-endpoint-value {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.os-endpoint-muted {
  font-size: 13px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.os-endpoint-kind {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 3px 0;
  font-size: 12.5px;
  min-width: 0;
}
.os-endpoint-kind-host {
  overflow-wrap: anywhere;
  color: var(--text);
}
.os-endpoint-catalog {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.os-endpoint-catalog-row {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  font-size: 12.5px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.os-endpoint-catalog-row.is-mismatch {
  border-color: var(--warn-fg);
  background: var(--warn-bg);
}
.os-endpoint-catalog-service {
  font-weight: 700;
  min-width: 72px;
}
.os-endpoint-catalog-interface {
  color: var(--muted);
  min-width: 64px;
}
.os-endpoint-catalog-url {
  overflow-wrap: anywhere;
  min-width: 0;
  flex: 1 1 auto;
}
.os-endpoint-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.os-endpoint-field-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.os-endpoint-fixed {
  font-size: 13px;
  color: var(--muted);
  white-space: nowrap;
}
.os-endpoint-host-input {
  flex: 1 1 220px;
  min-width: 160px;
}
.os-endpoint-inline-error {
  font-size: 12px;
  color: var(--err-fg);
  line-height: 1.4;
}
.os-endpoint-actions {
  display: flex;
  justify-content: flex-start;
}
.os-endpoint-issue-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-wrap: anywhere;
}
.os-endpoint-countdown {
  display: flex;
  justify-content: flex-end;
}
.os-endpoint-consent-text {
  font-weight: 600;
}
.os-endpoint-confirm-code {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.os-endpoint-code-input {
  max-width: 320px;
}
.dialog-foot {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dialog-foot .el-button {
  margin-left: 0;
}

@media (max-width: 640px) {
  .os-endpoint-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
