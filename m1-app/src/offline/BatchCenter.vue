<script setup lang="ts">
import { ref, computed, reactive, watch, onMounted } from 'vue'
import { offlineApi, offlineActor, OfflineApiError } from './client'
import { platformText } from './presentation'
import type {
  BatchAsset, BatchAssetList, BatchList, BatchView, BatchInput, BatchLimits, BatchMemberView,
  BatchChildAction, DeploymentRecoveryFault, RecipeList,
} from './types'

// Fixed scenario catalog (same ids as the deployment stage catalog); labels are display text only.
const SCENARIOS = [
  { id: 'success', label: '正常部署' },
  { id: 'erase-partial', label: '擦除不完整' },
  { id: 'submit-unknown', label: '提交結果未知' },
  { id: 'boot-failed', label: '開機失敗' },
  { id: 'ax-fail', label: '驗收失敗' },
  { id: 'ax-unknown', label: '驗收結果未知' },
] as const

function genKey(prefix: string): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return prefix + '-' + (c?.randomUUID ? c.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36))
}

const assetList = ref<BatchAssetList | null>(null)
const recipeList = ref<RecipeList | null>(null)
const batchList = ref<BatchList | null>(null)
const selectedBatch = ref<BatchView | null>(null)
const connected = ref(false)
const mutationFault = ref(false)
const error = ref('')
// Old servers without the batch endpoints (GET 404): keep the page usable and show an explicit restart hint.
const assetsUnavailable = ref(false)
const batchesUnavailable = ref(false)
const recipesUnavailable = ref(false)

const busy = reactive({
  connect: false, assets: false, recipes: false, batches: false, detail: false,
  register: false, create: false, approve: false, release: false,
  prepare: false, approveWave: false, run: false, stop: false, child: false,
})
const busyAny = computed(() => Object.values(busy).some(Boolean))

const runtimeBlocked = computed(() => !!(mutationFault.value ||
  selectedBatch.value?.runtime?.blocked ||
  assetList.value?.runtime?.blocked || recipeList.value?.runtime?.blocked || batchList.value?.runtime?.blocked))
const runtimeReason = computed(() =>
  assetList.value?.runtime?.reason ?? recipeList.value?.runtime?.reason ?? batchList.value?.runtime?.reason ?? '服務')
const servicesReady = computed(() => !!assetList.value && !!recipeList.value && !!batchList.value && !assetsUnavailable.value && !batchesUnavailable.value && !recipesUnavailable.value)
const canOperate = computed(() => connected.value && servicesReady.value && !runtimeBlocked.value && offlineActor.value === 'operator' && !busyAny.value)
const canApprove = computed(() => connected.value && servicesReady.value && !runtimeBlocked.value && offlineActor.value === 'approver' && !busyAny.value)

// Display-only code text. Side effects (session/runtime locks) live in describeError only,
// so blocked_reason strings can be explained without mutating page state.
const ERROR_TEXT: Record<string, string> = {
  SESSION_REQUIRED: '連線已失效（伺服器可能已重啟）；請按「重新連線」，系統不會自動重送任何提交。',
  ACCESS_DENIED: '目前操作角色沒有權限執行此操作。',
  SCHEMA_INVALID: '輸入格式不符合伺服器 schema。',
  NOT_FOUND: '找不到對應的批次、機器或任務。',
  IDEMPOTENCY_CONFLICT: '相同 idempotency key 但內容不同；請勿變更 key，若要新建需重新產生金鑰。',
  IDEMPOTENCY_KEY_REQUIRED: 'Idempotency key 格式不正確。',
  SYNTHETIC_TARGET_ONLY: '名稱格式不正確；請使用 sim- 開頭的小寫英數字與連字號。',
  TEMPLATE_REFS_REQUIRED: '需選滿四種 kind（raid/configdrive/erase/acceptance）各一個模板。',
  UNPUBLISHED_INPUT: '所選輸入需皆為已發布狀態。',
  WRONG_IMAGE_PURPOSE: '映像用途需為 os。',
  RECIPE_CHANGED: '配方內容與保存的版本不一致，已停止本次操作；請保留紀錄檢查。',
  RECIPE_NOT_PUBLISHED: '所選配方尚未發布或已停用，無法以它建立批次；請重新讀取配方後改選。',
  RECIPE_INPUT_CHANGED: '配方參照的映像／範本／設定已變更，此配方暫不可用；既有批次仍保留原版本。',
  RECIPE_DRAFT_CONFLICT: '配方草稿已被他人修改（revision 不符）；請重新載入後再操作。',
  NODE_BUSY: '此機器目前有其他任務保留資源，請先處理該任務。',
  DEPLOYMENT_EXISTS: '此機器已有進行中的部署工作單，整批未建立；請先處理該機器。',
  WORKORDER_ACTIVE_DUPLICATE: '此節點已有進行中的工作單，整批未建立。',
  BATCH_CHANGED: '批次紀錄與成員不一致，已停止新操作；請保留紀錄檢查。',
  BATCH_INPUT_CHANGED: '批次成員的資產或機器身分已改變，已停止新操作；請保留紀錄檢查。',
  CANARY_SELECTION_INVALID: '試跑選擇不符合規則：每個機櫃需恰一台，且需在所選機器內。',
  LIMITS_INVALID: '輪次寬度設定超出範圍。',
  WAVE_STATE_NOT_ALLOWED: '目前輪次狀態不能執行此操作。',
  WAVE_DIGEST_MISMATCH: '輪次內容與核准時不一致，已停止執行；請重新讀取後檢查。',
  WAVE_ALREADY_PREPARED: '已有未完成的輪次；請先完成目前輪次的核准與執行。',
  APPROVAL_EXPIRED: '計畫／核准已逾時效，需重新準備並核准。',
  APPROVAL_CONSUMED: '此核准已被使用過一次，需重新核准。',
  PLAN_CHANGED: '本階段綁定的節點或參照 digest 已改變，需重新準備階段。',
  PLAN_ALREADY_SUBMITTED: '此階段已有任務，需先完成或停止才能另外準備。',
  DUPLICATE_SUBMISSION: '此階段已經提交過一次，不可重複提交。',
  FENCE_MISSING: '此任務未持有節點 fence，無法推進。',
  CLOCK_UNCERTAIN: '時鐘回退或時間證據無效：停止所有寫入操作，保留資料供後續檢查。',
  STORAGE_UNAVAILABLE: '資料保存失敗：停止寫入操作，不自動重送；保留資料供後續檢查。',
  STATE_NOT_ALLOWED: '目前狀態不能執行此操作。',
  NOTIFICATION_DEGRADED: '告警通路目前非健康狀態，新的破壞性階段提交已被擋下；可先處理告警或對帳目前步驟。',
  RECOVERY_NOT_ALLOWED: '目前無法申請復原；僅當次安裝寫入完成、開機已知失敗且資源已釋放時可申請。',
  RECOVERY_ACTION_REQUIRED: '目前有復原申請，請使用對應機器的復原核准與執行按鈕。',
  RECOVERY_EVIDENCE_REQUIRED: '目前寫入與開機失敗證據不再符合這張工作單，已暫停復原；請保留紀錄檢查。',
  ACCEPTANCE_RETRY_NOT_ALLOWED: '目前狀態不符合重新驗收條件（需已知終態失敗且 fence 已釋放）。',
  OS_ACCEPTANCE_FAILED: '驗收項目未通過，機器尚不可交付。',
  OS_ACCEPTANCE_UNKNOWN: '驗收仍有未知項目，請查看原因後重新驗收。',
  SUBMISSION_OUTCOME_UNKNOWN: '提交結果未知，已保留資源隔離；請勿重新提交。',
  OFFLINE_API_ERROR: '服務回覆異常；請重新讀取狀態，不要重複提交。',
}
function explainCode(code: string): string {
  return ERROR_TEXT[code] ?? code
}

