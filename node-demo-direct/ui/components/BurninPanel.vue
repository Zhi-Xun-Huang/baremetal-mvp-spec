<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { BurninAction, BurninLevel, BurninOrigin, BurninPlan, BurninResult, BurninView, DemoState } from '../../contracts/demo-api'
import { demoApi, demoRequest } from '../client'
import { tr, locale } from '../i18n'

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

type PlanForDialog = BurninPlan | {
  id: string
  action: 'hold_release'
  origin?: BurninOrigin
  title: string
  confirmation: string
  expiresAt: string
  destructive?: boolean
  effects?: string[]
  image?: { id: string; name: string; version: string; sha256: string }
}

const props = defineProps<{
  burnin?: BurninView
  nodeName: string
  operational: boolean
  busy: boolean
  readOnly: boolean
}>()

const emit = defineEmits<{
  (e: 'updated', state: DemoState): void
  (e: 'error', message: string): void
}>()

const LEVEL_OPTIONS: Array<{ value: BurninLevel; label: string; estimate: string }> = [
  { value: 0, label: 'Level 0：手動模式（主控台登入）', estimate: '開機約 10 分鐘，之後由你操作' },
  { value: 1, label: 'Level 1（20 分）', estimate: '20 分' },
  { value: 2, label: 'Level 2（45 分）', estimate: '45 分' },
  { value: 3, label: 'Level 3（2.5 小時）', estimate: '2.5 小時' },
  { value: 4, label: 'Level 4（6 小時）', estimate: '6 小時' },
]

const CHECKPOINT_LABELS: Record<string, string> = {
  booted: '跑測映像已開機',
  baseline: '已取得跑測前 GPU 基準',
  diag_running: 'DCGM 診斷執行中',
  completed: '跑測已完成',
  failed: '跑測中止',
}

const VERDICT_META: Record<string, { type: 'success' | 'warning' | 'danger' | 'info'; label: string }> = {
  pass: { type: 'success', label: '通過' },
  warn: { type: 'warning', label: '警告' },
  fail: { type: 'danger', label: '不通過' },
  incomplete: { type: 'info', label: '未完成' },
}

const REASON_LABELS: Record<string, string> = {
  GPU_COUNT_MISMATCH: 'GPU 數量與盤點不符',
  GPU_SERIAL_MISMATCH: 'GPU 序號與盤點不符',
  GPU_IDENTITY_MISMATCH: 'GPU 型號或 VBIOS 與盤點不符',
  DRIVER_MISMATCH: 'Driver 版本與映像紀錄不符',
  MIG_ENABLED: 'MIG 已啟用（跑測前應關閉）',
  PRE_EXISTING_ECC: '跑測前已有未修正 ECC 錯誤或待處理退役頁',
  ROW_REMAP_FAILURE: '記憶體列重映射失敗（Row Remap Failure）',
  NEW_UNCORRECTED_ECC: '跑測期間新增未修正 ECC 錯誤',
  PRE_EXISTING_XID: '跑測前已有 Xid 錯誤',
  NEW_XID: '跑測期間發生 Xid 錯誤',
  PCIE_DEGRADED: 'PCIe 連結速率或寬度降級，或新增未修正 AER 錯誤',
  DIAG_FAIL: 'DCGM 診斷測試失敗',
  DIAG_WARN: 'DCGM 診斷測試警告',
  BURNIN_ARGS_MISSING: '缺少跑測開機參數（cmdline）',
  DRIVER_LOAD_FAILED: 'NVIDIA 驅動載入失敗',
  DRIVER_NOT_OPEN_MODULE: '非 NVIDIA open kernel module 驅動',
  HOSTENGINE_START_FAILED: 'nv-hostengine 啟動失敗',
  DIAG_UNSUPPORTED: '此 GPU 不支援指定 DCGM 診斷',
  DIAG_TIMEOUT: 'DCGM 診斷逾時',
  DIAG_OUTPUT_UNPARSED: 'DCGM 輸出無法解析',
  IMAGE_HASH_MISMATCH: '跑測映像 SHA-256 雜湊不符',
  INTERNAL_ERROR: '跑測環境內部錯誤',
  BURNIN_REPORT_TIMEOUT: '等待跑測回報逾時',
  BURNIN_INTERFACE_POLICY_DENIED: 'Ironic 政策拒絕切換 deploy_interface',
  BURNIN_STEP_REJECTED: 'OpenStack 明確拒絕跑測步驟的寫入（未生效）',
  BURNIN_STEP_UNCERTAIN: '跑測步驟的寫入結果不明，請檢查後再決定是否結束跑測',
}

