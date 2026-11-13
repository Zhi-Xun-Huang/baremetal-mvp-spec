import { randomUUID, createHash } from 'node:crypto'
import { actions, stagesFor, preparePlan, verifyConfirmation, snapshotHash, storageTarget, inventoryFresh, retryIdle, registrationRetryIdle, approvalDisks } from './domain.mjs'
import { historicalMachine, historicalAssets, pilot } from './pilot-config.mjs'
import {validateConfigDrive,saveConfigDriveVersion,readConfigDriveVersion} from './configdrive.mjs'
import {checkRaidDeploymentTopology} from './storage-deployment-gate.mjs'
import {gpuDescription,gpuDetail,managementAddress} from './hardware-display.mjs'

export class Controller {
  constructor({ store, bridge, hardwareEnabled = false, profile = pilot, machine = historicalMachine, evidence = [], assets = historicalAssets }) {
    this.store = store; this.bridge = bridge; this.hardwareEnabled = hardwareEnabled
    this.profile = profile; this.baseMachine = machine; this.baseEvidence = evidence; this.otherAssets = assets
    this.profileHash = createHash('sha256').update(JSON.stringify(profile)).digest('hex')
    this.connected = false; this.error = null; this.refreshPromise = null; this.checkedAt = null
    this.stopping = false; this.timers = new Set()
    this.catalogPromise = null
  }
  async refreshImages() {
    if (this.stopping) return null
    if (this.catalogPromise) return this.catalogPromise
    this.catalogPromise = (async () => {
      try {
        const result = await this.bridge.invoke('catalog')
        if (!result.ok || !result.catalog || !Array.isArray(result.catalog.images)) throw new Error('Glance 白名單查詢未成功')
        if (this.stopping) return null
        this.store.set('catalog', result.catalog)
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
      return this.state()
    })().finally(() => { this.refreshPromise = null })
    return this.refreshPromise
  }
  state() {
    const snapshot = this.store.get('snapshot'), inventory = this.store.get('inventory')
    const metadata = this.store.get('asset', { customer: '', site: '', rack: '', owner: '', notes: '' })
    const machine = { ...structuredClone(this.baseMachine), enrolled: this.store.get('enrolled', false), metadata }
    machine.bmcAddress=managementAddress(this.profile)
    machine.deploymentIp=this.profile.ip;machine.pxeMac=this.profile.mac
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
      machine.gpuDetails = (r.gpus?.devices ?? []).map(gpuDetail)
      if (this.profile.inventoryOnly) machine.disks = (r.disks?.devices ?? []).map(d => ({model:d.model ?? '',serial:d.serial ?? '',wwn:d.wwn ?? '',sizeBytes:d.size_bytes ?? 0,role:'本次盤點；尚未核定擦除／部署'}))
    }
    const jobs = this.store.jobs(), pending = this.store.unresolved(), quarantine = pending?.status === 'unknown'
    const cycleNumber=this.store.cycleNumber(),cycleJobs=jobs.filter(j=>j.cycleNumber===cycleNumber)
    const configEditable=!pending && cycleJobs.some(j=>j.action==='erase'&&j.status==='completed')
      && !cycleJobs.some(j=>['deploy','recycle'].includes(j.action)&&j.status==='completed')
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
    const state = { machine, connection: { connected: Boolean(live), checkedAt: this.checkedAt, error: this.error, historical: !live },
      assets: [{ machine, readOnly: false, note: '資產已登錄。' }, ...structuredClone(this.otherAssets)],
      catalog: this.store.get('catalog', { images: [], checkedAt: null, error: null, notice: '尚未讀取 Glance 指定白名單。' }),
      capabilities: { hardwareEnabled: this.hardwareEnabled, storageMode, raidEnabled: true,
        raidReason: storageMode === 'raid1' ? 'OS RAID1；同步及重啟結果由 OS 驗收確認。' : '單碟部署；擦除時可選擇建立 OS RAID1。' },
      storage: {mode:storageMode,configured:!!storageReceipt,configuredAt:storageReceipt?.configuredAt ?? null,syncVerified:false,target:storageReceipt?.target ?? null,deployTarget,
        summary:storageMode==='raid1'?'兩顆成員的 OS RAID1；data RAID 不在本流程內。':'單碟 OS；其他磁碟不寫 OS，擦除仍涵蓋全機已核定磁碟。'},
      cycle:{number:cycleNumber,canStartNext:this.store.cycleCompletion().canStartNext,
        history:this.store.get('cycleArchives',[]).map(c=>({number:c.number,closedAt:c.closedAt,recycleJobId:c.recycleJobId}))},
      configDrive:{...this.configDriveVersion(),editable:configEditable},
      stages: [], jobs, evidence: structuredClone(this.baseEvidence), quarantine, updatedAt: new Date().toISOString(),
      ipa:{expectedKernel:this.profile.kernel,expectedRamdisk:this.profile.ramdisk,...(snapshot?.ipa??{})} }
    state.stages = stagesFor({ enrolled: machine.enrolled, snapshot: live ? snapshot : null, jobs:cycleJobs,
      hardwareEnabled: this.hardwareEnabled, accepted, inventory, quarantine })
    if (this.profile.registeredNode) state.storageApproval = this.storageApprovalView(inventory, pending || cycleJobs.some(j=>['running','queued'].includes(j.status)))
    if (this.profile.inventoryOnly) {
      state.capabilities.raidEnabled=false
      state.capabilities.inventoryOnly=true
      state.capabilities.raidReason='新機先完成獨立硬體盤點；尚未核定此機器的儲存執行設定。'
      state.configDrive.editable=false
      state.storage.summary='新機盤點模式，未沿用任何舊磁碟或 ConfigDrive。'
      state.stages=state.stages.map(stage=>['enroll','prepare','inspect'].includes(stage.id)?stage:{...stage,enabled:false,reason:inventory?'已取得本次盤點；尚需依這台機器的磁碟核定擦除與部署設定。':'請先完成新機盤點，再核定這台機器的擦除與部署設定。'})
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
  async prepare(action, imageId, requestedStorageMode, requestedTarget) {
    if (!Object.hasOwn(actions, action)) throw new Error('不支援的操作')
    if(this.profile.inventoryOnly && !['enroll','prepare','inspect'].includes(action)) throw new Error('新機尚未核定儲存與部署設定；目前只開放準備機器及盤點')
    if (action !== 'deploy' && imageId !== undefined) throw new Error('此步驟不接受映像參數')
    if (action !== 'erase' && requestedStorageMode !== undefined) throw new Error('只有擦除階段可選儲存模式')
    if(requestedTarget!==undefined && !['erase','deploy'].includes(action)) throw new Error('此步驟不接受磁碟選擇')
    if (action === 'erase' && !['direct','raid1'].includes(requestedStorageMode)) throw new Error('請明確選擇只擦除或擦除並建立 OS RAID1')
    const storageMode = action === 'erase' ? requestedStorageMode : this.store.get('storageMode','direct')
    if (action === 'deploy') {
      if (typeof imageId !== 'string' || !this.profile.approvedImages.some(i => i.id === imageId)) throw new Error('請選擇指定白名單內的作業系統映像')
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
  async execute(value) {
    if (!/^[0-9a-f-]{36}$/.test(value.idempotencyKey ?? '')) throw new Error('缺少操作去重識別碼')
    const prior = this.store.byIdempotency(value.idempotencyKey)
    if (prior) { if (prior.plan_id !== value.planId) throw new Error('重複識別碼不可換計畫'); return { jobId: prior.id } }
    const plan = this.store.getPlan(value.planId)
    verifyConfirmation(plan, value)
    if(plan.nodeUuid && (plan.nodeUuid!==this.profile.nodeUuid || plan.profileHash!==this.profileHash)) throw new Error('計畫屬於其他節點或設定已變更')
    if(this.profile.inventoryOnly && (!plan.nodeUuid || !['enroll','prepare','inspect'].includes(plan.action))) throw new Error('新機只能執行本節點核准的準備與盤點計畫')
    if((plan.cycleNumber ?? 1)!==this.store.cycleNumber()) throw new Error('計畫屬於上一輪，請重新準備')
    if(plan.action==='deploy'||(plan.action==='erase'&&plan.storageMode==='raid1')) storageTarget(plan.storageTarget,this.state().machine.disks,plan.storageMode)
    if (plan.action === 'deploy' && (plan.storageMode ?? 'direct') !== this.store.get('storageMode','direct')) throw new Error('儲存模式已變更，請重新準備部署')
    if (!actions[plan.action].local) {
      if (!this.hardwareEnabled) throw new Error('此服務沒有啟用實機控制')
      await this.refresh()
      if (!this.connected || snapshotHash(this.store.get('snapshot')) !== plan.snapshotHash) throw new Error('機器狀態已改變，請重新準備計畫')
    }
    if (plan.action === 'deploy') {
      checkRaidDeploymentTopology(plan.storageMode,this.profile.disks,this.profile.raidTargetBindingVersion)
      await this.refreshImages()
      const selected = this.store.get('catalog')?.images.find(i => i.id === plan.image?.id)
      if (!selected || JSON.stringify(selected) !== JSON.stringify(plan.image)) throw new Error('選定映像或白名單已變更，請重新準備計畫')
    }
    const stage = this.state().stages.find(s => s.id === plan.action)
    if (!stage?.enabled) throw new Error(stage?.reason || '此步驟不可執行')
    if (plan.action==='recycle' && Boolean(plan.resumeNetworkOnly)!==Boolean(stage.networkOnly)) throw new Error('回收／網路續作模式已改變，請重新準備；不沿用舊完整回收計畫')
    if(plan.action==='deploy' && JSON.stringify(plan.configDrive ?? {id:'baseline',sha256:this.profile.configDriveSha256})!==JSON.stringify(this.configDriveVersion())) throw new Error('ConfigDrive 版本已變更，請重新準備部署計畫')
    if(plan.action==='inspect' && Boolean(plan.refreshInventory)!==Boolean(stage.refreshInventory)) throw new Error('盤點模式已變更，請重新準備')
    const id = randomUUID()
    if ((stage.retryOf ?? null) !== (plan.retryOf ?? null)) throw new Error('重試來源已變更，請重新準備')
    const begun = this.store.begin({ id, action: plan.action, title: plan.title, planId: plan.id, idem: value.idempotencyKey, retryOf:plan.retryOf })
    if (!begun.existing) void this.run(begun.id, plan)
    return { jobId: begun.id }
  }
  async run(id, plan) {
    this.store.status(id, 'running'); this.store.event(id, 'info', '已保存不可覆寫的操作 intent；不會自動重送。')
    if (plan.action === 'enroll') {
      this.store.set('enrolled', true); this.store.status(id, 'completed', '已建立資產紀錄並關聯既有 Ironic 節點。')
      this.store.event(id, 'success', '機器入庫完成。'); return
    }
    let timer
    try {
      const expected = this.store.get('snapshot')
      let configDriveSelection
      if(plan.action==='deploy' && plan.configDrive?.id!=='baseline' && plan.configDrive) {
        const text=readConfigDriveVersion(this.store.folder,plan.configDrive,this.profile.nodeUuid)
        configDriveSelection={id:plan.configDrive.id,sha256:plan.configDrive.sha256,dataBase64:Buffer.from(text,'utf8').toString('base64')}
      }
      timer = setInterval(() => { if (!this.stopping) void this.refresh() }, 15_000)
      timer.unref(); this.timers.add(timer)
      const result = await this.bridge.invoke(plan.action, { jobId: id, authorized: true, exclusiveWindow: true,
        ...(plan.retryOf ? {retryOf:plan.retryOf} : {}),
        ...(plan.refreshInventory?{refreshInventory:true,restoreAvailable:plan.restoreAvailable===true}:{}),
        ...(plan.resumeNetworkOnly ? {resumeNetworkOnly:true,recycleSourceJobId:plan.recycleSourceJobId,recycleReceiptDigest:plan.recycleReceiptDigest} : {}),
        expected, inventory: this.store.get('inventory'), storageMode:plan.storageMode ?? this.store.get('storageMode','direct'),
        storageTarget:plan.storageTarget ?? ((plan.storageMode ?? this.store.get('storageMode','direct'))==='raid1'?this.store.get('storageReceipt')?.target:undefined),
        ...(configDriveSelection?{configDriveSelection}:{}),
        ...(plan.action === 'deploy' ? { imageSelection: plan.image } : {}) }, e => { if (!this.stopping) this.store.event(id,
          ['info', 'success', 'warning', 'error'].includes(e.kind) ? e.kind : 'info', e.message) })
      if (this.stopping) return
      if (!result.ok) {
        this.store.status(id, result.writesStarted ? 'unknown' : 'failed', result.reason)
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
      if (r.inventory) this.store.set('inventory', r.inventory)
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
      this.store.event(id, 'success', plan.resumeNetworkOnly ? '原擦除證據已核對；本次僅完成盤點與網路續作，已回到 available。' : plan.action === 'recycle' ? '已退役、擦除並回到 available，完成一次生命週期。' : '操作已確認完成。')
    } catch (error) {
      if (this.stopping) return
      this.store.status(id, 'unknown', error.message)
      this.store.event(id, 'error', '連線中斷或結果不明；紀錄保留。更新並確認機器閒置後，可重新準備相同步驟。')
    } finally { if (timer) { clearInterval(timer); this.timers.delete(timer) } if (!this.stopping) await this.refresh() }
  }
  shutdown() { this.stopping = true; for (const timer of this.timers) clearInterval(timer); this.timers.clear(); this.bridge.close?.() }
  configDriveVersion() {return this.store.get('configDrive') ?? (this.profile.registeredNode||this.profile.inventoryOnly?{id:'unconfigured',sha256:''}:{id:'baseline',sha256:this.profile.configDriveSha256})}
  async readConfigDrive() {
    if(!this.state().configDrive.editable) throw new Error('請先完成第 4 步；執行中、結果未知或已部署的流程不能編輯 ConfigDrive')
    const version=this.configDriveVersion()
    if(version.id==='unconfigured') {
      // Starting point only; nothing is deployable until the operator saves a version.
      const text=JSON.stringify({meta_data:{uuid:this.profile.nodeUuid,name:this.profile.nodeName,hostname:this.profile.nodeName},user_data:'#cloud-config\n'},null,2)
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
    if(checked.sha256!==version.sha256 || this.configDriveVersion().id!==version.id) throw new Error('ConfigDrive 版本已變更，請重新讀取')
    return {version,text}
  }
  saveConfigDrive(value) {
    if(!this.state().configDrive.editable) throw new Error('目前不能編輯 ConfigDrive；請確認流程沒有工作執行中')
    if(!value || Object.keys(value).some(k=>!['text','expectedVersionId'].includes(k)) || value.expectedVersionId!==this.configDriveVersion().id) throw new Error('ConfigDrive 版本已變更，請重新讀取，不覆寫別人的修改')
    const version=saveConfigDriveVersion(this.store.folder,value.text,this.profile.nodeUuid)
    this.store.set('configDrive',version)
    return this.state()
  }
  startCycle(value) {
    if(!value || Object.keys(value).some(k=>!['expectedCycleNumber','confirmed'].includes(k)) || value.confirmed!==true
      || !Number.isSafeInteger(value.expectedCycleNumber)) throw new Error('請確認開始新一輪生命週期')
    this.store.startCycle(value.expectedCycleNumber)
    return this.state()
  }
  saveAsset(value) {
    const keys = ['customer', 'site', 'rack', 'owner', 'notes']
    if (!value || Object.keys(value).some(k => !keys.includes(k)) || keys.some(k => typeof value[k] !== 'string' || value[k].length > (k === 'notes' ? 2000 : 120))) {
      throw new Error('只允許修改客戶、站點、機櫃、負責人與備註')
    }
    this.store.set('asset', value); return this.state()
  }
  async accept(value) {
    const cycleNumber=this.store.cycleNumber()
    const keys = ['boot', 'network', 'rootDisk', 'gpu', 'excludedDisk', 'notes', 'raid']
    if (!value || Object.keys(value).some(k => !keys.includes(k)) || keys.slice(0, 5).some(k => value[k] !== true)
      || typeof value.notes !== 'string' || value.notes.trim().length < 3 || value.notes.length > 2000) throw new Error('請完成五項人工檢查並填寫驗收紀錄')
    if (this.store.get('storageMode','direct') === 'raid1' && value.raid !== true) throw new Error('請確認 OS RAID 成員、非降級、同步完成與重新開機證據')
    await this.refresh()
    if(cycleNumber!==this.store.cycleNumber()) throw new Error('生命週期已變更，請重新驗收')
    const stage = this.state().stages.find(s => s.id === 'accept')
    if (!stage?.enabled || !this.connected) throw new Error(stage?.reason || '無法確認目前 Ironic 狀態')
    this.store.set('acceptance', { ...value, at: new Date().toISOString(), nodeUuid: this.profile.nodeUuid, source: 'operator-attestation' })
    return this.state()
  }
}
