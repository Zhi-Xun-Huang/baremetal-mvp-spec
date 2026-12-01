import { commonGate, frozenBase, parsePreflightIds, childBase, verifyChildBase } from './batch-gate.mjs'
import { batchDigest, batchError, only, uuid } from './batch-core.mjs'
import { currentIpa } from './ipa-baseline.mjs'

const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對批次回收節點與參數') }
function parse(input) {
  if (!only(input, ['members','concurrency','forceOffFallback']) || !Array.isArray(input.members)
      || (input.forceOffFallback !== undefined && typeof input.forceOffFallback !== 'boolean')
      || !input.members.every(m => only(m, ['nodeUuid']) && uuid(m.nodeUuid))) invalid()
  return {...input,forceOffFallback:input.forceOffFallback ?? false}
}

export function batchPreparePreflight(input, fleet, { now = Date.now() } = {}) {
  const nodes = parsePreflightIds(input, invalid).map(nodeUuid => {
    const row = { nodeUuid, eligible:false, reasons:[], warnings:[], provisionState:null, powerState:null, newMachine:false }
    const add = (code,message) => row.reasons.push({code,message})
    const { controller: c, node, reasons } = commonGate(fleet, nodeUuid, now)
    row.reasons.push(...reasons)
    if (!c) return row
    row.provisionState = node?.provision_state ?? null
    row.powerState = node?.power_state ?? null
    row.newMachine = c.profile.inventoryOnly === true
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
      const base = frozenBase(row.nodeUuid, fleet.controllers.get(row.nodeUuid))
      return { ...base,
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
    if (!verifyChildBase('prepare', frozen, saved, controller) || saved.destructive !== true || saved.shutdownMayBeNeeded !== true) {
      throw batchError(409,'BATCH_CHILD_PLAN_MISMATCH','子計畫與回收凍結值不符')
    }
  },
  matchesChild: (frozen,child,job) => childBase('prepare', frozen, child) && job.cycle_number === frozen.cycleNumber,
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
