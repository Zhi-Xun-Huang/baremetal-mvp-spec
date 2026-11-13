<template>
  <section class="ec">
    <header class="ec-head">
      <div>
        <h1>交付驗收與證據中心</h1>
        <p class="ec-sub">本地模擬器獨立驗收台帳；「原流程」完成與「交付證據簽核」是兩件不同的事。</p>
      </div>
      <div class="ec-head-actions">
        <el-radio-group v-model="actorModel" data-testid="evidence-role" size="small" :disabled="busy !== null">
          <el-radio-button value="viewer" label="viewer">檢視者</el-radio-button>
          <el-radio-button value="operator" label="operator">操作員</el-radio-button>
          <el-radio-button value="approver" label="approver">簽核者</el-radio-button>
        </el-radio-group>
        <el-button size="small" :loading="listLoading || viewLoading" :disabled="busy !== null" @click="reload">重新讀取</el-button>
        <el-button size="small" type="primary" plain :loading="connecting" :disabled="busy !== null" @click="reconnect">重新連線</el-button>
      </div>
    </header>

    <el-alert type="info" :closable="false" show-icon class="ec-gap"
      title="本頁情境皆為本地合成模擬資料，不是真實硬體證據，也不代表正式量產資格。" />
    <el-alert v-if="connectError" type="error" :closable="false" show-icon class="ec-gap"
      :title="'平台連線失敗：' + connectError" description="寫入操作已停用；請按「重新連線」。" />
    <el-alert v-if="runtimeBlockedText" type="error" :closable="false" show-icon class="ec-gap"
      :title="'模擬平台執行期異常，已停用所有寫入：' + runtimeBlockedText" />
    <el-alert v-if="listError" type="error" :closable="false" show-icon class="ec-gap"
      :title="'工作單列表讀取失敗：' + listError" description="寫入操作已停用；請重新讀取或重新連線。" />

    <div class="ec-layout">
      <el-card shadow="never" class="ec-list">
        <template #header><span>工作單</span></template>
        <el-table :data="items" size="small" row-key="deployment_id"
          :row-class-name="rowClass" empty-text="尚無工作單" @row-click="onRowClick">
          <el-table-column label="工作單" min-width="140">
            <template #default="{ row }">
              <div class="ec-title">{{ row.title }}</div>
              <div class="ec-muted">{{ row.node_name }}</div>
            </template>
          </el-table-column>
          <el-table-column label="原流程" min-width="90">
            <template #default="{ row }">
              <span class="ec-muted">{{ workflowLabel(row.workflow_state) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="證據簽核" min-width="100">
            <template #default="{ row }">
              <el-tag size="small" :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag>
            </template>
          </el-table-column>
        </el-table>
      </el-card>

      <div class="ec-detail">
        <el-empty v-if="!selectedId" description="請從左側選擇工作單" />
        <template v-else>
          <el-alert v-if="viewError" type="error" :closable="false" show-icon class="ec-gap"
            :title="'工作單讀取失敗：' + viewError" description="未顯示任何舊資料；寫入已停用，請重新讀取。" />
          <el-skeleton v-if="viewLoading && !view" :rows="6" animated />
          <template v-if="view">
            <el-card shadow="never" class="ec-gap">
              <template #header>
                <div class="ec-card-head">
                  <span>{{ view.title }}</span>
                  <span class="ec-muted">節點 {{ view.node_name }}</span>
                </div>
              </template>
              <div class="ec-split">
                <div class="ec-box">
                  <div class="ec-box-title">原流程（部署工作單）</div>
                  <div>狀態：<b>{{ workflowLabel(view.workflow_state) }}</b></div>
                  <div class="ec-row">
                    <el-tag size="small" :type="view.workflow_accepted ? 'primary' : 'info'" effect="plain">
                      {{ view.workflow_accepted ? '原流程驗收已通過' : '原流程驗收未通過' }}
                    </el-tag>
                  </div>
                  <div class="ec-muted">完成原流程後，仍需核對下方證據並另外簽核。</div>
                </div>
                <div class="ec-box">
                  <div class="ec-box-title">交付證據簽核</div>
                  <div class="ec-row" data-testid="evidence-status">
                    <el-tag :type="statusType(view.status)">{{ statusLabel(view.status) }}</el-tag>
                  </div>
                  <div v-if="view.blocked_reason" class="ec-warn">受阻原因：{{ view.blocked_reason }}</div>
                  <div class="ec-muted">{{ statusHint(view.status) }}</div>
                </div>
              </div>
              <details class="ec-gap-top">
                <summary>部署追溯資料（世代、摘要與工作參照）</summary>
              <el-descriptions :column="1" size="small" border class="ec-gap-top">
                <el-descriptions-item label="工作單">{{ view.deployment_id }}</el-descriptions-item>
                <el-descriptions-item label="節點">{{ view.node_id }}</el-descriptions-item>
                <el-descriptions-item label="部署世代">{{ view.binding.generation }}</el-descriptions-item>
                <el-descriptions-item label="部署綁定摘要"><code>{{ view.binding_digest }}</code></el-descriptions-item>
                <el-descriptions-item label="工作參照">
                  <div v-if="!view.binding.job_refs.length" class="ec-muted">無</div>
                  <div v-for="jr in view.binding.job_refs" :key="jr.id" class="ec-mono">
                    {{ jr.id }}｜{{ jr.state }}｜plan {{ short(jr.plan_digest) }}
                  </div>
                </el-descriptions-item>
              </el-descriptions>
              </details>
            </el-card>

            <el-card shadow="never" class="ec-gap">
              <template #header>
                <div class="ec-card-head">
                  <span>最新證據報告</span>
                  <span v-if="view.latest" class="ec-muted">{{ view.latest.id }}｜情境 {{ scenarioLabel(view.latest.scenario) }}｜{{ fmt(view.latest.created_at) }}｜{{ view.latest.created_by }}</span>
                </div>
              </template>
              <el-empty v-if="!view.latest" description="尚無證據報告" :image-size="60" />
              <template v-else>
                <el-alert v-if="raidNote(effectiveReport!)" type="warning" :closable="false" show-icon class="ec-gap" :title="raidNote(effectiveReport!)!" />
                <el-alert v-if="gpuNote(effectiveReport!)" type="warning" :closable="false" show-icon class="ec-gap" :title="gpuNote(effectiveReport!)!" />
                <el-table :data="checkRows(effectiveReport!)" size="small" row-key="id">
                  <el-table-column label="檢查項" min-width="130">
                    <template #default="{ row }">
                      <div>{{ row.title }}</div>
                      <div class="ec-muted ec-mono">{{ row.id }}</div>
                    </template>
                  </el-table-column>
                  <el-table-column label="結果" min-width="100">
                    <template #default="{ row }">
                      <el-tag size="small" :type="resultType(row.result)">{{ resultLabel(row) }}</el-tag>
                    </template>
                  </el-table-column>
                  <el-table-column label="原因" min-width="160">
                    <template #default="{ row }">{{ row.reason ?? '—' }}</template>
                  </el-table-column>
                  <el-table-column label="來源／觀測時間" min-width="150">
                    <template #default="{ row }">
                      <div>{{ sourceLabel(row.source) }}</div>
                      <div class="ec-muted">{{ fmt(row.observed_at) }}</div>
                    </template>
                  </el-table-column>
                </el-table>
                <div class="ec-muted ec-gap-top">報告摘要：<code>{{ view.latest.digest }}</code></div>
                <div class="ec-muted">上表顯示目前有效結果；歷史報告保留原始觀測與摘要。GPU 負載及重開機回條由本地合成 collector 產生，不代表執行真實硬體測試。</div>
                <div v-for="probe in view.latest.probe_evidence" :key="probe.id" class="ec-muted">
                  合成測試回條：{{ probe.id }}｜{{ probe.method }}｜{{ probe.result }}｜{{ fmt(probe.observed_at) }}
                </div>
              </template>
            </el-card>

            <el-card shadow="never" class="ec-gap">
              <template #header><span>操作</span></template>
              <el-alert v-if="actionMessage" :type="actionMessage.type" :closable="true" show-icon class="ec-gap"
                :title="actionMessage.text" @close="actionMessage = null" />
              <div class="ec-split">
                <div class="ec-box">
                  <div class="ec-box-title">收集本次證據（操作員）</div>
                  <el-select v-model="scenario" data-testid="evidence-scenario" placeholder="請明確選擇模擬情境" clearable class="ec-select"
                    :disabled="baseBlockedReason !== null || actorModel !== 'operator'">
                    <el-option v-for="s in scenarios" :key="s.id" :label="s.label" :value="s.id" />
                  </el-select>
                  <div class="ec-row">
                    <el-button type="primary" :loading="busy === 'observe'" :disabled="observeBlockedReason !== null" @click="doObserve">收集本次證據</el-button>
                  </div>
                  <div v-if="observeBlockedReason" class="ec-muted">{{ observeBlockedReason }}</div>
                  <div class="ec-muted">每次按下都會產生新報告與新的請求鍵；失敗不自動重送。</div>
                </div>
                <div class="ec-box">
                  <div class="ec-box-title">簽核交付證據（簽核者）</div>
                  <template v-if="view.latest">
                    <el-checkbox :model-value="confirmedDigest === view.latest.digest"
                      :disabled="baseBlockedReason !== null || actorModel !== 'approver'"
                      @change="(v: unknown) => onConfirm(Boolean(v))">
                      我已核對報告 {{ view.latest.id }}（摘要 {{ short(view.latest.digest) }}）
                    </el-checkbox>
                  </template>
                  <div class="ec-row">
                    <el-button type="success" :loading="busy === 'signoff'" :disabled="signoffBlockedReason !== null" @click="doSignoff">簽核交付證據</el-button>
                  </div>
                  <div v-if="signoffBlockedReason" class="ec-muted">{{ signoffBlockedReason }}</div>
                  <div class="ec-muted">簽核綁定上方報告摘要與目前 binding；狀態若已變更，服務端會拒絕。</div>
                </div>
              </div>
            </el-card>

            <el-card shadow="never" class="ec-gap">
              <template #header><span>簽核紀錄（不可變）</span></template>
              <el-empty v-if="!view.certificates.length" description="尚無簽核紀錄" :image-size="60" />
              <el-collapse v-else>
                <el-collapse-item v-for="c in sortedCertificates" :key="c.id" :name="c.id">
                  <template #title>
                    <div class="ec-collapse-title">
                      <el-tag size="small" :type="c.id === currentCertificateId ? 'success' : 'info'" effect="plain">
                        {{ c.id === currentCertificateId ? '目前有效簽核' : '當時簽核紀錄（非目前交付狀態）' }}
                      </el-tag>
                      <span class="ec-mono">{{ c.id }}</span>
                      <span class="ec-muted">{{ fmt(c.created_at) }}</span>
                    </div>
                  </template>
                  <el-descriptions :column="1" size="small" border>
                    <el-descriptions-item label="簽核者">{{ c.created_by }}</el-descriptions-item>
                    <el-descriptions-item label="報告">{{ c.report_id }}</el-descriptions-item>
                    <el-descriptions-item label="報告摘要"><code>{{ c.report_digest }}</code></el-descriptions-item>
                    <el-descriptions-item label="Binding 摘要"><code>{{ c.binding_digest }}</code></el-descriptions-item>
                    <el-descriptions-item label="紀錄摘要"><code>{{ c.digest }}</code></el-descriptions-item>
                  </el-descriptions>
                </el-collapse-item>
              </el-collapse>
            </el-card>

            <el-card shadow="never" class="ec-gap">
              <template #header><span>歷史證據報告（不可變）</span></template>
              <el-empty v-if="!view.reports.length" description="尚無報告" :image-size="60" />
              <el-collapse v-else>
                <el-collapse-item v-for="r in sortedReports" :key="r.id" :name="r.id">
                  <template #title>
                    <div class="ec-collapse-title">
                      <el-tag size="small" :type="view.latest && r.id === view.latest.id ? 'primary' : 'info'" effect="plain">
                        {{ view.latest && r.id === view.latest.id ? '最新' : '歷史' }}
                      </el-tag>
                      <span class="ec-mono">{{ r.id }}</span>
                      <span class="ec-muted">{{ scenarioLabel(r.scenario) }}｜{{ fmt(r.created_at) }}｜{{ r.created_by }}</span>
                    </div>
                  </template>
                  <div class="ec-muted">Binding 摘要：<code>{{ r.binding_digest }}</code>（generation {{ r.binding.generation }}）</div>
                  <div class="ec-muted">報告摘要：<code>{{ r.digest }}</code></div>
                  <el-table :data="checkRows(r)" size="small" row-key="id" class="ec-gap-top">
                    <el-table-column label="檢查項" prop="title" min-width="130" />
                    <el-table-column label="結果" min-width="100">
                      <template #default="{ row }">
                        <el-tag size="small" type="info">原始觀測：{{ resultLabel(row) }}</el-tag>
                      </template>
                    </el-table-column>
                    <el-table-column label="原因" min-width="160">
                      <template #default="{ row }">{{ row.reason ?? '—' }}</template>
                    </el-table-column>
                    <el-table-column label="觀測時間" min-width="140">
                      <template #default="{ row }">{{ fmt(row.observed_at) }}</template>
                    </el-table-column>
                  </el-table>
                </el-collapse-item>
              </el-collapse>
            </el-card>
          </template>
        </template>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { offlineActor, offlineApi } from './client'
import type { OfflineActor } from './types'
import { evidenceApi } from './evidence-client'
import type { EvidenceCertificate, EvidenceCheck, EvidenceList, EvidenceReport, EvidenceResult, EvidenceStatus, EvidenceView } from './evidence-types'

// Contract check ids, used only for display order; results always come from the service.
const CHECK_IDS = ['inventory', 'erase', 'os_storage', 'os_boot', 'network', 'gpu_driver', 'gpu_load', 'reboot']
const CHECK_TITLES: Record<string, string> = {
  inventory: '硬體盤點', erase: '磁碟擦除', os_storage: 'OS 儲存／RAID', os_boot: 'OS 開機',
  network: '網路', gpu_driver: 'GPU 驅動', gpu_load: 'GPU 負載', reboot: '重開機驗證',
}

const route = useRoute()
const router = useRouter()

const connected = ref(false)
const connecting = ref(false)
const connectError = ref<string | null>(null)
const listData = ref<EvidenceList | null>(null)
const listError = ref<string | null>(null)
const listLoading = ref(false)
const selectedId = ref<string | null>(null)
const view = ref<EvidenceView | null>(null)
const viewError = ref<string | null>(null)
const viewLoading = ref(false)
const scenario = ref('')
const confirmedDigest = ref<string | null>(null)
const busy = ref<null | 'observe' | 'signoff'>(null)
const actionMessage = ref<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null)
let listSeq = 0
let viewSeq = 0

const actorModel = computed<OfflineActor>({ get: () => offlineActor.value, set: (v) => { offlineActor.value = v } })
const items = computed(() => listData.value?.items ?? [])
const scenarios = computed(() => listData.value?.scenarios ?? [])
const effectiveReport = computed(() => view.value?.latest ? { ...view.value.latest, checks: view.value.effective_checks ?? [] } : null)

const runtimeBlockedText = computed(() => {
  for (const rt of [view.value?.runtime, listData.value?.runtime]) {
    if (!rt) continue
    if (rt.blocked) return rt.reason ?? 'runtime blocked'
    if (rt.storage_unavailable) return '儲存不可用'
    if (rt.clock_uncertain) return '時鐘不確定'
  }
  return null
})

const baseBlockedReason = computed<string | null>(() => {
  if (!connected.value) return '平台未連線，寫入已停用。'
  if (runtimeBlockedText.value) return '模擬平台執行期異常，寫入已停用。'
  if (listError.value || viewError.value) return '讀取失敗，寫入已停用。'
  if (busy.value) return '處理中…'
  if (viewLoading.value || listLoading.value || connecting.value) return '讀取中…'
  if (!view.value || view.value.deployment_id !== selectedId.value) return '尚未選擇工作單。'
  return null
})

const observeBlockedReason = computed<string | null>(() => {
  if (baseBlockedReason.value) return baseBlockedReason.value
  if (offlineActor.value !== 'operator') return '僅操作員（operator）可收集證據。'
  if (!view.value!.can_observe) return '此工作單目前不可收集證據。'
  if (!scenario.value) return '請先明確選擇模擬情境。'
  if (!scenarios.value.some((s) => s.id === scenario.value)) return '情境無效，請重新選擇。'
  return null
})

const signoffBlockedReason = computed<string | null>(() => {
  if (baseBlockedReason.value) return baseBlockedReason.value
  const v = view.value!
  if (offlineActor.value !== 'approver') return '僅簽核者（approver）可簽核。'
  if (!v.latest) return '尚無證據報告可簽核。'
  if (!v.workflow_accepted) return '原流程未 accepted，不得簽核。'
  if (v.status !== 'ready_for_review') return '證據狀態不是「待簽核」，不得簽核。'
  if (!v.can_signoff) return '此工作單目前不可簽核。'
  if ([offlineActor.value, 'sim-' + offlineActor.value].includes(v.latest.created_by)) return '報告作者不得簽核自己的報告。'
  if (confirmedDigest.value !== v.latest.digest) return '請先勾選確認報告摘要。'
  return null
})

const sortedReports = computed(() => [...(view.value?.reports ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at)))
const sortedCertificates = computed(() => [...(view.value?.certificates ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at)))
const currentCertificateId = computed<string | null>(() => {
  const v = view.value
  if (!v || v.status !== 'accepted' || !v.latest) return null
  const latest = v.latest
  const match = sortedCertificates.value.find((c: EvidenceCertificate) =>
    c.report_id === latest.id && c.report_digest === latest.digest && c.binding_digest === v.binding_digest)
  return match?.id ?? null
})

function errText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const map: Record<string, string> = {
    SCHEMA_INVALID: '輸入格式不符', ACCESS_DENIED: '角色無權限', NOT_FOUND: '找不到工作單或報告',
    EVIDENCE_BINDING_CHANGED: '工作單綁定已變更，請檢視最新狀態後重新操作',
    EVIDENCE_REPORT_CHANGED: '最新報告已變更，請重新核對後再簽核',
    EVIDENCE_NOT_READY: '證據尚未符合簽核條件', IDEMPOTENCY_CONFLICT: '請求鍵衝突',
  }
  return map[raw] ? `${map[raw]}（${raw}）` : raw
}

