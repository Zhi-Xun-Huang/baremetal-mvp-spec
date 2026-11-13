<script setup lang="ts">
// W-09 APP slice. The selected asset drives the machine header, badges, spec
// fields, source details and the KVM URL. The API's state.machine stays the
// only operational target: prepare/execute/accept/save are offered solely
// while that node is the one being viewed, and every submit path re-checks it
// at call time. No target field is ever added to a request.
//
// Deploy keeps the OS choice inside the confirmation dialog: pick an image ->
// prepare-deployment freezes a plan in the same dialog -> typed confirmation,
// exclusive window and destructive consent -> single execute. Changing the
// image invalidates the prepared plan. Selection, prepare and submit are all
// explicit; polling stays GET /state only and never replays actions.
//
// Erase follows the same dialog pattern with a storage choice instead of an
// image: direct (no RAID) or raid1 (OS RAID1). Changing the choice invalidates
// the plan. Deploy only displays the storage mode frozen by the last successful
// erase (state.capabilities.storageMode); it never offers to change it.
//
// Retry: a failed or unknown step is never resent. The server may offer the
// same stage again (stage.retryOf, still gated by enabled/reason); the operator
// then walks the normal prepare -> confirm path, which yields a new plan and a
// new job. The original job record and any partial effects stay as they are.
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { tr, locale, setLocale } from './i18n'
import { theme, toggleTheme } from './theme'
import { demoApi } from './client'
import type { ActionId, ActionPlan, Acceptance, AssetMetadata, DemoState, Job, Stage, StorageMode,StorageTarget } from '../contracts/demo-api'
import FlowPanel from './components/FlowPanel.vue'
import KvmPanel from './components/KvmPanel.vue'
import JobLogPanel from './components/JobLogPanel.vue'
import AssetPanel from './components/AssetPanel.vue'
import ConfigDriveEditor from './components/ConfigDriveEditor.vue'
import NodeOnboarding from './components/NodeOnboarding.vue'
import RegistrationEditor from './components/RegistrationEditor.vue'
import {machineRemovalApi,onboardingApi,storageApprovalApi} from './onboarding-client'

// Optional retry fields announced by the backend; read-only on this side.
type RetryStage = Stage & { retryOf?: string }
type RetryPlan = ActionPlan & { retryOf?: string }
type RetryJob = Job & { retryOf?: string | null; retriedBy?: string | null }

/* ---------- state ---------- */
const state = ref<DemoState | null>(null)
const otherFleetBlockers=computed(()=>{const s=state.value;return s?.fleetBlockers?.filter(b=>b.nodeUuid!==s.machine.id)??[]})
const fleetRunning=computed(()=>state.value?.fleetBlockers?.some(b=>['queued','running'].includes(b.status))??false)
const fleetActionLabels:Record<string,string>={prepare:'準備機器',inspect:'硬體盤點',erase:'磁碟擦除與儲存配置',ready:'網路與部署準備',deploy:'部署作業系統',recycle:'退役回收',enroll:'入庫建檔'}
const fleetActionLabel=(action:string)=>fleetActionLabels[action]?tr(fleetActionLabels[action]!):action
const hasCurrentDeployment=computed(()=>{const s=state.value;return !!s?.jobs.some(j=>j.action==='deploy'&&j.status==='completed'&&(j.cycleNumber??s.cycle?.number)===s.cycle?.number)})
const registrationRetryAction=computed(()=>state.value?.jobs.find(j=>['prepare','inspect'].includes(j.action)&&['failed','unknown'].includes(j.status)&&!j.retriedBy)?.action)
const onboardingOpen=ref(false)
const registrationOpen=ref(false)
async function onRegistrationSaved(){registrationOpen.value=false;await onRefresh();ElMessage.success(tr('入庫設定已更新；若有未完成的步驟，請重新準備。'))}
async function onRegistrationClosed(){registrationOpen.value=false;try{applyState(await demoApi.state())}catch(error){actionError.value=error instanceof Error?error.message:tr('請重新讀取更新狀態')}}
async function onRetryRegistration(){
  if(busy.value||refreshing.value||savingAsset.value||runningJob(state.value))return
  await onRefresh()
  const action=registrationRetryAction.value??'prepare'
  const stage=state.value?.stages.find(s=>s.id===action)
  if(stage?.enabled)await onAct(action)
  else actionError.value=state.value?.connection.error??stage?.reason??tr('尚無最新閒置狀態，請先核對 Ironic 與 Redfish 設定。')
}
const insecureLan=location.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(location.hostname)
const oldRemovalPlanId=ref('')
async function onSelectMachine(id:string) {
  if(!state.value?.fleetEnabled){selectedAssetId.value=id;return}
  if(switchBusy.value)return
  ++reconcileEpoch
  busy.value=true;stopPolling();registrationOpen.value=false;configEditorOpen.value=false;confirmOpen.value=false;acceptOpen.value=false;confirmPlan.value=null
  try{state.value=await demoApi.selectNode(id);selectedAssetId.value=id;selectedImageId.value='';actionError.value='';awaitingState.value=false;schedulePoll()}
  catch(error){actionError.value=error instanceof Error?error.message:tr('無法切換節點')}
  finally{busy.value=false;schedulePoll()}
}
async function onRegistered(id:string){onboardingOpen.value=false;await onSelectMachine(id);ElMessage.success(tr('新機已登記，請另行確認「準備機器」與「開始盤點」。'))}
async function onRemoveOldRecord(){
  if(anyBusy.value||insecureLan)return
  busy.value=true
  try{
    const pendingId=oldRemovalPlanId.value||state.value?.onboardingStatus?.oldRemovalPending
    if(pendingId){const r=await machineRemovalApi.resolve(pendingId);if(r.deleted){oldRemovalPlanId.value='';state.value=await demoApi.bootstrap();selectedAssetId.value=state.value.machine.id;ElMessage.success(tr('已確認機器刪除。'))}else actionError.value=r.reason??tr('結果尚未確認；沒有重新刪除');return}
    const plan=await machineRemovalApi.prepare()
    await ElMessageBox.confirm(tr('刪除 {name} 的 Ironic 節點及網卡登錄，並移除機器卡片；不擦除實機，歷史工作保留。UUID：{uuid}。',{name:plan.nodeName,uuid:plan.nodeUuid}),tr('刪除機器'),
      {confirmButtonText:tr('刪除機器'),cancelButtonText:tr('取消'),type:'warning'})
    oldRemovalPlanId.value=plan.id
    const r=await machineRemovalApi.execute(plan.id,plan.confirmation)
    if(r.deleted){oldRemovalPlanId.value='';state.value=await demoApi.bootstrap();selectedAssetId.value=state.value.machine.id;ElMessage.success(tr('機器已刪除，歷史工作保留。'))}
    else if(r.canPrepareAgain){oldRemovalPlanId.value='';actionError.value=r.reason??tr('前置核對停止；沒有送出刪除命令，可重新準備。')}
  }catch(error){if(error!=='cancel'&&error!=='close')actionError.value=error instanceof Error?error.message:tr('結果待確認，請查詢原移除工作')}
  finally{busy.value=false}
}
async function onResolveEnrollment(operationId:string){
  if(anyBusy.value||insecureLan)return
  busy.value=true
  try{const r=await onboardingApi.resolve(operationId);if(r.status==='registered'&&r.nodeId){busy.value=false;await onRegistered(r.nodeId)}else actionError.value=r.reason??tr('入庫結果待確認，不會自動重送')}
  catch(error){actionError.value=error instanceof Error?error.message:tr('無法確認入庫結果')}finally{busy.value=false}
}
const configEditorOpen=ref(false)
// Do not let a slower older response replace a newer snapshot.
function applyState(next: DemoState) {
  // Selection changes only through selectNode. A late poll for a different
  // machine must never replace the selected machine's jobs or frozen plans.
  if (state.value && next.machine.id !== state.value.machine.id) return false
  if (state.value && Date.parse(next.updatedAt) < Date.parse(state.value.updatedAt)) return false
  state.value = next
  return true
}
const awaitingState = ref(false)
let reconcileEpoch = 0
const bootError = ref('')
const actionError = ref('')
const busy = ref(false) // true while any mutating request is in flight
const refreshing = ref(false)
const savingAsset = ref(false)
const loadingImages = ref(false)
const selectedImageId = ref('')
const selectedAssetId = ref('')
const selectedImage = computed(() => state.value?.catalog.images.find(i => i.id === selectedImageId.value))
watch(() => state.value?.catalog.images, images => {
  if (selectedImageId.value && !images?.some(i => i.id === selectedImageId.value)) selectedImageId.value = ''
})
async function loadImages() {
  if (loadingImages.value || !state.value) return
  const epoch=reconcileEpoch
  loadingImages.value = true
  try { applyState(await demoApi.images()) }
  catch (err) { if(epoch===reconcileEpoch)actionError.value = err instanceof Error ? err.message : String(err) }
  finally { loadingImages.value = false }
}

