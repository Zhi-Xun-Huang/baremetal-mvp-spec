<script setup lang="ts">
// Presentational flow panel owned by UBI-A. Receives API-derived state only;
// every button is disabled while a mutating request is in flight.
import { computed, ref } from 'vue'
import type { ActionId, Stage, Job, Evidence, OfflineRemovalView } from '../../contracts/demo-api'
import { tr, locale } from '../i18n'
import { offlineRemovalReasonText } from '../api/offline-removal'
import JobLogPanel from './JobLogPanel.vue'

// Stages without a batch counterpart stay single-node only (T200 §3.2 / Q-B).
const SINGLE_ONLY_STAGES = new Set<ActionId>(['enroll', 'decommission'])
// Auto-deploy owns steps 2–6 after the disk prerequisites are met.
const AUTO_MANAGED_STAGES = new Set<ActionId>(['prepare', 'inspect', 'erase', 'ready', 'deploy'])
const PREREQ_STAGES = new Set<ActionId>(['prepare', 'inspect'])

const props = withDefaults(
  defineProps<{
    stages: Stage[]
    activeJob: Job | null
    evidence: Evidence[]
    busy: boolean
    raidEnabled: boolean
    raidReason: string
    // A new machine's disk approval, which opens step 4; it is the next step once eligible.
    approval?: { required: boolean; eligible: boolean } | null
    // D2: selected operation targets count (<= 1 stays single-node; >= 2 routes to batch dialogs).
    targetCount?: number
    // D2: per-stage batch capability flags when targetCount >= 2.
    batchCapabilities?: Partial<Record<ActionId, boolean>>
    approveBatchEnabled?: boolean
    ipBatchEnabled?: boolean
    cycleBatchEnabled?: boolean
    canStartCycle?: boolean
    cycleDecommissioned?: boolean
    cycleApplicable?: boolean
    batchBusy?: boolean
    // D3: briefly highlighted lifecycle stage after clicking a board "next step" button.
    highlightedStage?: ActionId | 'approve' | 'cycle' | null
    autoMode?: boolean
    autoDeployEnabled?: boolean
    needsPrereq?: boolean
    needsInspectionPrereq?: boolean
    // T206: offline force-remove entry on step 9 (shown only when flag enabled & offlineRemoval present).
    offlineRemovalEnabled?: boolean
    offlineRemoval?: OfflineRemovalView | null
    hardwareEnabled?: boolean
  }>(),
  {
    approval: null,
    targetCount: 1,
    batchCapabilities: () => ({}),
    approveBatchEnabled: false,
    ipBatchEnabled: false,
    cycleBatchEnabled: false,
    canStartCycle: false,
    cycleDecommissioned: false,
    cycleApplicable: true,
    batchBusy: false,
    highlightedStage: null,
    autoMode: false,
    autoDeployEnabled: false,
    needsPrereq: false,
    needsInspectionPrereq: false,
    offlineRemovalEnabled: false,
    offlineRemoval: null,
    hardwareEnabled: true,
  },
)

const emit = defineEmits<{
  (e: 'act', id: Stage['id']): void
  (e: 'approve'): void
  (e: 'offline-remove'): void
  (e: 'batch-action', id: 'batchAutoDeploy' | 'batchApprove' | 'batchIp' | 'batchCycle'): void
  (e: 'start-cycle'): void
}>()

const STATUS_TAG: Record<Stage['status'], { type: 'info' | 'success' | 'warning' | 'danger' | 'primary', label: string }> = {
  pending: { type: 'info', label: '待執行' },
  ready: { type: 'primary', label: '可執行' },
  running: { type: 'warning', label: '進行中' },
  completed: { type: 'success', label: '已完成' },
  failed: { type: 'danger', label: '失敗' },
  unknown: { type: 'info', label: '未知' },
  blocked: { type: 'warning', label: '受阻' },
}

const EVIDENCE_TAG: Record<Evidence['status'], { type: 'success' | 'warning' | 'info' | 'danger' | 'primary', label: string }> = {
  verified: { type: 'success', label: '已驗證' },
  partial: { type: 'warning', label: '部分' },
  pending: { type: 'info', label: '待確認' },
  // A completed job is an operation record, not proof the outcome was accepted.
  completed: { type: 'primary', label: '已完成' },
  failed: { type: 'danger', label: '失敗' },
  unknown: { type: 'warning', label: '結果未知' },
}
const EVIDENCE_PAGE = 8
const showAllEvidence = ref(false)
const visibleEvidence = computed(() => showAllEvidence.value ? props.evidence : props.evidence.slice(0, EVIDENCE_PAGE))

