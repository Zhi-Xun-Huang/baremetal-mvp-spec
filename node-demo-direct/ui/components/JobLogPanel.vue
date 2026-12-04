<script setup lang="ts">
// Read-only job log/progress for the selected machine. Shared by the flow and
// KVM tabs so both show the same latest job; it never triggers any action.
import { computed } from 'vue'
import { tr, locale } from '../i18n'
import { getJobResultHelp } from '../erase-reason-help'
import type { Job } from '../../contracts/demo-api'

const props = withDefaults(defineProps<{ job: Job | null; osAccepted: boolean; compact?: boolean; embedded?: boolean; emptyText?: string }>(),
  { compact: false, embedded: false, emptyText: '' })

const JOB_TAG: Record<Job['status'], { type: 'success' | 'warning' | 'danger' | 'info', label: string }> = {
  queued: { type: 'warning', label: '已保存待執行' },
  running: { type: 'warning', label: '進行中' },
  completed: { type: 'success', label: '已完成' },
  failed: { type: 'danger', label: '失敗' },
  pending: { type: 'info', label: '排程中' },
  ready: { type: 'info', label: '準備中' },
  unknown: { type: 'info', label: '未知' },
  blocked: { type: 'warning', label: '受阻' },
}

function fmtTime(value: string | null): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', { timeZone: 'Asia/Taipei', hour12: false }) + ' (UTC+8)'
}

const events = computed(() => (props.job ? [...props.job.events].reverse() : []))
const deploymentBootPending = computed(() => props.job?.action === 'deploy' && props.job.status === 'completed' && !props.osAccepted)
const resultHelp = computed(() => getJobResultHelp(props.job?.result, props.job?.status))
const resultDescription = computed(() =>
  resultHelp.value ? `${tr(resultHelp.value.summaryKey)} — ${tr(resultHelp.value.hintKey)}` : undefined,
)
</script>

<template>
  <section v-if="job" :class="{ 'panel-card': !embedded, 'job-log-compact': compact, 'job-log-embedded': embedded }" data-testid="job-log-panel">
    <div class="panel-head">
      <h3 v-if="!embedded">{{ tr('工作日誌') }}</h3>
      <el-tag :type="deploymentBootPending ? 'warning' : JOB_TAG[job.status].type" size="small">{{ deploymentBootPending ? tr('待開機驗收') : tr(JOB_TAG[job.status].label) }}</el-tag>
    </div>
    <div class="job-meta">
      <span v-if="compact">{{ tr(job.title) }}</span>
      <span>{{ tr('工作 ID：') }}<strong class="mono">{{ job.id }}</strong></span>
      <span>{{ tr('建立：{time}', { time: fmtTime(job.createdAt) }) }}</span>
      <span>{{ tr('結束：{time}', { time: job.finishedAt ? fmtTime(job.finishedAt) : tr('進行中') }) }}</span>
    </div>
    <!-- No fabricated percent for running jobs: the log below is the live signal. -->
    <el-progress
      v-if="job.status === 'completed' || job.status === 'failed'"
      class="job-progress"
      :percentage="100"
      :status="job.status === 'failed' ? 'exception' : deploymentBootPending ? undefined : 'success'"
      :color="deploymentBootPending ? '#e6a23c' : undefined"
      :stroke-width="10"
    />
    <el-progress
      v-else-if="job.status === 'running'"
      class="job-progress"
      :percentage="100"
      :indeterminate="true"
      :show-text="false"
      :duration="3"
      status="warning"
      :stroke-width="10"
    />
    <el-alert
      v-if="deploymentBootPending"
      data-testid="deployment-boot-pending"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('Ironic 部署流程已完成，尚未確認 OS 開機')"
      :description="tr('請透過 KVM／OS 核對能否開機、是否使用指定系統碟，以及 RAID 狀態；完成交付驗收後才算驗收通過。')"
    />
    <div class="job-log">
      <div v-for="(event, i) in events" :key="i" class="job-log-line">
        <span class="job-log-time">{{ fmtTime(event.at) }}</span
        ><span :class="`kind-${event.kind}`">{{ event.message }}</span>
      </div>
      <div v-if="!job.events.length" class="job-log-line kind-info">{{ tr('尚無事件，等待回報…') }}</div>
    </div>
    <el-alert
      v-if="job.result"
      class="job-result"
      :type="job.status === 'failed' ? 'error' : 'info'"
      :closable="false"
      show-icon
      :title="tr('結果：{result}', { result: job.result })"
      :description="resultDescription"
    />
  </section>
  <section v-else-if="emptyText" :class="{ 'panel-card': !embedded }" data-testid="job-log-empty">
    <div v-if="!embedded" class="panel-head"><h3>{{ tr('工作日誌') }}</h3></div>
    <p class="job-log-empty">{{ tr(emptyText) }}</p>
  </section>
</template>

<style scoped>
.job-log-compact .job-log { max-height: 440px; }
.job-log-embedded .panel-head { margin-bottom: 8px; }
.job-log-embedded .job-log { max-height: none; overflow: visible; }
.job-log-empty { margin: 0; font-size: 12.5px; color: var(--muted); }
</style>
