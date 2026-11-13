<template>
  <div class="asset-panel">
    <details v-if="provenance.length" class="source-details">
      <summary>{{ tr('資料來源與更新時間') }}</summary>
      <dl class="source-list">
        <template v-for="item in provenance" :key="item.label">
          <dt>{{ item.label }}</dt>
          <dd>{{ item.value }}</dd>
        </template>
      </dl>
    </details>
    <section class="identity-card">
      <header class="identity-head">
        <div class="identity-title">
          <h3>{{ machine.name || machine.id }}</h3>
          <el-tag size="small" effect="plain" class="identity-badge">{{ machine.vendor }} / {{ machine.model }}</el-tag>
        </div>
        <el-tag size="small" :type="machine.enrolled ? 'success' : 'warning'" effect="light">
          {{ machine.enrolled ? tr('已登記') : tr('未登記') }}
        </el-tag>
      </header>
      <div class="identity-grid">
        <div class="identity-item">
          <span class="identity-label">Serial</span>
          <span class="identity-value">{{ machine.serial || '—' }}</span>
        </div>
        <div class="identity-item">
          <span class="identity-label">Node UUID</span>
          <span class="identity-value mono">{{ machine.id || '—' }}</span>
        </div>
        <div class="identity-item">
          <span class="identity-label">{{ tr('BMC 管理 IP') }}</span>
          <span class="identity-value mono">{{ bmcManagementHost }}</span>
        </div>
        <div class="identity-item">
          <span class="identity-label">{{ tr('部署 IP') }}</span>
          <span class="identity-value mono">{{ machine.deploymentIp || machine.managementIp || tr('未取得') }}</span>
        </div>
        <div class="identity-item">
          <span class="identity-label">PXE MAC</span>
          <span class="identity-value mono">{{ machine.pxeMac || machine.mac || tr('未取得') }}</span>
        </div>
      </div>
    </section>
    <section v-if="machine.record" class="record-summary" data-testid="asset-record">
      <el-tag effect="plain">{{ tr('Ironic：{state}', { state: machine.provisionState || '—' }) }}</el-tag>
      <el-tag effect="plain">{{ tr('登錄電源：{state}', { state: machine.powerState || '—' }) }}</el-tag>
      <el-tag :type="machine.record.maintenance ? 'warning' : 'success'">{{ machine.record.maintenance ? tr('維護中') : tr('正常') }}</el-tag>
      <el-tag effect="plain">{{ machine.record.arch || '—' }} · {{ machine.record.bootMode || '—' }}</el-tag>
    </section>

    <section class="spec-grid">
      <div class="spec-card">
        <span class="spec-title">CPU</span>
        <p class="spec-main">{{ text(machine.cpu) }}</p>
        <p class="spec-sub">{{ isNum(machine.cpuThreads) ? tr('{count} 邏輯處理器', { count: machine.cpuThreads }) : tr('尚未登錄') }}</p>
      </div>
      <div class="spec-card">
        <span class="spec-title">{{ tr('記憶體') }}</span>
        <p class="spec-main">{{ isNum(machine.memoryGiB) ? `${formatGiB(machine.memoryGiB)} GiB` : tr('未提供盤點') }}</p>
      </div>
      <div class="spec-card spec-card-wide">
        <span class="spec-title">GPU</span>
        <ul v-if="gpuList.length" class="gpu-list">
          <li v-for="(gpu, i) in gpuList" :key="gpu.pciBdf??i" class="spec-main gpu-item">
            <div>{{gpu.model}}<template v-if="gpu.pciBdf"> · PCI {{gpu.pciBdf}}</template></div>
            <div class="gpu-serial">
              {{ tr('序號：{serial}', { serial: gpu.serial || tr('未取得') }) }}
              <div v-if="gpu.serialMismatch && gpu.burninSerial && gpu.burninSerialObservedAt">{{ tr('GPU 跑測序號：{serial}（{date}，與 IPA 不一致）', { serial: gpu.burninSerial, date: fmtTime(gpu.burninSerialObservedAt) }) }}</div>
              <div v-if="gpu.serialChanged">{{ tr('GPU 序號與上次跑測不同（可能換卡）') }}</div>
            </div>
          </li>
        </ul>
        <p v-else class="spec-sub">{{ tr('尚未登錄') }}</p>
      </div>
      <div v-if="machine.raidSummary" class="spec-card spec-card-wide" data-testid="asset-raid">
        <span class="spec-title">RAID</span>
        <p class="spec-main raid-text">{{ machine.raidSummary.replace(/；\s*建立已回讀，同步／開機另行驗收/g,'') }}</p>
      </div>
    </section>

    <section class="disk-section">
      <h4 class="section-title">{{ tr('磁碟配置') }}<span v-if="diskList.length" class="section-count">{{ tr('{count} 顆 · 原始合計 {total}', { count: diskList.length, total: formatSize(totalDiskBytes) }) }}</span></h4>
      <el-table :data="diskList" :row-key="diskKey" size="small" class="disk-table" :empty-text="tr('無磁碟資料')">
        <el-table-column type="index" label="#" width="44" />
        <el-table-column :label="tr('型號')" min-width="150">
          <template #default="{ row }">{{ text(row.model) }}</template>
        </el-table-column>
        <el-table-column :label="tr('容量')" min-width="120">
          <template #default="{ row }">
            <div>{{ formatSize(row.sizeBytes) }}</div>
            <div v-if="isNum(row.sizeBytes) && row.sizeBytes > 0" class="cell-sub">{{ formatBinary(row.sizeBytes) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="WWN" min-width="200" class-name="mono-col wrap-col">
          <template #default="{ row }">{{ text(row.wwn) }}</template>
        </el-table-column>
        <el-table-column label="Serial" min-width="150" class-name="mono-col wrap-col">
          <template #default="{ row }">{{ text(row.serial) }}</template>
        </el-table-column>
        <el-table-column :label="tr('角色')" min-width="100">
          <template #default="{ row }">
            <el-tag v-if="row.role" size="small" effect="plain">{{ tr(row.role) }}</el-tag>
            <span v-else>—</span>
          </template>
        </el-table-column>
      </el-table>
    </section>

    <section class="meta-section">
      <h4 class="section-title">{{ tr('資產資訊') }}</h4>
      <el-form label-position="top" class="meta-form" :disabled="busy || readOnly">
        <div class="meta-form-grid">
          <el-form-item :label="tr('客戶')" :error="errors.customer">
            <el-input v-model="form.customer" maxlength="120" show-word-limit :placeholder="tr('客戶名稱')" @input="markDirty" />
          </el-form-item>
          <el-form-item :label="tr('站點')" :error="errors.site">
            <el-input v-model="form.site" maxlength="120" show-word-limit :placeholder="tr('站點')" @input="markDirty" />
          </el-form-item>
          <el-form-item :label="tr('機櫃')" :error="errors.rack">
            <el-input v-model="form.rack" maxlength="120" show-word-limit :placeholder="tr('機櫃編號')" @input="markDirty" />
          </el-form-item>
          <el-form-item :label="tr('負責人')" :error="errors.owner">
            <el-input v-model="form.owner" maxlength="120" show-word-limit :placeholder="tr('負責人')" @input="markDirty" />
          </el-form-item>
        </div>
        <el-form-item :label="tr('備註')" :error="errors.notes" class="notes-item">
          <el-input
            v-model="form.notes"
            type="textarea"
            :rows="4"
            maxlength="2000"
            show-word-limit
            :placeholder="tr('備註（不可包含憑證或 BMC 設定）')"
            @input="markDirty"
          />
        </el-form-item>
        <div class="meta-actions">
          <span v-if="dirty" class="dirty-hint">{{ tr('有未儲存的變更') }}</span>
          <el-button
            type="primary"
            data-testid="asset-save"
            :disabled="busy || readOnly || hasErrors"
            :loading="busy"
            @click="onSave"
          >
            {{ tr('儲存資產資訊') }}
          </el-button>
        </div>
      </el-form>
    </section>
  </div>
</template>

<script setup lang="ts">
import { isBmcVideo } from '../hardware'
import { reactive, ref, watch, computed } from 'vue'
import { tr, locale } from '../i18n'
import type { DemoState, AssetMetadata, Disk, GpuDetail } from '../../contracts/demo-api'

const props = defineProps<{ machine: DemoState['machine']; busy?: boolean; readOnly?: boolean }>()
const emit = defineEmits<{ save: [metadata: AssetMetadata] }>()

const dirty = ref(false)

function blankForm(): AssetMetadata {
  return { customer: '', site: '', rack: '', owner: '', notes: '' }
}

const form = reactive<AssetMetadata>(blankForm())

function applyMetadata(metadata: AssetMetadata | undefined) {
  const source = metadata ?? blankForm()
  form.customer = source.customer ?? ''
  form.site = source.site ?? ''
  form.rack = source.rack ?? ''
  form.owner = source.owner ?? ''
  form.notes = source.notes ?? ''
}

applyMetadata(props.machine?.metadata)

watch(
  () => props.machine?.metadata,
  (metadata) => {
    if (dirty.value) {
      // An emit is only a request. Clear dirty only when the server echoes the
      // exact saved values; failed saves/polls must preserve the user's draft.
      if (metadata && Object.keys(form).every(k => form[k as keyof AssetMetadata] === metadata[k as keyof AssetMetadata])) dirty.value = false
      else return
    }
    applyMetadata(metadata)
  },
  { deep: true },
)

function markDirty() {
  dirty.value = true
}

const errors = computed(() => {
  const next: Partial<Record<keyof AssetMetadata, string>> = {}
  const shortFields: Array<keyof AssetMetadata> = ['customer', 'site', 'rack', 'owner']
  for (const field of shortFields) {
    if ((form[field] ?? '').length > 120) next[field] = tr('長度不可超過 120 字')
  }
  if ((form.notes ?? '').length > 2000) next.notes = tr('長度不可超過 2000 字')
  return next
})

const hasErrors = computed(() => Object.keys(errors.value).length > 0)

function onSave() {
  if (props.busy || props.readOnly || hasErrors.value) return
  emit('save', { ...form })
}

function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '—'
  const s = String(value).trim()
  return s ? s : '—'
}

function trim(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)))
}

