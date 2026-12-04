<script setup lang="ts">
import { isBmcVideo } from './hardware'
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
import { computed, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox, ElNotification, type NotificationHandle } from 'element-plus'
import { tr, locale, setLocale } from './i18n'
import { theme, toggleTheme } from './theme'
import { demoApi, operationId } from './client'
import {
  JobAlertTracker,
  fallbackSingleJobAlert,
  resolveSingleJobAlert,
  type JobAlertPayload,
  type JobAlertSummary,
} from './job-alerts'
import type { ActionId, ActionPlan, Acceptance, AssetMetadata, BatchAutoDeployStatus, BatchDeployBatch, DemoState, GpuDetail, Job, OfflineRemovalPartialEffects, OfflineRemovalReceipt, OfflineRemovalReconcile, OfflineRemovalResolveResult, Stage, StorageMode,StorageTarget,PowerTarget } from '../contracts/demo-api'
import FlowPanel from './components/FlowPanel.vue'
import KvmPanel from './components/KvmPanel.vue'
import JobLogPanel from './components/JobLogPanel.vue'
import AssetPanel from './components/AssetPanel.vue'
import ConfigDriveEditor from './components/ConfigDriveEditor.vue'
import ConfigDrivePanel from './components/ConfigDrivePanel.vue'
import ConfigDriveSelect from './components/ConfigDriveSelect.vue'
import ImagePanel from './components/ImagePanel.vue'
import DeploySubnetPanel from './components/DeploySubnetPanel.vue'
import NodeOnboarding from './components/NodeOnboarding.vue'
import RegistrationEditor from './components/RegistrationEditor.vue'
import LoginPanel from './components/LoginPanel.vue'
import BurninPanel from './components/BurninPanel.vue'
import BatchDeployDialog from './components/BatchDeployDialog.vue'
import BatchInspectDialog from './components/BatchInspectDialog.vue'
import BatchReadyDialog from './components/BatchReadyDialog.vue'
import BatchPrepareDialog from './components/BatchPrepareDialog.vue'
import BatchEraseDialog from './components/BatchEraseDialog.vue'
import BatchApproveDialog from './components/BatchApproveDialog.vue'
import BatchIpDialog from './components/BatchIpDialog.vue'
import BatchRecycleDialog from './components/BatchRecycleDialog.vue'
import BatchAcceptDialog from './components/BatchAcceptDialog.vue'
import BatchCycleDialog from './components/BatchCycleDialog.vue'
import BatchProgressBoard from './components/BatchProgressBoard.vue'
import BatchAutoDeployDialog from './components/BatchAutoDeployDialog.vue'
import BatchAutoDeployProgress from './components/BatchAutoDeployProgress.vue'
import MachineSelectBar from './components/MachineSelectBar.vue'
import OfflineRemovalDialog from './components/OfflineRemovalDialog.vue'
import OfflineRemovalResolveDialog from './components/OfflineRemovalResolveDialog.vue'
import OfflineRemovalJobCard from './components/OfflineRemovalJobCard.vue'
import { offlineRemovalApi, OfflineRemovalApiError, isKnownOfflineRemovalCode } from './api/offline-removal'
import { batchWorkset, writeBatchWorkset } from './batch/workset'
import {machineRemovalApi,onboardingApi,storageApprovalApi} from './onboarding-client'

// Optional retry / early-recycle fields announced by the backend; read-only on this side.
type RetryStage = Stage & { retryOf?: string; earlyRecycle?: boolean }
type RetryPlan = ActionPlan & { retryOf?: string; earlyRecycle?: boolean }
type RetryJob = Job & { retryOf?: string | null; retriedBy?: string | null }

/* ---------- state ---------- */
const state = ref<DemoState | null>(null)
const otherFleetBlockers=computed(()=>{const s=state.value;return s?.fleetBlockers?.filter(b=>b.nodeUuid!==s.machine.id)??[]})
const fleetRunning=computed(()=>state.value?.fleetBlockers?.some(b=>['queued','running'].includes(b.status))??false)
const burninRunning=computed(()=>Boolean(state.value?.burnin?.running))
const fleetActionLabels:Record<string,string>={power:'電源操作',burnin:'GPU 跑測',burnin_finish:'結束 GPU 跑測',prepare:'準備機器',inspect:'硬體盤點',erase:'磁碟擦除與儲存配置',ready:'網路與部署準備',deploy:'部署作業系統',recycle:'退役回收',decommission:'退出並刪除機器',enroll:'入庫建檔',force_remove:'離線強制退出'}
const fleetActionLabel=(action:string)=>fleetActionLabels[action]?tr(fleetActionLabels[action]!):action
const hasCurrentDeployment=computed(()=>{const s=state.value;return !!s?.jobs.some(j=>j.action==='deploy'&&j.status==='completed'&&(j.cycleNumber??s.cycle?.number)===s.cycle?.number)})
const registrationRetryAction=computed(()=>state.value?.jobs.find(j=>['prepare','inspect'].includes(j.action)&&['failed','unknown'].includes(j.status)&&!j.retriedBy)?.action as ActionId|undefined)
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
async function onSelectMachine(id:string) {
  if(!state.value?.fleetEnabled){selectedAssetId.value=id;return}
  if(switchBusy.value)return
  ++reconcileEpoch
  busy.value=true;stopPolling();registrationOpen.value=false;configEditorOpen.value=false;confirmOpen.value=false;acceptOpen.value=false;confirmPlan.value=null
  const previousId=activeAssetId.value
  try{
    state.value=await demoApi.selectNode(id);selectedAssetId.value=id;selectedImageId.value='';actionError.value='';awaitingState.value=false
    // A work set holding only the previously viewed machine was the implicit
    // single target; let it follow the new view instead of pointing elsewhere.
    if(previousId&&previousId!==id&&batchWorkset.value.length===1&&batchWorkset.value[0]===previousId)writeBatchWorkset([])
    schedulePoll()
  }
  catch(error){actionError.value=error instanceof Error?error.message:tr('無法切換節點')}
  finally{busy.value=false;schedulePoll()}
}
async function onRegistered(id:string){onboardingOpen.value=false;await onSelectMachine(id);activeTab.value='flow';ElMessage.success(tr('新機已登記，請另行確認「準備機器」與「開始盤點」。'))}
async function onRemoveOldRecord(){
  if(anyBusy.value||insecureLan)return
  busy.value=true
  try{
    const pendingId=state.value?.onboardingStatus?.oldRemovalPending
    if(!pendingId)return
    const r=await machineRemovalApi.resolve(pendingId)
    if(r.deleted){state.value=await demoApi.bootstrap();selectedAssetId.value=state.value.machine.id;ElMessage.success(tr('已確認機器刪除。'))}else actionError.value=r.reason??tr('結果尚未確認；沒有重新刪除')
  }catch(error){if(error!=='cancel'&&error!=='close')actionError.value=error instanceof Error?error.message:tr('結果待確認，請查詢原移除工作')}
  finally{busy.value=false}
}
// Only for a machine whose Ironic node was already deleted outside the Demo:
// the server re-reads Ironic, and the plan is executed only when it reports the
// node absent. That execute re-checks absence and only archives the card; it
// sends no OpenStack write. A node that still exists is left to stage 9.
async function onRemoveAbsentMachine(){
  if(anyBusy.value||insecureLan)return
  busy.value=true;actionError.value=''
  try{
    const plan=await machineRemovalApi.prepare() as {id:string;nodeUuid:string;nodeName:string;confirmation:string;alreadyAbsent?:boolean}
    if(plan.alreadyAbsent!==true){ElMessage.info(tr('Ironic 仍有 {name} 的節點紀錄；請改用第 9 步「退出並刪除機器」，不會從這裡刪除。',{name:plan.nodeName}));return}
    await ElMessageBox.confirm(tr('Ironic 已查無 {name}（UUID：{uuid}）。只移除 Demo 的機器卡片與磁碟核定，不會對 OpenStack 送出任何寫入；歷史工作保留，要再使用須重新入庫。',{name:plan.nodeName,uuid:plan.nodeUuid}),tr('移除機器紀錄'),
      {confirmButtonText:tr('移除機器紀錄'),cancelButtonText:tr('取消'),type:'warning'})
    const r=await machineRemovalApi.execute(plan.id,plan.confirmation)
    if(r.deleted){writeBatchWorkset(batchWorkset.value.filter(id=>id!==plan.nodeUuid));state.value=await demoApi.bootstrap();selectedAssetId.value=state.value.machine.id;ElMessage.success(tr('已移除 {name} 的機器紀錄，歷史工作保留。',{name:plan.nodeName}))}
    else actionError.value=r.reason??tr('前置核對停止；沒有移除，可重新嘗試。')
  }catch(error){if(error!=='cancel'&&error!=='close')actionError.value=error instanceof Error?error.message:tr('結果待確認，請按「查詢機器刪除結果」')}
  finally{busy.value=false}
}
async function onResolveEnrollment(operationId:string){
  if(anyBusy.value||insecureLan)return
  busy.value=true
  try{const r=await onboardingApi.resolve(operationId);if(r.status==='registered'&&r.nodeId){busy.value=false;await onRegistered(r.nodeId)}else actionError.value=r.reason??tr('入庫結果待確認，不會自動重送')}
  catch(error){actionError.value=error instanceof Error?error.message:tr('無法確認入庫結果')}finally{busy.value=false}
}
const configEditorOpen=ref(false)
// Saved version the editor starts from (undefined: the active one).
const configEditorBase=ref<string|undefined>()
const selectedConfigDriveId=ref('')
const configDriveChoices=computed(()=>{
  const v=state.value?.configDrive
  const versions=[...(v?.versions??[])]
  if(v && v.id!=='unconfigured' && !versions.some(row=>row.id===v.id))versions.push(v)
  return versions
})
function selectActiveConfigDrive(){selectedConfigDriveId.value=state.value?.configDrive?.id==='unconfigured'?'':state.value?.configDrive?.id??''}
function openConfigEditor(versionId?:string){configEditorBase.value=versionId;configEditorOpen.value=true}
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
const authRequired = ref(false)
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
  if(!applyState(next))return
  ++planRequest
  selectedConfigDriveId.value=next.configDrive?.id==='unconfigured'?'':next.configDrive?.id??''
  if(!confirmOpen.value || !['ready','deploy'].includes(dialogAction.value??''))confirmOpen.value=false
  confirmPlan.value=null;resetConfirmGates()
  ElMessage.success(tr('ConfigDrive 新版本已儲存，部署前請重新準備計畫。'))
}
function onConfigDriveActivated(next:DemoState) {
  applyState(next);confirmOpen.value=false;confirmPlan.value=null;resetConfirmGates()
  ElMessage.success(tr('已切換部署使用的 ConfigDrive 版本，部署前請重新準備計畫。'))
}
function onBurninUpdated(next:DemoState) {
  if(applyState(next))awaitingState.value=false
  actionError.value=''
  schedulePoll()
}

/* ---------- job finish notifications (read-only observation) ---------- */
const jobAlertTracker = new JobAlertTracker()
const openJobNotifications = new Set<NotificationHandle>()
const baseDocumentTitle = typeof document !== 'undefined' && document.title ? document.title : 'AIDC BMaaS'
type BackgroundAlertLevel = 'none' | 'done' | 'attention'
const backgroundAlertLevel = ref<BackgroundAlertLevel>('none')
const focusedBatchId = ref('')
const focusedBatchSeq = ref(0)

function syncDocumentTitle() {
  if (typeof document === 'undefined') return
  if (backgroundAlertLevel.value === 'attention') {
    document.title = `${tr('（需要處理）')}${baseDocumentTitle}`
  } else if (backgroundAlertLevel.value === 'done') {
    document.title = `${tr('（工作完成）')}${baseDocumentTitle}`
  } else {
    document.title = baseDocumentTitle
  }
}

watch(locale, () => {
  if (backgroundAlertLevel.value !== 'none') syncDocumentTitle()
})

function formatJobAlertSummary(summary: JobAlertSummary): string {
  if (summary.kind === 'batch_counts') {
    const parts: string[] = []
    if (summary.counts.succeeded > 0) parts.push(tr('{n} 台成功', { n: summary.counts.succeeded }))
    if (summary.counts.failed > 0) parts.push(tr('{n} 台失敗', { n: summary.counts.failed }))
    if (summary.counts.unknown > 0) parts.push(tr('{n} 台結果不明', { n: summary.counts.unknown }))
    if (summary.counts.cancelled > 0) parts.push(tr('{n} 台已取消', { n: summary.counts.cancelled }))
    if (summary.counts.blocked > 0) parts.push(tr('{n} 台受阻', { n: summary.counts.blocked }))
    if (summary.counts.pending > 0) parts.push(tr('{n} 台待核對', { n: summary.counts.pending }))
    const actionLabel = tr(summary.actionKey)
    if (parts.length > 0) {
      return tr('{action}：{details}', { action: actionLabel, details: parts.join(tr('、')) })
    }
    return tr('{action}（共 {n} 台）', { action: actionLabel, n: summary.counts.total })
  }
  if (summary.phase === 'completed') {
    return summary.total > 0
      ? tr('共 {n} 台完成部署', { n: summary.total })
      : tr('全部階段已完成')
  }
  return summary.stageKey ? tr('停在：{stage}', { stage: tr(summary.stageKey) }) : ''
}