function describeError(e: unknown): string {
  const raw = e instanceof OfflineApiError ? e.message : (e instanceof Error ? e.message : String(e))
  if (raw === 'SESSION_REQUIRED' || raw.includes('未連線') || raw.includes('結果未知')) connected.value = false
  if (raw === 'CLOCK_UNCERTAIN' || raw === 'STORAGE_UNAVAILABLE') mutationFault.value = true
  return explainCode(raw)
}

async function connect() {
  busy.connect = true; error.value = ''
  try {
    await offlineApi.connect(); connected.value = true
    await Promise.all([loadAssets(), loadRecipes(), loadBatches()])
    const requested = new URLSearchParams(window.location.search).get('batch')
    // A successful detail read must not erase a failed catalog/session initialization.
    if (!error.value && requested && /^sim-[A-Za-z0-9-]{1,116}$/.test(requested)) await openBatch(requested)
  } catch (e) { connected.value = false; error.value = describeError(e) }
  finally { busy.connect = false }
}
onMounted(connect)

async function loadAssets(clear = false) {
  busy.assets = true
  if (clear) assetsUnavailable.value = false
  try { assetList.value = await offlineApi.batchAssets() }
  catch (e) {
    if (e instanceof OfflineApiError && e.message === 'NOT_FOUND') { assetsUnavailable.value = true; error.value = '目前 API 尚未載入批次部署，請重啟 pnpm offline；不會自動重試。' }
    else error.value = describeError(e)
  }
  finally { busy.assets = false }
}

async function loadRecipes() {
  busy.recipes = true
  try { recipeList.value = await offlineApi.recipes(); recipesUnavailable.value = false }
  catch (e) {
    if (e instanceof OfflineApiError && e.message === 'NOT_FOUND') { recipesUnavailable.value = true; error.value = '目前 API 尚未載入配方，請重啟 pnpm offline。' }
    else error.value = describeError(e)
  }
  finally { busy.recipes = false }
}

async function loadBatches(clear = false) {
  busy.batches = true
  if (clear) batchesUnavailable.value = false
  try {
    batchList.value = await offlineApi.batches()
    // GET-only refresh of the open batch from the list; never re-POSTs anything.
    if (selectedBatch.value) {
      const fresh = batchList.value.items.find(b => b.id === selectedBatch.value!.id)
      if (fresh) selectedBatch.value = fresh
    }
  } catch (e) {
    if (e instanceof OfflineApiError && e.message === 'NOT_FOUND') { batchesUnavailable.value = true; error.value = '目前 API 尚未載入批次部署，請重啟 pnpm offline；不會自動重試。' }
    else error.value = describeError(e)
  }
  finally { busy.batches = false }
}

async function reloadAll() {
  error.value = ''
  await Promise.all([loadAssets(true), loadRecipes(), loadBatches(true)])
}

// --- register rack (explicit form; success never auto-creates a batch) ---
const regCustomer = ref('客戶A')
const regRack = ref('A-01')
const regCount = ref<number>(3)
const registerKey = ref(genKey('rack-register'))

function plainTextOk(raw: string, max: number): boolean {
  return raw.length >= 1 && raw.length <= max && !/[<>]/.test(raw) && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)
}
const regOk = computed(() =>
  plainTextOk(regCustomer.value.trim(), 40) && plainTextOk(regRack.value.trim(), 40) &&
  Number.isInteger(regCount.value) && regCount.value >= 1 && regCount.value <= 8)

async function registerRack() {
  if (!regOk.value) return
  busy.register = true; error.value = ''
  try {
    await offlineApi.registerBatchRack(
      { customer: regCustomer.value.trim(), rack: regRack.value.trim(), count: regCount.value },
      registerKey.value)
    registerKey.value = genKey('rack-register') // only rotated after success; a failed/unknown attempt keeps the same key
    await loadAssets(true)
  } catch (e) { error.value = describeError(e) }
  finally { busy.register = false }
}

// --- asset selection with filters and per-rack canary ---
const customerFilter = ref('')
const rackFilter = ref('')
const selectedIds = ref<Record<string, boolean>>({})
const canarySelection = ref<Record<string, string>>({})

const customerOptions = computed(() => [...new Set((assetList.value?.items ?? []).map(a => a.customer))])
const rackOptions = computed(() =>
  [...new Set((assetList.value?.items ?? [])
    .filter(a => !customerFilter.value || a.customer === customerFilter.value)
    .map(a => a.rack))])
