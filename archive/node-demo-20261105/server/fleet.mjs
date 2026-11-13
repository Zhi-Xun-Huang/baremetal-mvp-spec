import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { Store } from './store.mjs'
import { Controller } from './controller.mjs'
import { SshBridge } from './bridge.mjs'
import { pilot, retiredHistoricalAssets } from './pilot-config.mjs'
import { approvalDisks } from './domain.mjs'
import { withCurrentIpa } from './ipa-baseline.mjs'
import { managementAddress } from './hardware-display.mjs'

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x)
const identityKeys=['displayName','nodeName','bmcAddress','redfishSystemId','mac','ip','verifyCa','bootInterface']
const secretKeys=['bmcUsername','bmcPassword']
export function enrollmentIdentity(value, credentials=false) {
  if(!value || Array.isArray(value) || Object.keys(value).some(k=>![...identityKeys,...(credentials?secretKeys:[])].includes(k))
    || identityKeys.filter(k=>k!=='bootInterface').some(k=>!Object.hasOwn(value,k))) throw new Error('入庫欄位不符合格式')
  const out=Object.fromEntries(identityKeys.map(k=>[k,value[k]]))
  out.bootInterface=value.bootInterface??'redfish-virtual-media'
  if(!['redfish-virtual-media','ipxe','pxe'].includes(out.bootInterface))throw new Error('不支援的 boot-interface')
  if(typeof out.displayName!=='string' || !out.displayName.trim() || out.displayName.length>64 || /[<>\x00-\x1f]/.test(out.displayName)
    || typeof out.nodeName!=='string' || !/^[a-z][a-z0-9-]{0,62}$/.test(out.nodeName)) throw new Error('Ironic 節點名稱需使用小寫英數字與連字號，且以英文字母開始')
  let bmc
  try {bmc=new URL(out.bmcAddress)}catch{throw new Error('BMC 必須是 HTTPS IP 位址')}
  const bmcHost=bmc.hostname.replace(/^\[|\]$/g,'')
  if(bmc.protocol!=='https:' || bmc.username || bmc.password || bmc.search || bmc.hash || bmc.pathname!=='/' || !isIP(bmcHost)) throw new Error('BMC 必須是 HTTPS IP 位址，不能包含帳密或其他路徑')
  if(typeof out.redfishSystemId!=='string' || !/^\/redfish\/v1\/Systems\/[A-Za-z0-9_.-]{1,80}$/.test(out.redfishSystemId)) throw new Error('Redfish System ID 格式不符')
  if(typeof out.mac!=='string' || !/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(out.mac) || (parseInt(out.mac.slice(0,2),16)&1) || /^00(?::00){5}$/.test(out.mac)
    || isIP(out.ip)!==4 || typeof out.verifyCa!=='boolean') throw new Error('請核對網卡 MAC、OS IP 與憑證選項')
  out.mac=out.mac.toLowerCase();out.bmcAddress=bmc.origin;out.displayName=out.displayName.trim()
  if(credentials && secretKeys.some(k=>typeof value[k]!=='string' || !value[k] || value[k].length>1024 || /[\x00\r\n]/.test(value[k]))) throw new Error('請填寫 BMC 帳號與密碼')
  return out
}

function approvedDisksValid(disks) {
  return Array.isArray(disks) && disks.length>0 && new Set(disks.map(d=>d?.wwn)).size===disks.length && new Set(disks.map(d=>d?.serial)).size===disks.length
    && disks.every(d=>['wwn','serial','model','transport'].every(k=>typeof d[k]==='string'&&d[k].trim()) && Number.isSafeInteger(d.size_bytes) && d.size_bytes>0)
}
// Fields that decide which physical server Ironic reaches; changing any of them voids the report and approval.
const machineIdentityKeys=['mac','ip','bmcAddress','redfishSystemId']
const machineDisks=disks=>disks.map(d=>({model:d.model,serial:d.serial,wwn:d.wwn,sizeBytes:d.size_bytes,role:'已核定；全機擦除範圍'}))
const approvalView=disks=>disks.map(d=>({wwn:d.wwn,serial:d.serial,model:d.model,transport:d.transport,sizeBytes:d.size_bytes}))

