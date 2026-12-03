import { effectiveImages } from './image-approvals.mjs'
import { randomUUID, createHash } from 'node:crypto'
import { actions, stagesFor, preparePlan, verifyConfirmation, snapshotHash, storageTarget, inventoryFresh, burninEligibility, BURNIN_DEADLINES, retryIdle, registrationRetryIdle, approvalDisks } from './domain.mjs'
import { acceptanceDigest } from './recycle-acceptance.mjs'
import { batchDigest } from './batch-core.mjs'
import { CUSTOMER_HOLD_REASON, CUSTOMER_HOLD_INCONSISTENT, customerHoldFenced, isCustomerHoldAction } from './domain.mjs'
import { offlineRemovalTitle, offlineRemovalWarnings, offlineRemovalReasons, offlineRemovalError,
  isOfflineRemovalUuid, validateOfflineRemovalExecution } from './domain.mjs'
import { historicalMachine, historicalAssets, pilot } from './pilot-config.mjs'
import {validateConfigDrive,saveConfigDriveVersion,readConfigDriveVersion,defaultConfigDrive,deleteConfigDriveVersion} from './configdrive.mjs'
import {checkRaidDeploymentTopology} from './storage-deployment-gate.mjs'
import {gpuDescription,gpuDetail,gpuDetailsWithBurnin,managementAddress} from './hardware-display.mjs'
import { networkPreparationInvalidation, networkReadyAfterPartial, networkStageJobs, PARTIAL_IP_RELEASE_MESSAGE } from './batch-ip.mjs'
// Report upload tokens outlive the longest Ironic wait (erase: 57600 s) plus IPA boot.
export const REPORT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
export const CONFIGDRIVE_MAX_VERSIONS = 50
function configDriveLabel(value) {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > 60 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('版本名稱最多 60 字，不可含控制字元')
  return value.trim()
}
export const POWER_TITLES = { on: '電源：開機', off: '電源：強制關機', 'soft-off': '電源：正常關機', reboot: '電源：強制重新開機', 'soft-reboot': '電源：正常重新開機', check: '電源：核對狀態' }
const POWER_PROVISION_STATES = ['active', 'available', 'manageable', 'enroll', 'deploy failed', 'clean failed', 'inspect failed', 'manage failed', 'error']
const sha256 = text => createHash('sha256').update(text).digest('hex')
const vifIds = snapshot => (snapshot?.vifs ?? []).map(vif => vif.ID ?? vif.id)
const OFFLINE_RESOLUTION_TTL_MS = 120_000