function fmtTime(value: string | null): string {
  if (!value) return '—'
  const tag = locale.value === 'en' ? 'en-US' : 'zh-TW'
  return new Date(value).toLocaleString(tag, { timeZone: 'Asia/Taipei', hour12: false }) + ' (UTC+8)'
}

const osAccepted = computed(() => props.stages.some(stage => stage.id === 'accept' && stage.status === 'completed'))
type ExtendedStage = Stage & { earlyRecycle?: boolean }
function isEarlyRecycle(stage: Stage): boolean {
  return stage.id === 'recycle' && (stage as ExtendedStage).earlyRecycle === true
}
function stageTag(stage: Stage) {
  if (stage.id === 'deploy' && stage.status === 'completed' && !osAccepted.value)
    return { type: 'warning' as const, label: tr('待開機驗收') }
  const tag = STATUS_TAG[stage.status]
  return { type: tag.type, label: tr(tag.label) }
}

const isMultiTarget = computed(() => props.targetCount >= 2)
const effectiveAutoMode = computed(() => props.autoMode && props.autoDeployEnabled)
const showBatchApprove = computed(() => isMultiTarget.value && props.approveBatchEnabled
  && (!effectiveAutoMode.value || props.needsPrereq))
const showBatchIp = computed(() => isMultiTarget.value && props.ipBatchEnabled && !effectiveAutoMode.value)
const showBatchCycle = computed(() => isMultiTarget.value && props.cycleBatchEnabled)
const showSingleCycle = computed(() => !isMultiTarget.value && props.cycleApplicable && props.canStartCycle)
const cycleReason = computed(() => {
  if (isMultiTarget.value && !showBatchCycle.value) return tr('此步驟的批次功能未開啟')
  if (!isMultiTarget.value && !props.cycleApplicable) return ''
  if (showBatchCycle.value || showSingleCycle.value) return ''
  if (props.cycleDecommissioned) return tr('這台機器已退出或正在退出，不能開始新一輪')
  return tr('需先完成第 8 步退役與回收入池')
})

function targetLabel(label: string) {
  return tr('{label}（{count} 台）', { label: tr(label), count: props.targetCount })
}

function needsRecovery(stage: Stage): boolean {
  return Boolean(stage.retryOf || stage.networkOnly || stage.status === 'failed' || stage.status === 'unknown')
}

function isAutoManagedStage(stage: Stage): boolean {
  const needsPrereq = isMultiTarget.value ? props.needsInspectionPrereq : props.needsPrereq
  return effectiveAutoMode.value && AUTO_MANAGED_STAGES.has(stage.id) && !needsRecovery(stage)
    && !(needsPrereq && PREREQ_STAGES.has(stage.id))
    && !(stage.id === 'inspect' && showBatchApprove.value)
}

function stageHighlighted(stage: Stage): boolean {
  return props.highlightedStage === stage.id
    || (stage.id === 'inspect' && props.highlightedStage === 'approve' && !showBatchApprove.value && !props.approval?.required)
}

const visibleStages = computed(() =>
  props.stages
    .map((stage, index) => ({ stage, order: index + 1 }))
    .filter(({ stage }) => !isAutoManagedStage(stage)),
)
const gridEntries = computed(() => {
  const entries: Array<{ key: ActionId | 'auto-deploy'; stage: Stage | null; order: number }> =
    visibleStages.value.map(entry => ({ ...entry, key: entry.stage.id }))
  if (effectiveAutoMode.value) {
    const firstLaterStage = visibleStages.value.findIndex(({ stage }) =>
      stage.id !== 'enroll' && !AUTO_MANAGED_STAGES.has(stage.id))
    entries.splice(firstLaterStage < 0 ? entries.length : firstLaterStage, 0,
      { key: 'auto-deploy', stage: null, order: 0 })
  }
  return entries
})
const autoStatus = computed(() => {
  const stages = props.stages.filter(({ id }) => AUTO_MANAGED_STAGES.has(id))
  if (stages.some(({ status }) => status === 'running')) return 'running'
  if (stages.length === AUTO_MANAGED_STAGES.size && stages.every(({ status }) => status === 'completed')) return 'completed'
  return 'ready'
})

function hasBatchVersion(id: ActionId): boolean {
  return !SINGLE_ONLY_STAGES.has(id)
}

