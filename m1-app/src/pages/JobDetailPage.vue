<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { provider } from '../app/context'
import type { DeepReadonly, EventView, JobView, Result } from '../domain/models'
import JobTimeline from '../components/JobTimeline.vue'
import EvidencePanel from '../components/EvidencePanel.vue'

type Failure = Extract<Result<never>, { ok: false }>
const maxEventLoops = 100

const route = useRoute()
const router = useRouter()
const job = ref<DeepReadonly<JobView> | null>(null)
const events = ref<DeepReadonly<EventView>[]>([])
const status = ref<'loading' | 'ready' | 'error' | 'not-found'>('loading')
const failure = ref<Failure | null>(null)
const eventsTruncated = ref(false)
let disposed = false

const stateLabels: Record<JobView['job_state'], string> = {
  awaiting_approval: '等待批准（awaiting_approval）',
  queued: '已排入佇列（queued）',
  preflight: '預檢（preflight）',
  running: '執行中（running）',
  reconciling: '對帳中（reconciling）',
  awaiting_operator: '等待操作者（awaiting_operator）',
  blocked: '受阻（blocked）',
  succeeded: '成功（succeeded）',
  failed: '失敗（failed）',
  cancelled: '已取消（cancelled）',
}
const outcomeTexts: Record<JobView['outcome'], string> = {
  failed: 'failed（任務結果為失敗）',
  succeeded: 'succeeded（任務結果為成功）',
  unknown: 'unknown（無法確認結果；不得視為成功）',
}
const fenceTexts: Record<JobView['fence'], string> = {
  held: 'held：fence 保留中',
  quarantined: 'quarantined：隔離保留',
  released: 'released：已釋放（僅本筆合成紀錄）',
}

// events mutate per-page; timeline needs a plain array copy (readonly records stay untouched).
function timelineEvents(): Array<DeepReadonly<EventView>> {
  return [...events.value]
}

// Follow numeric next_after (event_seq) page by page until null; bounded loop with cursor progress check.
async function readAllEvents(current: ReturnType<typeof readProvider>, jobId: string) {
  const collected: DeepReadonly<EventView>[] = []
  let cursor: number | null = null
  let truncated = false
  for (let loop = 0; loop < maxEventLoops; loop++) {
    const previous = cursor
    const result = await current.getJobEvents(jobId, cursor)
    if (!result.ok) return result
    collected.push(...result.data.items)
    if (result.data.next_after === null) { events.value = collected; eventsTruncated.value = false; return { ok: true as const } }
    if (result.data.items.length === 0 || (previous !== null && result.data.next_after <= previous)) return { ok: false as const, kind: 'invalid-cursor' as const, message: '合成事件 cursor 未前進；停止讀取以避免無界迴圈。' }
    cursor = result.data.next_after
  }
  truncated = true
  events.value = collected
  eventsTruncated.value = truncated
  return { ok: true as const }
}
function readProvider() { return provider.value }

onMounted(load)
onBeforeUnmount(() => { disposed = true })

async function load() {
  const current = readProvider() // capture this round's provider; scenario switch re-keys the page.
  const jobId = typeof route.params.jobId === 'string' ? route.params.jobId : ''
  status.value = 'loading'
  failure.value = null
  job.value = null
  events.value = []
  eventsTruncated.value = false
  const jobResult = await current.getJob(jobId)
  if (disposed) return
  if (!jobResult.ok) {
    failure.value = jobResult
    status.value = jobResult.kind === 'not-found' ? 'not-found' : 'error'
    return
  }
  job.value = jobResult.data
  const eventsResult = await readAllEvents(current, jobId)
  if (disposed) return
  if (!eventsResult.ok) { failure.value = eventsResult; status.value = 'error'; job.value = null; events.value = [] }
  else status.value = 'ready'
}

function backToMachines() {
  // Preserve the entry query (e.g. location filter) so list filters survive the round trip.
  void router.push({ path: '/machines', query: route.query })
}
</script>