const visibleAssets = computed(() => (assetList.value?.items ?? [])
  .filter(a => (!customerFilter.value || a.customer === customerFilter.value) &&
    (!rackFilter.value || a.rack === rackFilter.value)))
const selectedAssets = computed(() => (assetList.value?.items ?? []).filter(a => selectedIds.value[a.node_id]))
const selectedCustomers = computed(() => [...new Set(selectedAssets.value.map(a => a.customer))])

// Customer change clears the whole selection and canary choices (contract requirement).
watch(customerFilter, () => { selectedIds.value = {}; canarySelection.value = {}; rackFilter.value = '' })

function unselect(a: BatchAsset) {
  delete selectedIds.value[a.node_id]
  if (canarySelection.value[a.rack] === a.node_id) delete canarySelection.value[a.rack]
}
function toggleAsset(a: BatchAsset) {
  if (selectedIds.value[a.node_id]) unselect(a)
  else selectedIds.value[a.node_id] = true
  // A rack with no selected machines can no longer hold a canary choice.
  if (!selectedAssets.value.some(x => x.rack === a.rack)) delete canarySelection.value[a.rack]
}
const visibleSelectedCount = computed(() => visibleAssets.value.filter(a => selectedIds.value[a.node_id]).length)
const allVisibleSelected = computed(() =>
  visibleAssets.value.length > 0 && visibleSelectedCount.value === visibleAssets.value.length)
function toggleSelectAll() {
  const remove = allVisibleSelected.value
  // Only the machines currently visible under the filters; never touches other customers' rows.
  for (const a of visibleAssets.value) {
    if (remove) unselect(a)
    else selectedIds.value[a.node_id] = true
  }
}

const rackSelected = computed(() => {
  const map = new Map<string, BatchAsset[]>()
  for (const a of selectedAssets.value) {
    const list = map.get(a.rack) ?? []
    list.push(a); map.set(a.rack, list)
  }
  return map
})
const canaryIds = computed(() => {
  const ids: string[] = []
  for (const [rack, assets] of rackSelected.value) {
    const pick = canarySelection.value[rack]
    if (pick && assets.some(a => a.node_id === pick)) ids.push(pick)
  }
  return ids
})
const canaryComplete = computed(() => {
  const racks = [...rackSelected.value.keys()]
  return racks.length > 0 && canaryIds.value.length === racks.length
})

// --- recipe selection: fixed per batch; an unusable version is kept but blocks create (no auto-replace) ---
const recipeId = ref('')
const recipeHint = ref('')
const usableRecipes = computed(() => recipeList.value?.versions.filter(v => v.usable) ?? [])
const selectedRecipe = computed(() => recipeList.value?.versions.find(v => v.id === recipeId.value) ?? null)
watch(recipeList, () => {
  if (!recipeId.value) { recipeId.value = usableRecipes.value[0]?.id ?? ''; return }
  const v = recipeList.value?.versions.find(x => x.id === recipeId.value)
  if (!v || !v.usable) {
    recipeHint.value = '所選配方版本已停用或不再可用；批次建立已暫停。請手動改選其他版本；既有批次固定原配方，不會自動換版。'
  } else recipeHint.value = ''
})

// --- create form: title / limits / scenario / fault node ---
const title = ref('')
const globalLimit = ref<number>(4)
const rackLimit = ref<number>(2)
const scenario = ref<string>('success')
const faultNodeId = ref('')
const createKey = ref(genKey('batch-create'))

const titleOk = computed(() => plainTextOk(title.value.trim(), 80))
const limitsOk = computed(() =>
  Number.isInteger(globalLimit.value) && globalLimit.value >= 1 && globalLimit.value <= 8 &&
  Number.isInteger(rackLimit.value) && rackLimit.value >= 1 && rackLimit.value <= 4)
const nodeCountOk = computed(() => {
  const n = selectedAssets.value.length
  return n >= 1 && n <= 64
})
const customerOk = computed(() => selectedCustomers.value.length === 1)
const faultOk = computed(() =>
  scenario.value === 'success' ||
  (!!faultNodeId.value && selectedAssets.value.some(a => a.node_id === faultNodeId.value)))
const createReady = computed(() =>
  titleOk.value && limitsOk.value && nodeCountOk.value && customerOk.value &&
  canaryComplete.value && !!selectedRecipe.value?.usable && faultOk.value)

function buildInput(): BatchInput {
  return {
    title: title.value.trim(),
    customer: selectedCustomers.value[0] ?? '',
    recipe_id: recipeId.value,
    node_ids: selectedAssets.value.map(a => a.node_id).sort(),
    canary_ids: [...canaryIds.value].sort(),
    limits: { global: globalLimit.value, per_rack: rackLimit.value, per_domain: 1 },
    scenario: scenario.value,
    ...(scenario.value !== 'success' && faultNodeId.value ? { fault_node_id: faultNodeId.value } : {}),
  }
}

async function createBatch() {
  if (!createReady.value) return
  busy.create = true; error.value = ''
  try {
    const created = await offlineApi.createBatch(buildInput(), createKey.value)
    createKey.value = genKey('batch-create') // only rotated after success; a failed/unknown attempt keeps the same key
    title.value = ''
    selectedIds.value = {}; canarySelection.value = {}; faultNodeId.value = ''
    await loadBatches(true)
    await openBatch(created.id)
  } catch (e) { error.value = describeError(e) }
  finally { busy.create = false }
}

// --- batch list / detail (GET only) ---
async function openBatch(id: string) {
  busy.detail = true; error.value = ''
  try { selectedBatch.value = await offlineApi.batch(id) }
  catch (e) { error.value = describeError(e) }
  finally { busy.detail = false }
}

async function withBatch(busyKey: keyof typeof busy, run: (b: BatchView) => Promise<BatchView>) {
  const b = selectedBatch.value
  if (!b) return
  busy[busyKey] = true; error.value = ''
  try { selectedBatch.value = await run(b); await loadBatches(); return true }
  catch (e) { error.value = describeError(e); return false }
  finally { busy[busyKey] = false }
}

