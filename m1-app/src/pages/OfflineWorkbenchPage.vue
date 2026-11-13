<script setup lang="ts">
import { ref, computed, reactive, watch, onMounted } from 'vue'
import { offlineApi, offlineActor, OfflineApiError } from '../offline/client'
import { platformText, evidenceJson } from '../offline/presentation'
import type {
  OfflineDashboard, SimNode, SimPlan, SimApproval, SimDetails, SimTemplate, Eligibility, CrashCase, CrashRun,
} from '../offline/types'

// Synthetic viewer/operator/approver role selector only; never a real auth/SSO/qualification signal.
const TEMPLATE_KINDS = ['raid', 'configdrive', 'erase', 'acceptance'] as const
const TERMINAL_STATES = ['succeeded', 'failed', 'blocked', 'cancelled']
const MAX_TICKS = 40
// New ax-01-fail..ax-12-unknown fault IDs; only selectable for operations that run the acceptance matrix.
const ACCEPTANCE_FAULT_OPERATIONS = ['acceptance_check', 'reboot_graceful']
const ACCEPTANCE_FAULT_ID_RE = /^ax-\d{2}-(fail|unknown)$/
function isAcceptanceFaultId(id: string) { return ACCEPTANCE_FAULT_ID_RE.test(id) }

interface DraftWithDiff extends SimTemplate { diff?: { before: unknown; after: unknown } }
// Optional node.checks metadata; a server without these fields still renders (all extra fields optional).
interface CheckMeta { check_id: string; result: string; waiting: boolean; label?: string; required?: boolean; reason_code?: string | null; deployment_generation?: number }
// Optional dashboard catalog DTOs; absent on a server that predates the acceptance matrix catalog.
interface AcceptanceCheckCatalogEntry { check_id: string; label: string }
interface AcceptanceScenarioEntry { id: string; check_id: string; result: 'fail' | 'unknown'; label: string }
interface DashboardWithAcceptance extends OfflineDashboard {
  acceptance_checks?: AcceptanceCheckCatalogEntry[]
  acceptance_scenarios?: AcceptanceScenarioEntry[]
}

const dashboard = ref<OfflineDashboard | null>(null)
const dashboardExt = computed<DashboardWithAcceptance | null>(() => dashboard.value)
const connected = ref(false)
const error = ref('')
const mutationFault = ref(false)
const activeTab = ref<'workflow' | 'templates' | 'jobs' | 'audit' | 'lab'>('workflow')

const busy = reactive({
  connect: false, dashboard: false, node: false, image: false,
  draft: false, draftEdit: false, publish: false, retire: false,
  plan: false, approve: false, submit: false, eligibility: false,
  advance: false, finish: false, stop: false, reconcile: false, recovery: false, details: false,
  labLoad: false, labRun: false,
})
const busyAny = computed(() => Object.values(busy).some(Boolean))

function describeError(e: unknown): string {
  const raw = e instanceof OfflineApiError ? e.message : (e instanceof Error ? e.message : String(e))
  if (raw === 'SESSION_REQUIRED') connected.value = false
  if (raw === 'CLOCK_UNCERTAIN' || raw === 'STORAGE_UNAVAILABLE') mutationFault.value = true
  const map: Record<string, string> = {
    SESSION_REQUIRED: '連線已失效（伺服器可能已重啟）；請按「重新連線」，系統不會自動重送任何提交。',
    NODE_BUSY: '此節點目前被另一個 job 持有 fence，忙碌中，不能建立新計畫或提交。',
    PLAN_CHANGED: '計畫綁定的節點 revision/generation 或模板／映像 digest 已改變，需重新凍結計畫。',
    APPROVAL_EXPIRED: '計畫／核准已逾時效（15 分鐘），需重新凍結並核准。',
    APPROVAL_CONSUMED: '此核准已被使用過一次，需重新核准或建立新計畫。',
    APPROVAL_BINDING_INVALID: '核准與計畫不匹配，或核准者與建立者角色相同。',
    IDEMPOTENCY_CONFLICT: '相同 idempotency key 但內容不同；請勿變更 key，若要新提交需新計畫。',
    DUPLICATE_SUBMISSION: '此步驟已經提交過一次 claim，不可重複提交。',
    ACCESS_DENIED: '目前操作角色沒有權限執行此操作。',
    SYNTHETIC_TARGET_ONLY: '名稱格式不正確；請使用 sim- 開頭的小寫英數字與連字號。',
    OFFLINE_API_ERROR: '服務回覆異常；請重新讀取狀態，不要重複提交。',
    SCENARIO_OPERATION_MISMATCH: '此驗收情境只適用於基本驗收或正常重開；請重新選擇操作或情境。',
    OS_ACCEPTANCE_UNKNOWN: '必要驗收項目仍有未知結果，尚未達成就緒條件。',
    STATE_NOT_ALLOWED: '目前狀態不允許此操作。',
    FENCE_MISSING: '此 job 未持有節點 fence，無法推進。',
    RECOVERY_EVIDENCE_REQUIRED: '不符合復原證據要求（需原本 boot-failed 且已寫入的 job）。',
    ERASE_EVIDENCE_INCOMPLETE: '擦除證據不完整（需 6/6 磁碟皆完成）。',
    POST_ERASE_INVENTORY_REQUIRED: '擦除完成後需要新的盤點，才能建立 RAID。',
    INVENTORY_STALE: '盤點資料已過期或世代（generation）不符。',
    MEDIA_NOT_IDLE: '節點電源需為關閉，媒體操作才能進行。',
    MAINTENANCE_ACTIVE: '節點處於維護模式。',
    OBSERVATION_STALE: '節點觀測資料已過期（超過 15 分鐘）。',
    RAID_LAYOUT_REQUIRED: '需先建立 RAID 佈局。',
    DEPLOYMENT_INPUTS_INCOMPLETE: '部署前置條件不足（需要 RAID 與 VIF）。',
    WRONG_IMAGE_PURPOSE: '映像用途需為 os。',
    UNPUBLISHED_INPUT: '所選模板需皆為已發布狀態，且四種 kind 各一個。',
    TEMPLATE_REFS_REQUIRED: '需選滿四種 kind（raid/configdrive/erase/acceptance）各一個模板。',
    SCHEMA_INVALID: '輸入格式不符合伺服器 schema。',
    NOT_FOUND: '找不到對應資源。',
    PLAN_BLOCKED: '計畫被政策阻擋（reasons 不為空），無法核准／提交。',
    IDEMPOTENCY_KEY_REQUIRED: 'Idempotency key 格式不正確。',
    DRAFT_CONFLICT: '草稿已被改變或非本角色建立，revision 不符。',
    CLOCK_UNCERTAIN: '時鐘回退或時間證據無效：停止所有寫入操作，保留 fence 與資料；重新連線／重啟不會解除此鎖。',
    STORAGE_UNAVAILABLE: '資料保存失敗：停止寫入操作，不自動重送；保留資料庫與紀錄供後續檢查。',
    PROFILE_CHANGED: '凍結的 profile 版本／digest 不符，禁止推進。',
    PROFILE_INVALID: 'Profile kind 或設定不符合平台政策。',
    LEGACY_PROFILE_UNPINNED: '此歷史 plan 沒有凍結 profile，不可執行；保留舊結果，另建新計畫。',
    PLAN_ALREADY_SUBMITTED: '此計畫已有任務，不能再次核准／建立第二個 job；需新 plan。',
  }
  return map[raw] ?? raw
}