const STATIC_NOTES = [
  '會開機並以 ramdisk 載入唯讀跑測映像執行 DCGM 診斷。',
  '會暫時切換 deploy interface 為 ramdisk，並在結束後改回 direct。',
  '不寫磁碟、不清洗（不執行 clean steps）。',
  '不影響生命週期進度，也不改變「目前建議」。',
]
const MANUAL_HINT = '手動模式請到 KVM 主控台操作。已自動登入 root，可用 nvidia-smi、dcgmi、gpu-fryer <秒數>。完成後請按收尾關機還原。'
const showManualHint = computed(() => props.burnin?.running ? props.burnin.running.level === 0 : props.burnin?.latest?.level === 0)

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

function skippedLines(result: BurninResult): string[] {
  const byTest = new Map<string, { test: string; reason: string | null; indices: Set<number> }>()
  for (const { test, reason = null, gpu_index } of result.skipped) {
    const key = JSON.stringify([test, reason])
    let group = byTest.get(key)
    if (!group) {
      group = { test, reason, indices: new Set() }
      byTest.set(key, group)
    }
    if (gpu_index != null) group.indices.add(gpu_index)
  }

  // The same test/reason can be reported at both overall and per-GPU scope.
  // Keep the more informative per-GPU scope, then combine tests with equal coverage.
  const gpuIndices = new Set(result.gpus.map(gpu => gpu.index))
  const byCoverage = new Map<string, { tests: string[]; indices: number[]; reason: string | null }>()
  for (const { test, reason, indices } of byTest.values()) {
    const sorted = [...indices].sort((a, b) => a - b)
    const key = JSON.stringify([reason, sorted])
    const existing = byCoverage.get(key)
    if (existing) existing.tests.push(test)
    else byCoverage.set(key, { tests: [test], indices: sorted, reason })
  }
  const separator = locale.value === 'en' ? ', ' : '、'
  return [...byCoverage.values()].map(({ tests, indices, reason }) => {
    const all = indices.length > 0 && indices.length === gpuIndices.size && indices.every(index => gpuIndices.has(index))
    const scope = all ? tr('全部 {count} 張 GPU', { count: indices.length })
      : indices.length ? indices.map(index => `GPU #${index}`).join(separator) : tr('整體')
    const detail = tr(reason === 'not_supported' ? '不支援' : reason === 'skip' ? '已略過' : '已略過（原因未記錄）')
    return tr('{tests}：{scope} {detail}，不影響判定', { tests: tests.join(separator), scope, detail })
  })
}

function checkpointText(cp: string | null | undefined): string {
  if (!cp) return tr('等待跑測映像回報…')
  return CHECKPOINT_LABELS[cp] ? `${tr(CHECKPOINT_LABELS[cp])}（${cp}）` : cp
}

function verdictMeta(verdict: string | null | undefined, level?: BurninLevel) {
  if (level === 0) return { type: 'info' as const, label: tr('手動模式，無自動判定') }
  const m = verdict ? VERDICT_META[verdict] : undefined
  if (!m) return { type: 'info' as const, label: verdict || '—' }
  return { type: m.type, label: tr(m.label) }
}

function formatReason(code: string): string {
  const known = REASON_LABELS[code]
  return known ? `${tr(known)}（${code}）` : code
}

function levelEstimate(level: BurninLevel): string {
  const found = LEVEL_OPTIONS.find(o => o.value === level)
  return found ? tr(found.estimate) : String(level)
}

const configured = computed(() => Boolean(props.burnin?.configured))
const canStart = computed(() =>
  props.operational && !props.readOnly && !props.busy && configured.value && Boolean(props.burnin?.enabled),
)
const canFinish = computed(() =>
  props.operational && !props.readOnly && !props.busy && Boolean(props.burnin?.finishEnabled),
)
// PCIe AER counters increased during the run. Display only; never part of the verdict.
function aerText(aer?: { correctable: number | null; nonfatal: number | null; fatal: number | null; upstream_correctable: number | null } | null) {
  if (!aer || aer.correctable === null) return tr('未取得')
  const parts = [tr('可修正 +{n}', { n: aer.correctable })]
  if (aer.upstream_correctable) parts.push(tr('上游埠 +{n}', { n: aer.upstream_correctable }))
  if (aer.nonfatal) parts.push(tr('非致命 +{n}', { n: aer.nonfatal }))
  if (aer.fatal) parts.push(tr('致命 +{n}', { n: aer.fatal }))
  return parts.join(tr('，'))
}
const disabledReason = computed(() => {
  if (!configured.value) return tr('尚未設定跑測映像')
  if (!props.burnin?.enabled) {
    return props.burnin?.reason ? tr(props.burnin.reason) : tr('目前不可執行跑測')
  }
  return ''
})