async function viewJobAlert(target: JobAlertPayload['target'], close?: () => void) {
  if (target.kind === 'machine') {
    const current = state.value
    if (!current) return
    const targetExists = target.nodeUuid === current.machine.id
      || current.assets.some(a => a.machine.id === target.nodeUuid)
    if (target.nodeUuid && target.nodeUuid !== current.machine.id && targetExists) {
      if (current.fleetEnabled && switchBusy.value) return
      await onSelectMachine(target.nodeUuid)
      if (current.fleetEnabled && state.value?.machine.id !== target.nodeUuid) return
    } else if (!current.fleetEnabled) {
      selectedAssetId.value = current.machine.id
    }
    activeTab.value = target.tab
    close?.()
    return
  }

  if (target.kind === 'batch') {
    if (batchAnyEnabled.value) {
      activeTab.value = 'flow'
      focusedBatchId.value = target.batchId
      focusedBatchSeq.value += 1
      scrollToBatchProgress()
    }
    close?.()
    return
  }

  if (target.kind === 'auto_deploy') {
    if (batchAnyEnabled.value) {
      activeTab.value = 'flow'
      scrollToBatchProgress()
    }
    close?.()
  }
}

function showJobAlert(payload: JobAlertPayload) {
  if (unmounted) return
  if (typeof document !== 'undefined' && document.hidden) {
    if (payload.needsAttention) {
      backgroundAlertLevel.value = 'attention'
    } else if (backgroundAlertLevel.value === 'none') {
      backgroundAlertLevel.value = 'done'
    }
    syncDocumentTitle()
  }

  let handle: NotificationHandle | null = null
  const close = () => { handle?.close() }
  const isBurnin = payload.kind === 'burnin'
  const subjectText = payload.translateSubject ? tr(payload.subject) : payload.subject
  const summaryText = payload.summary ? formatJobAlertSummary(payload.summary) : ''
  const fallbackText = payload.fallbackMessageKey
    ? tr(payload.fallbackMessageKey, {
        ...(payload.fallbackMessageParams ?? {}),
        name: subjectText,
        step: payload.stepKey ? tr(payload.stepKey) : '',
      })
    : ''

  const contentRows = [
    h('div', { class: 'burnin-alert-row job-alert-row' }, [
      h(
        'strong',
        {
          class: 'burnin-alert-machine job-alert-subject',
          'data-testid': isBurnin ? 'burnin-alert-machine' : 'job-alert-subject',
        },
        subjectText,
      ),
      h(
        'span',
        {
          class: `burnin-alert-badge burnin-alert-badge--${payload.tone} job-alert-badge job-alert-badge--${payload.tone}`,
          'data-testid': isBurnin ? 'burnin-alert-result' : 'job-alert-result',
        },
        tr(payload.resultKey),
      ),
    ]),
    ...(!isBurnin && payload.stepKey
      ? [h('div', { class: 'job-alert-step', 'data-testid': 'job-alert-step' }, tr(payload.stepKey))]
      : []),
    ...(summaryText
      ? [h('div', { class: 'job-alert-summary', 'data-testid': 'job-alert-summary' }, summaryText)]
      : []),
    ...(fallbackText
      ? [
          h(
            'div',
            {
              class: 'burnin-alert-fallback job-alert-fallback',
              'data-testid': isBurnin ? 'burnin-alert-fallback' : 'job-alert-fallback',
            },
            fallbackText,
          ),
        ]
      : []),
  ]

  const customClass = isBurnin
    ? `burnin-alert-notification burnin-alert--${payload.tone} job-alert-notification job-alert--${payload.tone}`
    : `job-alert-notification job-alert--${payload.tone}`

  handle = ElNotification({
    title: tr(payload.titleKey),
    type: payload.type,
    duration: payload.autoDismissMs,
    position: 'top-right',
    customClass,
    onClose: () => {
      if (handle) openJobNotifications.delete(handle)
    },
    message: h(
      'div',
      {
        class: 'burnin-alert-body job-alert-body',
        'data-testid': isBurnin ? `burnin-alert-${payload.key}` : `job-alert-${payload.key}`,
        ...(isBurnin ? { 'data-burnin-tone': payload.tone } : {}),
        'data-job-alert-kind': payload.kind,
        'data-job-alert-tone': payload.tone,
      },
      [
        ...contentRows,
        h(
          'div',
          {
            class: 'burnin-alert-time job-alert-time',
            'data-testid': isBurnin ? 'burnin-alert-time' : 'job-alert-time',
          },
          tr('結束時間：{time}', { time: fmtTime(payload.finishedAt) }),
        ),
        h('div', { class: 'burnin-alert-actions job-alert-actions' }, [
          h(
            'button',
            {
              type: 'button',
              class: 'el-button el-button--primary el-button--small burnin-alert-view-btn job-alert-view-btn',
              'data-testid': isBurnin ? 'burnin-alert-view' : 'job-alert-view',
              onClick: () => { void viewJobAlert(payload.target, close) },
            },
            tr(payload.viewButtonKey),
          ),
        ]),
      ],
    ),
  })
  openJobNotifications.add(handle)
}

function observeAutoChainAlert() {
  if (unmounted) return
  jobAlertTracker.syncSuppression(batches.value, activeAutoChain.value)
  const finishedChain = jobAlertTracker.observeAutoChain(activeAutoChain.value)
  if (finishedChain) showJobAlert(finishedChain)
}

function observeBatchAlerts() {
  if (unmounted) return
  jobAlertTracker.syncSuppression(batches.value, activeAutoChain.value)
  for (const payload of jobAlertTracker.observeBatches(batches.value)) {
    showJobAlert(payload)
  }
}

watch(state, next => {
  if (!next || unmounted) return
  jobAlertTracker.syncSuppression(batches.value, activeAutoChain.value)
  const { currentNodeFinished, otherNodeFinished } = jobAlertTracker.observeState(next)
  for (const payload of currentNodeFinished) {
    showJobAlert(payload)
  }
  for (const tracked of otherNodeFinished) {
    void demoApi.nodeState(tracked.nodeUuid).then(
      remoteState => {
        if (unmounted) return
        jobAlertTracker.syncSuppression(batches.value, activeAutoChain.value)
        if (jobAlertTracker.isSuppressedJobId(tracked.jobId)) return
        if (remoteState.machine?.id !== tracked.nodeUuid) {
          showJobAlert(fallbackSingleJobAlert(tracked))
          return
        }
        showJobAlert(resolveSingleJobAlert(tracked, remoteState))
      },
      () => {
        if (unmounted) return
        jobAlertTracker.syncSuppression(batches.value, activeAutoChain.value)
        if (jobAlertTracker.isSuppressedJobId(tracked.jobId)) return
        showJobAlert(fallbackSingleJobAlert(tracked))
      },
    )
  }
})
/* ---------- KVM power control ---------- */
const POWER_CONFIRM:Record<PowerTarget,{title:string;body:string}>={
  on:{title:'開機',body:'對 {name} 送出開機指令。開機後會依目前 Ironic 狀態從網路或硬碟啟動。'},
  'soft-off':{title:'正常關機（ACPI）',body:'要求 {name} 的作業系統正常關機；最多等待 5 分鐘，OS 沒有回應時結果會標為未確認，不會改送強制關機。'},
  'soft-reboot':{title:'正常重新開機（ACPI）',body:'要求 {name} 的作業系統正常重新開機；未存檔的工作可能遺失。'},
  off:{title:'強制關機',body:'立即切斷 {name} 的電源（等同按住電源鍵），未寫入磁碟的資料會遺失。'},
  reboot:{title:'強制重新開機',body:'立即重置 {name}（等同按 Reset），未寫入磁碟的資料會遺失。'},
  check:{title:'核對電源狀態',body:'讀取 {name} 目前的電源狀態並結束上次未確認的電源工作；不送出任何電源指令。'},
}
async function onPower(target:PowerTarget) {
  const s=state.value
  if(!s?.power || !operationalView.value || anyBusy.value || !s.power.targets.includes(target)) return
  const name=s.machine.name,c=POWER_CONFIRM[target]
  try {
    await ElMessageBox.confirm(tr(c.body,{name}),tr(c.title),{confirmButtonText:tr('送出'),cancelButtonText:tr('取消'),type:'warning'})
  } catch { return }
  if(!operationalView.value || anyBusy.value || state.value?.machine.id!==s.machine.id) return
  busy.value=true;actionError.value=''
  const epoch=++reconcileEpoch
  try {
    awaitingState.value=true
    await demoApi.power(target,s.power.powerState)
    if(applyState(await demoApi.state()) && epoch===reconcileEpoch) awaitingState.value=false
  } catch(err) { actionError.value=err instanceof Error?err.message:String(err) }
  finally { busy.value=false;schedulePoll() }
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
  if(operationTargets.value.length>=2){await openBatchDialog(APPROVE_BATCH_DIALOG,operationTargets.value);return}
  if(warnTargetMismatch())return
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

/* ---------- W-16 / W-17 batch deploy, inspect, ready & prepare state & polling ---------- */
const BATCH_POLL_MS = 3000
/* ---------- S5/D3: one table drives batch dialogs and capability gates ---------- */
type BatchDialogId =
  | 'batchPrepare' | 'batchInspect' | 'batchApprove' | 'batchErase' | 'batchIp' | 'batchReady'
  | 'batchDeploy' | 'batchAccept' | 'batchRecycle' | 'batchCycle' | 'batchAutoDeploy'
interface BatchStepDef {
  id: BatchDialogId
  capability: keyof DemoState['capabilities']
  countsForTab?: boolean // enables batch progress & polling when capability is on
  loadsCatalog?: boolean // needs the image list and default ConfigDrive template
  local?: boolean // synchronous local write: closing refreshes state instead of a batch run
}
const BATCH_STEPS: BatchStepDef[] = [
  { id: 'batchPrepare', capability: 'batchPrepare', countsForTab: true },
  { id: 'batchInspect', capability: 'batchInspect', countsForTab: true },
  { id: 'batchApprove', capability: 'batchApprove', local: true },
  { id: 'batchErase', capability: 'batchErase', countsForTab: true },
  { id: 'batchIp', capability: 'batchIp' },
  { id: 'batchReady', capability: 'batchReady', countsForTab: true },
  { id: 'batchDeploy', capability: 'batchDeploy', countsForTab: true, loadsCatalog: true },
  { id: 'batchAccept', capability: 'batchAccept', countsForTab: true, local: true },
  { id: 'batchRecycle', capability: 'batchRecycle', countsForTab: true },
  { id: 'batchCycle', capability: 'batchCycle', countsForTab: true, local: true },
  { id: 'batchAutoDeploy', capability: 'batchAutoDeploy', countsForTab: true, loadsCatalog: true },
]
const batchCaps = computed(() => Object.fromEntries(
  BATCH_STEPS.map(step => [step.id, state.value?.capabilities[step.capability] === true]),
) as Record<BatchDialogId, boolean>)
// D2: maps lifecycle step actions to their batch dialog equivalents.
const ACTION_TO_BATCH_DIALOG: Partial<Record<ActionId, BatchDialogId>> = {
  prepare: 'batchPrepare',
  inspect: 'batchInspect',
  erase: 'batchErase',
  ready: 'batchReady',
  deploy: 'batchDeploy',
  accept: 'batchAccept',
  recycle: 'batchRecycle',
}
const APPROVE_BATCH_DIALOG: BatchDialogId = 'batchApprove'
const operationTargets = computed<string[]>(() => {
  const s = state.value
  if (!s) return []
  if (s.fleetEnabled) {
    const assetIds = new Set(s.assets.map(a => a.machine.id))
    const valid = batchWorkset.value.filter(id => assetIds.has(id))
    if (valid.length > 0) return valid
  }
  return activeAssetId.value ? [activeAssetId.value] : []
})
// One ticked machine that is not the viewed one: the single-machine buttons
// would act on the viewed machine, so they refuse until the view matches.
const singleTargetMismatch = computed(() =>
  operationTargets.value.length === 1 && operationTargets.value[0] !== activeAssetId.value,
)
function warnTargetMismatch(): boolean {
  if (!singleTargetMismatch.value) return false
  ElMessage.warning(tr('勾選的那台不是目前檢視的機器；請先切換檢視到該機器，或勾選兩台以上改走批次。'))
  return true
}
const stageBatchCaps = computed<Partial<Record<ActionId, boolean>>>(() => {
  const caps: Partial<Record<ActionId, boolean>> = {}
  for (const [actionId, dialogId] of Object.entries(ACTION_TO_BATCH_DIALOG) as Array<[ActionId, BatchDialogId]>) {
    caps[actionId] = batchCaps.value[dialogId] === true
  }
  return caps
})
const batchAutoDeployEnabled = computed(() => batchCaps.value.batchAutoDeploy)
const batchAnyEnabled = computed(() => BATCH_STEPS.some(step => step.countsForTab && batchCaps.value[step.id]))
const batchDispatchEnabled = computed(() => state.value?.capabilities.batchDispatch === true)
const availableBatchDialogs = computed(() => BATCH_STEPS.filter(step => batchCaps.value[step.id]).map(step => step.id))
const activeBatchDialog = ref<BatchDialogId | null>(null)
const autoApproveSelection = ref<string[]>()
const batches = ref<BatchDeployBatch[]>([])
const defaultBatchTemplate = ref('')
let batchPollTimer: number | null = null
let batchFetchInFlight = false

/* ---------- W-21 Auto-Deploy Chain State & Polling ---------- */
const AUTO_CHAIN_STORAGE_KEY = 'aidc_active_auto_deploy_chain'
const activeAutoChainId = ref<string>('')
try {
  const savedAuto = sessionStorage.getItem(AUTO_CHAIN_STORAGE_KEY)
  if (savedAuto) activeAutoChainId.value = savedAuto
} catch { /* ignore */ }
const activeAutoChain = ref<BatchAutoDeployStatus | null>(null)

/* ---------- Batch Mode Toggle (Full Auto / Manual) ---------- */
const BATCH_MODE_STORAGE_KEY = 'aidc_batch_operation_mode'
type BatchOperationMode = 'auto' | 'manual'
function readStoredBatchMode(): BatchOperationMode {
  try {
    const raw = localStorage.getItem(BATCH_MODE_STORAGE_KEY)
    if (raw === 'auto' || raw === 'manual') return raw
  } catch { /* ignore */ }
  return 'auto'
}
const batchModePref = ref<BatchOperationMode>(readStoredBatchMode())
const batchMode = computed<BatchOperationMode>({
  get: () => (batchAutoDeployEnabled.value ? batchModePref.value : 'manual'),
  set: (val: BatchOperationMode) => {
    if (val === 'auto' || val === 'manual') {
      batchModePref.value = val
      try {
        localStorage.setItem(BATCH_MODE_STORAGE_KEY, val)
      } catch { /* ignore */ }
    }
  },
})
const MANUAL_ONLY_NEXT_DIALOGS = new Set<BatchDialogId>([
  'batchPrepare',
  'batchInspect',
  'batchErase',
  'batchIp',
  'batchReady',
  'batchDeploy',
])

function diskPrereqs(nodeUuids: readonly string[]) {
  const s = state.value
  const result = { inspection: false, approval: false }
  if (!s || s.noNodes) return result
  for (const id of nodeUuids) {
    const viewed = operationalView.value && id === s.machine.id
    const machine = viewed ? s.machine : s.assets.find(a => a.machine.id === id)?.machine
    if (!machine?.enrolled) continue
    const disks = machine.disks ?? []
    const approval = viewed ? s.storageApproval : undefined
    const inventoryOnly = (viewed && s.capabilities.inventoryOnly === true)
      || approval?.required === true
      || disks.some(disk => disk.role?.includes('尚未核定'))
    const needsInspection = inventoryOnly || !disks.length
    // The public state omits the frozen disk count and report SHA. Auto-deploy
    // preflight verifies those fields for every member before producing a plan.
    const validIdentities = (['wwn', 'serial'] as const).every(key => {
      const values = disks.map(disk => disk[key])
      return values.every(value => typeof value === 'string' && value.trim())
        && new Set(values).size === disks.length
    })
    result.inspection ||= needsInspection
    result.approval ||= needsInspection || !validIdentities
      || (approval !== undefined && (!approval.approved || approval.disks.length !== disks.length))
  }
  return result
}
const selectedDiskPrereqs = computed(() => diskPrereqs(operationTargets.value))
const needsApprovalPrereq = computed(() => selectedDiskPrereqs.value.approval)

function shouldSwitchToManualForNext(dialog: BatchDialogId, nodeUuids: string[]): boolean {
  if (dialog === 'batchPrepare' || dialog === 'batchInspect') {
    const prereqs = diskPrereqs(nodeUuids)
    return !(nodeUuids.length >= 2 ? prereqs.inspection : prereqs.approval)
  }
  if (dialog === 'batchApprove') {
    if (nodeUuids.length >= 2) return !needsApprovalPrereq.value
    return state.value?.storageApproval?.required !== true
  }
  return MANUAL_ONLY_NEXT_DIALOGS.has(dialog)
}

/* ---------- T206: Offline Force Removal ---------- */
const offlineRemoveOpen = ref(false)
const offlineRemoveRetryOf = ref<string | null>(null)
const offlineReconcilingJobId = ref<string | null>(null)
const offlineReconcileByJob = ref<Record<string, OfflineRemovalReconcile>>({})
const offlineReconcileErrorByJob = ref<Record<string, string>>({})
const offlineResolveTarget = ref<{
  jobId: string
  partialEffects: OfflineRemovalPartialEffects
  resolutionConfirmation: string
  resolutionExpiresAt: string
} | null>(null)
const archivedOfflineReceipt = ref<{
  nodeName: string
  jobId: string
  receipt: OfflineRemovalReceipt | null
} | null>(null)

function isMissingNodeError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('找不到指定節點')
}