function isBatchCapEnabled(id: ActionId): boolean {
  return hasBatchVersion(id) && props.batchCapabilities[id] === true
}

function baseStageLabel(stage: Stage): string {
  return isEarlyRecycle(stage) ? tr('中止本輪並回收') : tr(stage.buttonLabel)
}

function stageButtonLabel(stage: Stage): string {
  const base = baseStageLabel(stage)
  if (!isMultiTarget.value || !hasBatchVersion(stage.id)) return base
  return tr('{label}（{count} 台）', { label: base, count: props.targetCount })
}

function stageButtonDisabled(stage: Stage): boolean {
  if (isMultiTarget.value) {
    if (!hasBatchVersion(stage.id)) return true
    if (!isBatchCapEnabled(stage.id)) return true
    if (requiresSingleRecovery(stage)) return true
    return props.batchBusy
  }
  return !stage.enabled || props.busy || stage.status === 'running'
}

function stageMuted(stage: Stage): boolean {
  if (stage.id === 'decommission' && showOfflineRemovalEntry.value && !offlineRemoveDisabled.value) {
    return false
  }
  if (isMultiTarget.value) {
    return !isBatchCapEnabled(stage.id) || requiresSingleRecovery(stage)
  }
  return !stage.enabled && stage.status !== 'running'
}

function stageBatchNote(stage: Stage): string {
  if (!isMultiTarget.value) return ''
  if (!hasBatchVersion(stage.id)) {
    return tr('此步驟一次只能操作一台，請只勾選一台')
  }
  if (requiresSingleRecovery(stage)) {
    return tr('此步驟一次只能操作一台，請只勾選一台')
  }
  if (!isBatchCapEnabled(stage.id)) {
    return tr('此步驟的批次功能未開啟')
  }
  return ''
}

function requiresSingleRecovery(stage: Stage): boolean {
  return effectiveAutoMode.value && AUTO_MANAGED_STAGES.has(stage.id) && needsRecovery(stage)
}

const approveButtonLabel = computed(() => {
  const base = tr('核定磁碟並開放第 4 步')
  return isMultiTarget.value
    ? tr('{label}（{count} 台）', { label: base, count: props.targetCount })
    : base
})

const approveButtonDisabled = computed(() => {
  if (isMultiTarget.value) {
    return !props.approveBatchEnabled || props.batchBusy
  }
  return props.busy
})

const showOfflineRemovalEntry = computed(() =>
  props.offlineRemovalEnabled && Boolean(props.offlineRemoval),
)

const offlineRemoveDisabled = computed(() =>
  !props.hardwareEnabled
  || isMultiTarget.value
  || !props.offlineRemoval?.available
  || props.busy,
)

const offlineRemoveReason = computed(() => {
  if (!showOfflineRemovalEntry.value) return ''
  if (isMultiTarget.value) return tr('離線強制退出一次只能處理一台')
  if (!props.hardwareEnabled) return tr('操作服務尚未啟用')
  if (props.offlineRemoval && !props.offlineRemoval.available) {
    return offlineRemovalReasonText(props.offlineRemoval.reason, tr)
  }
  return ''
})