const readOnly = computed(() => state.value?.connection.historical ?? false)
const anyBusy = computed(() => busy.value || refreshing.value || savingAsset.value || awaitingState.value)
// Waiting for a job result belongs to that machine, and must not trap the
// operator on its page. Short in-flight form submissions still finish first.
const switchBusy = computed(() => busy.value || refreshing.value || savingAsset.value)
function onConfigDriveSaved(next:DemoState) {
  applyState(next);confirmOpen.value=false;confirmPlan.value=null;resetConfirmGates()
  ElMessage.success(tr('ConfigDrive 新版本已儲存，部署前請重新準備計畫。'))
}
async function onStartCycle() {
  if(!operationalView.value || anyBusy.value || !state.value?.cycle?.canStartNext) return
  const number=state.value.cycle.number
  busy.value=true
  try {
    await ElMessageBox.confirm(tr('保留本輪工作與驗收紀錄，建立新的生命週期。這個動作不會擦除磁碟、部署或開關機。'),tr('開始新一輪生命週期'),
      {confirmButtonText:tr('開始新一輪'),cancelButtonText:tr('取消'),type:'info'})
    applyState(await demoApi.startCycle(number))
    confirmOpen.value=false;acceptOpen.value=false;confirmPlan.value=null;selectedImageId.value=''
    ElMessage.success(tr('已開始第 {number} 輪，請從準備機器開始。',{number:state.value?.cycle?.number ?? ''}))
  } catch(error) {
    if(error!=='cancel' && error!=='close') actionError.value=error instanceof Error?error.message:String(error)
  } finally {busy.value=false}
}

/* ---------- new-node storage approval (unlocks step 4) ---------- */
// Approves the full disk set from this node's own fresh inventory. Prepare ->
// confirm dialog -> single execute; a cancelled prompt sends nothing.
const storageApproval=computed(()=>state.value?.storageApproval)
async function onApproveStorage(){
  const s=state.value
  if(!s||!operationalView.value||anyBusy.value||runningJob(s)||!s.storageApproval?.eligible)return
  busy.value=true;actionError.value=''
  const asset=activeAssetId.value
  try{
    const plan=await storageApprovalApi.prepare()
    if(asset!==activeAssetId.value)return
    const message=h('div',{'data-testid':'storage-approval-prompt'},[
      h('p',tr('核定 {count} 顆磁碟為此機器的完整磁碟集合；不擦除、不開關機。',{count:plan.disks.length})),
      h('ul',plan.summary.map(line=>h('li',line))),
    ])
    await ElMessageBox.confirm(message,tr('核定此機器的磁碟'),
      {confirmButtonText:tr('核定磁碟'),cancelButtonText:tr('取消'),type:'warning'})
    if(asset!==activeAssetId.value)return
    if(Date.parse(plan.expiresAt)<=Date.now()){actionError.value=tr('核定計畫已到期，請重新核定。');return}
    applyState(await storageApprovalApi.execute(plan.id,plan.confirmation))
    schedulePoll()
    ElMessage.success(tr('已核定磁碟；第 4 步可設定擦除與 RAID。'))
  }catch(error){if(error!=='cancel'&&error!=='close')actionError.value=error instanceof Error?error.message:tr('核定結果待確認，請重新查詢最新狀態')}
  finally{busy.value=false}
}

// Local record change only (no Ironic write); needed after a disk swap so a new report can be approved.
async function onRevokeStorageApproval(){
  const s=state.value
  if(!s||!operationalView.value||anyBusy.value||runningJob(s)||!s.storageApproval?.approved)return
  try{await ElMessageBox.confirm(tr('撤銷這台機器的磁碟核定後，第 4 步以後會停用，需重新盤點並重新核定。不會擦除或寫入 Ironic。已完成擦除／儲存配置時須先回收入池。'),tr('撤銷磁碟核定'),{confirmButtonText:tr('撤銷核定'),cancelButtonText:tr('取消'),type:'warning'})}
  catch{return}
  busy.value=true;actionError.value=''
  try{applyState(await storageApprovalApi.revoke());schedulePoll();ElMessage.success(tr('已撤銷磁碟核定；請重新盤點後再核定。'))}
  catch(error){actionError.value=error instanceof Error?error.message:tr('撤銷結果待確認，請重新查詢最新狀態')}
  finally{busy.value=false}
}

/* ---------- selected asset vs operational target ---------- */
// state.machine is the node the API operates on. Other assets are preview
// only: the header/badges/KVM follow the selection, while every mutating
// action stays bound to the operational node and is disabled elsewhere.
const selectedAssetEntry = computed(() => {
  const s = state.value
  if (!s) return null
  return s.assets.find(a => a.machine.id === selectedAssetId.value)
    ?? s.assets.find(a => a.machine.id === s.machine.id)
    ?? null
})
const activeAssetId = computed(() => selectedAssetEntry.value?.machine.id ?? state.value?.machine.id ?? '')
const machine = computed(() => selectedAssetEntry.value?.machine ?? state.value?.machine ?? null)
const bmcManagementHost = computed(() => {
  const address=machine.value?.bmcAddress || machine.value?.bmcUrl
  if(!address)return tr('未取得')
  try{return new URL(address).hostname || tr('未取得')}catch{return tr('未取得')}
})
const operationalView = computed(() => !!state.value && activeAssetId.value === state.value.machine.id)

// Previewing a different node: freeze every flow button, one neutral note.
const flowStages = computed<Stage[]>(() => {
  const s = state.value
  if (!s) return []
  if (operationalView.value) return s.stages
  return s.stages.map(st => ({ ...st, enabled: false, status: 'unknown', reason: '' }))
})

/* ---------- bootstrap + polling ---------- */
const POLL_MS = 5000
let pollTimer: number | null = null

function stopPolling() {
  if (pollTimer !== null) { window.clearTimeout(pollTimer); pollTimer = null }
}

// Only queued/running jobs hold the exclusive lock. A failed or unknown job is
// a finished record: it must not keep the whole page busy, otherwise the
// operator could never prepare the retry the server offers.
function runningJob(s: DemoState | null): Job | null {
  if (!s) return null
  return s.jobs.find((j) => j.status === 'running' || j.status === 'queued') ?? null
}

// GET /state only, never a resend of any action.
async function pollState() {
  const current = state.value
  if (!current || (!runningJob(current) && !fleetRunning.value && !awaitingState.value)) { stopPolling(); return }
  const epoch = reconcileEpoch
  try {
    const next = await demoApi.state()
    if(epoch!==reconcileEpoch)return
    actionError.value = ''
    if (applyState(next) && epoch === reconcileEpoch) awaitingState.value = false
  } catch (err) {
    if(epoch===reconcileEpoch)actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    schedulePoll()
  }
}

function schedulePoll() {
  stopPolling()
  if (unmounted) return
  if (runningJob(state.value) || fleetRunning.value || awaitingState.value) pollTimer = window.setTimeout(pollState, POLL_MS)
}

onMounted(async () => {
  try {
    state.value = await demoApi.bootstrap()
    selectedAssetId.value = state.value.machine.id
    void loadImages()
    bootError.value = ''
    schedulePoll()
    scheduleAutoRefresh()
  } catch (err) {
    bootError.value = err instanceof Error ? err.message : String(err)
  }
})
document.addEventListener('visibilitychange', onVisibilityChange)

onBeforeUnmount(() => {
  unmounted = true
  stopPolling()
  stopAutoRefresh()
  document.removeEventListener('visibilitychange', onVisibilityChange)
})

/* ---------- background status refresh (read-only, every 30 s) ---------- */
// POST /refresh only re-reads Ironic/Redfish status; it never sends an action.
// It deliberately does not touch busy/refreshing (so KVM input and buttons are
// not disabled on every tick) and never clears or sets actionError. The 5 s
// GET /state job poll above is unchanged.
const AUTO_REFRESH_MS = 30000
const AUTO_REFRESH_MIN_GAP_MS = 5000
let autoTimer: number | null = null
let autoInFlight = false
let lastAutoAt = 0
let unmounted = false
let statusRead: Promise<DemoState> | null = null
let statusReadNode = ''
function readStatus() {
  const node = state.value?.machine.id ?? ''
  if (!statusRead || statusReadNode !== node) {
    statusReadNode = node
    const pending = demoApi.refresh().finally(() => { if (statusRead === pending) statusRead = null })
    statusRead = pending
  }
  return statusRead
}

function stopAutoRefresh() {
  if (autoTimer !== null) { window.clearTimeout(autoTimer); autoTimer = null }
}

function scheduleAutoRefresh(delay = AUTO_REFRESH_MS) {
  stopAutoRefresh()
  if (unmounted || document.hidden || !state.value) return
  autoTimer = window.setTimeout(autoRefresh, delay)
}

async function autoRefresh() {
  autoTimer = null
  if (unmounted || document.hidden || !state.value) return
  // Never overlap a user action, a manual refresh, a node switch or another
  // background read; try again on the next tick instead.
  if (autoInFlight || busy.value || refreshing.value || savingAsset.value) { scheduleAutoRefresh(); return }
  autoInFlight = true
  lastAutoAt = Date.now()
  const epoch = reconcileEpoch
  const node = state.value.machine.id
  const snapshot = state.value
  try {
    const next = await readStatus()
    // A node switch or a new execute happened meanwhile: drop the old answer.
    if (unmounted || epoch !== reconcileEpoch || state.value?.machine.id !== node || state.value !== snapshot || busy.value || refreshing.value || savingAsset.value) return
    if (applyState(next)) awaitingState.value = false
    schedulePoll()
  } catch {
    // Background read only: keep the current snapshot and any operation error.
  } finally {
    autoInFlight = false
    scheduleAutoRefresh()
  }
}

function onVisibilityChange() {
  if (document.hidden) { stopAutoRefresh(); return }
  // Back to visible: update now unless a background read just ran.
  const since = Date.now() - lastAutoAt
  scheduleAutoRefresh(since >= AUTO_REFRESH_MIN_GAP_MS ? 0 : AUTO_REFRESH_MIN_GAP_MS - since)
}

