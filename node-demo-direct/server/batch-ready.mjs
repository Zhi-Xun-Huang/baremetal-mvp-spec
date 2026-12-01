import { commonGate, frozenBase, parsePreflightIds, childBase, verifyChildBase } from './batch-gate.mjs'
import { batchDigest, batchError, only, uuid } from './batch-core.mjs'
import { stagesFor } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'
import { networkPreparationInvalidation, networkReadyAfterPartial, networkStageJobs, PARTIAL_IP_RELEASE_MESSAGE } from './batch-ip.mjs'

const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對批次網路準備節點與參數') }
function parse(input) {
  if (!only(input, ['members','concurrency']) || !Array.isArray(input.members)
      || !input.members.every(m => only(m, ['nodeUuid']) && uuid(m.nodeUuid))) invalid()
  return input
}

// Controller.state's ready projection, without calling state() (which reads
// ConfigDrive for presentation). No inspect-specific refresh/retry overrides
// apply to ready; inventoryOnly disables it with the same single-node reason.
function readyStage(c, snapshot, enrolled) {
  const inventory = c.store.get('inventory')
  const cycleNumber = c.store.cycleNumber()
  const cycleJobs = c.store.jobs().filter(j => !['burnin','burnin_finish'].includes(j.action) && j.cycleNumber === cycleNumber)
  const invalidation = networkPreparationInvalidation(c.store, cycleNumber)
  const stage = stagesFor({ enrolled, snapshot,
    jobs: networkStageJobs(invalidation, cycleJobs),
    hardwareEnabled: c.hardwareEnabled, accepted: c.store.get('acceptance'), inventory,
    removable: c.profile.registeredNode === true, inventoryOnly: c.profile.inventoryOnly === true,
  }).find(s => s.id === 'ready')
  if (c.profile.inventoryOnly) return { ...stage, enabled:false, reason:inventory
    ? '已取得本次盤點；尚需依這台機器的磁碟核定擦除與部署設定。'
    : '請先完成新機盤點，再核定這台機器的擦除與部署設定。' }
  if (invalidation?.partial && !networkReadyAfterPartial(snapshot)) {
    return { ...stage, enabled: false, reason: stage.reason || PARTIAL_IP_RELEASE_MESSAGE }
  }
  return stage
}

export function batchReadyPreflight(input, fleet, { now = Date.now() } = {}) {
  const nodes = parsePreflightIds(input, invalid).map(nodeUuid => {
    const row = { nodeUuid, eligible:false, reasons:[], warnings:[], provisionState:null }
    const add = (code,message) => row.reasons.push({code,message})
    const { controller: c, snapshot, node, enrolled, controllerAge, reasons } = commonGate(fleet, nodeUuid, now)
    row.reasons.push(...reasons)
    if (!c) return row
    row.provisionState = node?.provision_state ?? null
    const { store } = c
    const live = c.connected && c.checkedAt && controllerAge <= 60_000
    const stage = readyStage(c, live ? snapshot : null, enrolled)
    if (!stage.enabled) add('READY_STAGE_UNAVAILABLE',stage.reason)
    if (stage.retryOf) add('READY_RETRY_SINGLE_NODE','上次網路準備未完成，請到單機頁重新嘗試')
    const remaining = Date.parse(store.get('inventory')?.report?.captured_at) + 30*60_000 - now
    if (remaining > 0 && remaining < 10*60_000) row.warnings.push({ code:'INVENTORY_EXPIRING',
      message:`盤點將於 ${Math.ceil(remaining/60_000)} 分鐘內過期，過期後這台會在入場時被擋下` })
    row.eligible = row.reasons.length === 0
    return row
  })
  return {eligible:nodes.every(n => n.eligible),nodes}
}

function capture(request,fleet,{ipaBaseline=currentIpa}={}) {
  const result = batchReadyPreflight({nodeUuids:request.members.map(m => m.nodeUuid)},fleet)
  if (!result.eligible) return {...result,plan:null}
  return {...result,concurrency:request.concurrency,ipaBaseline:structuredClone(ipaBaseline),
    members:result.nodes.map(row => {
      const base = frozenBase(row.nodeUuid, fleet.controllers.get(row.nodeUuid))
      return { ...base,
        provisionState:row.provisionState,warnings:row.warnings}
    })}
}

export const readyBatchAction = Object.freeze({
  id:'ready',planAction:'batch_ready',jobAction:'ready',
  consent:Object.freeze(['exclusiveWindow']),privateFields:Object.freeze([]),
  executeFlags:Object.freeze({exclusiveWindow:true}),parse,preflight:batchReadyPreflight,capture,
  confirmation: frozen => 'READY '+frozen.members.length,
  driftView: frozen => ({...frozen,members:frozen.members.map(({warnings,...identity})=>identity)}),
  async prepare({plan,frozen,controller,fleet}) {
    const current = capture({...plan.request,members:[{nodeUuid:frozen.nodeUuid}]},fleet)
    // Warnings are a frozen display snapshot, not an admission identity. The
    // expiry countdown may change or appear while this batch waits for a slot.
    const {warnings: ignoredFrozenWarnings, ...frozenIdentity} = frozen
    const {warnings: ignoredCurrentWarnings, ...currentIdentity} = current.members?.[0] ?? {}
    if (!current.eligible || batchDigest(currentIdentity) !== batchDigest(frozenIdentity)
        || batchDigest(current.ipaBaseline) !== batchDigest(plan.ipaBaseline)) {
      throw batchError(409,'BATCH_MEMBER_DRIFT','本機網路準備基準已變更，請重新準備')
    }
    return controller.prepare('ready')
  },
  verify({frozen,child,controller}) {
    const saved = controller.store.getPlan(child.id)
    if (!verifyChildBase('ready', frozen, saved, controller) || saved.destructive !== false) {
      throw batchError(409,'BATCH_CHILD_PLAN_MISMATCH','子計畫與網路準備凍結值不符')
    }
  },
  matchesChild: (frozen,child,job) => childBase('ready', frozen, child) && job.cycle_number === frozen.cycleNumber,
  failureOutcome: () => ({code:'BATCH_READY_FAILED',unsafe:false}),
  memberMessage: status => status === 'succeeded' ? '網路準備完成，機器已轉為 available，可批次部署' : null,
  batchFields: plan => ({ipaBaseline:plan.ipaBaseline}),
})
