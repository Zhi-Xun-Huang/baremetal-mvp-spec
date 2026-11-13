import { CUSTOMER_HOLD_REASON, snapshotHash, storageTarget } from './domain.mjs'
import { batchDigest, batchError, only, uuid, MAX_BATCH_NODES } from './batch-core.mjs'
import { currentIpa } from './ipa-baseline.mjs'

function invalid() {
  throw batchError(400, 'BATCH_INPUT_INVALID', '請逐台核對批次擦除節點、儲存模式與 RAID1 成員')
}

function parse(input) {
  if (!only(input, ['members', 'concurrency']) || !Array.isArray(input.members)) invalid()
  const members = input.members.map(member => {
    if (!only(member, ['nodeUuid', 'storageMode', 'storageTarget']) || !uuid(member.nodeUuid)) invalid()
    if (member.storageMode === 'direct' && !Object.hasOwn(member, 'storageTarget')) return member
    const target = member.storageTarget
    if (member.storageMode !== 'raid1' || !only(target, ['kind', 'memberWwns']) || target.kind !== 'raid'
        || !Array.isArray(target.memberWwns) || target.memberWwns.length !== 2
        || !target.memberWwns.every(wwn => typeof wwn === 'string' && wwn.trim())
        || new Set(target.memberWwns).size !== 2) invalid()
    return { ...member, storageTarget: { kind: 'raid', memberWwns: [...target.memberWwns].sort() } }
  })
  return { ...input, members }
}

function diskWwns(disks) {
  const wwns = Array.isArray(disks) ? disks.map(disk => disk?.wwn) : []
  return wwns.every(wwn => typeof wwn === 'string' && wwn.trim()) && new Set(wwns).size === wwns.length
    ? wwns.sort() : []
}

function approvalFor(controller, state, inventory) {
  const { profile } = controller
  const approval = profile.storageApproval
  const wwns = diskWwns(profile.disks)
  if (!wwns.length || batchDigest(wwns) !== batchDigest(diskWwns(state.machine.disks))) return null
  if (state.storageApproval?.required && !state.storageApproval.approved) return null
  if (profile.registeredNode && (!state.storageApproval?.approved || !/^[0-9a-f]{64}$/.test(approval?.reportSha256 ?? '')
      || approval.diskCount !== wwns.length)) return null
  // The fixed pilot has a configured disk set without a separate approval record.
  const reportSha256 = approval?.reportSha256 ?? inventory?.report_sha256
  return { diskWwns: wwns, reportSha256: /^[0-9a-f]{64}$/.test(reportSha256 ?? '') ? reportSha256 : null }
}

function raidCandidates(wwns) {
  return wwns.flatMap((wwn, i) => wwns.slice(i + 1).map(other => ({ kind: 'raid', memberWwns: [wwn, other] })))
}