export class Controller {
  // Process-wide immutable image configuration also applies to Fleet children.
  static burninImage = null
  constructor({ store, bridge, hardwareEnabled = false, profile = pilot, machine = historicalMachine, evidence = [], assets = historicalAssets, reportStore = null, reportEndpoint = process.env.AIDC_REPORT_ENDPOINT || '', reportCaSha256 = process.env.AIDC_REPORT_CA_SHA256 || '', crossCheckConductor = undefined, burninImage = Controller.burninImage, requireBurninInventory = false }) {
    this.store = store; this.bridge = bridge; this.hardwareEnabled = hardwareEnabled; this.reportStore = reportStore; this.reportEndpoint = reportEndpoint
    // Fingerprint of the report proxy's TLS certificate; IPA pins it (W-14 C3, R12).
    this.reportCaSha256 = String(reportCaSha256).trim().toLowerCase()
    if (this.reportCaSha256 && !/^[0-9a-f]{64}$/.test(this.reportCaSha256)) throw new Error('AIDC_REPORT_CA_SHA256 必須是 64 碼十六進位 SHA-256')
    if (this.reportCaSha256 && !String(reportEndpoint).startsWith('https://')) throw new Error('設定憑證指紋時 reportEndpoint 必須是 https')
    this.crossCheckConductor = crossCheckConductor !== undefined
      ? Boolean(crossCheckConductor)
      : (this.bridge?.crossCheckConductor !== undefined
        ? Boolean(this.bridge.crossCheckConductor)
        : (process.env.AIDC_CROSS_CHECK_CONDUCTOR !== undefined
          ? !['0', 'false', 'no'].includes(String(process.env.AIDC_CROSS_CHECK_CONDUCTOR).trim().toLowerCase())
          : true))
    this.burninImage=burninImage; this.profile = profile; this.baseMachine = machine; this.baseEvidence = evidence; this.otherAssets = assets
    this.profileHash = createHash('sha256').update(JSON.stringify(profile)).digest('hex')
    this.connected = false; this.error = null; this.refreshPromise = null; this.checkedAt = null
    this.stopping = false; this.timers = new Set(); this.activeRuns = new Map()
    this.catalogPromise = null
    this.requireBurninInventory = requireBurninInventory
    const interrupted=this.store.get('burninOpen')
    if(interrupted&&(!interrupted.origin || interrupted.origin==='available')&&this.store.getJob(interrupted.jobId)?.status==='unknown')
      this.reportStore?.revokeRun(this.profile.nodeUuid,interrupted.runId)
  }
  _redactTokens(text) {
    let out = String(text ?? '')
    for (const token of this.activeRuns.values()) {
      if (token && out.includes(token)) out = out.split(token).join('[REDACTED_REPORT_TOKEN]')
    }
    return out
  }
  _mintReportUpload(plan) {
    if (!this.reportStore) return null
    const action = plan.action
    const isRetryInspect = Boolean(plan.retryOf && ['erase', 'ready', 'deploy'].includes(action))
    const needsClean = ['inspect', 'erase', 'recycle'].includes(action) || Boolean(plan.refreshInventory) || isRetryInspect
    if (!needsClean) return null
    const node = this.profile.nodeUuid
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(node ?? ''))) {
      throw new Error('簽發報告上傳憑證時節點必須是 Ironic node UUID')
    }
    const rawEndpoint = String(this.reportEndpoint || 'http://127.0.0.1:5380').replace(/\/+$/, '')
    let parsedEndpoint
    try { parsedEndpoint = new URL(rawEndpoint) } catch { throw new Error('reportEndpoint 格式不正確') }
    if (!['http:', 'https:'].includes(parsedEndpoint.protocol) || !parsedEndpoint.hostname || (parsedEndpoint.pathname && parsedEndpoint.pathname !== '/') || parsedEndpoint.search || parsedEndpoint.hash || parsedEndpoint.username || parsedEndpoint.password || rawEndpoint.includes('?') || rawEndpoint.includes('#')) {
      throw new Error('reportEndpoint 只能是 http(s)://<host>:<port> 根路徑，不可含 path／query／帳密')
    }
    const runs = {}
    const issuedRunIds = []
    const issueRun = (runKind, reportKinds) => {
      const runId = randomUUID()
      const tokens = {}
      for (const kind of reportKinds) {
        // Outlives the longest Ironic wait (erase 16 h); IPA may upload until the step ends.
        const { token } = this.reportStore.issue({ node, run: runId, kind, ttlMs: REPORT_TOKEN_TTL_MS })
        this.activeRuns.set(`${runId}:${kind}`, token)
        tokens[kind] = token
      }
      runs[runKind] = { runId, tokens }
      issuedRunIds.push(runId)
    }
    if (action === 'inspect' || plan.refreshInventory) {
      issueRun('inspect', ['inventory'])
    } else if (action === 'erase') {
      if (isRetryInspect) issueRun('retry_inspect', ['inventory'])
      issueRun('erase', ['erase', 'inventory'])
      if (plan.storageMode === 'raid1') issueRun('raid', ['os_raid', 'inventory'])
    } else if (action === 'recycle') {
      if (plan.resumeNetworkOnly) {
        issueRun('inspect', ['inventory'])
      } else {
        issueRun('inspect', ['inventory'])
        issueRun('erase', ['erase', 'inventory'])
      }
    } else if (isRetryInspect) {
      issueRun('retry_inspect', ['inventory'])
    }
    return {
      reportUpload: {
        endpoint: rawEndpoint,
        ...(this.reportCaSha256 ? { ca_sha256: this.reportCaSha256 } : {}),
        runs,
      },
      issuedRunIds,
    }
  }
  _revokeIssuedRuns(issuedRunIds = []) {
    if (!issuedRunIds.length) return
    const node = this.profile.nodeUuid
    for (const runId of issuedRunIds) {
      if (this.reportStore) {
        try { this.reportStore.revokeRun(node, runId) } catch {}
      }
      for (const key of [...this.activeRuns.keys()]) {
        if (key.startsWith(`${runId}:`)) this.activeRuns.delete(key)
      }
    }
  }
  recordReportAlert({ node, run, kind, reason }) {
    if (node !== this.profile.nodeUuid) return false
    const pending = this.store.unresolved() ?? this.store.jobs()[0]
    if (!pending) return false
    this.store.event(
      pending.id,
      'warning',
      `IPA 報告接收告警（run=${run}，kind=${kind}）：${reason}；請核對報告來源與節點狀態。`
    )
    return true
  }
  async refreshImages() {
    if (this.stopping) return null
    if (this.catalogPromise) return this.catalogPromise
    this.catalogPromise = (async () => {
      try {
        const result = await this.bridge.invoke('catalog')
        if (!result.ok || !result.catalog || !Array.isArray(result.catalog.images)) throw new Error('Glance 白名單查詢未成功')
        if (this.stopping) return null
        const images=result.catalog.images.filter(image=>image.approvalSource!=='Demo 操作者核准' ||
          effectiveImages(this).some(approved=>approved.id===image.id && approved.sha512===image.sha512))
        this.store.set('catalog', {...result.catalog,images})
      } catch (error) {
        if (this.stopping) return null
        // Never keep old selectable entries after a failed catalog read.
        this.store.set('catalog', { images: [], checkedAt: new Date().toISOString(), error: error.message, notice: 'Glance 無法核對，不能沿用舊清單放行部署。' })
      }
      return this.state()
    })().finally(() => { this.catalogPromise = null })
    return this.catalogPromise
  }
  async refresh() {
    if (this.stopping) return null
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = (async () => {
      try {
        const result = await this.bridge.invoke('snapshot')
        if (!result.ok || !result.snapshot) {
          // Only fixed reason codes are safe to surface; provider text may contain secrets.
          const reason=typeof result.reason==='string' && /^[A-Z][A-Z0-9_]{0,119}$/.test(result.reason) ? `（${result.reason}）` : ''
          throw new Error(`唯讀查詢未成功${reason}；請修正入庫設定後重新查詢最新狀態。`)
        }
        if (this.stopping) return null
        this.store.set('snapshot', result.snapshot)
        this.connected = true; this.error = null; this.checkedAt = result.snapshot.checkedAt
      } catch (error) { if (this.stopping) return null; this.connected = false; this.error = error.message; this.checkedAt = new Date().toISOString() }
      if (this.forceRemoveOffline && !this.stopping && !this.offlineRemovalObservationFresh())
        await this.refreshOfflineRemoval()
      return this.state()
    })().finally(() => { this.refreshPromise = null })
    return this.refreshPromise
  }
  state() {
    const snapshot = this.store.get('snapshot'), inventory = this.store.get('inventory')
    const metadata = this.store.get('asset', { customer: '', site: '', rack: '', owner: '', notes: '' })
    const machine = { ...structuredClone(this.baseMachine), enrolled: this.store.get('enrolled', false), metadata }
    machine.bmcAddress=managementAddress(this.profile)
    machine.deploymentIp=this.profile.ip;machine.subnetId=this.profile.subnet;machine.pxeMac=this.profile.mac
    if (snapshot) Object.assign(machine, {
      provisionState: snapshot.node.provision_state, powerState: snapshot.node.power_state,
      lastError: snapshot.node.last_error, raidInterface: snapshot.node.raid_interface,
      disablePowerOff: snapshot.node.disable_power_off,
    })
    const displayInventory=inventory ?? this.store.get('lastInventory')
    if (displayInventory) {
      const r = displayInventory.report
      machine.cpu = r.cpu.model_name; machine.cpuThreads = r.cpu.count; machine.memoryGiB = r.memory.total_bytes / 1024 ** 3
      machine.vendor = r.system.manufacturer; machine.model = r.system.product_name; machine.serial = r.system.serial_number
      machine.hardwareObservedAt = r.captured_at
      machine.hardwareSource = '本次 IPA 盤點；GPU 僅顯示本次 PCI／驅動可取得的資訊，不能視為 GPU 壓測通過。'
      machine.gpus = (r.gpus?.devices ?? []).map(gpuDescription)
      const latest=this.store.get('burninLatest')
      const history=this.store.get('burninHistory',[])
      machine.gpuDetails = gpuDetailsWithBurnin(r,this.profile.nodeUuid,
        latest?[latest,...history.filter(item=>item.jobId!==latest.jobId)]:history,
        jobId=>({report:this.store.get('burninReport:'+jobId),runId:this.store.get('burninRun:'+jobId)}))
      if (this.profile.inventoryOnly) machine.disks = (r.disks?.devices ?? []).map(d => ({model:d.model ?? '',serial:d.serial ?? '',wwn:d.wwn ?? '',sizeBytes:d.size_bytes ?? 0,role:'本次盤點；尚未核定擦除／部署'}))
    }
    const jobs = this.store.jobs().filter(j=>!['burnin','burnin_finish'].includes(j.action)), pending = this.store.unresolved(), quarantine = pending?.status === 'unknown' && !['burnin','burnin_finish'].includes(pending?.action)
    const offlineJobId = this.offlineRemovalRetryCandidate(pending,jobs)
    const cycleNumber=this.store.cycleNumber(),cycleJobs=jobs.filter(j=>j.cycleNumber===cycleNumber)
    // Editable at any time: a deploy reads its selected version's bytes when it starts and
    // execute() refuses a plan whose version is no longer the active one.
    const configEditable=true
    const accepted = this.store.get('acceptance')
    const storageMode = this.store.get('storageMode', 'direct')
    const storageReceipt = this.store.get('storageReceipt')
    const deployTarget=this.store.get('deployTarget')
    if(storageMode==='direct' && deployTarget) machine.disks=machine.disks.map(d=>({...d,role:deployTarget.memberWwns.includes(d.wwn)?'OS 部署目標':'部署排除'}))
    if (storageMode === 'raid1') {
      machine.disks = this.raidRoles(machine.disks)
      machine.raidSummary = 'OS software RAID1（2 顆成員）'
    }
    const live = this.connected && this.checkedAt && Date.now() - Date.parse(this.checkedAt) <= 60_000
    const completion = this.store.cycleCompletion()
    const closedEarly = completion.canStartNext && this.store.getPlan(this.store.getJob(completion.recycleJobId).plan_id)?.earlyRecycle === true
    const state = { machine, connection: { connected: Boolean(live), checkedAt: this.checkedAt, error: this.error, historical: !live },
      assets: [{ machine, readOnly: false, note: '資產已登錄。' }, ...structuredClone(this.otherAssets)],
      catalog: this.store.get('catalog', { images: [], checkedAt: null, error: null, notice: '尚未讀取 Glance 指定白名單。' }),
      capabilities: { hardwareEnabled: this.hardwareEnabled, storageMode, raidEnabled: true, forceRemoveOffline: this.forceRemoveOffline === true,
        raidReason: storageMode === 'raid1' ? 'OS RAID1；同步及重啟結果由 OS 驗收確認。' : '單碟部署；擦除時可選擇建立 OS RAID1。' },
      storage: {mode:storageMode,configured:!!storageReceipt,configuredAt:storageReceipt?.configuredAt ?? null,syncVerified:false,target:storageReceipt?.target ?? null,deployTarget,
        summary:storageMode==='raid1'?'兩顆成員的 OS RAID1；data RAID 不在本流程內。':'單碟 OS；其他磁碟不寫 OS，擦除仍涵蓋全機已核定磁碟。'},
      cycle:{number:cycleNumber,canStartNext:completion.canStartNext,decommissioned:completion.decommissioned,
        history:this.store.get('cycleArchives',[]).map(c=>({number:c.number,closedAt:c.closedAt,recycleJobId:c.recycleJobId}))},
      configDrive:{...this.configDriveVersion(),editable:configEditable,versions:this.configDriveVersions(),
        ...(this.configDrivePruneWarning?{pruneWarning:this.configDrivePruneWarning}:{})},
      stages: [], jobs:this.store.jobs().filter(job=>!isCustomerHoldAction(job.action)).map(job=>job.action==='force_remove'
        ? {...job,offlineRemovalReceipt:this.store.get('offlineRemovalReceipt:'+job.id,null),
          resolution:this.store.get('offlineRemovalResolution:'+job.id)?.resolution,
          offlineRemovalRetryAllowed:job.id===offlineJobId && this.forceRemoveOffline === true && this.hardwareEnabled &&
            !this.stopping && this.offlineRemovalCanRetry(this.store.getJob(job.id))} : job),
      offlineRemoval:this.offlineRemovalView(), evidence: structuredClone(this.baseEvidence), quarantine, updatedAt: new Date().toISOString(),
      burnin:this.burninView(),
      power: this.powerView(snapshot, live, pending?.status === 'unknown' ? pending : null, Boolean(pending && pending.status !== 'unknown')),
      ipa:{expectedKernel:this.profile.kernel,expectedRamdisk:this.profile.ramdisk,...(snapshot?.ipa??{})} }
    const hold = this.store.customerHoldState()
    const networkInvalidation = networkPreparationInvalidation(this.store, cycleNumber)
    state.stages = stagesFor({ enrolled: machine.enrolled, snapshot: live ? snapshot : null, jobs:networkStageJobs(networkInvalidation, cycleJobs), customerHold: hold.blocked,
      recycleContext:{previousAcceptance:machine.enrolled && this.store.hasCycleAcceptanceEvidence(),validAcceptance:accepted!=null && !!acceptanceDigest(this.store,this.profile.nodeUuid,storageMode,Date.now()),
        pending,closedEarly,burninOpen:!!this.store.get('burninOpen'),
        disksApproved:!!this.profile.disks?.length && (!this.profile.registeredNode || !!this.profile.storageApproval)},
      hardwareEnabled: this.hardwareEnabled, accepted, inventory, removable: this.profile.registeredNode === true, inventoryOnly: this.profile.inventoryOnly === true })
    if (networkInvalidation?.partial) state.stages = state.stages.map(stage => {
      if (stage.id === 'deploy') return { ...stage, enabled: false, reason: stage.status === 'completed' ? stage.reason : PARTIAL_IP_RELEASE_MESSAGE }
      if (stage.id !== 'ready') return stage
      return { ...stage, enabled: stage.enabled && networkReadyAfterPartial(live ? snapshot : null),
        reason: stage.reason || PARTIAL_IP_RELEASE_MESSAGE }
    })
    if (this.profile.registeredNode) state.storageApproval = this.storageApprovalView(inventory, pending || cycleJobs.some(j=>['running','queued'].includes(j.status)))
    if (this.profile.inventoryOnly) {
      state.capabilities.raidEnabled=false
      state.capabilities.inventoryOnly=true
      state.capabilities.raidReason='新機先完成獨立硬體盤點；尚未核定此機器的儲存執行設定。'
      state.storage.summary='新機盤點模式，未沿用任何舊磁碟或 ConfigDrive。'
      state.stages=state.stages.map(stage=>['enroll','prepare','inspect','decommission'].includes(stage.id)?stage:{...stage,enabled:false,reason:stage.id==='recycle'?'磁碟尚未核定，如需移除機器請使用第 9 步「退出」。':inventory?'已取得本次盤點；尚需依這台機器的磁碟核定擦除與部署設定。':'請先完成新機盤點，再核定這台機器的擦除與部署設定。'})
      state.stages=state.stages.map(stage=>stage.id==='inspect'?{...stage,refreshInventory:false,
        ...(stage.refreshInventory?{buttonLabel:'重新盤點',description:'重新啟動 IPA 採集新機硬體；不擦除、不組 RAID、不恢復或建立部署網路。'}:{}),
        ...(snapshot?.node.provision_state==='available'?{enabled:false,reason:'新機重新盤點目前需 manageable／關機，不能沿用舊機網路復原流程。'}:{})}:stage)
      const lastPrepare=cycleJobs.find(j=>j.action==='prepare'),n=snapshot?.node
      state.stages=state.stages.map(s=>s.id==='inspect'&&s.retryOf&&live&&this.hardwareEnabled&&retryIdle(snapshot)
        && ['manageable','clean failed'].includes(n?.provision_state)&&(!pending || pending.id===s.retryOf)
        && !cycleJobs.some(j=>['running','queued'].includes(j.status))
        ?{...s,enabled:true,reason:'',refreshInventory:false}:s)
      if(live && this.hardwareEnabled && lastPrepare && ['failed','unknown'].includes(lastPrepare.status) && !lastPrepare.retriedBy
        && registrationRetryIdle(snapshot) && (!pending || pending.id===lastPrepare.id)
        && !cycleJobs.some(j=>['running','queued'].includes(j.status))) {
        state.stages=state.stages.map(s=>s.id==='prepare'?{...s,enabled:true,status:lastPrepare.status,retryOf:lastPrepare.id,buttonLabel:'重新準備機器',reason:''}:s)
      }
    }
    if (hold.blocked || this.store.get('burninOpen')?.origin) {
      const reason = hold.inconsistent ? CUSTOMER_HOLD_INCONSISTENT : CUSTOMER_HOLD_REASON
      state.stages = state.stages.map(stage => hold.inconsistent || customerHoldFenced.has(stage.id) ? { ...stage, enabled:false, reason } : stage)
      if (state.storageApproval) state.storageApproval = { ...state.storageApproval, eligible:false, reason }
      state.configDrive.editable = false
      state.cycle.canStartNext = false
      if (hold.inconsistent) {
        state.burnin = { ...state.burnin, enabled:false, reason, finishEnabled:false, finishReason:reason }
        state.power = { ...state.power, enabled:false, targets:[], reason }
      }
    }
    state.capabilities.burninFromActive = true
    state.capabilities.burninFromManageable = true
    state.evidence = this.evidenceLog(inventory, accepted, cycleNumber)
    return state
  }
  // Built from persisted jobs and per-cycle archives, so earlier records survive
  // later inventories, retries and new cycles. Static imports are marked as such.
  evidenceLog(inventory, accepted, cycleNumber) {
    const entries = [], seen = new Set()
    const inventoryEntry = (at, gpuStatus, diskCount, cycle) => at && !seen.has('inventory-' + at) && seen.add('inventory-' + at) && entries.push({
      id: 'inventory-' + at, kind: 'inventory', cycleNumber: cycle, title: '盤點（磁碟身分核對）', status: gpuStatus === 'complete' ? 'verified' : 'partial', observedAt: at,
      summary: (this.profile.inventoryOnly ? '已核對節點、網卡與採集身分；磁碟資料來自該次報告。' : 'node/run 身分及 ' + diskCount + ' 顆磁碟完整集合已核對。'),
      source: 'IPA archive／SSH 可信連線' })
    const acceptanceEntry = (at, notes, cycle) => at && !seen.has('acceptance-' + at) && seen.add('acceptance-' + at) && entries.push({
      id: 'acceptance-' + at, kind: 'acceptance', cycleNumber: cycle, title: '人工開機驗收',
      status: 'verified', observedAt: at, summary: notes ?? '', source: '操作者人工確認；不是自動硬體檢測' })
    const fromInventory = (inv, cycle) => inventoryEntry(inv?.report?.captured_at, inv?.report?.gpus?.status, inv?.report?.disks?.devices?.length ?? 0, cycle)
    for (const e of this.store.get('evidenceArchive', []))
      e.kind === 'inventory' ? inventoryEntry(e.observedAt, e.gpuStatus, e.diskCount, e.cycleNumber) : acceptanceEntry(e.observedAt, e.notes, e.cycleNumber)
    // Records written before the append-only archive existed.
    for (const c of this.store.get('cycleArchives', [])) { fromInventory(c.inventory, c.number); acceptanceEntry(c.acceptance?.at, c.acceptance?.notes, c.number) }
    fromInventory(inventory, cycleNumber)
    acceptanceEntry(accepted?.at, accepted?.notes, cycleNumber)
    for (const j of this.store.history()) {
      const status = j.status === 'completed' ? 'completed' : j.status === 'failed' ? 'failed' : 'unknown'
      entries.push({ id: 'job-' + j.id, kind: 'job', cycleNumber: j.cycleNumber, title: j.title, status,
        observedAt: j.finishedAt ?? j.createdAt, summary: (j.result || '（無結果說明）') + (j.retriedBy ? '；已由新嘗試接續，原紀錄保留。' : ''),
        source: '工作 ' + j.id.slice(0, 8) + (j.retryOf ? '（重試 ' + j.retryOf.slice(0, 8) + '）' : '') })
    }
    for (const e of this.baseEvidence) entries.push({ ...structuredClone(e), kind: 'historical', source: e.source + '（歷史匯入，非本系統工作紀錄）' })
    return entries.sort((a, b) => (Date.parse(b.observedAt) || 0) - (Date.parse(a.observedAt) || 0))
  }
  raidRoles(disks) {
    const members=this.store.get('storageReceipt')?.target?.memberWwns
    return disks.map(d=>({...d,role:!members||members.includes(d.wwn)?'OS RAID1 成員':'非 RAID 成員；已擦除，不寫 OS'}))
  }
  storageApprovalView(inventory, busy) {
    const approval=this.profile.storageApproval
    const view={required:this.profile.inventoryOnly===true,approved:this.profile.inventoryOnly!==true&&!!approval,approvedAt:approval?.approvedAt??null,
      inventoryCapturedAt:inventory?.report?.captured_at??null,eligible:false,reason:'',disks:[]}
    const toView=d=>({wwn:d.wwn,serial:d.serial,model:d.model,transport:d.transport,sizeBytes:d.size_bytes})
    if(!view.required){view.disks=(this.profile.disks??[]).map(toView);return view}
    view.disks=(inventory?.report?.disks?.devices??[]).filter(d=>d&&typeof d==='object').map(d=>({wwn:String(d.wwn??''),serial:String(d.serial??''),model:String(d.model??''),transport:String(d.transport??''),sizeBytes:Number(d.size_bytes)||0}))
    try { approvalDisks(inventory,this.profile.nodeUuid) } catch(error) { view.reason=error.message; return view }
    if(busy){view.reason='目前有執行中或結果未知的工作，請先核對再核定磁碟。';return view}
    view.eligible=true
    return view
  }
  offlineRemovalBlocker(retryJobId) {
    if (!this.profile.registeredNode) return 'NOT_REMOVABLE'
    if (!this.forceRemoveOffline || !this.hardwareEnabled) return 'OFFLINE_REMOVAL_DISABLED'
    if (this.stopping) return 'OFFLINE_STATE_UNAVAILABLE'
    const pending = this.store.unresolved()
    if (pending && pending.id !== retryJobId) return 'JOB_IN_PROGRESS'
    if (this.store.customerHoldState().blocked || this.store.get('burninOpen')) return 'OFFLINE_CUSTOMER_HOLD'
    return this.offlineRemovalFleetBlocker?.() ?? null
  }
  offlineRemovalObservationFresh() {
    const observation = this.offlineRemovalObservation
    return observation?.profileHash === this.profileHash && Date.now() - observation.at <= 60_000
  }
  offlineRemovalView(retryJobId, observation=this.offlineRemovalObservation) {
    const current = observation?.profileHash === this.profileHash && Date.now() - observation.at <= 60_000
    const reason = this.offlineRemovalBlocker(retryJobId) ?? (current ? observation.reason : 'OFFLINE_STATE_UNAVAILABLE')
    return {available:reason === null, reason, message:reason ? offlineRemovalReasons[reason] : null,
      evidence: current ? observation.evidence : null}
  }
  async observeOfflineRemoval(retryJobId, retryPort) {
    let observation
    if (!this.offlineRemovalBlocker(retryJobId)) {
      const profileHash = this.profileHash
      try {
        const response = await this.bridge.invoke('force-remove-preview',retryPort ? {retryPort} : {})
        const view = response?.offlineRemoval, identity = view?.evidence?.node
        if (!response?.ok)
          throw offlineRemovalError(Object.hasOwn(offlineRemovalReasons,response?.reason) ? response.reason : 'OFFLINE_STATE_UNAVAILABLE')
        if (identity?.uuid !== this.profile.nodeUuid || identity.name !== this.profile.nodeName)
          throw offlineRemovalError('OFFLINE_STATE_UNAVAILABLE')
        const available = view.available === true && /^[a-f0-9]{64}$/.test(response.snapshotDigest ?? '')
        observation = { profileHash, at:Date.now(), evidence:view.evidence,
          reason:available ? null : Object.hasOwn(offlineRemovalReasons,view.reason) ? view.reason : 'OFFLINE_STATE_UNAVAILABLE',
          snapshotDigest: available ? response.snapshotDigest : null }
      } catch (error) {
        const reason = Object.hasOwn(offlineRemovalReasons,error?.code) ? error.code : 'OFFLINE_STATE_UNAVAILABLE'
        observation = {profileHash,at:Date.now(),reason,evidence:null}
      }
      if (!retryJobId) this.offlineRemovalObservation=observation
    }
    return {view:this.offlineRemovalView(retryJobId,observation),snapshotDigest:observation?.snapshotDigest}
  }
  async refreshOfflineRemoval() {
    return (await this.observeOfflineRemoval()).view
  }
  offlineRemovalIdentity() {
    const {nodeUuid,nodeName,mac,ip,network,subnet,project}=this.profile
    return {nodeUuid,nodeName,mac,ip,network,subnet,project,cycleNumber:this.store.cycleNumber()}
  }
  offlineRemovalIdentityMatches(plan) {
    const current=this.offlineRemovalIdentity()
    if (plan?.action!=='force_remove' || plan.nodeUuid!==current.nodeUuid || plan.nodeName!==current.nodeName ||
        plan.cycleNumber!==current.cycleNumber) return false
    const frozen=plan.offlineIdentity ?? this.store.get('offlineRemovalLegacyIdentity:'+plan.id)
    if (frozen) return Object.keys(current).every(key=>current[key]===frozen[key])
    // T205/T205b plans lack the projected fields. Trust them only with the original profile intact.
    return plan.profileHash===this.profileHash
  }
  offlineRemovalCanRetry(job, plan=job && this.store.getPlan(job.plan_id)) {
    return job?.action==='force_remove' && !job.retried_by && plan?.consumed &&
      this.offlineRemovalIdentityMatches(plan) && !this.store.get('offlineRemovalResolution:'+job.id) &&
      (job.status==='failed' || (job.status==='unknown' &&
        this.store.get('offlineRemovalReadback:'+job.id)?.nodeOffline===true))
  }
  offlineRemovalRetryCandidate(pending,jobs) {
    return pending ? (pending.action==='force_remove' ? pending.id : null)
      : jobs.find(job=>job.action==='force_remove')?.id
  }
  offlineRemovalRetrySource(id) {
    const job=this.store.getJob(id)
    const plan=job && this.store.getPlan(job.plan_id)
    if (this.offlineRemovalRetryCandidate(this.store.unresolved(),this.store.jobs())!==id ||
        !this.offlineRemovalCanRetry(job,plan))
      throw offlineRemovalError('OFFLINE_RETRY_REQUIRES_READBACK')
    const fixed=plan.snapshot.fixedIpPort
    const retryPort=fixed ? {id:fixed.id,jobId:id,jobDate:job.created_at.slice(0,10),
      priorDescription:fixed.reservationDescription ?? null} : null
    return {plan,retryPort}
  }
  async prepareOfflineRemoval(value) {
    if (Object.keys(value).some(key=>!['releaseIp','retryOf'].includes(key)) ||
        (Object.hasOwn(value,'releaseIp') && typeof value.releaseIp!=='boolean') ||
        (Object.hasOwn(value,'retryOf') && !isOfflineRemovalUuid(value.retryOf)))
      throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
    const retryOf=value.retryOf
    const blocker=this.offlineRemovalBlocker(retryOf)
    if (blocker) throw offlineRemovalError(blocker)
    const source=retryOf && this.offlineRemovalRetrySource(retryOf)
    const {view,snapshotDigest} = await this.observeOfflineRemoval(retryOf,source?.retryPort)
    const currentBlocker=this.offlineRemovalBlocker(retryOf)
    if (currentBlocker) throw offlineRemovalError(currentBlocker)
    if (!view.available) throw offlineRemovalError(view.reason)
    if (retryOf) this.offlineRemovalRetrySource(retryOf)
    const id=randomUUID()
    const plan = {id,action:'force_remove',title:offlineRemovalTitle,
      nodeUuid:this.profile.nodeUuid,nodeName:this.profile.nodeName,releaseIp:value.releaseIp ?? source?.plan?.releaseIp ?? false,
      snapshot:view.evidence,snapshotDigest,
      confirmation:'離線強制退出 '+this.profile.nodeUuid+(retryOf ? ' 重試 '+id : ''),
      expiresAt:new Date(Date.now()+120_000).toISOString(),warnings:offlineRemovalWarnings,
      ...(retryOf ? {retryOf} : {})}
    const offlineIdentity=this.offlineRemovalIdentity()
    this.store.plan({...plan,retryPort:source?.retryPort ?? null,offlineIdentity,cycleNumber:offlineIdentity.cycleNumber})
    return plan
  }
  async executeOfflineRemoval(value) {
    validateOfflineRemovalExecution(value)
    if (!this.profile.registeredNode) throw offlineRemovalError('NOT_REMOVABLE')
    const prior=this.store.byIdempotency(value.idempotencyKey)
    const plan=this.store.getPlan(value.planId)
    if (plan?.action!=='force_remove' || value.confirmation!==plan.confirmation || value.exclusiveWindow!==true)
      throw offlineRemovalError('OFFLINE_CONFIRMATION_INVALID')
    if (prior) {
      if (prior.plan_id!==plan.id) throw offlineRemovalError('OFFLINE_CONFIRMATION_INVALID')
      return {jobId:prior.id}
    }
    const checkPlan = () => {
      if (this.store.getPlan(plan.id)?.consumed || !(Date.parse(plan.expiresAt)>Date.now()) ||
          !this.offlineRemovalIdentityMatches(plan)) throw offlineRemovalError('OFFLINE_CONFIRMATION_INVALID')
      if (plan.retryOf) this.offlineRemovalRetrySource(plan.retryOf)
    }
    const admissionBlocker=this.offlineRemovalBlocker(plan.retryOf)
    if (admissionBlocker) throw offlineRemovalError(admissionBlocker)
    checkPlan()
    const {view,snapshotDigest}=await this.observeOfflineRemoval(plan.retryOf,plan.retryPort)
    const reason=this.offlineRemovalBlocker(plan.retryOf)
    if (reason) throw offlineRemovalError(reason)
    if (!view.available || snapshotDigest!==plan.snapshotDigest) throw offlineRemovalError('LIVE_STATE_DRIFTED')
    checkPlan()
    const job=this.store.begin({id:randomUUID(),action:plan.action,title:plan.title,planId:plan.id,
      idem:value.idempotencyKey,retryOf:plan.retryOf})
    if (!job.existing) void this.runOfflineRemoval(job.id,plan)
    return {jobId:job.id}
  }
  offlineRemovalRequest(jobId, plan) {
    return {jobId,jobDate:this.store.getJob(jobId).created_at.slice(0,10),
      snapshotDigest:plan.snapshotDigest,offlineSnapshot:plan.snapshot,releaseIp:plan.releaseIp}
  }
  completeOfflineRemoval(jobId, plan, result) {
    const fixed=plan.snapshot.fixedIpPort
    if (result?.forced!==true || result.releaseIp!==plan.releaseIp || result.deleted!==true ||
        !Array.isArray(result.differences) || result.differences.length || !Array.isArray(result.leftoverPorts) ||
        !Array.isArray(result.deletedPorts) || (fixed && plan.releaseIp && !result.deletedPorts.includes(fixed.id)) ||
        (fixed && !plan.releaseIp ? result.reservedPort?.id!==fixed.id || result.reservedPort.ip!==fixed.ip : result.reservedPort!==null))
      throw offlineRemovalError('OFFLINE_READBACK_MISMATCH')
    this.store.set('offlineRemovalReceipt:'+jobId,result)
    this.store.event(jobId,'success','離線退出已核對完成，工作與磁碟核定紀錄保留。')
    this.store.status(jobId,'completed','離線退出完成。')
    this.onNodeDeleted?.({offline:true})
  }
  async runOfflineRemoval(jobId, plan) {
    this.store.status(jobId,'running')
    this.store.event(jobId,'info','已保存離線退出計畫與確認紀錄。')
    let result
    try {
      result=await this.bridge.invoke('force_remove',{...this.offlineRemovalRequest(jobId,plan),
        ...(plan.retryOf ? {retryOf:plan.retryOf,retryPort:plan.retryPort} : {}),
        authorized:true,exclusiveWindow:true},entry=>{
        if (!this.stopping) this.store.event(jobId,entry.kind,this._redactTokens(entry.message))
      })
    } catch {
      result={reason:'OFFLINE_RESULT_UNKNOWN',jobStatus:'unknown'}
    }
    if (this.stopping) return
    if (result?.ok) {
      try { this.completeOfflineRemoval(jobId,plan,result.result); return }
      catch (error) {
        if (this.stopping || this.store.getJob(jobId)?.status==='completed') return
        result={reason:error?.code ?? 'OFFLINE_RESULT_UNKNOWN',jobStatus:'unknown'}
      }
    }
    const status=result?.jobStatus==='failed' && result.writesStarted===false ? 'failed' : 'unknown'
    const fallback=status==='failed' ? 'OFFLINE_FAILED_NO_WRITE' : 'OFFLINE_RESULT_UNKNOWN'
    const reason=Object.hasOwn(offlineRemovalReasons,result?.reason) &&
      (status==='unknown' || result.reason!=='OFFLINE_RESULT_UNKNOWN') ? result.reason : fallback
    if (result?.result?.differences) this.store.set('offlineRemovalReceipt:'+jobId,result.result)
    if (status==='failed') {
      this.store.failOfflineRemovalWithoutWrite(jobId,reason,offlineRemovalReasons[reason])
    } else {
      this.store.event(jobId,'warning',offlineRemovalReasons[reason])
      this.store.status(jobId,'unknown',reason)
    }
    this.offlineRemovalObservation=null
  }
  async reconcileOfflineRemoval(value) {
    if (Object.keys(value).some(k=>k!=='jobId') || !isOfflineRemovalUuid(value.jobId))
      throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
    const {job,plan}=this.offlineRemovalRecoveryJob(value.jobId)
    const result=await this.readOfflineRemoval(job,plan)
    this.offlineRemovalRecoveryJob(job.id)
    if (result && !plan.offlineIdentity && !this.store.get('offlineRemovalLegacyIdentity:'+plan.id))
      this.store.set('offlineRemovalLegacyIdentity:'+plan.id,this.offlineRemovalIdentity())
    const nodeOffline=result?.nodePresent===true && result.offlineEligible===true
    const resolutionAllowed=result?.nodePresent===true && result.offlineEligible===false && !!result.partialEffects
    const expiresAt=resolutionAllowed ? new Date(Date.now()+OFFLINE_RESOLUTION_TTL_MS).toISOString() : null
    this.store.set('offlineRemovalReadback:'+job.id,{nodeOffline,expiresAt,
      effectsDigest:resolutionAllowed ? batchDigest(result.partialEffects) : null})
    if (result?.deleted===true) {
      this.completeOfflineRemoval(job.id,plan,result)
      return {jobId:job.id,status:'completed',receipt:result}
    }
    const differences=result?.differences ?? [{code:'OFFLINE_STATE_UNAVAILABLE',id:plan.nodeUuid}]
    if (result) this.store.set('offlineRemovalReceipt:'+job.id,result)
    this.store.event(job.id,'warning',resolutionAllowed ? '節點已恢復上線，可確認終結離線退出。' : '唯讀核對後結果仍未知。')
    return {jobId:job.id,status:'unknown',differences,
      retryAllowed:this.forceRemoveOffline === true && this.offlineRemovalCanRetry(job,plan),resolutionAllowed,
      ...(resolutionAllowed ? {partialEffects:result.partialEffects,resolutionExpiresAt:expiresAt,
        resolutionConfirmation:this.offlineRemovalResolutionConfirmation(job.id)} : {})}
  }
  offlineRemovalRecoveryJob(id) {
    if (!this.hardwareEnabled) throw offlineRemovalError('OFFLINE_REMOVAL_DISABLED')
    if (this.stopping) throw offlineRemovalError('OFFLINE_STATE_UNAVAILABLE')
    const job=this.store.getJob(id)
    if (job?.action!=='force_remove' || job.status!=='unknown' || job.retried_by)
      throw offlineRemovalError('OFFLINE_RECONCILE_INVALID')
    const plan=this.store.getPlan(job.plan_id)
    if (!plan?.consumed || !this.offlineRemovalIdentityMatches(plan))
      throw offlineRemovalError('OFFLINE_RECONCILE_INVALID')
    return {job,plan}
  }
  async readOfflineRemoval(job,plan) {
    try {
      const result=await this.bridge.invoke('force-remove-reconcile',this.offlineRemovalRequest(job.id,plan))
      return result?.ok === true ? result.result : null
    } catch { return null }
  }
  offlineRemovalResolutionConfirmation(id) { return '確認終結離線退出 '+id }
  async resolveOfflineRemoval(value) {
    if (Object.keys(value).some(k=>!['jobId','confirmation'].includes(k)) || !isOfflineRemovalUuid(value.jobId))
      throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
    const {job,plan}=this.offlineRemovalRecoveryJob(value.jobId)
    if (value.confirmation!==this.offlineRemovalResolutionConfirmation(job.id))
      throw offlineRemovalError('OFFLINE_RESOLUTION_CONFIRMATION_INVALID')
    const key='offlineRemovalReadback:'+job.id
    const proof=this.store.get(key)
    if (!proof?.effectsDigest || !(Date.parse(proof.expiresAt)>Date.now()))
      throw offlineRemovalError('OFFLINE_RESOLUTION_REQUIRES_READBACK')
    const result=await this.readOfflineRemoval(job,plan)
    this.offlineRemovalRecoveryJob(job.id)
    if (!(Date.parse(proof.expiresAt)>Date.now()) || batchDigest(this.store.get(key))!==batchDigest(proof) ||
        result?.nodePresent!==true || result.offlineEligible!==false || !result.partialEffects ||
        batchDigest(result.partialEffects)!==proof.effectsDigest) {
      this.store.set(key,null)
      throw offlineRemovalError('OFFLINE_RESOLUTION_REQUIRES_READBACK')
    }
    return this.store.finishOfflineRemovalPartial(job.id,result.partialEffects)
  }
  async prepare(action, imageId, requestedStorageMode, requestedTarget, level) {
    if (isCustomerHoldAction(action)) {
      if ([imageId,requestedStorageMode,requestedTarget,level].some(v => v !== undefined)) throw new Error('客戶機檢測計畫欄位不符')
      if (action !== 'hold_release') throw new Error('請從跑測入口操作')
      return this.prepareBurninRelease()
    }
    this.assertCustomerHoldWritable({onlyInconsistent:!customerHoldFenced.has(action)})
    if(['burnin','burnin_finish'].includes(action)) {
      if([imageId,requestedStorageMode,requestedTarget].some(v=>v!==undefined))throw new Error('跑測工具不接受 OS 映像或磁碟設定')
      return this.prepareBurnin(action,level)
    }
    if (!Object.hasOwn(actions, action)) throw new Error('不支援的操作')
    if(this.profile.inventoryOnly && !['enroll','prepare','inspect','decommission'].includes(action)) throw new Error('新機尚未核定儲存與部署設定；目前只開放準備機器、盤點及退出')
    if (action !== 'deploy' && imageId !== undefined) throw new Error('此步驟不接受映像參數')
    if (action !== 'erase' && requestedStorageMode !== undefined) throw new Error('只有擦除階段可選儲存模式')
    if(requestedTarget!==undefined && !['erase','deploy'].includes(action)) throw new Error('此步驟不接受磁碟選擇')
    if (action === 'erase' && !['direct','raid1'].includes(requestedStorageMode)) throw new Error('請明確選擇只擦除或擦除並建立 OS RAID1')
    const storageMode = action === 'erase' ? requestedStorageMode : this.store.get('storageMode','direct')
    if (action === 'deploy') {
      if (typeof imageId !== 'string' || !effectiveImages(this).some(i => i.id === imageId)) throw new Error('請選擇指定白名單內的作業系統映像')
      await this.refreshImages()
    }
    if (!actions[action].local) await this.refresh()
    const state = this.state()
    const disks = storageMode === 'raid1' ? this.raidRoles(state.machine.disks) : state.machine.disks
    const plan = preparePlan(action, state, this.store.get('snapshot'), disks, storageMode)
    plan.cycleNumber=this.store.cycleNumber()
    plan.nodeUuid=this.profile.nodeUuid;plan.profileHash=this.profileHash
    if(plan.refreshInventory) {
      const source=plan.retryOf?this.store.getJob(plan.retryOf):null
      const previous=source?this.store.getPlan(source.plan_id):null
      plan.restoreAvailable=this.store.get('snapshot')?.node.provision_state==='available' || previous?.restoreAvailable===true
    }
    if (plan.resumeNetworkOnly) {
      const source=this.store.getJob(plan.retryOf)
      if (!source) throw new Error('原回收工作不存在；不執行續作')
      const previous=this.store.getPlan(source.plan_id)
      const sourceJobId=previous?.resumeNetworkOnly ? previous.recycleSourceJobId : source.id
      const verified=await this.bridge.invoke('recycle-evidence',{sourceJobId})
      const proof=verified.recycleEvidence
      if (!verified.ok || verified.writesStarted!==false || proof?.sourceJobId!==sourceJobId
          || !/^[0-9a-f]{64}$/.test(proof?.receiptDigest ?? '') || proof.erasedDiskCount!==this.profile.disks.length) throw new Error('無法核對原回收擦除證據；沒有執行續作，也不會改為重擦')
      plan.recycleSourceJobId=sourceJobId;plan.recycleReceiptDigest=proof.receiptDigest
      plan.disks=plan.disks.map(d=>({...d,role:'身分核對；不覆寫'}))
      plan.effects.push(`原回收工作：${sourceJobId}；證據摘要：${proof.receiptDigest}`)
    }
    if (action === 'deploy') {
      checkRaidDeploymentTopology(storageMode,this.profile.disks,this.profile.raidTargetBindingVersion)
      const selected = state.catalog.images.find(i => i.id === imageId)
      if (!selected || state.catalog.error) throw new Error('映像已變更、未就緒或無法通過 Glance 白名單核對')
      if (storageMode === 'raid1' && !selected.raidImageReady) throw new Error(selected.raidImageReason || '此映像尚未核對 RAID 開機需求')
      plan.image = structuredClone(selected)
      plan.configDrive=this.configDriveVersion()
      if(plan.configDrive.id==='unconfigured') throw new Error('這台機器尚未建立 ConfigDrive；請在第 5 步「編輯 ConfigDrive」儲存一個版本後再準備部署')
      plan.effects.push(`選定映像：${selected.name}（${selected.id}）；SHA512：${selected.sha512}`)
      plan.effects.push(`Neutron 固定 IP 仍為 ${this.profile.ip}；ConfigDrive 使用下列選定版本，修改內容不會同步變更 Neutron。純 OS 不承諾含 GPU／DOCA 驅動。`)
      plan.effects.push(`ConfigDrive 版本：${plan.configDrive.id}；SHA256：${plan.configDrive.sha256}。修改版本後必須重新準備部署計畫。`)
    }
    if(action==='deploy' || (action==='erase' && storageMode==='raid1')) {
      plan.storageTarget=storageTarget(requestedTarget,state.machine.disks,storageMode)
      if(action==='deploy' && storageMode==='raid1') {
        const configured=this.store.get('storageReceipt')?.target ?? {kind:'raid',memberWwns:state.machine.disks.map(d=>d.wwn).sort()}
        if(JSON.stringify(configured)!==JSON.stringify(plan.storageTarget)) throw new Error('只能部署至已建立的 RAID；請先回到儲存配置選擇成員')
      }
      plan.disks=plan.disks.map(d=>({...d,role:plan.storageTarget.memberWwns.includes(d.wwn)?storageMode==='raid1'?'所選 OS RAID1 成員':'所選 OS 部署目標':action==='erase'?'不組 RAID；仍會擦除':'部署排除；不寫 OS'}))
      plan.effects.push(`明確選定 ${plan.storageTarget.kind==='raid'?'OS RAID1 成員':'OS 磁碟'}：${plan.storageTarget.memberWwns.join('、')}；執行時重新核對 WWN 與序號。`)
      if(action==='deploy'&&storageMode==='direct') plan.effects.push('若有精確吻合本節點舊磁碟的 root hint，依本次新目標解除舊 hint 並回讀；未知 hint 仍停止。')
    } else if(requestedTarget!==undefined) throw new Error('只擦除模式不接受 RAID 成員選擇')
    this.store.plan(plan)
    const { snapshotHash: ignored, ...publicPlan } = plan
    return publicPlan
  }
  async execute(value, { beforeBegin } = {}) {
    if(['burnin','burnin_finish'].includes(this.store.getPlan(value.planId)?.action))return this.executeBurnin(value)
    const action = this.store.getPlan(value.planId)?.action
    if (action === 'force_remove') throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
    if (isCustomerHoldAction(action)) {
      if (action !== 'hold_release' || this.store.getPlan(value.planId)?.origin !== 'active') throw new Error('請從跑測入口操作')
      return this.executeCustomerHold(value)
    }
    this.assertCustomerHoldWritable({onlyInconsistent:!customerHoldFenced.has(action)})
    if (!/^[0-9a-f-]{36}$/.test(value.idempotencyKey ?? '')) throw new Error('缺少操作去重識別碼')
    const prior = this.store.byIdempotency(value.idempotencyKey)
    if (prior) { if (prior.plan_id !== value.planId) throw new Error('重複識別碼不可換計畫'); return { jobId: prior.id } }
    const plan = this.store.getPlan(value.planId)
    verifyConfirmation(plan, value)
    if (value.forceOffFallback !== undefined && typeof value.forceOffFallback !== 'boolean') throw new Error('強制關機選項格式不符')
    if (value.forceOffFallback && !plan.shutdownMayBeNeeded) throw new Error('此步驟不會關機，不接受強制關機選項')
    if(plan.nodeUuid && (plan.nodeUuid!==this.profile.nodeUuid || plan.profileHash!==this.profileHash)) throw new Error('計畫屬於其他節點或設定已變更')
    if(this.profile.inventoryOnly && (!plan.nodeUuid || !['enroll','prepare','inspect','decommission'].includes(plan.action))) throw new Error('新機只能執行本節點核准的準備、盤點與退出計畫')
    if((plan.cycleNumber ?? 1)!==this.store.cycleNumber()) throw new Error('計畫屬於上一輪，請重新準備')
    if(plan.action==='deploy'||(plan.action==='erase'&&plan.storageMode==='raid1')) storageTarget(plan.storageTarget,this.state().machine.disks,plan.storageMode)
    if (plan.action === 'deploy' && (plan.storageMode ?? 'direct') !== this.store.get('storageMode','direct')) throw new Error('儲存模式已變更，請重新準備部署')
    if (!actions[plan.action].local) {
      if (!this.hardwareEnabled) throw new Error('此服務沒有啟用實機控制')
      await this.refresh()
      // Retrying a removal whose delete result was unknown: the node may be gone, so no live
      // snapshot exists; the worker only confirms absence and never deletes again.
      const confirmRemoval = plan.action === 'decommission' && !!plan.retryOf && !this.connected
      if (!confirmRemoval && (!this.connected || snapshotHash(this.store.get('snapshot')) !== plan.snapshotHash)) throw new Error('機器狀態已改變，請重新準備計畫')
    }
    if (plan.action === 'deploy') {
      checkRaidDeploymentTopology(plan.storageMode,this.profile.disks,this.profile.raidTargetBindingVersion)
      await this.refreshImages()
      const selected = this.store.get('catalog')?.images.find(i => i.id === plan.image?.id)
      if (!selected || !effectiveImages(this).some(i=>i.id===selected.id && (i.approvalSource!=='Demo 操作者核准' || i.sha512===selected.sha512)) || JSON.stringify(selected) !== JSON.stringify(plan.image)) throw new Error('選定映像或白名單已變更，請重新準備計畫')
    }
    const liveState = this.state()
    beforeBegin?.(plan, liveState)
    const stage = liveState.stages.find(s => s.id === plan.action)
    if (!stage?.enabled) throw new Error(stage?.reason || '此步驟不可執行')
    if (plan.action==='recycle' && Boolean(plan.earlyRecycle)!==Boolean(stage.earlyRecycle)) throw new Error('本輪驗收狀態已變更，請重新準備回收計畫。')
    if (plan.action==='recycle' && Boolean(plan.resumeNetworkOnly)!==Boolean(stage.networkOnly)) throw new Error('回收／網路續作模式已改變，請重新準備；不沿用舊完整回收計畫')
    if(plan.action==='deploy') {
      const frozen=plan.configDrive ?? {id:'baseline',sha256:this.profile.configDriveSha256}, active=this.configDriveVersion()
      if(frozen.id!==active.id || frozen.sha256!==active.sha256) throw new Error('ConfigDrive 版本已變更，請重新準備部署計畫')
    }
    if(plan.action==='inspect' && Boolean(plan.refreshInventory)!==Boolean(stage.refreshInventory)) throw new Error('盤點模式已變更，請重新準備')
    const id = randomUUID()
    if ((stage.retryOf ?? null) !== (plan.retryOf ?? null)) throw new Error('重試來源已變更，請重新準備')
    const begun = this.store.begin({ id, action: plan.action, title: plan.title, planId: plan.id, idem: value.idempotencyKey, retryOf:plan.retryOf })
    if (!begun.existing) void this.run(begun.id, plan, { forceOffFallback: value.forceOffFallback === true })
    return { jobId: begun.id }
  }
  async run(id, plan, options = {}) {
    this.store.status(id, 'running'); this.store.event(id, 'info', '已保存不可覆寫的操作 intent；不會自動重送。')
    if (options.forceOffFallback) this.store.event(id, 'warning', '操作者已允許：OS 未回應 ACPI 正常關機時改送強制關機。')
    if (plan.action === 'enroll') {
      this.store.set('enrolled', true); this.store.status(id, 'completed', '已建立資產紀錄並關聯既有 Ironic 節點。')
      this.store.event(id, 'success', '機器入庫完成。'); return
    }
    if (plan.action === 'erase' && this.crossCheckConductor === false) {
      this.store.event(id, 'warning', '已關閉擦除報告交叉比對（操作者設定）')
    }
    let timer
    let minted = null
    try {
      let expected = this.store.get('snapshot')
      const invalidation = plan.action === 'ready' && networkPreparationInvalidation(this.store, this.store.cycleNumber())
      if (invalidation?.partial && expected?.node.provision_state === 'available' && networkReadyAfterPartial(expected)) {
        this.store.event(id, 'info', PARTIAL_IP_RELEASE_MESSAGE)
        const repaired = await this.bridge.invoke('set_ip', { jobId: id, authorized: true, exclusiveWindow: true,
          repairReadyFrom: invalidation.jobId, expectedVifs: expected.vifs.map(vif => vif.ID) })
        if (this.stopping) return
        if (repaired?.ok !== true) {
          this.store.status(id, repaired?.jobStatus === 'failed' ? 'failed' : 'unknown', PARTIAL_IP_RELEASE_MESSAGE)
          return
        }
        await this.refresh()
        if (this.stopping) return
        const managed = { ...expected, node: { ...expected.node, provision_state: 'manageable', last_error: null } }
        expected = this.store.get('snapshot')
        if (!this.connected || snapshotHash(expected) !== snapshotHash(managed)) {
          this.store.status(id, 'failed', PARTIAL_IP_RELEASE_MESSAGE)
          return
        }
      }
      let configDriveSelection
      if(plan.action==='deploy' && plan.configDrive?.id!=='baseline' && plan.configDrive) {
        const text=readConfigDriveVersion(this.store.folder,plan.configDrive,this.profile.nodeUuid)
        configDriveSelection={id:plan.configDrive.id,sha256:plan.configDrive.sha256,dataBase64:Buffer.from(text,'utf8').toString('base64')}
      }
      minted = this._mintReportUpload(plan)
      timer = setInterval(() => { if (!this.stopping) void this.refresh() }, 15_000)
      timer.unref(); this.timers.add(timer)
      const result = await this.bridge.invoke(plan.action, { jobId: id, authorized: true, exclusiveWindow: true,
        ...(plan.retryOf ? {retryOf:plan.retryOf} : {}),
        ...(options.forceOffFallback ? { forceOffFallback: true } : {}),
        ...(plan.refreshInventory?{refreshInventory:true,restoreAvailable:plan.restoreAvailable===true}:{}),
        ...(plan.resumeNetworkOnly ? {resumeNetworkOnly:true,recycleSourceJobId:plan.recycleSourceJobId,recycleReceiptDigest:plan.recycleReceiptDigest} : {}),
        expected, inventory: this.store.get('inventory'), storageMode:plan.storageMode ?? this.store.get('storageMode','direct'),
        storageTarget:plan.storageTarget ?? ((plan.storageMode ?? this.store.get('storageMode','direct'))==='raid1'?this.store.get('storageReceipt')?.target:undefined),
        ...(configDriveSelection?{configDriveSelection}:{}),
        ...(minted?.reportUpload ? { reportUpload: minted.reportUpload } : {}),
        ...(plan.action === 'deploy' ? { imageSelection: plan.image } : {}) }, e => { if (!this.stopping) this.store.event(id,
          ['info', 'success', 'warning', 'error'].includes(e.kind) ? e.kind : 'info', this._redactTokens(e.message)) })
      if (this.stopping) return
      if (plan.action === 'deploy') this.store.set('jobWriteOutcome:' + id, {
        writesStarted: typeof result.writesStarted === 'boolean' ? result.writesStarted : null,
        writeApplied: result.writeApplied === true || result.failure?.writeApplied === true,
      })
      if (!result.ok) {
        const cleanReason = this._redactTokens(result.reason)
        const crossCheckUnavailable = cleanReason.includes('REPORT_CROSS_CHECK_UNAVAILABLE') || cleanReason.includes('REPORT_MISMATCH_SUSPECTED_FORGERY_OR_INCONSISTENCY')
        const statusSummary = crossCheckUnavailable
          ? `${cleanReason}（尚未實作 conductor SSH 讀取器，需待 HAProxy TLS 上線後才能用新 Demo 執行擦除核對）`
          : cleanReason
        const targetStatus = ['failed', 'unknown', 'completed'].includes(result.jobStatus)
          ? result.jobStatus
          : (result.writesStarted ? 'unknown' : 'failed')
        this.store.status(id, targetStatus, statusSummary)
        if (crossCheckUnavailable) {
          this.store.event(id, 'warning', '擦除報告雙來源比對未通過（REPORT_CROSS_CHECK_UNAVAILABLE）：目前未實作 conductor SSH 讀取器且維持 fail-closed，需待 HAProxy TLS 上線後才能使用新 Demo 完成擦除核對。')
        }
        if(typeof result.failure?.phase==='string' && /^(ironic|neutron|glance)(\.[a-z]+){1,6}$/.test(result.failure.phase))
          this.store.event(id,'warning','CLI 階段：'+result.failure.phase+'；'+(result.failure.writeRequested?'寫入結果需核對':'唯讀查詢失敗')+'。修正後可重新核對並建立新的重試計畫；不重送原工作。')
        this.store.event(id, 'error', result.writesStarted ? '本次操作未完成；已保留紀錄。機器停止執行後，可在此步驟重新準備新工作。' : '前置檢查停止，沒有執行硬體寫入；可重新準備。')
        return
      }
      const r = result.result
      if(plan.refreshInventory && (!inventoryFresh(r.inventory) || r.refreshInventory!==true || r.storageMode!==plan.storageMode
        || r.snapshot?.node.provision_state!==(plan.restoreAvailable?'available':'manageable')
        || r.snapshot?.node.power_state!=='power off' || (plan.restoreAvailable && !r.vif))) throw new Error('重新盤點結果不完整；不放行後續操作')
      if (plan.resumeNetworkOnly && (r.networkOnly!==true || r.storageMode!=='direct' || r.recycleSourceJobId!==plan.recycleSourceJobId
          || !r.inventory || !r.vif)) throw new Error('網路續作結果不完整；原工作保留，不自動重跑')
      if (r.inventory) {
        this.store.set('inventory', r.inventory)
        if (plan.action === 'inspect') this.store.set('inspectInventory:' + id, batchDigest(r.inventory))
      }
      if (r.eraseReport) this.store.set('eraseReport', r.eraseReport)
      if (plan.action === 'erase') {
        if (r.storageMode !== plan.storageMode || (plan.storageMode === 'raid1' && !r.raidCreated)) throw new Error('儲存配置結果不完整，不可放行部署')
        this.store.set('storageMode', plan.storageMode)
        this.store.set('storageReceipt', {configuredAt:new Date().toISOString(),mode:plan.storageMode,target:plan.storageTarget ?? null,receiptDirectory:r.receiptDirectory,syncVerified:false})
      }
      if(plan.action==='deploy') this.store.set('deployTarget',plan.storageTarget)
      if (plan.action === 'recycle') {this.store.set('storageMode','direct');this.store.set('storageReceipt',null);this.store.set('deployTarget',null)}
      if (r.snapshot) { this.store.set('snapshot', r.snapshot); this.connected = true; this.checkedAt = r.snapshot.checkedAt }
      this.store.status(id, 'completed', plan.action === 'deploy' ? 'Ironic 已 active；OS 仍須人工驗收。' : '本步驟已完成，原始 receipt 保留於 Kolla。')
      if (plan.action === 'decommission' && (r.decommissioned !== true || r.deleted !== true)) throw new Error('退出結果不完整；請更新後重新核對，不會重送刪除')
      this.store.event(id, 'success', plan.resumeNetworkOnly ? '原擦除證據已核對；本次僅完成盤點與網路續作，已回到 available。' : plan.action === 'recycle' ? '已退役、擦除並回到 available，完成一次生命週期。'
        : plan.action === 'decommission' ? '機器已退出：Ironic 節點紀錄已刪除'+(r.leftoverPorts?.length ? '；仍有 '+r.leftoverPorts.length+' 個 port 需管理員刪除：'+r.leftoverPorts.join('、') : '')+'。機器卡片將移除，歷史工作保留。' : '操作已確認完成。')
    } catch (error) {
      if (this.stopping) return
      this.store.status(id, 'unknown', this._redactTokens(error.message))
      this.store.event(id, 'error', '連線中斷或結果不明；紀錄保留。更新並確認機器閒置後，可重新準備相同步驟。')
    } finally {
      // Revoke only on a settled outcome. While the job is unknown Ironic may still be
      // running and IPA still uploading (2026-11-02: early revocation dropped every
      // erase checkpoint with 410); those tokens then lapse at their expiry.
      const settled = ['completed', 'failed'].includes(this.store.getJob(id)?.status)
      if (minted?.issuedRunIds && settled) this._revokeIssuedRuns(minted.issuedRunIds)
      if (timer) { clearInterval(timer); this.timers.delete(timer) }
      // The node no longer exists: hand over to the fleet to archive the card (closes this store).
      if (plan.action === 'decommission' && this.store.getJob(id)?.status === 'completed' && this.onNodeDeleted) this.onNodeDeleted()
      else if (!this.stopping) await this.refresh()
    }
  }
  async resumeJob(id,{beforeWorker=false}={}) {
    const jobRow = this.store.getJob(id)
    if (jobRow?.action === 'force_remove') return null // Only the dedicated readback may resolve it.
    const hold = this.store.customerHoldState()
    if (hold.inconsistent || (hold.blocked && customerHoldFenced.has(jobRow?.action))) return null
    if (jobRow?.status === 'unknown' && jobRow.action === 'hold_release') {
      const plan = this.store.getPlan(jobRow.plan_id)
      if (plan?.consumed && hold.jobId === plan.holdId) {
        this.store.finishCustomerHold(id,plan.holdId,'已放棄保留')
      }
      return this.state()
    }
    if (jobRow?.status === 'unknown' && ['hold_start','hold_restore'].includes(jobRow.action)) {
      const plan = this.store.getPlan(jobRow.plan_id)
      if (plan && typeof this.bridge.resume === 'function') await this.runCustomerHold(id,plan,{resume:true})
      return this.state()
    }
    if(jobRow?.status==='unknown'&&['burnin','burnin_finish'].includes(jobRow.action)) {
      const plan=this.store.getPlan(jobRow.plan_id)
      const confirmation=this.store.get('burninConfirmation:'+id)
      if (plan?.origin && plan.origin!=='available' && confirmation && typeof this.bridge.resume==='function') {
        await this.runBurnin(id,plan,{...confirmation,resume:!beforeWorker || this.store.get('burninDispatched:'+id)===true})
        return this.state()
      }
      const run=this.store.get('burninRun:'+id)
      if(run)this.reportStore?.revokeRun(this.profile.nodeUuid,run)
      // Generic resume-job waits for a provision state, not a burnin report.
      // Preserve ownership and offer an explicit new finish plan; never submit it.
      await this.refresh();return this.state()
    }
    // A power job is resolved by an operator readback ('check'), not by resuming its wait.
    if (!jobRow || jobRow.status !== 'unknown' || ['power','decommission','burnin','burnin_finish'].includes(jobRow.action) || typeof this.bridge?.resume !== 'function') return null
    const plan = this.store.getPlan(jobRow.plan_id) ?? { action: jobRow.action, storageMode: this.store.get('storageMode', 'direct') }
    this.store.event(id, 'info', '續等中')
    try {
      const result = await this.bridge.resume(id, e => {
        if (!this.stopping) {
          this.store.event(
            id,
            ['info', 'success', 'warning', 'error'].includes(e.kind) ? e.kind : 'info',
            this._redactTokens(e.message)
          )
        }
      })
      if (this.stopping) return null
      if (!result?.ok) {
        if (['failed', 'unknown', 'completed'].includes(result?.jobStatus)) {
          this.store.status(
            id,
            result.jobStatus,
            this._redactTokens(result.reason || (result.jobStatus === 'failed' ? 'STEP_FAILED' : 'STEP_TIMEOUT'))
          )
          if (result.jobStatus === 'failed') {
            this.store.event(id, 'error', '續跑確認步驟失敗；已保留紀錄。')
          } else if (result.jobStatus === 'unknown') {
            this.store.event(id, 'warning', '續跑結果仍為未知或逾時；保持隔離鎖，不會重送。')
          }
          return this.state()
        }
        const steps = Array.isArray(result?.steps) ? result.steps : []
        const failedStep = steps.find(s => s.outcome === 'failed')
        const timedOutOrUnknown = steps.find(s => s.outcome === 'timeout' || s.outcome === 'unknown')
        if (failedStep && !timedOutOrUnknown) {
          this.store.status(id, 'failed', this._redactTokens(failedStep.reason || result.reason || 'STEP_FAILED'))
          this.store.event(id, 'error', '續跑確認步驟失敗；已保留紀錄。')
        } else {
          const writeStarted = result?.writesStarted !== false
          this.store.status(
            id,
            writeStarted ? 'unknown' : 'failed',
            this._redactTokens(result?.reason || timedOutOrUnknown?.reason || 'STEP_TIMEOUT')
          )
          this.store.event(id, 'warning', '續跑結果仍為未知或逾時；保持隔離鎖，不會重送。')
        }
        return this.state()
      }
      const r = result.result
      if (r) {
        if (r.inventory) this.store.set('inventory', r.inventory)
        if (r.eraseReport) this.store.set('eraseReport', r.eraseReport)
        if (plan.action === 'erase' && r.storageMode === plan.storageMode && (plan.storageMode !== 'raid1' || r.raidCreated)) {
          this.store.set('storageMode', plan.storageMode)
          this.store.set('storageReceipt', {
            configuredAt: new Date().toISOString(),
            mode: plan.storageMode,
            target: plan.storageTarget ?? null,
            receiptDirectory: r.receiptDirectory,
            syncVerified: false,
          })
        }
        if (plan.action === 'deploy' && plan.storageTarget) this.store.set('deployTarget', plan.storageTarget)
        if (plan.action === 'recycle') {
          this.store.set('storageMode', 'direct')
          this.store.set('storageReceipt', null)
          this.store.set('deployTarget', null)
        }
        if (r.snapshot) {
          this.store.set('snapshot', r.snapshot)
          this.connected = true
          this.checkedAt = r.snapshot.checkedAt
        }
      }
      this.store.status(id, 'completed', plan.action === 'deploy' ? 'Ironic 已 active；OS 仍須人工驗收。' : '本步驟已完成，原始 receipt 保留於 Kolla。')
      this.store.event(id, 'success', '服務重啟後續跑確認完成。')
      return this.state()
    } catch (error) {
      if (this.stopping) return null
      this.store.status(id, 'unknown', this._redactTokens(error.message))
      this.store.event(id, 'warning', '續跑期間連線中斷或逾時；維持未知隔離狀態，不會重送。')
      return this.state()
    }
  }

  assertCustomerHoldWritable({onlyInconsistent = false} = {}) {
    const hold = this.store.customerHoldState()
    if (hold.inconsistent && onlyInconsistent) throw new Error(CUSTOMER_HOLD_INCONSISTENT)
    if (!onlyInconsistent && (hold.blocked || this.store.get('burninOpen'))) throw new Error(CUSTOMER_HOLD_REASON)
  }

  customerHoldBackup(hold) {
    const backup = hold.backup
    if (hold.inconsistent || !backup) return null
    try {
      const data = JSON.parse(backup.payload)
      if (data.node_uuid !== this.profile.nodeUuid || typeof data.vif_id !== 'string' ||
          !data.instance_info || Object.hasOwn(data.instance_info,'configdrive')) return null
      return { ...backup, data }
    } catch { return null }
  }

  customerHoldSummary(node, vifs) {
    const image = this.store.get('catalog')?.images?.find(image => image.id === node?.image_source)
      ?? effectiveImages(this)?.find(image => image.id === node?.image_source)
    const logicalDisks = node?.target_raid_config?.logical_disks
    return {
      imageName: image?.name ?? (/^[0-9a-f-]{36}$/i.test(node?.image_source ?? '') ? node.image_source : null),
      raidTarget: (Array.isArray(logicalDisks) ? logicalDisks : []).map(d => ({ raidLevel:String(d?.raid_level ?? ''), sizeGb:String(d?.size_gb ?? '') })),
      disablePowerOff: node?.disable_power_off ?? null,
      vifIds: vifs.filter(id => typeof id === 'string'),
    }
  }

  customerHoldView(hold = this.store.customerHoldState(), forBurnin = false) {
    const backup = this.customerHoldBackup(hold)
    const snapshot = this.store.get('snapshot'), n = snapshot?.node, vifs = vifIds(snapshot)
    const pending = this.store.unresolved(), burnin = this.store.get('burninOpen')
    const latestJob = this.store.jobs().find(j => forBurnin ? j.id===burnin?.jobId : isCustomerHoldAction(j.action)) ?? null
    const retry = !hold.inconsistent && latestJob?.action === (forBurnin?'burnin_finish':'hold_restore')
      && ['failed',...(forBurnin?['unknown']:[])].includes(latestJob.status) && !latestJob.retriedBy
      && this.store.getPlan(this.store.getJob(latestJob.id).plan_id)?.holdId === hold.jobId
    const retryState = retry && ['manageable','adopt failed'].includes(n?.provision_state)
    const busy = pending && !(forBurnin && pending.status==='unknown' && pending.id===burnin?.jobId)
      ? '請先核對執行中或結果不明的工作' : burnin && !forBurnin ? '請先收尾 GPU 跑測' : ''
    const age = Date.now() - Date.parse(snapshot?.checkedAt)
    const live = this.connected && age >= 0 && age <= 60_000 && n?.uuid === this.profile.nodeUuid && n.name === this.profile.nodeName
    const hardware = !this.hardwareEnabled ? '操作服務尚未啟用'
      : this.bridge?.customerHoldResumable === false ? '跑測需要可續作的本機 worker'
      : !live ? '請先更新機器狀態' : ''
    const unstable = n?.maintenance || n?.reservation || n?.target_power_state
      || (n?.target_provision_state && !(retryState && n.provision_state === 'adopt failed' && n.target_provision_state === 'active'))
    const inconsistent = hold.inconsistent ? CUSTOMER_HOLD_INCONSISTENT : ''
    const startReason = inconsistent || (hold.blocked ? '已有客戶機檢測保留' : busy || hardware
      || (this.customerHoldBatchReserved?.() ? '批次仍保留這台機器' : '')
      || (unstable || (forBurnin&&(n?.last_error || !n?.instanceInfoHash || [sha256('{}'),sha256('null')].includes(n.instanceInfoHash)))
        || n?.provision_state !== 'active' || n?.deploy_interface !== 'direct'
        || !['power on','power off'].includes(n?.power_state) || vifs.length !== 1 || !vifs[0]
        ? '需要閒置的 active／direct 節點及單一 VIF' : ''))
    const absent = '目前沒有客戶機檢測保留'
    // Ironic reports an emptied instance_info as {}; accept null as empty too.
    const emptyInfo = [sha256('{}'), sha256('null')].includes(n?.instanceInfoHash)
    const vifMatches = (vifs.length === 1 && vifs[0] === backup?.data.vif_id)
      || (forBurnin && vifs.length === 0 && n?.provision_state === 'available')
    const restoreReason = inconsistent || (!hold.blocked ? absent : busy || hardware || (!backup ? '無法核對保存的部署資料' : '')
      || (!vifMatches ? 'VIF 與保存資料不符' : '')
      || (unstable || n?.deploy_interface !== 'direct' || n?.power_state !== 'power off' || n?.automated_clean !== false
        || n?.boot_interface !== backup?.data.boot_interface
        || (!retryState && (n?.provision_state !== 'available' || !emptyInfo)) ? '需要 available／direct、關機且無部署資訊的閒置節點' : ''))
    const releaseReason = inconsistent || (!hold.blocked ? absent : busy)
    const data = backup?.data
    return {active:hold.blocked, startedAt:hold.startedAt, latestJob,
      savedSummary:data ? this.customerHoldSummary({image_source:data.instance_info.image_source,
        target_raid_config:data.target_raid_config,disable_power_off:data.disable_power_off},[data.vif_id]) : null,
      startEnabled:!startReason,startReason,restoreEnabled:!restoreReason,restoreReason,
      releaseEnabled:!releaseReason,releaseReason}
  }

  async executeCustomerHold(value) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.idempotencyKey ?? '')) throw new Error('缺少操作去重識別碼')
    const plan = this.store.getPlan(value.planId)
    // Validate even replays, while allowing the original consumed plan to be queried.
    const prior = this.store.byIdempotency(value.idempotencyKey)
    if (prior && prior.plan_id !== value.planId) throw new Error('重複識別碼不可換計畫')
    if (prior) {
      verifyConfirmation({...plan,consumed:false,expiresAt:new Date(Date.now()+1000).toISOString()},value)
      return {jobId:prior.id}
    }
    verifyConfirmation(plan,value)
    if (plan.action !== 'hold_release') await this.refresh()
    verifyConfirmation(this.store.getPlan(value.planId),value)
    const hold = this.store.customerHoldState(), view = this.customerHoldView(hold), kind = plan.action.slice('hold_'.length)
    if (plan.origin==='active') {
      await this.refresh()
      verifyConfirmation(this.store.getPlan(value.planId),value)
      const open=this.store.get('burninOpen')
      if (!this.burninView().releaseEnabled || open?.jobId!==plan.burninPreviousJobId
          || hold.backup?.sha256!==plan.holdDigest || plan.snapshotHash!==snapshotHash(this.store.get('snapshot')))
        throw new Error('目前無法放棄還原，請重新核對')
    } else if (!view[kind+'Enabled']) throw new Error(view[kind+'Reason'])
    if (plan.nodeUuid !== this.profile.nodeUuid || plan.profileHash !== this.profileHash
        || plan.cycleNumber !== this.store.cycleNumber() || plan.holdId !== (hold?.jobId ?? null)
        || (plan.action !== 'hold_release' && plan.snapshotHash !== snapshotHash(this.store.get('snapshot')))
        || (plan.action === 'hold_restore' && plan.holdDigest !== this.customerHoldBackup(hold)?.sha256)) {
      throw new Error('客戶機檢測計畫已變更，請重新準備')
    }
    const id = randomUUID()
    const begun = this.store.begin({id,action:plan.action,title:plan.title,planId:plan.id,idem:value.idempotencyKey,retryOf:plan.retryOf})
    if (!begun.existing) {
      if (plan.action === 'hold_release') this.store.finishCustomerHold(id,plan.holdId,'已放棄保留')
      else void this.runCustomerHold(id,plan,{forceOffFallback:value.forceOffFallback===true,powerOnAfter:value.powerOnAfter!==false})
    }
    return {jobId:begun.id}
  }

  async prepareBurninRelease() {
    await this.refresh()
    const view=this.burninView(), open=this.store.get('burninOpen'), hold=this.store.customerHoldState()
    if (!view.releaseEnabled) throw new Error(view.restoreReason || '目前沒有待還原的系統')
    const plan={id:randomUUID(),action:'hold_release',origin:'active',title:'放棄還原',
      nodeName:this.profile.nodeName,nodeUuid:this.profile.nodeUuid,profileHash:this.profileHash,
      cycleNumber:this.store.cycleNumber(),expiresAt:new Date(Date.now()+120_000).toISOString(),
      confirmation:'',destructive:false,disks:[],effects:['放棄還原後，後續操作可能擦除磁碟。'],
      holdId:hold.jobId,holdDigest:hold.backup.sha256,burninPreviousJobId:open.jobId,
      snapshotHash:snapshotHash(this.store.get('snapshot'))}
    this.store.plan(plan)
    const {holdId,holdDigest,snapshotHash:ignored,...publicPlan}=plan
    return publicPlan
  }

  async runCustomerHold(id, plan, {resume = false, forceOffFallback = false, powerOnAfter = true} = {}) {
    let dispatched = resume
    let hold = this.store.customerHoldState()
    const holdId = plan.action === 'hold_start' ? id : plan.holdId
    try {
      if (hold.inconsistent || hold.jobId !== holdId) throw new Error('CUSTOMER_HOLD_RECORD_INCONSISTENT')
      if (!resume) this.store.status(id,'running')
      let backup = this.customerHoldBackup(hold)
      const expected = this.store.get('snapshot')
      if (plan.action === 'hold_start' && !resume) {
        const capture = await this.bridge.invoke('hold_capture',{expected})
        if (this.stopping) return
        if (!capture?.ok || typeof capture.backup?.payload !== 'string' || sha256(capture.backup.payload) !== capture.backup.sha256)
          throw new Error('CUSTOMER_HOLD_CAPTURE_FAILED')
        this.store.saveCustomerHoldBackup(id,capture.backup)
        hold = this.store.customerHoldState()
        backup = this.customerHoldBackup(hold)
        if (backup?.payload !== capture.backup.payload || backup.sha256 !== capture.backup.sha256)
          throw new Error('CUSTOMER_HOLD_BACKUP_INVALID')
      }
      if (!backup || (plan.action === 'hold_restore' && backup.sha256 !== plan.holdDigest))
        throw new Error('CUSTOMER_HOLD_BACKUP_INVALID')
      const sealed = {payload:backup.payload,sha256:backup.sha256}
      const emit = e => { if (!this.stopping) this.store.event(id,e.kind ?? 'info',this._redactTokens(e.message)) }
      dispatched = true
      const response = resume ? await this.bridge.resume(id,emit,{holdBackup:sealed})
        : await this.bridge.invoke(plan.action,{jobId:id,authorized:true,exclusiveWindow:true,expected,
          holdId,holdBackup:sealed,forceOffFallback,powerOnAfter,...(plan.retryOf ? {retryOf:plan.retryOf} : {})},emit)
      if (this.stopping) return
      if (!response?.ok) {
        const failed = response?.jobStatus === 'failed' || (!resume && !response?.jobStatus && response?.writesStarted === false)
        this.store.status(id,failed ? 'failed' : 'unknown',
          /^[A-Z0-9_]+$/.test(response?.reason ?? '') ? response.reason : 'CUSTOMER_HOLD_RESULT_UNCERTAIN')
        return
      }
      const result = response.result
      if (result?.customerHold !== backup.sha256 || result.snapshot?.node?.uuid !== this.profile.nodeUuid
          || result.snapshot.node.provision_state !== (plan.action === 'hold_start' ? 'available' : 'active'))
        throw new Error('CUSTOMER_HOLD_READBACK_INVALID')
      const current = this.store.customerHoldState()
      if (current.inconsistent || current.jobId !== holdId || current.backup?.sha256 !== backup.sha256)
        throw new Error('CUSTOMER_HOLD_RECORD_INCONSISTENT')
      this.store.set('snapshot',result.snapshot)
      this.checkedAt = result.snapshot.checkedAt; this.connected = true
      if (plan.action === 'hold_restore') this.store.finishCustomerHold(id,holdId,'已還原客戶系統')
      else this.store.status(id,'completed','已保留客戶系統，可進行跑測')
    } catch (error) {
      if (!this.stopping) this.store.status(id,dispatched ? 'unknown' : 'failed',
        /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'CUSTOMER_HOLD_RESULT_UNCERTAIN')
    }
  }

  burninView() {
    const snapshot=this.store.get('snapshot'),jobs=this.store.jobs(),pending=this.store.unresolved()
    const open=this.store.get('burninOpen'),image=this.burninImage??this.profile.burninImage??null
    const live=this.connected&&this.checkedAt&&Date.now()-Date.parse(this.checkedAt)<=60000
    const node=snapshot?.node, origin=node?.provision_state
    const hold=this.store.customerHoldState()
    const inventory=this.store.get('inventory')??this.store.get('lastInventory')
    const common=!this.hardwareEnabled?'尚未啟用硬體操作':!live?'請先更新機器狀態':!this.reportStore?'尚未設定報告接收服務'
      :!image?'尚未設定跑測映像':hold.inconsistent?CUSTOMER_HOLD_INCONSISTENT:open||hold.blocked?CUSTOMER_HOLD_REASON
      :pending?'請先完成執行中或結果未知的工作':this.customerHoldBatchReserved?.()?'批次仍保留這台機器':''
    let reason=common
    if (!reason && origin==='active') {
      reason=!inventory?.report?'請先完成硬體盤點':this.customerHoldView(hold,true).startReason
    } else if (!reason && origin==='manageable') {
      reason=!inventory?.report?'請先完成硬體盤點':this.bridge?.customerHoldResumable===false?'跑測需要可續作的本機 worker'
        :node.maintenance||node.reservation||node.target_provision_state||node.target_power_state||node.last_error
          ||node.instance_uuid||node.allocation_uuid||node.power_state!=='power off'||node.deploy_interface!=='direct'
          ||![sha256('{}'),sha256('null')].includes(node.instanceInfoHash)||vifIds(snapshot).length>1
          ?'需要閒置、非維護、關機且無部署資訊的 manageable 節點':''
    } else if (!reason) {
      reason=!['available','manageable'].includes(origin)?'目前的佈建狀態無法開始跑測：'+(origin??'未知')
        :origin==='available'&&(this.requireBurninInventory||this.profile.inventoryOnly)&&!inventory?.report?'請先完成硬體盤點'
          :burninEligibility({snapshot,image,inventoryOnly:this.profile.inventoryOnly})
    }
    const job=jobs.find(j=>['burnin','burnin_finish'].includes(j.action)&&['queued','running'].includes(j.status))
    const recovery=open?.origin==='active' && !!open.cleanupDone
    const restorePending=!!recovery && ['failed','unknown'].includes(this.store.getJob(open.jobId)?.status)
    const restoreReason=hold.inconsistent?CUSTOMER_HOLD_INCONSISTENT:restorePending?(open.restoreReason || '原系統尚未還原，請核對後再試'):''
    const canFinish=!!open&&!hold.inconsistent&&this.hardwareEnabled&&live&&!jobs.some(j=>['queued','running'].includes(j.status))&&(!pending||pending.id===open.jobId)
    const restoreBlocked=open?.origin==='active'&&!this.customerHoldBackup(hold)?'無法核對原系統資料'
      :recovery?this.customerHoldView(hold,true).restoreReason:''
    const finishEnabled=canFinish&&!restoreBlocked
    const releaseEnabled=!!(restorePending&&canFinish&&this.customerHoldBackup(hold)
      && ['manageable','adopt failed','available'].includes(origin) && node.power_state==='power off'
      && !node.maintenance && !node.reservation && !node.target_power_state
      && (!node.target_provision_state || (origin==='adopt failed' && node.target_provision_state==='active')))
    return {configured:!!image,image:image?{name:image.name,version:image.version}:null,enabled:!reason,reason,
      origin:open?(open.origin??'available'):null,startMode:reason?null:origin,restorePending,restoreReason,releaseEnabled,
      finishPending:!!open,finishEnabled,
      finishReason:finishEnabled?'':restoreBlocked||(!open?'沒有待收尾的跑測':!this.hardwareEnabled?'尚未啟用硬體操作':!live?'請先更新機器狀態（1 分鐘內）再結束跑測':'請等待其他工作停止後再結束跑測'),running:job?{jobId:job.id,level:open?.level??2,checkpoint:open?.checkpoint??null,startedAt:job.createdAt,deadlineAt:open?.deadlineAt??job.createdAt}:null,
      latest:this.burninSummaryForDisplay(this.store.get('burninLatest')),
      history:this.store.get('burninHistory',[]).map(summary=>this.burninSummaryForDisplay(summary))}
  }
  burninSummaryForDisplay(summary, report) {
    if(!summary?.skipped?.some(item=>item.reason===undefined))return summary
    report ??= this.store.get('burninReport:'+summary.jobId)
    const reasons=new Map()
    for(const {test,gpu_index,status} of report?.diag?.results??[]) {
      if(status!=='skip'&&status!=='not_supported')continue
      const key=JSON.stringify([test,gpu_index])
      if(!reasons.has(key))reasons.set(key,[])
      reasons.get(key).push(status)
    }
    return {...summary,skipped:summary.skipped.map(item=>({...item,
      reason:item.reason??reasons.get(JSON.stringify([item.test,item.gpu_index]))?.shift()??null}))}
  }
  async prepareBurnin(action,level=2) {
    await this.refresh()
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    const view=this.burninView(),open=this.store.get('burninOpen')
    if(!(action==='burnin'?view.enabled:view.finishEnabled))throw new Error(action==='burnin'?view.reason:view.finishReason)
    if(!Object.hasOwn(BURNIN_DEADLINES,level)||typeof level!=='number')throw new Error('跑測等級必須為 0 至 4')
    const image=action==='burnin_finish'?open?.image??this.burninImage??this.profile.burninImage:this.burninImage??this.profile.burninImage
    const origin=action==='burnin'?view.startMode:view.origin
    const hold=action==='burnin_finish'&&origin==='active'?this.store.customerHoldState():null
    const effects=origin==='active'?[action==='burnin'?'這台有系統在運作：跑測前會正常關機，結束跑測後還原並回到原系統；不擦除磁碟。':'結束跑測並還原原系統，依你的選擇開機或保持關機。']
      :origin==='manageable'?[action==='burnin'?'準備固定 IP 與開機網路後開始跑測；不擦除磁碟。':'結束跑測並回到可管理狀態，維持網路設定。']
      :['以記憶體中的跑測映像啟動；收尾返回可部署狀態，不安裝 OS、不擦除磁碟。']
    const plan={id:randomUUID(),action,title:action==='burnin'?'GPU 跑測':'結束 GPU 跑測',nodeName:this.profile.nodeName,level:open?.level??level,
      confirmation:'CONFIRM '+action+' '+this.profile.nodeName,destructive:false,disks:[],effects,origin,
      expiresAt:new Date(Date.now()+300000).toISOString(),cycleNumber:this.store.cycleNumber(),nodeUuid:this.profile.nodeUuid,profileHash:this.profileHash,
      snapshotHash:snapshotHash(this.store.get('snapshot')),image:structuredClone(image),
      burninSourceJobId:open?.sourceJobId??open?.jobId??null,burninPreviousJobId:open?.jobId??null,burninRunId:open?.runId??null,
      holdId:hold?.jobId??null,holdDigest:hold?.backup?.sha256??null,restoreOnly:!!open?.cleanupDone}
    this.store.plan(plan)
    const {snapshotHash:ignored,image:privateImage,holdId,holdDigest,restoreOnly,...publicPlan}=plan
    return {...publicPlan,image:{name:image.name,version:image.version}}
  }
  async executeBurnin(value) {
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    if(!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.idempotencyKey??''))throw new Error('工作識別碼格式錯誤')
    const prior=this.store.byIdempotency(value.idempotencyKey)
    if(prior){
      if(prior.plan_id!==value.planId)throw new Error('工作識別碼已用於其他計畫')
      verifyConfirmation({...this.store.getPlan(value.planId),consumed:false,expiresAt:new Date(Date.now()+1000).toISOString()},value)
      return {jobId:prior.id}
    }
    const plan=this.store.getPlan(value.planId);verifyConfirmation(plan,value)
    await this.refresh();const view=this.burninView()
    verifyConfirmation(this.store.getPlan(value.planId),value)
    const open=this.store.get('burninOpen'), hold=this.store.customerHoldState()
    if (plan.origin!==(plan.action==='burnin'?view.startMode:view.origin)
        || (plan.action==='burnin_finish' && (open?.jobId!==plan.burninPreviousJobId || open?.runId!==plan.burninRunId
          || !!open.cleanupDone!==plan.restoreOnly || (plan.origin==='active' &&
            (hold.jobId!==plan.holdId || !plan.holdDigest || plan.holdDigest!==this.customerHoldBackup(hold)?.sha256)))))
      throw new Error('跑測計畫或原系統資料已變更，請重新準備')
    if(plan.nodeUuid!==this.profile.nodeUuid||plan.profileHash!==this.profileHash||plan.snapshotHash!==snapshotHash(this.store.get('snapshot'))
      || JSON.stringify(plan.image)!==JSON.stringify(plan.action==='burnin_finish'?this.store.get('burninOpen')?.image??this.burninImage??this.profile.burninImage:this.burninImage??this.profile.burninImage))throw new Error('機器或映像設定已變更，請重新準備')
    if(!(plan.action==='burnin'?view.enabled:view.finishEnabled))throw new Error('目前狀態不允許執行跑測工具')
    const options={forceOffFallback:value.forceOffFallback===true,powerOnAfter:value.powerOnAfter!==false}
    const job=this.store.begin({id:randomUUID(),action:plan.action,title:plan.title,planId:plan.id,idem:value.idempotencyKey,
      ...(['active','manageable'].includes(plan.origin)?{burninConfirmation:{...options,expected:this.store.get('snapshot')}}:{})})
    if(!job.existing)void this.runBurnin(job.id,plan,options)
    return {jobId:job.id}
  }
  async runBurnin(id,plan,{resume=false,expected:admittedSnapshot,forceOffFallback=false,powerOnAfter=true}={}) {
    this.store.status(id,'running')
    const start=plan.action==='burnin', composite=plan.origin==='active'||plan.origin==='manageable'
    let runId=plan.burninRunId,dispatched=resume, captureStarted=false, sealed
    const minted=[]
    try {
      let reportUpload
      const inventory=this.store.get('inventory')??this.store.get('lastInventory')
      let inventoryAt=inventory?.report?.captured_at??null
      if(start) {
        const open=this.store.get('burninOpen')
        runId=resume?open?.runId:randomUUID()
        const uploadRunId=resume?randomUUID():runId
        const endpoint=this.reportEndpoint.replace(/\/+$/,'')
        const url=new URL(endpoint);if(!['http:','https:'].includes(url.protocol)||url.pathname!=='/'||url.username||url.password||url.search||url.hash)throw new Error('報告接收網址格式錯誤')
        if(resume) inventoryAt=open.inventoryAt
        const {token}=this.reportStore.issue({node:this.profile.nodeUuid,run:uploadRunId,kind:'burnin',
          ttlMs:(BURNIN_DEADLINES[plan.level]+(composite?3600:1800))*1000})
        this.activeRuns.set(uploadRunId,token);minted.push(uploadRunId)
        reportUpload={endpoint,...(this.reportCaSha256?{ca_sha256:this.reportCaSha256}:{}),runs:{burnin:{runId:uploadRunId,tokens:{burnin:token}}}}
        this.store.set('burninOpen',resume?{...open,uploadRuns:[...(open.uploadRuns??[runId]),uploadRunId]}
          :{jobId:id,runId,origin:plan.origin,sourceJobId:id,level:plan.level,image:plan.image,inventoryAt,deadlineAt:new Date(Date.now()+BURNIN_DEADLINES[plan.level]*1000).toISOString()})
      } else {
        const open=this.store.get('burninOpen')
        // Finish may reread the original report after a newer inventory was collected.
        inventoryAt=open?.inventoryAt??this.store.get('burninHistory',[]).find(summary=>
          this.store.get('burninRun:'+summary.jobId)===runId&&this.store.getJob(summary.jobId)?.action==='burnin')?.inventoryAt??null
        this.store.set('burninOpen',{...open,jobId:id})
      }
      this.store.set('burninRun:'+id,runId)
      const expected=admittedSnapshot??this.store.get('snapshot')
      if(plan.origin==='active') {
        let hold=this.store.customerHoldState()
        const holdId=start?id:plan.holdId
        if(hold.inconsistent||hold.jobId!==holdId)throw new Error('CUSTOMER_HOLD_RECORD_INCONSISTENT')
        if(start&&!resume&&!this.customerHoldBackup(hold)) {
          captureStarted=true
          const capture=await this.bridge.invoke('hold_capture',{expected})
          if(this.stopping)return
          if(!capture?.ok || typeof capture.backup?.payload!=='string' || sha256(capture.backup.payload)!==capture.backup.sha256)
            throw new Error('CUSTOMER_HOLD_CAPTURE_FAILED')
          this.store.saveCustomerHoldBackup(id,capture.backup)
          hold=this.store.customerHoldState()
        }
        const backup=this.customerHoldBackup(hold)
        if(!backup||(!start&&backup.sha256!==plan.holdDigest))throw new Error('CUSTOMER_HOLD_BACKUP_INVALID')
        sealed={payload:backup.payload,sha256:backup.sha256}
      }
      // DCGM covers NVIDIA adapters, not the BMC's display controller.
      const gpus=(inventory?.report?.gpus?.devices??[]).filter(g=>String(g.vendor_id??'').replace(/^0x/,'').toLowerCase()==='10de')
      const emit=e=>{
        if(this.stopping)return
        this.store.event(id,e.kind??'info',this._redactTokens(e.message))
        const open=this.store.get('burninOpen')
        if(open?.jobId===id&&String(e.message).startsWith('GPU 跑測：'))this.store.set('burninOpen',{...open,checkpoint:String(e.message).slice('GPU 跑測：'.length)})
      }
      const options={...(sealed?{holdBackup:sealed}:{}),...(reportUpload?{reportUpload}:{}),burninAction:plan.action}
      if(composite)this.store.set('burninDispatched:'+id,true)
      dispatched=true
      const result=resume?await this.bridge.resume(id,emit,options):await this.bridge.invoke(plan.action,{jobId:id,authorized:true,exclusiveWindow:true,level:plan.level,
        burninImage:plan.image,reportUpload,burninSourceJobId:plan.burninSourceJobId,burninRunId:runId,
        ...(composite?{origin:plan.origin,restoreOnly:plan.restoreOnly,previousJobId:plan.burninPreviousJobId,
          ...(sealed?{holdId:start?id:plan.holdId,holdBackup:sealed,forceOffFallback,powerOnAfter}:{} )}:{}),
        expected,expected_gpus:gpus.map(g=>{const d=gpuDetail(g);return {pci_bus_id:d.pciBdf,serial:d.serial,name:d.model}})},emit)
      if(this.stopping)return
      const open=this.store.get('burninOpen')
      const actualRun=result.burninRunId??runId
      if(actualRun!==runId && !open?.uploadRuns?.includes(actualRun))throw new Error('BURNIN_REPORT_BINDING_MISMATCH')
      runId=actualRun
      this.store.set('burninRun:'+id,runId)
      if(open) this.store.set('burninOpen',{...open,runId,
        cleanupDone:!!(open.cleanupDone||result.cleanupDone),restoreReason:result.cleanupDone&&!result.ok?this._redactTokens(result.reason):open.restoreReason})
      if(!result.ok){
        // Release only on an explicit "no write started": a bridge failure without the field may have
        // reached Ironic, so ownership is kept until finish or restart reconciliation (T20 low 2, kept by design).
        if(start&&!resume&&result.writesStarted===false&&result.outcome!=='unknown'&&result.jobStatus!=='unknown') {
          if(plan.origin==='active'){this.store.cancelUnstartedBurninHold(id);return}
          this.store.set('burninOpen',null)
        }
        this.store.status(id,result.outcome==='failed'?'failed':'unknown',this._redactTokens(result.reason));return
      }
      const r=result.result.burnin,verdict=(plan.level===0?null:r.verdict)??{verdict:'incomplete',reasons:[],gpus:[],skipped:[]}
      const summary=this.burninSummaryForDisplay({...verdict,jobId:id,level:plan.level,startedAt:this.store.getJob(id).created_at,finishedAt:new Date().toISOString(),
        inventoryAt,image:{name:plan.image.name,version:plan.image.version},reportAvailable:!!r.report},r.report)
      this.store.set('burninReport:'+id,r.report);this.store.set('burninLatest',summary)
      this.store.set('burninHistory',[summary,...this.store.get('burninHistory',[])])
      const manualReady=start&&plan.level===0, keepOpen=start&&(manualReady||composite)
      const message=plan.level===0?(manualReady?(r.report?.checkpoint==='failed'?'手動模式環境回報失敗，機器保留開機；請檢查後收尾':'手動模式已就緒，請到 KVM 主控台操作；完成後請收尾'):'手動模式已收尾，無自動判定'):keepOpen?'跑測已回報，請結束跑測':'跑測已收尾：'+summary.verdict
      if(!start&&plan.origin==='active') {
        const snap=result.result.snapshot
        if(result.result.customerHold!==sealed.sha256 || snap?.node?.uuid!==this.profile.nodeUuid
            || snap.node.provision_state!=='active')throw new Error('CUSTOMER_HOLD_READBACK_INVALID')
        this.store.finishCustomerHold(id,plan.holdId,message)
      } else {
        if(!keepOpen)this.store.set('burninOpen',null)
        this.store.status(id,'completed',message)
      }
    }catch{
      if(!this.stopping) {
        if(!dispatched&&start&&plan.origin==='active'&&!captureStarted&&!this.store.customerHoldState().inconsistent)
          this.store.cancelUnstartedBurninHold(id)
        else {
          if(!dispatched&&start&&plan.origin!=='active')this.store.set('burninOpen',null)
          this.store.status(id,dispatched?'unknown':'failed',dispatched?'跑測結果未知；核對狀態後可準備收尾':'跑測啟動前設定檢查失敗；未送出硬體操作')
        }
      }
    }
    finally{
      if(!this.stopping&&runId){
        const open=this.store.get('burninOpen')
        try{for(const run of new Set([runId,...minted,...(open?.uploadRuns??[])]))this.reportStore?.revokeRun(this.profile.nodeUuid,run)}catch{
          this.store.status(id,'unknown','報告憑證撤銷未確認；請核對報告服務')
          this.store.set('burninOpen',this.store.get('burninOpen')??{jobId:id,runId,level:plan.level,image:plan.image})
        }finally{for(const run of [runId,...minted])this.activeRuns.delete(run)}
      }
      if(!this.stopping)await this.refresh()
    }
  }
  burninReport(jobId) {
    const job=this.store.getJob(jobId);if(!job||!['burnin','burnin_finish'].includes(job.action))return null
    const saved=this.store.get('burninReport:'+jobId),run=this.store.get('burninRun:'+jobId)
    if(saved)return saved
    if(!run)return null
    try{return this.reportStore?.read(this.profile.nodeUuid,run,'burnin')?.report??null}catch{return null}
  }
  // KVM power control. Runs as an ordinary job (intent receipt, exclusive lock,
  // never resent). An unknown power result is resolved only by a newly confirmed
  // power job ('check' reads back without writing), never automatically.
  powerView(snapshot, live, pending, running) {
    const n = snapshot?.node
    const view = { enabled: false, reason: '', powerState: n?.power_state ?? null, targets: [], retryOf: null, disablePowerOff: Boolean(n?.disable_power_off) }
    if (!this.hardwareEnabled) { view.reason = '操作服務尚未啟用，請聯絡管理員。'; return view }
    if (!live || !n) { view.reason = '尚未取得目前電源狀態，請先更新。'; return view }
    if (running) { view.reason = '目前已有工作執行中；完成後才能操作電源。'; return view }
    if (pending) {
      if (pending.action !== 'power') { view.reason = '請先處理結果未知的步驟，再操作電源。'; return view }
      view.retryOf = pending.id
    }
    if (n.target_power_state || n.reservation) { view.reason = 'Ironic 正在變更此節點電源或鎖定中，請稍後更新。'; return view }
    view.targets = ['check']
    const settled = !n.target_provision_state || (n.provision_state === 'clean failed' && n.target_provision_state === 'manageable') || (n.provision_state === 'deploy failed' && n.target_provision_state === 'active')
    if (!POWER_PROVISION_STATES.includes(n.provision_state) || !settled) {
      view.enabled = Boolean(view.retryOf); view.targets = view.retryOf ? ['check'] : []
      view.reason = `目前 Ironic 狀態為 ${n.provision_state}${n.target_provision_state ? '→' + n.target_provision_state : ''}，流程進行中不能操作電源。`
      return view
    }
    if (n.power_state === 'power off') view.targets.push('on')
    else if (n.power_state === 'power on') view.targets.push('soft-reboot', 'reboot', 'soft-off', 'off')
    if (!view.retryOf) view.targets = view.targets.filter(t => t !== 'check')
    view.enabled = view.targets.length > 0
    if (n.power_state === 'power on' && n.disable_power_off) view.reason = '此節點已啟用 disable_power_off（部署時設定）；關機時會暫時解除，完成後恢復。'
    return view
  }
  async power(value) {
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    if (!value || Object.keys(value).some(k => !['target', 'expectedPowerState', 'confirmed', 'idempotencyKey'].includes(k))) throw new Error('電源操作欄位不符')
    if (!/^[0-9a-f-]{36}$/.test(value.idempotencyKey ?? '')) throw new Error('缺少操作去重識別碼')
    const prior = this.store.byIdempotency(value.idempotencyKey)
    if (prior) return { jobId: prior.id }
    if (!Object.hasOwn(POWER_TITLES, value.target) || value.confirmed !== true) throw new Error('請確認電源操作')
    if (!this.hardwareEnabled) throw new Error('此服務沒有啟用實機控制')
    await this.refresh()
    const snapshot = this.store.get('snapshot'), pending = this.store.unresolved()
    const view = this.powerView(snapshot, this.connected, pending?.status === 'unknown' ? pending : null, pending && pending.status !== 'unknown')
    if (!view.targets.includes(value.target)) throw new Error(view.reason || '目前電源狀態不允許此操作；請更新後重新選擇')
    if (value.expectedPowerState !== view.powerState) throw new Error('電源狀態已改變，請重新確認')
    const plan = { id: randomUUID(), action: 'power', title: POWER_TITLES[value.target], powerTarget: value.target, cycleNumber: this.store.cycleNumber(),
      nodeUuid: this.profile.nodeUuid, profileHash: this.profileHash, snapshotHash: snapshotHash(snapshot), ...(view.retryOf ? { retryOf: view.retryOf } : {}) }
    this.store.plan(plan)
    const begun = this.store.begin({ id: randomUUID(), action: 'power', title: plan.title, planId: plan.id, idem: value.idempotencyKey, retryOf: plan.retryOf })
    if (!begun.existing) void this.runPower(begun.id, plan, snapshot)
    return { jobId: begun.id }
  }
  async runPower(id, plan, expected) {
    this.store.status(id, 'running'); this.store.event(id, 'info', '已保存電源操作 intent；不會自動重送。')
    let timer
    try {
      timer = setInterval(() => { if (!this.stopping) void this.refresh() }, 15_000)
      timer.unref(); this.timers.add(timer)
      const result = await this.bridge.invoke('power', { jobId: id, authorized: true, exclusiveWindow: true, expected, powerTarget: plan.powerTarget,
        ...(plan.retryOf ? { retryOf: plan.retryOf } : {}) }, e => { if (!this.stopping) this.store.event(id,
        ['info', 'success', 'warning', 'error'].includes(e.kind) ? e.kind : 'info', this._redactTokens(e.message)) })
      if (this.stopping) return
      if (!result.ok) {
        const status = ['failed', 'unknown'].includes(result.jobStatus) ? result.jobStatus : (result.writesStarted ? 'unknown' : 'failed')
        this.store.status(id, status, this._redactTokens(String(result.reason ?? '')))
        if (typeof result.failure?.phase === 'string' && /^(ironic|neutron|glance)(\.[a-z]+){1,6}$/.test(result.failure.phase))
          this.store.event(id, 'warning', 'CLI 階段：' + result.failure.phase + '；' + (result.failure.writeRequested ? '寫入結果需核對' : '唯讀查詢失敗') + '。')
        this.store.event(id, 'error', result.writesStarted
          ? '電源指令已送出但結果未確認；請在 KVM 分頁按「核對電源狀態」或重新選擇電源操作。'
          : '前置檢查停止，沒有送出電源指令；請更新狀態後重新選擇。')
        return
      }
      if (result.result?.snapshot) { this.store.set('snapshot', result.result.snapshot); this.connected = true; this.checkedAt = result.result.snapshot.checkedAt }
      this.store.status(id, 'completed', `電源狀態：${result.result?.power?.powerState ?? '已回讀'}`)
    } catch (error) {
      if (this.stopping) return
      this.store.status(id, 'unknown', this._redactTokens(error.message))
      this.store.event(id, 'error', '連線中斷或結果不明；請在 KVM 分頁核對電源狀態，不會自動重送。')
    } finally {
      if (timer) { clearInterval(timer); this.timers.delete(timer) }
      if (!this.stopping) await this.refresh()
    }
  }
  shutdown() { this.stopping = true; for (const timer of this.timers) clearInterval(timer); this.timers.clear(); this.bridge.close?.() }
  configDriveVersion() {return this.store.get('configDrive') ?? (this.profile.registeredNode||this.profile.inventoryOnly?{id:'unconfigured',sha256:''}:{id:'baseline',sha256:this.profile.configDriveSha256})}
  // Saved content is immutable (0600); the active version is used by the next deploy plan.
  // Older single-version stores list just their active version.
  configDriveVersions() {
    const list=this.store.get('configDriveVersions'), active=this.store.get('configDrive')
    if(Array.isArray(list)) return list
    return active && !['baseline','unconfigured'].includes(active.id) ? [active] : []
  }
  async readConfigDrive(value={}) {
    if(!value || Object.keys(value).some(k=>k!=='versionId')) throw new Error('不接受任意 ConfigDrive 路徑或目標')
    const active=this.configDriveVersion()
    let version=active
    if(value.versionId!==undefined && value.versionId!==active.id) {
      version=this.configDriveVersions().find(v=>v.id===value.versionId)
      if(!version) throw new Error('找不到指定的 ConfigDrive 版本')
    }
    if(version.id==='unconfigured') {
      // Generated draft only; nothing is deployable until the operator fills the login and saves.
      const text=defaultConfigDrive(this.profile,this.configDriveNetwork?.())
      validateConfigDrive(text,this.profile.nodeUuid)
      return {version,text}
    }
    let text
    if(version.id==='baseline') {
      const result=await this.bridge.invoke('configdrive-read')
      if(!result.ok || result.writesStarted!==false) throw new Error('無法讀取原始 ConfigDrive；沒有修改設定')
      text=result.configDrive?.text
    } else text=readConfigDriveVersion(this.store.folder,version,this.profile.nodeUuid)
    const checked=validateConfigDrive(text,this.profile.nodeUuid)
    if(checked.sha256!==version.sha256) throw new Error('ConfigDrive 版本已變更，請重新讀取')
    return {version,text}
  }
  saveConfigDrive(value) {
    this.assertCustomerHoldWritable()
    if(!value || Object.keys(value).some(k=>!['text','expectedVersionId','label'].includes(k)) || value.expectedVersionId!==this.configDriveVersion().id) throw new Error('ConfigDrive 版本已變更，請重新讀取，不覆寫別人的修改')
    const label=configDriveLabel(value.label)
    const versions=this.configDriveVersions()
    if(versions.length>=CONFIGDRIVE_MAX_VERSIONS) throw new Error(`ConfigDrive 最多保存 ${CONFIGDRIVE_MAX_VERSIONS} 個版本`)
    const version={...saveConfigDriveVersion(this.store.folder,value.text,this.profile.nodeUuid),...(label?{label}:{})}
    const savedVersions=[...versions,version]
    this.store.set('configDriveVersions',savedVersions)
    this.store.set('configDrive',version)
    this.pruneConfigDriveVersions(version.id,savedVersions)
    return this.state()
  }
  pruneConfigDriveVersions(activeId,versions) {
    this.configDrivePruneWarning=undefined
    const removed=new Set()
    let failures=0
    for(const version of versions) {
      if(version.id===activeId || typeof version.label!=='string' || !version.label.startsWith('batch:')) continue
      try {
        deleteConfigDriveVersion(this.store.folder,version.id)
        removed.add(version.id)
      } catch { failures++ }
    }
    if(removed.size) {
      try { this.store.set('configDriveVersions',versions.filter(v=>!removed.has(v.id))) }
      catch { failures+=removed.size }
    }
    if(failures) this.configDrivePruneWarning=`未能清理 ${failures} 個舊的批次 ConfigDrive 版本。`
  }
  // Renames a saved version; content, id and SHA-256 never change, so plans stay valid.
  renameConfigDrive(value) {
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    if(!value || Object.keys(value).some(k=>!['versionId','label'].includes(k)) || typeof value.versionId!=='string') throw new Error('ConfigDrive 改名欄位不符')
    const label=configDriveLabel(value.label??'')
    const versions=this.configDriveVersions()
    if(!versions.some(v=>v.id===value.versionId)) throw new Error('找不到指定的 ConfigDrive 版本')
    const named=v=>{const {label:_old,...rest}=v;return v.id===value.versionId?(label?{...rest,label}:rest):v}
    this.store.set('configDriveVersions',versions.map(named))
    const active=this.store.get('configDrive')
    if(active?.id===value.versionId) this.store.set('configDrive',named(active))
    return this.state()
  }
  // Deletes a saved version that is not the one used for deploy (switch first).
  deleteConfigDrive(value) {
    this.assertCustomerHoldWritable()
    if(!value || Object.keys(value).some(k=>!['versionId','expectedVersionId'].includes(k)) || typeof value.versionId!=='string') throw new Error('ConfigDrive 刪除欄位不符')
    if(value.expectedVersionId!==this.configDriveVersion().id) throw new Error('ConfigDrive 版本已變更，請重新讀取')
    if(value.versionId===this.configDriveVersion().id) throw new Error('不能刪除部署使用中的版本；請先改用其他版本')
    const versions=this.configDriveVersions()
    if(!versions.some(v=>v.id===value.versionId)) throw new Error('找不到指定的 ConfigDrive 版本')
    this.store.set('configDriveVersions',versions.filter(v=>v.id!==value.versionId))
    deleteConfigDriveVersion(this.store.folder,value.versionId)
    return this.state()
  }
  // Switches which saved version the next deploy uses; the content is re-verified first.
  activateConfigDrive(value) {
    this.assertCustomerHoldWritable()
    if(!value || Object.keys(value).some(k=>!['versionId','expectedVersionId'].includes(k))) throw new Error('ConfigDrive 版本切換欄位不符')
    if(value.expectedVersionId!==this.configDriveVersion().id) throw new Error('ConfigDrive 版本已變更，請重新讀取')
    const versions=this.configDriveVersions()
    const version=versions.find(v=>v.id===value.versionId)
    if(!version) throw new Error('找不到指定的 ConfigDrive 版本')
    readConfigDriveVersion(this.store.folder,version,this.profile.nodeUuid)
    if(version.id!==value.expectedVersionId) {
      this.store.set('configDrive',version)
      this.pruneConfigDriveVersions(version.id,versions)
    }
    return this.state()
  }
  startCycle(value) {
    this.assertCustomerHoldWritable()
    if(!value || Object.keys(value).some(k=>!['expectedCycleNumber','confirmed'].includes(k)) || value.confirmed!==true
      || !Number.isSafeInteger(value.expectedCycleNumber)) throw new Error('請確認開始新一輪生命週期')
    this.store.startCycle(value.expectedCycleNumber)
    return this.state()
  }
  saveAsset(value) {
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    const keys = ['customer', 'site', 'rack', 'owner', 'notes']
    if (!value || Object.keys(value).some(k => !keys.includes(k)) || keys.some(k => typeof value[k] !== 'string' || value[k].length > (k === 'notes' ? 2000 : 120))) {
      throw new Error('只允許修改客戶、站點、機櫃、負責人與備註')
    }
    this.store.set('asset', value); return this.state()
  }
  async accept(value, { beforeWrite } = {}) {
    this.assertCustomerHoldWritable({onlyInconsistent:true})
    const cycleNumber=this.store.cycleNumber()
    const keys = ['boot', 'network', 'rootDisk', 'gpu', 'excludedDisk', 'notes', 'raid']
    if (!value || Object.keys(value).some(k => !keys.includes(k)) || keys.slice(0, 5).some(k => value[k] !== true)
      || typeof value.notes !== 'string' || value.notes.trim().length < 3 || value.notes.length > 2000) throw new Error('請完成五項人工檢查並填寫驗收紀錄')
    if (this.store.get('storageMode','direct') === 'raid1' && value.raid !== true) throw new Error('請確認 OS RAID 成員、非降級、同步完成與重新開機證據')
    await this.refresh()
    beforeWrite?.()
    if(cycleNumber!==this.store.cycleNumber()) throw new Error('生命週期已變更，請重新驗收')
    const stage = this.state().stages.find(s => s.id === 'accept')
    if (!stage?.enabled || !this.connected) throw new Error(stage?.reason || '無法確認目前 Ironic 狀態')
    if (this.store.get('storageMode','direct') === 'raid1' && value.raid !== true) throw new Error('請確認 OS RAID 成員、非降級、同步完成與重新開機證據')
    this.store.set('acceptance', { ...value, at: new Date().toISOString(), nodeUuid: this.profile.nodeUuid, source: 'operator-attestation' })
    return this.state()
  }
}