async function connect() {
  busy.connect = true; error.value = ''
  try { await offlineApi.connect(); connected.value = true; await loadDashboard() }
  catch (e) { connected.value = false; error.value = describeError(e) }
  finally { busy.connect = false }
}

async function loadDashboard(clearError = false) {
  busy.dashboard = true
  if (clearError) error.value = ''
  try {
    dashboard.value = await offlineApi.dashboard()
    mutationFault.value = dashboard.value.runtime?.blocked ?? true
    if (currentPlan.value) currentPlan.value = dashboard.value.plans.find(p => p.id === currentPlan.value?.id) ?? currentPlan.value
    if (currentApproval.value) currentApproval.value = dashboard.value.approvals.find(a => a.id === currentApproval.value?.id) ?? currentApproval.value
    if (!imageId.value) imageId.value = dashboard.value.images.find(i => i.purpose === 'os')?.id ?? ''
    for (const kind of TEMPLATE_KINDS) {
      if (!templateIds[kind]) templateIds[kind] = dashboard.value.templates.find(t => t.kind === kind && t.state === 'published')?.id ?? ''
    }
    if (selectedNodeId.value) await refreshEligibility()
  } catch (e) { error.value = describeError(e) }
  finally { busy.dashboard = false }
}

onMounted(connect)

// --- Node selection / registration / eligibility ---
const selectedNodeId = ref<string | null>(null)
const newNodeName = ref('sim-')
const eligibility = ref<Eligibility[]>([])
const selectedNode = computed(() => dashboard.value?.nodes.find(n => n.id === selectedNodeId.value) ?? null)
const acceptanceCatalogLabels = computed(() => {
  const map: Record<string, string> = {}
  for (const c of dashboardExt.value?.acceptance_checks ?? []) map[c.check_id] = c.label
  return map
})
const acceptanceCheckRows = computed(() => (selectedNode.value?.checks ?? []).map((c: CheckMeta) => ({
  check_id: c.check_id,
  label: c.label ?? acceptanceCatalogLabels.value[c.check_id] ?? c.check_id,
  required: c.required,
  result: c.result,
  waiting: c.waiting,
  reason_code: c.reason_code ?? null,
  generation: c.deployment_generation,
})))
const canOperate = computed(() => connected.value && !mutationFault.value && !dashboard.value?.runtime?.blocked && offlineActor.value === 'operator' && !busyAny.value)
const canApprove = computed(() => connected.value && !mutationFault.value && !dashboard.value?.runtime?.blocked && offlineActor.value === 'approver' && !busyAny.value)

async function refreshEligibility() {
  if (!selectedNodeId.value) { eligibility.value = []; return }
  busy.eligibility = true
  try { eligibility.value = await offlineApi.eligibility(selectedNodeId.value) }
  catch (e) { error.value = describeError(e) }
  finally { busy.eligibility = false }
}

async function onNodeSelect() { await refreshEligibility() }
async function observeNode() {
  if (!selectedNodeId.value) return
  busy.node = true; error.value = ''
  try { await offlineApi.observe(selectedNodeId.value); await loadDashboard() }
  catch (e) { error.value = describeError(e) }
  finally { busy.node = false }
}

async function registerNode() {
  busy.node = true; error.value = ''
  try {
    const node = await offlineApi.register(newNodeName.value)
    await loadDashboard()
    selectedNodeId.value = node.id
    await refreshEligibility()
  } catch (e) { error.value = describeError(e) }
  finally { busy.node = false }
}

function suggestOperation(node: SimNode | null): string | null {
  if (!node) return null
  if (node.maintenance) return 'maintenance_clear'
  switch (node.provision) {
    case 'enroll': return 'node_manage'
    case 'manageable': {
      if (!node.inventory || node.inventory.generation !== node.generation) return 'inventory_inspect'
      if (!node.erase_proof || node.erase_proof.generation !== node.generation || node.erase_proof.completed !== 6) return 'native_erase'
      if (node.inventory.node_revision <= node.erase_proof.node_revision) return 'inventory_inspect'
      if (!node.raid) return 'raid_build'
      return 'node_provide'
    }
    case 'available': return node.vif ? 'os_deploy' : 'vif_bind'
    case 'active': return 'acceptance_check'
    case 'clean failed': case 'inspect failed': return 'failure_manage'
    case 'deploy failed': return 'power_on'
    default: return null
  }
}
const suggestedOperation = computed(() => suggestOperation(selectedNode.value))
function operationLabel(op: string | null) {
  if (!op) return ''
  return dashboard.value?.operations.find(o => o.operation === op)?.label ?? op
}
function applySuggestion() { if (suggestedOperation.value) operation.value = suggestedOperation.value }

// --- Plan / approval / submit ---
const operation = ref('node_manage')
const fault = ref('success')
const imageId = ref('')
const timeoutProfileId = ref('sim-timeout-default-v1')
const acceptanceProfileId = ref('sim-acceptance-basic-v1')
const templateIds = reactive<Record<string, string>>({ raid: '', configdrive: '', erase: '', acceptance: '' })
const currentPlan = ref<SimPlan | null>(null)
const currentApproval = ref<SimApproval | null>(null)
const submitKey = computed(() => currentPlan.value?.id ?? '')