/* ---------- dialog & prepare / execute ---------- */
const dialogOpen = ref(false)
const dialogAction = ref<BurninAction | 'hold_release'>('burnin')
const selectedLevel = ref<BurninLevel>(2)
const dialogNotes = computed(() => selectedLevel.value === 0
  ? ['會開機並以 ramdisk 載入手動跑測環境，不執行自動 DCGM 診斷；完成操作後請按收尾。', ...STATIC_NOTES.slice(1)]
  : STATIC_NOTES)
const frozenPlan = ref<PlanForDialog | null>(null)
const confirmWindow = ref(false)
const confirmCustomerDowntime = ref(false)
const confirmForceOff = ref(false)
const confirmPowerOnAfter = ref(true)
const confirmReleaseAcknowledged = ref(false)
const localBusy = ref(false)
const dialogError = ref('')
let requestSeq = 0

const anyBusy = computed(() => props.busy || localBusy.value)

function resetPlanState() {
  requestSeq++
  frozenPlan.value = null
  confirmWindow.value = false
  confirmCustomerDowntime.value = false
  confirmForceOff.value = false
  confirmPowerOnAfter.value = true
  confirmReleaseAcknowledged.value = false
  dialogError.value = ''
}

watch(selectedLevel, () => {
  if (dialogAction.value === 'burnin') {
    resetPlanState()
  }
}, { flush: 'sync' })

watch(() => props.nodeName, () => {
  dialogOpen.value = false
  resetPlanState()
}, { flush: 'sync' })

async function openStartDialog() {
  if (!canStart.value || anyBusy.value) return
  dialogAction.value = 'burnin'
  selectedLevel.value = 2
  resetPlanState()
  dialogOpen.value = true
}

async function openFinishDialog(fromRetry: boolean | unknown = false) {
  const isRetry = fromRetry === true
  if ((!isRetry && !canFinish.value) || anyBusy.value || !props.operational || props.readOnly) return
  dialogAction.value = 'burnin_finish'
  resetPlanState()
  dialogOpen.value = true
  await preparePlan()
}

async function openReleaseDialog() {
  if (!props.burnin?.releaseEnabled || anyBusy.value || !props.operational || props.readOnly) return
  dialogAction.value = 'hold_release'
  resetPlanState()
  dialogOpen.value = true
  await preparePlan()
}

async function preparePlan() {
  if (!props.operational || props.readOnly || anyBusy.value) return
  const action = dialogAction.value
  const level = selectedLevel.value
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const body = action === 'burnin' ? { action: 'burnin', level } : { action }
    const plan = await demoRequest<PlanForDialog>('/plans', 'POST', body)
    if (seq !== requestSeq || !dialogOpen.value || dialogAction.value !== action) return
    if (action === 'burnin' && 'level' in plan && plan.level !== selectedLevel.value) return
    frozenPlan.value = plan
    confirmWindow.value = false
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    localBusy.value = false
  }
}

const confirmReady = computed(() => {
  const plan = frozenPlan.value
  if (!plan || !props.operational || props.readOnly || anyBusy.value) return false
  if (plan.action !== dialogAction.value) return false
  if (plan.action === 'hold_release') {
    return confirmReleaseAcknowledged.value
  }
  if (plan.action === 'burnin' && 'level' in plan && plan.level !== selectedLevel.value) return false
  if (!confirmWindow.value) return false
  if (plan.action === 'burnin' && 'origin' in plan && plan.origin === 'active') {
    if (!confirmCustomerDowntime.value) return false
  }
  return true
})

function closeDialog() {
  if (localBusy.value) return
  dialogOpen.value = false
  resetPlanState()
}