const wavePrepareKey = ref(genKey('batch-wave-prepare'))
const approveBatchAction = () => withBatch('approve', b => offlineApi.approveBatch(b.id, b.digest))
const releaseBatchAction = () => withBatch('release', b => offlineApi.releaseBatch(b.id, b.digest))
async function prepareWave() {
  const b = selectedBatch.value
  if (!b) return
  const succeeded = await withBatch('prepare', bb => offlineApi.prepareBatch(bb.id, wavePrepareKey.value))
  if (succeeded) wavePrepareKey.value = genKey('batch-wave-prepare')
}
const approveWaveAction = () => withBatch('approveWave', b => offlineApi.approveBatchWave(b.id, b.wave!.id, b.wave!.digest))
const runWaveAction = () => withBatch('run', b => offlineApi.runBatch(b.id, b.wave!.id, b.wave!.digest))
const stopBatchAction = () => withBatch('stop', b => offlineApi.stopBatch(b.id))
const supersedeWaveAction = () => withBatch('prepare', b => offlineApi.supersedeBatchWave(b.id, b.wave!.id, b.wave!.digest))

const canApproveBatch = computed(() => !!selectedBatch.value?.can_approve && canApprove.value)
const canReleaseBatch = computed(() => !!selectedBatch.value?.can_release && canApprove.value)
const canPrepareWave = computed(() => !!selectedBatch.value?.can_prepare && canOperate.value)
const canApproveWave = computed(() => !!selectedBatch.value?.wave && !!selectedBatch.value?.can_approve_wave && canApprove.value)
const canRunWave = computed(() => !!selectedBatch.value?.wave && !!selectedBatch.value?.can_run && canOperate.value)
const canStopBatch = computed(() => !!selectedBatch.value?.can_stop && canOperate.value)

// --- per-member child actions: recovery prepare/approve/run and new acceptance ---
const recoveryFault = ref<DeploymentRecoveryFault>('success')

async function memberAction(m: BatchMemberView, action: BatchChildAction['action']) {
  const b = selectedBatch.value
  if (!b) return
  busy.child = true; error.value = ''
  try {
    const input: BatchChildAction = {
      deployment_id: m.deployment.id,
      action,
      ...(action === 'recovery-prepare' ? { fault: recoveryFault.value } : {}),
    }
    selectedBatch.value = await offlineApi.batchChildAction(b.id, input)
    await loadBatches()
  } catch (e) { error.value = describeError(e) }
  finally { busy.child = false }
}
const recoveryPrepareOk = (m: BatchMemberView) => canOperate.value && m.deployment.can_prepare_recovery === true
const recoveryApproveOk = (m: BatchMemberView) => canApprove.value && m.deployment.recovery?.can_approve === true
const recoveryRunOk = (m: BatchMemberView) => canOperate.value && m.deployment.recovery?.can_run === true
const retryOk = (m: BatchMemberView) => canOperate.value && m.deployment.can_retry_acceptance === true

// --- derived summaries (always from real member results; never one success stands for all) ---
const deliveredCount = computed(() => (selectedBatch.value?.members ?? []).filter(m => m.deployment.state === 'delivered').length)
const attentionCount = computed(() => (selectedBatch.value?.members ?? []).filter(m => m.deployment.state === 'needs_attention' || m.deployment.state === 'stopped').length)
const inProgressCount = computed(() => (selectedBatch.value?.members?.length ?? 0) - deliveredCount.value - attentionCount.value)
const rackSummaries = computed(() => {
  const map = new Map<string, BatchMemberView[]>()
  for (const m of selectedBatch.value?.members ?? []) {
    const list = map.get(m.rack) ?? []
    list.push(m); map.set(m.rack, list)
  }
  return [...map.entries()].map(([rack, ms]) => {
    const canary = ms.find(m => m.canary) ?? null
    return {
      rack, total: ms.length,
      canaryAccepted: canary ? canary.deployment.accepted : false,
      canaryState: canary ? statusLabel(canary.deployment.state) : '—',
    }
  })
})
const canaryAcceptedRacks = computed(() => rackSummaries.value.filter(r => r.canaryAccepted).length)

function statusLabel(state: string): string {
  const names: Record<string, string> = {
    canary: '試跑中', awaiting_release: '待放行', deploying: '其餘機器部署中', superseded: '已撤回（未提交）',
    ready: '待準備', awaiting_approval: '待核准', approved: '已核准', running: '執行中',
    needs_attention: '需要處理', delivered: '已交付', stopped: '已停止後續', not_started: '尚未開始',
    queued: '排隊中', succeeded: '已完成', failed: '未完成', blocked: '受阻', cancelled: '已取消',
    reconciling: '結果待確認', awaiting_operator: '待人工處理', pending: '待投遞', sending: '投遞中',
    unknown: '結果未知', recovered: '已復原', prepared: '已準備', completed: '已完成',
  }
  return names[state] ?? state
}
function phaseStateClass(state: string) {
  if (state === 'recovered') return 'pass'
  if (/fail|block|reject/i.test(state)) return 'fail'
  if (/succeed|deliver|complete|accept/i.test(state)) return 'pass'
  if (/attention|unknown|pending|stopped/i.test(state)) return 'warn'
  return ''
}
function memberStateClass(state: string) { return phaseStateClass(state) }
function memberPhaseLabel(m: BatchMemberView): string {
  const d = m.deployment
  if (d.current_index === null) return d.accepted ? '九個階段已完成' : '—'
  return d.phases[d.current_index]?.label ?? '—'
}
function memberReason(m: BatchMemberView): string {
  const d = m.deployment
  if (d.blocked_reason) return explainCode(d.blocked_reason)
  if (d.current_index !== null) {
    const job = d.phases[d.current_index]?.job
    if (job?.reason) return platformText(job.reason)
  }
  return ''
}
function deploymentLink(id: string): string {
  return '/deployments?deployment=' + encodeURIComponent(id)
}
</script>