async function onRefreshRetryBootstrap() {
  if (state.value || anyBusy.value) return
  bootError.value = ''
  try {
    state.value = await demoApi.bootstrap()
    selectedAssetId.value = state.value.machine.id
    bootError.value = ''
    schedulePoll()
    scheduleAutoRefresh()
  } catch (err) {
    bootError.value = err instanceof Error ? err.message : String(err)
  }
}

/* ---------- refresh (explicit re-query) ---------- */
async function onRefresh() {
  if (!state.value || busy.value || refreshing.value || savingAsset.value) return
  refreshing.value = true
  const epoch = reconcileEpoch
  try {
    const next = await readStatus()
    if (unmounted || epoch !== reconcileEpoch) return
    if (applyState(next)) awaitingState.value = false
    actionError.value = ''
    schedulePoll()
  } catch (err) {
    if (!unmounted && epoch === reconcileEpoch) actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    refreshing.value = false
    lastAutoAt = Date.now()
    // A manual re-query restarts the 30 s background interval.
    scheduleAutoRefresh()
  }
}

/* ---------- confirm (prepare -> execute) dialog ---------- */
const confirmOpen = ref(false)
const confirmPlan = ref<ActionPlan | null>(null)
const confirmWindow = ref(false)
const confirmOverwrite = ref(false)
// Which flow the dialog was opened for. Kept separate from the plan so a
// no-plan erase dialog never falls back to the deploy OS selector.
const dialogAction = ref<ActionId | null>(null)
const selectedStorageMode = ref<StorageMode | ''>('')
const selectedRaidMembers=ref<string[]>([])
const selectedDeployDevice=ref('')
const raidMembers=computed(()=>state.value?.storage?.target?.memberWwns ?? state.value?.machine.disks.map(d=>d.wwn) ?? [])
const deployDevices=computed(()=>state.value?.capabilities.storageMode==='raid1'
  ? [{value:'os-raid1',label:`OS RAID1 · ${raidMembers.value.join(' + ')}`}]
  : (state.value?.machine.disks ?? []).map(d=>({value:d.wwn,label:`${d.model} · ${d.serial} · ${d.wwn}`})))
const chosenDeployTarget=computed<StorageTarget|undefined>(()=>!selectedDeployDevice.value?undefined:state.value?.capabilities.storageMode==='raid1'
  ? {kind:'raid',memberWwns:[...raidMembers.value].sort()}:{kind:'disk',memberWwns:[selectedDeployDevice.value]})
watch([selectedRaidMembers,selectedDeployDevice],()=>{
  planRequest++;confirmPlan.value=null;resetConfirmGates()
},{deep:true,flush:'sync'})
let planRequest = 0
watch(activeAssetId, () => {
  configEditorOpen.value=false
  planRequest++
  confirmOpen.value = false
  confirmPlan.value = null
  dialogAction.value = null
  acceptOpen.value = false
  resetConfirmGates()
}, { flush: 'sync' })
watch(confirmOpen, open => { if (!open) planRequest++ }, { flush: 'sync' })

function resetConfirmGates() {
  confirmWindow.value = false
  confirmOverwrite.value = false
}

