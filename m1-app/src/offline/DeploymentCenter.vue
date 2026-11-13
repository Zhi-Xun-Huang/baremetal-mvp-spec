<script setup lang="ts">
import { ref, computed, reactive, onMounted } from 'vue'
import { offlineApi, offlineActor, OfflineApiError } from './client'
import { platformText, evidenceJson } from './presentation'
import type { OfflineDashboard, SimDetails, DeploymentInput, DeploymentList, DeploymentView, DeploymentRecoveryFault, NotificationSinkMode, RecipeList } from './types'

const TEMPLATE_KINDS = ['raid', 'configdrive', 'erase', 'acceptance'] as const
type SinkMode = NotificationSinkMode
const deploymentApi = offlineApi

function genKey(prefix: string): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return prefix + '-' + (c?.randomUUID ? c.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36))
}

const dashboard = ref<OfflineDashboard | null>(null)
const deploymentList = ref<DeploymentList | null>(null)
const selectedDeployment = ref<DeploymentView | null>(null)
const connected = ref(false)
const mutationFault = ref(false)
const showCreate = ref(true)
const error = ref('')

const busy = reactive({
  connect: false, dashboard: false, list: false, recipes: false, detail: false, registerNode: false, create: false,
  prepare: false, approve: false, run: false, stop: false, retry: false,
  recoveryPrepare: false, recoveryApprove: false, recoveryRun: false,
  send: false, reconcile: false, ack: false, sink: false, jobDetails: false,
})
const busyAny = computed(() => Object.values(busy).some(Boolean))

const runtimeBlocked = computed(() => !!(mutationFault.value || dashboard.value?.runtime?.blocked || selectedDeployment.value?.runtime?.blocked || recipeList.value?.runtime?.blocked))
const canOperate = computed(() => connected.value && !!deploymentList.value && !runtimeBlocked.value && offlineActor.value === 'operator' && !busyAny.value)
const canApprove = computed(() => connected.value && !!deploymentList.value && !runtimeBlocked.value && offlineActor.value === 'approver' && !busyAny.value)

function describeError(e: unknown): string {
  const raw = e instanceof OfflineApiError ? e.message : (e instanceof Error ? e.message : String(e))
  if (raw === 'SESSION_REQUIRED') connected.value = false
  if (raw === 'CLOCK_UNCERTAIN' || raw === 'STORAGE_UNAVAILABLE') mutationFault.value = true
  // Codes beyond this map are shown verbatim rather than guessed at, pending the parent's final error contract.
  const map: Record<string, string> = {
    SESSION_REQUIRED: '連線已失效（伺服器可能已重啟）；請按「重新連線」，系統不會自動重送任何提交。',
    NODE_BUSY: '此機器目前有其他任務保留資源，請先處理該任務。',
    BATCH_ACTION_REQUIRED: '此工作單由批次部署中心控制，請回到該批次審查與操作；這裡可查看原任務與證據。',
    ACCESS_DENIED: '目前操作角色沒有權限執行此操作。',
    SCHEMA_INVALID: '輸入格式不符合伺服器 schema。',
    NOT_FOUND: '找不到對應的工作單、階段或告警。',
    IDEMPOTENCY_CONFLICT: '相同 idempotency key 但內容不同；請勿變更 key，若要新建需重新產生金鑰。',
    SYNTHETIC_TARGET_ONLY: '名稱格式不正確；請使用 sim- 開頭的小寫英數字與連字號。',
    TEMPLATE_REFS_REQUIRED: '需選滿四種 kind（raid/configdrive/erase/acceptance）各一個模板。',
    UNPUBLISHED_INPUT: '所選模板需皆為已發布狀態。',
    WRONG_IMAGE_PURPOSE: '映像用途需為 os。',
    PLAN_CHANGED: '本階段綁定的節點或參照 digest 已改變，需重新準備階段。',
    APPROVAL_EXPIRED: '計畫／核准已逾時效，需重新準備並核准。',
    APPROVAL_CONSUMED: '此核准已被使用過一次，需重新核准。',
    PLAN_BLOCKED: '階段計畫被政策阻擋，無法核准／執行。',
    PLAN_ALREADY_SUBMITTED: '此階段已有任務，需先完成或停止才能另外準備。',
    DUPLICATE_SUBMISSION: '此階段已經提交過一次，不可重複提交。',
    FENCE_MISSING: '此任務未持有節點 fence，無法推進。',
    CLOCK_UNCERTAIN: '時鐘回退或時間證據無效：停止所有寫入操作，保留 fence 與資料。',
    STORAGE_UNAVAILABLE: '資料保存失敗：停止寫入操作，不自動重送；保留資料供後續檢查。',
    DEPLOYMENT_EXISTS: '此機器已有進行中的部署工作單，請從列表選取。',
    DEPLOYMENT_CHANGED: '工作單關聯資料不一致，已停止新操作；請保留紀錄檢查。',
    DEPLOYMENT_INPUT_CHANGED: '建立工作單時選定的映像或範本已變更，請保留原單並另建工作單。',
    DELIVERY_UNKNOWN: '投遞結果尚未確認，請查詢回執，不要再次送出。',
    DELIVERY_LIMIT: '此告警已達十次投遞上限，請檢查通知通路。',
    RECOVERY_EVIDENCE_REQUIRED: '目前寫入與開機失敗證據不再符合這張工作單，已暫停復原；請保留紀錄檢查。',
    RECOVERY_NOT_ALLOWED: '目前無法申請復原；僅當次安裝寫入完成、開機已知失敗且資源已釋放時可申請。',
    RECOVERY_ACTION_REQUIRED: '目前有復原申請，請使用下方的復原核准與執行按鈕。',
    DEPLOYMENT_ATTEMPT_LIMIT: '此工作單已達十次準備上限，請保留紀錄並檢查原因。',
    OS_ACCEPTANCE_FAILED: '驗收項目未通過，機器尚不可交付。',
    OS_ACCEPTANCE_UNKNOWN: '驗收仍有未知項目，請查看原因後重新驗收。',
    SUBMISSION_OUTCOME_UNKNOWN: '提交結果未知，已保留資源隔離；請勿重新提交。',
    ERASE_EVIDENCE_INCOMPLETE: '擦除證據不完整，已停止後續部署並保留隔離。',
    BOOT_FAILED_AFTER_WRITE: '映像已寫入但開機失敗，請查看任務證據與復原流程。',
    STATE_NOT_ALLOWED: '目前狀態不能執行此操作。',
    WORKORDER_ACTIVE_DUPLICATE: '此節點已有進行中的工作單，不能重複建立。',
    WORKORDER_REFS_REQUIRED: '工作單缺少必要的機器／映像／範本參照。',
    PHASE_NOT_CURRENT: '此階段目前不是可操作的當前階段。',
    PHASE_UNKNOWN_PENDING: '上一階段結果仍未知，暫不能另外準備新階段。',
    ACCEPTANCE_RETRY_NOT_ALLOWED: '目前狀態不符合重新驗收條件（需已知終態失敗且 fence 已釋放）。',
    NOTIFICATION_DEGRADED: '告警通路目前非健康狀態，新的破壞性階段提交已被擋下；可先處理告警或對帳目前步驟。',
    ALERT_ALREADY_DELIVERED: '此告警已送達，不可再次補送。',
    ALERT_DELIVERY_LOCKED: '此告警投遞狀態為未知，只能查回執，不可再次送出。',
    RECIPE_NOT_PUBLISHED: '所選配方尚未發布或已停用，無法以它建立工作單；請重新讀取配方後改選。',
    RECIPE_INPUT_CHANGED: '配方參照的映像／範本／設定已變更，此配方暫不可用；舊工作單仍保留原版本，後續操作也會檢查原輸入。',
    RECIPE_CHANGED: '配方內容與紀錄不一致，已停止本次操作；請保留紀錄並重新讀取。',
  }
  return map[raw] ?? raw
}