// Each immutable UUID owns a different DB/profile. Browser selection never
// mutates a process-global operational target or reuses another node's plans.
export class Fleet {
  constructor({legacy,folder,hardwareEnabled=false,bridgeFactory=p=>new SshBridge({profile:p})}) {
    this.legacy=legacy;this.store=legacy.store;this.folder=folder;this.hardwareEnabled=hardwareEnabled;this.bridgeFactory=bridgeFactory
    this.controllers=new Map([[pilot.nodeUuid,legacy]]);this.claimed=false;this.executingNodes=new Set()
    for(const row of this.store.get('registeredNodes',[])) if(!row.deletedAt)this.attach(row)
    const pilotEdit=this.store.get('pilotRegistration');if(pilotEdit)this.applyPilotRegistration(pilotEdit)
    // On restart, never resubmit an uncertain Ironic registration.
    for(const op of this.store.get('onboardingOperations',[])) if(op.status==='running') {op.status='unknown';op.reason='入庫服務曾中斷，請查詢原工作，不會自動重送';this.saveOperation(op)}
  }
  attach(row) {
    // remoteKit and the IPA are service settings copied at registration; always follow the current ones.
    row={...row,profile:withCurrentIpa({...row.profile,remoteKit:pilot.remoteKit,ipaSourceNodeUuid:pilot.nodeUuid,ipaSourceNodeName:pilot.nodeName})}
    const p=row.profile
    const discovery=p.inventoryOnly===true && !p.disks?.length
    const approved=p.inventoryOnly===false && !!p.storageApproval && approvedDisksValid(p.disks)
    if(!uuid(p?.nodeUuid) || p.nodeUuid===pilot.nodeUuid || !p.registeredNode || !(discovery||approved)) throw new Error('新節點登錄設定無效')
    if(this.controllers.has(row.profile.nodeUuid)) return
    const store=new Store(resolve(this.folder,'nodes',row.profile.nodeUuid,'demo.sqlite'))
    store.set('enrolled',true)
    const machine={id:row.profile.nodeUuid,name:row.displayName,vendor:'',model:'',serial:'',managementIp:row.profile.ip,mac:row.profile.mac,bmcUrl:row.profile.bmcUrl,
      cpu:'待盤點',cpuThreads:null,memoryGiB:null,gpus:[],disks:approved?machineDisks(p.disks):[],provisionState:'enroll',powerState:'未查詢',lastError:null,raidInterface:'agent',disablePowerOff:false}
    this.controllers.set(row.profile.nodeUuid,new Controller({store,bridge:this.bridgeFactory(row.profile),hardwareEnabled:this.hardwareEnabled,profile:row.profile,machine,evidence:[],assets:[]}))
  }
  state(id=pilot.nodeUuid) {
    const c=this.controllers.get(id);if(!c)throw new Error('找不到指定節點，不會改用其他機器')
    const state=c.state();state.assets=[...this.controllers.values()].map(x=>({machine:x.state().machine,readOnly:false,note:'資產已登錄。'}))
    state.fleetEnabled=true
    state.onboardingStatus={pendingOperations:this.operations().filter(op=>['running','unknown'].includes(op.status)).map(op=>({...this.publicOperation(op),nodeName:op.identity.nodeName})),oldRemovalPending:this.store.get('oldRemovalPending'),editPending:this.store.get('registrationEditPending')}
    state.onboardingStatus.editPendingNodeUuid=this.store.get('registrationEdit:'+state.onboardingStatus.editPending)?.nodeUuid??null
    state.fleetBlockers=[...this.controllers.values()].flatMap(x=>{const p=x.store.unresolved();return p?[{nodeUuid:x.profile.nodeUuid,nodeName:x.baseMachine.name,jobId:p.id,action:p.action,status:p.status}]:[]})
    // Other nodes' jobs are informational; only this node's admission or a shared
    // administrative operation can prevent a new lifecycle action here.
    if(this.executingNodes.has(id)) state.stages=state.stages.map(s=>({...s,enabled:false,reason:'這台機器正在核對執行請求，請等待目前工作。'}))
    else if(this.administrativePending()) state.stages=state.stages.map(s=>s.local?s:{...s,enabled:false,reason:'有執行中或結果未知的行政工作，請先核對原工作。'})
    return state
  }
  administrativePending() { return this.claimed || this.store.get('registrationEditPending') || this.store.get('oldRemovalPending') || this.operations().some(x=>['running','unknown'].includes(x.status)) }
  idle() { if(this.executingNodes.size || this.claimed || this.store.get('registrationEditPending') || this.operations().some(x=>['running','unknown'].includes(x.status)) || this.store.get('oldRemovalPending') || [...this.controllers.values()].some(c=>c.store.unresolved())) throw new Error('仍有執行中或結果未知的工作，請先核對原工作') }
  forNode(id=pilot.nodeUuid) {
    const c=this.controllers.get(id);if(!c)throw new Error('找不到指定節點，不會改用其他機器')
    const wrap=fn=>async(...args)=>{
      if(this.administrativePending()){
        if(['refresh','refreshImages'].includes(fn))return this.state(id)
        throw new Error('行政工作尚未確認；本次沒有儲存或開始新一輪，請先查詢原工作')
      }
      if(this.executingNodes.has(id) && !['refresh','refreshImages'].includes(fn))throw new Error('這台機器正在核對執行請求，請等待目前工作。')
      await c[fn](...args)
      return this.state(id)
    }
    return {state:()=>this.state(id),refresh:wrap('refresh'),refreshImages:wrap('refreshImages'),saveAsset:wrap('saveAsset'),startCycle:wrap('startCycle'),accept:wrap('accept'),
      readConfigDrive:(...a)=>c.readConfigDrive(...a),saveConfigDrive:wrap('saveConfigDrive'),
      prepare:async(...a)=>{if(this.administrativePending())throw new Error('有未結束行政工作，請先核對');if(this.executingNodes.has(id))throw new Error('這台機器正在核對執行請求，請等待目前工作。');return c.prepare(...a)},
      execute:async(...a)=>{
        if(this.administrativePending())throw new Error('有未結束行政工作，請先核對')
        if(this.executingNodes.has(id))throw new Error('這台機器正在核對執行請求，請等待目前工作。')
        // Claim synchronously before Controller.execute's first awaited read. Once
        // admitted, its per-node persisted job fence owns the entire hardware run.
        this.executingNodes.add(id)
        try{return await c.execute(...a)}finally{this.executingNodes.delete(id)}
      }}
  }
  planEnrollment(input) {
    this.idle();const identity=enrollmentIdentity(input)
    if([...this.controllers.values()].some(c=>c.profile.nodeName===identity.nodeName || c.profile.mac===identity.mac || c.profile.ip===identity.ip))throw new Error('名稱、MAC 或 OS IP 已在 Demo 使用；請先核對新機身分')
    const plan={id:randomUUID(),nodeUuid:randomUUID(),nodeName:identity.nodeName,displayName:identity.displayName,
      identity,confirmation:'建立 Ironic 節點 '+identity.nodeName,expiresAt:new Date(Date.now()+120000).toISOString(),consumed:false,
      summary:['只建立新的 Ironic 節點及實體網卡登錄，不會開機、擦除或部署。','開機介面：'+identity.bootInterface+'；只接受 Ironic 已啟用的介面，不會修改 conductor 或 DHCP／TFTP。','自動設定 IPA kernel：'+pilot.kernel+'；ramdisk：'+pilot.ramdisk+'；virtual-media 的 UEFI ESP 從同 IPA 服務基準繼承，PXE／iPXE 不套用此 ESP 要求。','舊同名節點不會被覆蓋；如需清除請先使用獨立操作。','初次硬體盤點需稍後另行確認，不沿用任何舊磁碟或 ConfigDrive。']}
    this.store.set('onboardingPlan:'+plan.id,plan);const {identity:_,consumed:__,...publicPlan}=plan;return publicPlan
  }
  operations() {return this.store.get('onboardingOperations',[])}
  saveOperation(op) {const all=this.operations(),at=all.findIndex(x=>x.id===op.id);if(at<0)all.push(op);else all[at]=op;this.store.set('onboardingOperations',all)}
  publicOperation(op) {return {operationId:op.id,status:op.status==='registered'?'registered':op.status==='failed'?'failed':'unknown',...(op.status==='registered'?{nodeId:op.nodeUuid}:{}),reason:op.reason}}
  commitNode(op) {
    const identity=op.identity
    // Service settings only: no inherited disks, host identity or ConfigDrive.
    const keys=['sshConfig','sshHost','conductorHost','network','subnet','project','kernel','ramdisk','kernelSha512','ramdiskSha512','publishedTools','remoteKit','approvedImages']
    const profile={...Object.fromEntries(keys.map(k=>[k,pilot[k]])),ipaSourceNodeUuid:pilot.nodeUuid,ipaSourceNodeName:pilot.nodeName,nodeUuid:op.nodeUuid,nodeName:identity.nodeName,mac:identity.mac,ip:identity.ip,bmcAddress:identity.bmcAddress,
      redfishSystemId:identity.redfishSystemId,verifyCa:identity.verifyCa,bootInterface:identity.bootInterface??'redfish-virtual-media',bmcUrl:identity.bmcAddress,registeredNode:true,inventoryOnly:true,disks:[]}
    const row={profile,displayName:identity.displayName,registeredAt:new Date().toISOString()}
    const rows=this.store.get('registeredNodes',[]),prior=rows.find(r=>r.profile.nodeUuid===profile.nodeUuid)
    if(!prior){rows.push(row);this.store.set('registeredNodes',rows)}
    this.attach(prior??row)
  }
  async executeEnrollment(value) {
    if(!value || Object.keys(value).some(k=>!['planId','input','confirmation'].includes(k)) || !uuid(value.planId))throw new Error('入庫請求格式不符')
    const old=this.operations().find(x=>x.id===value.planId);if(old)return this.publicOperation(old)
    this.idle();if(!this.hardwareEnabled)throw new Error('請先啟用操作服務')
    const plan=this.store.get('onboardingPlan:'+value.planId),identity=enrollmentIdentity(value.input,true)
    if(!plan || plan.consumed || Date.parse(plan.expiresAt)<=Date.now() || value.confirmation!==plan.confirmation || hash(identity)!==hash(plan.identity))throw new Error('入庫計畫已過期或欄位已變更，請重新確認')
    const op={id:plan.id,nodeUuid:plan.nodeUuid,identity:plan.identity,status:'running',createdAt:new Date().toISOString()}
    plan.consumed=true;this.store.set('onboardingPlan:'+plan.id,plan);this.saveOperation(op);this.claimed=true
    try {
      const r=await this.legacy.bridge.invoke('enroll-node',{identity:{...identity,nodeUuid:plan.nodeUuid,bmcUsername:value.input.bmcUsername,bmcPassword:value.input.bmcPassword},authorized:true})
      if(r.ok && r.registered && r.nodeUuid===op.nodeUuid && r.nodeName===identity.nodeName && r.mac===identity.mac){this.commitNode(op);op.status='registered'}
      else {op.status=r.writesStarted?'unknown':'failed';op.reason=r.reason??'入庫未完成，請核對原工作'}
    } catch {op.status='unknown';op.reason='入庫回應未能確認；請查詢原工作，不要重送'}
    finally {this.claimed=false;this.saveOperation(op)}
    return this.publicOperation(op)
  }
  async resolveEnrollment(id) {
    if(!uuid(id))throw new Error('入庫工作識別碼無效')
    const op=this.operations().find(x=>x.id===id);if(!op)throw new Error('找不到入庫工作；不會重新建立')
    if(op.status==='registered')return this.publicOperation(op)
    if(op.status==='running')return this.publicOperation(op)
    const r=await this.legacy.bridge.invoke('resolve-enrollment',{identity:{...op.identity,nodeUuid:op.nodeUuid}})
    if(r.ok && r.registered && r.nodeUuid===op.nodeUuid && r.nodeName===op.identity.nodeName && r.mac===op.identity.mac){this.commitNode(op);op.status='registered';delete op.reason;this.saveOperation(op)}
    return this.publicOperation(op)
  }
  // The pilot keeps its fixed disks, ConfigDrive baseline and network; only its
  // BMC connection settings and display name are editable (persisted separately).
  applyPilotRegistration(i) {
    // Compared with the fixed config, so the same saved values give the same profile after a restart.
    const c=this.legacy,bmcChanged=i.bmcAddress!==pilot.bmcAddress
    const profile={...c.profile,bmcAddress:i.bmcAddress,redfishSystemId:i.redfishSystemId,verifyCa:i.verifyCa,bootInterface:i.bootInterface,
      bmcUrl:bmcChanged?i.bmcAddress:pilot.bmcUrl,registrationRevision:i.revision}
    c.profile=profile;c.profileHash=hash(profile);if(c.bridge && 'profile' in c.bridge)c.bridge.profile=profile
    c.baseMachine={...c.baseMachine,name:i.displayName,bmcUrl:profile.bmcUrl}
  }
  registration(id) {
    const c=this.controllers.get(id)
    if(!c)throw new Error('找不到指定節點，不會改用其他機器')
    const p=c.profile
    return {displayName:c.baseMachine.name,nodeName:p.nodeName,bmcAddress:p.bmcAddress??managementAddress(p),redfishSystemId:p.redfishSystemId,mac:p.mac,ip:p.ip,
      bootInterface:p.bootInterface??'redfish-virtual-media',verifyCa:p.verifyCa??this.operations().find(op=>op.nodeUuid===id)?.identity.verifyCa??true}
  }
  async readRegistration(id) {
    const identity=this.registration(id),c=this.controllers.get(id)
    if(this.claimed)throw new Error('請等待目前的行政工作完成')
    const r=await c.bridge.invoke('registration-preview',{identity:{...identity,nodeUuid:id}})
    if(!r.ok || r.registration?.nodeUuid!==id || r.registration?.nodeName!==identity.nodeName)throw new Error(r.reason??'Ironic 設定無法核對，未沿用舊設定')
    // Live Ironic values win so a CLI correction (port MAC, BMC, system ID) can be synced.
    return enrollmentIdentity({...identity,mac:r.registration.mac??identity.mac,bmcAddress:r.registration.bmcAddress??identity.bmcAddress,
      redfishSystemId:r.registration.redfishSystemId,verifyCa:r.registration.verifyCa,bootInterface:r.registration.bootInterface??identity.bootInterface})
  }
  editIdle(id) {
    if(this.executingNodes.size || this.claimed || this.store.get('oldRemovalPending') || this.store.get('registrationEditPending') || this.operations().some(x=>['running','unknown'].includes(x.status))
      || [...this.controllers.values()].some(c=>c.store.jobs().some(j=>['running','queued'].includes(j.status)) || (c.profile.nodeUuid!==id&&c.store.unresolved()) || c.refreshPromise || c.catalogPromise))throw new Error('請先等待執行中的工作與查詢結束，再修改入庫設定')
  }
  async prepareRegistrationEdit(id,input) {
    this.editIdle(id)
    const current=this.registration(id),identity=enrollmentIdentity(input),c=this.controllers.get(id)
    if(identity.nodeName!==current.nodeName)throw new Error('Ironic 節點名稱不在此更換；更換實機請重新入庫')
    if([...this.controllers.values()].some(x=>x.profile.nodeUuid!==id && (x.profile.mac===identity.mac || x.profile.ip===identity.ip || x.profile.bmcAddress===identity.bmcAddress)))
      throw new Error('MAC、部署 IP 或 BMC 位址已由 Demo 的其他機器使用')
    if(id===pilot.nodeUuid && (identity.mac!==c.profile.mac || identity.ip!==c.profile.ip))
      throw new Error('試點機器的部署網卡 MAC 與 OS IP 綁定既有 ConfigDrive 與網路設定，不在此變更')
    const identityChanged=machineIdentityKeys.some(k=>identity[k]!==c.profile[k])
    if(identityChanged && c.store.get('storageReceipt'))throw new Error('這台機器已完成擦除／儲存配置；請先完成回收入池，再變更 MAC、IP 或 BMC 位址')
    const r=await c.bridge.invoke('registration-preview',{identity:{...identity,nodeUuid:id}})
    if(!r.ok || r.registration?.nodeUuid!==id || !r.snapshotDigest)throw new Error(r.reason??'無法核對機器設定')
    if(identityChanged && r.registration.networkAttached)throw new Error('節點仍掛有網路 VIF；請先完成回收或解除網路後再變更機器身分')
    // Deployed or pooled nodes: only BMC credentials, CA verification and the display name.
    if(['available','active'].includes(r.registration.state) && (identityChanged || identity.bootInterface!==(r.registration.bootInterface??'redfish-virtual-media')))
      throw new Error('機器目前為 '+r.registration.state+'；只能更新 BMC 帳密、憑證驗證與顯示名稱。變更 BMC、System ID、MAC、IP 或開機介面請先完成回收')
    const p={id:randomUUID(),nodeUuid:id,identity,identityChanged,profileHash:c.profileHash,expectedDigest:r.snapshotDigest,
      confirmation:(identityChanged?'更新入庫設定並重新盤點 ':'更新入庫設定 ')+id,expiresAt:new Date(Date.now()+120000).toISOString()}
    this.store.set('registrationEdit:'+p.id,p);return p
  }
  async executeRegistrationEdit(id,value) {
    this.editIdle(id)
    if(!this.hardwareEnabled)throw new Error('請先啟用操作服務')
    if(!value || Object.keys(value).some(k=>!['planId','confirmation','credentials'].includes(k)))throw new Error('修改欄位不符')
    const p=this.store.get('registrationEdit:'+value.planId),c=this.controllers.get(id)
    if(!p || p.nodeUuid!==id || p.used || p.profileHash!==c.profileHash || value.confirmation!==p.confirmation || Date.parse(p.expiresAt)<=Date.now())throw new Error('修改計畫已失效，請重新準備')
    if(value.credentials)enrollmentIdentity({...p.identity,...value.credentials},true)
    p.used=true;this.store.set('registrationEdit:'+p.id,p);this.store.set('registrationEditPending',p.id);this.claimed=true
    try {
      const r=await c.bridge.invoke('registration-edit',{identity:{...p.identity,nodeUuid:id},expectedDigest:p.expectedDigest,operationId:p.id,authorized:true,...(value.credentials?{credentials:value.credentials}:{})})
      this.store.set('registrationEditResult:'+p.id,{ok:!!r.ok,writesStarted:r.writesStarted,reason:r.reason,at:new Date().toISOString()})
      if(!r.ok || !r.registered || r.nodeUuid!==id){if(r.writesStarted===false)this.store.set('registrationEditPending',null);throw new Error(r.reason??'更新結果待確認；請查詢原更新工作')}
      this.commitRegistrationEdit(p);return {saved:true,nodeId:id}
    }finally{this.claimed=false}
  }
  commitRegistrationEdit(p) {
    const c=this.controllers.get(p.nodeUuid),i=p.identity
    const identityChanged=machineIdentityKeys.some(k=>i[k]!==c.profile[k])
    if(p.nodeUuid===pilot.nodeUuid){
      const saved={displayName:i.displayName,bmcAddress:i.bmcAddress,redfishSystemId:i.redfishSystemId,verifyCa:i.verifyCa,
        bootInterface:i.bootInterface??'redfish-virtual-media',revision:p.id}
      this.store.set('pilotRegistration',saved);this.applyPilotRegistration(saved)
      // A different BMC endpoint may reach another chassis: require a fresh inventory.
      if(identityChanged)c.store.set('inventory',null)
      c.connected=false;c.checkedAt=null;c.error=null
      this.store.set('registrationEditPending',null)
      return
    }
    let profile={...c.profile,redfishSystemId:i.redfishSystemId,verifyCa:i.verifyCa,bootInterface:i.bootInterface??'redfish-virtual-media',
      mac:i.mac,ip:i.ip,bmcAddress:i.bmcAddress,bmcUrl:i.bmcAddress,registrationRevision:p.id}
    if(identityChanged){
      // The old report and disk approval were bound to the old MAC/BMC; require a new inventory.
      const {storageApproval:_,...rest}=profile
      profile={...rest,inventoryOnly:true,disks:[]}
      c.store.set('inventory',null)
      // A saved ConfigDrive may carry the old IP/hostname; require a new version.
      c.store.set('configDrive',null)
    }
    const rows=this.store.get('registeredNodes',[]),row=rows.find(x=>x.profile.nodeUuid===p.nodeUuid)
    row.profile=profile;row.displayName=i.displayName;this.store.set('registeredNodes',rows)
    c.profile=profile;c.profileHash=hash(profile);c.bridge=this.bridgeFactory(profile);c.baseMachine.name=i.displayName
    Object.assign(c.baseMachine,{managementIp:i.ip,mac:i.mac,bmcUrl:i.bmcAddress},identityChanged?{disks:[]}:{})
    c.connected=false;c.checkedAt=null;c.error=null
    // Keep original jobs and reports; old plans fail the profile hash fence.
    this.store.set('registrationEditPending',null)
  }
  async resolveRegistrationEdit(id) {
    const planId=this.store.get('registrationEditPending'),p=this.store.get('registrationEdit:'+planId),c=this.controllers.get(id)
    if(this.claimed || !p || p.nodeUuid!==id)throw new Error('沒有此機器待確認的更新工作')
    this.claimed=true
    try{
      const r=await c.bridge.invoke('registration-preview',{identity:{...p.identity,nodeUuid:id}})
      if(this.store.get('registrationEditPending')!==planId)throw new Error('更新工作已變更，忽略舊查詢結果')
      if(!r.ok || r.registration?.nodeUuid!==id)throw new Error(r.reason??'無法回讀機器設定；沒有重新送出修改')
      const live={...r.registration,bootInterface:r.registration.bootInterface??'redfish-virtual-media'},want={...p.identity,bootInterface:p.identity.bootInterface??'redfish-virtual-media'}
      const differs=['mac','bmcAddress','redfishSystemId','verifyCa','bootInterface'].filter(k=>live[k]!==want[k])
      if(differs.length)throw new Error('更新結果仍不一致（'+differs.join('、')+'）；沒有重新送出修改。可在 CLI 依原計畫補正後再查詢。')
      this.commitRegistrationEdit(p);return {saved:true,nodeId:id,notice:'已回讀非機密設定；BMC 帳密仍須在下次連線時驗證。'}
    }finally{this.claimed=false}
  }
  approvalTarget(id) {
    const c=this.controllers.get(id)
    if(!c)throw new Error('找不到指定節點，不會改用其他機器')
    if(!c.profile.registeredNode)throw new Error('固定試點機器使用既有磁碟設定，不需要核定')
    if(!c.profile.inventoryOnly)throw new Error('這台機器的磁碟已核定')
    this.editIdle(id)
    if(c.store.unresolved())throw new Error('這台機器有執行中或結果未知的工作，請先核對原工作')
    return c
  }
  prepareStorageApproval(id) {
    const c=this.approvalTarget(id),inventory=c.store.get('inventory'),disks=approvalDisks(inventory,id)
    const plan={id:randomUUID(),nodeUuid:id,profileHash:c.profileHash,reportSha256:inventory.report_sha256,runId:inventory.report.run_id,
      capturedAt:inventory.report.captured_at,disks,confirmation:'核定 '+c.profile.nodeName+' 的 '+disks.length+' 顆磁碟',
      expiresAt:new Date(Date.now()+120000).toISOString()}
    this.store.set('storageApprovalPlan:'+plan.id,plan)
    return {id:plan.id,confirmation:plan.confirmation,expiresAt:plan.expiresAt,disks:approvalView(disks),
      summary:['依本次盤點（'+plan.capturedAt+'）核定 '+disks.length+' 顆磁碟為這台機器的完整擦除範圍。',
        '核定只更新 Demo 的節點設定，不開機、不擦除、不寫入 Ironic。',
        '第 4 步擦除時仍需另行確認，並會在 IPA 內重新核對每顆 WWN／序號；磁碟增減或更換需重新盤點及核定。']}
  }
  executeStorageApproval(id,value) {
    if(!value || Object.keys(value).some(k=>!['planId','confirmation'].includes(k)) || !uuid(value.planId))throw new Error('核定請求格式不符')
    const p=this.store.get('storageApprovalPlan:'+value.planId),c=this.approvalTarget(id)
    if(!p || p.used || p.nodeUuid!==id || p.profileHash!==c.profileHash || value.confirmation!==p.confirmation || Date.parse(p.expiresAt)<=Date.now())throw new Error('核定計畫已失效，請重新準備')
    const inventory=c.store.get('inventory')
    if(inventory?.report_sha256!==p.reportSha256 || JSON.stringify(approvalDisks(inventory,id))!==JSON.stringify(p.disks))throw new Error('盤點報告已變更，請重新核定')
    p.used=true;this.store.set('storageApprovalPlan:'+p.id,p)
    const profile={...c.profile,inventoryOnly:false,disks:p.disks.map(d=>({...d,role:'已核定；全機擦除範圍'})),
      storageApproval:{planId:p.id,approvedAt:new Date().toISOString(),inventoryRunId:p.runId,reportSha256:p.reportSha256,diskCount:p.disks.length}}
    const rows=this.store.get('registeredNodes',[]),row=rows.find(x=>x.profile.nodeUuid===id)
    row.profile=profile;this.store.set('registeredNodes',rows)
    c.profile=profile;c.profileHash=hash(profile);c.bridge=this.bridgeFactory(profile);c.baseMachine.disks=machineDisks(profile.disks)
    return this.state(id)
  }
  revokeStorageApproval(id) {
    const c=this.controllers.get(id)
    if(!c)throw new Error('找不到指定節點，不會改用其他機器')
    if(!c.profile.registeredNode || c.profile.inventoryOnly)throw new Error('這台機器目前沒有已核定的磁碟')
    this.editIdle(id)
    if(c.store.unresolved())throw new Error('這台機器有執行中或結果未知的工作，請先核對原工作')
    if(c.store.get('storageReceipt'))throw new Error('已完成擦除／儲存配置；請先完成回收入池，再撤銷核定')
    const {storageApproval:_,...rest}=c.profile,profile={...rest,inventoryOnly:true,disks:[]}
    const rows=this.store.get('registeredNodes',[]),row=rows.find(x=>x.profile.nodeUuid===id)
    row.profile=profile;this.store.set('registeredNodes',rows)
    c.store.set('inventory',null)
    c.profile=profile;c.profileHash=hash(profile);c.bridge=this.bridgeFactory(profile);c.baseMachine.disks=[]
    return this.state(id)
  }
  async prepareNodeRemoval(id) {
    this.removalIdle(id)
    const c=this.controllers.get(id)
    if(!c?.profile.registeredNode)throw new Error('此固定控制節點尚未支援從 Demo 移除；新入庫機器可使用此功能')
    const oldNode={nodeUuid:id,nodeName:c.profile.nodeName,mac:c.profile.mac}
    const r=await this.legacy.bridge.invoke('old-node-preview',{oldNode,enrollmentOnly:c.profile.inventoryOnly===true})
    if(!r.oldNode || ['nodeUuid','nodeName','mac'].some(k=>r.oldNode[k]!==oldNode[k]))throw new Error('刪除預檢回傳的機器身分不符')
    const absent=r.oldNode?.reason==='OLD_NODE_ABSENT'&&r.oldNode.nodeUuid===id
    if(!absent&&(!r.ok||!r.oldNode?.eligible))throw new Error(r.reason??r.oldNode?.reason??'機器尚不能刪除')
    const p={id:randomUUID(),nodeUuid:id,nodeName:oldNode.nodeName,oldNode,expectedDigest:r.oldNode.snapshotDigest,alreadyAbsent:absent,
      expiresAt:new Date(Date.now()+120000).toISOString(),confirmation:'刪除機器 '+id,summary:r.oldNode,selectedRemoval:true,
      enrollmentOnly:c.profile.inventoryOnly===true,unresolvedJob:c.store.unresolved()?.id??null}
    this.store.set('oldRemovalPlan:'+p.id,p);return p
  }
  archiveRemovedNode(id) {
    const rows=this.store.get('registeredNodes',[]),row=rows.find(x=>x.profile.nodeUuid===id)
    if(!row)return
    row.deletedAt=new Date().toISOString();this.store.set('registeredNodes',rows)
    const c=this.controllers.get(id);c?.shutdown();c?.store.close();this.controllers.delete(id)
  }
  removalIdle(id) {
    if(this.executingNodes.size || this.claimed || this.store.get('registrationEditPending') || this.store.get('oldRemovalPending') || this.operations().some(x=>['running','unknown'].includes(x.status))
      || [...this.controllers.values()].some(c=>c.refreshPromise || c.catalogPromise || c.store.jobs().some(j=>['running','queued'].includes(j.status))
        || (c.profile.nodeUuid!==id && c.store.unresolved())))throw new Error('仍有其他未結束工作；選取機器自己的未知紀錄須通過即時刪除核對，不會直接清除')
  }
  async prepareOldRemoval() {
    this.idle();const old=retiredHistoricalAssets[0].machine
    const oldNode={nodeUuid:old.id,nodeName:old.name,mac:old.mac}
    const r=await this.legacy.bridge.invoke('old-node-preview',{oldNode})
    if(r.oldNode?.reason==='OLD_NODE_ABSENT' && r.oldNode.nodeUuid===old.id)return {alreadyDeleted:true,nodeUuid:old.id}
    if(!r.ok || !r.oldNode?.eligible)throw new Error(r.reason??r.oldNode?.reason??'舊節點目前不能移除，請先核對狀態')
    const plan={id:randomUUID(),nodeUuid:old.id,nodeName:old.name,oldNode,expectedDigest:r.oldNode.snapshotDigest,
      expiresAt:new Date(Date.now()+120000).toISOString(),confirmation:'刪除舊 Ironic 紀錄 '+old.id,summary:r.oldNode}
    this.store.set('oldRemovalPlan:'+plan.id,plan);return plan
  }
  async removeOldRecord(value) {
    if(!value || Object.keys(value).some(k=>!['planId','confirmation'].includes(k)) || !uuid(value.planId))throw new Error('請核對移除計畫')
    const p=this.store.get('oldRemovalPlan:'+value.planId)
    if(p?.selectedRemoval){this.removalIdle(p.nodeUuid);if((this.controllers.get(p.nodeUuid)?.store.unresolved()?.id??null)!==p.unresolvedJob)throw new Error('未完成工作已變更，請重新核對刪除計畫')}
    else this.idle()
    if(!this.hardwareEnabled)throw new Error('請先啟用操作服務')
    if(!p || p.used || Date.parse(p.expiresAt)<=Date.now() || value.confirmation!==p.confirmation)throw new Error('舊節點移除計畫已使用或過期')
    p.used=true;this.store.set('oldRemovalPlan:'+p.id,p);this.store.set('oldRemovalPending',p.id);this.claimed=true
    try {
      let result
      if(p.alreadyAbsent){
        const fresh=await this.legacy.bridge.invoke('old-node-preview',{oldNode:p.oldNode,enrollmentOnly:p.enrollmentOnly===true})
        const absent=fresh.ok && fresh.oldNode?.reason==='OLD_NODE_ABSENT' && ['nodeUuid','nodeName','mac'].every(k=>fresh.oldNode[k]===p.oldNode[k])
        result={ok:absent,deleted:absent,writesStarted:false,reason:absent?undefined:'機器已重新出現或無法核對，沒有刪除或封存，請重新準備'}
      }else result=await this.legacy.bridge.invoke('remove-old-node',{oldNode:p.oldNode,enrollmentOnly:p.enrollmentOnly===true,expectedDigest:p.expectedDigest,operationId:p.id,authorized:true})
      this.store.set('oldRemovalResult:'+p.id,{at:new Date().toISOString(),...result})
      if(!result.ok && result.writesStarted===false){this.store.set('oldRemovalPending',null);return {deleted:false,nodeUuid:p.nodeUuid,canPrepareAgain:true,reason:result.reason??'前置核對未通過，沒有送出刪除命令'}}
      if(!result.ok || !result.deleted)throw new Error('舊紀錄移除結果待確認；原操作不會自動重送')
      this.store.set('oldRemovalPending',null)
      if(p.selectedRemoval)this.archiveRemovedNode(p.nodeUuid)
      return {deleted:true,nodeUuid:p.nodeUuid}
    } finally {this.claimed=false}
  }
  async resolveOldRemoval(value) {
    if(!value || Object.keys(value).some(k=>k!=='planId') || !uuid(value.planId))throw new Error('移除工作識別碼不符')
    const p=this.store.get('oldRemovalPlan:'+value.planId)
    if(!p?.used)throw new Error('沒有已送出的移除工作；不會發出刪除命令')
    const pending=this.store.get('oldRemovalPending')
    if(this.claimed || (pending&&pending!==p.id))throw new Error('有其他移除工作待確認；不能使用舊工作解除鎖定')
    this.claimed=true
    try{
      const r=await this.legacy.bridge.invoke('old-node-preview',{oldNode:p.oldNode,enrollmentOnly:p.enrollmentOnly===true})
      if(this.store.get('oldRemovalPending')!==pending)throw new Error('移除工作已變更，忽略舊查詢結果')
      if(r.oldNode?.reason==='OLD_NODE_ABSENT' && r.oldNode.nodeUuid===p.nodeUuid){if(pending===p.id)this.store.set('oldRemovalPending',null);if(p.selectedRemoval)this.archiveRemovedNode(p.nodeUuid);return {deleted:true,nodeUuid:p.nodeUuid}}
      return {deleted:false,nodeUuid:p.nodeUuid,reason:r.oldNode?.reason??'舊節點仍存在或無法查詢；沒有重新刪除'}
    }finally{this.claimed=false}
  }
  shutdown(){for(const c of this.controllers.values())c.shutdown()}
  closeChildren(){for(const [id,c] of this.controllers)if(id!==pilot.nodeUuid)c.store.close()}
}
