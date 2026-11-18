<script setup lang="ts">
// Images tab: approved OS images from the live Glance catalog, Glance approval management,
// and the IPA baseline the selected machine is expected to boot versus what Ironic reports.
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { tr, locale } from '../i18n'
import {
  demoApi,
  type GlanceApprovalStatus,
  type GlanceImageItem,
  type GlanceIssue,
} from '../client'
import type { ImageCatalog, DemoState } from '../../contracts/demo-api'

const props = defineProps<{
  catalog?: ImageCatalog | null
  ipa?: DemoState['ipa']
  loading: boolean
  busy: boolean
  active?: boolean
}>()
const emit = defineEmits<{ refresh: [] }>()

const images = computed(() => props.catalog?.images ?? [])
const gib = (bytes: number) => (bytes > 0 ? (bytes / 1024 ** 3).toFixed(1) + ' GiB' : '—')
const short = (value: string | null | undefined) => (value ? value.slice(0, 12) + '…' : '—')

const fmtBytes = (bytes: number | null | undefined) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MiB`
}

const fmtFormat = (row: GlanceImageItem) => {
  if (row.diskFormat && row.containerFormat) return `${row.diskFormat} / ${row.containerFormat}`
  return row.diskFormat || row.containerFormat || '—'
}

const fmtTime = (value: string | null | undefined) => {
  if (!value) return '—'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return '—'
  return (
    new Date(parsed).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
      timeZone: 'Asia/Taipei',
      hour12: false,
    }) + ' (UTC+8)'
  )
}

function formatIssue(issue: GlanceIssue): string {
  if (issue.message && issue.message !== issue.code) return `${tr(issue.message)}（${issue.code}）`
  return issue.code
}

const APPROVAL_META: Record<GlanceApprovalStatus, { type: 'info' | 'success' | 'warning'; effect: 'plain' | 'light'; label: string }> = {
  builtin: { type: 'info', effect: 'plain', label: '內建' },
  approved: { type: 'success', effect: 'plain', label: '已核准' },
  revoked: { type: 'warning', effect: 'plain', label: '已撤銷' },
  none: { type: 'info', effect: 'light', label: '未核准' },
}

function approvalMeta(status: GlanceApprovalStatus) {
  return APPROVAL_META[status] ?? APPROVAL_META.none
}

function canApprove(row: GlanceImageItem): boolean {
  return row.eligible === true && (row.approval === 'none' || row.approval === 'revoked')
}

/* ---------- Glance Image Catalog & Approval State ---------- */
const glanceImages = ref<GlanceImageItem[]>([])
const glanceLoading = ref(false)
const glanceError = ref('')
let glanceSeq = 0

async function loadGlanceImages() {
  const seq = ++glanceSeq
  glanceLoading.value = true
  glanceError.value = ''
  try {
    const res = await demoApi.glanceImages()
    if (seq !== glanceSeq) return
    glanceImages.value = Array.isArray(res?.images) ? res.images : []
  } catch (err) {
    if (seq === glanceSeq) {
      glanceError.value = err instanceof Error ? tr(err.message) : String(err)
    }
  } finally {
    if (seq === glanceSeq) glanceLoading.value = false
  }
}

watch(
  () => props.active,
  isActive => {
    if (isActive) {
      void loadGlanceImages()
    }
  },
  { immediate: true },
)

/* ---------- Approve Dialog State ---------- */
const approveDialogOpen = ref(false)
const approveTarget = ref<GlanceImageItem | null>(null)
const approveDistro = ref('')
const approveVariant = ref('')
const approveRaid1 = ref(false)
const approveConfirmStep = ref(false)
const approveSubmitting = ref(false)
const approveError = ref('')

const hasRootfsUuid = computed(() =>
  Boolean(approveTarget.value?.rootfsUuid && approveTarget.value.rootfsUuid.trim()),
)

const canProceedToConfirm = computed(() =>
  Boolean(approveDistro.value.trim() && approveVariant.value.trim()) && !approveSubmitting.value,
)

function openApproveDialog(row: GlanceImageItem) {
  if (!canApprove(row) || props.busy || glanceLoading.value || revokingId.value) return
  approveTarget.value = row
  approveDistro.value = row.osDistro?.trim() ?? ''
  approveVariant.value = ''
  approveRaid1.value = false
  approveConfirmStep.value = false
  approveError.value = ''
  approveDialogOpen.value = true
}

function onCancelApprove() {
  if (approveSubmitting.value) return
  approveDialogOpen.value = false
}

function onApproveDialogClosed() {
  approveTarget.value = null
  approveDistro.value = ''
  approveVariant.value = ''
  approveRaid1.value = false
  approveConfirmStep.value = false
  approveError.value = ''
}

function onNextToConfirm() {
  if (!approveDistro.value.trim() || !approveVariant.value.trim()) {
    approveError.value = tr('請填寫發行版（distro）與顯示名稱（variant）。')
    return
  }
  approveError.value = ''
  approveConfirmStep.value = true
}

async function onSubmitApprove() {
  const target = approveTarget.value
  if (!target || approveSubmitting.value) return
  const distro = approveDistro.value.trim()
  const variant = approveVariant.value.trim()
  if (!distro || !variant) {
    approveError.value = tr('請填寫發行版（distro）與顯示名稱（variant）。')
    approveConfirmStep.value = false
    return
  }
  approveSubmitting.value = true
  approveError.value = ''
  try {
    await demoApi.approveGlanceImage({
      imageId: target.id,
      distro,
      variant,
      raid1: hasRootfsUuid.value ? approveRaid1.value : false,
    })
    approveDialogOpen.value = false
    ElMessage.success(tr('已核准映像加入部署白名單。'))
    await loadGlanceImages()
    emit('refresh')
  } catch (err) {
    approveError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    approveSubmitting.value = false
  }
}

/* ---------- Revoke Action ---------- */
const revokingId = ref('')

async function onRevokeImage(row: GlanceImageItem) {
  if (row.approval !== 'approved' || props.busy || glanceLoading.value || revokingId.value) return
  try {
    await ElMessageBox.confirm(
      tr('確定要撤銷「{name}」的部署核准嗎？撤銷後將從部署白名單移除，不會刪除 Glance 上的映像。', { name: row.name }),
      tr('撤銷映像核准'),
      {
        confirmButtonText: tr('確定撤銷'),
        cancelButtonText: tr('取消'),
        type: 'warning',
      },
    )
  } catch {
    return
  }
  revokingId.value = row.id
  glanceError.value = ''
  try {
    await demoApi.revokeGlanceImage(row.id)
    ElMessage.success(tr('已撤銷映像核准。'))
    await loadGlanceImages()
    emit('refresh')
  } catch (err) {
    glanceError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    revokingId.value = ''
  }
}

const ipaRows = computed(() => {
  const i = props.ipa
  if (!i) return []
  return [
    { role: tr('Deploy kernel'), expected: i.expectedKernel, actual: i.kernel ?? null },
    { role: tr('Deploy ramdisk（IPA）'), expected: i.expectedRamdisk, actual: i.ramdisk ?? null },
  ].map(r => ({ ...r, match: r.actual == null ? null : r.actual === r.expected }))
})
</script>

<template>
  <section class="panel-card" data-testid="image-panel">
    <div class="panel-head">
      <strong>{{ tr('核准 OS 映像') }}</strong>
      <el-button size="small" data-testid="image-refresh" :loading="loading" :disabled="busy" @click="emit('refresh')">{{ tr('重新讀取映像') }}</el-button>
    </div>
    <p v-if="catalog?.checkedAt" class="op-note">{{ tr('讀取時間：{time}', { time: catalog.checkedAt }) }}</p>
    <el-alert v-if="catalog?.error" type="error" :title="catalog.error" :closable="false" />
    <p v-if="catalog?.notice" class="op-note">{{ catalog.notice }}</p>
    <el-table :data="images" size="small" border data-testid="image-table" :empty-text="tr('沒有可部署的核准映像')">
      <el-table-column prop="name" :label="tr('名稱')" min-width="220" />
      <el-table-column :label="tr('發行版')" width="150"><template #default="{ row }">{{ row.distro }} {{ row.variant }}</template></el-table-column>
      <el-table-column prop="architecture" :label="tr('架構')" width="90" />
      <el-table-column :label="tr('大小／最小磁碟')" width="150"><template #default="{ row }">{{ gib(row.virtualSizeBytes) }} / {{ row.minDiskGiB }} GiB</template></el-table-column>
      <el-table-column :label="tr('OS RAID1')" width="110">
        <template #default="{ row }">
          <el-tooltip v-if="row.raidImageReady === false" :content="row.raidImageReason || tr('不支援')" placement="top"><el-tag type="info" effect="plain">{{ tr('不支援') }}</el-tag></el-tooltip>
          <el-tag v-else-if="row.raidImageReady" type="success" effect="plain">{{ tr('可用') }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column label="SHA512" min-width="140"><template #default="{ row }"><el-tooltip :content="row.sha512" placement="top"><span class="mono">{{ short(row.sha512) }}</span></el-tooltip></template></el-table-column>
      <el-table-column prop="approvalSource" :label="tr('核准來源')" min-width="140" />
    </el-table>
  </section>

  <section class="panel-card" data-testid="glance-panel">
    <div class="panel-head">
      <strong>{{ tr('Glance 映像') }}</strong>
      <el-button
        size="small"
        data-testid="glance-refresh"
        :loading="glanceLoading"
        :disabled="busy || approveSubmitting || !!revokingId"
        @click="loadGlanceImages"
      >
        {{ tr('重新整理') }}
      </el-button>
    </div>

    <el-alert
      v-if="glanceError"
      class="demo-alert"
      type="error"
      :closable="true"
      show-icon
      data-testid="glance-error"
      :title="glanceError"
      @close="glanceError = ''"
    />

    <el-table
      v-loading="glanceLoading"
      :data="glanceImages"
      size="small"
      border
      data-testid="glance-table"
      :empty-text="tr('沒有 Glance 映像')"
    >
      <el-table-column :label="tr('名稱')" min-width="220">
        <template #default="{ row }">
          <div class="glance-name-cell">
            <div class="glance-name-text">{{ row.name || row.id }}</div>
            <ul
              v-if="!row.eligible && row.reasons?.length"
              class="glance-issue-list is-error"
              :data-testid="`glance-reasons-${row.id}`"
            >
              <li v-for="(reason, idx) in row.reasons" :key="`${reason.code}-${idx}`">
                {{ formatIssue(reason) }}
              </li>
            </ul>
            <ul
              v-if="row.warnings?.length"
              class="glance-issue-list is-warning"
              :data-testid="`glance-warnings-${row.id}`"
            >
              <li v-for="(warn, idx) in row.warnings" :key="`${warn.code}-${idx}`">
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </template>
      </el-table-column>
      <el-table-column :label="tr('格式')" width="130">
        <template #default="{ row }">{{ fmtFormat(row) }}</template>
      </el-table-column>
      <el-table-column :label="tr('大小')" width="100">
        <template #default="{ row }">{{ fmtBytes(row.sizeBytes) }}</template>
      </el-table-column>
      <el-table-column :label="tr('建立時間')" min-width="170">
        <template #default="{ row }">{{ fmtTime(row.createdAt) }}</template>
      </el-table-column>
      <el-table-column :label="tr('核准狀態')" width="110">
        <template #default="{ row }">
          <el-tag
            :type="approvalMeta(row.approval).type"
            :effect="approvalMeta(row.approval).effect"
            size="small"
            :data-testid="`glance-status-${row.id}`"
          >
            {{ tr(approvalMeta(row.approval).label) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="SHA512" min-width="140">
        <template #default="{ row }">
          <el-tooltip :content="row.sha512 || '—'" placement="top">
            <span class="mono" :data-testid="`glance-sha-${row.id}`">{{ short(row.sha512) }}</span>
          </el-tooltip>
        </template>
      </el-table-column>
      <el-table-column :label="tr('操作')" width="110">
        <template #default="{ row }">
          <div class="glance-row-actions">
            <el-button
              v-if="canApprove(row)"
              size="small"
              type="primary"
              :data-testid="`glance-approve-${row.id}`"
              :disabled="busy || glanceLoading || !!revokingId"
              @click="openApproveDialog(row)"
            >
              {{ tr('核准') }}
            </el-button>
            <el-button
              v-else-if="row.approval === 'approved'"
              size="small"
              type="danger"
              plain
              :data-testid="`glance-revoke-${row.id}`"
              :disabled="busy || glanceLoading || (!!revokingId && revokingId !== row.id)"
              :loading="revokingId === row.id"
              @click="onRevokeImage(row)"
            >
              {{ tr('撤銷') }}
            </el-button>
            <span v-else>—</span>
          </div>
        </template>
      </el-table-column>
    </el-table>
  </section>

  <section class="panel-card" data-testid="ipa-panel">
    <div class="panel-head"><strong>{{ tr('IPA 開機映像（盤點、擦除、部署時使用）') }}</strong></div>
    <el-table :data="ipaRows" size="small" border :empty-text="tr('未取得 IPA 設定')">
      <el-table-column prop="role" :label="tr('項目')" width="180" />
      <el-table-column :label="tr('服務基準')" min-width="200"><template #default="{ row }"><span class="mono">{{ row.expected }}</span></template></el-table-column>
      <el-table-column :label="tr('節點目前設定')" min-width="200"><template #default="{ row }"><span class="mono">{{ row.actual ?? tr('未設定') }}</span></template></el-table-column>
      <el-table-column :label="tr('狀態')" width="130">
        <template #default="{ row }">
          <el-tag v-if="row.match" type="success" effect="plain">{{ tr('一致') }}</el-tag>
          <el-tag v-else-if="row.match === false" type="warning" effect="plain" data-testid="ipa-pending-update">{{ tr('下次工作更新') }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
    </el-table>
    <p class="op-note">{{ tr('節點的 IPA 只在你確認的下一個工作中更新到服務基準，不會自動改寫。') }}</p>
  </section>

  <!-- Approve Glance Image Dialog -->
  <el-dialog
    v-model="approveDialogOpen"
    :title="approveConfirmStep ? tr('確認核准映像') : tr('核准映像')"
    width="min(560px, 94vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!approveSubmitting"
    :show-close="!approveSubmitting"
    data-testid="glance-approve-dialog"
    @closed="onApproveDialogClosed"
  >
    <el-alert
      v-if="approveError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="approve-dialog-error"
      :title="approveError"
    />

    <div v-if="approveTarget && !approveConfirmStep" class="approve-form-stage" data-testid="approve-step-form">
      <div class="approve-target-meta">
        <div><strong>{{ tr('映像：{name}', { name: approveTarget.name }) }}</strong></div>
        <div class="mono approve-target-id">{{ approveTarget.id }}</div>
      </div>

      <div class="approve-field">
        <label class="approve-label">{{ tr('發行版') }} *</label>
        <!-- Must equal the Glance os_distro property; the server rejects any other value. -->
        <el-input
          v-model="approveDistro"
          data-testid="approve-distro-input"
          readonly
          :disabled="approveSubmitting"
        />
        <div class="approve-hint">{{ tr('取自 Glance 映像的 os_distro 屬性') }}</div>
      </div>

      <div class="approve-field">
        <label class="approve-label">{{ tr('顯示名稱（variant）') }} *</label>
        <el-input
          v-model="approveVariant"
          data-testid="approve-variant-input"
          placeholder="driver-ready"
          :disabled="approveSubmitting"
        />
      </div>

      <div class="approve-field">
        <el-checkbox
          v-model="approveRaid1"
          data-testid="approve-raid1-checkbox"
          :disabled="!hasRootfsUuid || approveSubmitting"
        >
          {{ tr('可用於 OS RAID1') }}
        </el-checkbox>
        <p v-if="!hasRootfsUuid" class="op-note" data-testid="approve-raid1-hint">
          {{ tr('映像未提供 rootfs_uuid，只能單碟部署') }}
        </p>
      </div>
    </div>

    <div v-else-if="approveTarget && approveConfirmStep" class="approve-confirm-stage" data-testid="approve-step-confirm">
      <div class="approve-summary-card">
        <div><strong>{{ tr('名稱') }}：</strong>{{ approveTarget.name }}</div>
        <div><strong>{{ tr('發行版') }}：</strong>{{ approveDistro.trim() }}</div>
        <div><strong>{{ tr('顯示名稱（variant）') }}：</strong>{{ approveVariant.trim() }}</div>
        <div><strong>{{ tr('OS RAID1') }}：</strong>{{ (hasRootfsUuid && approveRaid1) ? tr('OS RAID1 可用') : tr('只單碟部署') }}</div>
      </div>

      <div class="approve-field">
        <div class="approve-label">{{ tr('完整 SHA512') }}</div>
        <div class="mono glance-full-sha" data-testid="approve-confirm-sha512">
          {{ approveTarget.sha512 || '—' }}
        </div>
        <p class="op-note" data-testid="approve-hash-notice">{{ tr('部署前仍會核對此雜湊') }}</p>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button
          v-if="approveConfirmStep"
          data-testid="approve-back"
          :disabled="approveSubmitting"
          @click="approveConfirmStep = false"
        >
          {{ tr('上一步') }}
        </el-button>
        <el-button data-testid="approve-cancel" :disabled="approveSubmitting" @click="onCancelApprove">
          {{ tr('取消') }}
        </el-button>
        <el-button
          v-if="!approveConfirmStep"
          type="primary"
          data-testid="approve-next"
          :disabled="!canProceedToConfirm"
          @click="onNextToConfirm"
        >
          {{ tr('下一步') }}
        </el-button>
        <el-button
          v-else
          type="primary"
          data-testid="approve-submit"
          :loading="approveSubmitting"
          @click="onSubmitApprove"
        >
          {{ tr('確認核准') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.glance-name-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.glance-name-text {
  font-weight: 600;
  overflow-wrap: anywhere;
}
.glance-issue-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.glance-issue-list.is-error {
  color: var(--danger);
}
.glance-issue-list.is-warning {
  color: var(--asset-dirty-warning);
}
.glance-row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.approve-form-stage,
.approve-confirm-stage {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.approve-target-meta {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  overflow-wrap: anywhere;
}
.approve-target-id {
  font-size: 12px;
  color: var(--muted);
  margin-top: 2px;
}
.approve-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.approve-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
}
.approve-summary-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.glance-full-sha {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  font-size: 12px;
  line-height: 1.45;
  word-break: break-all;
  overflow-wrap: anywhere;
}
.approve-hint{font-size:12px;color:var(--el-text-color-secondary);margin-top:4px}
</style>