<template>
  <div class="page batch-center" data-testid="batch-center">
    <div class="page-heading">
      <h1>批次部署中心</h1>
      <p>以同一部署配方批次建立多台機器的部署工作單，先交付各機櫃試跑機，放行後按輪次推進其餘機器。</p>
    </div>

    <div class="panel compact">
      <div class="row">
        <label>操作角色
          <select data-testid="batch-role" v-model="offlineActor" :disabled="busyAny">
            <option value="viewer">viewer（唯讀）</option>
            <option value="operator">operator</option>
            <option value="approver">approver</option>
          </select>
        </label>
        <button type="button" @click="connect" :disabled="busyAny">{{ busy.connect ? '連線中…' : '重新連線' }}</button>
        <button type="button" data-testid="batch-reload" @click="reloadAll" :disabled="busyAny || !connected">{{ busy.assets || busy.recipes || busy.batches ? '讀取中…' : '重新讀取' }}</button>
        <span class="status" :class="connected ? 'ok' : 'warn'">{{ connected ? '已連線' : '尚未連線' }}</span>
      </div>
      <p v-if="connected" class="hint">服務重啟後請重新連線；已提交的內容不會自動重送，請以重新讀取確認目前狀態。</p>
    </div>

    <div v-if="error" class="panel error-panel" data-testid="batch-error">{{ error }}</div>
    <div v-if="runtimeBlocked" class="panel error-panel" role="alert">
      {{ runtimeReason }}：目前為唯讀，禁止新的寫入操作；重新連線不會解除此狀態，保留資料供後續檢查。
    </div>
    <div v-if="assetsUnavailable || batchesUnavailable" class="panel error-panel" role="alert">
      目前 API 尚未載入批次部署功能，請在原終端按 Ctrl+C，再重新執行 pnpm offline；既有資料會保留。頁面不會自動重試。
    </div>

    <section class="panel">
      <h2>登記機櫃</h2>
      <p class="hint">輸入客戶與機櫃名稱，一次登記多台機器；登記成功後不會自動建立批次。每個機櫃只需登記一次。</p>
      <div class="row">
        <label>客戶
          <input data-testid="batch-register-customer" v-model="regCustomer" maxlength="40" />
        </label>
        <label>機櫃
          <input data-testid="batch-register-rack" v-model="regRack" maxlength="40" />
        </label>
        <label>機器數量（1–8）
          <input data-testid="batch-register-count" v-model.number="regCount" type="number" min="1" max="8" />
        </label>
        <button type="button" data-testid="batch-register-rack-submit" @click="registerRack" :disabled="!canOperate || !regOk || busy.register">{{ busy.register ? '登記中…' : '登記機櫃' }}</button>
      </div>
    </section>

    <section class="panel">
      <h2>建立批次</h2>
      <div class="row">
        <label>批次標題（上限 80 字）
          <input data-testid="batch-title" v-model="title" maxlength="80" placeholder="例如：客戶A 兩櫃標準部署" />
        </label>
        <label>部署配方（整批固定同一版本）
          <select data-testid="batch-recipe" v-model="recipeId" @change="recipeHint = ''">
            <option value="">（未選）</option>
            <option v-if="recipeId && !usableRecipes.some(r => r.id === recipeId)" :value="recipeId" disabled>所選版本目前不可用，請重新選擇</option>
            <option v-for="r in usableRecipes" :key="r.id" :value="r.id">{{ r.name }} · v{{ r.version }} · {{ r.id }}</option>
          </select>
        </label>
      </div>
      <p v-if="recipesUnavailable" class="warn">目前 API 尚未載入配方功能；批次需選擇已發布的部署配方，請在原終端按 Ctrl+C，再重新執行 pnpm offline。不會自動改選其他配方。</p>
      <p v-if="recipeHint" class="warn">{{ recipeHint }}</p>
      <p v-if="selectedRecipe" class="hint">使用配方 <strong>{{ selectedRecipe.name }}</strong>（v{{ selectedRecipe.version }} · {{ selectedRecipe.id }}）：映像、四種範本與逾時／驗收設定由配方固定，整批成員使用同一版本。</p>

      <div class="row">
        <label>客戶篩選
          <select data-testid="batch-customer-filter" v-model="customerFilter">
            <option value="">全部客戶</option>
            <option v-for="c in customerOptions" :key="c" :value="c">{{ c }}</option>
          </select>
        </label>
        <label>機櫃篩選
          <select data-testid="batch-rack-filter" v-model="rackFilter">
            <option value="">全部機櫃</option>
            <option v-for="r in rackOptions" :key="r" :value="r">{{ r }}</option>
          </select>
        </label>
        <button type="button" data-testid="batch-select-all" @click="toggleSelectAll" :disabled="!visibleAssets.length">{{ allVisibleSelected ? '取消選取可見機器' : '選取全部可見機器' }}</button>
        <span class="hint">已選 {{ selectedAssets.length }} 台 · {{ rackSelected.size }} 櫃<span v-if="selectedCustomers.length"> · 客戶：{{ selectedCustomers.join('、') }}</span></span>
      </div>
      <p class="hint">切換客戶篩選會清空選取與試跑選擇。每個所選機櫃需恰選一台試跑機，試跑需在所選機器內。</p>

      <div v-if="assetsUnavailable" class="warn">目前 API 尚未載入批次資產功能；請在原終端按 Ctrl+C，再重新執行 pnpm offline。</div>
      <div v-else class="table-scroll">
        <table class="assets">
          <thead>
            <tr><th>選取</th><th>機器</th><th>客戶</th><th>機櫃</th><th>試跑機</th></tr>
          </thead>
          <tbody>
            <tr v-for="a in visibleAssets" :key="a.node_id">
              <td><input type="checkbox" :data-testid="'batch-asset-' + a.node_id" :checked="!!selectedIds[a.node_id]" @change="toggleAsset(a)" /></td>
              <td>{{ a.node_name }}<details><summary>識別資料</summary><code>{{ a.node_id }}</code><br><code>{{ a.asset_id }}</code><br><code>{{ a.domain_id }}</code></details></td>
              <td>{{ a.customer }}</td>
              <td>{{ a.rack }}</td>
              <td>
                <input type="radio" :name="'canary-' + a.rack" :value="a.node_id" v-model="canarySelection[a.rack]" :disabled="!selectedIds[a.node_id]" :data-testid="'batch-canary-' + a.node_id" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!assetsUnavailable && !visibleAssets.length" class="hint">目前沒有符合篩選條件的機器。請先登記機櫃，或調整篩選條件。</p>
      <p v-if="selectedAssets.length && !canaryComplete" class="warn">試跑選擇尚未完成：每個所選機櫃需恰選一台試跑機。</p>
      <p v-if="selectedCustomers.length > 1" class="warn">所選機器橫跨多個客戶；一個批次只能包含同一客戶的機器，請調整選取。</p>

      <div class="row">
        <label>輪次總寬度（1–8 台／波）
          <input data-testid="batch-global-limit" v-model.number="globalLimit" type="number" min="1" max="8" />
        </label>
        <label>每櫃寬度（1–4 台／波）
          <input data-testid="batch-rack-limit" v-model.number="rackLimit" type="number" min="1" max="4" />
        </label>
        <label>每網域寬度
          <input readonly value="1（固定）" />
        </label>
      </div>
      <div class="row">
        <label>部署情境
          <select data-testid="batch-scenario" v-model="scenario">
            <option v-for="s in SCENARIOS" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </label>
        <label v-if="scenario !== 'success'">情境注入機器（僅此機器套用情境，其餘正常）
          <select data-testid="batch-fault-node" v-model="faultNodeId">
            <option value="">（未選）</option>
            <option v-for="a in selectedAssets" :key="a.node_id" :value="a.node_id">{{ a.node_name }} · {{ a.rack }} · {{ a.node_id }}</option>
          </select>
        </label>
      </div>
      <p v-if="scenario !== 'success' && !faultOk" class="warn">非正常情境需從所選機器中指定一台情境注入機器。</p>

      <div class="row">
        <button type="button" data-testid="batch-create" @click="createBatch" :disabled="!canOperate || !createReady || busy.create">{{ busy.create ? '建立中…' : '建立批次（含各機器工作單）' }}</button>
      </div>
      <p class="hint">建立批次會一次為所有成員機器建立工作單；任一機器已有進行中的工作單時，整批不會建立。建立後需 approver 核准才可試跑；試跑驗收成功後，另行放行其餘機器。</p>
    </section>

    <section class="panel">
      <h2>批次列表（{{ batchList?.items?.length ?? 0 }}）</h2>
      <ul class="item-list" data-testid="batch-list">
        <li v-for="b in batchList?.items ?? []" :key="b.id">
          <div class="item-head">
            <strong>{{ b.title }}</strong>
            <span>{{ b.customer }} · {{ b.members.length }} 台 · <span :class="memberStateClass(b.state)">{{ statusLabel(b.state) }}</span></span>
          </div>
          <p class="hint">id={{ b.id }} · 配方={{ b.recipe.name }} v{{ b.recipe.version }}<span v-if="b.stopped"> · 已停止後續</span></p>
          <button type="button" :data-testid="'batch-open-' + b.id" @click="openBatch(b.id)" :disabled="busy.detail">{{ busy.detail ? '載入中…' : '開啟批次' }}</button>
        </li>
      </ul>
      <p v-if="batchesUnavailable" class="warn">目前 API 尚未載入批次列表；請在原終端按 Ctrl+C，再重新執行 pnpm offline。</p>
      <p v-else-if="!batchList?.items?.length" class="hint">目前尚無批次。</p>
    </section>

    <section v-if="selectedBatch" class="panel" data-testid="batch-detail">
      <h2>{{ selectedBatch.title }}</h2>
      <p>
        客戶：{{ selectedBatch.customer }} · 配方：<strong>{{ selectedBatch.recipe.name }}</strong> v{{ selectedBatch.recipe.version }}
        （{{ selectedBatch.recipe.id }}） · 成員 {{ selectedBatch.members.length }} 台
        · <strong :class="memberStateClass(selectedBatch.state)">{{ statusLabel(selectedBatch.state) }}</strong>
      </p>
      <p v-if="selectedBatch.blocked_reason" class="warn">阻擋原因：{{ explainCode(selectedBatch.blocked_reason) }}</p>
      <p class="hint">已交付 {{ deliveredCount }} 台 · 需處理 {{ attentionCount }} 台 · 進行中或待開始 {{ inProgressCount }} 台；試跑已驗收 {{ canaryAcceptedRacks }}/{{ rackSummaries.length }} 櫃。</p>

      <details class="refs-box"><summary>批次範圍與雜湊紀錄</summary>
        <p>批次 id={{ selectedBatch.id }} · digest=<code>{{ selectedBatch.digest }}</code></p>
        <p>寬度限制：總寬 {{ selectedBatch.limits.global }}／櫃 {{ selectedBatch.limits.per_rack }}／網域 {{ selectedBatch.limits.per_domain }}；建立時間 {{ selectedBatch.created_at }}</p>
        <p>試跑機：{{ selectedBatch.members.filter(m => m.canary).map(m => m.node_name + '（' + m.rack + '）').join('、') || '（無）' }}</p>
      </details>

      <div class="row">
        <button type="button" data-testid="batch-approve" @click="approveBatchAction" :disabled="!canApproveBatch || busy.approve">{{ busy.approve ? '核准中…' : '核准此批次（approver）' }}</button>
        <button type="button" data-testid="batch-release" @click="releaseBatchAction" :disabled="!canReleaseBatch || busy.release">{{ busy.release ? '放行中…' : '放行其餘機器（approver）' }}</button>
        <button type="button" data-testid="batch-stop" @click="stopBatchAction" :disabled="!canStopBatch || busy.stop">{{ busy.stop ? '處理中…' : '停止後續輪次' }}</button>
      </div>
      <p class="hint">核准不會開始任何機器的工作；放行前只有各櫃試跑機可以推進，且需每櫃試跑完成九階段交付驗收後才能放行。放行與核准都以當次 digest 校驗。</p>
      <p v-if="rackSummaries.length && canaryAcceptedRacks < rackSummaries.length" class="hint">各櫃試跑狀態：{{ rackSummaries.map(r => r.rack + ' ' + (r.canaryAccepted ? '已驗收' : r.canaryState)).join('；') }}。</p>

      <section class="wave-panel" data-testid="batch-wave">
        <h3>目前輪次</h3>
        <p class="hint">每波只涵蓋固定數量機器的同一個階段；準備、核准、執行需分別手動進行，不會自動開始下一波或下一階段。</p>
        <template v-if="selectedBatch.wave">
          <p>
            輪次 #{{ selectedBatch.wave.index }}（第 {{ selectedBatch.wave.phase_index + 1 }} 階段） ·
            <strong :class="phaseStateClass(selectedBatch.wave.state)">{{ statusLabel(selectedBatch.wave.state) }}</strong>
            <span v-if="selectedBatch.wave.approved_by"> · 核准者 {{ selectedBatch.wave.approved_by }}</span>
          </p>
          <p v-if="selectedBatch.blocked_reason" class="warn">目前無法推進：{{ explainCode(selectedBatch.blocked_reason) }}</p>
          <details><summary>輪次條目與雜湊紀錄</summary>
            <p>wave id={{ selectedBatch.wave.id }} · digest=<code>{{ selectedBatch.wave.digest }}</code></p>
            <ul class="attempts">
              <li v-for="(e, ei) in selectedBatch.wave.entries" :key="ei">
                {{ e.node_id }} · deployment={{ e.deployment_id }} · plan={{ e.plan_id }}<span v-if="e.approval_id"> · approval={{ e.approval_id }}</span><span v-if="e.job_id"> · job={{ e.job_id }}</span>
              </li>
            </ul>
          </details>
        </template>
        <p v-else class="hint">目前沒有進行中的輪次；核准批次後可準備第一波。</p>
        <div class="row">
          <button type="button" data-testid="batch-prepare" @click="prepareWave" :disabled="!canPrepareWave || busy.prepare">{{ busy.prepare ? '準備中…' : '準備下一波' }}</button>
          <button type="button" data-testid="batch-approve-wave" @click="approveWaveAction" :disabled="!canApproveWave || busy.approveWave || selectedBatch.wave?.state !== 'prepared'">{{ busy.approveWave ? '核准中…' : '核准輪次計畫（approver）' }}</button>
          <button type="button" data-testid="batch-run" @click="runWaveAction" :disabled="!canRunWave || busy.run">{{ busy.run ? '執行中…' : '執行本輪／完成剩餘機器' }}</button>
          <button type="button" data-testid="batch-supersede" @click="supersedeWaveAction" :disabled="!canOperate || !selectedBatch.can_supersede || busy.prepare">撤回未提交本輪</button>
        </div>
        <p class="hint">遇失敗、結果未知或通路異常時，停止派發剩餘機器；處理已知故障後先完成原輪尚未執行機器，再準備新輪。每輪限制是同步派送寬度，不代表真正並行。停止後續不會解除未知隔離；撤回只適用於全部未提交的本輪，原計畫與核准保留。</p>
      </section>

      <section data-testid="batch-members">
        <div class="row">
          <h3>成員機器進度</h3>
          <label>復原方式（套用於個別機器的復原申請）
            <select v-model="recoveryFault" :disabled="!canOperate">
              <option value="success">恢復開機</option>
              <option value="unknown-submit">結果未知（保持資源隔離）</option>
            </select>
          </label>
        </div>
        <div class="table-scroll">
          <table class="assets members">
            <thead>
              <tr><th>機器</th><th>機櫃</th><th>試跑</th><th>狀態</th><th>進度</th><th>目前階段</th><th>原因</th><th>個別處理</th><th>工作單</th></tr>
            </thead>
            <tbody>
              <tr v-for="m in selectedBatch.members" :key="m.node_id">
                <td>{{ m.node_name }}<br /><code>{{ m.node_id }}</code></td>
                <td>{{ m.rack }}</td>
                <td>{{ m.canary ? '是' : '—' }}</td>
                <td :class="memberStateClass(m.deployment.state)">{{ statusLabel(m.deployment.state) }}</td>
                <td>{{ m.deployment.completed_count }}/9<span v-if="m.deployment.accepted"> · 驗收通過</span></td>
                <td>{{ memberPhaseLabel(m) }}</td>
                <td class="reason-cell">{{ memberReason(m) || '—' }}</td>
                <td class="actions-cell">
                  <button type="button" :data-testid="'batch-recovery-prepare-' + m.node_id" @click="memberAction(m, 'recovery-prepare')" :disabled="!recoveryPrepareOk(m) || busy.child">{{ busy.child ? '處理中…' : '申請復原' }}</button>
                  <button type="button" :data-testid="'batch-recovery-approve-' + m.node_id" @click="memberAction(m, 'recovery-approve')" :disabled="!recoveryApproveOk(m) || busy.child">{{ busy.child ? '處理中…' : '核准復原' }}</button>
                  <button type="button" :data-testid="'batch-recovery-run-' + m.node_id" @click="memberAction(m, 'recovery-run')" :disabled="!recoveryRunOk(m) || busy.child">{{ busy.child ? '處理中…' : '執行復原' }}</button>
                  <button type="button" :data-testid="'batch-retry-' + m.node_id" @click="memberAction(m, 'retry-acceptance')" :disabled="!retryOk(m) || busy.child">{{ busy.child ? '處理中…' : '重新驗收' }}</button>
                </td>
                <td><a class="nav-link" :href="deploymentLink(m.deployment.id)">查看工作單</a></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="hint">「申請復原」僅在安裝寫入完成但開機已知失敗且資源已釋放時可用；核准與執行需不同角色分別進行。復原成功後仍需手動重新驗收；原失敗任務與證據保持原樣，不會被改寫。「重新驗收」需驗收已知終態失敗且資源已釋放，會以新的核准進行，原失敗紀錄保留。</p>

        <details v-for="m in selectedBatch.members" :key="m.node_id + '-detail'" class="member-detail">
          <summary>{{ m.node_name }}（{{ m.rack }}{{ m.canary ? ' · 試跑' : '' }}）九階段明細</summary>
          <p class="hint">deployment={{ m.deployment.id }} · 情境={{ m.deployment.scenario }}<span v-if="m.deployment.recipe"> · 配方 {{ m.deployment.recipe.name }} v{{ m.deployment.recipe.version }}</span></p>
          <p v-if="m.deployment.blocked_reason" class="warn">阻擋原因：{{ explainCode(m.deployment.blocked_reason) }}</p>
          <ol class="phase-grid">
            <li v-for="(p, idx) in m.deployment.phases" :key="p.id" :class="['phase-card', phaseStateClass(p.state), { current: idx === m.deployment.current_index }]">
              <strong>{{ idx + 1 }}. {{ p.label }}</strong>
              <p class="hint">{{ p.description }}</p>
              <p>{{ statusLabel(p.state) }}{{ p.destructive ? ' · 會變更機器資料' : '' }}<span v-if="p.resolved_by_recovery">（開機失敗已由復原任務處理，原失敗紀錄保留）</span></p>
              <p v-if="p.job" class="hint">job={{ p.job.id }} · {{ statusLabel(p.job.state) }}<span v-if="p.job.reason"> · {{ platformText(p.job.reason) }}</span></p>
            </li>
          </ol>
          <div v-if="m.deployment.recovery" class="recovery-summary">
            <p>開機失敗復原：{{ statusLabel(m.deployment.recovery.state) }}<span v-if="m.deployment.recovery.blocked_reason"> · {{ explainCode(m.deployment.recovery.blocked_reason) }}</span></p>
            <p class="hint">原失敗任務 {{ m.deployment.recovery.original_job_id }} 保持原樣；復原紀錄 {{ m.deployment.recovery.attempts.length }} 筆。</p>
            <ul v-if="m.deployment.recovery.attempts.length" class="attempts">
              <li v-for="(a, ai) in m.deployment.recovery.attempts" :key="ai">plan={{ a.plan_id }} · job={{ a.job_id ?? '（無）' }} · {{ statusLabel(a.state) }} · {{ a.reason ? explainCode(a.reason) : '（無原因）' }}</li>
            </ul>
          </div>
        </details>
      </section>
    </section>
  </div>