async function submitExecute() {
  const plan = frozenPlan.value
  if (!plan || !confirmReady.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  localBusy.value = true
  dialogError.value = ''
  try {
    dialogOpen.value = false
    let body: Record<string, unknown>
    if (plan.action === 'hold_release') {
      body = {
        planId: plan.id,
        releaseAcknowledged: true,
        idempotencyKey: newIdempotencyKey(),
      }
    } else if ('origin' in plan && plan.origin === 'active') {
      if (plan.action === 'burnin') {
        body = {
          planId: plan.id,
          confirmation: plan.confirmation,
          exclusiveWindow: true,
          customerDowntime: true,
          ...(confirmForceOff.value ? { forceOffFallback: true } : {}),
          idempotencyKey: newIdempotencyKey(),
        }
      } else {
        // burnin_finish
        body = {
          planId: plan.id,
          confirmation: plan.confirmation,
          exclusiveWindow: true,
          powerOnAfter: confirmPowerOnAfter.value,
          idempotencyKey: newIdempotencyKey(),
        }
      }
    } else {
      // available / manageable
      body = {
        planId: plan.id,
        confirmation: plan.confirmation,
        exclusiveWindow: confirmWindow.value,
        overwriteDisks: false,
        idempotencyKey: newIdempotencyKey(),
      }
    }
    await demoRequest<{ jobId: string }>('/execute', 'POST', body)
    frozenPlan.value = null
    const next = await demoApi.state()
    emit('updated', next)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    emit('error', msg)
  } finally {
    localBusy.value = false
  }
}

function historyFullDetail(item: Pick<BurninResult, 'jobId' | 'verdict' | 'level' | 'finishedAt'> & Partial<BurninResult>): BurninResult | null {
  if (Array.isArray(item.gpus) && Array.isArray(item.reasons) && Array.isArray(item.skipped) && item.image && item.startedAt) {
    return item as BurninResult
  }
  if (props.burnin?.latest && props.burnin.latest.jobId === item.jobId) {
    return props.burnin.latest
  }
  return null
}
</script>

<template>
  <section class="burnin-panel" data-testid="burnin-panel">
    <div class="burnin-head">
      <div class="burnin-title-group">
        <h4 class="burnin-title">{{ tr('GPU 跑測') }}</h4>
        <el-tag v-if="!configured" type="info" size="small" effect="plain" data-testid="burnin-unconfigured-tag">
          {{ tr('尚未設定跑測映像') }}
        </el-tag>
        <el-tag v-else-if="burnin?.image" type="info" size="small" effect="plain" data-testid="burnin-image-tag">
          {{ burnin.image.name }} · {{ burnin.image.version }}
        </el-tag>
      </div>
      <div class="burnin-actions">
        <el-button
          v-if="!burnin?.restorePending && (burnin?.finishPending || burnin?.finishEnabled)"
          type="warning"
          size="small"
          data-testid="burnin-finish-button"
          :disabled="!canFinish || anyBusy"
          :title="!burnin?.finishEnabled && burnin?.finishReason ? tr(burnin.finishReason) : undefined"
          @click="openFinishDialog()"
        >
          {{ tr('結束跑測') }}
        </el-button>
        <el-button
          type="primary"
          size="small"
          data-testid="burnin-start-button"
          :disabled="!canStart || anyBusy"
          @click="openStartDialog"
        >
          {{ tr('開始跑測') }}
        </el-button>
      </div>
    </div>

    <p v-if="disabledReason" class="burnin-reason" data-testid="burnin-disabled-reason">
      {{ disabledReason }}
    </p>

    <!-- Restore pending alert (red) -->
    <el-alert
      v-if="burnin?.restorePending"
      class="burnin-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="burnin-restore-pending-alert"
      :title="tr('回到原系統未完成：{restoreReason}', { restoreReason: burnin.restoreReason ? tr(burnin.restoreReason) : tr('原因不明') })"
    >
      <div class="burnin-restore-actions" style="margin-top: 8px; display: flex; gap: 8px;">
        <el-button
          type="primary"
          size="small"
          data-testid="burnin-restore-retry"
          :disabled="anyBusy"
          @click="openFinishDialog(true)"
        >
          {{ tr('重新嘗試') }}
        </el-button>
        <el-button
          type="danger"
          plain
          size="small"
          data-testid="burnin-restore-release"
          :disabled="!burnin?.releaseEnabled || anyBusy"
          @click="openReleaseDialog"
        >
          {{ tr('放棄還原') }}
        </el-button>
      </div>
    </el-alert>

    <!-- Prominent warning when burnin has not finished cleaning up -->
    <el-alert
      v-if="!burnin?.restorePending && (burnin?.finishPending || burnin?.finishEnabled)"
      class="burnin-alert"
      type="warning"
      :closable="false"
      show-icon
      data-testid="burnin-unfinished-alert"
      :title="tr('跑測未收尾，機器仍在跑測映像中；生命週期步驟會被擋下')"
      :description="burnin.finishReason ? tr(burnin.finishReason) : ''"
    />

    <!-- Running status -->
    <div v-if="burnin?.running" class="burnin-running" data-testid="burnin-running">
      <div class="burnin-running-head">
        <el-tag type="warning" size="small" effect="dark">{{ tr('跑測進行中') }}</el-tag>
        <span>{{ tr('等級：Level {level}（預估 {estimate}）', { level: burnin.running.level, estimate: levelEstimate(burnin.running.level) }) }}</span>
      </div>
      <div class="burnin-running-meta">
        <span>{{ tr('目前進度：') }}<strong data-testid="burnin-checkpoint">{{ checkpointText(burnin.running.checkpoint) }}</strong></span>
        <span>{{ tr('開始時間：') }}{{ fmtTime(burnin.running.startedAt) }}</span>
        <span>{{ tr('預計截止：') }}{{ fmtTime(burnin.running.deadlineAt) }}</span>
      </div>
    </div>

    <el-alert
      v-if="showManualHint"
      class="burnin-alert"
      type="info"
      :closable="false"
      show-icon
      data-testid="burnin-manual-hint"
      :title="tr(MANUAL_HINT)"
    />

    <!-- Latest result -->
    <div v-if="burnin?.latest" class="burnin-result" data-testid="burnin-latest">
      <div class="burnin-result-head">
        <div class="burnin-result-verdict">
          <span class="burnin-section-label">{{ tr('最新跑測結果') }}</span>
          <el-tag :type="verdictMeta(burnin.latest.verdict, burnin.latest.level).type" effect="dark" data-testid="burnin-latest-verdict">
            {{ verdictMeta(burnin.latest.verdict, burnin.latest.level).label }}
          </el-tag>
          <span class="burnin-meta-inline">Level {{ burnin.latest.level }}</span>
        </div>
        <a
          v-if="burnin.latest.reportAvailable"
          class="burnin-download"
          data-testid="burnin-report-download"
          :href="`/demo-api/burnin/${burnin.latest.jobId}/report`"
          download="burnin-report.json"
        >
          {{ tr('下載報告 JSON') }}
        </a>
      </div>

      <div class="burnin-meta-grid">
        <span>{{ tr('跑測映像：') }}{{ burnin.latest.image.name }} ({{ burnin.latest.image.version }})</span>
        <span>{{ tr('開始：') }}{{ fmtTime(burnin.latest.startedAt) }}</span>
        <span>{{ tr('結束：') }}{{ fmtTime(burnin.latest.finishedAt) }}</span>
        <span>{{ tr('盤點基準：') }}<strong data-testid="burnin-latest-inventory">{{ fmtTime(burnin.latest.inventoryAt) }}</strong></span>
      </div>

      <div v-if="burnin.latest.reasons.length" class="burnin-reasons" data-testid="burnin-latest-reasons">
        <div class="burnin-sublabel">{{ tr('判定原因') }}</div>
        <ul class="burnin-reason-list">
          <li v-for="code in burnin.latest.reasons" :key="code">{{ formatReason(code) }}</li>
        </ul>
      </div>

      <div v-if="burnin.latest.gpus.length" class="burnin-gpus-wrap">
        <div class="burnin-sublabel">{{ tr('逐卡結果（{count} 張 GPU）', { count: burnin.latest.gpus.length }) }}</div>
        <el-table :data="burnin.latest.gpus" size="small" border class="burnin-gpu-table" data-testid="burnin-latest-gpus">
          <el-table-column prop="index" label="#" width="52" />
          <el-table-column label="PCI Bus ID" min-width="120">
            <template #default="{ row }"><span class="mono">{{ row.pci_bus_id }}</span></template>
          </el-table-column>
          <el-table-column :label="tr('序號')" min-width="130">
            <template #default="{ row }"><span class="mono">{{ row.serial ?? tr('未取得') }}</span></template>
          </el-table-column>
          <el-table-column :label="tr('判定')" width="96">
            <template #default="{ row }">
              <el-tag :type="verdictMeta(row.verdict, burnin.latest.level).type" size="small" effect="light">
                {{ verdictMeta(row.verdict, burnin.latest.level).label }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="PCIe AER" min-width="150">
            <template #default="{ row }"><span data-testid="burnin-gpu-aer">{{ aerText(row.aer) }}</span></template>
          </el-table-column>
          <el-table-column :label="tr('原因')" min-width="180">
            <template #default="{ row }">
              <span v-if="!row.reasons?.length">{{ tr('無') }}</span>
              <ul v-else class="burnin-inline-reasons">
                <li v-for="code in row.reasons" :key="code">{{ formatReason(code) }}</li>
              </ul>
            </template>
          </el-table-column>
        </el-table>
      </div>

      <div v-if="burnin.latest.skipped.length" class="burnin-skipped" data-testid="burnin-latest-skipped">
        <div class="burnin-sublabel">{{ tr('略過項目') }}</div>
        <ul class="burnin-skipped-list">
          <li v-for="(line, idx) in skippedLines(burnin.latest)" :key="idx">{{ line }}</li>
        </ul>
      </div>
    </div>

    <!-- History -->
    <details v-if="burnin?.history?.length" class="burnin-history" data-testid="burnin-history">
      <summary>{{ tr('過往跑測紀錄（{count} 筆）', { count: burnin.history.length }) }}</summary>
      <div class="burnin-history-list">
        <details
          v-for="item in burnin.history"
          :key="item.jobId"
          class="burnin-history-item"
          :data-testid="`burnin-history-item-${item.jobId}`"
        >
          <summary class="burnin-history-summary">
            <el-tag :type="verdictMeta(item.verdict, item.level).type" size="small" effect="light">
              {{ verdictMeta(item.verdict, item.level).label }}
            </el-tag>
            <span>Level {{ item.level }}</span>
            <span>{{ fmtTime(item.finishedAt) }}</span>
            <span class="mono burnin-history-id">{{ item.jobId }}</span>
          </summary>
          <div class="burnin-history-detail" data-testid="burnin-history-detail">
            <template v-if="historyFullDetail(item)">
              <div class="burnin-meta-grid">
                <span>{{ tr('跑測映像：') }}{{ historyFullDetail(item)!.image.name }} ({{ historyFullDetail(item)!.image.version }})</span>
                <span>{{ tr('開始：') }}{{ fmtTime(historyFullDetail(item)!.startedAt) }}</span>
                <span>{{ tr('結束：') }}{{ fmtTime(historyFullDetail(item)!.finishedAt) }}</span>
                <span>{{ tr('盤點基準：') }}{{ fmtTime(historyFullDetail(item)!.inventoryAt) }}</span>
              </div>
              <div v-if="historyFullDetail(item)!.reasons.length" class="burnin-reasons">
                <div class="burnin-sublabel">{{ tr('判定原因') }}</div>
                <ul class="burnin-reason-list">
                  <li v-for="code in historyFullDetail(item)!.reasons" :key="code">{{ formatReason(code) }}</li>
                </ul>
              </div>
              <div v-if="historyFullDetail(item)!.gpus.length" class="burnin-gpus-wrap">
                <el-table :data="historyFullDetail(item)!.gpus" size="small" border class="burnin-gpu-table">
                  <el-table-column prop="index" label="#" width="52" />
                  <el-table-column label="PCI Bus ID" min-width="120">
                    <template #default="{ row }"><span class="mono">{{ row.pci_bus_id }}</span></template>
                  </el-table-column>
                  <el-table-column :label="tr('序號')" min-width="130">
                    <template #default="{ row }"><span class="mono">{{ row.serial ?? tr('未取得') }}</span></template>
                  </el-table-column>
                  <el-table-column :label="tr('判定')" width="96">
                    <template #default="{ row }">
                      <el-tag :type="verdictMeta(row.verdict, item.level).type" size="small" effect="light">
                        {{ verdictMeta(row.verdict, item.level).label }}
                      </el-tag>
                    </template>
                  </el-table-column>
                  <el-table-column label="PCIe AER" min-width="150">
                    <template #default="{ row }"><span data-testid="burnin-gpu-aer">{{ aerText(row.aer) }}</span></template>
                  </el-table-column>
                  <el-table-column :label="tr('原因')" min-width="180">
                    <template #default="{ row }">
                      <span v-if="!row.reasons?.length">{{ tr('無') }}</span>
                      <ul v-else class="burnin-inline-reasons">
                        <li v-for="code in row.reasons" :key="code">{{ formatReason(code) }}</li>
                      </ul>
                    </template>
                  </el-table-column>
                </el-table>
              </div>
              <div v-if="historyFullDetail(item)!.skipped.length" class="burnin-skipped">
                <div class="burnin-sublabel">{{ tr('略過項目') }}</div>
                <ul class="burnin-skipped-list">
                  <li v-for="(line, idx) in skippedLines(historyFullDetail(item)!)" :key="idx">{{ line }}</li>
                </ul>
              </div>
              <a
                v-if="historyFullDetail(item)!.reportAvailable"
                class="burnin-download"
                :href="`/demo-api/burnin/${item.jobId}/report`"
                download="burnin-report.json"
              >
                {{ tr('下載報告 JSON') }}
              </a>
            </template>
            <template v-else>
              <div class="burnin-meta-grid">
                <span>{{ tr('工作 ID：') }}<span class="mono">{{ item.jobId }}</span></span>
                <span>{{ tr('判定：') }}{{ verdictMeta(item.verdict, item.level).label }}</span>
                <span>Level {{ item.level }}</span>
                <span>{{ tr('結束：') }}{{ fmtTime(item.finishedAt) }}</span>
              </div>
            </template>
          </div>
        </details>
      </div>
    </details>

    <!-- Burn-in Plan / Confirm Dialog -->
    <el-dialog
      v-model="dialogOpen"
      data-testid="burnin-dialog"
      :title="dialogAction === 'burnin' ? tr('GPU 跑測 · 執行計畫') : dialogAction === 'burnin_finish' ? tr('結束 GPU 跑測 · 收尾計畫') : tr('放棄還原 · 確認')"
      width="min(620px, 94vw)"
      :close-on-click-modal="false"
      @closed="() => { if (!dialogOpen) resetPlanState() }"
    >
      <p class="confirm-node">
        {{ tr('目標節點：') }}{{ nodeName }}
        <template v-if="frozenPlan">　·　{{ tr('計畫 ID：') }}<span class="mono">{{ frozenPlan.id }}</span></template>
      </p>

      <el-alert
        v-if="dialogError"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        :title="tr('操作未完成')"
        :description="dialogError"
      />

      <template v-if="dialogAction === 'burnin'">
        <div class="confirm-subhead">
          {{ tr(frozenPlan ? '跑測等級（更換等級會使此計畫失效，需重新產生）' : '選擇跑測等級（預估時間）') }}
        </div>
        <el-select
          v-model="selectedLevel"
          data-testid="burnin-level-select"
          style="width: 100%"
          :disabled="anyBusy"
        >
          <el-option
            v-for="opt in LEVEL_OPTIONS"
            :key="opt.value"
            :value="opt.value"
            :label="tr(opt.label)"
          />
        </el-select>

        <p v-if="selectedLevel === 0" data-testid="burnin-manual-dialog-hint">{{ tr(MANUAL_HINT) }}</p>

        <div class="confirm-subhead">{{ tr('跑測行為說明') }}</div>
        <ul class="effect-list" data-testid="burnin-static-notes">
          <li v-for="(note, i) in dialogNotes" :key="i">{{ tr(note) }}</li>
        </ul>
      </template>
      <template v-else-if="dialogAction === 'burnin_finish'">
        <p>{{ tr(burnin?.origin === 'active' ? '結束跑測並關機，接著回到原系統；是否開機由下方選項決定。' : '結束跑測並關機，機器回到跑測前的狀態。') }}</p>
      </template>
      <template v-else-if="dialogAction === 'hold_release'">
        <el-alert
          type="warning"
          :closable="false"
          :title="tr('原系統將不再還原，之後的步驟可能擦除磁碟。')"
          style="margin-bottom: 12px;"
        />
      </template>

      <template v-if="frozenPlan">
        <div v-if="frozenPlan.image" class="selected-image-detail" data-testid="burnin-plan-image">
          <strong>{{ tr('跑測映像：') }}{{ frozenPlan.image.name }}</strong> · {{ frozenPlan.image.version }}
        </div>
        <div v-if="frozenPlan.effects?.length" class="confirm-subhead">{{ tr('效果') }}</div>
        <ul v-if="frozenPlan.effects?.length" class="effect-list">
          <li v-for="(eff, i) in frozenPlan.effects" :key="i">{{ tr(eff) }}</li>
        </ul>

        <el-checkbox
          v-if="frozenPlan.action === 'burnin' && 'origin' in frozenPlan && frozenPlan.origin === 'active'"
          v-model="confirmCustomerDowntime"
          data-testid="burnin-confirm-downtime"
          class="confirm-check"
        >
          <span class="overwrite-label">{{ tr('我了解這台有系統在運作，跑測期間會關機，客戶無法使用') }}</span>
        </el-checkbox>

        <el-checkbox
          v-if="frozenPlan.action === 'burnin' && 'origin' in frozenPlan && frozenPlan.origin === 'active'"
          v-model="confirmForceOff"
          data-testid="burnin-confirm-force-off"
          class="confirm-check"
        >
          {{ tr('OS 未回應 ACPI 正常關機時改為強制關機') }}
        </el-checkbox>

        <el-checkbox
          v-if="frozenPlan.action === 'burnin_finish' && 'origin' in frozenPlan && frozenPlan.origin === 'active'"
          v-model="confirmPowerOnAfter"
          data-testid="burnin-finish-power-on"
          class="confirm-check"
        >
          {{ tr('結束後開機回原系統') }}
        </el-checkbox>

        <el-checkbox
          v-if="frozenPlan.action === 'hold_release'"
          v-model="confirmReleaseAcknowledged"
          data-testid="burnin-release-acknowledged"
          class="confirm-check"
        >
          <span class="overwrite-label">{{ tr('我了解原系統將不再還原，之後的步驟可能擦除磁碟') }}</span>
        </el-checkbox>

        <el-checkbox
          v-if="frozenPlan.action !== 'hold_release'"
          v-model="confirmWindow"
          data-testid="burnin-confirm-window"
          class="confirm-check"
        >
          {{ tr('我了解此操作在獨佔維護時段內執行，時段結束前會失效（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <p class="confirm-expiry">
          {{ tr('計畫到期時間：{time}；到期後需重新 prepare，不會自動重試。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </p>
      </template>
      <p v-else-if="dialogAction === 'burnin'" class="confirm-expiry">
        {{ tr('選定等級後按下「產生凍結執行計畫」；計畫產生後仍需勾選獨佔維護時段才會執行。') }}
      </p>

      <template #footer>
        <div class="dialog-foot">
          <el-button data-testid="burnin-cancel" :disabled="localBusy" @click="closeDialog">{{ tr('取消') }}</el-button>
          <el-button
            v-if="frozenPlan"
            data-testid="burnin-confirm-submit"
            type="primary"
            :disabled="!confirmReady"
            :loading="localBusy"
            @click="submitExecute"
          >
            {{ tr('執行') }}
          </el-button>
          <el-button
            v-else
            data-testid="burnin-prepare"
            type="primary"
            :disabled="anyBusy"
            :loading="localBusy"
            @click="preparePlan"
          >
            {{ tr('產生凍結執行計畫') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.burnin-panel {
  margin-top: 0;
}
.burnin-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.burnin-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.burnin-title {
  /* Same as the other card titles (.panel-head h3). */
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}
.burnin-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.burnin-actions .el-button + .el-button {
  margin-left: 0;
}
.burnin-reason {
  margin: 6px 0 0;
  font-size: 12.5px;
  color: var(--muted);
}
.burnin-alert {
  margin-top: 10px;
}
.burnin-running {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  font-size: 13px;
}
.burnin-running-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.burnin-running-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  color: var(--muted);
  font-size: 12.5px;
}
.burnin-running-meta strong {
  color: var(--ink);
}
.burnin-result {
  margin-top: 10px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
}
.burnin-result-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.burnin-result-verdict {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.burnin-section-label {
  font-weight: 700;
  font-size: 13.5px;
  color: var(--navy-900);
}
.burnin-meta-inline {
  font-size: 12.5px;
  color: var(--muted);
}
.burnin-download {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--teal-700);
  text-decoration: none;
}
.burnin-download:hover {
  text-decoration: underline;
}
.burnin-meta-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 8px;
  overflow-wrap: anywhere;
}
.burnin-meta-grid strong {
  color: var(--ink);
}
.burnin-sublabel {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
  margin: 8px 0 4px;
}
.burnin-reason-list,
.burnin-skipped-list,
.burnin-inline-reasons {
  margin: 0;
  padding-left: 18px;
  font-size: 12.5px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.burnin-inline-reasons {
  padding-left: 14px;
}
.burnin-gpus-wrap {
  margin-top: 8px;
  overflow-x: auto;
}
.burnin-gpu-table {
  width: 100%;
}
.burnin-history {
  margin-top: 10px;
  font-size: 13px;
}
.burnin-history > summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--navy-900);
}
.burnin-history-list {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.burnin-history-item {
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 6px 10px;
  background: var(--card);
}
.burnin-history-summary {
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
}
.burnin-history-id {
  color: var(--muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.burnin-history-detail {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
</style>
