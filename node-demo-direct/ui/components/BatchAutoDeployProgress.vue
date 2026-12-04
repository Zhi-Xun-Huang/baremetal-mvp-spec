<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { tr, locale } from '../i18n'
import { batchStepTitle } from '../batch/labels'
import { fmtTime as fmtTimeShared } from '../batch/format'
import BatchProgressBoard from './BatchProgressBoard.vue'
import type {
  BatchAutoDeployStage,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchPreflightIssue,
  BatchRunStatus,
  DemoState,
} from '../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    chain: BatchAutoDeployStatus
    assets: DemoState['assets']
    batches?: BatchDeployBatch[]
    batchDispatchEnabled?: boolean
    hardwareEnabled?: boolean
    busy: boolean
    acceptEnabled?: boolean
  }>(),
  {
    batches: () => [],
    batchDispatchEnabled: false,
    hardwareEnabled: false,
    acceptEnabled: false,
  },
)

const emit = defineEmits<{
  (e: 'cancel', chainId: string): void
  (e: 'batch-updated', batch: BatchDeployBatch): void
  (e: 'select-node', nodeUuid: string): void
  (e: 'dismiss'): void
  (e: 'next-accept', nodeUuids: string[]): void
}>()

const ALL_STAGES: BatchAutoDeployStage[] = ['prepare', 'inspect', 'erase', 'reinspect', 'ip', 'ready', 'deploy']

const cancelling = ref(false)
const isTerminal = computed(() => ['completed', 'partial', 'stopped', 'cancelled'].includes(props.chain.phase))
const canCancel = computed(() => props.chain.phase === 'running')

const showAcceptanceNotice = computed(() =>
  props.chain.phase === 'completed'
  || (props.chain.phase === 'partial' && props.chain.members.some(m => m.stage === 'deploy' && m.status === 'succeeded')),
)

// S5 (Q4): only machines whose deploy stage succeeded carry over to acceptance.
const deployedUuids = computed(() =>
  props.chain.members.filter(m => m.stage === 'deploy' && m.status === 'succeeded').map(m => m.nodeUuid),
)

function machineName(nodeUuid: string): string {
  return props.assets.find(a => a.machine.id === nodeUuid)?.machine.name ?? nodeUuid
}

const fmtTime = (value: string | null | undefined) => fmtTimeShared(value, tr, () => locale.value)

function stageLabel(stage: BatchAutoDeployStage | null): string {
  switch (stage) {
    case 'prepare': return tr('回收至可管理')
    case 'inspect': return tr('盤點')
    case 'erase': return tr('擦除')
    case 'reinspect': return tr('重新盤點')
    case 'ip': return tr('設定 IP')
    case 'ready': return tr('網路準備')
    case 'deploy': return tr('部署')
    default: return '—'
  }
}

// Chain stage headings display plain localized stage names without lifecycle
// step numbers (T207b).
function stepHeading(stage: BatchAutoDeployStage): string {
  return batchStepTitle(stage, tr)
}

function phaseLabel(phase: BatchAutoDeployStatus['phase']): string {
  switch (phase) {
    case 'running': return tr('執行中')
    case 'completed': return tr('已全數完成')
    case 'partial': return tr('部分完成')
    case 'stopped': return tr('已停止')
    case 'cancelled': return tr('已取消')
    default: return phase
  }
}

function phaseTagType(phase: BatchAutoDeployStatus['phase']): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  switch (phase) {
    case 'running': return 'primary'
    case 'completed': return 'success'
    case 'partial': return 'warning'
    case 'stopped': return 'danger'
    case 'cancelled': return 'info'
    default: return 'info'
  }
}

function stepStatusLabel(status: 'started' | 'skipped' | BatchRunStatus | undefined): string {
  if (!status) return tr('尚未開始')
  switch (status) {
    case 'started': return tr('進行中')
    case 'skipped': return tr('已略過')
    case 'confirmed': return tr('已確認待派發')
    case 'dispatching': return tr('派發中')
    case 'draining': return tr('等待進行中完成')
    case 'paused_restart': return tr('服務重啟暫停（待核對）')
    case 'needs_reconciliation': return tr('待核對或收尾')
    case 'completed': return tr('已完成')
    case 'partial': return tr('部分完成')
    case 'cancelled': return tr('已取消')
    case 'closed_unresolved': return tr('已結案（轉單機核對）')
    default: return status
  }
}