function formatGiB(value: number): string {
  return String(Math.round(value))
}

const bmcManagementHost = computed(() => {
  const address=props.machine?.bmcAddress || props.machine?.bmcUrl
  if(!address)return tr('未取得')
  try{return new URL(address).hostname || tr('未取得')}catch{return tr('未取得')}
})

// Primary capacity uses decimal units (vendor label convention); binary units
// are shown underneath so neither reading is silently rounded away.
function formatSize(bytes: unknown): string {
  if (!isNum(bytes) || bytes <= 0) return '—'
  if (bytes >= 1e12) return `${trim(bytes / 1e12, 2)} TB`
  return `${trim(bytes / 1e9, 1)} GB`
}

function formatBinary(bytes: number): string {
  const gib = bytes / 1024 ** 3
  if (gib >= 1024) return `${trim(gib / 1024, 2)} TiB`
  return `${trim(gib, 1)} GiB`
}

const gpuList = computed<GpuDetail[]>(() => {
  const m=props.machine
  if(m?.gpuDetails?.length)return m.gpuDetails.filter(g=>g.model.trim()&&!isBmcVideo(g.model))
  return (m?.gpus??[]).filter(g=>typeof g==='string'&&g.trim()&&!isBmcVideo(g)).map(model=>({model,pciBdf:null,serial:null}))
})
const diskList = computed<Disk[]>(() => props.machine?.disks ?? [])
const totalDiskBytes = computed(() => diskList.value.reduce((sum, d) => sum + (isNum(d.sizeBytes) && d.sizeBytes > 0 ? d.sizeBytes : 0), 0))

