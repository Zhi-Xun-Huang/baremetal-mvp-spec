import { batchError, MAX_BATCH_NODES, only, uuid } from './batch-core.mjs'
import { CUSTOMER_HOLD_INCONSISTENT, CUSTOMER_HOLD_REASON } from './domain.mjs'

const acceptanceChecks = ['boot', 'network', 'rootDisk', 'gpu', 'excludedDisk']
const invalid = message => batchError(400, 'BATCH_INPUT_INVALID', message)
const blocked = (code, message) => batchError(409, code, message)
const nextCycleMessage = '請先完成本輪退役與回收入池'
const cycleChangedMessage = '生命週期已變更，請更新畫面；不重複建立'
const acceptCycleChangedMessage = '生命週期已變更，請重新驗收'
const disconnectedMessage = '無法確認目前 Ironic 狀態'

function validateMembers(members, valid) {
  if (!Array.isArray(members) || members.length < 1 || members.length > MAX_BATCH_NODES
      || !members.every(member => valid(member) && uuid(member.nodeUuid))
      || new Set(members.map(member => member.nodeUuid.toLowerCase())).size !== members.length) {
    throw invalid('請核對節點、輪次及批次台數，不可重複選取節點')
  }
  return members.map(member => ({ ...member, nodeUuid: member.nodeUuid.toLowerCase() }))
}

function preflightMembers(input) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids)) throw invalid('請提供要預檢的節點清單')
  return validateMembers(input.nodeUuids.map(nodeUuid => ({ nodeUuid })), () => true)
}

function acceptRequest(input, fleet) {
  if (!only(input, ['members', ...acceptanceChecks, 'raid', 'notes', 'attestedEach'])
      || !acceptanceChecks.every(check => input[check] === true) || input.attestedEach !== true
      || (Object.hasOwn(input, 'raid') && input.raid !== true)
      || typeof input.notes !== 'string' || input.notes.trim().length < 3 || input.notes.length > 2000) {
    throw invalid('請完成五項人工檢查、聲明已逐台確認，並填寫 3～2000 字的驗收紀錄')
  }
  const members = validateMembers(input.members, member => only(member, ['nodeUuid']))
  if (input.raid !== true && members.some(({ nodeUuid }) => needsRaid(fleet.controllers.get(nodeUuid)))) {
    throw batchError(400, 'BATCH_ACCEPT_RAID_REQUIRED', '請確認 OS RAID 成員、非降級、同步完成與重新開機證據')
  }
  const suffix = `（批次驗收，共 ${members.length} 台）`
  if (input.notes.length + suffix.length > 2000) throw invalid(`驗收紀錄加上批次註記後最多 2000 字，本文請填 ${2000 - suffix.length} 字以內`)
  const checks = Object.fromEntries(acceptanceChecks.map(check => [check, true]))
  return { members, checks: { ...checks, notes: input.notes + suffix }, raid: input.raid }
}

function cycleRequest(input) {
  if (!only(input, ['members', 'confirmed']) || input.confirmed !== true) throw invalid('請確認開始新一輪生命週期')
  return validateMembers(input.members, member => only(member, ['nodeUuid', 'expectedCycleNumber'])
    && Number.isSafeInteger(member.expectedCycleNumber))
}

function needsRaid(controller) {
  return controller?.store.get('storageMode', 'direct') === 'raid1'
}

function checkWritable(fleet, controller, nodeUuid, accepting) {
  if (controller?.profile.nodeUuid !== nodeUuid || fleet.controllers.get(nodeUuid) !== controller) {
    throw batchError(404, 'NODE_NOT_FOUND', '找不到指定節點，不會改用其他機器')
  }
  fleet.assertLocalLifecycleWritable(nodeUuid)
  fleet.assertApprovalWritable(nodeUuid)
  try { controller.assertCustomerHoldWritable({ onlyInconsistent: accepting }) }
  catch (error) {
    if (error.message === CUSTOMER_HOLD_INCONSISTENT) throw blocked('CUSTOMER_HOLD', error.message)
    if (error.message === CUSTOMER_HOLD_REASON) {
      throw blocked(controller.store.customerHoldState().blocked ? 'CUSTOMER_HOLD' : 'BURNIN_OPEN', error.message)
    }
    throw error
  }
}

const acceptStage = state => state.stages.find(item => item.id === 'accept')

function checkAcceptStage(controller, stage) {
  if (stage.status === 'completed') throw blocked('ALREADY_ACCEPTED', stage.reason)
  if (!stage.enabled || !controller.connected) throw blocked('ACCEPT_STAGE_UNAVAILABLE', stage.reason || disconnectedMessage)
}

function checkCycle(controller, cycle, expected = cycle.number) {
  if (expected !== cycle.number) throw blocked('CYCLE_CHANGED', cycleChangedMessage)
  if (controller.store.unresolved()) throw blocked('CYCLE_NOT_READY', '仍有執行中或結果未知的工作，不能開始新一輪')
  if (!cycle.canStartNext) throw blocked('CYCLE_NOT_READY', nextCycleMessage)
}