async function handleArchivedOfflineRemoval(opts: {
  jobId: string
  nodeUuid: string
  nodeName: string
  receipt: OfflineRemovalReceipt | null
}) {
  ++reconcileEpoch
  stopPolling()
  stopAutoRefresh()
  awaitingState.value = false
  offlineRemoveOpen.value = false
  offlineRemoveRetryOf.value = null
  offlineResolveTarget.value = null
  offlineReconcileByJob.value = {}
  offlineReconcileErrorByJob.value = {}
  if (opts.jobId) {
    const baseAlert = jobAlertTracker.completeDecommissionDeleted(opts.jobId, opts.nodeUuid, opts.nodeName)
    if (baseAlert) showJobAlert({ ...baseAlert, stepKey: '離線強制退出' })
  }
  // T206c: read back the archived node's receipt BEFORE switching nodes via bootstrap.
  let resolvedReceipt: OfflineRemovalReceipt | null = opts.receipt
  if (!resolvedReceipt && opts.jobId && opts.nodeUuid) {
    try {
      const rec = await offlineRemovalApi.reconcile(opts.jobId, opts.nodeUuid)
      if (rec.status === 'completed' && rec.receipt) {
        resolvedReceipt = rec.receipt
      }
    } catch {
      resolvedReceipt = null
    }
  }
  archivedOfflineReceipt.value = {
    nodeName: opts.nodeName || opts.nodeUuid,
    jobId: opts.jobId,
    receipt: resolvedReceipt,
  }
  try {
    const next = await demoApi.bootstrap()
    state.value = next
    selectedAssetId.value = next.machine.id
    actionError.value = ''
    bootError.value = ''
    ElMessage.success(tr('機器已離線強制退出並刪除，歷史工作保留。'))
    schedulePoll()
    scheduleAutoRefresh()
  } catch {
    // Clear stale deleted-node state so neither pollState nor autoRefresh can poll it again.
    stopPolling()
    stopAutoRefresh()
    state.value = null
    actionError.value = ''
    bootError.value = tr('請重新整理頁面')
  }
}

const offlineRemovalDisplayJobs = computed<Job[]>(() => {
  const s = state.value
  if (!s || !operationalView.value) return []
  const result: Job[] = []
  const seen = new Set<string>()
  const push = (job: Job) => {
    if (seen.has(job.id)) return
    seen.add(job.id)
    result.push(job)
  }
  for (const job of s.jobs) {
    if (job.action === 'force_remove' && job.status === 'unknown' && !job.retriedBy) {
      push(job)
    }
  }
  const latestForceRemove = s.jobs.find(j => j.action === 'force_remove')
  if (latestForceRemove && !seen.has(latestForceRemove.id)) {
    const rec = offlineReconcileByJob.value[latestForceRemove.id]
    const hasCompletedReceipt =
      (latestForceRemove.status === 'completed' && Boolean(latestForceRemove.offlineRemovalReceipt))
      || rec?.status === 'completed'
    const hasMeaningfulFailure =
      latestForceRemove.status === 'failed'
      && (latestForceRemove.resolution === 'operator_closed_partial' || isKnownOfflineRemovalCode(latestForceRemove.result))
    if (hasCompletedReceipt || hasMeaningfulFailure) {
      push(latestForceRemove)
    }
  }
  return result
})

function onOpenOfflineRemove(retryJobId?: string) {
  if (!retryJobId && warnTargetMismatch()) return
  offlineRemoveRetryOf.value = retryJobId ?? null
  offlineRemoveOpen.value = true
}

function onCloseOfflineRemove() {
  offlineRemoveOpen.value = false
  offlineRemoveRetryOf.value = null
}

async function onOfflineRemoveSubmitted(jobId: string) {
  const prevNodeUuid = state.value?.machine.id ?? ''
  const prevNodeName = state.value?.machine.name ?? ''
  offlineRemoveOpen.value = false
  offlineRemoveRetryOf.value = null
  try {
    applyState(await demoApi.state())
    schedulePoll()
  } catch (err) {
    if (isMissingNodeError(err)) {
      await handleArchivedOfflineRemoval({ jobId, nodeUuid: prevNodeUuid, nodeName: prevNodeName, receipt: null })
      return
    }
    await onRefresh()
  }
}

async function onReconcileOfflineRemoval(jobId: string) {
  if (!state.value?.capabilities.hardwareEnabled || offlineReconcilingJobId.value) return
  const prevNodeUuid = state.value.machine.id
  const prevNodeName = state.value.machine.name
  offlineReconcilingJobId.value = jobId
  const nextErrors = { ...offlineReconcileErrorByJob.value }
  delete nextErrors[jobId]
  offlineReconcileErrorByJob.value = nextErrors
  try {
    const res = await offlineRemovalApi.reconcile(jobId)
    offlineReconcileByJob.value = { ...offlineReconcileByJob.value, [jobId]: res }
    if (res.status === 'completed') {
      await handleArchivedOfflineRemoval({
        jobId,
        nodeUuid: prevNodeUuid,
        nodeName: prevNodeName,
        receipt: res.receipt,
      })
    } else if (offlineResolveTarget.value?.jobId === jobId) {
      if (
        res.status === 'unknown'
        && res.resolutionAllowed
        && res.partialEffects
        && res.resolutionConfirmation
        && res.resolutionExpiresAt
      ) {
        offlineResolveTarget.value = {
          jobId,
          partialEffects: res.partialEffects,
          resolutionConfirmation: res.resolutionConfirmation,
          resolutionExpiresAt: res.resolutionExpiresAt,
        }
      } else {
        // Reconcile result is no longer resolvable: close dialog so the updated job card is visible.
        offlineResolveTarget.value = null
      }
    }
  } catch (err) {
    const code = err instanceof OfflineRemovalApiError ? err.code : 'OFFLINE_STATE_UNAVAILABLE'
    offlineReconcileErrorByJob.value = { ...offlineReconcileErrorByJob.value, [jobId]: code }
    if (offlineResolveTarget.value?.jobId === jobId) {
      offlineResolveTarget.value = null
    }
  } finally {
    if (offlineReconcilingJobId.value === jobId) {
      offlineReconcilingJobId.value = null
    }
  }
}

function onOpenOfflineResolve(jobId: string) {
  const rec = offlineReconcileByJob.value[jobId]
  if (
    rec?.status === 'unknown'
    && rec.resolutionAllowed
    && rec.partialEffects
    && rec.resolutionConfirmation
    && rec.resolutionExpiresAt
  ) {
    offlineResolveTarget.value = {
      jobId,
      partialEffects: rec.partialEffects,
      resolutionConfirmation: rec.resolutionConfirmation,
      resolutionExpiresAt: rec.resolutionExpiresAt,
    }
  }
}

async function onOfflineResolved(_result: OfflineRemovalResolveResult) {
  try {
    applyState(await demoApi.state())
  } catch { /* ignore */ }
}

watch(activeAssetId, () => {
  offlineRemoveOpen.value = false
  offlineRemoveRetryOf.value = null
  offlineResolveTarget.value = null
  offlineReconcileByJob.value = {}
  offlineReconcileErrorByJob.value = {}
})

const UNFINISHED_BATCH_STATUSES: BatchDeployBatch['status'][] = [
  'confirmed',
  'dispatching',
  'draining',
  'paused_restart',
  'needs_reconciliation',
]
const hasUnfinishedBatch = computed(() =>
  batches.value.some(b => UNFINISHED_BATCH_STATUSES.includes(b.status)),
)
const hasUnfinishedAutoChain = computed(() => {
  if (!activeAutoChain.value) return Boolean(activeAutoChainId.value)
  return activeAutoChain.value.phase === 'running'
})
const visibleBatches = computed(() => batches.value)
const showAutoDeployProgress = computed(() =>
  batchAnyEnabled.value && Boolean(activeAutoChain.value),
)