// Legacy 7-fault fallback when an older server has no acceptance-matrix catalog.
const legacyFaultOptions = computed(() => (dashboard.value?.faults ?? ['success']).filter(id => !isAcceptanceFaultId(id)))
const acceptanceFaultOptions = computed(() => (
  ACCEPTANCE_FAULT_OPERATIONS.includes(operation.value) ? (dashboardExt.value?.acceptance_scenarios ?? []) : []
))
// Changing the (not-yet-frozen) operation select never touches an already-frozen plan's fault.
watch(operation, (op) => {
  if (isAcceptanceFaultId(fault.value) && !ACCEPTANCE_FAULT_OPERATIONS.includes(op)) fault.value = 'success'
})

function selectedTemplateIds() { return TEMPLATE_KINDS.map(k => templateIds[k]).filter((value): value is string => typeof value === 'string' && value.length > 0) }

async function freezePlan() {
  if (!selectedNodeId.value) return
  busy.plan = true; error.value = ''
  try {
    const plan = await offlineApi.plan({ node_id: selectedNodeId.value, operation: operation.value, fault: fault.value, image_id: imageId.value, template_ids: selectedTemplateIds(), timeout_profile_id: timeoutProfileId.value, acceptance_profile_id: acceptanceProfileId.value })
    currentPlan.value = plan; currentApproval.value = null
    await loadDashboard(); await refreshEligibility()
  } catch (e) { error.value = describeError(e) }
  finally { busy.plan = false }
}

async function approvePlan() {
  if (!currentPlan.value) return
  busy.approve = true; error.value = ''
  try { currentApproval.value = await offlineApi.approve(currentPlan.value); await loadDashboard() }
  catch (e) { error.value = describeError(e) }
  finally { busy.approve = false }
}

async function submitJob() {
  if (!currentPlan.value || !currentApproval.value) return
  busy.submit = true; error.value = ''
  try {
    // submitKey is derived from the frozen plan id: stable across retries, no new key on an unknown-result error.
    const job = await offlineApi.submit(currentPlan.value, currentApproval.value, submitKey.value)
    await loadDashboard(); await refreshEligibility(); await loadJobDetails(job.id)
    activeTab.value = 'jobs'
  } catch (e) { error.value = describeError(e) }
  finally { busy.submit = false }
}

function pickPlan(planId: string) {
  const plan = dashboard.value?.plans.find(p => p.id === planId) ?? null
  currentPlan.value = plan
  currentApproval.value = plan ? (dashboard.value?.approvals.find(a => a.plan_id === plan.id && !a.consumed_by) ?? dashboard.value?.approvals.find(a => a.plan_id === plan.id) ?? null) : null
  if (plan) { selectedNodeId.value = plan.node_id; operation.value = plan.operation; fault.value = plan.fault; timeoutProfileId.value = plan.refs.profiles?.timeout.id ?? 'sim-timeout-default-v1'; acceptanceProfileId.value = plan.refs.profiles?.acceptance.id ?? 'sim-acceptance-basic-v1'; refreshEligibility() }
}

// --- Templates / images ---
const draftKind = ref<string>('raid')
const draftContentText = ref('{}')
const draftBaseId = ref('')
const lastDraft = ref<DraftWithDiff | null>(null)
const editingDraft = ref<SimTemplate | null>(null)
const editContentText = ref('')
const newImageName = ref('sim-')
const newImagePurpose = ref<'os' | 'ipa_kernel' | 'ipa_ramdisk'>('os')

const draftDefaultContent = computed(() => JSON.stringify(dashboard.value?.templateDefaults?.[draftKind.value] ?? {}, null, 2))
function publishedTemplates(kind: string) { return dashboard.value?.templates.filter(t => t.kind === kind && t.state === 'published') ?? [] }

async function createDraft() {
  busy.draft = true; error.value = ''
  try {
    const content = JSON.parse(draftContentText.value)
    lastDraft.value = await offlineApi.draft(draftKind.value, content, draftBaseId.value || undefined) as DraftWithDiff
    await loadDashboard()
  } catch (e) { error.value = e instanceof SyntaxError ? '草稿 JSON 格式錯誤，請檢查內容。' : describeError(e) }
  finally { busy.draft = false }
}

function startEditDraft(draft: SimTemplate) { editingDraft.value = draft; editContentText.value = JSON.stringify(draft.content, null, 2) }

async function saveEditDraft() {
  if (!editingDraft.value) return
  const draft = editingDraft.value
  busy.draftEdit = true; error.value = ''
  try {
    const content = JSON.parse(editContentText.value)
    editingDraft.value = await offlineApi.editDraft(draft, content)
    await loadDashboard()
  } catch (e) { error.value = e instanceof SyntaxError ? '草稿 JSON 格式錯誤，請檢查內容。' : describeError(e) }
  finally { busy.draftEdit = false }
}

async function publishDraft(draft: SimTemplate) {
  busy.publish = true; error.value = ''
  try {
    await offlineApi.publish(draft)
    if (editingDraft.value?.id === draft.id) editingDraft.value = null
    await loadDashboard(); if (selectedNodeId.value) await refreshEligibility()
  } catch (e) { error.value = describeError(e) }
  finally { busy.publish = false }
}

async function retireTemplate(templateId: string) {
  busy.retire = true; error.value = ''
  try { await offlineApi.retire(templateId); await loadDashboard(); if (selectedNodeId.value) await refreshEligibility() }
  catch (e) { error.value = describeError(e) }
  finally { busy.retire = false }
}

async function addImage() {
  busy.image = true; error.value = ''
  try { await offlineApi.addImage(newImageName.value, newImagePurpose.value); await loadDashboard() }
  catch (e) { error.value = describeError(e) }
  finally { busy.image = false }
}

// --- Jobs / events / artifacts / advance / stop / reconcile / recovery ---
const selectedJobId = ref<string | null>(null)
const jobDetails = ref<SimDetails | null>(null)
const recentJobsFirst = computed(() => dashboard.value ? [...dashboard.value.jobs].reverse() : [])
const canAdvanceJob = computed(() => !!jobDetails.value && ['queued', 'running'].includes(jobDetails.value.job.state))
const isTerminalJob = computed(() => !!jobDetails.value && TERMINAL_STATES.includes(jobDetails.value.job.state))
const canReconcileJob = computed(() => !!jobDetails.value && ['reconciling', 'awaiting_operator'].includes(jobDetails.value.job.state))
const canRecoverJob = computed(() => !!jobDetails.value && jobDetails.value.job.state === 'failed' && jobDetails.value.job.reason === 'BOOT_FAILED_AFTER_WRITE')

