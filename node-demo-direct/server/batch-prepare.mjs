import { CUSTOMER_HOLD_REASON } from './domain.mjs'
import { batchDigest, batchError, only, uuid, MAX_BATCH_NODES } from './batch-core.mjs'
import { snapshotHash } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'

const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對批次回收節點與參數') }
function parse(input) {
  if (!only(input, ['members','concurrency','forceOffFallback']) || !Array.isArray(input.members)
      || (input.forceOffFallback !== undefined && typeof input.forceOffFallback !== 'boolean')
      || !input.members.every(m => only(m, ['nodeUuid']) && uuid(m.nodeUuid))) invalid()
  return {...input,forceOffFallback:input.forceOffFallback ?? false}
}

export function batchPreparePreflight(input, fleet, { now = Date.now() } = {}) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || input.nodeUuids.length > MAX_BATCH_NODES || !input.nodeUuids.every(uuid)
      || new Set(input.nodeUuids.map(id => id.toLowerCase())).size !== input.nodeUuids.length) invalid()
  const nodes = input.nodeUuids.map(raw => {
    const nodeUuid = raw.toLowerCase()
    const row = { nodeUuid, eligible:false, reasons:[], warnings:[], provisionState:null, powerState:null, newMachine:false }
    const add = (code,message) => row.reasons.push({code,message})
    if (fleet.administrativePending()) { add('ADMINISTRATIVE_PENDING','行政工作進行中'); return row }
    const c = fleet.controllers.get(nodeUuid)
    if (!c || c.profile.nodeUuid !== nodeUuid) { add('NODE_NOT_FOUND','找不到指定節點'); return row }
    const {store} = c, snapshot = store.get('snapshot'), node = snapshot?.node, pending = store.unresolved()
    const enrolled = store.get('enrolled',false) === true
    const age = now-Date.parse(snapshot?.checkedAt), controllerAge = now-Date.parse(c.checkedAt)
    const fresh = c.connected === true && !!node && age >= -60_000 && age <= 60_000 && controllerAge <= 60_000
    row.provisionState = node?.provision_state ?? null
    row.powerState = node?.power_state ?? null
    row.newMachine = c.profile.inventoryOnly === true
    if (store.customerHoldState?.().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
    if (!enrolled) add('NODE_NOT_ENROLLED','請先完成機器入庫')
    if (!c.hardwareEnabled) add('HARDWARE_DISABLED','操作服務尚未啟用')
    if (pending?.status === 'unknown') add('JOB_UNKNOWN','上次操作結果不明，請先逐台核對')
    else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS','本機正在受理或執行工作')
    if (store.get('burninOpen')) add('BURNIN_OPEN',CUSTOMER_HOLD_REASON)
    if (!fresh) add('SNAPSHOT_REFRESH_REQUIRED','需更新狀態')
    else if (node.uuid !== nodeUuid || node.name !== c.profile.nodeName) add('SNAPSHOT_IDENTITY_MISMATCH','節點快照身分不符')
    const stage = c.state().stages.find(s => s.id === 'prepare')
    if (!stage.enabled) add('PREPARE_STAGE_UNAVAILABLE',stage.reason)
    if (stage.retryOf) add('PREPARE_RETRY_SINGLE_NODE','上次回收未完成，請到單機頁重新嘗試')
    if (row.provisionState === 'active') row.warnings.push({code:'ACTIVE_OS_WILL_STOP',message:'這台目前是 active，回收會結束現有 OS'})
    if (row.powerState === 'power on') row.warnings.push({code:'POWER_ON_SHUTDOWN',message:'這台開機中，回收會先要求正常關機'})
    row.eligible = row.reasons.length === 0
    return row
  })
  return {eligible:nodes.every(n => n.eligible),nodes}
}

function capture(request,fleet,{ipaBaseline=currentIpa}={}) {
  const result = batchPreparePreflight({nodeUuids:request.members.map(m => m.nodeUuid)},fleet)
  if (!result.eligible) return {...result,plan:null}
  return {...result,concurrency:request.concurrency,forceOffFallback:request.forceOffFallback,ipaBaseline:structuredClone(ipaBaseline),
    members:result.nodes.map(row => {
      const {profile,store} = fleet.controllers.get(row.nodeUuid)
      return {nodeUuid:row.nodeUuid,nodeName:profile.nodeName,cycleNumber:store.cycleNumber(),
        profileHash:batchDigest(profile),snapshotHash:snapshotHash(store.get('snapshot')),
        provisionState:row.provisionState,powerState:row.powerState,newMachine:row.newMachine,warnings:row.warnings}
    })}
}

export const prepareBatchAction = Object.freeze({
  id:'prepare',planAction:'batch_prepare',jobAction:'prepare',
  consent:Object.freeze(['exclusiveWindow','overwriteDisks']),privateFields:Object.freeze([]),
  executeFlags:Object.freeze({exclusiveWindow:true,overwriteDisks:true}),parse,preflight:batchPreparePreflight,capture,
  confirmation: frozen => 'PREPARE '+frozen.members.length,
  driftView: frozen => ({...frozen,members:frozen.members.map(({warnings,...identity})=>identity)}),
  async prepare({plan,frozen,controller,fleet}) {
    const current = capture({...plan.request,members:[{nodeUuid:frozen.nodeUuid}]},fleet)
    // Warnings are a frozen display snapshot, not an admission identity.
    const {warnings: ignoredFrozenWarnings, ...frozenIdentity} = frozen
    const {warnings: ignoredCurrentWarnings, ...currentIdentity} = current.members?.[0] ?? {}
    if (!current.eligible || batchDigest(currentIdentity) !== batchDigest(frozenIdentity)
        || current.forceOffFallback !== plan.forceOffFallback || batchDigest(current.ipaBaseline) !== batchDigest(plan.ipaBaseline)) {
      throw batchError(409,'BATCH_MEMBER_DRIFT','本機回收基準已變更，請重新準備')
    }
    return controller.prepare('prepare')
  },
  verify({frozen,child,controller}) {
    const saved = controller.store.getPlan(child.id)
    if (!saved || saved.action !== 'prepare' || saved.nodeUuid !== frozen.nodeUuid
        || saved.cycleNumber !== frozen.cycleNumber || saved.profileHash !== controller.profileHash
        || batchDigest(controller.profile) !== frozen.profileHash || saved.snapshotHash !== frozen.snapshotHash
        || saved.retryOf || saved.destructive !== true || saved.shutdownMayBeNeeded !== true) {
      throw batchError(409,'BATCH_CHILD_PLAN_MISMATCH','子計畫與回收凍結值不符')
    }
  },
  matchesChild: (frozen,child,job) => Boolean(child && child.action === 'prepare' && child.nodeUuid === frozen.nodeUuid
    && child.cycleNumber === frozen.cycleNumber && job.cycle_number === frozen.cycleNumber),
  // Controller currently persists this evidence only for deploy. Missing or
  // contradictory evidence must stop prepare dispatch.
  failureOutcome(controller,job) {
    const outcome=controller.store.get('jobWriteOutcome:' + job.id)
    return {code:'BATCH_PREPARE_FAILED',unsafe:!(outcome?.writesStarted===false && outcome.writeApplied!==true)}
  },
  childExecuteOptions: ({plan}) => ({forceOffFallback:plan.forceOffFallback}),
  memberMessage: status => status === 'succeeded' ? '已回收至 manageable，可進行硬體盤點' : null,
  batchFields: plan => ({ipaBaseline:plan.ipaBaseline,forceOffFallback:plan.forceOffFallback}),
})
