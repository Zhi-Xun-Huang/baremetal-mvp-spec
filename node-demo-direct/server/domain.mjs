import { createHash, randomUUID } from 'node:crypto'
import { currentIpa } from './ipa-baseline.mjs'
export const actions = {
  enroll: { title: '入庫建檔', description: '登記既有 Ironic 節點，建立機器資產紀錄。', destructive: false, local: true, buttonLabel: '確認入庫' },
  prepare: { title: '回收至可管理', description: '正常關機、退役舊部署，停用自動清洗並轉回 manageable。', destructive: true, buttonLabel: '準備機器' },
  inspect: { title: '硬體盤點', description: '啟動 IPA，採集 CPU、記憶體、GPU、網卡及磁碟身分。', destructive: false, buttonLabel: '開始盤點' },
  erase: { title: '磁碟擦除與 OS 儲存配置', description: '清除全機所有已核定磁碟，依選擇保留單碟模式或建立 OS RAID1；不建立 data RAID。', destructive: true, buttonLabel: '設定擦除與 RAID' },
  ready: { title: '網路與部署準備', description: '核對固定 IP、VIF 並轉為 available；映像與 ConfigDrive 在部署前另行驗證。', destructive: false, buttonLabel: '準備部署' },
  deploy: { title: '部署作業系統', description: '選擇核准 OS 映像，依前一階段確認的單碟／OS RAID1 模式部署；採本機 reboot workaround。', destructive: true, buttonLabel: '部署作業系統' },
  accept: { title: '開機與交付驗收', description: '操作者透過 KVM／OS 確認開機、網路、根磁碟及 GPU，不把 active 當完整驗收。', destructive: false, local: true, buttonLabel: '填寫人工驗收' },
  recycle: { title: '退役與回收入池', description: '結束目前 OS、重新盤點及擦除全部已核定磁碟，再回到可部署狀態。', destructive: true, buttonLabel: '退役並擦除回收' },
  decommission: { title: '退出並刪除機器', description: '機器要退出時使用：解除 VIF、刪除這台機器的 Neutron port、轉回 manageable，再刪除 Ironic 節點紀錄並移除機器卡片。要再使用須重新入庫。', destructive: true, buttonLabel: '整理並刪除機器' },
}
const order = Object.keys(actions)
export const CUSTOMER_HOLD_REASON = '跑測進行中，暫停會寫入磁碟的步驟；請先結束跑測'
export const CUSTOMER_HOLD_INCONSISTENT = '保留紀錄不一致，請核對'
export const customerHoldActions = {
  hold_start: { title: '開始客戶機檢測', effects: ['保存部署資訊、正常關機並退役部署，保留磁碟與 VIF。'] },
  hold_restore: { title: '還原客戶系統', effects: ['還原部署資訊、adopt 回 active，預設開機。'] },
  hold_release: { title: '放棄保留', effects: ['解除保留後，後續生命週期操作可能擦除磁碟。'] },
}
export const isCustomerHoldAction = action => Object.hasOwn(customerHoldActions, action)
export const customerHoldFenced = new Set(['prepare','inspect','erase','ready','deploy','recycle','decommission'])
export const offlineRemovalTitle = '離線強制退出'
export const offlineRemovalWarnings = [
  '本次不擦除磁碟。機器若重新接上網路，舊 OS 仍會使用原部署 IP。',
  '要再使用須重新入庫、盤點與核定。此操作無法復原。',
  '若其他管理員在最後核對後啟用 console 或建立 instance 關聯，Ironic 刪除仍可能觸發 console driver 或移除該關聯。',
]
export const offlineRemovalReasons = Object.freeze({
  NOT_REMOVABLE: '固定控制節點不支援從 Demo 移除。',
  OFFLINE_REMOVAL_DISABLED: '離線強制退出尚未啟用。',
  OFFLINE_STATE_UNAVAILABLE: '無法核對 Ironic 或 Neutron 狀態，請重新查詢。',
  OFFLINE_EVIDENCE_MISSING: 'Ironic 未顯示電源故障或未知電源狀態，請走第 8、9 步。',
  NODE_LOCKED: 'Ironic 節點已有 reservation，請先核對進行中工作。',
  NODE_HAS_INSTANCE: '節點仍有 instance 或 allocation 關聯，請先解除。',
  NODE_IDENTITY_CHANGED: 'Ironic 節點身分與入庫紀錄不符。',
  OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE: 'console 已啟用或節點受保護，請管理員先處理。',
  PHYSICAL_PORT_SET_CHANGED: 'Ironic 實體網卡數量或 MAC 與紀錄不符。',
  UNEXPECTED_VIFS: '節點的 VIF 數量異常，請先核對。',
  VIF_IDENTITY_CHANGED: '固定 IP port 身分與本機紀錄不符。',
  DANGLING_VIF_REQUIRES_OPERATOR_REPAIR: 'VIF 指向不存在的 Neutron port，請先核對。',
  PORT_ALREADY_BOUND: 'Neutron port 仍有其他綁定，請先核對。',
  IP_OR_MAC_CONFLICT: '固定 IP 對應多個 port 或與目前 VIF 不符。',
  IP_IN_USE_BY_PORT: '固定 IP 已被另一筆保留紀錄占用。',
  ORPHAN_PORT_STILL_BOUND: 'Ironic 遺留 port 仍有綁定或身分不符。',
  JOB_IN_PROGRESS: '這台機器有執行中或結果未知的工作，請先核對原工作。',
  OFFLINE_CUSTOMER_HOLD: '客戶機保留尚未結束，請先核對。',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待結束或完成核對。',
  ADMINISTRATIVE_PENDING: '有執行中或結果未知的行政工作，請先核對。',
  LIVE_STATE_DRIFTED: '機器或網路狀態已變更，請重新準備計畫。',
  OFFLINE_REQUEST_INVALID: '離線退出請求欄位不符。',
  OFFLINE_CONFIRMATION_INVALID: '請確認有效計畫、維護窗及完整確認文字。',
  OFFLINE_RECONCILE_INVALID: '只可核對本機結果未知的離線退出工作。',
  OFFLINE_RECONCILE_UNAVAILABLE: '找不到符合條件的封存離線退出收據。',
  OFFLINE_REMOVAL_UNRESOLVED: '此機器仍有未核對完成的離線退出工作，請先處理原工作。',
  OFFLINE_RETRY_REQUIRES_READBACK: '請先唯讀核對原工作，確認 Ironic 節點仍存在。',
  OFFLINE_WRITE_REJECTED: 'OpenStack 已明確拒絕寫入，可重新準備計畫。',
  OFFLINE_FAILED_NO_WRITE: '未送出任何寫入即失敗，可重新查詢後再準備。',
  OFFLINE_RESOLUTION_CONFIRMATION_INVALID: '請輸入本次離線退出工作的完整終結確認文字。',
  OFFLINE_RESOLUTION_REQUIRES_READBACK: '請重新唯讀核對，確認節點仍存在且已不符合離線條件。',
  OFFLINE_CLOSED_PARTIAL: '操作者已終結離線退出，請核對並自行處理已生效的部分變更。',
  OFFLINE_MAINTENANCE_NOT_CONFIRMED: '無法確認節點在 maintenance。',
  OFFLINE_VIF_DETACH_NOT_CONFIRMED: '無法確認 VIF 已解除。',
  OFFLINE_READBACK_MISMATCH: '刪除或保留結果仍有差異，請核對原工作。',
  OFFLINE_RECEIPT_MISMATCH: '退出工作證據與原計畫不符。',
  OFFLINE_RESULT_UNKNOWN: '離線退出結果未確認，請唯讀核對原工作。',
})
export function offlineRemovalError(code, status = 409) {
  return Object.assign(new Error(offlineRemovalReasons[code]), { code, status })
}
export const isOfflineRemovalUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
export function validateOfflineRemovalExecution(value) {
  if (Object.keys(value).some(k=>!['planId','confirmation','exclusiveWindow','idempotencyKey'].includes(k)) ||
      !isOfflineRemovalUuid(value.idempotencyKey) || !isOfflineRemovalUuid(value.planId))
    throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
}
export function validateOfflineRemovalReconciliation(value) {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).some(key=>key!=='jobId') || !isOfflineRemovalUuid(value.jobId))
    throw offlineRemovalError('OFFLINE_REQUEST_INVALID',400)
}
export function storageTarget(value,disks,mode) {
  if(!value || Object.keys(value).some(k=>!['kind','memberWwns'].includes(k)) || value.kind!==(mode==='raid1'?'raid':'disk')
    || !Array.isArray(value.memberWwns) || value.memberWwns.length!==(mode==='raid1'?2:1)
    || new Set(value.memberWwns).size!==value.memberWwns.length
    || value.memberWwns.some(w=>typeof w!=='string'||!disks.some(d=>d.wwn===w))) throw new Error('請明確選擇有效的系統碟或 RAID1 成員')
  return {kind:value.kind,memberWwns:[...value.memberWwns].sort()}
}
export const recycleNetworkErrors = new Set(['DANGLING_VIF_REQUIRES_OPERATOR_REPAIR','IP_OR_MAC_CONFLICT','IP_IN_USE_BY_PORT',
  'MAC_ALREADY_USED','PORT_ALREADY_BOUND','NETWORK_POLICY_CHANGED','VIF_IDENTITY_CHANGED',
  'VIF_NOT_ATTACHED','UNEXPECTED_VIFS','PHYSICAL_PORT_SET_CHANGED','PROVIDE_NOT_CONFIRMED'])