async function connect() {
  busy.connect = true; error.value = ''
  try {
    await offlineApi.connect(); connected.value = true; await Promise.all([loadDashboard(), loadDeployments(), loadRecipes()])
    const requested = new URLSearchParams(window.location.search).get('deployment')
    if (requested && /^sim-[A-Za-z0-9-]{1,116}$/.test(requested)) { showCreate.value = false; await loadDeploymentDetail(requested) }
  }
  catch (e) { connected.value = false; error.value = describeError(e) }
  finally { busy.connect = false }
}
onMounted(connect)

async function loadDashboard(clear = false) {
  busy.dashboard = true
  if (clear) error.value = ''
  try {
    dashboard.value = await offlineApi.dashboard()
    mutationFault.value = dashboard.value.runtime.blocked
    if (!imageId.value) imageId.value = dashboard.value.images.find(i => i.purpose === 'os')?.id ?? ''
    for (const kind of TEMPLATE_KINDS) {
      if (!templateIds[kind]) templateIds[kind] = dashboard.value.templates.find(t => t.kind === kind && t.state === 'published')?.id ?? ''
    }
    if (!timeoutProfileId.value) timeoutProfileId.value = dashboard.value.profiles.find(p => p.kind === 'timeout')?.id ?? ''
    if (!acceptanceProfileId.value) acceptanceProfileId.value = dashboard.value.profiles.find(p => p.kind === 'acceptance')?.id ?? ''
  } catch (e) { error.value = describeError(e) }
  finally { busy.dashboard = false }
}

async function loadDeployments(clear = false) {
  busy.list = true
  if (clear) error.value = ''
  try {
    deploymentList.value = await deploymentApi.deployments()
    sinkMode.value = deploymentList.value.sink_mode
    if (selectedDeployment.value) await loadDeploymentDetail(selectedDeployment.value.id)
  } catch (e) {
    error.value = e instanceof OfflineApiError && e.message === 'NOT_FOUND'
      ? '目前 API 尚未載入部署中心，請在原終端按 Ctrl+C，再重新執行 pnpm offline；既有資料會保留。'
      : describeError(e)
  }
  finally { busy.list = false }
}

async function loadDeploymentDetail(id: string, clear = false) {
  busy.detail = true
  if (clear) error.value = ''
  try { selectedDeployment.value = await deploymentApi.deployment(id); jobDetails.value = null }
  catch (e) { error.value = describeError(e) }
  finally { busy.detail = false }
}

function selectDeployment(id: string) { showCreate.value = false; void loadDeploymentDetail(id, true) }

// --- sim-* node registration (existing client method) ---
const newNodeName = ref('sim-')
async function registerNode() {
  busy.registerNode = true; error.value = ''
  try { const node = await offlineApi.register(newNodeName.value); await loadDashboard(); nodeId.value = node.id }
  catch (e) { error.value = describeError(e) }
  finally { busy.registerNode = false }
}

// --- deployment recipes (第七切片)：列表僅用於表單預選；選擇配方不會自動送出任何請求 ---
const recipeList = ref<RecipeList | null>(null)
const recipesUnavailable = ref(false) // 舊服務沒有 GET /recipes（404）：保留手動模式並提示
const recipeId = ref('') // '' = 手動模式（沿舊行為）；否則為可用的配方版本 id
const recipeHint = ref('')
const requestedRecipeId = (() => { try { return new URLSearchParams(window.location.search).get('recipe') } catch { return null } })()
let requestedRecipeApplied = false