/* ---------- D3: board next-step focus & deep-link scroll ---------- */
type HighlightTarget = ActionId | 'approve' | 'ip' | 'cycle'
const DIALOG_TO_HIGHLIGHT: Partial<Record<BatchDialogId, HighlightTarget>> = {
  batchPrepare: 'prepare',
  batchInspect: 'inspect',
  batchApprove: 'approve',
  batchErase: 'erase',
  batchIp: 'ip',
  batchReady: 'ready',
  batchDeploy: 'deploy',
  batchAccept: 'accept',
  batchRecycle: 'recycle',
  batchCycle: 'cycle',
}
const highlightedStep = ref<HighlightTarget | null>(null)
const highlightedFlowStage = computed<ActionId | null>(() => {
  const target = highlightedStep.value
  if (!target || target === 'approve' || target === 'ip' || target === 'cycle') return null
  return target
})
let highlightTimer: number | null = null
const batchProgressEl = ref<HTMLElement | null>(null)

function scrollToBatchProgress() {
  void nextTick(() => {
    batchProgressEl.value?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  })
}

// D3: clicking "next step" on a completed batch writes succeeded machines to the
// workset and scrolls/highlights the corresponding lifecycle step without opening a dialog.
// A single succeeded machine that is not the one on screen becomes the viewed
// machine first: with one target the step buttons act on the viewed machine.
async function onBatchNextStep(dialog: BatchDialogId, nodeUuids: string[]) {
  const only = nodeUuids.length === 1 ? nodeUuids[0] : undefined
  if (only && only !== activeAssetId.value) {
    await onSelectMachine(only)
    if (activeAssetId.value !== only) return // switch failed: do not tick a machine the buttons would not act on
  }
  writeBatchWorkset(nodeUuids)
  if (batchMode.value === 'auto' && shouldSwitchToManualForNext(dialog, nodeUuids)) {
    batchMode.value = 'manual'
  }
  const target = DIALOG_TO_HIGHLIGHT[dialog] ?? null
  highlightedStep.value = target
  if (highlightTimer !== null) {
    window.clearTimeout(highlightTimer)
    highlightTimer = null
  }
  if (target) {
    highlightTimer = window.setTimeout(() => {
      highlightedStep.value = null
      highlightTimer = null
    }, 2500)
  }
  activeTab.value = 'flow'
  void nextTick(() => {
    if (typeof document === 'undefined' || !target) return
    const selector = target === 'approve'
      ? '[data-testid="flow-batch-approve"], [data-testid="storage-approval"], [data-testid="next-action-approve"]'
      : target === 'ip'
        ? '[data-testid="flow-batch-ip"]'
        : target === 'cycle'
          ? '[data-testid="flow-batch-cycle"], [data-testid="start-cycle"]'
          : `[data-testid="phase-${target}"]`
    document.querySelector(selector)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  })
}
const hasBlockingBatch = computed(() =>
  batches.value.some(b => ['dispatching', 'draining', 'paused_restart', 'needs_reconciliation'].includes(b.status))
  || state.value?.batchBlocked === true,
)

function stopBatchPolling() {
  if (batchPollTimer !== null) {
    window.clearTimeout(batchPollTimer)
    batchPollTimer = null
  }
}

function scheduleBatchPoll() {
  stopBatchPolling()
  if (unmounted || document.hidden || !batchAnyEnabled.value) return
  if (hasUnfinishedBatch.value || hasUnfinishedAutoChain.value) {
    batchPollTimer = window.setTimeout(() => { void loadBatches() }, BATCH_POLL_MS)
  }
}

async function loadAutoChainStatus() {
  if (!activeAutoChainId.value) return
  const prevPhase = activeAutoChain.value?.phase
  try {
    const res = await demoApi.batchAutoDeployGet(activeAutoChainId.value)
    activeAutoChain.value = res
    observeAutoChainAlert()
    if (prevPhase === 'running' && res.phase !== 'running') {
      try {
        applyState(await demoApi.state())
      } catch { /* ignore */ }
    }
  } catch (err: any) {
    const msg = String(err?.message || err)
    if (msg.includes('找不到') || msg.includes('not found') || msg.includes('404')) {
      activeAutoChainId.value = ''
      activeAutoChain.value = null
      try { sessionStorage.removeItem(AUTO_CHAIN_STORAGE_KEY) } catch {}
    }
  }
}

const batchListFailed = ref(false)
async function loadBatches() {
  if (unmounted || !batchAnyEnabled.value || batchFetchInFlight) return
  batchFetchInFlight = true
  try {
    const res = await demoApi.batchList()
    if (unmounted || !batchAnyEnabled.value) return
    batches.value = res.batches ?? []
    defaultBatchTemplate.value = res.defaultTemplate ?? ''
    batchListFailed.value = false
    if (activeAutoChainId.value) {
      await loadAutoChainStatus()
    }
    observeBatchAlerts()
  } catch {
    // Keep the last snapshot, but never let a failed read look like "no batches".
    if (!unmounted) batchListFailed.value = true
  } finally {
    batchFetchInFlight = false
    scheduleBatchPoll()
  }
}

// Any capability switched off closes its open dialog (this also covers erase,
// which the per-capability watchers used to miss).
watch(batchCaps, caps => {
  if (activeBatchDialog.value && !caps[activeBatchDialog.value]) activeBatchDialog.value = null
  if (!caps.batchDeploy && !caps.batchAutoDeploy) defaultBatchTemplate.value = ''
})

watch(batchAnyEnabled, enabled => {
  if (!enabled) {
    activeBatchDialog.value = null
    batches.value = []
    defaultBatchTemplate.value = ''
    activeAutoChainId.value = ''
    activeAutoChain.value = null
    try {
      sessionStorage.removeItem(AUTO_CHAIN_STORAGE_KEY)
    } catch {}
    stopBatchPolling()
  } else {
    void loadBatches()
  }
})

// nodeUuids (S5 next step) replaces the work set so the dialog pre-ticks exactly
// the machines that just succeeded; its own preflight still decides eligibility.
async function openBatchDialog(id: BatchDialogId, nodeUuids?: string[]) {
  if (!batchCaps.value[id] || !state.value?.capabilities.hardwareEnabled || anyBusy.value) return
  autoApproveSelection.value = undefined
  if (nodeUuids) writeBatchWorkset(nodeUuids)
  if (BATCH_STEPS.find(step => step.id === id)?.loadsCatalog) {
    if (!state.value.catalog.images.length && !state.value.catalog.error && !loadingImages.value) {
      void loadImages()
    }
    if (!defaultBatchTemplate.value) {
      await loadBatches()
    }
  }
  activeBatchDialog.value = id
}

// Approve, accept and cycle are local writes without a batch run: closing
// refreshes state so capability and stage chips reflect the change at once.
async function closeBatchDialog(expectedId?: BatchDialogId) {
  if (expectedId && activeBatchDialog.value !== expectedId) return
  const closing = activeBatchDialog.value
  activeBatchDialog.value = null
  autoApproveSelection.value = undefined
  if (!closing || !BATCH_STEPS.find(step => step.id === closing)?.local) return
  try {
    applyState(await demoApi.state())
  } catch { /* ignore */ }
  schedulePoll()
}

// Switching to a machine from any batch surface lands on its lifecycle flow.
async function onBatchSelectNode(nodeUuid: string) {
  activeBatchDialog.value = null
  await onSelectMachine(nodeUuid)
  activeTab.value = 'flow'
}

function onAutoDeployOpenApprove(nodeUuids: string[]) {
  if (!batchCaps.value.batchApprove || !state.value?.capabilities.hardwareEnabled || anyBusy.value) return
  autoApproveSelection.value = nodeUuids
  activeBatchDialog.value = 'batchApprove'
}

async function onBatchSubmitted(_batchId: string) {
  activeBatchDialog.value = null
  await loadBatches()
  try {
    applyState(await demoApi.state())
  } catch { /* ignore */ }
  schedulePoll()
}

async function onAutoChainSubmitted(chainId: string) {
  activeBatchDialog.value = null
  activeAutoChainId.value = chainId
  try {
    sessionStorage.setItem(AUTO_CHAIN_STORAGE_KEY, chainId)
  } catch { /* ignore */ }
  await loadAutoChainStatus()
  await loadBatches()
  try {
    applyState(await demoApi.state())
  } catch { /* ignore */ }
  scheduleBatchPoll()
  schedulePoll()
}

async function onCancelAutoChain(chainId: string) {
  try {
    await demoApi.batchAutoDeployCancel(chainId)
    await loadAutoChainStatus()
    await loadBatches()
  } catch (err) {
    const isInternal = err instanceof TypeError || err instanceof SyntaxError
      || (err instanceof Error && /^(Failed to fetch|NetworkError|Load failed|Unexpected token|JSON\.parse|AbortError)/i.test(err.message))
    ElMessage.error(isInternal || !(err instanceof Error)
      ? tr('操作未完成；無法連線或回應格式異常，請檢查目前狀態，不要重複送出。')
      : tr(err.message))
  }
}

function onDismissAutoChain() {
  activeAutoChainId.value = ''
  activeAutoChain.value = null
  try {
    sessionStorage.removeItem(AUTO_CHAIN_STORAGE_KEY)
  } catch { /* ignore */ }
}

async function onBatchUpdated(updated: BatchDeployBatch) {
  const idx = batches.value.findIndex(b => b.batchId === updated.batchId)
  if (idx >= 0) {
    const next = [...batches.value]
    next[idx] = updated
    batches.value = next
  } else {
    batches.value = [updated, ...batches.value]
  }
  if (activeAutoChainId.value) {
    await loadAutoChainStatus()
  }
  observeBatchAlerts()
  scheduleBatchPoll()
  try {
    applyState(await demoApi.state())
  } catch { /* ignore */ }
  schedulePoll()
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
  if (!current || (!runningJob(current) && !fleetRunning.value && !burninRunning.value && !awaitingState.value)) { stopPolling(); return }
  const epoch = reconcileEpoch
  let archivedHandled = false
  try {
    const next = await demoApi.state()
    if(epoch!==reconcileEpoch)return
    actionError.value = ''
    if (applyState(next) && epoch === reconcileEpoch) awaitingState.value = false
  } catch (err) {
    if(epoch!==reconcileEpoch)return
    // Stage 9 (decommission or offline force_remove) deleted this machine and the fleet archived its card: go back to the fleet view.
    const runningRemoval = current.jobs.find(j=>(j.action==='decommission'||j.action==='force_remove')&&['running','queued'].includes(j.status))
    if(runningRemoval && isMissingNodeError(err)){
      archivedHandled = true
      if (runningRemoval.action === 'force_remove') {
        await handleArchivedOfflineRemoval({
          jobId: runningRemoval.id,
          nodeUuid: current.machine.id,
          nodeName: current.machine.name,
          receipt: runningRemoval.offlineRemovalReceipt ?? null,
        })
        return
      }
      ++reconcileEpoch
      const decommAlert = jobAlertTracker.completeDecommissionDeleted(runningRemoval.id, current.machine.id, current.machine.name)
      if (decommAlert) showJobAlert(decommAlert)
      try{state.value=await demoApi.bootstrap();selectedAssetId.value=state.value.machine.id;actionError.value='';ElMessage.success(tr('機器已退出並刪除，歷史工作保留。'));schedulePoll()}
      catch{
        // Same as the offline path: drop the deleted node's state so polling cannot resume on it.
        stopPolling(); stopAutoRefresh(); state.value=null; actionError.value=''; bootError.value=tr('請重新整理頁面')
      }
      return
    }
    actionError.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (!archivedHandled) schedulePoll()
  }
}

function schedulePoll() {
  stopPolling()
  if (unmounted) return
  if (runningJob(state.value) || fleetRunning.value || burninRunning.value || awaitingState.value) pollTimer = window.setTimeout(pollState, POLL_MS)
}

async function loadInitialBootstrap() {
  try {
    state.value = await demoApi.bootstrap()
    authRequired.value = false
    selectedAssetId.value = state.value.machine.id
    void loadImages()
    bootError.value = ''
    schedulePoll()
    scheduleAutoRefresh()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('請先登入平台')) {
      authRequired.value = true
      bootError.value = ''
    } else {
      bootError.value = msg
    }
  }
}

async function onLoggedIn() {
  authRequired.value = false
  await loadInitialBootstrap()
}

onMounted(async () => {
  if (Boolean(true)) { await loadInitialBootstrap(); return }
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
  stopBatchPolling()
  stopAutoRefresh()
  if (highlightTimer !== null) {
    window.clearTimeout(highlightTimer)
    highlightTimer = null
  }
  document.removeEventListener('visibilitychange', onVisibilityChange)
  backgroundAlertLevel.value = 'none'
  syncDocumentTitle()
  for (const handle of [...openJobNotifications]) handle.close()
  openJobNotifications.clear()
  if (typeof document !== 'undefined') {
    document.body.classList.remove('collapsed')
  }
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
    // When every batch has finished the fast batch poll stops; still pick up
    // batches started from another browser so the history board can switch to them.
    if (batchAnyEnabled.value && !hasUnfinishedBatch.value && !hasUnfinishedAutoChain.value) void loadBatches()
  } catch {
    // Background read only: keep the current snapshot and any operation error.
  } finally {
    autoInFlight = false
    scheduleAutoRefresh()
  }
}