function inspectMember(nodeUuid, fleet, now, liveState) {
  const row = { nodeUuid, eligible: false, reasons: [], warnings: [], provisionState: null, powerState: null,
    newMachine: false, storageModes: [], raidTargets: [], diskCount: 0, raidReason: null }
  const add = (code, message) => row.reasons.push({ code, message })
  if (fleet.administrativePending()) {
    add('ADMINISTRATIVE_PENDING', '行政工作進行中')
    return { row }
  }
  const controller = fleet.controllers.get(nodeUuid)
  if (!controller || controller.profile.nodeUuid !== nodeUuid) {
    add('NODE_NOT_FOUND', '找不到指定節點')
    return { row }
  }
  const { profile, store } = controller
  const snapshot = store.get('snapshot'), node = snapshot?.node, pending = store.unresolved()
  const inventory = store.get('inventory'), state = liveState ?? controller.state()
  const age = now - Date.parse(snapshot?.checkedAt), controllerAge = now - Date.parse(controller.checkedAt)
  const fresh = controller.connected === true && !!node && age >= -60_000 && age <= 60_000
    && controllerAge >= -60_000 && controllerAge <= 60_000
  row.provisionState = node?.provision_state ?? null
  row.powerState = node?.power_state ?? null
  row.newMachine = profile.inventoryOnly === true
  if (store.customerHoldState().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
  if (store.get('enrolled', false) !== true) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
  if (!controller.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
  if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
  else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
  if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
  if (!fresh) add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
  else if (node.uuid !== nodeUuid || node.name !== profile.nodeName) add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
  if (node && (row.provisionState !== 'manageable' || row.powerState !== 'power off' || node.maintenance)) {
    add('ERASE_REQUIRES_MANAGEABLE_OFF', '擦除需要 manageable、關機且非 maintenance 的機器')
  }
  const stage = state.stages.find(s => s.id === 'erase')
  if (!stage.enabled) add('ERASE_STAGE_UNAVAILABLE', stage.reason)
  if (stage.retryOf) add('ERASE_RETRY_SINGLE_NODE', '上次擦除未完成，請到單機頁重新嘗試')
  const approval = approvalFor(controller, state, inventory)
  if (!approval) add('ERASE_DISKS_NOT_APPROVED', '請先到單機頁核定這台的磁碟')
  row.diskCount = approval?.diskWwns.length ?? 0
  row.raidTargets = state.capabilities.raidEnabled ? raidCandidates(approval?.diskWwns ?? []) : []
  row.storageModes = row.raidTargets.length ? ['direct', 'raid1'] : ['direct']
  if (!row.raidTargets.length) row.raidReason = state.capabilities.raidEnabled
    ? 'OS RAID1 需要至少兩顆已核定的磁碟' : state.capabilities.raidReason
  const remaining = Date.parse(inventory?.report?.captured_at) + 30 * 60_000 - now
  if (remaining > 0 && remaining < 10 * 60_000) row.warnings.push({ code: 'INVENTORY_EXPIRING',
    message: `盤點將於 ${Math.ceil(remaining / 60_000)} 分鐘內過期，過期後這台會在入場時被擋下` })
  row.eligible = row.reasons.length === 0
  return { row, approval, inventory, controller, snapshot }
}

function bmcSystem(profile) {
  const system = typeof profile.redfishSystemId === 'string' ? profile.redfishSystemId.trim().replace(/\/+$/, '') : ''
  if (!system) return null
  try {
    const bmc = new URL(profile.bmcAddress ?? profile.bmcUrl)
    bmc.hostname = bmc.hostname.replace(/\.$/, '')
    return bmc.origin === 'null' ? null : JSON.stringify([bmc.origin, system])
  } catch {
    return null
  }
}

function memberConflicts(members, fleet) {
  const bmcOwners = new Map(), diskOwners = new Map()
  function addOwner(owners, key, nodeUuid) {
    const ids = owners.get(key) ?? new Set()
    ids.add(nodeUuid)
    owners.set(key, ids)
  }
  for (const { nodeUuid } of members) {
    const profile = fleet.controllers.get(nodeUuid)?.profile
    if (!profile || profile.nodeUuid !== nodeUuid) continue
    const bmc = bmcSystem(profile)
    if (bmc) addOwner(bmcOwners, bmc, nodeUuid)
    if (!profile.inventoryOnly) {
      for (const wwn of diskWwns(profile.disks)) addOwner(diskOwners, wwn.trim().toLowerCase(), nodeUuid)
    }
  }
  const issues = []
  for (const ids of bmcOwners.values()) {
    if (ids.size < 2) continue
    const nodeUuids = [...ids]
    issues.push({ code: 'BATCH_DUPLICATE_BMC_SYSTEM', nodeUuids,
      message: '下列節點指向相同的 BMC System：' + nodeUuids.join('、') })
  }
  for (const [wwn, ids] of diskOwners) {
    if (ids.size < 2) continue
    const nodeUuids = [...ids]
    issues.push({ code: 'BATCH_DUPLICATE_DISK_WWN', nodeUuids, wwn,
      message: '核定磁碟 WWN ' + wwn + ' 同時出現在下列節點：' + nodeUuids.join('、') })
  }
  return issues
}

function verifyMemberConflicts(members, fleet) {
  const [issue] = memberConflicts(members, fleet)
  if (issue) throw batchError(409, issue.code, issue.message)
}

function inspectMembers(members, fleet, now, liveState) {
  const captured = members.map(({ nodeUuid }) => inspectMember(nodeUuid, fleet, now, liveState))
  const issues = memberConflicts(captured.filter(item => item.controller).map(item => item.row), fleet)
  for (const { row } of captured) {
    const conflicts = issues.filter(issue => issue.nodeUuids.includes(row.nodeUuid))
    row.reasons.push(...conflicts)
    if (conflicts.length) row.eligible = false
  }
  return captured
}

export function batchErasePreflight(input, fleet, { now = Date.now() } = {}) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || input.nodeUuids.length > MAX_BATCH_NODES || !input.nodeUuids.every(uuid)
      || new Set(input.nodeUuids.map(id => id.toLowerCase())).size !== input.nodeUuids.length) invalid()
  const members = input.nodeUuids.map(id => ({ nodeUuid: id.toLowerCase() }))
  const nodes = inspectMembers(members, fleet, now).map(item => item.row)
  return { eligible: nodes.every(row => row.eligible), nodes }
}

function capture(request, fleet, { ipaBaseline = currentIpa, liveState } = {}) {
  const captured = inspectMembers(request.members, fleet, Date.now(), liveState)
  const nodes = captured.map(({ row }) => row)
  if (nodes.some(row => !row.eligible)) return { eligible: false, nodes, plan: null }
  const members = captured.map(({ row, approval, inventory, controller, snapshot }, index) => {
    const requested = request.members[index]
    const mode = requested.storageMode
    const target = mode === 'raid1' ? requested.storageTarget : undefined
    if (!row.storageModes.includes(mode) || (mode === 'raid1' && !row.raidTargets.some(candidate =>
      batchDigest(candidate) === batchDigest(target)))) {
      throw batchError(400, 'BATCH_STORAGE_TARGET_INVALID', '請逐台選擇可用的儲存模式與已核定的 RAID1 成員')
    }
    const { profile, store } = controller
    return { nodeUuid: row.nodeUuid, nodeName: profile.nodeName, cycleNumber: store.cycleNumber(),
      profileHash: batchDigest(profile), snapshotHash: snapshotHash(snapshot),
      provisionState: row.provisionState, powerState: row.powerState, newMachine: row.newMachine,
      storageMode: mode, ...(target ? { storageTarget: target } : {}),
      storageApproval: approval, inventoryHash: batchDigest(inventory), diskCount: row.diskCount, warnings: row.warnings }
  })
  return { eligible: true, nodes, members, concurrency: request.concurrency, ipaBaseline: structuredClone(ipaBaseline) }
}