// The one honest "next step": first stage that can actually be acted on, or an
// explicit blocked/failed explanation. No fake progress claims.
const isRunning = computed(() => props.activeJob?.status === 'running' || props.activeJob?.status === 'queued')
const autoRecoveryStage = computed(() => {
  if (!effectiveAutoMode.value || isRunning.value) return null
  const stages = props.stages.filter(s => AUTO_MANAGED_STAGES.has(s.id) && needsRecovery(s))
  return stages.find(s => s.enabled) ?? stages[0] ?? null
})
const approvalNext = computed(() => !autoRecoveryStage.value && (
  isMultiTarget.value
    ? !!props.approval?.required
    : (!isRunning.value && !!props.approval?.required && !!props.approval.eligible)
))
// Leaving (stage 9) and early cycle-abort recycle (stage 8 with earlyRecycle) are the
// operator's own decision, never the suggested next step, except when retrying an unresolved job.
const nextStage = computed(() => {
  if (isRunning.value || approvalNext.value) return null
  if (autoRecoveryStage.value) return autoRecoveryStage.value
  return props.stages.find((s) =>
    s.enabled
    && (s.id !== 'decommission' || !!s.retryOf)
    && !(isEarlyRecycle(s) && !s.retryOf)
    && (s.status === 'ready' || s.status === 'pending' || !!s.retryOf),
  ) ?? null
})
const nextHint = computed(() => {
  if (isRunning.value) return tr('工作進行中：{title}。完成後會自動更新狀態，請勿重複送出。', { title: tr(props.activeJob?.title ?? '') })
  if (autoRecoveryStage.value) {
    const stage = autoRecoveryStage.value
    return stageBatchNote(stage) || tr(stage.reason || stage.description)
  }
  const blocked = props.stages.find((s) => s.status === 'blocked' || s.status === 'failed')
  if (blocked) return tr('目前受阻：{title} — {reason}', { title: tr(blocked.title), reason: tr(blocked.reason) })
  if (approvalNext.value) return tr('本次盤點已完成；請核對磁碟清單並核定，才會開放第 4 步擦除與 OS 儲存配置。')
  if (nextStage.value && isAutoManagedStage(nextStage.value)) return tr('全自動模式下此步驟由「自動部署」卡片執行。要單獨執行請切換到「逐步」。')
  if (effectiveAutoMode.value && props.needsPrereq && nextStage.value && PREREQ_STAGES.has(nextStage.value.id)) {
    return isMultiTarget.value
      ? tr('所選機器中有尚未盤點或未核定磁碟的目標，自動部署前請先完成盤點與 3b 核定。')
      : tr('這台機器還沒有核定磁碟，自動部署前請先完成盤點與 3b 核定。')
  }
  return tr('依序完成入庫 → 準備 → 檢測 → 抹除 → 就緒 → 部署 → 驗收；每個步驟都需人工確認後才送出。')
})
const nextLabel = computed(() =>
  nextStage.value
    ? stageButtonLabel(nextStage.value)
    : tr('暫無可執行動作'),
)
const nextDestructive = computed(() =>
  Boolean(nextStage.value && (nextStage.value.destructive || isEarlyRecycle(nextStage.value))),
)
const nextStageDisabled = computed(() => !nextStage.value || stageButtonDisabled(nextStage.value))
</script>