async function loadRecipes() {
  busy.recipes = true
  try {
    recipeList.value = await deploymentApi.recipes()
    recipesUnavailable.value = false
    applyRequestedRecipe()
    if (recipeId.value) {
      const current = recipeList.value.versions.find(v => v.id === recipeId.value)
      if (!current || !current.usable) {
        recipeHint.value = '所選配方已停用或不再可用，暫停建立工作單；請明確改選另一版本或手動模式。原單不會自動換版。'
      }
    }
  } catch (e) {
    recipeList.value = null
    if (e instanceof OfflineApiError && e.message === 'NOT_FOUND') recipesUnavailable.value = true
    else error.value = describeError(e)
  } finally { busy.recipes = false }
}

// URL ?recipe=<version.id> 只讀一次；等 GET 列表取到相符且可用的版本才預選，不會因此送出 POST。
function applyRequestedRecipe() {
  if (requestedRecipeApplied || !requestedRecipeId) return
  requestedRecipeApplied = true
  if (recipeId.value) return
  const v = recipeList.value?.versions.find(x => x.id === requestedRecipeId)
  if (v && v.usable) recipeId.value = v.id
  else recipeHint.value = '連結指定的配方不存在或目前不可用，已保留手動選擇模式。'
}

const usableRecipes = computed(() => recipeList.value?.versions.filter(v => v.usable) ?? [])
const recipeMode = computed(() => recipeId.value !== '')
const selectedRecipe = computed(() => recipeList.value?.versions.find(v => v.id === recipeId.value) ?? null)
const recipeImageLabel = computed(() => {
  const r = selectedRecipe.value
  if (!r) return ''
  const meta = dashboard.value?.images.find(i => i.id === r.choice.image_id)
  return meta ? meta.name + ' · ' + r.choice.image_id : r.choice.image_id
})
const recipeTemplateRows = computed(() => {
  const r = selectedRecipe.value
  if (!r) return []
  return TEMPLATE_KINDS.map(kind => {
    const refRow = r.refs.templates.find(t => t.kind === kind)
    const meta = refRow ? dashboard.value?.templates.find(t => t.id === refRow.id) : undefined
    return { kind, id: refRow?.id ?? '（缺少）', version: meta?.version }
  })
})
const recipeProfileVersions = computed(() => {
  const r = selectedRecipe.value
  if (!r) return null
  const versionOf = (id: string) => dashboard.value?.profiles.find(p => p.id === id)?.version
  return {
    timeout: { id: r.choice.timeout_profile_id, version: versionOf(r.choice.timeout_profile_id) },
    acceptance: { id: r.choice.acceptance_profile_id, version: versionOf(r.choice.acceptance_profile_id) },
  }
})

// --- create workorder ---
const title = ref('')
const nodeId = ref<string | null>(null)
const imageId = ref('')
const templateIds = reactive<Record<string, string>>({ raid: '', configdrive: '', erase: '', acceptance: '' })
const scenario = ref('success')
const timeoutProfileId = ref('')
const acceptanceProfileId = ref('')
const createKey = ref(genKey('dep-create'))

function publishedTemplates(kind: string) { return dashboard.value?.templates.filter(t => t.kind === kind && t.state === 'published') ?? [] }
function selectedTemplateIds() { return TEMPLATE_KINDS.map(k => templateIds[k]).filter((v): v is string => !!v) }
const createReady = computed(() => {
  if (!title.value.trim() || title.value.length > 80 || !nodeId.value || !scenario.value) return false
  if (recipeMode.value) return selectedRecipe.value?.usable === true
  return !!imageId.value && selectedTemplateIds().length === 4
})

async function createWorkorder() {
  if (!createReady.value) return
  busy.create = true; error.value = ''
  try {
    // 配方模式只送 title/node/scenario/recipe_id；手動映像／範本／設定不會一併送出覆蓋配方。
    const input: DeploymentInput = recipeMode.value
      ? { title: title.value.trim(), node_id: nodeId.value as string, scenario: scenario.value, recipe_id: recipeId.value }
      : {
          title: title.value.trim(), node_id: nodeId.value as string, image_id: imageId.value,
          template_ids: selectedTemplateIds(), scenario: scenario.value,
          timeout_profile_id: timeoutProfileId.value || undefined, acceptance_profile_id: acceptanceProfileId.value || undefined,
        }
    const created = await deploymentApi.createDeployment(input, createKey.value)
    createKey.value = genKey('dep-create') // only rotated after success; a failed/unknown attempt keeps the same key
    title.value = ''
    recipeId.value = '' // 已建立的單固定其配方；新單從頭選擇，事後改選不改舊單
    await loadDeployments()
    selectDeployment(created.id)
  } catch (e) { error.value = describeError(e) }
  finally { busy.create = false }
}

// --- phase actions on the selected workorder ---
async function withSelected(busyKey: keyof typeof busy, run: (id: string) => Promise<DeploymentView>) {
  if (!selectedDeployment.value) return
  const id = selectedDeployment.value.id
  busy[busyKey] = true; error.value = ''
  try { selectedDeployment.value = await run(id); await loadDeployments() }
  catch (e) { error.value = describeError(e) }
  finally { busy[busyKey] = false }
}
const prepareNext = () => withSelected('prepare', id => deploymentApi.prepareDeployment(id))
const approveCurrent = () => withSelected('approve', id => deploymentApi.approveDeployment(id))
const runNext = () => withSelected('run', id => deploymentApi.runDeployment(id))
const stopWorkorder = () => withSelected('stop', id => deploymentApi.stopDeployment(id))
const retryAcceptance = () => withSelected('retry', id => deploymentApi.retryDeploymentAcceptance(id))

// --- boot failure recovery (operator applies → approver approves → operator runs; no auto approve/run) ---
// can_prepare_recovery / recovery are optional: older servers without the fields are treated as "no recovery section".
const recoveryVisible = computed(() => selectedDeployment.value?.can_prepare_recovery === true || !!selectedDeployment.value?.recovery)
const recovery = computed(() => selectedDeployment.value?.recovery ?? null)
const recoveryFault = ref<DeploymentRecoveryFault>('success')