const identity = ({ warnings, ...member }) => member

function drift() {
  throw batchError(409, 'BATCH_MEMBER_DRIFT', '本機核定磁碟或擦除基準已變更，請重新準備')
}

function verifyCurrent({ plan, frozen, controller, fleet, liveState }) {
  verifyMemberConflicts(plan.members, fleet)
  const requested = plan.request.members.find(member => member.nodeUuid === frozen.nodeUuid)
  let current
  try {
    current = capture({ ...plan.request, members: [requested] }, fleet, { liveState })
  } catch (error) {
    if (error.code !== 'BATCH_STORAGE_TARGET_INVALID') throw error
  }
  if (!current?.eligible || fleet.controllers.get(frozen.nodeUuid) !== controller
      || batchDigest(identity(current.members[0])) !== batchDigest(identity(frozen))
      || batchDigest(current.ipaBaseline) !== batchDigest(plan.ipaBaseline)) drift()
}

function matchesStorage(frozen, child) {
  if (!child || child.storageMode !== frozen.storageMode || child.disks?.length !== frozen.diskCount) return false
  if (Object.hasOwn(child, 'storageTarget') !== Object.hasOwn(frozen, 'storageTarget')
      || batchDigest(child.storageTarget ?? null) !== batchDigest(frozen.storageTarget ?? null)) return false
  return batchDigest(diskWwns(child.disks)) === batchDigest(frozen.storageApproval.diskWwns)
}

function matchesChild(frozen, child) {
  return child?.action === 'erase' && child.nodeUuid === frozen.nodeUuid && child.cycleNumber === frozen.cycleNumber
    && child.snapshotHash === frozen.snapshotHash && !child.retryOf && child.destructive === true && matchesStorage(frozen, child)
}

export const eraseBatchAction = Object.freeze({
  id: 'erase', planAction: 'batch_erase', jobAction: 'erase',
  consent: Object.freeze(['exclusiveWindow', 'overwriteDisks']), privateFields: Object.freeze([]),
  executeFlags: Object.freeze({ exclusiveWindow: true, overwriteDisks: true }),
  parse, preflight: batchErasePreflight, capture, verifyMemberConflicts,
  confirmation: frozen => 'ERASE ' + frozen.members.length,
  driftView: frozen => ({ ...frozen, members: frozen.members.map(identity) }),
  async prepare(context) {
    verifyCurrent(context)
    const { controller, frozen } = context
    // Use the same selection validator as a single-node erase.
    const target = frozen.storageMode === 'raid1' ? storageTarget(frozen.storageTarget, controller.profile.disks, 'raid1') : undefined
    return controller.prepare('erase', undefined, frozen.storageMode, target)
  },
  verify(context) {
    const { frozen, child, controller } = context
    verifyCurrent(context)
    const saved = controller.store.getPlan(child.id)
    if (!matchesChild(frozen, saved) || saved.profileHash !== controller.profileHash
        || child.confirmation !== saved.confirmation || !matchesStorage(frozen, child)) {
      throw batchError(409, 'BATCH_CHILD_PLAN_MISMATCH', '子計畫與擦除凍結值不符')
    }
  },
  beforeBegin(context) {
    const { frozen, child, controller } = context
    verifyCurrent(context)
    const saved = controller.store.getPlan(child.id)
    // Production bridges send their own bound profile, while the single-node
    // plan and latest inventory are handed to run in this same synchronous turn.
    const workerProfile = controller.bridge?.profile
    if (!matchesChild(frozen, child) || child.profileHash !== controller.profileHash
        || !matchesChild(frozen, saved) || saved.profileHash !== child.profileHash
        || (workerProfile && batchDigest(workerProfile) !== frozen.profileHash)) drift()
  },
  matchesChild: (frozen, child, job) => matchesChild(frozen, child) && job.cycle_number === frozen.cycleNumber,
  failureOutcome(controller, job) {
    const outcome = controller.store.get('jobWriteOutcome:' + job.id)
    const noWrites = outcome?.writesStarted === false
      && (!Object.hasOwn(outcome, 'writeApplied') || outcome.writeApplied === false)
    return { code: 'BATCH_ERASE_FAILED', unsafe: !noWrites }
  },
  memberMessage(status, member) {
    if (status !== 'succeeded' || !member) return null
    return member.storageMode === 'raid1' ? '擦除完成並建立 OS RAID1；可進行網路準備' : '擦除完成；可進行網路準備'
  },
  batchFields: plan => ({ ipaBaseline: plan.ipaBaseline }),
})