function newKey(): string {
  const c = globalThis.crypto
  if (typeof c.randomUUID === 'function') return 'ui-' + c.randomUUID()
  const b = new Uint8Array(16)
  c.getRandomValues(b)
  return 'ui-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

function queryId(): string | null {
  const q = route.query.deployment
  const v = Array.isArray(q) ? q[0] : q
  return typeof v === 'string' && v ? v : null
}

function resetInputs() {
  scenario.value = ''
  confirmedDigest.value = null
  actionMessage.value = null
}

async function connect() {
  connecting.value = true
  try {
    await offlineApi.connect()
    connected.value = true
    connectError.value = null
  } catch (e) {
    connected.value = false
    connectError.value = errText(e)
  } finally {
    connecting.value = false
  }
}

async function loadList() {
  const seq = ++listSeq
  listLoading.value = true
  try {
    const data = await evidenceApi.list()
    if (seq !== listSeq) return
    listData.value = data
    listError.value = null
  } catch (e) {
    if (seq !== listSeq) return
    listError.value = errText(e)
  } finally {
    if (seq === listSeq) listLoading.value = false
  }
}

async function loadView(id: string) {
  const seq = ++viewSeq
  viewLoading.value = true
  try {
    const data = await evidenceApi.get(id)
    if (seq !== viewSeq || selectedId.value !== id) return
    if (data.deployment_id !== id) throw new Error('平台回覆的工作單與選取不符')
    view.value = data
    viewError.value = null
  } catch (e) {
    if (seq !== viewSeq || selectedId.value !== id) return
    view.value = null
    viewError.value = errText(e)
  } finally {
    if (seq === viewSeq) viewLoading.value = false
  }
}

function select(id: string | null) {
  if (id === selectedId.value) return
  selectedId.value = id
  view.value = null
  viewError.value = null
  resetInputs()
  if (id) void loadView(id)
  else { viewSeq++; viewLoading.value = false }
}

function onRowClick(row: EvidenceView) {
  if (busy.value) return
  if (row.deployment_id === selectedId.value) return
  void router.replace({ query: { ...route.query, deployment: row.deployment_id } })
}

function rowClass({ row }: { row: EvidenceView }) {
  return row.deployment_id === selectedId.value ? 'ec-row-selected' : ''
}

async function reload() {
  await loadList()
  if (selectedId.value) await loadView(selectedId.value)
}

async function reconnect() {
  await connect()
  await reload()
}

function onConfirm(checked: boolean) {
  confirmedDigest.value = checked && view.value?.latest ? view.value.latest.digest : null
}

async function doObserve() {
  if (observeBlockedReason.value || !view.value) return
  const v = view.value
  const id = v.deployment_id
  const input = { scenario: scenario.value, expected_binding_digest: v.binding_digest }
  const key = newKey()
  busy.value = 'observe'
  let message: { type: 'success' | 'error' | 'warning'; text: string }
  try {
    await evidenceApi.observe(id, input, key)
    message = { type: 'success', text: '已建立新證據報告；以下為重新讀取的結果，仍需簽核者另行簽核。' }
  } catch (e) {
    message = { type: 'error', text: '本次收集未確認完成：' + errText(e) + '。未自動重送；若結果未知，請先重新讀取歷史報告，再決定是否新增另一份報告。' }
  } finally {
    busy.value = null
    scenario.value = ''
  }
  void loadList()
  if (selectedId.value !== id) return
  await loadView(id)
  if (selectedId.value === id) actionMessage.value = message
}

async function doSignoff() {
  if (signoffBlockedReason.value || !view.value?.latest) return
  const v = view.value
  const id = v.deployment_id
  const input = { report_id: v.latest!.id, digest: v.latest!.digest, expected_binding_digest: v.binding_digest }
  busy.value = 'signoff'
  let message: { type: 'success' | 'error' | 'warning'; text: string }
  try {
    await evidenceApi.signoff(id, input)
    message = { type: 'success', text: '已送出簽核；以下為重新讀取的結果，請以簽核狀態為準。' }
  } catch (e) {
    message = { type: 'error', text: '本次簽核未確認完成：' + errText(e) + '。未自動重送；請重新讀取簽核紀錄確認結果。' }
  } finally {
    busy.value = null
    confirmedDigest.value = null
  }
  void loadList()
  if (selectedId.value !== id) return
  await loadView(id)
  if (selectedId.value === id) actionMessage.value = message
}

function checkRows(report: EvidenceReport): EvidenceCheck[] {
  const byId = new Map(report.checks.map((c) => [c.id, c]))
  const rows: EvidenceCheck[] = CHECK_IDS.map((id) => byId.get(id) ?? {
    id, title: CHECK_TITLES[id] ?? id, result: 'pending', reason: '報告未包含此項', observed_at: '', source: 'simulator',
  })
  for (const c of report.checks) if (!CHECK_IDS.includes(c.id)) rows.push(c)
  return rows
}

function findCheck(report: EvidenceReport, id: string) {
  return report.checks.find((c) => c.id === id)
}

function raidNote(report: EvidenceReport): string | null {
  const c = findCheck(report, 'os_storage')
  if (!c || c.result === 'pass') return null
  if (c.result === 'pending') return report.scenario === 'raid_syncing' ? 'RAID 同步中：OS 儲存不可視為完成，不得簽核。' : 'OS 儲存／RAID 尚未完成，不得簽核。'
  return null
}

function gpuNote(report: EvidenceReport): string | null {
  const driver = findCheck(report, 'gpu_driver')
  const load = findCheck(report, 'gpu_load')
  if (driver?.result === 'pass' && load?.result !== 'pass') {
    return `GPU 僅辨識（驅動已偵測），負載驗證${load ? resultLabel(load) : '未回報'}：不可視為 GPU 交付完成。`
  }
  return null
}

function statusLabel(s: EvidenceStatus): string {
  return { missing: '尚無證據', pending: '證據未齊', blocked: '受阻', ready_for_review: '待簽核', accepted: '交付證據已簽核' }[s] ?? s
}
function workflowLabel(s: string): string {
  return ({ delivered:'流程完成', needs_attention:'需要處理', ready:'可以準備', awaiting_approval:'等待核准', approved:'已核准', running:'執行中', stopped:'已停止' } as Record<string,string>)[s] ?? s
}
function statusType(s: EvidenceStatus) {
  return ({ missing: 'info', pending: 'warning', blocked: 'danger', ready_for_review: 'primary', accepted: 'success' } as const)[s] ?? 'info'
}
function statusHint(s: EvidenceStatus): string {
  return {
    missing: '尚未收集任何證據報告。',
    pending: '仍有檢查項未完成，不可簽核。',
    blocked: '存在失敗／未知／過期項、原流程未完成，或 binding、執行期、fence 異常，不可簽核。',
    ready_for_review: '全部檢查通過，等待簽核者明確簽核；尚未交付。',
    accepted: '最新報告已有有效簽核。',
  }[s] ?? ''
}
function resultType(r: EvidenceResult) {
  return ({ pass: 'success', pending: 'warning', fail: 'danger', unknown: 'info', stale: 'info' } as const)[r] ?? 'info'
}
function resultLabel(c: EvidenceCheck): string {
  if (c.id === 'os_storage' && c.result === 'pending' && /sync/i.test(c.reason ?? '')) return 'RAID 同步中'
  if (c.id === 'gpu_load' && c.result === 'unknown') return '負載未知'
  return { pass: '通過', pending: '待完成', fail: '失敗', unknown: '未知', stale: '已過期' }[c.result] ?? c.result
}
function sourceLabel(s: string): string {
  return s === 'simulator' ? '本地模擬器' : s
}
function scenarioLabel(id: string): string {
  return scenarios.value.find((s) => s.id === id)?.label ?? id
}
function short(s: string): string {
  return s.length > 14 ? s.slice(0, 12) + '…' : s
}
function fmt(s: string): string {
  if (!s) return '—'
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString('zh-TW', { hour12: false })
}

watch(() => route.query.deployment, () => select(queryId()))
watch(offlineActor, () => resetInputs())

onMounted(async () => {
  await connect()
  await loadList()
  select(queryId())
})
</script>

<style scoped>
.ec { display: flex; flex-direction: column; gap: 12px; padding: 4px; }
.ec-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; }
.ec-head h1 { margin: 0; font-size: 20px; }
.ec-sub { margin: 4px 0 0; color: var(--el-text-color-secondary); font-size: 13px; }
.ec-head-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.ec-layout { display: grid; grid-template-columns: minmax(280px, 380px) minmax(0, 1fr); gap: 16px; align-items: start; }
.ec-detail { min-width: 0; }
.ec-list, .ec-box { min-width: 0; }
.ec-card-head, .ec-collapse-title, .ec-muted { overflow-wrap: anywhere; }
:deep(.el-checkbox) { height: auto; align-items: flex-start; }
:deep(.el-checkbox__label) { white-space: normal; overflow-wrap: anywhere; }
:deep(.el-collapse-item__title) { height: auto; min-height: 48px; padding: 8px 0; }
.ec-gap { margin-bottom: 12px; }
.ec-gap-top { margin-top: 12px; }
.ec-card-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; }
.ec-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.ec-box { border: 1px solid var(--el-border-color-lighter); border-radius: 6px; padding: 12px; display: flex; flex-direction: column; gap: 6px; }
.ec-box-title { font-weight: 600; }
.ec-row { margin: 4px 0; }
.ec-select { width: 100%; }
.ec-title { font-weight: 500; }
.ec-muted { color: var(--el-text-color-secondary); font-size: 12px; }
.ec-warn { color: var(--el-color-danger); font-size: 13px; }
.ec-mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; word-break: break-all; }
.ec-collapse-title { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
:deep(.ec-row-selected) { --el-table-tr-bg-color: var(--el-color-primary-light-9); }
@media (max-width: 960px) {
  .ec-layout { grid-template-columns: 1fr; }
  .ec-split { grid-template-columns: 1fr; }
}
</style>