async function onAct(id: ActionId) {
  const s = state.value
  if (!s) return
  if (!operationalView.value) return // preview-only selection: nothing may be sent
  if (anyBusy.value || runningJob(s)) return
  if (id === 'deploy') {
    if(readOnly.value || !s.stages.some(st=>st.id===id && st.enabled))return
    // Selection phase: open the dialog with an empty choice; the frozen plan
    // is only created when the user presses prepare-deployment.
    if (!s.catalog.images.length && !s.catalog.error && !loadingImages.value) void loadImages()
    confirmPlan.value = null
    dialogAction.value = 'deploy'
    selectedImageId.value = ''
    selectedDeployDevice.value=''
    resetConfirmGates()
    confirmOpen.value = true
    return
  }
  // Local asset enrollment never touches hardware, so a historical connection
  // does not block it. Every other action still requires fresh state.
  if (readOnly.value && id !== 'enroll') { ElMessage.warning(tr('請先更新節點狀態，再送出操作。')); return }
  if (!s.stages.some(st => st.id === id && st.enabled)) return
  // Human attestation has its own dialog, not a disk plan.
  if (id === 'accept') { openAcceptance(); return }
  if (id === 'erase') {
    // Storage choice phase: empty selection; the plan is only frozen when the
    // user presses prepare-storage.
    confirmPlan.value = null
    dialogAction.value = 'erase'
    selectedStorageMode.value = ''
    selectedRaidMembers.value=[]
    resetConfirmGates()
    confirmOpen.value = true
    return
  }
  busy.value = true
  actionError.value = ''
  const request = ++planRequest
  const asset = activeAssetId.value
  try {
    const plan = await demoApi.prepare(id)
    if (request !== planRequest || asset !== activeAssetId.value) return
    confirmPlan.value = plan
    dialogAction.value = id
    resetConfirmGates()
    confirmOpen.value = true
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

// Any change of the chosen image invalidates a frozen deploy plan; the user
// must press prepare again. Nothing is ever picked or submitted implicitly.
watch(selectedImageId, () => {
  if (dialogAction.value === 'erase') return // image is not part of an erase plan
  planRequest++
  if (confirmPlan.value?.action === 'deploy') {
    confirmPlan.value = null
    resetConfirmGates()
  }
}, { flush: 'sync' })

// Same rule for the erase storage choice: any change drops the frozen plan,
// all gates and any in-flight prepare reply.
watch(selectedStorageMode, () => {
  if (dialogAction.value !== 'erase') return
  planRequest++
  if (confirmPlan.value?.action === 'erase') {
    confirmPlan.value = null
    resetConfirmGates()
  }
}, { flush: 'sync' })

async function onPrepareErase() {
  const s = state.value
  if (!s || !operationalView.value || dialogAction.value !== 'erase') return
  if (readOnly.value) { ElMessage.warning(tr('請先更新節點狀態，再送出操作。')); return }
  if (anyBusy.value || runningJob(s) || !eraseCanPrepare.value) return
  const mode = selectedStorageMode.value
  if (mode !== 'direct' && mode !== 'raid1') return
  busy.value = true
  actionError.value = ''
  const request = ++planRequest
  const asset = activeAssetId.value
  try {
    // Erase never carries an image; only the explicitly chosen storage mode.
    const plan = await demoApi.prepare('erase', undefined, mode,mode==='raid1'?{kind:'raid',memberWwns:[...selectedRaidMembers.value].sort()}:undefined)
    if (request !== planRequest || asset !== activeAssetId.value || !confirmOpen.value || dialogAction.value !== 'erase' || mode !== selectedStorageMode.value) return
    confirmPlan.value = plan
    resetConfirmGates()
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
    try {applyState(await demoApi.state())} catch { /* Keep the original prepare error. */ }
  } finally {
    busy.value = false
  }
}

async function onPrepareDeployment() {
  const s = state.value
  if (!s || !operationalView.value || dialogAction.value !== 'deploy') return
  if (readOnly.value) { ElMessage.warning(tr('請先更新節點狀態，再送出操作。')); return }
  if (anyBusy.value || runningJob(s) || !deployCanPrepare.value || raidImageBlocked.value) return
  const imageId = selectedImageId.value
  if (!imageId || !s.catalog.images.some(i => i.id === imageId)) return
  busy.value = true
  actionError.value = ''
  const request = ++planRequest
  const asset = activeAssetId.value
  try {
    // Storage mode is not sent: deploy follows the mode frozen by the last erase.
    const plan = await demoApi.prepare('deploy', imageId,undefined,chosenDeployTarget.value)
    if (request !== planRequest || asset !== activeAssetId.value || !confirmOpen.value || dialogAction.value !== 'deploy' || imageId !== selectedImageId.value) return
    confirmPlan.value = plan
    resetConfirmGates()
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
    try {applyState(await demoApi.state())} catch { /* Keep the original prepare error. */ }
  } finally {
    busy.value = false
  }
}

// Original job ID when the frozen plan is a manual retry (new plan, new job).
const planRetryOf = computed(() => (confirmPlan.value as RetryPlan | null)?.retryOf ?? '')
const stageRetryOf = computed(() => {
  const action = confirmPlan.value?.action
  return (state.value?.stages.find(st => st.id === action) as RetryStage | undefined)?.retryOf ?? ''
})
const retryMismatch = computed(() => !!planRetryOf.value && planRetryOf.value !== stageRetryOf.value)

const confirmReady = computed(() => {
  const plan = confirmPlan.value
  // Local enrollment is exempt from the fresh-connection and hardware gates only.
  const localOnly = plan?.action === 'enroll'
  if (!plan || !operationalView.value || (readOnly.value && !localOnly) || plan.nodeName !== machine.value?.name || anyBusy.value || runningJob(state.value)) return false
  if (!state.value || (!state.value.capabilities.hardwareEnabled && !localOnly) || !state.value.stages.some(st => st.id === plan.action && st.enabled)) return false
  if (plan.action !== dialogAction.value) return false
  if (plan.action === 'deploy' && plan.image?.id !== selectedImageId.value) return false
  if(plan.action==='deploy' && plan.configDrive && state.value.configDrive &&
    (plan.configDrive.id!==state.value.configDrive.id || plan.configDrive.sha256!==state.value.configDrive.sha256)) return false
  if(plan.action==='deploy' && JSON.stringify(plan.storageTarget)!==JSON.stringify(chosenDeployTarget.value)) return false
  if(plan.action==='erase' && selectedStorageMode.value==='raid1' && JSON.stringify(plan.storageTarget?.memberWwns)!==JSON.stringify([...selectedRaidMembers.value].sort())) return false
  if (plan.action === 'deploy' && plan.image?.sha512 !== selectedImage.value?.sha512) return false
  // Deploy must not drift from the frozen storage mode of the last erase.
  if (plan.action === 'deploy' && plan.storageMode !== state.value.capabilities.storageMode) return false
  if (plan.action === 'deploy' && raidImageBlocked.value) return false
  // Erase plan must echo exactly the chosen storage mode and carry no image.
  if (plan.action === 'erase' && (!plan.storageMode || plan.storageMode !== selectedStorageMode.value || plan.image)) return false
  // A retry plan must still match the retry the server currently offers.
  if (retryMismatch.value) return false
  if (!confirmWindow.value) return false
  if (plan.destructive && !confirmOverwrite.value) return false
  return true
})

function closeConfirm() { if (!busy.value) confirmOpen.value = false }

async function onConfirmExecute() {
  const plan = confirmPlan.value
  if (!plan || !confirmReady.value || anyBusy.value) return
  if (!operationalView.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) { actionError.value = tr('計畫已到期，請重新準備。'); return }
  busy.value = true
  actionError.value = ''
  const epoch = ++reconcileEpoch
  try {
    // Burn the dialog before sending. A lost HTTP reply must never offer a
    // second submit; state refresh is the only recovery action.
    confirmOpen.value = false
    awaitingState.value = true
    await demoApi.execute(plan, plan.confirmation, confirmWindow.value, confirmOverwrite.value)
    confirmOpen.value = false
    // Never assume success: re-read authoritative state, then poll while running.
    if (applyState(await demoApi.state()) && epoch === reconcileEpoch) awaitingState.value = false
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
    schedulePoll()
  }
}

/* ---------- dialog presentation ---------- */
const dialogTitle = computed(() => {
  if (confirmPlan.value) return tr('確認執行：{title}',{title:confirmPlan.value.title}) + (planRetryOf.value ? tr('（重新嘗試）') : '')
  return dialogAction.value === 'erase' ? tr('全機擦除 · 選擇儲存模式') : tr('部署作業系統 · 選擇映像')
})
const modalNodeName = computed(() => confirmPlan.value?.nodeName ?? state.value?.machine.name ?? '')
// The OS selector shows only for deploy (with or without a plan yet); a plan
// invalidation flips the dialog back to the selection phase automatically.
const deployFlow = computed(() => dialogAction.value === 'deploy')
const eraseFlow = computed(() => dialogAction.value === 'erase')
const storageModeOptions: Array<{ value: StorageMode; label: string }> = [
  { value: 'direct', label: '全機擦除，不建立 RAID（單碟部署）' },
  { value: 'raid1', label: '全機擦除後建立 OS RAID1（選兩顆 OS 成員、無 data RAID）' },
]
function storageModeLabel(mode: StorageMode | '' | undefined): string {
  const label = storageModeOptions.find(o => o.value === mode)?.label
  return label ? tr(label) : '—'
}
const frozenStorageMode = computed<StorageMode | null>(() => state.value?.capabilities.storageMode ?? null)
const storageSummary = computed(() => state.value?.storage?.summary ?? '')
const eraseWaitReason = computed(() => state.value?.stages.find(s => s.id === 'erase')?.reason || tr('目前無法準備擦除計畫。'))
const eraseCanPrepare = computed(() => operationalView.value && !readOnly.value && !!state.value?.capabilities.hardwareEnabled && !!state.value?.stages.find(s => s.id === 'erase')?.enabled)
// A RAID1 node may only deploy images the catalog marks RAID-ready.
const raidImageBlocked = computed(() => frozenStorageMode.value === 'raid1' && !!selectedImage.value && selectedImage.value.raidImageReady !== true)
const catalogImages = computed(() => state.value?.catalog.images ?? [])
const catalogError = computed(() => state.value?.catalog.error ?? '')
const catalogNotice = computed(() => state.value?.catalog.notice ?? '')
const catalogCheckedAt = computed(() => state.value?.catalog.checkedAt ?? null)
const deployCanPrepare = computed(() => operationalView.value && !readOnly.value && !!state.value?.capabilities.hardwareEnabled && !!state.value?.stages.find(s => s.id === 'deploy')?.enabled)
const deployWaitReason = computed(() => state.value?.stages.find(s => s.id === 'deploy')?.reason || tr('請先完成部署準備。'))

/* ---------- acceptance (human attestation) dialog ---------- */
const acceptOpen = ref(false)
const accept = ref<Acceptance>({ boot: false, network: false, rootDisk: false, gpu: false, excludedDisk: false, notes: '', raid: false })
// RAID1 nodes need an extra human attestation; direct nodes keep the original set.
const acceptRaid = computed(() => state.value?.capabilities.storageMode === 'raid1')

function openAcceptance() {
  accept.value = { boot: false, network: false, rootDisk: false, gpu: false, excludedDisk: false, notes: '', raid: false }
  acceptOpen.value = true
}

const acceptReady = computed(() =>
  accept.value.boot && accept.value.network && accept.value.rootDisk &&
  accept.value.gpu && accept.value.excludedDisk && accept.value.notes.trim().length >= 3 &&
  (!acceptRaid.value || accept.value.raid === true))

async function onAcceptSubmit() {
  if (!state.value || !acceptReady.value || anyBusy.value || readOnly.value) return
  if (!operationalView.value) return
  busy.value = true
  actionError.value = ''
  // Only a RAID1 node sends the raid field, and only as the user ticked it.
  const { raid, ...base } = accept.value
  const payload: Acceptance = acceptRaid.value ? { ...base, raid: raid === true } : base
  try {
    applyState(await demoApi.accept(payload))
    acceptOpen.value = false
    schedulePoll()
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

/* ---------- asset metadata save ---------- */
async function onSaveAsset(assetId: string, metadata: AssetMetadata) {
  const s = state.value
  if (!s || anyBusy.value) return
  // Resolve the target at call time; never trust a stale captured asset.
  if (activeAssetId.value !== s.machine.id || assetId !== s.machine.id) {
    ElMessage.warning(tr('此機器未接入操作服務；資產資訊僅能在已接入的節點上儲存。'))
    return
  }
  if (readOnly.value) { ElMessage.warning(tr('請先更新節點狀態，再儲存資產資訊。')); return }
  savingAsset.value = true
  actionError.value = ''
  try {
    applyState(await demoApi.saveAsset(metadata))
    ElMessage.success(tr('入庫資訊已儲存'))
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    savingAsset.value = false
  }
}

/* ---------- tabs ---------- */
type TabId = 'flow' | 'kvm' | 'asset'
const activeTab = ref<TabId>('flow')
const tabSources: Array<{ id: TabId; label: string }> = [
  { id: 'flow', label: '生命週期流程' },
  { id: 'kvm', label: 'KVM 主控台' },
  { id: 'asset', label: '機器入庫資訊' },
]
// Recomputed when the UI language changes.
const tabs = computed(() => tabSources.map(tab => ({ ...tab, label: tr(tab.label) })))
// The language button names the language it switches to, in that language.
function toggleLanguage() { setLocale(locale.value === 'en' ? 'zh-TW' : 'en') }

/* ---------- presentation helpers ---------- */
const osAccepted = computed(() => !!state.value?.stages.some(stage => stage.id === 'accept' && stage.status === 'completed'))
const latestJob = computed<Job | null>(() => {
  const s = state.value
  if (!s) return null
  return runningJob(s) ?? [...s.jobs].filter(j=>(j.cycleNumber ?? 1)===(s.cycle?.number ?? 1)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
})
// Most recent failed/unknown job not yet superseded by a manual retry.
const unfinishedJob = computed<RetryJob | null>(() => {
  const s = state.value
  if (!s) return null
  return ([...s.jobs] as RetryJob[])
    .filter(j => (j.cycleNumber ?? 1)===(s.cycle?.number ?? 1) && (j.status === 'failed' || j.status === 'unknown') && !j.retriedBy)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
})
const quarantineDescription = computed(() => {
  const job = unfinishedJob.value
  const jobNote = job ? tr('（工作 {id}：{title}）',{id:job.id,title:job.title}) : ''
  return tr('上次操作{jobNote}的結果為失敗或未知，系統不會自動重送。原紀錄與已發生的部分效果會保留；若伺服器允許，可在下方生命週期流程中該步驟按「重新嘗試」重新準備，產生新計畫並再次完成確認後才會執行。',{jobNote})
})
const connTag = computed(() => {
  const c = state.value?.connection
  if (!c) return { type: 'info' as const, label: tr('未檢查') }
  if (c.historical) return { type: 'info' as const, label: tr('待更新') }
  return c.connected ? { type: 'success' as const, label: tr('連線正常') } : { type: 'danger' as const, label: tr('無連線') }
})
// Connection and job badges describe the operational link, so they only show
// while that node is the one being viewed.
const raidLine = computed(() => {
  const m = machine.value
  const s = state.value
  if (!m || !s) return '—'
  if(s.capabilities.inventoryOnly)return tr('待盤點／核定，不沿用舊機配置')
  if (m.raidSummary) return m.raidSummary.replace(/；\s*建立已回讀，同步／開機另行驗收/g,'')
  if (operationalView.value && s.capabilities.storageMode === 'direct') return tr('未建立（單碟部署；擦除時可選 OS RAID1）')
  return s.capabilities.raidEnabled ? m.raidInterface : tr('未啟用（{reason}）',{reason:s.capabilities.raidReason})
})
const headerGpus = computed(() => {
  const m=machine.value
  if(m?.gpuDetails?.length)return m.gpuDetails.filter(g=>g.model.trim()).map(g=>({model:g.model,pciBdf:g.pciBdf}))
  return (m?.gpus??[]).filter(g=>g.trim()).map(model=>({model,pciBdf:null}))
})
function fmtTime(value: string | null): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', { timeZone: 'Asia/Taipei', hour12: false }) + ' (UTC+8)'
}
function bytesToGiB(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1)
}
// Decimal units, as disk vendors label capacity.
function fmtDiskSize(bytes: number): string {
  return bytes >= 1e12 ? `${(bytes / 1e12).toFixed(2)} TB` : `${(bytes / 1e9).toFixed(1)} GB`
}
</script>

<template>
  <div class="demo-shell">
    <!-- bootstrap failure: visible, retryable, no fake data -->
    <div v-if="!state && bootError" class="state-loading">
      <el-alert type="error" :closable="false" show-icon :title="tr('無法取得平台資料')" :description="bootError" />
      <el-button style="margin-top: 12px" type="primary" :disabled="anyBusy" @click="onRefreshRetryBootstrap">
        {{ tr('重新嘗試載入') }}
      </el-button>
    </div>

    <template v-if="state">
      <!-- hero -->
      <header class="hero">
        <div>
          <div class="hero-title">{{ tr('AIDC 裸機管理平台') }}</div>
          <div class="hero-sub">
            {{ tr('資料更新時間：{time} · 每 30 秒自動更新',{time:fmtTime(operationalView ? state.updatedAt : machine?.record?.updatedAt ?? null)}) }}
          </div>
        </div>
        <div class="hero-toggles">
          <el-button class="hero-toggle" size="small" data-testid="language-toggle" :aria-label="tr('介面語言')" :lang="locale === 'en' ? 'zh-TW' : 'en'" @click="toggleLanguage">
            {{ locale === 'en' ? '繁體中文' : 'English' }}
          </el-button>
          <el-button class="hero-toggle" size="small" data-testid="theme-toggle" :aria-pressed="theme === 'dark'" :aria-label="tr('切換深色／淺色主題')" @click="toggleTheme">
            {{ theme === 'dark' ? tr('淺色') : tr('深色') }}
          </el-button>
        </div>
      </header>
      <!-- Fixed to the viewport (not the document); z-index stays below Element Plus overlays/dialogs. -->
      <el-button class="refresh-fab" type="primary" round data-testid="refresh" :loading="refreshing" :disabled="anyBusy" :title="tr('狀態每 30 秒自動更新；也可手動重新查詢')" @click="onRefresh">
        {{ tr('重新查詢最新狀態') }}
      </el-button>

      <section v-if="state.fleetEnabled" class="panel-card">
        <div class="panel-head">
          <h3>{{ tr('操作機器') }}</h3>
          <div class="head-actions" data-testid="machine-actions">
            <el-button data-testid="edit-registration" :disabled="anyBusy||insecureLan||!state.capabilities.hardwareEnabled" @click="registrationOpen=true">{{tr(state.onboardingStatus?.editPendingNodeUuid===state.machine.id?'查詢入庫設定更新':'編輯入庫設定')}}</el-button>
            <el-button data-testid="delete-machine" type="danger" plain :disabled="anyBusy||insecureLan||!state.capabilities.hardwareEnabled" @click="onRemoveOldRecord">{{ tr(oldRemovalPlanId || state.onboardingStatus?.oldRemovalPending ? '查詢機器刪除結果' : '刪除機器') }}</el-button>
            <el-button type="primary" data-testid="onboarding-open" :disabled="anyBusy||!state.capabilities.hardwareEnabled" @click="onboardingOpen=true">{{ tr('新增機器入庫') }}</el-button>
          </div>
        </div>
        <el-select :model-value="state.machine.id" :aria-label="tr('操作機器')" class="machine-select" :disabled="switchBusy" @change="onSelectMachine">
          <el-option v-for="asset in state.assets" :key="asset.machine.id" :label="asset.machine.name" :value="asset.machine.id" />
        </el-select>
        <p v-if="state.onboardingStatus?.editPendingNodeUuid&&state.onboardingStatus.editPendingNodeUuid!==state.machine.id">{{ tr('有入庫設定更新待確認，請切換至機器 {node} 查詢原工作。',{node:state.onboardingStatus.editPendingNodeUuid}) }}</p>
        <el-button v-for="op in state.onboardingStatus?.pendingOperations" :key="op.operationId" :disabled="anyBusy||insecureLan" @click="onResolveEnrollment(op.operationId)">{{ tr('查詢 {name} 入庫結果',{name:op.nodeName}) }}</el-button>
        <p v-if="insecureLan" class="op-note">{{ tr('新增機器會傳送 BMC 帳密，請在 Demo 主機使用 localhost 操作入庫。') }}</p>
      </section>
      <NodeOnboarding v-if="onboardingOpen" :busy="busy" :insecure-lan="insecureLan" @cancel="onboardingOpen=false" @registered="onRegistered" />
      <RegistrationEditor v-if="registrationOpen" :pending="state.onboardingStatus?.editPendingNodeUuid===state.machine.id" @cancel="onRegistrationClosed" @saved="onRegistrationSaved" />
      <el-alert v-for="blocker in otherFleetBlockers" :key="blocker.jobId" :type="blocker.status==='unknown'?'warning':'info'" :closable="false" show-icon data-testid="fleet-blocker">
        <template #title>{{blocker.nodeName}} · {{fleetActionLabel(blocker.action)}} · {{tr(blocker.status==='unknown'?'結果待核對':'進行中')}}{{tr('；目前機器可獨立操作。')}}</template>
        <el-button :disabled="switchBusy" @click="onSelectMachine(blocker.nodeUuid)">{{ tr('查看 {name} 工作',{name:blocker.nodeName}) }}</el-button>
      </el-alert>

      <!-- machine header card: follows the selected asset -->
      <section v-if="machine" class="machine-card">
        <div class="machine-top">
          <div>
            <div class="machine-name">{{ machine.name }}</div>
            <div class="machine-model">{{ machine.vendor }} {{ machine.model }}　·　{{ tr('序號') }} {{ machine.serial }}</div>
          </div>
          <div class="machine-badges">
            <el-tag v-if="operationalView" :type="connTag.type" effect="dark" round>{{ connTag.label }}</el-tag>
            <el-tag v-if="!state.capabilities.hardwareEnabled" type="info" effect="plain" round>{{ tr('操作服務未啟用') }}</el-tag>
            <el-tag v-if="operationalView && state.quarantine" type="danger" effect="dark" round>{{ tr('上次操作未完成') }}</el-tag>
            <el-tag :type="machine.enrolled ? 'success' : 'info'" effect="plain" round>
              {{ tr(machine.enrolled ? '已入庫' : '未入庫') }}
            </el-tag>
            <el-tag v-if="machine.disablePowerOff" type="warning" effect="plain" round>{{ tr('部署後採重啟') }}</el-tag>
          </div>
        </div>

        <div class="machine-status">
          <el-tag type="primary" effect="light">{{ tr('佈建狀態：') }}{{ machine.provisionState }}</el-tag>
          <el-tag type="info" effect="light">{{ tr('電源：') }}{{ machine.powerState }}</el-tag>
          <el-tag v-if="operationalView && runningJob(state)" type="warning" effect="dark">{{ tr('工作執行中（自動輪詢）') }}</el-tag>
        </div>

        <div class="machine-specs">
          <div class="spec">
            <span class="spec-label">CPU</span>
            <span class="spec-value">{{ machine.cpu || '—' }}<template v-if="machine.cpuThreads !== null">{{ tr('（{count} 執行緒）',{count:machine.cpuThreads}) }}</template></span>
          </div>
          <div class="spec">
            <span class="spec-label">{{ tr('記憶體') }}</span>
            <span class="spec-value">{{ machine.memoryGiB === null || !Number.isFinite(machine.memoryGiB) ? tr('未提供盤點') : `${Math.round(machine.memoryGiB)} GiB` }}</span>
          </div>
          <div class="spec"><span class="spec-label">GPU</span>
            <ul v-if="headerGpus.length" class="header-gpu-list" data-testid="header-gpu-list">
              <li v-for="(gpu,i) in headerGpus" :key="gpu.pciBdf??i" class="spec-value">{{gpu.model}}<template v-if="gpu.pciBdf"> · PCI {{gpu.pciBdf}}</template></li>
            </ul>
            <span v-else class="spec-value">{{tr(state.capabilities.inventoryOnly && !machine.hardwareObservedAt ? '待盤點' : '無')}}</span>
          </div>
          <div class="spec"><span class="spec-label">{{ tr('BMC 管理 IP') }}</span><span class="spec-value mono">{{ bmcManagementHost }}</span></div>
          <div class="spec"><span class="spec-label">{{ tr('部署 IP') }}</span><span class="spec-value mono">{{ machine.deploymentIp || machine.managementIp || tr('未取得') }}</span></div>
          <div class="spec"><span class="spec-label">PXE MAC</span><span class="spec-value mono">{{ machine.pxeMac || machine.mac || tr('未取得') }}</span></div>
          <div class="spec"><span class="spec-label">RAID</span><span class="spec-value">{{ raidLine }}</span></div>
        </div>

        <div class="machine-foot">
          {{ tr('節點 ID：') }}<span class="mono">{{ machine.id }}</span>　·　{{ tr('最後錯誤：') }}{{ machine.lastError ?? tr('無') }}
        </div>
      </section>

      <!-- honest, visible errors -->
      <el-alert
        v-if="actionError"
        class="demo-alert"
        type="error"
        :closable="true"
        show-icon
        :title="tr('操作未完成')"
        :description="actionError"
        @close="actionError = ''"
      />
      <el-alert
        v-if="state.quarantine"
        class="demo-alert"
        type="warning"
        :closable="false"
        show-icon
        :title="tr('操作節點（{name}）：上次操作未完成',{name:state.machine.name})"
        :description="quarantineDescription"
      />

      <!-- tabs (hand-rolled so the testids sit on the clickable buttons) -->
      <nav class="demo-tabs" data-testid="demo-tabs" role="tablist">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          class="demo-tab"
          :class="{ 'is-active': activeTab === tab.id }"
          :data-testid="`tab-${tab.id}`"
          role="tab"
          :aria-selected="activeTab === tab.id"
          type="button"
          @click="activeTab = tab.id"
        >{{ tab.label }}</button>
      </nav>

      <!-- FLOW -->
      <section v-show="activeTab === 'flow'" role="tabpanel">
        <el-alert v-if="state.capabilities.inventoryOnly&&registrationRetryAction" type="warning" :closable="false" show-icon data-testid="registration-recovery">
          <template #title>{{ tr('{step}未完成：修正設定後可重新核對，建立新的重試工作。',{step:tr(registrationRetryAction==='inspect'?'硬體盤點':'準備機器')}) }}</template>
          <p>{{ tr('若已在 CLI 修正，請先開啟「編輯／同步 Ironic 設定」並儲存。原工作不會被清除，也不會自動重送。') }}</p>
          <p v-if="state.jobs.some(j=>j.result==='CLI_FAILED_OR_UNCERTAIN_NO_RETRY')">{{ tr('CLI_FAILED_OR_UNCERTAIN_NO_RETRY 是舊版通用錯誤碼，不是永久禁止重試；需先核對目前狀態。') }}</p>
          <el-button :disabled="busy||refreshing||savingAsset||insecureLan||!!runningJob(state)" @click="registrationOpen=true">{{ tr('編輯／同步 Ironic 設定') }}</el-button>
          <el-button data-testid="registration-retry" :disabled="busy||refreshing||savingAsset||!!runningJob(state)" @click="onRetryRegistration">{{ tr('重新核對並準備重試') }}</el-button>
          <p v-if="state.connection.error">{{ tr('目前核對結果：') }}{{state.connection.error}}</p>
        </el-alert>
        <section v-if="operationalView && storageApproval?.required" class="panel-card" data-testid="storage-approval">
          <div class="panel-head"><h3>{{ tr('核定此機器的磁碟') }}</h3></div>
          <p>{{ tr('擦除、RAID 與部署只會使用這台機器本次盤點回報的完整磁碟集合；核定後才開放第 4 步。擦除永遠涵蓋全部已核定磁碟，RAID／部署目標在各步驟另行選擇。') }}</p>
          <p class="op-note approval-meta">{{ tr('盤點時間：{time}　·　共 {count} 顆磁碟',{time:fmtTime(storageApproval.inventoryCapturedAt),count:storageApproval.disks.length}) }}</p>
          <el-table v-if="storageApproval.disks.length" :data="storageApproval.disks" size="small" border class="approval-disks" data-testid="storage-approval-disks">
            <el-table-column prop="model" :label="tr('型號')" min-width="140" />
            <el-table-column prop="serial" :label="tr('序號')" min-width="130" />
            <el-table-column label="WWN" min-width="200"><template #default="{ row }"><span class="mono">{{ row.wwn }}</span></template></el-table-column>
            <el-table-column prop="transport" :label="tr('介面')" width="90" />
            <el-table-column :label="tr('容量')" width="110"><template #default="{ row }">{{ fmtDiskSize(row.sizeBytes) }}</template></el-table-column>
          </el-table>
          <el-alert v-if="!storageApproval.eligible" type="warning" :closable="false" show-icon :title="storageApproval.reason || tr('目前無法核定磁碟。')" data-testid="storage-approval-reason" />
          <el-button type="primary" class="approval-btn" data-testid="storage-approval-open" :disabled="anyBusy || !!runningJob(state) || !storageApproval.eligible" @click="onApproveStorage">{{ tr('核定磁碟並開放第 4 步') }}</el-button>
        </section>
        <p v-else-if="operationalView && storageApproval?.approved" class="op-note flow-note" data-testid="storage-approval-note">{{ tr('已於 {time} 核定 {count} 顆磁碟',{time:fmtTime(storageApproval.approvedAt),count:storageApproval.disks.length}) }}
          <el-button link type="warning" data-testid="storage-approval-revoke" :disabled="anyBusy || !!runningJob(state)" @click="onRevokeStorageApproval">{{ tr('撤銷核定（磁碟更換後重新核定）') }}</el-button></p>
        <el-alert v-if="operationalView && state.stages.some(s=>!s.enabled && s.reason.includes('盤點已過期'))" type="warning" :closable="false" show-icon data-testid="inventory-expired">
          <template #title>{{ tr('磁碟盤點已過期，請在第 3 步按「重新盤點」。不需重做擦除或 RAID。') }}</template>
        </el-alert>
        <section v-if="operationalView && state.cycle" class="panel-card" data-testid="cycle-panel">
          <strong>{{ tr('第 {number} 輪生命週期',{number:state.cycle.number}) }}</strong>
          <p v-if="state.cycle.canStartNext">{{ tr('本輪已完成退役回收入池，可以開始下一輪。') }}</p>
          <el-button v-if="state.cycle.canStartNext" type="primary" data-testid="start-cycle" :disabled="anyBusy || !!runningJob(state)" @click="onStartCycle">{{ tr('開始新一輪生命週期') }}</el-button>
          <div v-else-if="!state.capabilities.inventoryOnly&&hasCurrentDeployment">
            <p>{{ tr('系統已部署；開始下一輪前，需先完成第 8 步「退役與回收入池」，不能直接清空本輪紀錄。') }}</p>
            <el-button data-testid="prepare-next-cycle" :disabled="anyBusy||!state.stages.find(s=>s.id==='recycle')?.enabled" @click="onAct('recycle')">{{ tr('準備下一輪：先退役回收') }}</el-button>
            <p v-if="!state.stages.find(s=>s.id==='recycle')?.enabled">{{state.stages.find(s=>s.id==='recycle')?.reason}}</p>
          </div>
          <p v-else-if="state.capabilities.inventoryOnly">{{ tr('新機尚在入庫／盤點階段；先修正連線設定並重試準備機器，不會以「開始下一輪」跳過失敗工作。') }}</p>
          <details v-if="state.cycle.history.length"><summary>{{ tr('已完成的生命週期（{count}）',{count:state.cycle.history.length}) }}</summary>
            <p v-for="cycle in state.cycle.history" :key="cycle.number">{{ tr('第 {number} 輪 · {time} · 回收工作 {job}',{number:cycle.number,time:fmtTime(cycle.closedAt),job:cycle.recycleJobId}) }}</p>
          </details>
        </section>
        <p v-if="!operationalView" class="op-note flow-note">
          {{ tr('此機器尚未接入操作服務。') }}
        </p>
        <FlowPanel
          :stages="flowStages"
          :active-job="operationalView ? latestJob : null"
          :evidence="operationalView ? state.evidence : []"
          :busy="anyBusy || !!runningJob(state)"
          :raid-enabled="state.capabilities.raidEnabled"
          :raid-reason="state.capabilities.raidReason"
          :config-editable="operationalView && state.configDrive?.editable"
          @edit-config-drive="configEditorOpen=true"
          @act="onAct"
        />
        <ConfigDriveEditor :open="configEditorOpen" @close="configEditorOpen=false" @saved="onConfigDriveSaved" />
        <details v-if="operationalView && state.jobs.length" class="panel-card" data-testid="job-history">
          <summary>{{ tr('工作紀錄（{count}）',{count:state.jobs.length}) }}</summary>
          <article v-for="job in state.jobs" :key="job.id" class="machine-foot">
            <strong>{{ job.title }}</strong> · {{ tr('第 {number} 輪',{number:job.cycleNumber ?? 1}) }} · {{ job.status }} · {{ fmtTime(job.createdAt) }}
            <div class="mono">{{ job.id }}</div>
            <p v-if="job.retryOf">{{ tr('重新嘗試來源：') }}{{ job.retryOf }}</p>
            <p v-if="job.retriedBy">{{ tr('已另建新嘗試：') }}{{ job.retriedBy }}</p>
            <p>{{ job.result }}</p>
            <details><summary>{{ tr('操作紀錄') }}</summary><p v-for="(event, index) in job.events" :key="index">{{ fmtTime(event.at) }} · {{ event.message }}</p></details>
          </article>
        </details>
      </section>

      <!-- KVM -->
      <section v-show="activeTab === 'kvm'" role="tabpanel">
        <div class="kvm-layout" data-testid="kvm-layout">
          <div class="kvm-main">
            <KvmPanel :key="activeAssetId" :bmc-url="machine?.bmcUrl ?? ''" :busy="anyBusy" :active="activeTab === 'kvm'" :operational="operationalView" :node-id="machine?.id ?? ''" :power-state="machine?.powerState ?? ''" />
          </div>
          <!-- Same latest job as the flow tab; mounted only on this tab to avoid duplicate test ids. -->
          <aside class="kvm-side" data-testid="kvm-job-log">
            <JobLogPanel
              v-if="activeTab === 'kvm'"
              :job="operationalView ? latestJob : null"
              :os-accepted="osAccepted"
              compact
              :empty-text="tr(operationalView ? '這台機器在本輪尚無工作紀錄。' : '預覽中的機器不顯示工作日誌；請先切換到此機器。')"
            />
          </aside>
        </div>
      </section>

      <!-- ASSET -->
      <section v-show="activeTab === 'asset'" role="tabpanel">
        <section class="panel-card">
          <div class="panel-head"><h3>{{ tr('機器資產（{count} 台）',{count:state.assets.length}) }}</h3></div>
          <div class="asset-picker">
            <button v-for="asset in state.assets" :key="asset.machine.id" type="button" class="asset-pick" :disabled="state.fleetEnabled && switchBusy" :class="{ 'is-selected': activeAssetId === asset.machine.id }" :data-testid="`asset-pick-${asset.machine.name}`" @click="onSelectMachine(asset.machine.id)">
              <strong>{{ asset.machine.name }}</strong><span>{{ asset.machine.vendor }} {{ asset.machine.model }}</span>
              <el-tag :type="asset.readOnly ? 'info' : 'success'" size="small">{{ tr(asset.readOnly ? '已調走' : '操作節點') }}</el-tag>
            </button>
          </div>
        </section>
        <section v-for="asset in state.assets" v-show="activeAssetId === asset.machine.id" :key="asset.machine.id">
          <!-- Editing is only offered for the operational node: the save API has
               no target field, so another machine's form must not be editable. -->
          <AssetPanel
            :machine="asset.machine"
            :busy="anyBusy"
            :read-only="asset.readOnly || asset.machine.id !== state.machine.id"
            @save="metadata => onSaveAsset(asset.machine.id, metadata)"
          />
        </section>
      </section>
    </template>
    <div v-else-if="!bootError" class="state-loading">{{ tr('正在載入平台資料…') }}</div>

    <!-- selection + prepare -> confirm dialog (deploy happens entirely here) -->
    <el-dialog
      v-model="confirmOpen"
      data-testid="confirm-dialog"
      :title="dialogTitle"
      width="min(640px, 94vw)"
      :close-on-click-modal="false"
      @closed="() => { if (!confirmOpen) { confirmPlan = null; dialogAction = null } }"
    >
      <p class="confirm-node">
        {{ tr('目標節點：') }}{{ modalNodeName }}<template v-if="confirmPlan">　·　{{ tr('計畫 ID：') }}<span class="mono">{{ confirmPlan.id }}</span></template>
      </p>
      <el-alert
        v-if="actionError"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        :title="tr('操作未完成')"
        :description="actionError"
      />

      <!-- OS selector: explicit choice only; changing it invalidates the plan -->
      <div v-if="deployFlow" class="deploy-block">
        <div class="confirm-subhead">{{ tr('OS 部署目標（選擇實體磁碟或已建立的 RAID）') }}</div>
        <el-select v-model="selectedDeployDevice" data-testid="deploy-device-select" :placeholder="tr('請選擇 OS 部署目標')" style="width:100%" :disabled="anyBusy || !!runningJob(state)">
          <el-option v-for="device in deployDevices" :key="device.value" :value="device.value" :label="device.label" />
        </el-select>
        <p v-if="!deployCanPrepare" class="evidence-source">{{ deployWaitReason }}</p>
        <el-button v-if="!deployCanPrepare && state?.stages.some(s=>s.id==='inspect' && s.refreshInventory && s.enabled)" data-testid="deploy-refresh-inventory" :disabled="anyBusy || !!runningJob(state)" @click="onAct('inspect')">{{ tr('重新盤點（不重擦）') }}</el-button>
        <div class="confirm-subhead">{{ tr(confirmPlan ? '部署映像（更換映像會使此計畫失效，需重新產生）' : '選擇部署映像') }}</div>
        <div class="deploy-toolbar">
          <el-select
            v-model="selectedImageId"
            data-testid="os-image-select"
            :placeholder="tr('選擇核准清單內的作業系統映像')"
            class="deploy-select"
            :disabled="loadingImages || anyBusy || !!runningJob(state)"
          >
            <el-option v-for="item in catalogImages" :key="item.id" :value="item.id" :label="item.name" />
          </el-select>
          <el-button data-testid="images-refresh" :loading="loadingImages" :disabled="anyBusy || !!runningJob(state)" @click="loadImages">
            {{ tr('重新讀取映像目錄') }}
          </el-button>
        </div>
        <details class="source-details"><summary>{{ tr('映像選用規則') }}</summary><p>{{ catalogNotice }} {{ tr('不含 IPA；核准選用不代表量產認證。目錄更新：{time}。',{time:fmtTime(catalogCheckedAt)}) }}</p></details>
        <el-alert v-if="catalogError" type="error" :title="catalogError" :closable="false" />
        <p v-if="!catalogImages.length && !loadingImages" class="evidence-source">{{ tr('目前沒有可選映像，請重新讀取映像目錄；不會以舊快照代替認證。') }}</p>
        <div v-if="selectedImage" data-testid="selected-image" class="selected-image-detail">
          <strong>{{ selectedImage.name }}</strong> · {{ selectedImage.architecture }} · {{ selectedImage.variant }}
          <p class="evidence-source">UUID：{{ selectedImage.id }} · {{ tr('架構來源：') }}{{ selectedImage.architectureSource }}</p>
          <p v-if="frozenStorageMode === 'raid1'" class="evidence-source">Root filesystem UUID：{{ selectedImage.rootfsUuid ?? tr('未核對') }}</p>
          <p class="evidence-source">{{ selectedImage.approvalSource }}{{ tr('；純 OS 不保證包含 GPU／DOCA 驅動。') }}</p>
        </div>
        <!-- Storage mode is frozen by the last successful erase; display only. -->
        <div class="confirm-subhead">{{ tr('儲存模式（依最近一次成功擦除凍結，部署時不可變更）') }}</div>
        <p data-testid="frozen-storage-mode" class="selected-image-detail">
          <strong>{{ frozenStorageMode ?? '—' }}</strong> · {{ storageModeLabel(frozenStorageMode ?? '') }}
          <template v-if="confirmPlan?.storageMode">　·　{{ tr('計畫儲存模式：') }}{{ confirmPlan.storageMode }}</template>
        </p>
        <el-alert
          v-if="confirmPlan?.storageMode && confirmPlan.storageMode !== frozenStorageMode"
          type="error"
          :closable="false"
          :title="tr('計畫的儲存模式與目前凍結的儲存模式不一致，無法執行；請重新查詢狀態後重新準備。')"
        />
        <el-alert
          v-if="frozenStorageMode === 'raid1'"
          type="warning"
          :closable="false"
          :title="tr('OS RAID1：RAID 建立完成不等於同步已驗證')"
          :description="tr('部署後仍需人工確認 md 成員、非降級、同步完成與重啟後狀態，並於驗收時記錄證據。')"
        />
        <el-alert v-if="raidImageBlocked" type="error" :closable="false" :title="tr('此映像未標示可用於 RAID1：{reason}',{reason:selectedImage?.raidImageReason || tr('未提供原因')})" />
        <p v-if="storageSummary" data-testid="storage-summary" class="evidence-source">{{ tr('儲存狀態摘要：') }}{{ storageSummary }}</p>
      </div>

      <!-- erase storage selector: explicit choice only; changing it invalidates the plan -->
      <div v-if="eraseFlow" class="deploy-block">
        <p v-if="!eraseCanPrepare" class="evidence-source">{{ eraseWaitReason }}</p>
        <div class="confirm-subhead">{{ tr(confirmPlan ? '儲存模式（更換模式會使此計畫失效，需重新產生）' : '選擇擦除後的儲存模式') }}</div>
        <div class="deploy-toolbar">
          <el-select
            v-model="selectedStorageMode"
            data-testid="erase-storage-select"
            :placeholder="tr('請明確選擇儲存模式')"
            class="deploy-select"
            :disabled="anyBusy || !!runningJob(state)"
          >
            <el-option v-for="opt in storageModeOptions" :key="opt.value" :value="opt.value" :label="tr(opt.label)" />
          </el-select>
        </div>
        <template v-if="selectedStorageMode==='raid1'">
          <div class="confirm-subhead">{{ tr('選擇 OS RAID1 的兩顆成員磁碟') }}</div>
          <el-select v-model="selectedRaidMembers" multiple data-testid="raid-member-select" :placeholder="tr('選擇兩顆實體磁碟')" style="width:100%" :disabled="anyBusy || !!runningJob(state)">
            <el-option v-for="disk in state?.machine.disks ?? []" :key="disk.wwn" :value="disk.wwn" :label="`${disk.model} · ${disk.serial} · ${disk.wwn}`" />
          </el-select>
        </template>
        <p>{{ tr('擦除範圍仍為全機已核定的所有磁碟；這裡選擇的是 RAID 成員，不會縮小擦除範圍。') }}</p>
        <el-alert
          v-if="selectedStorageMode === 'raid1'"
          type="warning"
          :closable="false"
          :title="tr('RAID1 建立完成不等於同步已驗證')"
          :description="tr('擦除後建立的 OS RAID1 需在部署驗收時，人工確認 md 成員、非降級、同步完成與重啟後狀態。不建立 data RAID。')"
        />
        <p v-if="confirmPlan?.storageMode" class="evidence-source">{{ tr('計畫儲存模式：') }}{{ confirmPlan.storageMode }} · {{ storageModeLabel(confirmPlan.storageMode) }}</p>
        <p v-if="storageSummary" data-testid="storage-summary" class="evidence-source">{{ tr('儲存狀態摘要：') }}{{ storageSummary }}</p>
      </div>

      <template v-if="confirmPlan">
        <el-alert
          v-if="planRetryOf"
          data-testid="retry-plan-notice"
          type="warning"
          :closable="false"
          show-icon
          :title="tr('本次為重新嘗試：將建立新的工作')"
          :description="tr('原工作 ID：{id}。原工作紀錄與已發生的部分效果會保留，不會自動重送；本計畫可能重新處理先前已成功處理的磁碟，請再次核對下方磁碟與效果。',{id:planRetryOf ?? ''})"
        />
        <el-alert
          v-if="retryMismatch"
          type="error"
          :closable="false"
          :title="tr('此重新嘗試計畫與伺服器目前提供的重新嘗試不一致，無法執行；請重新查詢狀態後重新準備。')"
        />
        <el-alert v-if="confirmPlan.image" type="warning" :closable="false" :title="tr('部署映像：{name}',{name:confirmPlan.image.name})" :description="tr('UUID：{id}；{variant}；確認後不允許替換映像。',{id:confirmPlan.image.id,variant:confirmPlan.image.variant})" />
        <p v-if="confirmPlan.configDrive" style="overflow-wrap:anywhere">ConfigDrive：{{ confirmPlan.configDrive.id }} · SHA256：{{ confirmPlan.configDrive.sha256 }}</p>

        <div class="confirm-subhead">{{ tr('核對磁碟與角色（{count} 顆；實際影響以以下效果為準）',{count:confirmPlan.disks.length}) }}</div>
        <el-table :data="confirmPlan.disks" size="small" class="confirm-disks" border>
          <el-table-column prop="model" :label="tr('型號')" min-width="140" />
          <el-table-column prop="serial" :label="tr('序號')" min-width="130" />
          <el-table-column prop="wwn" label="WWN" min-width="220" />
          <el-table-column :label="tr('容量')" width="100">
            <template #default="{ row }">{{ bytesToGiB(row.sizeBytes) }} GiB</template>
          </el-table-column>
          <el-table-column prop="role" :label="tr('角色')" min-width="110" />
        </el-table>

        <div class="confirm-subhead">{{ tr('效果') }}</div>
        <ul class="effect-list">
          <li v-for="(effect, i) in confirmPlan.effects" :key="i">{{ effect }}</li>
        </ul>


        <el-checkbox v-model="confirmWindow" data-testid="confirm-window" class="confirm-check">
          {{ tr('我了解此操作在獨佔維護時段內執行，時段結束前會失效（到期：{time}）。',{time:fmtTime(confirmPlan.expiresAt)}) }}
        </el-checkbox>
        <el-checkbox
          v-if="confirmPlan.destructive"
          v-model="confirmOverwrite"
          data-testid="confirm-overwrite"
          class="confirm-check"
        >
          <span class="overwrite-label">{{ tr('我同意上述計畫的退役／資料變更；涉及磁碟覆寫時，資料將無法復原。') }}</span>
        </el-checkbox>

        <p class="confirm-expiry">{{ tr('計畫到期時間：{time}；到期後需重新 prepare，不會自動重試。',{time:fmtTime(confirmPlan.expiresAt)}) }}</p>
      </template>
      <p v-else-if="eraseFlow" class="confirm-expiry">
        {{ tr('選定儲存模式後按下「產生凍結執行計畫」；計畫產生後仍需勾選獨佔維護時段與同意聲明才會執行。系統不會自動選擇模式或送出操作。') }}
      </p>
      <p v-else class="confirm-expiry">
        {{ tr('選定映像後按下「產生凍結執行計畫」；計畫產生後仍需勾選獨佔維護時段與同意聲明才會執行。系統不會自動選擇映像或送出操作。') }}
      </p>

      <template #footer>
        <div class="dialog-foot">
          <el-button :disabled="busy" @click="closeConfirm">{{ tr('取消') }}</el-button>
          <el-button
            v-if="confirmPlan"
            data-testid="confirm-submit"
            type="danger"
            :disabled="!confirmReady"
            :loading="busy"
            @click="onConfirmExecute"
          >{{ tr('執行') }}</el-button>
          <el-button
            v-else-if="eraseFlow"
            data-testid="prepare-storage"
            type="primary"
            :disabled="!selectedStorageMode || (selectedStorageMode==='raid1' && selectedRaidMembers.length!==2) || anyBusy || !eraseCanPrepare"
            :loading="busy"
            @click="onPrepareErase"
          >{{ tr('產生凍結執行計畫') }}</el-button>
          <el-button
            v-else-if="deployFlow"
            data-testid="prepare-deployment"
            type="primary"
            :disabled="!selectedImage || !chosenDeployTarget || anyBusy || !deployCanPrepare || raidImageBlocked"
            :loading="busy"
            @click="onPrepareDeployment"
          >{{ tr('產生凍結執行計畫') }}</el-button>
        </div>
      </template>
    </el-dialog>

    <!-- human acceptance attestation dialog -->
    <el-dialog
      v-model="acceptOpen"
      :title="tr('部署驗收（人工查證聲明）')"
      width="min(600px, 94vw)"
      :close-on-click-modal="false"
    >
      <p class="confirm-node">{{ tr('目標節點：') }}{{ state?.machine.name ?? '—' }}</p>
      <el-alert
        class="accept-note"
        type="warning"
        :closable="false"
        show-icon
        :title="tr('這是人工驗收聲明，不是自動化證明')"
        :description="tr('以下每一項都必須由人員實際確認後勾選。勾選後送出的內容代表您的查證結果，系統不會代替您驗證。')"
      />
      <div class="accept-checks">
        <el-checkbox v-model="accept.boot">{{ tr('開機：節點可完成開機自我測試並進入預期狀態，無致命錯誤。') }}</el-checkbox>
        <el-checkbox v-model="accept.network">{{ tr('網路：管理網路與部署網路連線正常，可達預期端點。') }}</el-checkbox>
        <el-checkbox v-model="accept.rootDisk">{{ tr('系統碟：由預期的系統碟（root disk）開機，非其他磁碟。') }}</el-checkbox>
        <el-checkbox v-model="accept.gpu">{{ tr('GPU：所有預期 GPU 已被作業系統列舉且無錯誤。') }}</el-checkbox>
        <el-checkbox v-if="acceptRaid" v-model="accept.excludedDisk">{{ tr('磁碟角色（RAID1）：所選兩顆為預期的 OS RAID1 成員，沒有任何資料碟或 data RAID。') }}</el-checkbox>
        <el-checkbox v-else v-model="accept.excludedDisk">{{ tr('排除磁碟：另一顆盤仍可列舉，但沒有被當成根磁碟，也沒有被本次 OS 部署寫入。') }}</el-checkbox>
        <el-checkbox v-if="acceptRaid" v-model="accept.raid" data-testid="accept-raid">
          {{ tr('RAID1：已人工確認 md 成員正確、陣列非降級、同步已完成，且重啟後仍維持；相關證據已記錄於備註。') }}
        </el-checkbox>
      </div>
      <el-input
        v-model="accept.notes"
        class="accept-notes"
        type="textarea"
        :rows="3"
        :placeholder="tr('必填（至少 3 字）：請記錄觀察到的現象及證據')"
        maxlength="2000"
      />
      <template #footer>
        <div class="dialog-foot">
          <el-button :disabled="busy" @click="acceptOpen = false">{{ tr('取消') }}</el-button>
          <el-button type="primary" :disabled="!acceptReady" :loading="busy" @click="onAcceptSubmit">
            {{ tr('送出人工驗收') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
    <!-- Keeps the last content clear of the fixed refresh button. -->
    <div v-if="state" class="refresh-fab-spacer" aria-hidden="true"></div>
  </div>
</template>

<style scoped>
.header-gpu-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.header-gpu-list li {
  margin-bottom: 4px;
  overflow-wrap: anywhere;
}
/* Note lines and deploy-toolbar layout only; shared theme stays in styles.css. */
.op-note {
  margin: 8px 0 0;
  font-size: 12.5px;
  color: var(--muted, #5b6d87);
}
.flow-note {
  margin: 0 0 12px;
}
.deploy-block {
  margin-bottom: 4px;
}
.deploy-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.deploy-select {
  flex: 1 1 280px;
  min-width: 0;
}
.head-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.head-actions .el-button {
  margin-left: 0;
}
.machine-select {
  width: 100%;
}
.approval-meta {
  margin: 0 0 10px;
}
.approval-disks {
  margin-bottom: 12px;
}
.approval-btn {
  margin-top: 12px;
}
.kvm-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 400px);
  gap: 14px;
  align-items: start;
}
.kvm-main,
.kvm-side {
  min-width: 0;
}
.kvm-side {
  position: sticky;
  top: 12px;
}
@media (max-width: 1100px) {
  .kvm-layout { grid-template-columns: minmax(0, 1fr); }
  .kvm-side { position: static; }
}
.refresh-fab {
  position: fixed;
  right: max(16px, env(safe-area-inset-right));
  bottom: max(16px, env(safe-area-inset-bottom));
  z-index: 1000;
  box-shadow: 0 8px 22px rgba(12, 33, 64, 0.28);
}
.refresh-fab-spacer {
  height: 64px;
}
.hero-toggles {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.hero-toggles .el-button {
  margin-left: 0;
}
.hero-toggle {
  --el-button-bg-color: rgba(255, 255, 255, 0.12);
  --el-button-border-color: rgba(255, 255, 255, 0.45);
  --el-button-text-color: #ffffff;
  --el-button-hover-bg-color: rgba(255, 255, 255, 0.22);
  --el-button-hover-border-color: #ffffff;
  --el-button-hover-text-color: #ffffff;
}
@media (max-width: 480px) {
  .refresh-fab { right: 12px; bottom: 12px; }
}
</style>
