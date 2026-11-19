<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { locale, tr } from '../i18n'
import {
  demoApi,
  DeploySubnetApiError,
  type DeploySubnetMachine,
  type DeploySubnetPool,
  type DeploySubnetPoolIssue,
  type DeploySubnetPort,
  type DeploySubnetPoolsPreviewResponse,
  type DeploySubnetResponse,
  type DeploySubnetUsage,
} from '../client'
import {
  compareIps,
  hasDigestMismatchIssue,
  isDigestMismatchText,
  normalizePoolList,
  validatePoolDrafts,
} from '../deploy-subnet-utils'

const props = defineProps<{
  active?: boolean
  busy?: boolean
}>()

const data = ref<DeploySubnetResponse | null>(null)
const loading = ref(false)
const loadError = ref('')
let loadSeq = 0

async function loadSubnet() {
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  try {
    const res = await demoApi.deploySubnet()
    if (seq !== loadSeq) return
    if (!res || typeof res !== 'object' || !res.subnet || !res.usage) {
      throw new Error('無法讀取部署網路狀態，請稍後重試。')
    }
    data.value = {
      subnet: {
        ...res.subnet,
        dnsNameservers: Array.isArray(res.subnet.dnsNameservers) ? res.subnet.dnsNameservers : [],
        allocationPools: normalizePoolList(res.subnet.allocationPools),
      },
      poolsDigest: String(res.poolsDigest ?? ''),
      usage: {
        poolSize: Number(res.usage.poolSize ?? 0),
        used: Number(res.usage.used ?? 0),
        free: Number(res.usage.free ?? 0),
      },
      ports: Array.isArray(res.ports) ? res.ports : [],
      machines: Array.isArray(res.machines) ? res.machines : [],
    }
  } catch (err) {
    if (seq === loadSeq) {
      loadError.value = err instanceof Error ? tr(err.message) : tr('無法讀取部署網路狀態，請稍後重試。')
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(
  () => props.active,
  isActive => {
    if (isActive) {
      void loadSubnet()
    }
  },
  { immediate: true },
)

function usagePercent(usage?: DeploySubnetUsage | null): number {
  if (!usage || usage.poolSize <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((usage.used / usage.poolSize) * 100)))
}

function usageProgressStatus(usage?: DeploySubnetUsage | null): '' | 'warning' | 'exception' {
  const pct = usagePercent(usage)
  if (pct >= 90) return 'exception'
  if (pct >= 75) return 'warning'
  return ''
}

function sortPortsByIp(a: DeploySubnetPort, b: DeploySubnetPort): number {
  return compareIps(a.ip ?? '', b.ip ?? '')
}

function portOwnerText(row: DeploySubnetPort): string {
  if (row.machine?.nodeName) return row.machine.nodeName
  return row.deviceOwner ? tr('其他（{owner}）', { owner: row.deviceOwner }) : tr('其他')
}

function portStatusTagType(status: string): 'success' | 'warning' | 'danger' | 'info' {
  const upper = (status ?? '').toUpperCase()
  if (upper === 'ACTIVE') return 'success'
  if (upper === 'ERROR') return 'danger'
  if (upper === 'BUILD' || upper === 'PENDING') return 'warning'
  return 'info'
}

function machineRowClassName({ row }: { row: DeploySubnetMachine }): string {
  return row.deployIpInPool === false ? 'subnet-row-out-of-pool' : ''
}

function portRowClassName({ row }: { row: DeploySubnetPort }): string {
  return row.inPool === false ? 'subnet-row-out-of-pool' : ''
}

function formatPool(pool: DeploySubnetPool): string {
  return `${pool.start} – ${pool.end}`
}

function formatIssueLine(issue: DeploySubnetPoolIssue): string {
  if (isDigestMismatchText(issue.code, issue.message)) {
    return tr('範圍已被其他人修改，請重新載入')
  }
  const msg = issue.message ? tr(issue.message) : issue.code
  if (issue.code && issue.message && issue.message !== issue.code) {
    return locale.value === 'en' ? `${msg} (${issue.code})` : `${msg}（${issue.code}）`
  }
  return msg
}

function formatRowErrors(errors: string[]): string {
  const sep = locale.value === 'en' ? '; ' : '；'
  return errors.map(msg => tr(msg)).join(sep)
}

/* ---------- Edit Allocation Pools Dialog ---------- */
interface DraftPoolRow {
  key: number
  start: string
  end: string
}

let draftRowSeq = 0
const editOpen = ref(false)
const draftPools = ref<DraftPoolRow[]>([])
const expectedPoolsDigest = ref('')
const preview = ref<DeploySubnetPoolsPreviewResponse | null>(null)
const previewing = ref(false)
const submitting = ref(false)
const dialogError = ref('')
const dialogErrorTitle = ref('')
const digestStale = ref(false)
const confirmed = ref(false)

const ipVersion = computed(() => data.value?.subnet.ipVersion ?? 4)
const draftValidation = computed(() =>
  validatePoolDrafts(
    draftPools.value.map(row => ({ start: row.start, end: row.end })),
    ipVersion.value,
  ),
)

const previewBeforePools = computed(() => normalizePoolList(preview.value?.before))
const previewAfterPools = computed(() => normalizePoolList(preview.value?.after))
const previewErrors = computed(() => preview.value?.errors ?? [])
const previewWarnings = computed(() => preview.value?.warnings ?? [])
const previewHasErrors = computed(() =>
  Boolean(preview.value && (!preview.value.ok || previewErrors.value.length > 0)),
)
const previewHasDigestError = computed(() => hasDigestMismatchIssue(previewErrors.value))
const canConfirmPreview = computed(() =>
  Boolean(preview.value && preview.value.ok && previewErrors.value.length === 0 && !digestStale.value),
)
const canSubmit = computed(() =>
  canConfirmPreview.value && confirmed.value && !previewing.value && !submitting.value,
)

function invalidatePreview() {
  preview.value = null
  confirmed.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
}

function openEditDialog() {
  if (!data.value || props.busy || loading.value) return
  const existing = data.value.subnet.allocationPools
  draftPools.value = existing.length
    ? existing.map(pool => ({ key: ++draftRowSeq, start: pool.start, end: pool.end }))
    : [{ key: ++draftRowSeq, start: '', end: '' }]
  expectedPoolsDigest.value = data.value.poolsDigest
  preview.value = null
  confirmed.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
  editOpen.value = true
}

function closeEditDialog() {
  if (previewing.value || submitting.value) return
  editOpen.value = false
}

function onEditDialogClosed() {
  draftPools.value = []
  expectedPoolsDigest.value = ''
  preview.value = null
  confirmed.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
}

function addPoolRow() {
  if (previewing.value || submitting.value) return
  draftPools.value.push({ key: ++draftRowSeq, start: '', end: '' })
  invalidatePreview()
}

function removePoolRow(index: number) {
  if (previewing.value || submitting.value || draftPools.value.length <= 1) return
  draftPools.value.splice(index, 1)
  invalidatePreview()
}

function onPoolInput() {
  invalidatePreview()
}

function trimmedPools(): DeploySubnetPool[] {
  return draftPools.value.map(row => ({ start: row.start.trim(), end: row.end.trim() }))
}

function handleApiError(err: unknown, titleKey: string) {
  dialogErrorTitle.value = tr(titleKey)
  if (err instanceof DeploySubnetApiError) {
    if (isDigestMismatchText(err.code, err.message) || hasDigestMismatchIssue(err.issues)) {
      digestStale.value = true
      dialogError.value = tr('範圍已被其他人修改，請重新載入')
      return
    }
    dialogError.value = tr(err.message)
    return
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (isDigestMismatchText(undefined, msg)) {
    digestStale.value = true
    dialogError.value = tr('範圍已被其他人修改，請重新載入')
    return
  }
  dialogError.value = tr(msg)
}

async function onPreviewPools() {
  if (!draftValidation.value.valid || previewing.value || submitting.value) return
  previewing.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
  confirmed.value = false
  try {
    const res = await demoApi.previewDeploySubnetPools({
      pools: trimmedPools(),
      expectedPoolsDigest: expectedPoolsDigest.value,
      confirmed: true,
    })
    preview.value = {
      ok: res.ok === true,
      errors: Array.isArray(res.errors) ? res.errors : [],
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      before: normalizePoolList(res.before),
      after: normalizePoolList(res.after),
      usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
    }
    if (hasDigestMismatchIssue(preview.value.errors)) {
      digestStale.value = true
    }
  } catch (err) {
    preview.value = null
    handleApiError(err, '預覽失敗')
  } finally {
    previewing.value = false
  }
}

async function onSubmitPools() {
  if (!canSubmit.value) return
  submitting.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  try {
    const res = await demoApi.applyDeploySubnetPools({
      pools: trimmedPools(),
      expectedPoolsDigest: expectedPoolsDigest.value,
      confirmed: true,
    })
    if (res && res.ok === false) {
      preview.value = {
        ok: false,
        errors: Array.isArray(res.errors) ? res.errors : [],
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        before: normalizePoolList(res.before),
        after: normalizePoolList(res.after),
        usage: res.usage ?? preview.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
      }
      confirmed.value = false
      if (hasDigestMismatchIssue(preview.value.errors)) {
        digestStale.value = true
        dialogErrorTitle.value = tr('送出失敗')
        dialogError.value = tr('範圍已被其他人修改，請重新載入')
      }
      return
    }
    editOpen.value = false
    ElMessage.success(tr('已更新部署網路分配範圍。'))
    await loadSubnet()
  } catch (err) {
    handleApiError(err, '送出失敗')
  } finally {
    submitting.value = false
  }
}

async function onReloadAfterStale() {
  if (previewing.value || submitting.value) return
  editOpen.value = false
  await loadSubnet()
}
</script>

<template>
  <div class="deploy-subnet-root" data-testid="deploy-subnet-panel">
    <!-- Top Summary Card -->
    <section class="panel-card" data-testid="deploy-subnet-summary-card">
      <div class="panel-head subnet-panel-head">
        <div class="subnet-head-title">
          <strong>{{ tr('部署網路') }}</strong>
          <span v-if="data?.subnet.name" class="subnet-head-sub mono">{{ data.subnet.name }}</span>
        </div>
        <div class="head-actions">
          <el-button
            size="small"
            data-testid="deploy-subnet-refresh"
            :loading="loading"
            :disabled="busy || loading"
            @click="loadSubnet"
          >
            {{ tr('重新整理') }}
          </el-button>
          <el-button
            type="primary"
            size="small"
            data-testid="deploy-subnet-edit-open"
            :disabled="busy || loading || !data"
            @click="openEditDialog"
          >
            {{ tr('修改分配範圍') }}
          </el-button>
        </div>
      </div>

      <el-alert
        v-if="loadError"
        type="error"
        show-icon
        :closable="false"
        :title="tr('無法讀取部署網路資訊')"
        :description="loadError"
        data-testid="deploy-subnet-error"
        style="margin-bottom: 12px"
      />

      <div v-if="loading && !data" class="subnet-loading" data-testid="deploy-subnet-loading">
        {{ tr('正在讀取部署網路資訊…') }}
      </div>

      <template v-else-if="data">
        <div class="subnet-summary-grid" data-testid="deploy-subnet-summary">
          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('子網名稱') }}</div>
            <div class="subnet-stat-value" data-testid="subnet-name">{{ data.subnet.name || data.subnet.id || '—' }}</div>
          </div>

          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('CIDR') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-cidr">{{ data.subnet.cidr || '—' }}</div>
          </div>

          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('閘道（Gateway）') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-gateway">{{ data.subnet.gatewayIp || '—' }}</div>
          </div>

          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('DNS') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-dns">
              {{ data.subnet.dnsNameservers.length ? data.subnet.dnsNameservers.join(', ') : '—' }}
            </div>
          </div>

          <div class="subnet-stat subnet-stat-wide">
            <div class="subnet-stat-label">{{ tr('目前分配範圍') }}</div>
            <div class="subnet-pool-tags" data-testid="subnet-pools">
              <span
                v-for="(pool, idx) in data.subnet.allocationPools"
                :key="`${pool.start}-${pool.end}-${idx}`"
                class="subnet-pool-chip mono"
                :data-testid="`subnet-pool-${idx}`"
              >
                {{ formatPool(pool) }}
              </span>
              <span v-if="!data.subnet.allocationPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
            </div>
          </div>

          <div class="subnet-stat subnet-stat-wide">
            <div class="subnet-stat-label">{{ tr('使用量') }}</div>
            <div class="subnet-usage-text" data-testid="subnet-usage">
              {{ tr('已用 {used} / {total}（可用 {free}）', { used: data.usage.used, total: data.usage.poolSize, free: data.usage.free }) }}
            </div>
            <el-progress
              class="subnet-usage-bar"
              data-testid="subnet-usage-bar"
              :percentage="usagePercent(data.usage)"
              :status="usageProgressStatus(data.usage)"
              :stroke-width="10"
            />
          </div>
        </div>
      </template>
    </section>

    <!-- Table 1: Demo Machines -->
    <section v-if="data" class="panel-card" data-testid="deploy-subnet-machines-card">
      <div class="panel-head">
        <strong>{{ tr('Demo 機器（{count} 台）', { count: data.machines.length }) }}</strong>
      </div>
      <div class="subnet-table-wrap">
        <el-table
          :data="data.machines"
          size="small"
          border
          :row-class-name="machineRowClassName"
          :empty-text="tr('尚無 Demo 機器紀錄')"
          data-testid="deploy-subnet-machines-table"
        >
          <el-table-column prop="nodeName" :label="tr('名稱')" min-width="150" />
          <el-table-column :label="tr('部署 IP')" min-width="140">
            <template #default="{ row }">
              <span class="mono">{{ row.deployIp || '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('是否在分配範圍內')" width="150">
            <template #default="{ row }">
              <el-tag v-if="row.deployIpInPool" type="success" effect="plain" size="small" data-testid="machine-in-pool-yes">
                {{ tr('範圍內') }}
              </el-tag>
              <el-tag v-else type="warning" effect="light" size="small" data-testid="machine-in-pool-no">
                {{ tr('範圍外') }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="tr('BMC 位址')" min-width="190">
            <template #default="{ row }">
              <span class="mono">{{ row.bmcAddress || '—' }}</span>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </section>

    <!-- Table 2: Used IPs on the Network -->
    <section v-if="data" class="panel-card" data-testid="deploy-subnet-ports-card">
      <div class="panel-head">
        <strong>{{ tr('網路上已使用的 IP（{count} 筆）', { count: data.ports.length }) }}</strong>
      </div>
      <div class="subnet-table-wrap">
        <el-table
          :data="data.ports"
          size="small"
          border
          :default-sort="{ prop: 'ip', order: 'ascending' }"
          :row-class-name="portRowClassName"
          :empty-text="tr('目前沒有已使用的 IP')"
          data-testid="deploy-subnet-ports-table"
        >
          <el-table-column
            prop="ip"
            :label="tr('IP')"
            min-width="140"
            sortable
            :sort-method="sortPortsByIp"
          >
            <template #default="{ row }">
              <span class="mono" data-testid="port-ip-cell">{{ row.ip }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('所屬')" min-width="200">
            <template #default="{ row }">
              <span :class="{ 'subnet-port-machine': Boolean(row.machine?.nodeName) }" data-testid="port-owner-cell">
                {{ portOwnerText(row) }}
              </span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('狀態')" width="110">
            <template #default="{ row }">
              <el-tag :type="portStatusTagType(row.status)" effect="plain" size="small">
                {{ row.status || '—' }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="tr('是否在分配範圍內')" width="150">
            <template #default="{ row }">
              <el-tag v-if="row.inPool" type="success" effect="plain" size="small" data-testid="port-in-pool-yes">
                {{ tr('範圍內') }}
              </el-tag>
              <el-tag v-else type="warning" effect="light" size="small" data-testid="port-in-pool-no">
                {{ tr('範圍外') }}
              </el-tag>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </section>

    <!-- Edit Allocation Pools Dialog -->
    <el-dialog
      v-model="editOpen"
      :title="tr('修改部署網路分配範圍')"
      width="min(680px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!previewing && !submitting"
      :show-close="!previewing && !submitting"
      data-testid="deploy-subnet-edit-dialog"
      @closed="onEditDialogClosed"
    >
      <div v-if="data" class="subnet-dialog-body">
        <div class="subnet-dialog-meta">
          {{ tr('子網：{name}（{cidr}）', { name: data.subnet.name || data.subnet.id, cidr: data.subnet.cidr }) }}
        </div>

        <el-alert
          v-if="dialogError"
          type="error"
          show-icon
          :closable="false"
          :title="dialogErrorTitle || tr('操作失敗')"
          data-testid="deploy-subnet-dialog-error"
        >
          <div :class="{ 'subnet-stale-action': digestStale }">
            <span>{{ dialogError }}</span>
            <el-button
              v-if="digestStale"
              size="small"
              type="primary"
              data-testid="deploy-subnet-stale-reload"
              @click="onReloadAfterStale"
            >
              {{ tr('重新載入') }}
            </el-button>
          </div>
        </el-alert>

        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <span class="subnet-editor-label">{{ tr('分配範圍區段') }}</span>
            <el-button
              size="small"
              data-testid="pool-add"
              :disabled="previewing || submitting"
              @click="addPoolRow"
            >
              {{ tr('新增區段') }}
            </el-button>
          </div>

          <div v-if="draftValidation.globalError" class="subnet-inline-error" data-testid="pool-global-error">
            {{ tr(draftValidation.globalError) }}
          </div>

          <div
            v-for="(row, idx) in draftPools"
            :key="row.key"
            class="subnet-pool-editor-item"
            :data-testid="`pool-row-${idx}`"
          >
            <div class="subnet-pool-row">
              <el-input
                v-model="row.start"
                :placeholder="tr('起始 IP')"
                :aria-label="tr('起始 IP')"
                :disabled="previewing || submitting"
                :data-testid="`pool-start-${idx}`"
                @input="onPoolInput"
              />
              <span class="subnet-pool-sep" aria-hidden="true">–</span>
              <el-input
                v-model="row.end"
                :placeholder="tr('結束 IP')"
                :aria-label="tr('結束 IP')"
                :disabled="previewing || submitting"
                :data-testid="`pool-end-${idx}`"
                @input="onPoolInput"
              />
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="draftPools.length <= 1 || previewing || submitting"
                :data-testid="`pool-remove-${idx}`"
                @click="removePoolRow(idx)"
              >
                {{ tr('刪除區段') }}
              </el-button>
            </div>
            <div
              v-if="draftValidation.rowErrors[idx]?.length"
              class="subnet-inline-error"
              :data-testid="`pool-row-error-${idx}`"
            >
              {{ formatRowErrors(draftValidation.rowErrors[idx]!) }}
            </div>
          </div>

          <p v-if="!draftValidation.valid" class="op-note" data-testid="pool-format-hint">
            {{ tr('請先修正格式錯誤再預覽。') }}
          </p>
        </div>

        <!-- Preview Result -->
        <div v-if="preview" class="subnet-preview-section" data-testid="deploy-subnet-preview-result">
          <div class="subnet-preview-title">{{ tr('預覽結果') }}</div>

          <div class="subnet-preview-diff">
            <div class="subnet-diff-card" data-testid="preview-before">
              <div class="subnet-diff-label">{{ tr('修改前') }}</div>
              <div class="subnet-pool-tags">
                <span
                  v-for="(pool, idx) in previewBeforePools"
                  :key="`b-${idx}`"
                  class="subnet-pool-chip mono"
                >
                  {{ formatPool(pool) }}
                </span>
                <span v-if="!previewBeforePools.length" class="subnet-muted">{{ tr('未設定') }}</span>
              </div>
            </div>
            <div class="subnet-diff-card is-after" data-testid="preview-after">
              <div class="subnet-diff-label">{{ tr('修改後') }}</div>
              <div class="subnet-pool-tags">
                <span
                  v-for="(pool, idx) in previewAfterPools"
                  :key="`a-${idx}`"
                  class="subnet-pool-chip mono"
                >
                  {{ formatPool(pool) }}
                </span>
                <span v-if="!previewAfterPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
              </div>
            </div>
          </div>

          <div class="subnet-preview-usage" data-testid="preview-usage">
            <div class="subnet-diff-label">{{ tr('新的使用量') }}</div>
            <div class="subnet-usage-text">
              {{ tr('已用 {used} / {total}（可用 {free}）', { used: preview.usage.used, total: preview.usage.poolSize, free: preview.usage.free }) }}
            </div>
            <el-progress
              :percentage="usagePercent(preview.usage)"
              :status="usageProgressStatus(preview.usage)"
              :stroke-width="8"
            />
          </div>

          <!-- Errors (Red, with IPs) -->
          <div v-if="previewHasErrors" class="subnet-issue-box is-error" data-testid="preview-errors">
            <div class="subnet-issue-title">{{ tr('無法送出：請先排除以下錯誤') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in previewErrors" :key="`err-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                  {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                </div>
              </li>
            </ul>
            <div v-if="previewHasDigestError" class="subnet-stale-action">
              <el-button
                size="small"
                type="primary"
                data-testid="deploy-subnet-stale-reload"
                @click="onReloadAfterStale"
              >
                {{ tr('重新載入') }}
              </el-button>
            </div>
          </div>

          <!-- Warnings (Yellow, with IPs) -->
          <div v-if="previewWarnings.length" class="subnet-issue-box is-warning" data-testid="preview-warnings">
            <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in previewWarnings" :key="`warn-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                  {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                </div>
              </li>
            </ul>
          </div>

          <!-- Confirmation Checkbox (only when preview passed without errors) -->
          <div v-if="canConfirmPreview" class="subnet-confirm-box">
            <el-checkbox
              v-model="confirmed"
              :disabled="submitting"
              data-testid="deploy-subnet-confirm-checkbox"
            >
              <span class="subnet-confirm-text">
                {{ tr('我了解這會改變之後部署可分配的 IP，已在使用的 IP 不受影響') }}
              </span>
            </el-checkbox>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="deploy-subnet-cancel"
            :disabled="previewing || submitting"
            @click="closeEditDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            data-testid="deploy-subnet-preview"
            :loading="previewing"
            :disabled="!draftValidation.valid || previewing || submitting"
            @click="onPreviewPools"
          >
            {{ tr('預覽') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="deploy-subnet-submit"
            :loading="submitting"
            :disabled="!canSubmit"
            @click="onSubmitPools"
          >
            {{ tr('確認送出') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.deploy-subnet-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  max-width: 100%;
}
.deploy-subnet-root > .panel-card {
  margin-bottom: 0;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}
.subnet-panel-head {
  gap: 10px;
  flex-wrap: wrap;
}
.subnet-head-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.subnet-head-sub {
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.head-actions .el-button {
  margin-left: 0;
}
.subnet-loading {
  padding: 16px 0;
  font-size: 13px;
  color: var(--muted);
}
.subnet-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
  min-width: 0;
}
.subnet-stat {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  min-width: 0;
}
.subnet-stat-wide {
  grid-column: span 2;
}
.subnet-stat-label {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 4px;
}
.subnet-stat-value {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-pool-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.subnet-pool-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.subnet-muted {
  color: var(--muted);
  font-size: 13px;
}
.subnet-usage-text {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 6px;
}
.subnet-usage-bar {
  width: 100%;
}
.subnet-table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
}
.subnet-port-machine {
  font-weight: 600;
}
:deep(.subnet-row-out-of-pool > td.el-table__cell) {
  background-color: var(--warn-bg) !important;
}
.subnet-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.subnet-dialog-meta {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-stale-action {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.subnet-editor-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.subnet-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.subnet-editor-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.subnet-pool-editor-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.subnet-pool-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.subnet-pool-sep {
  color: var(--muted);
  font-weight: 600;
  text-align: center;
}
.subnet-inline-error {
  font-size: 12px;
  color: var(--err-fg);
  line-height: 1.4;
}
.subnet-preview-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.subnet-preview-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text);
}
.subnet-preview-diff {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.subnet-diff-card {
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  min-width: 0;
}
.subnet-diff-card.is-after {
  background: var(--surface-tint);
}
.subnet-diff-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 6px;
}
.subnet-preview-usage {
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.subnet-issue-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  font-size: 12.5px;
  line-height: 1.5;
}
.subnet-issue-box.is-error {
  background: var(--err-bg);
  border-color: var(--err-fg);
  color: var(--err-fg);
}
.subnet-issue-box.is-warning {
  background: var(--warn-bg);
  border-color: var(--warn-fg);
  color: var(--warn-fg);
}
.subnet-issue-title {
  font-weight: 700;
  margin-bottom: 4px;
}
.subnet-issue-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.subnet-issue-ips {
  font-size: 12px;
  overflow-wrap: anywhere;
}
.subnet-confirm-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.subnet-confirm-box :deep(.el-checkbox) {
  height: auto;
  align-items: flex-start;
  white-space: normal;
}
.subnet-confirm-box :deep(.el-checkbox__input) {
  margin-top: 3px;
}
.subnet-confirm-box :deep(.el-checkbox__label) {
  white-space: normal;
  line-height: 1.45;
  color: var(--text);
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
  .subnet-summary-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .subnet-stat-wide {
    grid-column: span 1;
  }
  .subnet-preview-diff {
    grid-template-columns: minmax(0, 1fr);
  }
  .subnet-pool-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .subnet-pool-sep {
    display: none;
  }
}
</style>