function onVisibilityChange() {
  if (document.hidden) { stopAutoRefresh(); stopBatchPolling(); return }
  if (backgroundAlertLevel.value !== 'none') {
    backgroundAlertLevel.value = 'none'
    syncDocumentTitle()
  }
  if (batchAnyEnabled.value && (hasUnfinishedBatch.value || hasUnfinishedAutoChain.value)) void loadBatches()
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
// Opt-in, per plan: hard power off when the OS ignores the ACPI soft power off. Never preset.
const confirmForceOff = ref(false)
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
  confirmForceOff.value = false
}

async function onAct(id: ActionId) {
  const s = state.value
  if (!s) return
  if (operationTargets.value.length >= 2) {
    const batchId = ACTION_TO_BATCH_DIALOG[id]
    if (batchId) await openBatchDialog(batchId, operationTargets.value)
    return
  }
  if (warnTargetMismatch()) return
  if (!operationalView.value) return // preview-only selection: nothing may be sent
  if (anyBusy.value || runningJob(s)) return
  if (id === 'deploy') {
    if(readOnly.value || !s.stages.some(st=>st.id===id && st.enabled))return
    // Selection phase: open the dialog with an empty choice; the frozen plan
    // is only created when the user presses prepare-deployment.
    if (!s.catalog.images.length && !s.catalog.error && !loadingImages.value) void loadImages()
    confirmPlan.value = null
    dialogAction.value = 'deploy'
    selectActiveConfigDrive()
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
  if(id==='ready') {
    confirmPlan.value=null;dialogAction.value='ready';selectActiveConfigDrive()
    actionError.value='';resetConfirmGates();confirmOpen.value=true
    return
  }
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

watch(selectedConfigDriveId,()=>{
  if(!['ready','deploy'].includes(dialogAction.value??''))return
  ++planRequest;confirmPlan.value=null;resetConfirmGates();actionError.value=''
},{flush:'sync'})

async function activateDialogConfigDrive(request:number,asset:string,action:'ready'|'deploy') {
  const chosen=selectedConfigDriveId.value
  if(action==='deploy' && !chosen)throw new Error(tr('部署作業系統前必須先建立 ConfigDrive 版本。'))
  if(chosen && !configDriveChoices.value.some(v=>v.id===chosen))throw new Error(tr('所選 ConfigDrive 版本已不存在，請重新選擇。'))
  if(chosen && chosen!==state.value?.configDrive?.id) {
    const next=await demoApi.activateConfigDrive(chosen,state.value?.configDrive?.id??'unconfigured')
    if(request!==planRequest || asset!==activeAssetId.value || !confirmOpen.value || dialogAction.value!==action)return false
    if(!applyState(next) || state.value?.configDrive?.id!==chosen)throw new Error(tr('ConfigDrive 版本切換未確認，尚未準備計畫。'))
  }
  return request===planRequest && asset===activeAssetId.value && confirmOpen.value && dialogAction.value===action && chosen===selectedConfigDriveId.value
}

async function onPrepareReady() {
  if(!state.value || !operationalView.value || dialogAction.value!=='ready' || anyBusy.value || runningJob(state.value) || !readyCanPrepare.value)return
  busy.value=true;actionError.value=''
  const request=++planRequest,asset=activeAssetId.value
  try {
    if(!await activateDialogConfigDrive(request,asset,'ready'))return
    const plan=await demoApi.prepare('ready')
    if(request!==planRequest || asset!==activeAssetId.value || !confirmOpen.value || dialogAction.value!=='ready')return
    confirmPlan.value=plan;resetConfirmGates()
  }catch(error){if(request===planRequest)actionError.value=error instanceof Error?error.message:String(error)}
  finally{busy.value=false}
}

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
    if(!await activateDialogConfigDrive(request,asset,'deploy'))return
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
const confirmEarlyRecycle = computed(() => {
  const plan = confirmPlan.value as RetryPlan | null
  if (!plan || plan.action !== 'recycle') return false
  if (plan.earlyRecycle === true) return true
  const stage = state.value?.stages.find(st => st.id === 'recycle') as RetryStage | undefined
  if (stage?.earlyRecycle === true) return true
  return (plan.effects ?? []).some(effect => effect.includes('本輪尚未交付驗收'))
})
const confirmEarlyRecycleActive = computed(() =>
  confirmEarlyRecycle.value && state.value?.machine.provisionState === 'active',
)

const confirmReady = computed(() => {
  const plan = confirmPlan.value
  // Local enrollment is exempt from the fresh-connection and hardware gates only.
  const localOnly = plan?.action === 'enroll'
  if (!plan || !operationalView.value || (readOnly.value && !localOnly) || plan.nodeName !== machine.value?.name || anyBusy.value || runningJob(state.value)) return false
  if (!state.value || (!state.value.capabilities.hardwareEnabled && !localOnly) || !state.value.stages.some(st => st.id === plan.action && st.enabled)) return false
  if (plan.action !== dialogAction.value) return false
  if (plan.action === 'deploy' && plan.image?.id !== selectedImageId.value) return false
  if(['ready','deploy'].includes(plan.action) && selectedConfigDriveId.value && selectedConfigDriveId.value!==state.value.configDrive?.id)return false
  if(['ready','deploy'].includes(plan.action) && plan.configDrive && state.value.configDrive &&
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
    await demoApi.execute(plan, plan.confirmation, confirmWindow.value, confirmOverwrite.value, plan.shutdownMayBeNeeded === true && confirmForceOff.value)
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
  if (confirmPlan.value) return tr('確認執行：{title}',{title:tr(confirmPlan.value.title)}) + (planRetryOf.value ? tr('（重新嘗試）') : '')
  return dialogAction.value === 'erase' ? tr('全機擦除 · 選擇儲存模式') : dialogAction.value==='ready'?tr('準備部署 · 選擇 ConfigDrive 版本'):tr('部署作業系統 · 選擇映像')
})
const modalNodeName = computed(() => confirmPlan.value?.nodeName ?? state.value?.machine.name ?? '')
// The OS selector shows only for deploy (with or without a plan yet); a plan
// invalidation flips the dialog back to the selection phase automatically.
const deployFlow = computed(() => dialogAction.value === 'deploy')
const readyFlow = computed(()=>dialogAction.value==='ready')
const readyCanPrepare=computed(()=>operationalView.value && !readOnly.value && !!state.value?.capabilities.hardwareEnabled && !!state.value?.stages.some(s=>s.id==='ready'&&s.enabled))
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
type TabId = 'flow' | 'burnin' | 'kvm' | 'configdrive' | 'images' | 'network' | 'asset'
const TAB_KEY = 'aidc-demo-tab'
const tabIds: TabId[] = ['flow', 'burnin', 'kvm', 'configdrive', 'images', 'network', 'asset']
// The open tab survives a reload within this browser tab; storage may be unavailable.
function storedTab(): TabId {
  try { const v = sessionStorage.getItem(TAB_KEY) as TabId | null; return v && tabIds.includes(v) ? v : 'flow' } catch { return 'flow' }
}
const activeTab = ref<TabId>(storedTab())
watch(activeTab, tab => { try { sessionStorage.setItem(TAB_KEY, tab) } catch { /* not persisted */ } })
// Image, deploy-network and asset-record tabs are not about the operated machine.
const showMachineCard = computed(() => !['images', 'network', 'asset'].includes(activeTab.value))
const CARD_KEY = 'aidc-demo-machine-card'
function storedCardOpen(): boolean { try { return localStorage.getItem(CARD_KEY) !== 'collapsed' } catch { return true } }
const machineCardOpen = ref(storedCardOpen())
watch(machineCardOpen, open => { try { localStorage.setItem(CARD_KEY, open ? 'open' : 'collapsed') } catch { /* not persisted */ } })
const tabSources: Array<{ id: TabId; label: string }> = [
  { id: 'flow', label: '生命週期流程' },
  { id: 'burnin', label: 'GPU 跑測' },
  { id: 'kvm', label: 'KVM 主控台' },
  { id: 'configdrive', label: 'ConfigDrive' },
  { id: 'images', label: '映像' },
  { id: 'network', label: '部署網路' },
  { id: 'asset', label: '機器入庫資訊' },
]

const SIDEBAR_KEY = 'aidc-demo-sidebar-collapsed'
function storedSidebarCollapsed(): boolean {
  try { return localStorage.getItem(SIDEBAR_KEY) === 'true' } catch { return false }
}
const sidebarCollapsed = ref(storedSidebarCollapsed())
function toggleSidebar() { sidebarCollapsed.value = !sidebarCollapsed.value }
watch(sidebarCollapsed, val => {
  try { localStorage.setItem(SIDEBAR_KEY, String(val)) } catch { /* not persisted */ }
  if (typeof document !== 'undefined') {
    document.body.classList.toggle('collapsed', val)
  }
}, { immediate: true })

const machineTabIds: TabId[] = ['flow', 'burnin', 'kvm', 'configdrive']
const assetTabIds: TabId[] = ['images', 'network', 'asset']
const machineGroupTabs = computed(() =>
  tabSources.filter(t => machineTabIds.includes(t.id)).map(t => ({ ...t, label: tr(t.label) }))
)
const assetGroupTabs = computed(() =>
  tabSources.filter(t => assetTabIds.includes(t.id)).map(t => ({ ...t, label: tr(t.label) }))
)
// The language button names the language it switches to, in that language.
function toggleLanguage() { setLocale(locale.value === 'en' ? 'zh-TW' : 'en') }

/* ---------- presentation helpers ---------- */
const osAccepted = computed(() => !!state.value?.stages.some(stage => stage.id === 'accept' && stage.status === 'completed'))
const latestJob = computed<Job | null>(() => {
  const s = state.value
  if (!s) return null
  return runningJob(s) ?? [...s.jobs].filter(j=>(j.cycleNumber ?? 1)===(s.cycle?.number ?? 1)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
})
// Latest burn-in (or its finish) in this cycle, so its log sits under the burn-in panel.
const burninJob = computed<Job | null>(() => {
  const s = state.value
  if (!s) return null
  return [...s.jobs].filter(j => (j.cycleNumber ?? 1) === (s.cycle?.number ?? 1) && (j.action === 'burnin' || j.action === 'burnin_finish'))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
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
  const jobNote = job ? tr('（工作 {id}：{title}）',{id:job.id,title:tr(job.title)}) : ''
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
const headerGpus = computed<GpuDetail[]>(() => {
  const m=machine.value
  if(m?.gpuDetails?.length)return m.gpuDetails.filter(g=>g.model.trim()&&!isBmcVideo(g.model))
  return (m?.gpus??[]).filter(g=>g.trim()&&!isBmcVideo(g)).map(model=>({model,pciBdf:null,serial:null}))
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
    <LoginPanel v-if="authRequired && !state" @logged-in="onLoggedIn" />
    <div v-else-if="!state && bootError" class="state-loading">
      <el-alert
        v-if="archivedOfflineReceipt"
        :type="archivedOfflineReceipt.receipt ? 'success' : 'warning'"
        show-icon
        class="flow-note"
        data-testid="offline-remove-archived-receipt"
        :title="tr('{name} 已離線強制退出並刪除', { name: archivedOfflineReceipt.nodeName })"
        @close="archivedOfflineReceipt = null"
      >
        <div v-if="archivedOfflineReceipt.receipt" class="archived-receipt-body">
          <div>
            <span>{{ archivedOfflineReceipt.receipt.deleted ? tr('已刪除節點') : tr('未確認刪除') }}</span>
            <span> · </span>
            <span>{{ tr('已刪除 port 數') }}：<strong class="mono">{{ archivedOfflineReceipt.receipt.deletedPorts.length }}</strong></span>
            <template v-if="archivedOfflineReceipt.receipt.reservedPort">
              <span> · </span>
              <span>
                {{ tr('保留的固定 IP port') }}：
                <strong class="mono">{{ archivedOfflineReceipt.receipt.reservedPort.ip }} · {{ archivedOfflineReceipt.receipt.reservedPort.id }}</strong>
              </span>
            </template>
          </div>
          <div
            v-if="archivedOfflineReceipt.receipt.leftoverPorts.length"
            data-testid="offline-remove-archived-leftover"
          >
            <strong>{{ tr('以下 port 因權限未清除，請管理員處理') }}：</strong>
            <span class="mono">{{ archivedOfflineReceipt.receipt.leftoverPorts.join(', ') }}</span>
          </div>
        </div>
        <div v-else class="archived-receipt-body" data-testid="offline-remove-archived-receipt-missing">
          {{ tr('機器已刪除，但無法取得 port 明細；請到 OpenStack 或工作紀錄確認是否有需管理員清除的 port。') }}
        </div>
      </el-alert>
      <el-alert type="error" :closable="false" show-icon :title="tr('無法取得平台資料')" :description="bootError" data-testid="boot-error-alert" />
      <el-button style="margin-top: 12px" type="primary" :disabled="anyBusy" @click="onRefreshRetryBootstrap">
        {{ tr('重新嘗試載入') }}
      </el-button>
    </div>

    <template v-if="state">
      <!-- Left Sidebar -->
      <aside class="sidebar">
        <div class="brand">
          <div class="logo">A</div>
          <span class="label hero-title">{{ tr('AIDC BMaaS') }}</span>
        </div>

        <nav class="demo-tabs sidebar-nav" data-testid="demo-tabs" role="tablist">
          <!-- Group 1: 操作機器 -->
          <div class="sidebar-group">
            <div class="group-title"><span>{{ tr('操作機器') }}</span></div>
            <button
              v-for="tab in machineGroupTabs"
              :key="tab.id"
              class="sidebar-item"
              :class="{ 'is-active': activeTab === tab.id }"
              :data-testid="`tab-${tab.id}`"
              role="tab"
              :aria-selected="activeTab === tab.id"
              type="button"
              @click="activeTab = tab.id"
            >
              <svg v-if="tab.id === 'flow'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <path d="M4 6h16M4 12h10M4 18h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <svg v-else-if="tab.id === 'burnin'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <rect x="3" y="7" width="18" height="10" rx="2" stroke="currentColor" stroke-width="2"/>
                <path d="M7 11h4M15 11h2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <svg v-else-if="tab.id === 'kvm'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <rect x="3" y="4" width="18" height="12" rx="2" stroke="currentColor" stroke-width="2"/>
                <path d="M8 20h8M12 16v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <svg v-else-if="tab.id === 'configdrive'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <path d="M6 3h9l4 4v14H6z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
                <path d="M14 3v5h5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span class="label">{{ tab.label }}</span>
            </button>
          </div>

          <!-- Group 3: 資產與映像 -->
          <div class="sidebar-group">
            <div class="group-title"><span>{{ tr('資產與映像') }}</span></div>
            <button
              v-for="tab in assetGroupTabs"
              :key="tab.id"
              class="sidebar-item"
              :class="{ 'is-active': activeTab === tab.id }"
              :data-testid="`tab-${tab.id}`"
              role="tab"
              :aria-selected="activeTab === tab.id"
              type="button"
              @click="activeTab = tab.id"
            >
              <svg v-if="tab.id === 'images'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <ellipse cx="12" cy="6" rx="8" ry="3" stroke="currentColor" stroke-width="2"/>
                <path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6" stroke="currentColor" stroke-width="2"/>
              </svg>
              <svg v-else-if="tab.id === 'network'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <circle cx="12" cy="5" r="2.5" stroke="currentColor" stroke-width="2"/>
                <circle cx="5.5" cy="18" r="2.5" stroke="currentColor" stroke-width="2"/>
                <circle cx="18.5" cy="18" r="2.5" stroke="currentColor" stroke-width="2"/>
                <path d="M12 7.5V12M12 12H5.5v3.5M12 12h6.5v3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <svg v-else-if="tab.id === 'asset'" viewBox="0 0 24 24" class="tab-icon" aria-hidden="true">
                <rect x="4" y="3" width="16" height="18" rx="2" stroke="currentColor" stroke-width="2"/>
                <path d="M8 8h8M8 12h8M8 16h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <span class="label">{{ tab.label }}</span>
            </button>
          </div>
        </nav>

        <div class="sidebar-foot hero-sub">
          {{ tr('資料更新時間：{time} · 每 30 秒自動更新',{time:fmtTime(operationalView ? state.updatedAt : machine?.record?.updatedAt ?? null)}) }}
        </div>
        <!-- Round collapse button at the bottom: the arrow points the way the sidebar will move. -->
        <button type="button" class="sidebar-toggle" data-testid="sidebar-toggle" :aria-expanded="!sidebarCollapsed"
          :aria-label="tr(sidebarCollapsed ? '展開側欄' : '收合側欄')" :title="tr(sidebarCollapsed ? '展開側欄' : '收合側欄')" @click="toggleSidebar">
          <svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18">
            <path :d="sidebarCollapsed ? 'M9 6l6 6-6 6' : 'M15 6l-6 6 6 6'" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </aside>

      <!-- Main Area -->
      <div class="main-area">
        <!-- Sticky Header (keeps .hero for selector compatibility) -->
        <header class="head-bar hero">
          <div class="head-right">
            <el-button class="head-refresh-btn" type="primary" data-testid="refresh" :loading="refreshing" :disabled="anyBusy" :title="tr('狀態每 30 秒自動更新；也可手動重新查詢')" @click="onRefresh">
              {{ tr('重新查詢最新狀態') }}
            </el-button>
            <el-button class="hero-toggle" size="small" data-testid="language-toggle" :aria-label="tr('介面語言')" :lang="locale === 'en' ? 'zh-TW' : 'en'" @click="toggleLanguage">
              {{ locale === 'en' ? '繁體中文' : 'English' }}
            </el-button>
            <el-button class="hero-toggle" size="small" data-testid="theme-toggle" :aria-pressed="theme === 'dark'" :aria-label="tr('切換深色／淺色主題')" @click="toggleTheme">
              {{ theme === 'dark' ? tr('淺色') : tr('深色') }}
            </el-button>
          </div>
        </header>

        <main class="content-area">
          <el-alert v-if="batchAnyEnabled && batchListFailed" class="demo-alert" type="error" :closable="false" show-icon data-testid="batch-list-error" :title="tr('無法取得批次狀態；畫面可能不是最新，請稍後重新整理。')" />
          <el-alert v-if="batchAnyEnabled && hasBlockingBatch" class="demo-alert" type="warning" :closable="false" show-icon data-testid="batch-global-write-pause" :title="tr('批次進行中或待核對，其他寫入暫停。')" />
          <BatchDeployDialog
            v-if="batchCaps.batchDeploy"
            :open="activeBatchDialog === 'batchDeploy'"
            :assets="state.assets"
            :catalog="state.catalog"
            :default-template="defaultBatchTemplate"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            :loading-images="loadingImages"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
            @refresh-images="loadImages"
          />
          <BatchInspectDialog
            v-if="batchCaps.batchInspect"
            :open="activeBatchDialog === 'batchInspect'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchReadyDialog
            v-if="batchCaps.batchReady"
            :open="activeBatchDialog === 'batchReady'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchPrepareDialog
            v-if="batchCaps.batchPrepare"
            :open="activeBatchDialog === 'batchPrepare'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchEraseDialog
            v-if="batchCaps.batchErase"
            :open="activeBatchDialog === 'batchErase'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchApproveDialog
            v-if="batchCaps.batchApprove"
            :open="activeBatchDialog === 'batchApprove'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            :initial-selection="autoApproveSelection"
            @close="closeBatchDialog('batchApprove')"
          />
          <BatchIpDialog
            v-if="batchCaps.batchIp"
            :open="activeBatchDialog === 'batchIp'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchRecycleDialog
            v-if="batchCaps.batchRecycle"
            :open="activeBatchDialog === 'batchRecycle'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @submitted="onBatchSubmitted"
            @select-node="onBatchSelectNode"
          />
          <BatchAcceptDialog
            v-if="batchCaps.batchAccept"
            :open="activeBatchDialog === 'batchAccept'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @select-node="onBatchSelectNode"
          />
          <BatchCycleDialog
            v-if="batchCaps.batchCycle"
            :open="activeBatchDialog === 'batchCycle'"
            :assets="state.assets"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="closeBatchDialog"
            @select-node="onBatchSelectNode"
          />
          <BatchAutoDeployDialog
            v-if="batchCaps.batchAutoDeploy"
            :open="activeBatchDialog === 'batchAutoDeploy'"
            :assets="state.assets"
            :catalog="state.catalog"
            :default-template="defaultBatchTemplate"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :batch-ip-enabled="batchCaps.batchIp"
            :batch-approve-enabled="batchCaps.batchApprove"
            :busy="anyBusy"
            :loading-images="loadingImages"
            @close="closeBatchDialog('batchAutoDeploy')"
            @submitted="onAutoChainSubmitted"
            @select-node="onBatchSelectNode"
            @refresh-images="loadImages"
            @open-approve="onAutoDeployOpenApprove"
          />
          <OfflineRemovalDialog
            :open="offlineRemoveOpen"
            :retry-of="offlineRemoveRetryOf"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy"
            @close="onCloseOfflineRemove"
            @submitted="onOfflineRemoveSubmitted"
          />
          <OfflineRemovalResolveDialog
            :open="Boolean(offlineResolveTarget)"
            :job-id="offlineResolveTarget?.jobId ?? ''"
            :partial-effects="offlineResolveTarget?.partialEffects ?? null"
            :resolution-confirmation="offlineResolveTarget?.resolutionConfirmation ?? ''"
            :resolution-expires-at="offlineResolveTarget?.resolutionExpiresAt ?? ''"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="anyBusy || offlineReconcilingJobId !== null"
            @close="offlineResolveTarget = null"
            @resolved="onOfflineResolved"
            @reconcile="onReconcileOfflineRemoval"
          />
          <NodeOnboarding v-if="onboardingOpen" :busy="busy" :insecure-lan="insecureLan" @cancel="onboardingOpen=false" @registered="onRegistered" />
          <RegistrationEditor v-if="registrationOpen" :pending="state.onboardingStatus?.editPendingNodeUuid===state.machine.id" @cancel="onRegistrationClosed" @saved="onRegistrationSaved" />
          <el-alert v-for="blocker in otherFleetBlockers" :key="blocker.jobId" :type="blocker.status==='unknown'?'warning':'info'" :closable="false" show-icon data-testid="fleet-blocker">
            <template #title>{{blocker.nodeName}} · {{fleetActionLabel(blocker.action)}} · {{tr(blocker.status==='unknown'?'結果待核對':'進行中')}}{{tr('；目前機器可獨立操作。')}}</template>
            <el-button :disabled="switchBusy" @click="onSelectMachine(blocker.nodeUuid)">{{ tr('查看 {name} 工作',{name:blocker.nodeName}) }}</el-button>
          </el-alert>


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

          <!-- Selected machine: selector and summary in one card, under the tabs.
               Hidden on tabs that are not about the operated machine. Collapsed, it keeps
               one line that still names (and can switch) the operated machine. -->
          <section v-if="state.fleetEnabled || machine" v-show="showMachineCard" class="machine-card" :class="{ 'is-collapsed': !machineCardOpen }" data-testid="machine-card">
        <div class="panel-head machine-card-head">
          <h3>{{ tr('操作機器') }}</h3>
          <MachineSelectBar
            v-if="state.fleetEnabled"
            class="machine-select"
            :assets="state.assets"
            :current-machine-id="activeAssetId"
            :fleet-blockers="state.fleetBlockers"
            :disabled="switchBusy"
            @select-node="onSelectMachine"
          />
          <span v-else-if="machine && !machineCardOpen" class="machine-compact-name">{{ machine.name }}</span>
          <div v-if="machine && !machineCardOpen" class="machine-status machine-status-compact" data-testid="machine-compact-status">
            <el-tag v-if="machine.provisionState && machine.provisionState.trim()" type="primary" effect="light">{{ tr('佈建狀態：') }}{{ machine.provisionState }}</el-tag>
            <el-tag v-if="machine.powerState && machine.powerState.trim()" type="info" effect="light">{{ tr('電源：') }}{{ machine.powerState }}</el-tag>
            <el-tag v-if="operationalView && runningJob(state)" type="warning" effect="dark">{{ tr('工作執行中（自動輪詢）') }}</el-tag>
            <el-tag v-if="operationalView && state.quarantine" type="danger" effect="dark">{{ tr('上次操作未完成') }}</el-tag>
          </div>
          <el-button class="card-toggle" data-testid="machine-card-toggle" :aria-expanded="machineCardOpen" @click="machineCardOpen = !machineCardOpen">{{ tr(machineCardOpen ? '收合' : '展開') }}</el-button>
        </div>
        <div v-if="machine" v-show="machineCardOpen" class="machine-body" :class="{ 'has-switch': state.fleetEnabled }" data-testid="machine-details">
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
              <li v-for="(gpu,i) in headerGpus" :key="gpu.pciBdf??i" class="spec-value">
                {{gpu.model}}<template v-if="gpu.pciBdf"> · PCI {{gpu.pciBdf}}</template>
                <div v-if="gpu.serialSource" class="header-gpu-serial">
                  {{ tr('序號：{serial}', { serial: gpu.serial || tr('未取得') }) }}
                  <div v-if="gpu.serialMismatch && gpu.burninSerial && gpu.burninSerialObservedAt">{{ tr('GPU 跑測序號：{serial}（{date}，與 IPA 不一致）', { serial: gpu.burninSerial, date: fmtTime(gpu.burninSerialObservedAt) }) }}</div>
                  <div v-if="gpu.serialChanged">{{ tr('GPU 序號與上次跑測不同（可能換卡）') }}</div>
                </div>
              </li>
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
        </div>
      </section>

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
        <section v-if="operationalView && storageApproval?.required" class="panel-card" :class="{ 'is-highlighted': highlightedStep === 'approve' }" :data-highlighted="highlightedStep === 'approve' ? 'true' : undefined" data-testid="storage-approval">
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
          <el-button
            type="primary"
            class="approval-btn"
            data-testid="storage-approval-open"
            :disabled="operationTargets.length >= 2 ? (!batchCaps.batchApprove || anyBusy || !state.capabilities.hardwareEnabled) : (anyBusy || !!runningJob(state) || !storageApproval.eligible)"
            @click="onApproveStorage"
          >
            {{ operationTargets.length >= 2 ? tr('{label}（{count} 台）', { label: tr('核定磁碟並開放第 4 步'), count: operationTargets.length }) : tr('核定磁碟並開放第 4 步') }}
          </el-button>
          <p v-if="operationTargets.length >= 2 && !batchCaps.batchApprove" class="op-note" data-testid="storage-approval-batch-note">
            {{ tr('此步驟的批次功能未開啟') }}
          </p>
        </section>
        <p v-else-if="operationalView && storageApproval?.approved" class="op-note flow-note" data-testid="storage-approval-note">{{ tr('已於 {time} 核定 {count} 顆磁碟',{time:fmtTime(storageApproval.approvedAt),count:storageApproval.disks.length}) }}
          <el-button link type="warning" data-testid="storage-approval-revoke" :disabled="anyBusy || !!runningJob(state)" @click="onRevokeStorageApproval">{{ tr('撤銷核定（磁碟更換後重新核定）') }}</el-button></p>
        <el-alert v-if="operationalView && state.stages.some(s=>!s.enabled && s.reason.includes('盤點已過期'))" type="warning" :closable="false" show-icon data-testid="inventory-expired">
          <template #title>{{ batchMode === 'auto'
            ? tr('磁碟盤點已過期。按「自動部署」會在部署前重新盤點，不需重做擦除或 RAID；若要單獨重新盤點，請切換到逐步模式，在第 3 步按「重新盤點」。')
            : tr('磁碟盤點已過期，請在第 3 步按「重新盤點」。不需重做擦除或 RAID。') }}</template>
        </el-alert>
        <section v-if="operationalView && state.cycle" class="panel-card" data-testid="cycle-panel">
          <strong>{{ tr('第 {number} 輪生命週期',{number:state.cycle.number}) }}</strong>
          <p v-if="state.cycle.decommissioned" data-testid="cycle-decommissioned">{{ tr('已完成退出前整理；這台機器不再開始新一輪。請到機器資訊按「刪除機器」移除，要再使用須重新入庫。') }}</p>
          <p v-else-if="state.cycle.canStartNext">{{ tr('本輪已完成退役回收入池，可以開始下一輪；若機器要退出，改做第 9 步「退出並刪除機器」。') }}</p>
          <el-button v-if="state.cycle.canStartNext" type="primary" data-testid="start-cycle" :class="{ 'is-highlighted': highlightedStep === 'cycle' }" :data-highlighted="highlightedStep === 'cycle' ? 'true' : undefined" :disabled="anyBusy || !!runningJob(state)" @click="onStartCycle">{{ tr('開始新一輪生命週期') }}</el-button>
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
        <el-alert
          v-if="archivedOfflineReceipt"
          :type="archivedOfflineReceipt.receipt ? 'success' : 'warning'"
          show-icon
          class="flow-note"
          data-testid="offline-remove-archived-receipt"
          :title="tr('{name} 已離線強制退出並刪除', { name: archivedOfflineReceipt.nodeName })"
          @close="archivedOfflineReceipt = null"
        >
          <div v-if="archivedOfflineReceipt.receipt" class="archived-receipt-body">
            <div>
              <span>{{ archivedOfflineReceipt.receipt.deleted ? tr('已刪除節點') : tr('未確認刪除') }}</span>
              <span> · </span>
              <span>{{ tr('已刪除 port 數') }}：<strong class="mono">{{ archivedOfflineReceipt.receipt.deletedPorts.length }}</strong></span>
              <template v-if="archivedOfflineReceipt.receipt.reservedPort">
                <span> · </span>
                <span>
                  {{ tr('保留的固定 IP port') }}：
                  <strong class="mono">{{ archivedOfflineReceipt.receipt.reservedPort.ip }} · {{ archivedOfflineReceipt.receipt.reservedPort.id }}</strong>
                </span>
              </template>
            </div>
            <div
              v-if="archivedOfflineReceipt.receipt.leftoverPorts.length"
              data-testid="offline-remove-archived-leftover"
            >
              <strong>{{ tr('以下 port 因權限未清除，請管理員處理') }}：</strong>
              <span class="mono">{{ archivedOfflineReceipt.receipt.leftoverPorts.join(', ') }}</span>
            </div>
          </div>
          <div v-else class="archived-receipt-body" data-testid="offline-remove-archived-receipt-missing">
            {{ tr('機器已刪除，但無法取得 port 明細；請到 OpenStack 或工作紀錄確認是否有需管理員清除的 port。') }}
          </div>
        </el-alert>
        <div
          v-if="batchAutoDeployEnabled || (operationTargets.length >= 2 && (batchCaps.batchApprove || batchCaps.batchIp || batchCaps.batchCycle))"
          class="flow-batch-bar"
          data-testid="flow-batch-bar"
        >
          <el-radio-group
            v-if="batchAutoDeployEnabled"
            v-model="batchMode"
            size="small"
            class="flow-mode-toggle"
            data-testid="flow-mode-toggle"
            :aria-label="tr('生命週期操作模式')"
          >
            <el-radio-button value="auto" data-testid="flow-mode-auto">{{ tr('全自動') }}</el-radio-button>
            <el-radio-button value="manual" data-testid="flow-mode-manual">{{ tr('逐步') }}</el-radio-button>
          </el-radio-group>
          <el-button
            v-if="batchMode === 'auto' && batchAutoDeployEnabled && state.assets.length >= 1"
            type="primary"
            class="flow-run-all-btn"
            data-testid="flow-run-all"
            :disabled="anyBusy || !state.capabilities.hardwareEnabled"
            :title="tr('從盤點、擦除、設定部署 IP、網路準備到部署一次確認全自動完成')"
            @click="openBatchDialog('batchAutoDeploy', operationTargets)"
          >
            {{ tr('自動部署：盤點 → 部署（{count} 台）', { count: operationTargets.length }) }}
          </el-button>
          <el-button
            v-if="operationTargets.length >= 2 && batchCaps.batchApprove && (batchMode === 'manual' || needsApprovalPrereq)"
            size="small"
            plain
            :class="{ 'is-highlighted': highlightedStep === 'approve' }"
            :data-highlighted="highlightedStep === 'approve' ? 'true' : undefined"
            data-testid="flow-batch-approve"
            :disabled="anyBusy || !state.capabilities.hardwareEnabled"
            @click="openBatchDialog('batchApprove', operationTargets)"
          >
            {{ tr('{label}（{count} 台）', { label: tr('3b 磁碟核定'), count: operationTargets.length }) }}
          </el-button>
          <div
            v-if="operationTargets.length >= 2 && ((batchMode === 'manual' && batchCaps.batchIp) || batchCaps.batchCycle)"
            class="flow-multi-secondary"
            data-testid="flow-multi-secondary"
          >
            <el-button
              v-if="batchMode === 'manual' && batchCaps.batchIp"
              size="small"
              plain
              :class="{ 'is-highlighted': highlightedStep === 'ip' }"
              :data-highlighted="highlightedStep === 'ip' ? 'true' : undefined"
              data-testid="flow-batch-ip"
              :disabled="anyBusy || !state.capabilities.hardwareEnabled"
              @click="openBatchDialog('batchIp', operationTargets)"
            >
              {{ tr('{label}（{count} 台）', { label: tr('設定部署 IP'), count: operationTargets.length }) }}
            </el-button>
            <el-button
              v-if="batchCaps.batchCycle"
              size="small"
              plain
              :class="{ 'is-highlighted': highlightedStep === 'cycle' }"
              :data-highlighted="highlightedStep === 'cycle' ? 'true' : undefined"
              data-testid="flow-batch-cycle"
              :disabled="anyBusy || !state.capabilities.hardwareEnabled"
              @click="openBatchDialog('batchCycle', operationTargets)"
            >
              {{ tr('{label}（{count} 台）', { label: tr('開始新一輪'), count: operationTargets.length }) }}
            </el-button>
          </div>
        </div>
        <p v-if="singleTargetMismatch" class="op-note flow-note" data-testid="flow-target-mismatch">
          {{ tr('勾選的那台不是目前檢視的機器；請先切換檢視到該機器，或勾選兩台以上改走批次。') }}
        </p>
        <p
          v-if="batchAnyEnabled && !state.capabilities.hardwareEnabled && (batchAutoDeployEnabled || operationTargets.length >= 2)"
          class="op-note flow-note"
          data-testid="batch-open-disabled-reason"
        >
          {{ tr('操作服務尚未啟用（唯讀模式），批次操作已停用。') }}
        </p>
        <p
          v-if="batchMode === 'auto' && needsApprovalPrereq"
          class="op-note flow-note flow-prereq-note"
          data-testid="flow-auto-prereq-note"
        >
          {{ operationTargets.length >= 2
            ? tr('所選機器中有尚未盤點或未核定磁碟的目標，自動部署前請先完成盤點與 3b 核定。')
            : tr('這台機器還沒有核定磁碟，自動部署前請先完成盤點與 3b 核定。') }}
        </p>
        <p
          v-else-if="batchMode === 'auto'"
          class="op-note flow-note"
          data-testid="flow-auto-mode-note"
        >
          {{ tr('使用上方「自動部署」執行第 2–6 步；有需要處理的步驟會顯示在下方。') }}
        </p>
        <FlowPanel
          :stages="flowStages"
          :active-job="operationalView ? latestJob : null"
          :evidence="operationalView ? state.evidence : []"
          :busy="anyBusy || !!runningJob(state)"
          :raid-enabled="state.capabilities.raidEnabled"
          :raid-reason="state.capabilities.raidReason"
          :approval="operationalView ? storageApproval : null"
          :target-count="operationTargets.length"
          :batch-capabilities="stageBatchCaps"
          :approve-batch-enabled="batchCaps.batchApprove"
          :batch-busy="anyBusy || !state.capabilities.hardwareEnabled"
          :highlighted-stage="highlightedFlowStage"
          :auto-mode="batchMode === 'auto'"
          :needs-prereq="needsApprovalPrereq"
          :needs-inspection-prereq="selectedDiskPrereqs.inspection"
          :offline-removal-enabled="operationalView && state.capabilities.forceRemoveOffline === true"
          :offline-removal="operationalView ? (state.offlineRemoval ?? null) : null"
          :hardware-enabled="state.capabilities.hardwareEnabled"
          @act="onAct"
          @approve="onApproveStorage"
          @offline-remove="() => onOpenOfflineRemove()"
        />
        <OfflineRemovalJobCard
          v-for="job in offlineRemovalDisplayJobs"
          :key="job.id"
          :job="job"
          :reconcile-result="offlineReconcileByJob[job.id] ?? null"
          :reconcile-error-code="offlineReconcileErrorByJob[job.id] ?? null"
          :reconciling="offlineReconcilingJobId === job.id"
          :hardware-enabled="state.capabilities.hardwareEnabled"
          :busy="anyBusy"
          :suppress-followups-test-id="Boolean(offlineResolveTarget && offlineResolveTarget.jobId === job.id)"
          @reconcile="onReconcileOfflineRemoval"
          @retry="id => onOpenOfflineRemove(id)"
          @resolve="onOpenOfflineResolve"
        />
        <div
          v-if="batchAnyEnabled && ((showAutoDeployProgress && activeAutoChain) || visibleBatches.length)"
          ref="batchProgressEl"
          class="flow-progress-section"
          data-testid="flow-progress-section"
        >
          <BatchAutoDeployProgress
            v-if="showAutoDeployProgress && activeAutoChain"
            :chain="activeAutoChain"
            :assets="state.assets"
            :batches="batches"
            :batch-dispatch-enabled="batchDispatchEnabled"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="switchBusy || anyBusy"
            :accept-enabled="batchCaps.batchAccept"
            @cancel="onCancelAutoChain"
            @batch-updated="onBatchUpdated"
            @select-node="onBatchSelectNode"
            @dismiss="onDismissAutoChain"
            @next-accept="ids => onBatchNextStep('batchAccept', ids)"
          />
          <BatchProgressBoard
            v-if="visibleBatches.length"
            :batches="visibleBatches"
            :batch-dispatch-enabled="batchDispatchEnabled"
            :hardware-enabled="state.capabilities.hardwareEnabled"
            :busy="switchBusy"
            :focus-batch-id="focusedBatchId"
            :focus-request="focusedBatchSeq"
            :available-dialogs="availableBatchDialogs"
            @updated="onBatchUpdated"
            @select-node="onBatchSelectNode"
            @next-step="p => onBatchNextStep(p.dialog as BatchDialogId, p.nodeUuids)"
          />
        </div>
        <details v-if="operationalView && state.jobs.length" class="panel-card job-history-card" data-testid="job-history">
          <summary class="job-history-summary">{{ tr('工作紀錄（{count}）',{count:state.jobs.length}) }}</summary>
          <div class="job-history-list">
            <article v-for="job in state.jobs" :key="job.id" class="job-history-item machine-foot">
              <div class="job-history-head">
                <strong class="job-title">{{ job.action === 'force_remove' ? tr(job.title) : job.title }}</strong>
                <span class="job-cycle-tag">· {{ tr('第 {number} 輪',{number:job.cycleNumber ?? 1}) }} ·</span>
                <el-tag size="small" :type="job.status === 'completed' ? 'success' : job.status === 'running' ? 'warning' : job.status === 'failed' ? 'danger' : 'info'">{{ job.status }}</el-tag>
                <span class="job-time">· {{ fmtTime(job.createdAt) }}</span>
              </div>
              <div class="mono job-id">{{ job.id }}</div>
              <p v-if="job.retryOf" class="job-retry-note">{{ tr('重新嘗試來源：') }}{{ job.retryOf }}</p>
              <p v-if="job.retriedBy" class="job-retry-note">{{ tr('已另建新嘗試：') }}{{ job.retriedBy }}</p>
              <p v-if="job.result" class="job-result-text">{{ job.result }}</p>
              <details class="job-events-details"><summary>{{ tr('操作紀錄') }}</summary><p v-for="(event, index) in job.events" :key="index" class="job-event-line">{{ fmtTime(event.at) }} · {{ event.message }}</p></details>
            </article>
          </div>
        </details>
      </section>

      <!-- GPU burn-in: its own tab, for the selected machine -->
      <section v-show="activeTab === 'burnin'" role="tabpanel">
        <section v-if="machine && !state.noNodes" class="panel-card">
          <BurninPanel
            :burnin="operationalView ? state.burnin : undefined"
            :node-name="machine.name"
            :operational="operationalView && state.capabilities.hardwareEnabled"
            :busy="anyBusy || !!runningJob(state)"
            :read-only="readOnly"
            @updated="onBurninUpdated"
            @error="msg => { actionError = msg }"
          />
        </section>
        <!-- The job log is its own card below the burn-in card, not nested inside it. -->
        <div v-if="machine && !state.noNodes && operationalView && burninJob" class="burnin-job-log" data-testid="burnin-job-log">
          <JobLogPanel :job="burninJob" :os-accepted="osAccepted" compact />
        </div>
      </section>

      <!-- KVM -->
      <section v-show="activeTab === 'kvm'" role="tabpanel">
        <div class="kvm-layout" data-testid="kvm-layout">
          <div class="kvm-main">
            <KvmPanel :key="activeAssetId" :bmc-url="machine?.bmcUrl ?? ''" :busy="anyBusy" :active="activeTab === 'kvm'" :operational="operationalView" :node-id="machine?.id ?? ''" :power-state="machine?.powerState ?? ''"
              :power="operationalView && !state.noNodes ? state.power : undefined" :power-busy="anyBusy || !!runningJob(state)" @power="onPower" />
          </div>
          <!-- Same latest job as the flow tab; mounted only on this tab to avoid duplicate test ids. -->
          <section class="panel-card kvm-log-card" aria-labelledby="kvm-log-title" data-testid="kvm-job-log">
            <div class="panel-head kvm-log-head">
              <h3 id="kvm-log-title">{{ tr('工作日誌') }}</h3>
            </div>
            <div v-if="activeTab === 'kvm'" class="kvm-log-content" role="region" aria-labelledby="kvm-log-title" tabindex="0" data-testid="kvm-log-content">
              <JobLogPanel
                :job="operationalView ? latestJob : null"
                :os-accepted="osAccepted"
                compact
                embedded
                :empty-text="tr(operationalView ? '這台機器在本輪尚無工作紀錄。' : '預覽中的機器不顯示工作日誌；請先切換到此機器。')"
              />
            </div>
          </section>
        </div>
      </section>

      <!-- Shared by the flow and ConfigDrive tabs; outside any v-show panel so it opens from either. -->
      <ConfigDriveEditor :open="configEditorOpen" :base-version-id="configEditorBase" :active-version-id="state.configDrive?.id" @close="configEditorOpen=false" @saved="onConfigDriveSaved" />

      <!-- CONFIGDRIVE -->
      <section v-show="activeTab === 'configdrive'" role="tabpanel">
        <ConfigDrivePanel :version="operationalView ? state.configDrive : null" :node-id="machine?.id ?? ''" :busy="anyBusy || !!runningJob(state)"
          :active="activeTab === 'configdrive' && operationalView && !state.noNodes" @edit="openConfigEditor" @activated="onConfigDriveActivated" />
      </section>

      <!-- IMAGES -->
      <section v-show="activeTab === 'images'" role="tabpanel">
        <ImagePanel :catalog="state.catalog" :ipa="state.noNodes ? undefined : state.ipa" :loading="loadingImages" :busy="anyBusy" :active="activeTab === 'images'" @refresh="loadImages" />
      </section>

      <!-- DEPLOY NETWORK -->
      <section v-show="activeTab === 'network'" role="tabpanel">
        <DeploySubnetPanel :active="activeTab === 'network'" :busy="anyBusy" />
      </section>

      <!-- ASSET -->
      <section v-show="activeTab === 'asset'" role="tabpanel">
        <section class="panel-card">
          <div class="panel-head">
            <h3>{{ tr('機器資產（{count} 台）',{count:state.assets.length}) }}</h3>
            <!-- Enrollment actions live only on this tab. -->
            <div v-if="state.fleetEnabled" class="head-actions" data-testid="machine-actions">
              <el-button data-testid="edit-registration" :disabled="anyBusy||insecureLan||!state.capabilities.hardwareEnabled||state.noNodes" @click="registrationOpen=true">{{tr(state.onboardingStatus?.editPendingNodeUuid===state.machine.id?'查詢入庫設定更新':'編輯入庫設定')}}</el-button>
              <!-- Deleting a machine is stage 9; this only resolves a deletion left pending by the old button. -->
              <el-button v-if="state.onboardingStatus?.oldRemovalPending" data-testid="delete-machine" type="danger" plain :disabled="anyBusy||insecureLan||!state.capabilities.hardwareEnabled" @click="onRemoveOldRecord">{{ tr('查詢機器刪除結果') }}</el-button>
              <el-button v-else-if="!state.noNodes" data-testid="remove-absent-machine" type="danger" plain :disabled="anyBusy||insecureLan||!state.capabilities.hardwareEnabled" :title="tr('只適用於已在 OpenStack 刪除的機器：核對 Ironic 已無此節點後，移除 Demo 的機器卡片。')" @click="onRemoveAbsentMachine">{{ tr('移除已不在 OpenStack 的機器紀錄') }}</el-button>
              <el-button type="primary" data-testid="onboarding-open" :disabled="anyBusy||!state.capabilities.hardwareEnabled" @click="onboardingOpen=true">{{ tr('新增機器入庫') }}</el-button>
            </div>
          </div>
          <template v-if="state.fleetEnabled">
            <p v-if="state.onboardingStatus?.editPendingNodeUuid&&state.onboardingStatus.editPendingNodeUuid!==state.machine.id">{{ tr('有入庫設定更新待確認，請切換至機器 {node} 查詢原工作。',{node:state.onboardingStatus.editPendingNodeUuid}) }}</p>
            <el-button v-for="op in state.onboardingStatus?.pendingOperations" :key="op.operationId" :disabled="anyBusy||insecureLan" @click="onResolveEnrollment(op.operationId)">{{ tr('查詢 {name} 入庫結果',{name:op.nodeName}) }}</el-button>
            <p v-if="insecureLan" class="op-note">{{ tr('新增機器會傳送 BMC 帳密，請在 Demo 主機使用 localhost 操作入庫。') }}</p>
          </template>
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
        </main>
      </div>
    </template>
    <div v-else-if="!bootError && !authRequired" class="state-loading">{{ tr('正在載入平台資料…') }}</div>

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
      <ConfigDriveSelect v-if="readyFlow" v-model="selectedConfigDriveId" :version="state?.configDrive"
        :busy="anyBusy || !!runningJob(state)" @edit="openConfigEditor" />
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
        <ConfigDriveSelect v-model="selectedConfigDriveId" :version="state?.configDrive"
          :busy="anyBusy || !!runningJob(state)" @edit="openConfigEditor" />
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
          v-if="confirmEarlyRecycle"
          data-testid="early-recycle-notice"
          class="demo-alert"
          type="warning"
          :closable="false"
          show-icon
          :title="tr('本輪尚未交付驗收，回收會中止本輪；會擦除全部已核定磁碟')"
          :description="confirmEarlyRecycleActive ? tr('這台目前是 active，回收會結束現有 OS') : undefined"
        />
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

        <div v-if="confirmPlan.disks.length" class="confirm-subhead">{{ tr('核對磁碟與角色（{count} 顆；實際影響以以下效果為準）',{count:confirmPlan.disks.length}) }}</div>
        <el-table v-if="confirmPlan.disks.length" :data="confirmPlan.disks" size="small" class="confirm-disks" border>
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
          <li v-for="(effect, i) in confirmPlan.effects" :key="i">{{ tr(effect) }}</li>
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
        <el-checkbox v-if="confirmPlan.shutdownMayBeNeeded" v-model="confirmForceOff" data-testid="confirm-force-off" class="confirm-check">
          <span class="overwrite-label">{{ tr('OS 未回應 ACPI 正常關機時（約 5 分鐘），改為強制關機（等同按住電源鍵，未寫入磁碟的資料會遺失）。') }}</span>
        </el-checkbox>

        <p class="confirm-expiry">{{ tr('計畫到期時間：{time}；到期後需重新 prepare，不會自動重試。',{time:fmtTime(confirmPlan.expiresAt)}) }}</p>
      </template>
      <p v-else-if="eraseFlow" class="confirm-expiry">
        {{ tr('選定儲存模式後按下「產生凍結執行計畫」；計畫產生後仍需勾選獨佔維護時段與同意聲明才會執行。系統不會自動選擇模式或送出操作。') }}
      </p>
      <p v-else-if="readyFlow" class="confirm-expiry">{{ tr('選定 ConfigDrive 版本後按「下一步」，核對計畫後再確認執行。') }}</p>
      <p v-else-if="deployFlow" class="confirm-expiry">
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
            v-else-if="readyFlow"
            data-testid="prepare-ready"
            type="primary"
            :disabled="anyBusy || !readyCanPrepare || (!!configDriveChoices.length && !selectedConfigDriveId)"
            :loading="busy"
            @click="onPrepareReady"
          >{{ tr('下一步') }}</el-button>
          <el-button
            v-else-if="deployFlow"
            data-testid="prepare-deployment"
            type="primary"
            :disabled="!selectedImage || !chosenDeployTarget || !selectedConfigDriveId || anyBusy || !deployCanPrepare || raidImageBlocked"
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
  </div>
</template>

<style scoped>
.burnin-job-log { margin-top: 12px; }
.header-gpu-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.header-gpu-list li {
  margin-bottom: 4px;
  overflow-wrap: anywhere;
}
.header-gpu-serial {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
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
.flow-batch-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-bottom: 12px;
}
.flow-mode-toggle {
  flex-shrink: 0;
  max-width: 100%;
}
.flow-batch-bar .el-button {
  margin-left: 0;
  max-width: 100%;
  white-space: normal;
  height: auto;
}
.flow-run-all-btn {
  font-weight: 600;
}
.flow-multi-secondary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.flow-progress-section {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.is-highlighted {
  border-color: var(--el-color-primary, #465fff) !important;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--el-color-primary, #465fff) 28%, transparent);
  transition: box-shadow 0.2s ease, border-color 0.2s ease;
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
.machine-card-head {
  display: flex;
  align-items: center;
  gap: 10px 12px;
  flex-wrap: wrap;
}
.machine-card-head h3 {
  flex-shrink: 0;
  white-space: nowrap;
}
.machine-card-head .machine-select {
  flex: 0 1 auto;
  width: auto;
  max-width: 100%;
  min-width: 0;
}
.machine-body.has-switch {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px dashed var(--line);
}
.machine-compact-name {
  font-weight: 700;
  font-size: 16px;
  flex-shrink: 0;
}
.machine-status-compact {
  margin-top: 0;
  flex: 0 1 auto;
  min-width: 0;
}
.machine-card-head .card-toggle {
  margin-left: auto;
  flex-shrink: 0;
}
@media (max-width: 640px) {
  .machine-card-head .machine-select {
    flex: 1 1 100%;
    width: 100%;
  }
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
  grid-template-columns: minmax(0, 2fr) minmax(280px, 1fr);
  gap: 14px;
  align-items: stretch;
}
.kvm-main {
  min-width: 0;
}
.kvm-main :deep(.panel-card) {
  margin-bottom: 0;
}
.kvm-log-card {
  margin-bottom: 0;
  padding-block: 12px;
  display: flex;
  flex-direction: column;
  height: 0;
  min-height: 100%;
  overflow: hidden;
}
.kvm-log-head {
  margin-bottom: 0;
  flex: 0 0 auto;
}
.kvm-log-content {
  margin-top: 8px;
  flex: 1 1 0;
  min-height: 0;
  overflow: auto;
  overflow-wrap: anywhere;
}
@media (max-width: 900px) {
  .kvm-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .kvm-log-card {
    height: auto;
    min-height: 0;
  }
  .kvm-log-content {
    flex: 0 1 auto;
    max-height: min(260px, 32vh);
  }
}
</style>