<template>
  <div data-testid="job-detail" class="job-detail-page">
    <div class="page-heading">
      <div>
        <div class="eyebrow">HISTORICAL JOB DETAIL</div>
        <h1>歷史任務詳情</h1>
        <p>唯讀歷史檢視；沒有送出、停止、重試、對帳或恢復任務的入口。</p>
      </div>
      <el-tag type="info">C · S-04</el-tag>
    </div>

    <div v-if="status === 'loading'" role="status" class="state-message">載入合成任務資料中…</div>
    <el-alert v-else-if="status === 'error' && failure" data-testid="read-error" :title="failure.message" type="warning" :closable="false" />
    <template v-else-if="status === 'not-found'">
      <el-empty description="找不到這個任務（合成資料沒有此 job ID）；未顯示其他任務的資料。" />
      <p class="job-actions-bar"><button type="button" class="job-back" @click="backToMachines">返回機器列表（保留篩選）</button></p>
    </template>
    <template v-else-if="job">
      <div class="job-toolbar">
        <button type="button" class="job-back" @click="backToMachines">返回機器列表（保留篩選）</button>
        <router-link v-if="job.asset_id" class="job-asset-link" :to="{ path: '/machines/' + job.asset_id, query: route.query }">連到資產詳情（{{ job.asset_id }}）</router-link>
      </div>
      <section class="panel job-summary" style="padding: 18px 20px">
        <h2 class="job-section-title">任務摘要</h2>
        <p><strong>job_id：</strong>{{ job.job_id }}</p>
        <p><strong>asset_id：</strong>{{ job.asset_id }} · <strong>node_id：</strong>{{ job.node_id }}</p>
        <p><strong>operation_id：</strong>{{ job.operation_id }}</p>
        <p><strong>job_state：</strong>{{ stateLabels[job.job_state] }}</p>
        <p><strong>original_result：</strong>{{ job.original_result }}</p>
        <p><strong>job outcome：</strong>{{ outcomeTexts[job.outcome] }}（outcome 與 step／result 分開顯示）</p>
        <p><strong>fence：</strong>{{ fenceTexts[job.fence] }}（合成 fence 摘要，不替代正式 fence_ids[]）</p>
        <p v-if="job.linked_original_job_id"><strong>linked original job：</strong><router-link :to="{ path: '/jobs/' + job.linked_original_job_id, query: route.query }">{{ job.linked_original_job_id }}</router-link></p>
        <p v-if="job.linked_recovery_job_ids.length > 0"><strong>linked recovery jobs：</strong><template v-for="(recoveryId, index) in job.linked_recovery_job_ids" :key="recoveryId"><router-link :to="{ path: '/jobs/' + recoveryId, query: route.query }">{{ recoveryId }}</router-link><template v-if="index + 1 < job.linked_recovery_job_ids.length">、</template></template></p>
        <p v-if="job.job_state === 'failed'" class="job-note">原任務失敗永久保留為 failed；linked power recovery 成功不會改寫本任務，也不代表部署完成（OPS §5.2）。</p>
        <p v-else-if="job.job_state === 'succeeded' && job.linked_original_job_id" class="job-note">本任務是 linked recovery（power_on）；其成功只表示電源恢復動作完成，原任務仍保持 failed。</p>
        <p v-else-if="job.outcome === 'unknown'" class="job-note">本任務結果未知（unknown／reconciling／awaiting_operator 展示情境）；fence 維持保留，不自動轉為成功。</p>
      </section>

      <section class="panel" style="padding: 18px 20px; margin-top: 24px">
        <h2 class="job-section-title">Step／事件時間軸</h2>
        <p v-if="eventsTruncated" class="job-note" data-testid="job-events-truncated">已達本地事件分頁讀取上限（{{ maxEventLoops }} 頁）；以下僅為已載入部分，可能不完整。</p>
        <p v-else-if="events.length === 0" class="job-note">目前讀到 0 筆合成事件（events 為空）。</p>
        <JobTimeline :steps="job.steps" :events="timelineEvents()" />
        <p class="job-note">事件按 event_seq 完整排序顯示；「來源觀察」與「接收時間」分開呈現。事件訊息為遮罩後文字（合成 sentinel 已 [REDACTED]），以文字插值渲染，不用 v-html。</p>
      </section>

      <section class="panel" style="padding: 18px 20px; margin-top: 24px">
        <h2 class="job-section-title">證據／audit 摘要</h2>
        <EvidencePanel :items="job.evidence" />
        <p class="job-note">unresolved artifact 明示「證據缺失」；resolved=true 只表示合成內容可展示，不是持久 artifact 或完成宣告。</p>
      </section>
    </template>
  </div>
</template>

<style scoped>
.job-toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-bottom: 4px; }
.job-back { border: 1px solid #187c83; background: #fff; color: #13777f; border-radius: 6px; padding: 8px 13px; font-size: 12px; cursor: pointer; }
.job-back:focus-visible, .job-asset-link:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.job-asset-link { font-size: 13px; }
.job-section-title { margin: 0 0 10px; font-size: 16px; }
.job-summary p { overflow-wrap: anywhere; }
.job-note { font-size: 12px; color: #8a5b13; background: #fff6e4; border: 1px solid #eeddb9; border-radius: 6px; padding: 8px 12px; margin: 10px 0 0; }
.job-actions-bar { margin-top: 16px; }
@media (max-width: 1100px) { .job-toolbar { flex-direction: column; align-items: flex-start; } }
</style>