</template>

<style scoped>
.batch-center .panel.compact { padding: 0.5rem 0.75rem; }
.batch-center .panel { padding: 16px; margin-bottom: 0.75rem; }
.batch-center p, .batch-center li, .batch-center code { overflow-wrap: anywhere; }
.batch-center select, .batch-center input { max-width: 100%; }
.batch-center button { border: 1px solid #b9cdd7; border-radius: 5px; padding: 7px 11px; cursor: pointer; color: #21666d; background: #fff; }
.batch-center button:disabled { opacity: 0.5; cursor: not-allowed; }
.batch-center button:focus-visible, .batch-center select:focus-visible, .batch-center input:focus-visible, .batch-center a:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.batch-center .row { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 0.5rem; }
.batch-center label { display: flex; flex-direction: column; font-size: 0.85rem; gap: 0.2rem; }
.batch-center select, .batch-center input { font-size: 0.85rem; padding: 0.25rem; }
.batch-center .status.ok { color: #0f766e; font-weight: 600; }
.batch-center .status.warn { color: #b45309; font-weight: 600; }
.batch-center .error-panel { background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; padding: 0.6rem 0.9rem; white-space: pre-wrap; }
.batch-center .hint { color: #475569; font-size: 0.85rem; }
.batch-center .warn { color: #b45309; }
.batch-center .pass { color: #0f766e; }
.batch-center .fail { color: #b91c1c; font-weight: 600; }
.batch-center .unknown { color: #b45309; }
.batch-center ul { list-style: none; padding-left: 0; margin: 0.3rem 0; }
.batch-center li { margin-bottom: 0.2rem; font-size: 0.85rem; }
.batch-center .item-list li { border: 1px solid #e2e8f0; border-radius: 6px; padding: 0.5rem 0.6rem; margin-bottom: 0.4rem; background: #fff; font-size: 0.85rem; }
.batch-center .item-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; }
.batch-center .table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0.4rem 0; }
.batch-center table.assets { border-collapse: collapse; width: 100%; min-width: 820px; font-size: 0.85rem; }
.batch-center table.assets th, .batch-center table.assets td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e2e8f0; white-space: nowrap; }
.batch-center table.assets td.reason-cell { white-space: normal; min-width: 160px; }
.batch-center table.assets td.actions-cell { white-space: normal; }
.batch-center table.assets td.actions-cell button { display: inline-block; margin: 2px 4px 2px 0; padding: 4px 8px; font-size: 0.78rem; }
.batch-center .refs-box { border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; padding: 0.5rem 0.7rem; margin: 0.5rem 0; }
.batch-center .refs-box p { margin: 0.25rem 0; font-size: 0.85rem; }
.batch-center .wave-panel { border: 1px solid #b9cdd7; border-radius: 6px; background: #f0f7f8; padding: 0.6rem 0.8rem; margin: 0.6rem 0; }
.batch-center .wave-panel h3 { margin-top: 0; }
.batch-center .wave-panel p { margin: 0.25rem 0; font-size: 0.85rem; }
.batch-center .phase-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.6rem; list-style: none; padding: 0; margin: 0.5rem 0; }
.batch-center .phase-card { border: 1px solid #cbd5e1; border-radius: 6px; padding: 0.5rem 0.6rem; background: #f8fafc; font-size: 0.85rem; }
.batch-center .phase-card.current { border-color: #0f766e; box-shadow: 0 0 0 2px rgba(15, 118, 110, 0.2); }
.batch-center .phase-card.pass { border-color: #0f766e; }
.batch-center .phase-card.fail { border-color: #b91c1c; }
.batch-center .phase-card.warn { border-color: #b45309; }
.batch-center .member-detail { border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; padding: 0.4rem 0.6rem; margin-top: 0.4rem; }
.batch-center .member-detail summary { cursor: pointer; color: #21666d; font-weight: 600; font-size: 0.85rem; }
.batch-center .recovery-summary { border-top: 1px dashed #cbd5e1; margin-top: 0.5rem; padding-top: 0.4rem; }
.batch-center .recovery-summary p { margin: 0.25rem 0; font-size: 0.85rem; }
.batch-center .attempts { margin-top: 0.3rem; font-size: 0.78rem; color: #475569; }
.batch-center .nav-link { color: #21666d; font-weight: 600; white-space: nowrap; }
@media (max-width: 640px) {
  .batch-center .page-heading { flex-direction: column; align-items: flex-start; gap: 8px; }
  .batch-center .row { flex-direction: column; align-items: stretch; }
  .batch-center .phase-grid { grid-template-columns: 1fr; }
  .batch-center table.assets { min-width: 760px; }
}
</style>