function stepTagType(status: 'started' | 'skipped' | BatchRunStatus | undefined): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  if (!status) return 'info'
  switch (status) {
    case 'completed': return 'success'
    case 'started':
    case 'dispatching':
    case 'confirmed': return 'primary'
    case 'partial':
    case 'draining':
    case 'paused_restart': return 'warning'
    case 'needs_reconciliation':
    case 'closed_unresolved': return 'danger'
    case 'skipped':
    case 'cancelled': return 'info'
    default: return 'info'
  }
}

function memberStatusLabel(status: BatchMemberStatus | 'excluded'): string {
  switch (status) {
    case 'excluded': return tr('已退出')
    case 'succeeded': return tr('成功')
    case 'failed': return tr('失敗')
    case 'unknown': return tr('結果待核對')
    case 'running': return tr('進行中')
    case 'admitting': return tr('入場核對中')
    case 'pending': return tr('等待中')
    case 'blocked': return tr('已擋下')
    case 'cancelled': return tr('已取消')
    default: return status
  }
}

function memberStatusTagType(status: BatchMemberStatus | 'excluded'): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  switch (status) {
    case 'succeeded': return 'success'
    case 'failed':
    case 'blocked':
    case 'excluded': return 'danger'
    case 'unknown': return 'warning'
    case 'running':
    case 'admitting': return 'primary'
    default: return 'info'
  }
}

// Chain exclusions carry backend messages; render message-first as before
// (no label lookup — chain codes are all table-covered but this card never
// showed table labels, keep behavior unchanged).
function formatIssue(issue: BatchPreflightIssue): string {
  const msg = issue.message ? tr(issue.message) : ''
  return msg ? `${msg}（${issue.code}）` : issue.code
}

function stepFor(stage: BatchAutoDeployStage) {
  return props.chain.steps.find(s => s.stage === stage)
}

type TimelineVisualState = 'completed' | 'active' | 'skipped' | 'warning' | 'error' | 'cancelled' | 'pending'

function stepVisualState(stage: BatchAutoDeployStage): TimelineVisualState {
  const status = stepFor(stage)?.status
  if (!status) return 'pending'
  switch (status) {
    case 'completed':
      return 'completed'
    case 'started':
    case 'dispatching':
    case 'confirmed':
    case 'draining':
      return 'active'
    case 'skipped':
      return 'skipped'
    case 'partial':
    case 'paused_restart':
      return 'warning'
    case 'needs_reconciliation':
    case 'closed_unresolved':
      return 'error'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'pending'
  }
}

type ConnectorState = 'done' | 'active' | 'skipped' | 'error' | 'upcoming'

function connectorState(fromIdx: number, toIdx: number): ConnectorState {
  if (fromIdx < 0 || toIdx >= ALL_STAGES.length) return 'upcoming'
  const from = stepVisualState(ALL_STAGES[fromIdx]!)
  const to = stepVisualState(ALL_STAGES[toIdx]!)
  if (to === 'pending') return 'upcoming'
  if (from === 'skipped' || to === 'skipped') return 'skipped'
  if (from === 'error' || from === 'warning' || from === 'cancelled') return 'error'
  if (from === 'completed' && to === 'active') return 'active'
  if (from === 'completed') return 'done'
  return 'upcoming'
}

const expandedBatchId = ref('')

watch(() => props.chain.chainId, () => {
  expandedBatchId.value = ''
})

function resolveStepBatch(step: BatchAutoDeployStatus['steps'][number] | undefined): BatchDeployBatch | null {
  if (!step?.batchId) return null
  return props.batches.find(b => b.batchId === step.batchId) ?? step.batch ?? null
}

const expandedBatch = computed<BatchDeployBatch | null>(() => {
  if (!expandedBatchId.value) return null
  const step = props.chain.steps.find(s => s.batchId === expandedBatchId.value)
  return resolveStepBatch(step) ?? props.batches.find(b => b.batchId === expandedBatchId.value) ?? null
})

function toggleStepBoard(batchId: string) {
  expandedBatchId.value = expandedBatchId.value === batchId ? '' : batchId
}

async function onConfirmCancel() {
  try {
    await ElMessageBox.confirm(
      tr('確定要取消此全自動部署流程嗎？進行中的階段將停止新派發，且不會啟動後續階段。'),
      tr('取消全自動批次部署'),
      {
        confirmButtonText: tr('確定取消'),
        cancelButtonText: tr('返回'),
        type: 'warning',
      },
    )
    cancelling.value = true
    emit('cancel', props.chain.chainId)
  } catch {
    // User cancelled dialog
  } finally {
    cancelling.value = false
  }
}
</script>

