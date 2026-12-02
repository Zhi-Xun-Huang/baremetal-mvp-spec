<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { tr, locale } from '../i18n'
import { batchStepHeading } from '../batch/labels'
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

// Chain stage headings reuse the shared lifecycle step numbers (S1): prepare
// is step 2, inspect/reinspect step 3, erase 4, ready 5, deploy 6; ip is not
// a numbered lifecycle step.
function stepHeading(stage: BatchAutoDeployStage): string {
  return batchStepHeading(stage, tr)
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

    <div class="auto-steps-grid" data-testid="batch-auto-deploy-steps">
      <div
        v-for="stage in ALL_STAGES"
        :key="stage"
        class="auto-step-card"
        :class="{
          'is-active': stepFor(stage)?.status === 'started' || stepFor(stage)?.status === 'dispatching' || stepFor(stage)?.status === 'confirmed',
          'is-skipped': stepFor(stage)?.status === 'skipped',
          'is-expanded': Boolean(stepFor(stage)?.batchId && expandedBatchId === stepFor(stage)?.batchId),
        }"
        :data-testid="`batch-auto-deploy-step-${stage}`"
      >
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
    </div>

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
.auto-steps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
  margin-bottom: 14px;
}
.auto-step-card {
  min-width: 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  overflow-wrap: anywhere;
}
.auto-step-card.is-active {
  border-color: var(--teal-500);
  background: var(--surface-tint);
}
.auto-step-card.is-skipped {
  opacity: 0.78;
}
.auto-step-card.is-expanded {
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
  color: var(--navy-900);
  margin-bottom: 6px;
}
.stage-detail {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.batch-link-btn {
  padding: 0;
  height: auto;
  font-family: monospace;
  font-size: 11.5px;
  white-space: normal;
  text-align: left;
  word-break: break-all;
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