function diskKey(row: Disk): string {
  return row.wwn || row.serial || `${row.model}-${row.sizeBytes}`
}

function fmtTime(value: string): string {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return value
  return new Date(parsed).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', { timeZone: 'Asia/Taipei', hour12: false }) + ' (UTC+8)'
}

const provenance = computed(() => {
  const m = props.machine
  const items: Array<{ label: string; value: string }> = []
  if (m?.record?.updatedAt) items.push({ label: tr('登錄更新時間'), value: fmtTime(m.record.updatedAt) })
  if (m?.record?.source) items.push({ label: tr('登錄資料來源'), value: m.record.source })
  return items
})
</script>

<style scoped>
.asset-panel {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.identity-card {
  background: linear-gradient(135deg, #0f2a43 0%, #123a52 100%);
  color: #eaf3f8;
  border-radius: 14px;
  padding: 20px 24px;
}

.identity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}

.identity-title {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.identity-title h3 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.identity-badge {
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(255, 255, 255, 0.24);
  color: #eaf3f8;
}

.identity-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}

.identity-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: rgba(255, 255, 255, 0.06);
  border-radius: 8px;
  padding: 10px 12px;
}

.identity-label {
  font-size: 12px;
  color: #9fc3d6;
}

.identity-value {
  font-size: 14px;
  font-weight: 500;
  word-break: break-all;
}