export function stableSnapshot(value) {
  if (!value) return null
  const { node, vifs } = value
  return { node, vifs }
}
export function snapshotHash(value) { return createHash('sha256').update(JSON.stringify(stableSnapshot(value))).digest('hex') }
// Ironic keeps the intended target on its failure states (clean failed → manageable,
// deploy failed → active) although nothing runs; any other target is still in progress.
export function settledTarget(n) {
  return !n.target_provision_state || (n.provision_state==='clean failed' && n.target_provision_state==='manageable')
    || (n.provision_state==='deploy failed' && n.target_provision_state==='active')
}
export function retryIdle(snapshot) {
  const n = snapshot?.node
  return !!n && ['manageable','available','clean failed','deploy failed','active'].includes(n.provision_state)
    && !n.reservation && settledTarget(n) && !n.target_power_state
    && !n.allocation_uuid && !n.instance_uuid
}
export function registrationRetryIdle(snapshot) {
  const n=snapshot?.node
  const hasStep=value=>value!=null && !(typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===0)
  return !!n && ['enroll','manage failed'].includes(n.provision_state)
    && !n.reservation && !n.target_provision_state && !n.target_power_state
    && (n.maintenance == null || typeof n.maintenance === 'boolean')
    && !n.allocation_uuid && !n.allocation_id && !n.instance_uuid && !n.instance_id
    && !hasStep(n.clean_step) && !hasStep(n.deploy_step) && !hasStep(n.service_step)
}
export function inventoryFresh(inventory) {
  const at=Date.parse(inventory?.report?.captured_at)
  return Number.isFinite(at) && Date.now()-at<=30*60_000 && at-Date.now()<=60_000
}
// Mirrors storage-kit inventory_disks(); remote validation rejects anything this accepts differently.
export function approvalDisks(inventory,nodeUuid) {
  const r=inventory?.report
  if(!r) throw new Error('尚無這台機器的盤點報告，請先完成第 3 步硬體盤點。')
  if(r.node_uuid!==nodeUuid) throw new Error('盤點報告不屬於這台機器，不能核定。')
  if(r.schema_version!=='aidc-hardware-inventory/v1' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.run_id ?? '')) throw new Error('盤點報告格式不符，不能核定。')
  if(r.cpu?.architecture!=='x86_64') throw new Error('目前核准映像與流程只支援 x86_64，不能核定此機器（'+(r.cpu?.architecture ?? '未知架構')+'）。')
  if(!inventoryFresh(inventory)) throw new Error('盤點已超過 30 分鐘，請先在第 3 步重新盤點再核定。')
  if(!/^[0-9a-f]{64}$/.test(inventory.report_sha256 ?? '')) throw new Error('盤點報告缺少摘要，不能核定。')
  if(r.coverage?.disks!=='complete' || r.disks?.status!=='complete') throw new Error('本次盤點的磁碟資料不完整，不能核定。')
  const devices=r.disks?.devices
  if(!Array.isArray(devices) || !devices.length) throw new Error('本次盤點沒有回報任何磁碟，不能核定。')
  for(const d of devices) {
    const label=[d?.model,d?.serial].filter(x=>typeof x==='string'&&x).join(' ')||'未知磁碟'
    if(!['wwn','serial','model','transport'].every(k=>typeof d?.[k]==='string' && d[k].trim())) throw new Error('有磁碟缺少 WWN、序號、型號或介面，不能核定：'+label)
    if(!Number.isSafeInteger(d.size_bytes) || d.size_bytes<=0) throw new Error('有磁碟容量資料不符，不能核定：'+label)
    if(d.status!=='complete' || d.read_only!==false || d.removable!==false) throw new Error('有磁碟為唯讀、可移除或資料不完整（例如虛擬媒體），不能核定：'+label)
    if(!['nvme','sata'].includes(d.transport)) throw new Error('目前擦除只支援 NVMe／SATA，不能核定：'+label+'（'+d.transport+'）')
  }
  for(const key of ['wwn','serial']) if(new Set(devices.map(d=>d[key])).size!==devices.length) throw new Error('盤點中有重複的磁碟 '+key+'，不能核定。')
  return devices.map(d=>({wwn:d.wwn,serial:d.serial,model:d.model,transport:d.transport,size_bytes:d.size_bytes})).sort((a,b)=>a.wwn<b.wwn?-1:a.wwn>b.wwn?1:0)
}
export const earlyRecycleNotice = '本輪尚未交付驗收，回收會中止本輪'
export const invalidRecycleAcceptance = '驗收紀錄不完整或不屬於這台機器的本輪流程，請先重新完成第 7 步驗收。'
function earlyRecycleBlock(node, enrolled, inventoryOnly, context) {
  if (inventoryOnly || context.disksApproved === false) return '磁碟尚未核定，如需移除機器請使用第 9 步「退出」。'
  if (!enrolled) return '請先完成機器入庫。'
  if (context.burninOpen) return CUSTOMER_HOLD_REASON
  if (context.pending) return '目前有工作執行中或結果待核對。'
  if (node?.provision_state === 'clean failed') return '清洗失敗，請先在原步驟重新嘗試並恢復閒置狀態。'
  if (!['active','available','manageable','deploy failed'].includes(node?.provision_state) ||
      node.maintenance !== false || node.reservation || node.target_power_state || node.target_provision_state ||
      node.allocation_uuid || node.instance_uuid || node.allocation_id || node.instance_id ||
      [node.clean_step,node.deploy_step,node.service_step].some(step=>step && Object.keys(step).length)) return '需要閒置、無目標狀態且非 maintenance 的可退役機器。'
  return ''
}
export function stagesFor({ enrolled, snapshot, jobs, hardwareEnabled, accepted, inventory, removable = true, inventoryOnly = false, customerHold = false, recycleContext = {} }) {
  jobs=jobs.filter(j=>!['burnin','burnin_finish'].includes(j.action))
  const done = new Set(jobs.filter(j => j.status === 'completed').map(j => j.action))
  if (enrolled) done.add('enroll')
  if (accepted) done.add('accept')
  const ongoing = jobs.find(j => ['queued', 'running'].includes(j.status))
  const unresolved = jobs.find(j => j.status === 'unknown' && !j.retriedBy)
  const latest = new Map()
  for (const j of jobs) if (!latest.has(j.action)) latest.set(j.action, j)
  const n = snapshot?.node
  const delivered = (accepted != null && accepted !== false) || done.has('accept') || recycleContext.previousAcceptance
  const closed = recycleContext.closedEarly || jobs.some(j=>j.action==='recycle' && j.earlyRecycle && j.status==='completed')
  return order.map((id, i) => {
    const a = actions[id]
    const j = latest.get(id)
    const earlyRecycle = id==='recycle' && !delivered
    const retryOf = j && ['failed','unknown'].includes(j.status) && !j.retriedBy ? j.id : undefined
    const networkOnly = id === 'recycle' && !!retryOf && (recycleNetworkErrors.has(j.result) || j.resumeNetworkOnly===true)
    const refreshInventory=id==='inspect' && (done.has('inspect') || j?.refreshInventory===true) && !done.has('deploy') && !done.has('recycle')
    const currentAction = refreshInventory ? {...a,title:'重新硬體盤點',buttonLabel:'重新盤點',description:'保留擦除、RAID 與流程紀錄，啟動 IPA 取得新盤點；原為 available 時恢復部署網路及 available。'} : networkOnly ? { ...a,title:'回收網路續作',destructive:false,
      description:'核對原回收擦除證據，僅重新盤點、修復 VIF 並回到 available；不重擦磁碟。' } : a
    if (retryOf) done.delete(id)
    let reason = '', enabled = true
    if (customerHold && customerHoldFenced.has(id)) { enabled = false; reason = CUSTOMER_HOLD_REASON }
    else if (ongoing) { enabled = false; reason = '目前已有工作執行中。' }
    else if (unresolved && unresolved.id !== retryOf) { enabled = false; reason = unresolved.action === 'power' ? '上次電源操作結果未確認；請到 KVM 分頁按「核對電源狀態」。' : '請先重新嘗試上次未完成的步驟。' }
    else if (id === 'decommission') {
      // A deployed machine leaves only after recycle; a new machine still in inventory mode may leave
      // at any idle point, including an enrollment record that never became manageable.
      const tidy = retryIdle(snapshot) && ['available','manageable'].includes(n?.provision_state) && n?.power_state === 'power off' && !n?.maintenance
      if (!removable) { enabled = false; reason = '固定控制節點不支援從 Demo 移除。' }
      else if (done.has(id)) { enabled = false; reason = '機器已退出並刪除。' }
      else if (!inventoryOnly && !done.has('recycle')) { enabled = false; reason = '請先完成第 8 步「退役與回收入池」；不刪除仍在使用或尚未擦除的機器。' }
      else if (!hardwareEnabled) { enabled = false; reason = '操作服務尚未啟用，請聯絡管理員。' }
      else if (retryOf && !snapshot) { /* the node may already be gone: the retry only confirms, never deletes again */ }
      else if (!snapshot) { enabled = false; reason = '尚未取得目前機器狀態，請先更新。' }
      else if (!tidy && !(inventoryOnly && registrationRetryIdle(snapshot))) { enabled = false; reason = '需要閒置、關機、非 maintenance 的 available／manageable 節點。' }
    }
    else if (retryOf && !a.local && !retryIdle(snapshot)) { enabled = false; reason = '需先取得最新閒置狀態；機器仍在執行或狀態無法確認。' }
    else if (networkOnly && (n?.provision_state!=='manageable' || n?.power_state!=='power off' || n?.maintenance)) { enabled=false;reason='網路續作需要 manageable、關機且非 maintenance；不會自動退役或強制關機。' }
    else if (refreshInventory && (!retryIdle(snapshot) || !['manageable','available'].includes(n?.provision_state) || n?.power_state!=='power off' || n?.maintenance)) {enabled=false;reason='重新盤點需要閒置、關機、非 maintenance 的 manageable／available 節點。'}
    else if (done.has(id) && !refreshInventory) {
      enabled = false
      reason = id === 'deploy'
        ? accepted ? 'Ironic 部署流程已完成；本輪人工開機與交付驗收已完成。' : 'Ironic 部署流程已完成；OS 開機、系統碟與 RAID 狀態仍待人工驗收。'
        : '本次流程已完成此步驟。'
    }
    else if (closed) { enabled=false; reason='本輪已回收，請開始新一輪生命週期。' }
    else if (id==='recycle' && delivered && !networkOnly && recycleContext.validAcceptance===false) { enabled=false; reason=invalidRecycleAcceptance }
    else if (!earlyRecycle && i && !done.has(order[i - 1])) { enabled = false; reason = '請先完成上一個步驟。' }
    else if (!a.local && !hardwareEnabled) { enabled = false; reason = '操作服務尚未啟用，請聯絡管理員。' }
    else if (!a.local && !snapshot) { enabled = false; reason = '尚未取得目前機器狀態，請先更新。' }
    else if (!retryOf && !refreshInventory && id === 'inspect' && n?.provision_state !== 'manageable') { enabled = false; reason = '需要 manageable 狀態。' }
    else if (!retryOf && ['erase', 'ready', 'deploy'].includes(id) && !inventoryFresh(inventory)) {
      enabled = false; reason = '磁碟盤點已過期或缺失，請在第 3 步按「重新盤點」取得新資料。'
    }
    else if (!retryOf && id === 'deploy' && n?.provision_state !== 'available') { enabled = false; reason = '需要 available 狀態。' }
    else if (id === 'accept' && n?.provision_state !== 'active') { enabled = false; reason = 'Ironic 尚未完成 active 交接，不能直接標成交付。' }
    if (earlyRecycle && enabled) {
      reason = earlyRecycleBlock(n,enrolled,inventoryOnly,recycleContext)
      enabled = !reason
    }
    let status = done.has(id) ? 'completed' : enabled ? 'ready' : 'pending'
    if (j && !done.has(id)) status = j.status === 'queued' ? 'running' : j.status
    if(refreshInventory && enabled && !retryOf) status=inventoryFresh(inventory)?'completed':'ready'
    if (!enabled && !done.has(id) && !['failed', 'unknown', 'running'].includes(status) && i === 0) status = 'blocked'
    return { id, ...currentAction, enabled, reason, status, ...(earlyRecycle?{earlyRecycle:true}:{}), ...(retryOf ? {retryOf, buttonLabel:networkOnly?'只續作網路（不重擦）':'重新嘗試'} : {}),...(networkOnly?{networkOnly:true}:{}),...(refreshInventory?{refreshInventory:true}:{}) }
  })
}
export function preparePlan(action, state, snapshot, disks, storageMode) {
  const stage = state.stages.find(s => s.id === action)
  if (!stage?.enabled || action === 'accept') throw new Error(stage?.reason || '此操作目前不可執行')
  const destructive = stage.destructive
  const plan = { id: randomUUID(), action, title: stage.title, nodeName: state.machine.name,
    confirmation: `${destructive ? '覆寫並執行' : '確認執行'} ${state.machine.name} ${stage.title}`,
    expiresAt: new Date(Date.now() + 120_000).toISOString(), destructive,
    ...(stage.earlyRecycle?{earlyRecycle:true}:{}),
    ...(stage.retryOf ? {retryOf:stage.retryOf} : {}),
    ...(stage.refreshInventory?{refreshInventory:true,storageMode:state.capabilities.storageMode}:{}),
    effects: stage.refreshInventory ? [stage.description,'這是新盤點工作，不延長舊報告時間，不擦除、不刪除或重建 RAID、不部署 OS。',
      '原為 available 時先轉為 manageable，核對並解除舊 VIF 後啟動 IPA；完成後重新準備固定 IP／VIF，恢復 available。',
      '保留既有擦除／RAID receipt 與已完成階段，失敗保留原紀錄，不自動重送；仍需新確認與獨佔維護窗。'] : stage.networkOnly ? [stage.description,
      '讀取並重新驗證原回收工作完整的擦除報告、指定磁碟集合與盤點證據；證據改變或缺失即停止，不退回完整回收。',
      '只解除此節點已核對的舊／孤兒 VIF 參照，重新啟動 IPA 做唯讀硬體盤點，再建立或復用指定 IP 的 port。',
      '不執行 retire、磁碟擦除、RAID 刪除／建立或 OS 部署；仍需新的確認及獨佔維護時段。'] : [stage.description, ...(!stage.local ? ['使用目前核准的最新 IPA（'+currentIpa.label+'）；執行時核對雜湊並更新節點的 deploy ramdisk。'] : []),
      ...(stage.retryOf ? ['本次建立全新工作，保留原失敗與部分成功紀錄，不續跑舊 run。',
        ...(state.capabilities.inventoryOnly && action==='prepare' ? ['只在本次執行確認後才補齊已核准 IPA；必要時解除 maintenance，回讀核對成功後再轉為 manageable。不會自動重送原工作。'] : []),
        ...(snapshot?.node.maintenance ? ['本次確認後解除此節點的 maintenance 維護標記；請確認獨佔維護窗。'] : []),
        '必要時將失敗狀態恢復為 manageable、要求正常關機並重新盤點；只有在確認時勾選「OS 未回應 ACPI 時改為強制關機」才會強制關機。', ...(['erase','recycle'].includes(action) ? ['全部已核定磁碟都可能重新擦除，包含上次已完成的磁碟；已核對的 OS RAID 也可能重建。'] : [])] : []),
      ...(action === 'prepare' ? ['本步會解除舊部署關聯，不擦除磁碟；只有在確認時勾選「OS 未回應 ACPI 時改為強制關機」才會強制關機。'] : []),
      ...(action === 'recycle' ? ['先要求 OS 正常關機（ACPI）；只有在確認時勾選「OS 未回應 ACPI 時改為強制關機」才會在逾時後強制關機。'] : []),
      ...(action === 'decommission' ? ['解除此節點已核對的 VIF，刪除固定 IP '+(state.machine.deploymentIp ?? '')+' 的 Neutron port，以及 Ironic 為此節點留下、未綁定的 port；刪除後讀回確認。',
        '轉回 manageable／關機後，接著刪除 Ironic 節點紀錄（含網卡登錄），讀回確認不存在後移除機器卡片；歷史工作保留。',
        '不開關機、不擦除磁碟。刪除後無法復原；要再使用這台機器須重新入庫。'] : []),
      ...(['inspect','erase'].includes(action) ? ['IPA 清洗前核對並解除此節點的舊 VIF 參照，不刪除 Neutron port；第 5 步重新準備網路。'] : []),
      ...(action === 'ready' ? ['若舊 VIF 指向已不存在的 Neutron port，核對閒置節點後解除孤兒參照，再準備固定 IP／VIF；不重擦、不重組 RAID。'] : []),
      ...(['erase', 'recycle'].includes(action) ? [`全機 ${disks.length} 顆已核定磁碟上的資料會永久清除；不會自動重試。`] : []),
      ...(action === 'deploy' ? [storageMode === 'raid1' ? '部署至兩顆成員組成的 OS RAID1；未把陣列建立當成同步或開機驗收。' : '只寫入指定 OS 碟；其他磁碟不寫 OS。', '部署前啟用並讀回 disable_power_off。'] : []),
      ...(action === 'erase' ? [storageMode === 'raid1' ? '擦除後以 agent 原生 create_configuration 建立兩顆 OS RAID1；同步與開機另行驗收。' : '只擦除，不建立 RAID；後續部署至指定單碟。'] : [])],
    // A powered-on host is shut down by prepare/recycle and by retries that recover it first.
    shutdownMayBeNeeded: ['prepare','recycle'].includes(action) || (!!stage.retryOf && ['inspect','erase','ready','deploy'].includes(action)),
    disks, ...(stage.networkOnly?{resumeNetworkOnly:true,storageMode:'direct'}:{}), ...(['erase','deploy'].includes(action) ? {storageMode} : {}), snapshotHash: snapshotHash(snapshot),
  }
  if (stage.earlyRecycle) plan.effects.unshift(earlyRecycleNotice)
  if (action==='recycle' && snapshot?.node?.provision_state==='active') plan.effects.push('這台目前是 active，回收會結束現有 OS。')
  return plan
}
export function verifyConfirmation(plan, value) {
  if (!plan || plan.consumed || !Number.isFinite(Date.parse(plan.expiresAt)) || Date.parse(plan.expiresAt) <= Date.now()) throw new Error('計畫已使用或過期，請重新準備')
  if (['burnin','burnin_finish'].includes(plan.action)) {
    const active = plan.origin === 'active', start = plan.action === 'burnin'
    const keys = ['planId','idempotencyKey','confirmation','exclusiveWindow',
      ...(active ? (start ? ['customerDowntime','forceOffFallback'] : ['powerOnAfter']) : ['overwriteDisks'])]
    const optional = start ? value.forceOffFallback : value.powerOnAfter
    if (Object.keys(value).some(key=>!keys.includes(key)) || value.confirmation!==plan.confirmation
        || value.exclusiveWindow!==true || (!active && Object.hasOwn(value,'overwriteDisks') && value.overwriteDisks!==false)
        || (active && start && value.customerDowntime!==true) || (optional!==undefined && typeof optional!=='boolean'))
      throw new Error('跑測確認欄位不符')
    return
  }
  if (isCustomerHoldAction(plan.action)) {
    const start = plan.action === 'hold_start', release = plan.action === 'hold_release'
    const keys = ['planId','idempotencyKey', ...(release ? ['releaseAcknowledged'] :
      ['confirmation','exclusiveWindow', ...(start ? ['customerDowntime','forceOffFallback'] : ['powerOnAfter'])])]
    const optional = start ? value.forceOffFallback : value.powerOnAfter
    if (Object.keys(value).some(k => !keys.includes(k))
        || (release ? value.releaseAcknowledged !== true : value.confirmation !== plan.confirmation || value.exclusiveWindow !== true)
        || (start && value.customerDowntime !== true) || (optional !== undefined && typeof optional !== 'boolean')) {
      throw new Error('客戶機檢測確認欄位不符')
    }
    return
  }
  if (['customerDowntime','releaseAcknowledged','powerOnAfter'].some(k => Object.hasOwn(value,k))) throw new Error('客戶機檢測確認欄位不符')
  if (value.confirmation !== plan.confirmation || value.exclusiveWindow !== true || (plan.destructive && value.overwriteDisks !== true)) {
    throw new Error('請完整輸入確認文字，並確認維護窗及磁碟覆寫範圍')
  }
}

export const BURNIN_DEADLINES={0:1800,1:1200,2:2700,3:9000,4:21600}
export function burninEligibility({snapshot,image,inventoryOnly=false,pending=null,unfinished=false}) {
  if(!image)return '尚未設定跑測映像'
  if(inventoryOnly)return '請先完成硬體盤點及儲存核定'
  if(pending)return '請先完成執行中或結果未知的工作'
  if(unfinished)return '請先結束尚未收尾的跑測'
  const n=snapshot?.node
  if(!n || n.provision_state!=='available' || n.deploy_interface!=='direct' || n.power_state!=='power off'
    || n.maintenance || n.reservation || n.target_provision_state || n.target_power_state || n.instance_uuid
    || n.allocation_uuid || n.automated_clean!==false || snapshot.vifs?.length!==1)return '需要 available、direct、關機、停用自動清洗及單一 VIF，且沒有其他操作或部署關聯'
  return ''
}