async function loadJobDetails(jobId: string, clearError = false) {
  busy.details = true
  if (clearError) error.value = ''
  try { jobDetails.value = await offlineApi.details(jobId); selectedJobId.value = jobId }
  catch (e) { error.value = describeError(e) }
  finally { busy.details = false }
}

async function advanceOnce() {
  if (!selectedJobId.value) return
  const jobId = selectedJobId.value
  busy.advance = true; error.value = ''
  try {
    await offlineApi.advance(jobId)
    await loadJobDetails(jobId); await loadDashboard(); if (selectedNodeId.value) await refreshEligibility()
  } catch (e) { error.value = describeError(e) }
  finally { busy.advance = false }
}

async function finishBounded() {
  if (!selectedJobId.value) return
  const jobId = selectedJobId.value
  busy.finish = true; error.value = ''
  try {
    for (let tick = 0; tick < MAX_TICKS; tick++) {
      const job = await offlineApi.advance(jobId)
      if (TERMINAL_STATES.includes(job.state) || job.state === 'reconciling' || job.state === 'awaiting_operator') break
    }
  } catch (e) {
    // An unknown-result error stops the bounded run immediately; it never loops or retries blindly.
    error.value = describeError(e)
  } finally {
    await loadJobDetails(jobId); await loadDashboard(); if (selectedNodeId.value) await refreshEligibility()
    busy.finish = false
  }
}

async function stopJob() {
  if (!selectedJobId.value) return
  const jobId = selectedJobId.value
  busy.stop = true; error.value = ''
  try { await offlineApi.stop(jobId); await loadJobDetails(jobId); await loadDashboard() }
  catch (e) { error.value = describeError(e) }
  finally { busy.stop = false }
}

async function reconcileJob() {
  if (!selectedJobId.value) return
  const jobId = selectedJobId.value
  busy.reconcile = true; error.value = ''
  try { await offlineApi.reconcile(jobId); await loadJobDetails(jobId); await loadDashboard() }
  catch (e) { error.value = describeError(e) }
  finally { busy.reconcile = false }
}

async function createRecoveryPlan() {
  if (!selectedJobId.value) return
  busy.recovery = true; error.value = ''
  try {
    const plan = await offlineApi.recoveryPlan(selectedJobId.value, { image_id: imageId.value, template_ids: selectedTemplateIds() })
    currentPlan.value = plan; currentApproval.value = null; operation.value = 'power_on'
    selectedNodeId.value = plan.node_id
    await loadDashboard(); await refreshEligibility()
    activeTab.value = 'workflow'
  } catch (e) { error.value = describeError(e) }
  finally { busy.recovery = false }
}

// Independent diagnostic models only. No lab report can resume/unlock a workbench job.
const crashCases = ref<CrashCase[]>([])
const crashRuns = ref<CrashRun[]>([])
const crashCaseId = ref('C7')
const crashRun = ref<CrashRun | null>(null)
async function loadCrashLab() {
  if (busy.labLoad) return
  busy.labLoad = true; error.value = ''
  try {
    const [cases, runs] = await Promise.all([offlineApi.crashCases(), offlineApi.crashRuns()])
    crashCases.value = cases; crashRuns.value = runs
    if (crashRun.value) crashRun.value = runs.find(run => run.id === crashRun.value?.id) ?? crashRun.value
  } catch (e) { error.value = e instanceof OfflineApiError && e.message === 'NOT_FOUND' ? '目前服務尚未載入故障驗證功能；請重新啟動服務後按「重新連線」。既有資料不需刪除。' : describeError(e) }
  finally { busy.labLoad = false }
}
async function openCrashLab() { activeTab.value = 'lab'; await loadCrashLab() }
function pickCrashRun(run: CrashRun) { crashRun.value = run; crashCaseId.value = run.case_id }
async function runCrashLab() {
  busy.labRun = true; error.value = ''
  try {
    crashRun.value = await offlineApi.runCrashCase(crashCaseId.value)
    await loadCrashLab(); await loadDashboard()
  } catch (e) { error.value = describeError(e) }
  finally { busy.labRun = false }
}
</script>