const recoveryPrepareBlocked = computed(() => {
  if (!canOperate.value || busy.recoveryPrepare) return true
  if (recovery.value) return recovery.value.can_prepare !== true
  return selectedDeployment.value?.can_prepare_recovery !== true
})
const recoveryApproveBlocked = computed(() => !canApprove.value || recovery.value?.can_approve !== true || busy.recoveryApprove)
const recoveryRunBlocked = computed(() => !canOperate.value || recovery.value?.can_run !== true || busy.recoveryRun)

async function withRecovery(busyKey: 'recoveryPrepare' | 'recoveryApprove' | 'recoveryRun', run: (id: string) => Promise<DeploymentView>) {
  if (!selectedDeployment.value) return
  const id = selectedDeployment.value.id
  busy[busyKey] = true; error.value = ''
  try { selectedDeployment.value = await run(id); await loadDeployments() }
  catch (e) { error.value = describeError(e) }
  finally { busy[busyKey] = false }
}
const prepareRecovery = () => withRecovery('recoveryPrepare', id => deploymentApi.prepareDeploymentRecovery(id, recoveryFault.value))
const approveRecovery = () => withRecovery('recoveryApprove', id => deploymentApi.approveDeploymentRecovery(id))
const runRecovery = () => withRecovery('recoveryRun', id => deploymentApi.runDeploymentRecovery(id))

// --- alerts ---
async function withAlert(busyKey: keyof typeof busy, alertId: string, run: (id: string, alertId: string) => Promise<DeploymentView>) {
  if (!selectedDeployment.value) return
  const id = selectedDeployment.value.id
  busy[busyKey] = true; error.value = ''
  try { selectedDeployment.value = await run(id, alertId); await loadDeployments() }
  catch (e) { error.value = describeError(e) }
  finally { busy[busyKey] = false }
}
const sendAlert = (alertId: string) => withAlert('send', alertId, (id, a) => deploymentApi.sendDeploymentAlert(id, a))
const reconcileAlert = (alertId: string) => withAlert('reconcile', alertId, (id, a) => deploymentApi.reconcileDeploymentAlert(id, a))
const ackAlert = (alertId: string) => withAlert('ack', alertId, (id, a) => deploymentApi.acknowledgeDeploymentAlert(id, a))

// --- notification sink ---
const sinkMode = ref<SinkMode>('healthy')
async function applySink() {
  busy.sink = true; error.value = ''
  try { await deploymentApi.setNotificationSink(sinkMode.value); await loadDeployments() }
  catch (e) { error.value = describeError(e) }
  finally { busy.sink = false }
}

// --- current phase job reason/events (existing details endpoint; read-only) ---
const jobDetails = ref<SimDetails | null>(null)
async function loadJobDetails(jobId: string) {
  busy.jobDetails = true; error.value = ''
  try { jobDetails.value = await offlineApi.details(jobId) }
  catch (e) { error.value = describeError(e) }
  finally { busy.jobDetails = false }
}

const currentPhase = computed(() => {
  const d = selectedDeployment.value
  if (!d || d.current_index === null) return null
  return d.phases[d.current_index] ?? null
})

function statusLabel(state: string): string {
  const names: Record<string, string> = { ready: '待準備', awaiting_approval: '待核准', approved: '已核准', running: '執行中', needs_attention: '需要處理', delivered: '已交付', stopped: '已停止後續', not_started: '尚未開始', queued: '排隊中', succeeded: '已完成', failed: '未完成', blocked: '受阻', cancelled: '已取消', reconciling: '結果待確認', awaiting_operator: '待人工處理', pending: '待投遞', sending: '投遞中', unknown: '結果未知', recovered: '已復原' }
  return names[state] ?? state
}
function phaseStateClass(state: string) {
  if (state === 'recovered') return 'pass'
  if (/fail|block|reject/i.test(state)) return 'fail'
  if (/succeed|deliver|complete|accept/i.test(state)) return 'pass'
  if (/attention|unknown|pending/i.test(state)) return 'warn'
  return ''
}
function deliveryClass(delivery: string) {
  if (delivery === 'delivered') return 'pass'
  if (delivery === 'failed') return 'fail'
  if (delivery === 'unknown' || delivery === 'sending') return 'warn'
  return ''
}
</script>