function issue(error) {
  if (error?.status >= 400 && error.status < 500) return { code: error.code ?? 'BATCH_LOCAL_REJECTED', message: error.message }
  return { code: 'BATCH_LOCAL_FAILED', message: '本機操作未完成，請更新狀態後核對' }
}

export async function batchLocalPreflight(fleet, input, action) {
  const accepting = action === 'accept', results = []
  for (const { nodeUuid } of preflightMembers(input)) {
    const c = fleet.controllers.get(nodeUuid)
    const row = { nodeUuid, eligible: false, reasons: [], cycleNumber: null,
      ...(accepting ? { storageMode: null, provisionState: null } : {}) }
    function readState() {
      const state = c.state()
      row.cycleNumber = state.cycle.number
      if (accepting) {
        row.storageMode = state.capabilities.storageMode
        row.provisionState = state.machine.provisionState
      }
      return state
    }
    try {
      const state = c && readState()
      checkWritable(fleet, c, nodeUuid, accepting)
      if (accepting) {
        const stage = acceptStage(state)
        if (stage.status === 'completed') checkAcceptStage(c, stage)
        await c.refresh()
        if (fleet.controllers.get(nodeUuid) !== c) throw blocked('ACCEPT_STAGE_UNAVAILABLE', disconnectedMessage)
        checkWritable(fleet, c, nodeUuid, true)
        checkAcceptStage(c, acceptStage(readState()))
      } else checkCycle(c, state.cycle)
      row.eligible = true
    } catch (error) { row.reasons.push(issue(error)) }
    results.push(row)
  }
  return { results }
}

async function acceptMember(fleet, c, nodeUuid, checks, raid, expectedCycleNumber) {
  const checkCycleNumber = () => {
    if (c.store.cycleNumber() !== expectedCycleNumber) throw blocked('CYCLE_CHANGED', acceptCycleChangedMessage)
  }
  checkCycleNumber()
  const state = c.state()
  const stage = acceptStage(state)
  if (stage.status === 'completed') checkAcceptStage(c, stage)
  // A cached denial may clear after a read. Allow the same recovery as single-node
  // acceptance, then use its own refreshed check again before it saves evidence.
  if (!stage.enabled || !c.connected) {
    await c.refresh()
    checkWritable(fleet, c, nodeUuid, true)
    checkCycleNumber()
    checkAcceptStage(c, acceptStage(c.state()))
  }
  const raid1 = needsRaid(c)
  if (raid1 && raid !== true) throw blocked('BATCH_ACCEPT_RAID_REQUIRED', '目前儲存模式需要 OS RAID 驗收')
  const payload = { ...checks, ...(raid1 ? { raid: true } : {}) }
  try {
    await c.accept(payload, { beforeWrite() {
      checkWritable(fleet, c, nodeUuid, true)
      checkCycleNumber()
      const node = c.store.get('snapshot')?.node
      if (c.connected && (node?.uuid !== nodeUuid || node.name !== c.profile.nodeName)) {
        throw blocked('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
      }
      if (needsRaid(c) && payload.raid !== true) throw blocked('BATCH_ACCEPT_RAID_REQUIRED', '目前儲存模式需要 OS RAID 驗收')
    } })
  }
  catch (error) {
    if (error?.status) throw error
    if (error.message === acceptCycleChangedMessage) throw blocked('CYCLE_CHANGED', error.message)
    const liveStage = acceptStage(c.state())
    if (error.message === (liveStage.reason || disconnectedMessage)) checkAcceptStage(c, liveStage)
    throw error
  }
}

export async function batchLocalExecute(fleet, input, action) {
  const accepting = action === 'accept'
  const { members, checks, raid } = accepting ? acceptRequest(input, fleet) : { members: cycleRequest(input) }
  const bindings = accepting ? members.map(({ nodeUuid }) => {
    const controller = fleet.controllers.get(nodeUuid)
    try { return { controller, cycle: controller?.store.cycleNumber() } }
    catch (error) { return { error } }
  }) : []
  const results = []
  for (const [index, { nodeUuid, expectedCycleNumber }] of members.entries()) {
    try {
      const binding = bindings[index]
      if (binding?.error) throw binding.error
      const c = accepting ? binding.controller : fleet.controllers.get(nodeUuid)
      checkWritable(fleet, c, nodeUuid, accepting)
      if (accepting) await acceptMember(fleet, c, nodeUuid, checks, raid, binding.cycle)
      else {
        checkCycle(c, c.state().cycle, expectedCycleNumber)
        c.startCycle({ expectedCycleNumber, confirmed: true })
      }
      results.push({ nodeUuid, ok: true })
    } catch (error) { results.push({ nodeUuid, ok: false, ...issue(error) }) }
  }
  return { results }
}