<template>
  <div class="page offline-workbench" data-testid="offline-workbench">
    <div class="page-heading">
      <h1>流程工作台</h1>
      <p>建立操作計畫、核准任務並追蹤執行結果。</p>
    </div>

    <div class="panel compact">
      <div class="row">
        <label>操作角色
          <select data-testid="offline-role" v-model="offlineActor" :disabled="busyAny">
            <option value="viewer">viewer（唯讀）</option>
            <option value="operator">operator</option>
            <option value="approver">approver</option>
          </select>
        </label>
        <button type="button" @click="connect" :disabled="busyAny">{{ busy.connect ? '連線中…' : '重新連線' }}</button>
        <button type="button" @click="loadDashboard(true)" :disabled="busyAny || !connected">{{ busy.dashboard ? '讀取中…' : '重新讀取儀表板' }}</button>
        <span class="status" :class="connected ? 'ok' : 'warn'">{{ connected ? '已連線' : '尚未連線' }}</span>
      </div>
      <p v-if="dashboard" class="hint">服務重啟後請重新連線；已提交的任務不會自動重送。</p>
    </div>

    <div v-if="error" class="panel error-panel" data-testid="offline-error">{{ error }}</div>
    <div v-if="dashboard?.runtime?.blocked" class="panel error-panel" data-testid="offline-runtime-blocked" role="alert">
      {{ dashboard.runtime.reason }}：服務目前為唯讀，禁止新的寫入操作。系統不會自動重送、也不會解除 fence；重新連線或重啟都不會清除已保存的故障鎖，且沒有重置端點。保留資料供後續檢查。
    </div>

    <div class="tabs">
      <button type="button" :class="{ active: activeTab === 'workflow' }" @click="activeTab = 'workflow'">工作流程</button>
      <button type="button" :class="{ active: activeTab === 'templates' }" @click="activeTab = 'templates'">範本與映像</button>
      <button type="button" :class="{ active: activeTab === 'jobs' }" @click="activeTab = 'jobs'">任務與證據</button>
      <button type="button" :class="{ active: activeTab === 'audit' }" @click="activeTab = 'audit'">稽核與告警</button>
      <button type="button" data-testid="offline-crash-tab" :class="{ active: activeTab === 'lab' }" @click="openCrashLab" :disabled="busyAny">故障驗證</button>
    </div>

    <section v-show="activeTab === 'lab'" class="panel" data-testid="offline-crash-lab">
      <h2>故障驗證：C1～C8</h2>
      <p class="hint">檢查故障切點、恢復紀錄與資源隔離。驗證結果獨立保存，不影響既有任務。</p>
      <div class="row">
        <label>固定情境
          <select data-testid="offline-crash-case" v-model="crashCaseId" :disabled="busyAny">
            <option v-for="c in crashCases" :key="c.id" :value="c.id">{{ c.id }} · {{ c.title }}</option>
          </select>
        </label>
        <button type="button" data-testid="offline-crash-run" @click="runCrashLab" :disabled="!canOperate || !crashCases.length">{{ busy.labRun ? '執行中…' : '執行故障驗證' }}</button>
        <button type="button" @click="loadCrashLab" :disabled="busyAny">重新讀取驗證紀錄</button>
      </div>
      <p>{{ crashCases.find(c => c.id === crashCaseId)?.description }}</p>
      <div v-if="crashRun" data-testid="offline-crash-result">
        <h3>{{ crashRun.case_id }} · {{ crashRun.title }}</h3>
        <p>情境檢查：checks={{ crashRun.outcome }} · id={{ crashRun.id }}</p>
        <p>呼叫紀錄={{ crashRun.external.calls }}；阻擋延遲呼叫={{ crashRun.external.late_calls_prevented }}；舊發送者已撤銷={{ crashRun.external.sender_revoked }}；effect={{ crashRun.external.effect_state }}</p>
        <p class="warn">呼叫次數不代表作業已停止。</p>
        <div class="crash-table"><table>
          <thead><tr><th>階段</th><th>job／域診斷</th><th>intent</th><th>fence</th><th>平台 claim count</th><th>deadline tick</th><th>原結果</th></tr></thead>
          <tbody><tr v-for="stage in (['before', 'recovered', 'final'] as const)" :key="stage"><td>{{ stage }}</td><td>{{ crashRun[stage].job_state }}</td><td>{{ crashRun[stage].intent_state }}</td><td>{{ crashRun[stage].fence }}</td><td>{{ crashRun[stage].submission_count }}</td><td>{{ crashRun[stage].deadline_tick ?? '未開始' }}</td><td>{{ crashRun[stage].original_result }}</td></tr></tbody>
        </table></div>
        <h3>驗證項目</h3>
        <ul class="crash-checks"><li v-for="(check, index) in crashRun.checks" :key="index" :class="check.pass ? 'pass' : 'fail'">{{ check.pass ? 'pass' : 'fail' }} · {{ platformText(check.name) }} · {{ platformText(check.detail) }}</li></ul>
        <h3>故障與恢復紀錄</h3>
        <ol><li v-for="item in crashRun.trace" :key="item.seq">#{{ item.seq }} {{ item.actor }} · {{ item.action }} · {{ platformText(item.detail) }}</li></ol>
      </div>
      <h3>已保存驗證紀錄（重新開啟頁面可重讀；系統不會自動重跑）</h3>
      <ul data-testid="offline-crash-history"><li v-for="run in crashRuns" :key="run.id"><button type="button" @click="pickCrashRun(run)">{{ run.case_id }} · {{ run.outcome }} · {{ run.id }}</button></li></ul>
    </section>

    <!-- 工作流程 -->
    <section v-show="activeTab === 'workflow'" class="panel">
      <h2>節點</h2>
      <div class="row">
        <label>新節點名稱（需以 sim- 開頭）
          <input data-testid="offline-new-node-name" v-model="newNodeName" placeholder="sim-node-x" />
        </label>
        <button type="button" data-testid="offline-register-node" @click="registerNode" :disabled="!canOperate || busy.node">{{ busy.node ? '登記中…' : '登記節點（入庫）' }}</button>
      </div>
      <div class="row">
        <label>選擇節點
          <select data-testid="offline-node" v-model="selectedNodeId" @change="onNodeSelect">
            <option :value="null">（未選擇）</option>
            <option v-for="n in dashboard?.nodes ?? []" :key="n.id" :value="n.id">{{ n.name }} · {{ n.id }}</option>
          </select>
        </label>
        <button type="button" @click="refreshEligibility" :disabled="!selectedNodeId || busy.eligibility">{{ busy.eligibility ? '更新中…' : '重新整理操作可用性' }}</button>
        <button type="button" data-testid="offline-observe" @click="observeNode" :disabled="!selectedNodeId || !canOperate">重新觀測（不刷新盤點資料／不解除 fence）</button>
      </div>

      <div v-if="selectedNode" class="node-state">
        <p><strong>六維狀態：</strong>asset={{ selectedNode.asset_status ?? 'registered（尚無資產狀態）' }} ／ provision={{ selectedNode.provision }} ／ power={{ selectedNode.power }} ／ job={{ [...(dashboard?.jobs ?? [])].reverse().find(j => j.node_id === selectedNode?.id)?.state ?? 'unknown（未有任務）' }} ／ readiness={{ selectedNode.readiness }} ／ health={{ selectedNode.health }}</p>
        <p>maintenance={{ selectedNode.maintenance }} ／ revision={{ selectedNode.revision }} ／ generation={{ selectedNode.generation }}</p>
        <p>readiness={{ selectedNode.readiness }} ／ workload_ready={{ selectedNode.workload_ready }} ／ vif={{ selectedNode.vif }} ／ write_completed={{ selectedNode.write_completed }}</p>
        <p>RAID：{{ selectedNode.raid ? selectedNode.raid.layout + '／sync=' + selectedNode.raid.sync : '（尚未建立）' }}</p>
        <p>盤點：{{ selectedNode.inventory ? 'generation=' + selectedNode.inventory.generation + ' revision=' + selectedNode.inventory.node_revision + ' @' + selectedNode.inventory.collected_at : '（尚未盤點）' }}</p>
        <p>擦除證據：{{ selectedNode.erase_proof ? 'generation=' + selectedNode.erase_proof.generation + ' completed=' + selectedNode.erase_proof.completed + '/6' : '（無）' }}</p>
        <p v-if="selectedNode.checks?.length">固定驗收（AX-01~12）：
          <span v-for="c in selectedNode.checks" :key="c.check_id" :class="c.result">{{ c.check_id }}={{ c.result }}{{ c.waiting ? '(waiting)' : '' }} </span>
        </p>
      </div>

      <div v-if="selectedNode && acceptanceCheckRows.length" class="ax-table" data-testid="offline-acceptance-checks">
        <h3>驗收矩陣明細</h3>
        <table>
          <thead><tr><th>id</th><th>label</th><th>required</th><th>result</th><th>waiting</th><th>reason_code</th><th>generation</th></tr></thead>
          <tbody>
            <tr v-for="c in acceptanceCheckRows" :key="c.check_id">
              <td>{{ c.check_id }}</td>
              <td>{{ c.label }}</td>
              <td>{{ c.required === undefined ? '—' : c.required }}</td>
              <td :class="c.result">{{ c.result }}</td>
              <td>{{ c.waiting }}</td>
              <td>{{ c.reason_code ?? '（無）' }}</td>
              <td>{{ c.generation ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="selectedNodeId" class="eligibility-list">
        <h3>操作可用性</h3>
        <p class="hint">目前不限制節點 provision／電源目標狀態或觀測是否過期；仍會檢查必要輸入、核准、fence 與未知任務的隔離。</p>
        <ul data-testid="offline-eligibility-list">
          <li v-for="e in eligibility" :key="e.operation" :class="{ allowed: e.allowed, blocked: !e.allowed }">
            <strong>{{ platformText(e.label) }}</strong>（{{ e.operation }}）：{{ e.allowed ? '可用' : '禁止 — ' + e.reasons.join('、') }}
          </li>
        </ul>
      </div>

      <div v-if="suggestedOperation" class="hint">
        建議下一階段：{{ operationLabel(suggestedOperation) }}（{{ suggestedOperation }}）
        <button type="button" @click="applySuggestion">套用建議</button>
      </div>

      <h2>凍結計畫</h2>
      <div class="row">
        <label>操作
          <select data-testid="offline-operation" v-model="operation">
            <option v-for="o in (dashboard?.operations ?? []).filter(o => !['asset_register', 'failure_reconcile'].includes(o.operation))" :key="o.operation" :value="o.operation">{{ platformText(o.label) }}（{{ o.operation }}）</option>
          </select>
        </label>
        <label>故障情境（用於故障驗證）
          <select data-testid="offline-fault" v-model="fault">
            <optgroup v-if="acceptanceFaultOptions.length" label="驗收矩陣故障（AX-01~12）">
              <option v-for="s in acceptanceFaultOptions" :key="s.id" :value="s.id">{{ s.label }}</option>
            </optgroup>
            <optgroup label="一般故障情境">
              <option v-for="f in legacyFaultOptions" :key="f" :value="f">{{ f }}</option>
            </optgroup>
          </select>
        </label>
      </div>
      <div class="row">
        <label>OS 映像
          <select v-model="imageId">
            <option value="">（未選）</option>
            <option v-for="i in dashboard?.images.filter(i => i.purpose === 'os') ?? []" :key="i.id" :value="i.id">{{ i.name }} · {{ i.id }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label>Timeout profile（凍結版本）
          <select data-testid="offline-timeout-profile" v-model="timeoutProfileId">
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'timeout') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }} · step={{ Number(p.content.step_timeout_ms) / 1000 }}秒</option>
          </select>
        </label>
        <label>Acceptance profile（必須完整 AX-01~12）
          <select data-testid="offline-acceptance-profile" v-model="acceptanceProfileId">
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'acceptance') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label v-for="kind in TEMPLATE_KINDS" :key="kind">{{ kind }} 範本
          <select v-model="templateIds[kind]">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates(kind)" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
      </div>
      <button type="button" data-testid="offline-freeze-plan" @click="freezePlan" :disabled="!selectedNodeId || !canOperate || busy.plan">{{ busy.plan ? '凍結中…' : '凍結計畫（Freeze Plan）' }}</button>

      <div v-if="dashboard?.plans.length" class="row">
        <label>從儀表板選擇既有 Plan（reload 後恢復情境）
          <select data-testid="offline-pick-plan" @change="pickPlan(($event.target as HTMLSelectElement).value)">
            <option value="">（未選）</option>
            <option v-for="p in [...dashboard.plans].reverse()" :key="p.id" :value="p.id">{{ p.operation }} · {{ p.state }} · {{ p.id }}</option>
          </select>
        </label>
      </div>

      <div v-if="currentPlan" class="plan-panel">
        <h3>目前計畫</h3>
        <p>id={{ currentPlan.id }} ／ state={{ currentPlan.state }} ／ fault={{ currentPlan.fault }} ／ digest={{ currentPlan.digest }}</p>
        <p v-if="currentPlan.reasons.length" class="warn">阻擋原因：{{ currentPlan.reasons.join('、') }}</p>
        <p>影響範圍：{{ currentPlan.node_id }} · {{ currentPlan.operation }}；逾期時間：{{ currentPlan.expires_at }}</p>
        <p>步驟：{{ currentPlan.steps.map(platformText).join(' → ') }}</p>
        <p>refs.image={{ currentPlan.refs.image.id }}（{{ currentPlan.refs.image.digest }}）</p>
        <p data-testid="offline-frozen-profiles">profiles={{ currentPlan.refs.profiles?.timeout.id ?? 'legacy-unpinned' }} ／ {{ currentPlan.refs.profiles?.acceptance.id ?? 'legacy-unpinned' }}；版本與 digest 皆綁入 plan。</p>
        <ul>
          <li v-for="t in currentPlan.refs.templates" :key="t.id">{{ t.kind }}：{{ t.id }}（{{ t.digest }}）</li>
        </ul>
        <button type="button" data-testid="offline-approve-plan" @click="approvePlan" :disabled="currentPlan.state !== 'frozen' || !canApprove || busy.approve">{{ busy.approve ? '核准中…' : '核准計畫（approver）' }}</button>
      </div>

      <div v-if="currentApproval" class="approval-panel">
        <h3>目前核准</h3>
        <p>id={{ currentApproval.id }} ／ actor={{ currentApproval.actor }} ／ consumed_by={{ currentApproval.consumed_by ?? '（未使用）' }}</p>
        <p class="hint">Idempotency key（穩定，綁定此 plan，不因未知結果而更換）：<code>{{ submitKey }}</code></p>
        <button type="button" data-testid="offline-submit-job" @click="submitJob"
          :disabled="!currentPlan || currentPlan.state !== 'frozen' || currentApproval.plan_id !== currentPlan.id || !!currentApproval.consumed_by || !canOperate || busy.submit">
          {{ busy.submit ? '提交中…' : '提交任務（operator，同 key 可安全重試）' }}
        </button>
      </div>
    </section>

    <!-- 範本與映像 -->
    <section v-show="activeTab === 'templates'" class="panel">
      <h2>模板草稿</h2>
      <div class="row">
        <label>kind
          <select data-testid="offline-draft-kind" v-model="draftKind">
            <option v-for="k in TEMPLATE_KINDS" :key="k" :value="k">{{ k }}</option>
          </select>
        </label>
        <label>基準（diff baseline，選填）
          <select v-model="draftBaseId">
            <option value="">（無基準）</option>
            <option v-for="t in publishedTemplates(draftKind)" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
        <button type="button" @click="draftContentText = draftDefaultContent">套用此 kind 預設內容</button>
      </div>
      <textarea data-testid="offline-draft-content" aria-label="模板草稿 JSON" v-model="draftContentText" rows="6" class="json-area"></textarea>
      <button type="button" data-testid="offline-create-draft" @click="createDraft" :disabled="!canOperate || busy.draft">{{ busy.draft ? '建立中…' : '建立草稿' }}</button>

      <div v-if="lastDraft" class="hint">
        <p>最新草稿：{{ lastDraft.id }}（digest={{ lastDraft.digest }}）</p>
        <div v-if="lastDraft.diff">
          <p>baseline → after diff：</p>
          <pre class="json-area">{{ JSON.stringify(lastDraft.diff, null, 2) }}</pre>
        </div>
      </div>

      <h3>草稿清單</h3>
      <ul>
        <li v-for="d in dashboard?.drafts ?? []" :key="d.id">
          {{ d.kind }} · {{ d.id }} · state={{ d.state }} · revision={{ d.revision }} · digest={{ d.digest }}
          <button v-if="d.state === 'draft'" type="button" @click="startEditDraft(d)" :disabled="!canOperate">編輯</button>
          <button v-if="d.state === 'draft'" type="button" :data-testid="'offline-publish-' + d.id" @click="publishDraft(d)" :disabled="!canApprove || busy.publish">發布</button>
        </li>
      </ul>

      <div v-if="editingDraft" class="edit-panel">
        <h3>編輯草稿 {{ editingDraft.id }}（revision={{ editingDraft.revision }}）</h3>
        <textarea v-model="editContentText" rows="6" class="json-area"></textarea>
        <button type="button" @click="saveEditDraft" :disabled="!canOperate || busy.draftEdit">{{ busy.draftEdit ? '儲存中…' : '儲存修改' }}</button>
      </div>

      <h2>已發布模板</h2>
      <ul>
        <li v-for="t in dashboard?.templates ?? []" :key="t.id">
          {{ t.kind }} · v{{ t.version }} · {{ t.id }} · state={{ t.state }} · digest={{ t.digest }}
          <button v-if="t.state === 'published'" type="button" @click="retireTemplate(t.id)" :disabled="!canApprove || busy.retire">停用（retire）</button>
        </li>
      </ul>

      <h2>驗收與逾時設定</h2>
      <ul data-testid="offline-profiles">
        <li v-for="p in dashboard?.profiles ?? []" :key="p.id">{{ p.kind }} · {{ p.id }} · v{{ p.version }} · digest={{ p.digest }} · {{ platformText(p.qualification) }}<pre class="json-area">{{ JSON.stringify(p.content, null, 2) }}</pre></li>
      </ul>

      <h2>映像 metadata 登記（不含檔案上傳）</h2>
      <div class="row">
        <label>名稱<input v-model="newImageName" placeholder="sim-image-x" /></label>
        <label>用途
          <select v-model="newImagePurpose">
            <option value="os">os</option>
            <option value="ipa_kernel">ipa_kernel</option>
            <option value="ipa_ramdisk">ipa_ramdisk</option>
          </select>
        </label>
        <button type="button" @click="addImage" :disabled="!canOperate || busy.image">{{ busy.image ? '登記中…' : '登記映像' }}</button>
      </div>
      <ul>
        <li v-for="i in dashboard?.images ?? []" :key="i.id">{{ i.name }} · {{ i.purpose }} · {{ i.id }} · digest={{ i.digest }} · 資格={{ platformText(i.qualification) }} · 檔案驗證={{ i.bytes_verified ? '已驗證' : '未驗證' }}</li>
      </ul>
    </section>

    <!-- 任務與證據 -->
    <section v-show="activeTab === 'jobs'" class="panel">
      <h2>任務清單</h2>
      <ul class="job-list">
        <li v-for="j in recentJobsFirst" :key="j.id">
          <button type="button" @click="loadJobDetails(j.id, true)" :class="{ active: selectedJobId === j.id }">{{ j.operation }} · {{ j.state }} · {{ j.id }}</button>
        </li>
      </ul>

      <div v-if="jobDetails" class="job-detail" data-testid="offline-job-detail">
        <h3>任務詳情 {{ jobDetails.job.id }}</h3>
        <p>state={{ jobDetails.job.state }} ／ outcome={{ jobDetails.job.outcome }} ／ original_result={{ jobDetails.job.original_result }} ／ reason={{ jobDetails.job.reason ?? '（無）' }}</p>
        <p>fence={{ jobDetails.job.fence }} ／ plan_id={{ jobDetails.job.plan_id }} ／ plan_digest={{ jobDetails.job.plan_digest }} ／ index={{ jobDetails.job.index }} ／ stop_after_current_step={{ jobDetails.job.stop_after_current_step }}</p>
        <p>original_job_id={{ jobDetails.job.original_job_id ?? '（無）' }} ／ recovery_job_ids={{ jobDetails.job.recovery_job_ids.join('、') || '（無）' }}</p>

        <h4>步驟（單次 claim／deadline）</h4>
        <ul>
          <li v-for="s in jobDetails.job.steps" :key="s.name">
            {{ platformText(s.name) }}：status={{ s.status }} ／ submission_count={{ s.submission_count }} ／ intent={{ s.intent ?? '-' }} ／ started_at={{ s.started_at ?? '-' }} ／ deadline={{ s.deadline ?? '-' }} ／ completed_at={{ s.completed_at ?? '-' }}<span v-if="s.reason"> ／ reason={{ s.reason }}</span>
          </li>
        </ul>

        <div class="row">
          <button type="button" data-testid="offline-advance" @click="advanceOnce" :disabled="!canOperate || !canAdvanceJob || busy.advance">{{ busy.advance ? '推進中…' : '推進一個 tick' }}</button>
          <button type="button" data-testid="offline-finish-job" @click="finishBounded" :disabled="!canOperate || !canAdvanceJob || busy.finish">{{ busy.finish ? '執行中…' : '執行至完成（最多 40 步，遇 terminal／reconciling／awaiting_operator 或未知結果立刻停止，不會重試）' }}</button>
          <button type="button" data-testid="offline-stop" @click="stopJob" :disabled="!canOperate || isTerminalJob || busy.stop">{{ busy.stop ? '處理中…' : '完成當前步驟後停止' }}</button>
          <button type="button" data-testid="offline-reconcile" @click="reconcileJob" :disabled="!canOperate || !canReconcileJob || busy.reconcile">{{ busy.reconcile ? '處理中…' : '唯讀對帳（reconcile）' }}</button>
          <button type="button" data-testid="offline-recovery" @click="createRecoveryPlan" :disabled="!canOperate || !canRecoverJob || busy.recovery">{{ busy.recovery ? '建立中…' : '為 boot-failed 建立復原計畫' }}</button>
        </div>

        <h4>事件（依 seq）</h4>
        <ul>
          <li v-for="e in jobDetails.events" :key="e.seq">#{{ e.seq }} [{{ e.received_at }}] {{ e.type }}：{{ platformText(e.message) }}</li>
        </ul>

        <h4>驗收證據</h4>
        <div v-for="a in jobDetails.artifacts" :key="a.id" class="artifact">
          <p>{{ platformText(a.kind) }} · digest={{ a.digest }}</p>
          <pre class="json-area">{{ evidenceJson(a.payload) }}</pre>
        </div>
      </div>
    </section>

    <!-- 稽核與告警 -->
    <section v-show="activeTab === 'audit'" class="panel">
      <h2>告警佇列</h2>
      <ul>
        <li v-for="a in dashboard?.alerts ?? []" :key="a.id">{{ a.code }} · job={{ a.job_id }} · {{ platformText(a.reason) }} · 投遞={{ platformText(a.delivery) }} · acknowledged={{ a.acknowledged }}</li>
      </ul>
      <h2>稽核紀錄</h2>
      <ul>
        <li v-for="a in dashboard?.audit ?? []" :key="a.seq">#{{ a.seq }} [{{ a.time }}] {{ a.actor }} · {{ platformText(a.action) }} · {{ a.target }} <span v-if="a.detail">· {{ a.detail }}</span></li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.offline-workbench .panel.compact { padding: 0.5rem 0.75rem; }
