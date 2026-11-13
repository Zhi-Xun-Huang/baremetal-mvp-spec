import { CUSTOMER_HOLD_REASON } from './domain.mjs'
import { batchDigest, batchError, only, uuid, MAX_BATCH_NODES } from './batch-core.mjs'
import { snapshotHash, stagesFor } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'

function invalidInput() {
  throw batchError(400, 'BATCH_INPUT_INVALID', '請核對批次盤點節點與參數')
}

function parse(input) {
  if (!only(input, ['members', 'concurrency']) || !Array.isArray(input.members)
      || !input.members.every(member => only(member, ['nodeUuid']) && uuid(member.nodeUuid))) invalidInput()
  return input
}

// Mirrors Controller.state's inspect stage, including discovery-only machines.
// In particular, a discovery-only refresh never restores an old deployment VIF.
function inspectStage(controller, snapshot, enrolled, pending) {
  const { store, profile } = controller
  let stage = stagesFor({
    enrolled, snapshot, jobs: store.jobs().filter(job => job.cycleNumber === store.cycleNumber()),
    hardwareEnabled: controller.hardwareEnabled, accepted: store.get('acceptance'),
    inventory: store.get('inventory'), quarantine: pending?.status === 'unknown',
    removable: profile.registeredNode === true, inventoryOnly: profile.inventoryOnly === true,
  }).find(stage => stage.id === 'inspect')
  if (profile.inventoryOnly) {
    stage = { ...stage, refreshInventory: false }
    if (snapshot?.node.provision_state === 'available') {
      stage.enabled = false
      stage.reason = '新機重新盤點目前需 manageable／關機，不能沿用舊機網路復原流程。'
    }
  }
  return stage
}

export function batchInspectPreflight(input, fleet, { now = Date.now() } = {}) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || input.nodeUuids.length > MAX_BATCH_NODES || !input.nodeUuids.every(uuid)
      || new Set(input.nodeUuids.map(id => id.toLowerCase())).size !== input.nodeUuids.length) invalidInput()
  const nodes = input.nodeUuids.map(raw => {
    const nodeUuid = raw.toLowerCase()
    const row = { nodeUuid, eligible: false, reasons: [], warnings: [], mode: 'first', restoreAvailable: false }
    const add = (code, message) => row.reasons.push({ code, message })
    if (fleet.administrativePending()) {
      add('ADMINISTRATIVE_PENDING', '行政工作進行中')
      return row
    }
    const controller = fleet.controllers.get(nodeUuid)
    if (!controller || controller.profile.nodeUuid !== nodeUuid) {
      add('NODE_NOT_FOUND', '找不到指定節點')
      return row
    }
    const { store } = controller, snapshot = store.get('snapshot'), node = snapshot?.node
    const enrolled = store.get('enrolled', false) === true, pending = store.unresolved()
    const age = now - Date.parse(snapshot?.checkedAt)
    const controllerAge = now - Date.parse(controller.checkedAt)
    const fresh = controller.connected === true && !!node && age >= -60_000 && age <= 60_000 && controllerAge <= 60_000
    if (store.customerHoldState?.().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
    if (!enrolled) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
    if (!controller.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
    if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
    else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
    if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
    if (!fresh) add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
    else if (node.uuid !== nodeUuid || node.name !== controller.profile.nodeName) add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
    const stage = inspectStage(controller, fresh ? snapshot : null, enrolled, pending)
    row.mode = stage.refreshInventory ? 'refresh' : 'first'
    row.restoreAvailable = node?.provision_state === 'available'
    if (!stage.enabled) add('INSPECT_STAGE_UNAVAILABLE', stage.reason)
    if (stage.retryOf) add('INSPECT_RETRY_SINGLE_NODE', '上次盤點未完成，請到單機頁重新嘗試')
    row.eligible = row.reasons.length === 0
    return row
  })
  return { eligible: nodes.every(node => node.eligible), nodes }
}

function capture(request, fleet, { ipaBaseline = currentIpa } = {}) {
  const preflight = batchInspectPreflight({ nodeUuids: request.members.map(member => member.nodeUuid) }, fleet)
  if (!preflight.eligible) return { ...preflight, plan: null }
  return {
    ...preflight, concurrency: request.concurrency, ipaBaseline: structuredClone(ipaBaseline),
    members: preflight.nodes.map(row => {
      const { profile, store } = fleet.controllers.get(row.nodeUuid)
      return {
        nodeUuid: row.nodeUuid, nodeName: profile.nodeName, cycleNumber: store.cycleNumber(),
        profileHash: batchDigest(profile), snapshotHash: snapshotHash(store.get('snapshot')),
        mode: row.mode, restoreAvailable: row.restoreAvailable,
        provisionState: store.get('snapshot').node.provision_state, warnings: row.warnings,
      }
    }),
  }
}

export const inspectBatchAction = Object.freeze({
  id: 'inspect', planAction: 'batch_inspect', jobAction: 'inspect',
  consent: Object.freeze(['exclusiveWindow']), privateFields: Object.freeze([]),
  executeFlags: Object.freeze({ exclusiveWindow: true }), parse,
  preflight: batchInspectPreflight, capture,
  confirmation: frozen => 'INSPECT ' + frozen.members.length,
  async prepare({ plan, frozen, controller, fleet }) {
    const current = capture({ ...plan.request, members: [{ nodeUuid: frozen.nodeUuid }] }, fleet)
    if (!current.eligible || batchDigest(current.members[0]) !== batchDigest(frozen)
        || batchDigest(current.ipaBaseline) !== batchDigest(plan.ipaBaseline)) {
      throw batchError(409, 'BATCH_MEMBER_DRIFT', '本機盤點基準已變更，請重新準備')
    }
    return controller.prepare('inspect')
  },
  verify({ frozen, child, controller }) {
    const saved = controller.store.getPlan(child.id)
    if (!saved || saved.action !== 'inspect' || saved.nodeUuid !== frozen.nodeUuid
        || saved.cycleNumber !== frozen.cycleNumber || saved.profileHash !== controller.profileHash
        || batchDigest(controller.profile) !== frozen.profileHash || saved.snapshotHash !== frozen.snapshotHash
        || saved.retryOf || Boolean(saved.refreshInventory) !== (frozen.mode === 'refresh')
        || Boolean(saved.restoreAvailable) !== frozen.restoreAvailable) {
      throw batchError(409, 'BATCH_CHILD_PLAN_MISMATCH', '子計畫與盤點凍結值不符')
    }
  },
  matchesChild(frozen, child, job) {
    return Boolean(child && child.action === 'inspect' && child.nodeUuid === frozen.nodeUuid
      && child.cycleNumber === frozen.cycleNumber && job.cycle_number === frozen.cycleNumber)
  },
  failureOutcome: () => ({ code: 'BATCH_INSPECT_FAILED', unsafe: false }),
  memberMessage: status => status === 'succeeded' ? '盤點完成；新機請切換至該機核定磁碟' : null,
  batchFields: plan => ({ ipaBaseline: plan.ipaBaseline }),
})