<template>
  <div>
    <!-- Next big action -->
    <section v-if="isRunning" class="running-banner">
      <el-alert type="warning" :closable="false" show-icon>
        <template #title>
          {{ tr('工作進行中（{title}）。狀態每 5 秒自動查詢；請勿重複送出或重新整理重放操作。', { title: tr(activeJob?.title ?? '') }) }}
        </template>
      </el-alert>
    </section>

    <section class="next-action" data-testid="next-action">
      <div>
        <div class="next-action-eyebrow">{{ tr('目前建議') }}</div>
        <div class="next-action-title">
          {{ isRunning ? tr('進行中：{title}', { title: tr(activeJob?.title ?? '') }) : approvalNext ? tr('下一步：核定此機器的磁碟') : nextStage ? tr('下一步：{title}', { title: tr(nextStage.title) }) : tr('暫無建議動作') }}
        </div>
        <div class="next-action-desc">{{ nextHint }}</div>
      </div>
      <div v-if="approvalNext" class="next-action-control">
        <el-button size="large" type="primary" :disabled="approveButtonDisabled" data-testid="next-action-approve" @click="emit('approve')">
          {{ approveButtonLabel }}
        </el-button>
        <span v-if="isMultiTarget && !approveBatchEnabled" class="stage-batch-note" data-testid="next-action-approve-note">
          {{ tr('此步驟的批次功能未開啟') }}
        </span>
      </div>
      <el-button
        v-else-if="nextStage && !isAutoManagedStage(nextStage)"
        size="large"
        :type="nextDestructive ? 'danger' : 'primary'"
        :disabled="nextStageDisabled"
        @click="emit('act', nextStage.id)"
      >
        {{ nextLabel }}
      </el-button>
    </section>

    <!-- Lifecycle stage cards -->
    <div class="stage-grid">
      <template v-for="{ stage, order, key } in gridEntries" :key="key">
      <div
        v-if="stage"
        class="stage-card"
        :class="{
          'is-active': stage.status === 'running' || (stage.enabled && stage.status === 'ready'),
          'is-done': stage.status === 'completed',
          'is-muted': stageMuted(stage),
          'is-highlighted': stageHighlighted(stage),
        }"
        :data-highlighted="stageHighlighted(stage) ? 'true' : undefined"
        :data-testid="`phase-${stage.id}`"
      >
        <div class="stage-head">
          <span class="stage-order">{{ order }}</span>
          <span class="stage-title">{{ tr(stage.title) }}</span>
          <el-tag
            v-if="isEarlyRecycle(stage)"
            type="warning"
            size="small"
            effect="light"
            round
            data-testid="early-recycle-tag"
          >
            {{ tr('中止本輪') }}
          </el-tag>
          <el-tag :type="stageTag(stage).type" size="small" effect="light" round>
            {{ stageTag(stage).label }}
          </el-tag>
        </div>
        <p class="stage-desc">{{ tr(stage.description) }}</p>
        <p class="stage-reason">{{ tr(stage.reason) }}</p>
        <div class="stage-actions">
          <span
            v-if="stageBatchNote(stage)"
            class="stage-batch-note"
            :data-testid="`phase-batch-note-${stage.id}`"
          >
            {{ stageBatchNote(stage) }}
          </span>
          <el-button
            size="small"
            :type="(stage.destructive || isEarlyRecycle(stage)) ? 'danger' : 'primary'"
            :disabled="stageButtonDisabled(stage)"
            :loading="!isMultiTarget && busy && stage.status === 'running'"
            @click="emit('act', stage.id)"
          >
            {{ stageButtonLabel(stage) }}
          </el-button>
          <el-button
            v-if="stage.id === 'inspect' && showBatchApprove"
            size="small"
            plain
            :class="{ 'is-highlighted': highlightedStage === 'approve' }"
            :data-highlighted="highlightedStage === 'approve' ? 'true' : undefined"
            data-testid="flow-batch-approve"
            :disabled="batchBusy"
            @click="emit('batch-action', 'batchApprove')"
          >
            {{ targetLabel('3b 磁碟核定') }}
          </el-button>
          <el-button
            v-if="stage.id === 'ready' && showBatchIp"
            size="small"
            plain
            data-testid="flow-batch-ip"
            :disabled="batchBusy"
            @click="emit('batch-action', 'batchIp')"
          >
            {{ targetLabel('設定部署 IP') }}
          </el-button>
        </div>
        <div
          v-if="stage.id === 'decommission' && showOfflineRemovalEntry"
          class="offline-removal-entry"
          data-testid="offline-remove-entry"
        >
          <el-button
            size="small"
            type="danger"
            plain
            data-testid="offline-remove-open"
            :disabled="offlineRemoveDisabled"
            @click="emit('offline-remove')"
          >
            {{ tr('離線強制退出') }}
          </el-button>
          <span
            v-if="offlineRemoveReason"
            class="stage-batch-note offline-remove-reason"
            data-testid="offline-remove-reason"
          >
            {{ offlineRemoveReason }}
          </span>
        </div>
      </div>
      <div
        v-else
        class="stage-card"
        :class="{ 'is-active': autoStatus === 'running', 'is-done': autoStatus === 'completed' }"
        data-testid="phase-auto-deploy"
      >
        <div class="stage-head">
          <span class="stage-order stage-order-range">2–6</span>
          <span class="stage-title">{{ tr('自動部署') }}</span>
          <el-tag :type="STATUS_TAG[autoStatus].type" size="small" effect="light" round>
            {{ tr(STATUS_TAG[autoStatus].label) }}
          </el-tag>
        </div>
        <p class="stage-desc">{{ tr('回收至可管理、盤點、擦除、設定部署 IP、網路準備到部署，一次確認後全自動完成。') }}</p>
        <p v-if="needsPrereq" class="stage-reason" data-testid="flow-auto-prereq-note">
          {{ isMultiTarget
            ? tr('所選機器中有尚未盤點或未核定磁碟的目標，自動部署前請先完成盤點與 3b 核定。')
            : tr('這台機器還沒有核定磁碟，自動部署前請先完成盤點與 3b 核定。') }}
        </p>
        <p v-else class="stage-batch-note" data-testid="flow-auto-mode-note">
          {{ tr('自動部署涵蓋第 2–6 步。需要個別處理的步驟會另外顯示。') }}
        </p>
        <div class="stage-actions">
          <el-button size="small" type="primary" data-testid="flow-run-all" :disabled="batchBusy" @click="emit('batch-action', 'batchAutoDeploy')">
            {{ targetLabel('自動部署') }}
          </el-button>
        </div>
      </div>
      </template>
      <div
        class="stage-card"
        :class="{ 'is-muted': !showBatchCycle && !showSingleCycle, 'is-highlighted': highlightedStage === 'cycle' }"
        :data-highlighted="highlightedStage === 'cycle' ? 'true' : undefined"
        data-testid="phase-cycle"
      >
        <div class="stage-head">
          <span class="stage-order" aria-hidden="true">↻</span>
          <span class="stage-title">{{ tr('開始新一輪') }}</span>
        </div>
        <p class="stage-desc">{{ tr('本輪已完成退役回收入池後，可以開始下一輪生命週期。') }}</p>
        <p v-if="cycleReason" class="stage-reason">{{ cycleReason }}</p>
        <div class="stage-actions">
          <el-button v-if="showBatchCycle" size="small" type="primary" data-testid="flow-batch-cycle" :disabled="batchBusy" @click="emit('batch-action', 'batchCycle')">
            {{ targetLabel('開始新一輪') }}
          </el-button>
          <el-button v-else-if="showSingleCycle" size="small" type="primary" data-testid="start-cycle" :disabled="busy" @click="emit('start-cycle')">
            {{ tr('開始新一輪生命週期') }}
          </el-button>
          <el-button v-else size="small" type="primary" disabled>{{ tr('開始新一輪') }}</el-button>
        </div>
      </div>
    </div>

    <!-- RAID future branch, never a selectable fake success -->
    <el-alert
      v-if="!raidEnabled"
      class="raid-note"
      type="info"
      :closable="false"
      show-icon
      :title="tr('儲存配置')"
      :description="tr(raidReason)"
    />

    <!-- Active / latest job log (shared with the KVM tab) -->
    <JobLogPanel :job="activeJob" :os-accepted="osAccepted" />

    <!-- Evidence timeline -->
    <section class="panel-card">
      <div class="panel-head">
        <h3>{{ tr('操作與驗證紀錄') }}</h3>
        <el-tag type="info" size="small" effect="plain">{{ tr('{count} 筆', { count: evidence.length }) }}</el-tag>
      </div>
      <template v-if="evidence.length">
      <el-timeline>
        <el-timeline-item
          v-for="item in visibleEvidence"
          :key="item.id"
          :timestamp="fmtTime(item.observedAt)"
          :type="item.kind === 'historical' ? undefined : EVIDENCE_TAG[item.status].type"
        >
          <div class="evidence-head">
            <span class="evidence-title">{{ item.title }}</span>
            <el-tag :type="EVIDENCE_TAG[item.status].type" size="small" effect="light">
              {{ tr(EVIDENCE_TAG[item.status].label) }}
            </el-tag>
            <el-tag v-if="item.kind === 'historical'" type="info" size="small" effect="plain">{{ tr('歷史匯入') }}</el-tag>
            <el-tag v-else-if="item.cycleNumber" type="info" size="small" effect="plain">{{ tr('第 {cycle} 輪', { cycle: item.cycleNumber }) }}</el-tag>
          </div>
          <p class="evidence-summary">{{ item.summary }}</p>
          <p class="evidence-source">{{ tr('來源：{source}', { source: item.source }) }}</p>
        </el-timeline-item>
      </el-timeline>
      <el-button v-if="evidence.length > EVIDENCE_PAGE" data-testid="evidence-toggle" link type="primary" @click="showAllEvidence = !showAllEvidence">
        {{ showAllEvidence ? tr('收合，只顯示最新 {count} 筆', { count: EVIDENCE_PAGE }) : tr('顯示全部 {count} 筆', { count: evidence.length }) }}
      </el-button>
      </template>
      <div v-else class="evidence-empty">{{ tr('尚無歷史證據。完成各階段後，證據會顯示於此時間軸。') }}</div>
    </section>
  </div>
</template>

<style scoped>
.next-action-control {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  max-width: 100%;
}
.stage-batch-note {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.4;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.stage-order-range {
  width: auto;
  min-width: 26px;
  padding-inline: 5px;
}
.stage-actions {
  align-items: center;
}
.stage-actions .el-button {
  max-width: 100%;
  white-space: normal;
  height: auto;
}
.stage-card.is-highlighted,
.stage-actions .el-button.is-highlighted {
  border-color: var(--el-color-primary, #465fff);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--el-color-primary, #465fff) 28%, transparent);
  transition: box-shadow 0.2s ease, border-color 0.2s ease;
}
.offline-removal-entry {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.offline-removal-entry .el-button {
  margin-left: 0;
  max-width: 100%;
  white-space: normal;
  height: auto;
}
.offline-remove-reason {
  flex: 1 1 180px;
}
</style>