.offline-workbench .panel { padding: 16px; }
.offline-workbench p, .offline-workbench li, .offline-workbench code { overflow-wrap: anywhere; }
.offline-workbench select, .offline-workbench input { max-width: 100%; }
.offline-workbench button { border: 1px solid #b9cdd7; border-radius: 5px; padding: 7px 11px; cursor: pointer; color: #21666d; background: #fff; }
.offline-workbench button:focus-visible, .offline-workbench select:focus-visible, .offline-workbench input:focus-visible, .offline-workbench textarea:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.offline-workbench .row { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 0.5rem; }
.offline-workbench label { display: flex; flex-direction: column; font-size: 0.85rem; gap: 0.2rem; }
.offline-workbench select, .offline-workbench input, .offline-workbench textarea { font-size: 0.85rem; padding: 0.25rem; }
.offline-workbench .tabs { display: flex; flex-wrap: wrap; gap: 0.25rem; margin: 0.75rem 0; }
.offline-workbench .tabs button { padding: 0.4rem 0.9rem; border: 1px solid #94a3b8; background: #f1f5f9; cursor: pointer; }
.offline-workbench .tabs button.active { background: #0f766e; color: #fff; border-color: #0f766e; }
.offline-workbench .status.ok { color: #0f766e; font-weight: 600; }
.offline-workbench .status.warn { color: #b45309; font-weight: 600; }
.offline-workbench .error-panel { background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; padding: 0.6rem 0.9rem; white-space: pre-wrap; }
.offline-workbench .hint { color: #475569; font-size: 0.85rem; }
.offline-workbench .warn { color: #b45309; }
.offline-workbench ul { list-style: none; padding-left: 0; margin: 0.3rem 0; }
.offline-workbench li { margin-bottom: 0.2rem; font-size: 0.85rem; }
.offline-workbench .eligibility-list li.allowed { color: #0f766e; }
.offline-workbench .eligibility-list li.blocked { color: #94a3b8; }
.offline-workbench .pass { color: #0f766e; display: inline-block; margin-right: 8px; }
.offline-workbench .fail { color: #b91c1c; font-weight: 600; }
.offline-workbench .unknown { color: #b45309; }
.offline-workbench .json-area { width: 100%; font-family: monospace; font-size: 0.8rem; white-space: pre-wrap; background: #f8fafc; border: 1px solid #cbd5e1; padding: 0.4rem; }
.offline-workbench .plan-panel, .offline-workbench .approval-panel, .offline-workbench .edit-panel, .offline-workbench .job-detail { border-top: 1px dashed #cbd5e1; margin-top: 0.6rem; padding-top: 0.6rem; }
.offline-workbench .job-list button { background: none; border: 1px solid #cbd5e1; padding: 0.2rem 0.5rem; margin-bottom: 0.2rem; cursor: pointer; }
.offline-workbench .job-list button.active { background: #0f766e; color: #fff; }
.offline-workbench .artifact { background: #f8fafc; border: 1px solid #e2e8f0; padding: 0.3rem 0.5rem; margin-bottom: 0.4rem; }
.offline-workbench button:disabled { opacity: 0.5; cursor: not-allowed; }
.offline-workbench .crash-table { overflow-x: auto; }
.offline-workbench .crash-table table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
.offline-workbench .crash-table th, .offline-workbench .crash-table td { text-align: left; padding: 8px; border-bottom: 1px solid #e2e8f0; }
.offline-workbench .ax-table { overflow-x: auto; margin-top: 0.5rem; }
.offline-workbench .ax-table table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
.offline-workbench .ax-table th, .offline-workbench .ax-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e2e8f0; }
.offline-workbench .crash-checks li { display: block; margin: 0.4rem 0; }
</style>

