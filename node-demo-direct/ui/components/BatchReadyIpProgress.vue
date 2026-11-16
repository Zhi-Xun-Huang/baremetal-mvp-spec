<script setup lang="ts">
import { computed, ref } from 'vue'
import { tr } from '../i18n'
import type { BatchMemberStatus, BatchReadyIpPhase, BatchReadyIpStatus, DemoState } from '../../contracts/demo-api'
import { ElMessageBox } from 'element-plus'

const props = defineProps<{
  chain: BatchReadyIpStatus
  assets: DemoState['assets']
  busy: boolean
}>()

const emit = defineEmits<{
  (e: 'cancel', chainId: string): void
  (e: 'select-batch', batchId: string): void
  (e: 'select-node', nodeUuid: string): void
  (e: 'dismiss'): void
}>()

const cancelling = ref(false)

const canCancel = computed(() =>
  ['ip_running', 'ip_done'].includes(props.chain.phase),
)

const isTerminal = computed(() =>
  ['completed', 'partial', 'stopped', 'cancelled'].includes(props.chain.phase),
)

function machineName(nodeUuid: string): string {
  const asset = props.assets.find(a => a.machine.id === nodeUuid)
  return asset?.machine.name ?? nodeUuid
}

function phaseLabel(phase: BatchReadyIpPhase): string {
  switch (phase) {
    case 'ip_running': return tr('第一段：設定部署 IP 進行中')
    case 'ip_done': return tr('第一段已完成，準備啟動第二段')
    case 'ready_running': return tr('第二段：網路準備進行中')
    case 'completed': return tr('已全數完成')
    case 'partial': return tr('部分完成')
    case 'stopped': return tr('已停止')
    case 'cancelled': return tr('已取消')
    default: return phase
  }
}

function phaseTagType(phase: BatchReadyIpPhase): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  switch (phase) {
    case 'completed': return 'success'
    case 'ip_running':
    case 'ready_running': return 'primary'
    case 'ip_done': return 'info'
    case 'partial': return 'warning'
    case 'stopped': return 'danger'
    case 'cancelled': return 'info'
    default: return 'info'
  }
}

function batchStatusTagType(status?: string | null): 'success' | 'warning' | 'danger' | 'info' {
  if (!status) return 'info'
  switch (status) {
    case 'completed': return 'success'
    case 'partial':
    case 'needs_reconciliation':
    case 'closed_unresolved': return 'danger'
    case 'dispatching':
    case 'draining':
    case 'paused_restart': return 'warning'
    default: return 'info'
  }
}

function statusTagType(status: BatchMemberStatus | 'unchanged' | null): 'success' | 'warning' | 'danger' | 'info' | '' {
  if (!status) return 'info'
  switch (status) {
    case 'succeeded': return 'success'
    case 'failed': return 'danger'
    case 'unknown': return 'warning'
    case 'running':
    case 'admitting': return ''
    case 'pending': return 'info'
    case 'unchanged': return 'info'
    case 'blocked': return 'danger'
    case 'cancelled': return 'info'
    default: return 'info'
  }
}

