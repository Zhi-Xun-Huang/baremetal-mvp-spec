import { batchDigest, MAX_BATCH_NODES, only, uuid } from './batch-core.mjs'
import { CUSTOMER_HOLD_REASON, snapshotHash } from './domain.mjs'

export function parsePreflightIds(input, invalid) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || input.nodeUuids.length > MAX_BATCH_NODES || !input.nodeUuids.every(uuid)
      || new Set(input.nodeUuids.map(id => id.toLowerCase())).size !== input.nodeUuids.length) invalid()
  return input.nodeUuids.map(id => id.toLowerCase())
}

export function commonGate(fleet, nodeUuid, now, { action, admitting = false } = {}) {
  const reasons = []
  const add = (code, message) => reasons.push({ code, message })
  const admin = () => add('ADMINISTRATIVE_PENDING', '行政工作進行中')
  const ip = action === 'ip', recycle = action === 'recycle', deploy = action === 'deploy'
  if (!ip && !recycle && fleet.administrativePending()) {
    admin()
    return { reasons }
  }
  const controller = fleet.controllers.get(nodeUuid)
  if (!controller || controller.profile.nodeUuid !== nodeUuid) {
    add('NODE_NOT_FOUND', '找不到指定節點')
    return { reasons }
  }

  const { profile, store } = controller
  const snapshot = store.get('snapshot'), node = snapshot?.node
  const enrolled = store.get('enrolled', false) === true, pending = store.unresolved()
  const age = now - Date.parse(snapshot?.checkedAt)
  const controllerAge = deploy ? undefined : now - Date.parse(controller.checkedAt)
  const checkFuture = ip || recycle || action === 'erase'
  const controllerFresh = deploy || (controllerAge <= 60_000 && (!checkFuture || controllerAge >= -60_000))
  const connected = ip || recycle ? Boolean(controller.connected) : controller.connected === true
  const fresh = connected && Boolean(node) && age >= -60_000 && age <= 60_000 && controllerFresh
  const identityMatches = fresh && node.uuid === nodeUuid && node.name === profile.nodeName

  // IP and recycle keep collecting reasons after the administrative fence.
  const reserve = message => {
    if (!admitting && fleet.batchNodeReserved(nodeUuid)) add('BATCH_NODE_RESERVED', message)
  }
  const checkHold = () => {
    const blocked = ip || recycle || action === 'erase'
      ? store.customerHoldState().blocked : store.customerHoldState?.().blocked
    if (blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
  }
  const checkBurnin = () => {
    if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
  }
  if ((ip || recycle) && fleet.administrativePending()) admin()
  if (recycle) reserve('批次仍保留這台機器，請等待批次結束或完成核對。')
  if (ip && !profile.registeredNode) add('IP_PILOT_FIXED', '固定試點機的部署 IP 不可變更')
  if (!ip) checkHold()
  if (recycle) checkBurnin()
  if (!enrolled) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
  if (deploy && profile.inventoryOnly) add('INVENTORY_ONLY', '請先核定這台機器的儲存與部署設定')
  if (!controller.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
  if (ip) reserve('批次仍保留這台機器')
  if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
  else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
  if (ip) checkHold()
  if (!recycle) checkBurnin()
  if (!fresh) add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
  else if (!identityMatches) add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
  return { controller, snapshot, node, enrolled, controllerAge, fresh, identityMatches, reasons }
}

export function frozenBase(nodeUuid, { profile, store }, {
  snapshot = store.get('snapshot'), profileHash = batchDigest(profile),
} = {}) {
  return { nodeUuid, nodeName: profile.nodeName, cycleNumber: store.cycleNumber(),
    profileHash, snapshotHash: snapshotHash(snapshot) }
}

export function childBase(action, frozen, child) {
  return Boolean(frozen && child && child.action === action && child.nodeUuid === frozen.nodeUuid
    && child.cycleNumber === frozen.cycleNumber)
}

export function verifyChildBase(action, frozen, saved, controller) {
  return childBase(action, frozen, saved) && saved.profileHash === controller.profileHash
    && batchDigest(controller.profile) === frozen.profileHash && saved.snapshotHash === frozen.snapshotHash && !saved.retryOf
}