<template>
  <section class="panel-card batch-chain-card" data-testid="batch-auto-deploy-chain">
    <div class="chain-head">
      <div class="chain-title-group">
        <h4>{{ tr('全自動批次部署進度') }}</h4>
        <span class="mono chain-id">ID: {{ chain.chainId }}</span>
        <el-tag
          :type="phaseTagType(chain.phase)"
          effect="dark"
          size="small"
          data-testid="batch-auto-deploy-phase"
        >
          {{ phaseLabel(chain.phase) }}
        </el-tag>
      </div>

      <div class="chain-actions">
        <el-button
          v-if="canCancel"
          data-testid="batch-auto-deploy-cancel"
          type="danger"
          size="small"
          plain
          :loading="cancelling || busy"
          @click="onConfirmCancel"
        >
          {{ tr('取消全自動部署') }}
        </el-button>
        <el-button
          v-if="isTerminal"
          data-testid="batch-auto-deploy-dismiss"
          size="small"
          plain
          @click="emit('dismiss')"
        >
          {{ tr('關閉進度卡') }}
        </el-button>
      </div>
    </div>

    <!-- Deadlines row -->
    <div class="chain-deadlines" data-testid="batch-auto-deploy-deadlines">
      <span>{{ tr('本段啟動期限：') }}<strong class="mono">{{ fmtTime(chain.stageDeadline) }}</strong></span>
      <span class="sep">·</span>
      <span>{{ tr('流程總期限：') }}<strong class="mono">{{ fmtTime(chain.deadline) }}</strong></span>
    </div>

    <!-- Stopped / Message alerts -->
    <el-alert
      v-if="chain.phase === 'stopped'"
      class="chain-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-auto-deploy-stopped-alert"
      :title="tr('全自動流程已停止。請在下方看板核對狀態後接續處理。')"
      :description="chain.message ? tr(chain.message) : (chain.reason || undefined)"
    />
    <el-alert
      v-else-if="chain.phase === 'cancelled'"
      class="chain-alert"
      type="info"
      :closable="false"
      show-icon
      :title="tr('此全自動部署流程已取消。')"
      :description="chain.message ? tr(chain.message) : undefined"
    />
    <el-alert
      v-else-if="chain.message"
      class="chain-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr(chain.message)"
    />

    <!-- Acceptance prompt after completion -->
    <el-alert
      v-if="showAcceptanceNotice"
      class="chain-alert"
      type="success"
      :closable="false"
      show-icon
      data-testid="batch-auto-deploy-acceptance-notice"
      :title="tr('部署完成的機器仍待人工驗收')"
    >
      <el-button
        v-if="acceptEnabled && deployedUuids.length"
        size="small"
        type="primary"
        data-testid="batch-auto-deploy-next-accept"
        :disabled="busy || !hardwareEnabled"
        @click="emit('next-accept', [...deployedUuids])"
      >
        {{ tr('下一步：批次驗收（帶入 {count} 台成功機器）', { count: deployedUuids.length }) }}
      </el-button>
    </el-alert>

    <ol
      class="auto-steps-timeline"
      data-testid="batch-auto-deploy-steps"
      :aria-label="tr('全自動批次部署進度')"
    >
      <li
        v-for="(stage, idx) in ALL_STAGES"
        :key="stage"
        class="timeline-step"
        :class="[
          `is-${stepVisualState(stage)}`,
          {
            'is-expanded': Boolean(stepFor(stage)?.batchId && expandedBatchId === stepFor(stage)?.batchId),
          },
        ]"
        :data-step-state="stepVisualState(stage)"
        :data-testid="`batch-auto-deploy-step-${stage}`"
      >
        <div class="timeline-track" aria-hidden="true">
          <span
            class="timeline-line is-prev"
            :class="[
              idx === 0 ? 'is-edge' : `is-conn-${connectorState(idx - 1, idx)}`,
            ]"
          />
          <span class="timeline-dot" :class="`is-${stepVisualState(stage)}`">
            <svg
              v-if="stepVisualState(stage) === 'completed'"
              class="timeline-icon"
              viewBox="0 0 16 16"
              fill="none"
            >
              <path
                d="M3.5 8.5L6.5 11.5L12.5 4.5"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span
              v-else-if="stepVisualState(stage) === 'active'"
              class="timeline-dot-core"
            />
            <svg
              v-else-if="stepVisualState(stage) === 'skipped'"
              class="timeline-icon"
              viewBox="0 0 16 16"
              fill="none"
            >
              <path
                d="M4.5 8H11.5"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              />
            </svg>
            <svg
              v-else-if="stepVisualState(stage) === 'error' || stepVisualState(stage) === 'warning'"
              class="timeline-icon"
              viewBox="0 0 16 16"
              fill="none"
            >
              <path
                d="M8 4.2V8.8"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              />
              <circle cx="8" cy="11.6" r="1.1" fill="currentColor" />
            </svg>
            <svg
              v-else-if="stepVisualState(stage) === 'cancelled'"
              class="timeline-icon"
              viewBox="0 0 16 16"
              fill="none"
            >
              <path
                d="M5 5L11 11M11 5L5 11"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              />
            </svg>
          </span>
          <span
            class="timeline-line is-next"
            :class="[
              idx === ALL_STAGES.length - 1 ? 'is-edge' : `is-conn-${connectorState(idx, idx + 1)}`,
            ]"
          />
        </div>
        <div class="timeline-content">
          <div class="stage-label">{{ stepHeading(stage) }}</div>
          <div class="stage-detail">
            <el-tag
              size="small"
              :type="stepTagType(stepFor(stage)?.status)"
              :effect="stepFor(stage) ? 'light' : 'plain'"
            >
              {{ stepStatusLabel(stepFor(stage)?.status) }}
            </el-tag>
            <el-button
              v-if="stepFor(stage)?.batchId && resolveStepBatch(stepFor(stage))"
              link
              type="primary"
              class="batch-link-btn"
              :data-testid="`batch-auto-deploy-step-toggle-${stage}`"
              :aria-expanded="expandedBatchId === stepFor(stage)!.batchId"
              @click="toggleStepBoard(stepFor(stage)!.batchId!)"
            >
              {{
                expandedBatchId === stepFor(stage)!.batchId
                  ? tr('收起看板（#{id}）', { id: stepFor(stage)!.batchId!.slice(0, 8) })
                  : tr('展開看板（#{id}）', { id: stepFor(stage)!.batchId!.slice(0, 8) })
              }}
            </el-button>
          </div>
        </div>
      </li>
    </ol>

    <div v-if="expandedBatch" class="embedded-step-board" data-testid="batch-auto-deploy-embedded-board">
      <BatchProgressBoard
        :batches="[expandedBatch]"
        :batch-dispatch-enabled="batchDispatchEnabled"
        :hardware-enabled="hardwareEnabled"
        :busy="busy"
        @updated="emit('batch-updated', $event)"
        @select-node="emit('select-node', $event)"
      />
    </div>

    <!-- Per-member Status List -->
    <div class="chain-members-wrap" data-testid="batch-auto-deploy-members">
      <div class="members-table-head">
        <span>{{ tr('機器與主機名稱') }}</span>
        <span>{{ tr('預期 IP') }}</span>
        <span>{{ tr('目前所在段') }}</span>
        <span>{{ tr('結果') }}</span>
        <span>{{ tr('退出原因') }}</span>
      </div>
      <div
        v-for="member in chain.members"
        :key="member.nodeUuid"
        class="member-row"
        :data-testid="`batch-auto-deploy-member-${member.nodeUuid}`"
      >
        <div class="member-col member-name-col">
          <el-button link type="primary" @click="emit('select-node', member.nodeUuid)">
            <strong>{{ machineName(member.nodeUuid) }}</strong>
          </el-button>
          <span class="mono uuid-text">({{ member.nodeUuid }})</span>
          <div class="member-hostname mono">{{ member.hostname }}</div>
          <el-tag v-if="member.prepareStatus === 'skipped'" size="small" type="info" effect="plain">
            {{ tr('回收至可管理已略過') }}
          </el-tag>
        </div>
        <div class="member-col mono">{{ member.expectedIp || '—' }}</div>
        <div class="member-col">
          <el-tag size="small" type="info" effect="plain">
            {{ stageLabel(member.stage) }}
          </el-tag>
        </div>
        <div class="member-col">
          <el-tag size="small" :type="memberStatusTagType(member.status)" effect="plain">
            {{ memberStatusLabel(member.status) }}
          </el-tag>
        </div>
        <div
          class="member-col member-reason-col"
          :class="{ 'has-reason': Boolean(member.exclusion) }"
          :data-testid="member.exclusion ? `batch-auto-deploy-member-exclusion-${member.nodeUuid}` : undefined"
        >
          <template v-if="member.exclusion">
            <span class="exclusion-stage">[{{ stageLabel(member.exclusion.stage) }}]</span>
            {{ formatIssue(member.exclusion) }}
          </template>
          <template v-else>—</template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.batch-chain-card {
  margin-bottom: 16px;
  background: var(--card);
  border: 1px solid var(--line);
}
.chain-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.chain-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.chain-title-group h4 {
  margin: 0;
  font-size: 15px;
}
.chain-id {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
}
.chain-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.chain-deadlines {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 12px;
  overflow-wrap: anywhere;
}
.chain-deadlines .sep {
  color: var(--muted);
}
.chain-alert {
  margin-bottom: 12px;
}
.auto-steps-timeline {
  list-style: none;
  margin: 0 0 16px;
  padding: 12px 4px 6px;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 0;
  align-items: stretch;
  border-radius: 10px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
}
.timeline-step {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.timeline-track {
  display: flex;
  align-items: center;
  width: 100%;
  height: 30px;
  margin-bottom: 6px;
}
.timeline-line {
  flex: 1 1 0;
  height: 0;
  border-top: 2px dashed var(--g300, #d0d5dd);
  transition: border-color 0.2s ease;
}
.timeline-line.is-edge {
  border-top-color: transparent;
  visibility: hidden;
}
.timeline-line.is-conn-done {
  border-top-style: solid;
  border-top-width: 3px;
  border-top-color: var(--ok-fg, #039855);
}
.timeline-line.is-conn-active {
  border-top-style: solid;
  border-top-width: 3px;
  border-top-color: var(--brand-500, #465fff);
}
.timeline-line.is-conn-skipped {
  border-top-style: dashed;
  border-top-width: 2px;
  border-top-color: var(--g400, #98a2b3);
}
.timeline-line.is-conn-error {
  border-top-style: solid;
  border-top-width: 3px;
  border-top-color: var(--err-fg, #d92d20);
}
.timeline-line.is-conn-upcoming {
  border-top-style: dashed;
  border-top-width: 2px;
  border-top-color: var(--line, #e4e7ec);
}
.timeline-dot {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  flex: 0 0 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--card);
  border: 2px solid var(--g300, #d0d5dd);
  color: var(--muted);
  position: relative;
  z-index: 1;
}
.timeline-dot.is-completed {
  background: var(--ok-fg, #039855);
  border-color: var(--ok-fg, #039855);
  color: #ffffff;
}
.timeline-dot.is-active {
  background: var(--brand-500, #465fff);
  border-color: var(--brand-500, #465fff);
  color: #ffffff;
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--brand-500, #465fff) 24%, transparent);
  animation: timeline-pulse 1.8s ease-in-out infinite;
}
.timeline-dot-core {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #ffffff;
}
.timeline-dot.is-skipped {
  background: var(--card);
  border: 2px dashed var(--g400, #98a2b3);
  color: var(--muted);
}
.timeline-dot.is-warning {
  background: var(--warn-fg, #dc6803);
  border-color: var(--warn-fg, #dc6803);
  color: #ffffff;
}
.timeline-dot.is-error {
  background: var(--err-fg, #d92d20);
  border-color: var(--err-fg, #d92d20);
  color: #ffffff;
}
:global(html[data-theme='dark'] .batch-chain-card .timeline-dot:is(.is-completed, .is-warning, .is-error)) {
  color: var(--card);
}
.timeline-dot.is-cancelled {
  background: var(--gray-bg, #f2f4f7);
  border-color: var(--g400, #98a2b3);
  color: var(--muted);
}
.timeline-dot.is-pending {
  background: var(--card);
  border: 2px solid var(--g300, #d0d5dd);
}
.timeline-icon {
  width: 14px;
  height: 14px;
  display: block;
}
@keyframes timeline-pulse {
  0%, 100% {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--brand-500, #465fff) 26%, transparent);
  }
  50% {
    box-shadow: 0 0 0 7px color-mix(in srgb, var(--brand-500, #465fff) 10%, transparent);
  }
}
@media (prefers-reduced-motion: reduce) {
  .timeline-dot.is-active {
    animation: none;
  }
}
.timeline-content {
  width: 100%;
  min-width: 0;
  padding: 4px 5px 6px;
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  border: 1px solid transparent;
  overflow-wrap: anywhere;
}
.timeline-step.is-active .timeline-content {
  background: var(--surface-tint);
  border-color: color-mix(in srgb, var(--brand-500, #465fff) 36%, transparent);
}
.timeline-step.is-skipped .timeline-content {
  opacity: 0.78;
}
.timeline-step.is-expanded .timeline-content {
  border-color: var(--el-color-primary, #465fff);
  box-shadow: 0 0 0 1px var(--el-color-primary, #465fff);
}
.embedded-step-board {
  margin-bottom: 14px;
}
.embedded-step-board :deep(.batch-board) {
  margin-bottom: 0;
}
.stage-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text, var(--navy-900));
  margin-bottom: 5px;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.stage-detail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  max-width: 100%;
}
.stage-detail :deep(.el-tag) {
  max-width: 100%;
  height: auto;
  white-space: normal;
  line-height: 1.3;
  padding: 2px 6px;
}
.batch-link-btn {
  padding: 0;
  height: auto;
  font-family: monospace;
  font-size: 11px;
  white-space: normal;
  text-align: center;
  word-break: break-all;
}
@media (max-width: 1180px) and (min-width: 900px) {
  .auto-steps-timeline {
    padding: 10px 2px 4px;
  }
  .timeline-content {
    padding: 3px 3px 5px;
  }
  .stage-label {
    font-size: 11.5px;
  }
  .stage-detail :deep(.el-tag) {
    font-size: 11px;
    padding: 1px 4px;
  }
}
@media (max-width: 899px) {
  .auto-steps-timeline {
    display: flex;
    flex-direction: column;
    padding: 8px 10px 4px;
  }
  .timeline-step {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr);
    column-gap: 10px;
    align-items: stretch;
  }
  .timeline-track {
    flex-direction: column;
    width: 28px;
    height: auto;
    margin-bottom: 0;
  }
  .timeline-line {
    width: 0;
    border-top: none;
    border-left: 2px dashed var(--g300, #d0d5dd);
  }
  .timeline-line.is-prev {
    flex: 0 0 6px;
  }
  .timeline-line.is-next {
    flex: 1 1 auto;
    min-height: 14px;
  }
  .timeline-line.is-edge {
    border-left-color: transparent;
  }
  .timeline-line.is-conn-done {
    border-left-style: solid;
    border-left-width: 3px;
    border-left-color: var(--ok-fg, #039855);
  }
  .timeline-line.is-conn-active {
    border-left-style: solid;
    border-left-width: 3px;
    border-left-color: var(--brand-500, #465fff);
  }
  .timeline-line.is-conn-skipped {
    border-left-style: dashed;
    border-left-width: 2px;
    border-left-color: var(--g400, #98a2b3);
  }
  .timeline-line.is-conn-error {
    border-left-style: solid;
    border-left-width: 3px;
    border-left-color: var(--err-fg, #d92d20);
  }
  .timeline-line.is-conn-upcoming {
    border-left-style: dashed;
    border-left-width: 2px;
    border-left-color: var(--line, #e4e7ec);
  }
  .timeline-dot {
    width: 24px;
    height: 24px;
    flex: 0 0 24px;
  }
  .timeline-content {
    align-items: flex-start;
    text-align: left;
    padding: 4px 8px 12px;
    margin-bottom: 2px;
  }
  .stage-detail {
    align-items: flex-start;
  }
  .batch-link-btn {
    text-align: left;
  }
}
.chain-members-wrap {
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
}
.members-table-head,
.member-row {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1.1fr) minmax(0, 1fr) minmax(0, 0.9fr) minmax(0, 2fr);
  gap: 8px;
  padding: 8px 12px;
  align-items: center;
}
.members-table-head {
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.member-row {
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}
.member-row:last-child {
  border-bottom: none;
}
.member-col {
  min-width: 0;
  overflow-wrap: anywhere;
}
.uuid-text {
  font-size: 11px;
  color: var(--muted);
  margin-left: 4px;
  word-break: break-all;
}
.member-hostname {
  font-size: 12px;
  color: var(--muted);
}
.member-reason-col.has-reason {
  color: var(--danger);
  font-size: 12.5px;
}
.exclusion-stage {
  font-weight: 600;
  margin-right: 4px;
}
@media (max-width: 640px) {
  .members-table-head {
    display: none;
  }
  .member-row {
    grid-template-columns: 1fr;
    gap: 6px;
    padding: 10px 12px;
  }
}
</style>