<template>
  <div class="page deployment-center" data-testid="deployment-center">
    <div class="page-heading">
      <h1>部署中心</h1>
      <p>建立部署工作單、逐階段核准與執行，並處理驗收與告警。</p>
    </div>

    <div class="panel compact">
      <div class="row">
        <label>操作角色
          <select data-testid="deployment-role" v-model="offlineActor" :disabled="busyAny">
            <option value="viewer">viewer（唯讀）</option>
            <option value="operator">operator</option>
            <option value="approver">approver</option>
          </select>
        </label>
        <button type="button" @click="connect" :disabled="busyAny">{{ busy.connect ? '連線中…' : '重新連線' }}</button>
        <button type="button" @click="() => { loadDashboard(true); loadDeployments(true); loadRecipes() }" :disabled="busyAny || !connected">{{ busy.dashboard || busy.list || busy.recipes ? '讀取中…' : '重新讀取' }}</button>
        <span class="status" :class="connected ? 'ok' : 'warn'">{{ connected ? '已連線' : '尚未連線' }}</span>
      </div>
      <p v-if="deploymentList" class="hint">服務重啟後請重新連線；已提交的階段不會自動重送，請以重新讀取確認目前狀態。</p>
    </div>

    <div v-if="error" class="panel error-panel" data-testid="deployment-error">{{ error }}</div>
    <div v-if="runtimeBlocked" class="panel error-panel" role="alert">
      {{ dashboard?.runtime?.reason ?? '服務' }}：目前為唯讀，禁止新的寫入操作；重新連線不會解除此狀態，保留資料供後續檢查。
    </div>

    <section class="panel">
      <details><summary>通知設定與測試</summary>
      <p class="hint">通知異常時，新的擦除、RAID 與安裝階段會暫緩開始。</p>
      <div class="row" data-testid="deployment-sink">
        <label>通路狀態
          <select v-model="sinkMode" :disabled="!canOperate">
            <option value="healthy">healthy（正常）</option>
            <option value="reject">reject（明確拒收）</option>
            <option value="lost-ack">lost-ack（回執遺失）</option>
          </select>
        </label>
        <button type="button" @click="applySink" :disabled="!canOperate || busy.sink">{{ busy.sink ? '設定中…' : '套用通路設定' }}</button>
        <span class="hint">目前通路：{{ deploymentList?.sink_mode ?? '（未知，請重新讀取）' }}</span>
      </div>
      <p v-if="deploymentList && deploymentList.sink_mode !== 'healthy'" class="warn">目前通知通路异常，請恢復通路或查詢投遞回執。</p>
      </details>
    </section>

    <button type="button" @click="showCreate = !showCreate">{{ showCreate ? '收合建立表單' : '建立新工作單' }}</button>
    <section v-show="showCreate" class="panel">
      <h2>建立部署工作單</h2>
      <div class="row">
        <label>標題（60 字以內建議，上限 80）
          <input data-testid="deployment-title" v-model="title" maxlength="80" placeholder="例如：機櫃 A-12 重新部署" />
        </label>
      </div>
      <div class="row">
        <label>部署配方（可選）
          <select data-testid="deployment-recipe" v-model="recipeId" @change="recipeHint = ''">
            <option value="">（不使用配方，手動選擇映像與範本）</option>
            <option v-if="recipeId && !usableRecipes.some(r => r.id === recipeId)" :value="recipeId" disabled>所選版本目前不可用，請重新選擇</option>
            <option v-for="r in usableRecipes" :key="r.id" :value="r.id">{{ r.name }} · v{{ r.version }} · {{ r.id }}</option>
          </select>
        </label>
        <span v-if="busy.recipes" class="hint">配方讀取中…</span>
      </div>
      <p v-if="recipesUnavailable" class="warn" data-testid="deployment-recipes-unavailable">目前 API 尚未載入配方功能；請在原終端停止服務，再重新執行 pnpm offline。未選配方時仍可手動建立工作單。</p>
      <p v-if="recipeHint" class="hint">{{ recipeHint }}</p>

      <div v-if="recipeMode && selectedRecipe" class="fixed-recipe" data-testid="deployment-recipe-detail">
        <p>使用配方 <strong>{{ selectedRecipe.name }}</strong>（v{{ selectedRecipe.version }} · {{ selectedRecipe.id }}）。映像、四種範本與逾時／驗收設定由配方固定，下方表單控制項不可修改。</p>
        <div class="row">
          <label>映像（配方固定）
            <input readonly :value="recipeImageLabel" />
          </label>
          <label>逾時設定（配方固定）
            <input readonly :value="recipeProfileVersions ? `${recipeProfileVersions.timeout.id} · v${recipeProfileVersions.timeout.version ?? '—'}` : ''" />
          </label>
          <label>驗收設定（配方固定）
            <input readonly :value="recipeProfileVersions ? `${recipeProfileVersions.acceptance.id} · v${recipeProfileVersions.acceptance.version ?? '—'}` : ''" />
          </label>
        </div>
        <div class="row">
          <label v-for="row in recipeTemplateRows" :key="row.kind">{{ row.kind }} 範本（配方固定）
            <input readonly :value="row.version === undefined ? row.id : `v${row.version} · ${row.id}`" />
          </label>
        </div>
      </div>

      <div class="row">
        <label>新增機器名稱（需以 sim- 開頭）
          <input v-model="newNodeName" placeholder="sim-node-x" />
        </label>
        <button type="button" @click="registerNode" :disabled="!canOperate || busy.registerNode">{{ busy.registerNode ? '登記中…' : '登記機器（入庫）' }}</button>
      </div>
      <div class="row">
        <label>選擇機器
          <select data-testid="deployment-node" v-model="nodeId">
            <option :value="null">（未選擇）</option>
            <option v-for="n in dashboard?.nodes ?? []" :key="n.id" :value="n.id">{{ n.name }} · {{ n.id }}</option>
          </select>
        </label>
        <label v-if="!recipeMode">映像
          <select v-model="imageId" :disabled="recipeMode">
            <option value="">（未選）</option>
            <option v-for="i in dashboard?.images.filter(i => i.purpose === 'os') ?? []" :key="i.id" :value="i.id">{{ i.name }} · {{ i.id }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label v-for="kind in recipeMode ? [] : TEMPLATE_KINDS" :key="kind">{{ kind }} 範本
          <select v-model="templateIds[kind]" :disabled="recipeMode">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates(kind)" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label v-if="!recipeMode">逾時設定（預設）
          <select v-model="timeoutProfileId" :disabled="recipeMode">
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'timeout') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }}</option>
          </select>
        </label>
        <label v-if="!recipeMode">驗收設定（預設）
          <select v-model="acceptanceProfileId" :disabled="recipeMode">
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'acceptance') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }}</option>
          </select>
        </label>
      </div>

      <details class="scenario-fold">
        <summary>測試情境（選擇性，預設「正常部署」）</summary>
        <div class="row">
          <label>情境
            <select data-testid="deployment-scenario" v-model="scenario">
              <option v-for="s in deploymentList?.scenarios ?? []" :key="s.id" :value="s.id">{{ s.label }}</option>
              <option v-if="!deploymentList?.scenarios?.length" value="success">success</option>
            </select>
          </label>
        </div>
      </details>

      <button type="button" data-testid="deployment-create" @click="createWorkorder" :disabled="!canOperate || !createReady || busy.create">{{ busy.create ? '建立中…' : '建立工作單' }}</button>
    </section>

    <section class="panel">
      <h2>工作單列表</h2>
      <ul class="workorder-list" data-testid="deployment-list">
        <li v-for="d in deploymentList?.items ?? []" :key="d.id">
          <button type="button" :class="{ active: selectedDeployment?.id === d.id }" @click="selectDeployment(d.id)">
            {{ d.title }} · {{ d.node_name }} · {{ statusLabel(d.state) }} · 已完成 {{ d.completed_count }}/9
          </button>
        </li>
      </ul>
      <p v-if="!deploymentList?.items?.length" class="hint">目前尚無工作單。</p>
    </section>

    <section v-if="selectedDeployment" class="panel" data-testid="deployment-detail">
      <p v-if="selectedDeployment.batch_id" class="hint" data-testid="deployment-batch-source">此工作單由批次部署管理；這裡保留任務、驗收與原失敗證據。<router-link :to="{ path: '/batches', query: { batch: selectedDeployment.batch_id } }">回到批次部署</router-link></p>
      <h2>{{ selectedDeployment.title }}</h2>
      <p><router-link :to="{path:'/evidence',query:{deployment:selectedDeployment.id}}" data-testid="deployment-evidence-link">查看交付驗收與證據 →</router-link>（原流程結果與交付證據簽核分開保存）</p>
      <p>機器：{{ selectedDeployment.node_name }} · <strong>{{ statusLabel(selectedDeployment.state) }}</strong></p>
      <p v-if="selectedDeployment.recipe" data-testid="deployment-recipe-source">部署配方：{{ selectedDeployment.recipe.name }} · v{{ selectedDeployment.recipe.version }}（{{ selectedDeployment.recipe.id }}）</p>
      <p v-if="selectedDeployment.blocked_reason" class="warn">阻擋原因：{{ describeError(selectedDeployment.blocked_reason) }}</p>
      <p>已完成階段：{{ selectedDeployment.completed_count }}/9 ／ 驗收通過：{{ selectedDeployment.accepted ? '是' : '尚未' }}</p>

      <h3>當前階段操作</h3>
      <p v-if="currentPhase">目前階段：{{ currentPhase.label }}（{{ statusLabel(currentPhase.state) }}）</p>
      <p v-else class="hint">九個階段已結束，請查看交付與驗收結果。</p>
      <div class="row">
        <button type="button" data-testid="deployment-prepare" @click="prepareNext" :disabled="!canOperate || !selectedDeployment.can_prepare || busy.prepare">{{ busy.prepare ? '準備中…' : '準備下一階段' }}</button>
        <button type="button" data-testid="deployment-approve" @click="approveCurrent" :disabled="!canApprove || !selectedDeployment.can_approve || busy.approve">{{ busy.approve ? '核准中…' : '核准當前階段（approver）' }}</button>
        <button type="button" data-testid="deployment-run" @click="runNext" :disabled="!canOperate || !selectedDeployment.can_run || busy.run">{{ busy.run ? '執行中…' : selectedDeployment.state === 'stopped' ? '完成當前步驟' : '執行當前階段' }}</button>
        <button type="button" data-testid="deployment-stop" @click="stopWorkorder" :disabled="!canOperate || !selectedDeployment.can_stop || busy.stop">{{ busy.stop ? '處理中…' : '完成當前步驟後停止工作單' }}</button>
        <button type="button" data-testid="deployment-retry" @click="retryAcceptance" :disabled="!canOperate || !selectedDeployment.can_retry_acceptance || busy.retry">{{ busy.retry ? '處理中…' : '重新驗收' }}</button>
      </div>
      <p class="hint">每個階段需分別準備、核准與執行，不會自動開始下一階段。「重新驗收」會保留原失敗證據，並需再次核准；停止後續不會解除結果未知的資源隔離。</p>

      <section v-if="recoveryVisible" class="recovery-panel" data-testid="deployment-recovery">
        <h3>開機失敗復原</h3>
        <p class="hint">安裝階段寫入完成但開機失敗時，可由 operator 申請一次獨立的電源開啟復原任務，approver 另行核准後由 operator 執行；原失敗任務與證據保持原樣，不會被改寫。執行成功後仍需手動準備交付驗收，開機成功不等於可交付。</p>
        <div class="recovery-body">
          <details class="scenario-fold" open>
            <summary>復原情境（正常／結果未知）</summary>
            <div class="row">
              <label>復原方式
                <select data-testid="deployment-recovery-fault" v-model="recoveryFault" :disabled="!canOperate">
                  <option value="success">恢復開機</option>
                  <option value="unknown-submit">結果未知（保持資源隔離）</option>
                </select>
              </label>
              <button type="button" data-testid="deployment-recovery-prepare" @click="prepareRecovery" :disabled="recoveryPrepareBlocked">{{ busy.recoveryPrepare ? '申請中…' : '申請復原任務' }}</button>
            </div>
            <p class="hint">已送出的復原計畫不可另外重新申請第二個；結果未知時資源保持隔離，請勿重複送出。</p>
          </details>
          <template v-if="recovery">
            <p>復原狀態：<strong>{{ statusLabel(recovery.state) }}</strong>{{ recovery.job?.state === 'succeeded' ? selectedDeployment.accepted ? ' · 已完成復原與交付驗收' : selectedDeployment.state === 'stopped' ? ' · 工作單已停止後續' : ' · 下一步：交付驗收' : '' }}</p>
            <p v-if="recovery.blocked_reason" class="warn">目前無法進行：{{ describeError(recovery.blocked_reason) }}</p>
            <details><summary>復原任務與核准紀錄</summary>
            <p>plan={{ recovery.plan.id }} · original_job={{ recovery.original_job_id }}</p>
            <p v-if="recovery.approval">核准：approval={{ recovery.approval.id }} · consumed_by={{ recovery.approval.consumed_by ?? '（未使用）' }}</p>
            <p v-if="recovery.job">任務：job={{ recovery.job.id }} · state={{ statusLabel(recovery.job.state) }} · reason={{ recovery.job.reason ?? '（無）' }}
              <button type="button" @click="loadJobDetails(recovery.job.id)" :disabled="busy.jobDetails">查看任務明細</button>
            </p>
            <ul v-if="recovery.attempts?.length" class="attempts">
              <li v-for="(a, ai) in recovery.attempts" :key="ai">復原紀錄：plan={{ a.plan_id }} · job={{ a.job_id ?? '（無）' }} · {{ statusLabel(a.state) }} · 原因：{{ a.reason ?? '（無）' }}</li>
            </ul>
            </details>
            <div class="row">
              <button type="button" data-testid="deployment-recovery-approve" @click="approveRecovery" :disabled="recoveryApproveBlocked">{{ busy.recoveryApprove ? '核准中…' : '核准復原任務（approver）' }}</button>
              <button type="button" data-testid="deployment-recovery-run" @click="runRecovery" :disabled="recoveryRunBlocked">{{ busy.recoveryRun ? '執行中…' : selectedDeployment.state === 'stopped' ? '完成復原當前步驟' : '執行復原任務' }}</button>
            </div>
            <p class="hint">核准與執行需由不同角色分別進行；執行成功後，請回到「當前階段操作」手動準備交付驗收。</p>
          </template>
        </div>
      </section>

      <h3>九階段進度</h3>
      <ol class="phase-grid" data-testid="deployment-phases">
        <li v-for="(p, idx) in selectedDeployment.phases" :key="p.id" :class="['phase-card', phaseStateClass(p.state), { current: idx === selectedDeployment.current_index }]">
          <strong>{{ idx + 1 }}. {{ p.label }}</strong>
          <p class="hint">{{ p.description }}</p>
          <p>{{ statusLabel(p.state) }}{{ p.destructive ? ' · 會變更機器資料' : '' }}<span v-if="p.resolved_by_recovery">（開機失敗已由復原任務處理，原失敗紀錄保留）</span></p>
          <details><summary>任務與核准紀錄</summary>
          <p v-if="p.plan">plan={{ p.plan.id }} · digest={{ p.plan.digest }}</p>
          <p v-if="p.approval">approval={{ p.approval.id }} · consumed_by={{ p.approval.consumed_by ?? '（未使用）' }}</p>
          <p v-if="p.job">job={{ p.job.id }} · job.state={{ p.job.state }} · reason={{ p.job.reason ?? '（無）' }}
            <button type="button" @click="loadJobDetails(p.job.id)" :disabled="busy.jobDetails">查看任務明細</button>
          </p>
          <ul v-if="p.attempts.length" class="attempts">
            <li v-for="(a, ai) in p.attempts" :key="ai">attempt：plan={{ a.plan_id }} · job={{ a.job_id ?? '（無）' }} · state={{ a.state }} · reason={{ a.reason ?? '（無）' }}</li>
          </ul>
          </details>
        </li>
      </ol>

      <div v-if="jobDetails" class="job-detail">
        <h4>任務 {{ jobDetails.job.id }} 明細</h4>
        <p>state={{ jobDetails.job.state }} ／ outcome={{ jobDetails.job.outcome }} ／ reason={{ jobDetails.job.reason ?? '（無）' }}</p>
        <h5>事件（依 seq）</h5>
        <ul><li v-for="e in jobDetails.events" :key="e.seq">#{{ e.seq }} [{{ e.received_at }}] {{ e.type }}：{{ platformText(e.message) }}</li></ul>
        <h5>證據</h5>
        <div v-for="a in jobDetails.artifacts" :key="a.id" class="artifact"><p>{{ platformText(a.kind) }} · digest={{ a.digest }}</p><pre class="json-area">{{ evidenceJson(a.payload) }}</pre></div>
      </div>

      <h3>驗收矩陣明細（AX-01~12）</h3>
      <div v-if="selectedDeployment.node.checks?.length" class="ax-table" data-testid="deployment-checks">
        <table>
          <thead><tr><th>項目</th><th>名稱</th><th>必選</th><th>結果</th><th>等待中</th><th>原因</th><th>世代</th></tr></thead>
          <tbody>
            <tr v-for="c in selectedDeployment.node.checks" :key="c.check_id">
              <td>{{ c.check_id }}</td><td>{{ c.label ?? c.check_id }}</td>
              <td>{{ c.required === undefined ? '—' : c.required ? '是' : '否' }}</td>
              <td :class="c.result">{{ c.result }}</td>
              <td>{{ c.waiting }}</td><td>{{ c.reason_code ?? '（無）' }}</td><td>{{ c.deployment_generation ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="hint">目前尚無驗收明細。</p>

      <h3>告警</h3>
      <ul class="alerts" data-testid="deployment-alerts">
        <li v-for="a in selectedDeployment.alerts" :key="a.id" :class="deliveryClass(a.delivery)">
          <p>{{ a.code }} · job={{ a.job_id }} · {{ describeError(a.reason) }}</p>
          <p>投遞：{{ a.delivery === 'delivered' ? '已送達' : a.delivery === 'failed' ? '投遞失敗' : statusLabel(a.delivery) }} · 已讀：{{ a.acknowledged ? '是' : '否' }} · 嘗試次數：{{ a.attempt_count }} · 回執：{{ a.receipt_id ? '已取得' : '尚無' }}</p>
          <div class="row">
            <button type="button" @click="ackAlert(a.id)" :disabled="!canOperate || a.acknowledged || busy.ack">{{ busy.ack ? '處理中…' : '標示已讀' }}</button>
            <button type="button" @click="sendAlert(a.id)" :disabled="!canOperate || !['pending', 'failed'].includes(a.delivery) || busy.send">{{ busy.send ? '送出中…' : a.delivery === 'pending' ? '送出告警' : '補送告警' }}</button>
            <button type="button" @click="reconcileAlert(a.id)" :disabled="!canOperate || !['unknown', 'sending'].includes(a.delivery) || busy.reconcile">{{ busy.reconcile ? '查詢中…' : '查詢回執' }}</button>
          </div>
        </li>
      </ul>
      <p v-if="!selectedDeployment.alerts.length" class="hint">目前沒有告警。</p>
      <p class="hint">人工標示已讀只代表已查看，不代表告警已送達或已有新的執行證據。</p>
    </section>
  </div>
</template>

<style scoped>
.deployment-center .panel.compact { padding: 0.5rem 0.75rem; }
.deployment-center .panel { padding: 16px; margin-bottom: 0.75rem; }
.deployment-center p, .deployment-center li, .deployment-center code { overflow-wrap: anywhere; }
.deployment-center select, .deployment-center input { max-width: 100%; }
.deployment-center button { border: 1px solid #b9cdd7; border-radius: 5px; padding: 7px 11px; cursor: pointer; color: #21666d; background: #fff; }
.deployment-center button:disabled { opacity: 0.5; cursor: not-allowed; }
.deployment-center button:focus-visible, .deployment-center select:focus-visible, .deployment-center input:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.deployment-center .row { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 0.5rem; }
.deployment-center label { display: flex; flex-direction: column; font-size: 0.85rem; gap: 0.2rem; }
.deployment-center select, .deployment-center input, .deployment-center textarea { font-size: 0.85rem; padding: 0.25rem; }
.deployment-center .status.ok { color: #0f766e; font-weight: 600; }
.deployment-center .status.warn { color: #b45309; font-weight: 600; }
.deployment-center .error-panel { background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; padding: 0.6rem 0.9rem; white-space: pre-wrap; }
.deployment-center .hint { color: #475569; font-size: 0.85rem; }
.deployment-center .warn { color: #b45309; }
.deployment-center ul { list-style: none; padding-left: 0; margin: 0.3rem 0; }
.deployment-center li { margin-bottom: 0.2rem; font-size: 0.85rem; }
.deployment-center .scenario-fold { margin: 0.5rem 0; border: 1px solid #cbd5e1; border-radius: 6px; padding: 0.4rem 0.6rem; background: #f8fafc; }
.deployment-center .scenario-fold summary { cursor: pointer; color: #21666d; font-weight: 600; }
.deployment-center .workorder-list button { width: 100%; text-align: left; background: none; border: 1px solid #cbd5e1; padding: 0.4rem 0.6rem; margin-bottom: 0.3rem; }
.deployment-center .workorder-list button.active { background: #0f766e; color: #fff; border-color: #0f766e; }
.deployment-center .phase-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.6rem; list-style: none; padding: 0; margin: 0.5rem 0; }
.deployment-center .phase-card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 0.5rem 0.6rem; background: #f8fafc; font-size: 0.85rem; }
.deployment-center .phase-card.current { border-color: #0f766e; box-shadow: 0 0 0 2px rgba(15, 118, 110, 0.2); }
.deployment-center .phase-card.pass { border-color: #0f766e; }
.deployment-center .phase-card.fail { border-color: #b91c1c; }
.deployment-center .phase-card.warn { border-color: #b45309; }
.deployment-center .attempts { margin-top: 0.3rem; font-size: 0.78rem; color: #475569; }
.deployment-center .ax-table { overflow-x: auto; margin-top: 0.4rem; }
.deployment-center .ax-table table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
.deployment-center .ax-table th, .deployment-center .ax-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e2e8f0; }
.deployment-center .pass { color: #0f766e; }
.deployment-center .fail { color: #b91c1c; font-weight: 600; }
.deployment-center .unknown { color: #b45309; }
.deployment-center .alerts li { border: 1px solid #e2e8f0; border-radius: 6px; padding: 0.5rem 0.6rem; margin-bottom: 0.4rem; background: #fff; }
.deployment-center .alerts li.fail { border-color: #fca5a5; }
.deployment-center .alerts li.warn { border-color: #fcd34d; }
.deployment-center .alerts li.pass { border-color: #99f6e4; }
.deployment-center .json-area { width: 100%; font-family: monospace; font-size: 0.8rem; white-space: pre-wrap; background: #f8fafc; border: 1px solid #cbd5e1; padding: 0.4rem; }
.deployment-center .job-detail, .deployment-center .artifact { border-top: 1px dashed #cbd5e1; margin-top: 0.5rem; padding-top: 0.5rem; }
.deployment-center .recovery-panel { border: 1px solid #b9cdd7; border-radius: 6px; background: #f0f7f8; padding: 0.6rem 0.8rem; margin-top: 0.6rem; }
.deployment-center .recovery-panel h3 { margin-top: 0; }
.deployment-center .recovery-panel .recovery-body p { margin: 0.25rem 0; font-size: 0.85rem; }
.deployment-center .fixed-recipe { border: 1px solid #b9cdd7; border-radius: 6px; background: #f0f7f8; padding: 0.6rem 0.8rem; margin-bottom: 0.5rem; }
.deployment-center .fixed-recipe p { margin: 0.25rem 0; font-size: 0.85rem; }
.deployment-center .fixed-recipe input[readonly] { background: #eef5f6; color: #334155; }
@media (max-width: 640px) {
  .deployment-center .page-heading { flex-direction: column; align-items: flex-start; gap: 8px; }
  .deployment-center .row { flex-direction: column; align-items: stretch; }
  .deployment-center .phase-grid { grid-template-columns: 1fr; }
}
</style>