function statusLabel(status: BatchMemberStatus | 'unchanged' | null): string {
  if (!status) return '—'
  switch (status) {
    case 'unchanged': return tr('沿用原 IP')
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

function formatExclusion(member: BatchReadyIpStatus['members'][number]): string {
  if (member.exclusion) {
    const msg = member.exclusion.message ? tr(member.exclusion.message) : ''
    const code = member.exclusion.code ? `（${member.exclusion.code}）` : ''
    return msg ? `${msg}${code}` : (member.exclusion.code || '—')
  }
  if (member.ipStatus === 'failed') {
    return tr('第一段改 IP 失敗，未進入第二段')
  }
  if (member.ipStatus === 'blocked') {
    return tr('第一段已被擋下，未進入第二段')
  }
  if (member.ipStatus === 'unknown') {
    return tr('第一段結果待核對，第二段已停止')
  }
  if (props.chain.phase === 'stopped' && !member.readyStatus) {
    return tr('流程已停在第一段')
  }
  return '—'
}

async function onConfirmCancel() {
  try {
    await ElMessageBox.confirm(
      tr('確定要取消此組合批次嗎？取消後第一段將停止派發，且不會啟動第二段。'),
      tr('取消批次組合'),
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
  <section class="panel-card batch-chain-card" data-testid="batch-ready-ip-chain">
    <div class="chain-head">
      <div class="chain-title-group">
        <h4>{{ tr('批次網路準備（整合部署 IP）進度') }}</h4>
        <span class="mono chain-id">ID: {{ chain.chainId }}</span>
        <el-tag :type="phaseTagType(chain.phase)" effect="dark" size="small">
          {{ phaseLabel(chain.phase) }}
        </el-tag>
      </div>

      <div class="chain-actions">
        <el-button
          v-if="canCancel"
          data-testid="batch-ready-ip-cancel"
          type="danger"
          size="small"
          plain
          :loading="cancelling || busy"
          @click="onConfirmCancel"
        >
          {{ tr('取消組合批次') }}
        </el-button>
        <el-button
          v-if="isTerminal"
          size="small"
          plain
          @click="emit('dismiss')"
        >
          {{ tr('關閉進度卡') }}
        </el-button>
      </div>
    </div>

    <!-- Stopped alert -->
    <el-alert
      v-if="chain.phase === 'stopped'"
      class="chain-alert chain-stopped-alert"
      type="error"
      :closable="false"
      show-icon
      :title="tr('流程已停在第一段。請在下方看板核對後，重新開一次批次網路準備。')"
      :description="chain.message ? tr(chain.message) : undefined"
    />

    <!-- Cancelled alert -->
    <el-alert
      v-if="chain.phase === 'cancelled'"
      class="chain-alert chain-cancelled-alert"
      type="info"
      :closable="false"
      show-icon
      :title="tr('此組合批次已取消。')"
      :description="chain.message ? tr(chain.message) : undefined"
    />

    <!-- Sub-batches Phase Row -->
    <div class="chain-phases-row">
      <div class="chain-stage-box">
        <div class="stage-label">{{ tr('第一段：設定部署 IP') }}</div>
        <div class="stage-detail">
          <template v-if="chain.ipBatchId">
            <el-button
              link
              type="primary"
              class="batch-link-btn"
              @click="emit('select-batch', chain.ipBatchId!)"
            >
              {{ tr('批次 ID：{id}', { id: chain.ipBatchId }) }}
            </el-button>
            <el-tag size="small" :type="batchStatusTagType(chain.ip?.status)">
              {{ chain.ip?.status ?? tr('進行中') }}
            </el-tag>
          </template>
          <template v-else>
            <span class="subtle-text">{{ tr('未變更 IP（直接進入第二段）') }}</span>
          </template>
        </div>
      </div>

      <div class="chain-stage-arrow">➔</div>

      <div class="chain-stage-box">
        <div class="stage-label">{{ tr('第二段：網路準備') }}</div>
        <div class="stage-detail">
          <template v-if="chain.readyBatchId">
            <el-button
              link
              type="primary"
              class="batch-link-btn"
              @click="emit('select-batch', chain.readyBatchId!)"
            >
              {{ tr('批次 ID：{id}', { id: chain.readyBatchId }) }}
            </el-button>
            <el-tag size="small" :type="batchStatusTagType(chain.ready?.status)">
              {{ chain.ready?.status ?? tr('進行中') }}
            </el-tag>
          </template>
          <template v-else-if="chain.phase === 'ip_running'">
            <span class="subtle-text">{{ tr('等待第一段完成…') }}</span>
          </template>
          <template v-else-if="['stopped', 'cancelled'].includes(chain.phase)">
            <span class="subtle-text">{{ tr('未啟動') }}</span>
          </template>
          <template v-else>
            <span class="subtle-text">{{ tr('準備啟動中…') }}</span>
          </template>
        </div>
      </div>
    </div>

    <!-- Member table -->
    <div class="chain-members-table">
      <div class="table-header-row">
        <span class="col-name">{{ tr('機器名稱') }}</span>
        <span class="col-ip">{{ tr('預期 IP') }}</span>
        <span class="col-status">{{ tr('第一段結果') }}</span>
        <span class="col-status">{{ tr('第二段結果') }}</span>
        <span class="col-reason">{{ tr('未進入第二段的原因') }}</span>
      </div>

      <div
        v-for="member in chain.members"
        :key="member.nodeUuid"
        class="table-data-row"
      >
        <span class="col-name">
          <el-button link type="primary" @click="emit('select-node', member.nodeUuid)">
            <strong>{{ machineName(member.nodeUuid) }}</strong>
          </el-button>
          <span class="mono uuid-text">({{ member.nodeUuid }})</span>
        </span>
        <span class="col-ip mono">{{ member.expectedIp }}</span>
        <span class="col-status">
          <el-tag size="small" :type="statusTagType(member.ipStatus)" effect="plain">
            {{ statusLabel(member.ipStatus) }}
          </el-tag>
        </span>
        <span class="col-status">
          <el-tag size="small" :type="statusTagType(member.readyStatus)" effect="plain">
            {{ statusLabel(member.readyStatus) }}
          </el-tag>
        </span>
        <span class="col-reason" :class="{ 'has-reason': member.exclusion || member.ipStatus === 'failed' }">
          {{ formatExclusion(member) }}
        </span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.batch-chain-card {
  margin-bottom: 16px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.chain-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.chain-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.chain-title-group h4 {
  margin: 0;
  font-size: 15px;
}
.chain-id {
  font-size: 12px;
  color: var(--muted);
}
.chain-alert {
  margin-bottom: 12px;
}
.chain-phases-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}
.chain-stage-box {
  flex: 1;
  min-width: 240px;
  padding: 10px 12px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 6px;
}
.stage-label {
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
  margin-bottom: 4px;
}
.stage-detail {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-link-btn {
  padding: 0;
  font-family: monospace;
  font-size: 12.5px;
}
.chain-stage-arrow {
  color: var(--muted);
  font-size: 16px;
}
.subtle-text {
  font-size: 13px;
  color: var(--muted);
}
.chain-members-table {
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow-x: auto;
}
.table-header-row,
.table-data-row {
  display: grid;
  grid-template-columns: minmax(180px, 2fr) minmax(120px, 1.2fr) minmax(110px, 1fr) minmax(110px, 1fr) minmax(200px, 2fr);
  padding: 8px 12px;
  align-items: center;
  gap: 8px;
}
.table-header-row {
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.table-data-row {
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}
.table-data-row:last-child {
  border-bottom: none;
}
.uuid-text {
  font-size: 11px;
  color: var(--muted);
  margin-left: 4px;
  word-break: break-all;
}
.col-reason.has-reason {
  color: var(--danger);
  font-size: 12px;
}
</style>