.mono {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
}

.spec-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 14px;
}

.spec-card {
  border: 1px solid rgba(159, 195, 214, 0.24);
  border-radius: 12px;
  padding: 14px 16px;
  background: linear-gradient(135deg, #0f2a43 0%, #123a52 100%);
  color: #ffffff;
}

.spec-title {
  font-size: 12px;
  font-weight: 600;
  color: #9fc3d6;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.spec-main {
  margin: 6px 0 2px;
  font-size: 16px;
  font-weight: 600;
  color: #ffffff;
}

.spec-sub {
  margin: 0;
  font-size: 12px;
  color: #d6e8f2;
}

.spec-chip {
  display: inline-block;
  margin: 2px 6px 0 0;
  padding: 2px 8px;
  font-size: 12px;
  border-radius: 999px;
  background: var(--asset-chip-bg, #e4f3f0);
  color: var(--asset-chip-fg, #0f6d58);
}

.section-title {
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--navy-900);
}

.spec-card-wide {
  grid-column: span 2;
}

.gpu-list {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
}

.gpu-item {
  margin: 0 0 4px;
  font-size: 14px;
  color: #ffffff;
  word-break: break-word;
}
.gpu-serial {
  margin-top: 2px;
  color: #d6e8f2;
  font-size: 12px;
  font-weight: 400;
  overflow-wrap: anywhere;
}

.raid-text {
  font-size: 14px;
  color: #ffffff;
  white-space: pre-wrap;
  word-break: break-word;
}

.section-count {
  margin-left: 10px;
  font-size: 12px;
  font-weight: 400;
  color: var(--asset-sub-muted, #7c93a0);
}

.source-list {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 12px;
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--asset-source-text, #5c7a8a);
}

.source-list dt {
  color: var(--asset-sub-muted, #7c93a0);
}

.source-list dd {
  margin: 0;
  word-break: break-all;
}

.cell-sub {
  font-size: 11px;
  color: var(--asset-sub-muted, #7c93a0);
}

.disk-table :deep(.mono-col) {
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 12px;
}

.disk-table :deep(.wrap-col .cell) {
  white-space: normal;
  word-break: break-all;
}

.meta-section {
  border: 1px solid var(--asset-meta-border, #e3edf2);
  border-radius: 12px;
  padding: 16px 18px;
  background: var(--card);
}

.meta-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 0 16px;
}

.notes-item {
  margin-top: 4px;
}

.meta-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 4px;
}

.dirty-hint {
  font-size: 12px;
  color: var(--asset-dirty-warning, #c08b1a);
}

@media (max-width: 480px) {
  .identity-card {
    padding: 16px;
  }

  .meta-form-grid {
    grid-template-columns: 1fr;
  }

  .spec-card-wide {
    grid-column: auto;
  }

  .meta-actions {
    justify-content: stretch;
  }

  .meta-actions .el-button {
    width: 100%;
  }
}
</style>
