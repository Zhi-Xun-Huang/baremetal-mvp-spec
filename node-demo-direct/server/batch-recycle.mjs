import { createHash, randomUUID } from 'node:crypto'
import { batchDigest, batchError, MAX_BATCH_NODES, only, uuid } from './batch-core.mjs'
import { CUSTOMER_HOLD_REASON, snapshotHash } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'

const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對批次退役回收的節點與參數') }
const drift = () => { throw batchError(409, 'BATCH_MEMBER_DRIFT', '本機回收基準已變更，請重新準備') }
const mismatch = () => { throw batchError(409, 'BATCH_CHILD_PLAN_MISMATCH', '子計畫與退役回收凍結值不符') }
const profileHash = profile => createHash('sha256').update(JSON.stringify(profile)).digest('hex')
const identity = ({ warnings, ...member }) => member
const same = (a, b) => batchDigest(a) === batchDigest(b)
const acceptanceChecks = ['boot', 'network', 'rootDisk', 'gpu', 'excludedDisk']

function acceptanceDigest(store, nodeUuid, storageMode, now) {
  const accepted = store.get('acceptance')
  if (accepted?.nodeUuid !== nodeUuid || accepted.source !== 'operator-attestation'
      || !acceptanceChecks.every(check => accepted[check] === true)
      || (storageMode === 'raid1' && accepted.raid !== true) || typeof accepted.at !== 'string') return null
  const at = Date.parse(accepted.at), cycle = store.cycleNumber()
  if (Object.hasOwn(accepted, 'cycleNumber') && accepted.cycleNumber !== cycle) return null
  // The previous cycle closes atomically with the increment. For the first
  // cycle (or an imported store without that archive), use the current cycle's
  // successful deploy as a durable lower bound for when acceptance could occur.
  const prior = store.get('cycleArchives', []).find(entry => entry.number === cycle - 1)
  const deploy = store.db.prepare("SELECT created_at,finished_at FROM jobs WHERE cycle_number=? AND action='deploy' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(cycle)
  const deployedAt = Date.parse(deploy?.finished_at ?? deploy?.created_at), closedAt = Date.parse(prior?.closedAt)
  if (!Number.isFinite(deployedAt) || !Number.isFinite(at) || at < deployedAt || (Number.isFinite(closedAt) && at < closedAt) || at > now) return null
  return batchDigest({ ...accepted, at: new Date(at).toISOString(), cycleNumber: cycle })
}

function parse(input) {
  if (!only(input, ['members', 'concurrency', 'forceOffFallback']) || !Array.isArray(input.members)
      || !input.members.every(member => only(member, ['nodeUuid']) && uuid(member.nodeUuid))
      || (input.forceOffFallback !== undefined && typeof input.forceOffFallback !== 'boolean')) invalid()
  return { ...input, forceOffFallback: input.forceOffFallback ?? false }
}

function diskWwns(disks) {
  const ids = Array.isArray(disks) ? disks.map(disk => disk?.wwn) : []
  return ids.every(id => typeof id === 'string' && id.trim())
    && new Set(ids.map(id => id.trim().toLowerCase())).size === ids.length ? ids.sort() : []
}

function approvalFor(profile, state, inventory) {
  const diskIds = diskWwns(profile.disks)
  const approval = profile.storageApproval
  const validSha = value => /^[0-9a-f]{64}$/.test(value ?? '')
  if (!diskIds.length || !same(diskIds, diskWwns(state.machine.disks)) || profile.inventoryOnly
      || (profile.registeredNode && (!state.storageApproval?.approved || approval?.diskCount !== diskIds.length
        || !validSha(approval?.reportSha256)))) return null
  const sha = approval?.reportSha256 ?? inventory?.report_sha256
  return { diskWwns: diskIds, reportSha256: validSha(sha) ? sha : null }
}

function inspectMember(nodeUuid, fleet, now, { liveState, admission = false } = {}) {
  const row = { nodeUuid, eligible: false, reasons: [], warnings: [], provisionState: null,
    powerState: null, diskCount: 0, storageMode: null, accepted: false }
  const add = (code, message) => row.reasons.push({ code, message })
  const controller = fleet.controllers.get(nodeUuid)
  if (!controller || controller.profile.nodeUuid !== nodeUuid) {
    add('NODE_NOT_FOUND', '找不到指定節點')
    return { row }
  }
  const { profile, store } = controller
  const snapshot = store.get('snapshot'), node = snapshot?.node, pending = store.unresolved()
  const inventory = store.get('inventory'), state = liveState ?? controller.state()
  const fresh = date => Math.abs(now - Date.parse(date)) <= 60_000
  const stage = state.stages.find(item => item.id === 'recycle')
  const approval = approvalFor(profile, state, inventory)
  row.provisionState = node?.provision_state ?? null
  row.powerState = node?.power_state ?? null
  row.storageMode = state.capabilities.storageMode
  const acceptanceHash = acceptanceDigest(store, nodeUuid, row.storageMode, now)
  row.accepted = acceptanceHash !== null
  row.diskCount = approval?.diskWwns.length ?? 0
  if (fleet.administrativePending()) add('ADMINISTRATIVE_PENDING', '行政工作進行中')
  // The dispatcher verifies the current member's own reservation before Store.begin.
  if (!admission && fleet.batchNodeReserved(nodeUuid)) add('BATCH_NODE_RESERVED', '批次仍保留這台機器，請等待批次結束或完成核對。')
  if (store.customerHoldState().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
  if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
  if (store.get('enrolled', false) !== true) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
  if (!controller.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
  if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
  else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
  if (!controller.connected || !node || !fresh(snapshot.checkedAt) || !fresh(controller.checkedAt)) add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
  else if (node.uuid !== nodeUuid || node.name !== profile.nodeName) add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
  if (!stage.enabled) add('RECYCLE_STAGE_UNAVAILABLE', stage.reason)
  if (!row.accepted) add('RECYCLE_ACCEPTANCE_INVALID', '驗收紀錄不完整或不屬於這台機器的本輪流程，請重新驗收')
  if (stage.retryOf || stage.networkOnly) add('RECYCLE_RETRY_SINGLE_NODE', '上次回收未完成，請到單機頁重新嘗試或續作網路')
  if (!approval) add('RECYCLE_DISKS_NOT_APPROVED', '請先到單機頁核定這台的磁碟')
  if (!['direct', 'raid1'].includes(row.storageMode)) add('RECYCLE_STORAGE_MODE_INVALID', '目前儲存模式無法核對')
  if (row.provisionState === 'active') row.warnings.push({ code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS 並擦除全部核定磁碟' })
  if (row.powerState === 'power on') row.warnings.push({ code: 'POWER_ON_SHUTDOWN', message: '這台開機中，回收會先要求正常關機' })
  row.eligible = row.reasons.length === 0
  return { row, controller, snapshot, approval, inventory, acceptanceHash, storageTarget: row.storageMode === 'raid1' ? state.storage.target : null }
}

function bmcSystem(profile) {
  const system = typeof profile.redfishSystemId === 'string' ? profile.redfishSystemId.trim().replace(/\/+$/, '') : ''
  if (!system) return null
  try {
    const url = new URL(profile.bmcAddress ?? profile.bmcUrl)
    url.hostname = url.hostname.replace(/\.$/, '')
    return url.origin === 'null' ? null : JSON.stringify([url.origin, system])
  } catch { return null }
}

function conflicts(members, fleet) {
  const bmcs = new Map(), disks = new Map()
  const add = (map, key, id) => map.set(key, [...(map.get(key) ?? []), id])
  for (const { nodeUuid } of members) {
    const profile = fleet.controllers.get(nodeUuid)?.profile
    if (profile?.nodeUuid !== nodeUuid) continue
    const bmc = bmcSystem(profile)
    if (bmc) add(bmcs, bmc, nodeUuid)
    if (!profile.inventoryOnly) {
      for (const wwn of diskWwns(profile.disks)) add(disks, wwn.trim().toLowerCase(), nodeUuid)
    }
  }
  return [
    ...[...bmcs.values()].filter(ids => ids.length > 1).map(nodeUuids => ({ code: 'BATCH_DUPLICATE_BMC_SYSTEM',
      nodeUuids, message: '下列節點指向相同的 BMC System：' + nodeUuids.join('、') })),
    ...[...disks].filter(([, ids]) => ids.length > 1).map(([wwn, nodeUuids]) => ({ code: 'BATCH_DUPLICATE_DISK_WWN',
      nodeUuids, wwn, message: '核定磁碟 WWN ' + wwn + ' 同時出現在下列節點：' + nodeUuids.join('、') })),
  ]
}

function verifyMemberConflicts(members, fleet) {
  const [issue] = conflicts(members, fleet)
  if (issue) throw batchError(409, issue.code, issue.message)
}

function inspectMembers(members, fleet, now) {
  const issues = conflicts(members, fleet)
  return members.map(({ nodeUuid }) => {
    const member = inspectMember(nodeUuid, fleet, now)
    member.row.reasons.push(...issues.filter(issue => issue.nodeUuids.includes(nodeUuid)))
    member.row.eligible = member.row.reasons.length === 0
    return member
  })
}

function freezeMember({ row, controller, snapshot, approval, inventory, acceptanceHash, storageTarget }) {
  return { nodeUuid: row.nodeUuid, nodeName: controller.profile.nodeName, cycleNumber: controller.store.cycleNumber(),
    profileHash: profileHash(controller.profile), snapshotHash: snapshotHash(snapshot), provisionState: row.provisionState,
    powerState: row.powerState, storageMode: row.storageMode, storageApproval: approval, ...(storageTarget ? { storageTarget } : {}),
    inventoryHash: batchDigest(inventory ?? null), acceptanceHash, diskCount: row.diskCount, accepted: row.accepted, warnings: row.warnings }
}

export function batchRecyclePreflight(input, fleet, { now = Date.now() } = {}) {
  if (!only(input, ['nodeUuids']) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || input.nodeUuids.length > MAX_BATCH_NODES || !input.nodeUuids.every(uuid)
      || new Set(input.nodeUuids.map(id => id.toLowerCase())).size !== input.nodeUuids.length) invalid()
  const members = input.nodeUuids.map(id => ({ nodeUuid: id.toLowerCase() }))
  const nodes = inspectMembers(members, fleet, now).map(item => item.row)
  return { eligible: nodes.every(row => row.eligible), nodes }
}

function capture(request, fleet, { ipaBaseline = currentIpa } = {}) {
  const members = inspectMembers(request.members, fleet, Date.now())
  const nodes = members.map(item => item.row)
  if (nodes.some(row => !row.eligible)) return { eligible: false, nodes, plan: null }
  return { eligible: true, nodes, members: members.map(freezeMember), concurrency: request.concurrency,
    forceOffFallback: request.forceOffFallback, ipaBaseline: structuredClone(ipaBaseline) }
}

function verifyCurrent({ plan, frozen, controller, fleet, liveState }) {
  verifyMemberConflicts(plan.members, fleet)
  const current = inspectMember(frozen.nodeUuid, fleet, Date.now(), { liveState, admission: true })
  if (!current.row.eligible || current.controller !== controller || !same(identity(freezeMember(current)), identity(frozen))
      || !same(currentIpa, plan.ipaBaseline) || plan.request.forceOffFallback !== plan.forceOffFallback
      || (controller.bridge.profile && profileHash(controller.bridge.profile) !== frozen.profileHash)) drift()
}

function matchesBase(frozen, child) {
  return child?.action === 'recycle' && child.nodeUuid === frozen.nodeUuid
    && child.cycleNumber === frozen.cycleNumber && child.profileHash === frozen.profileHash
    && child.snapshotHash === frozen.snapshotHash && !child.retryOf && child.resumeNetworkOnly !== true
    && child.destructive === true && child.shutdownMayBeNeeded === true && child.disks?.length === frozen.diskCount
    && same(diskWwns(child.disks), frozen.storageApproval.diskWwns)
}

function matchesChild(frozen, child) {
  return matchesBase(frozen, child) && child.storageMode === frozen.storageMode
    && same(child.storageTarget ?? null, frozen.storageTarget ?? null)
}

export const recycleBatchAction = Object.freeze({
  id: 'recycle', planAction: 'batch_recycle', jobAction: 'recycle',
  consent: Object.freeze(['exclusiveWindow', 'overwriteDisks']), privateFields: Object.freeze([]),
  executeFlags: Object.freeze({ exclusiveWindow: true, overwriteDisks: true }),
  parse, preflight: batchRecyclePreflight, capture, verifyMemberConflicts,
  confirmation: frozen => 'RECYCLE ' + frozen.members.length,
  driftView: frozen => ({ ...frozen, members: frozen.members.map(identity) }),
  async prepare(context) {
    verifyCurrent(context)
    const { controller, frozen } = context
    const prepared = await controller.prepare('recycle')
    verifyCurrent(context)
    const saved = controller.store.getPlan(prepared.id)
    if (!matchesBase(frozen, saved) || saved.consumed || saved.confirmation !== prepared.confirmation
        || (saved.storageMode !== undefined && saved.storageMode !== frozen.storageMode)) mismatch()
    // A full single-node recycle implicitly reads storageMode from the store. Bind it
    // into a separate immutable child plan so recovery can verify it after reset.
    const { consumed, ...fields } = saved
    const child = { ...fields, id: randomUUID(), storageMode: frozen.storageMode,
      ...(frozen.storageTarget ? { storageTarget: frozen.storageTarget } : {}) }
    controller.store.plan(child)
    return child
  },
  verify(context) {
    const { frozen, child, controller } = context
    verifyCurrent(context)
    const saved = controller.store.getPlan(child.id)
    if (!matchesChild(frozen, saved) || saved.consumed || child.confirmation !== saved.confirmation) mismatch()
  },
  beforeBegin(context) {
    verifyCurrent(context)
    const { frozen, child, controller } = context
    const saved = controller.store.getPlan(child.id)
    if (!matchesChild(frozen, child) || !matchesChild(frozen, saved) || saved.consumed || !same(saved, child)) mismatch()
  },
  async execute(context, value, beforeBegin) {
    try { return await context.controller.execute(value, { beforeBegin }) }
    catch (error) {
      // Controller can reject snapshot drift before it reaches the final hook.
      if (!error.code && !context.isStopped() && !context.controller.store.byIdempotency(value.idempotencyKey)) verifyCurrent(context)
      throw error
    }
  },
  matchesChild: (frozen, child, job) => matchesChild(frozen, child) && job.cycle_number === frozen.cycleNumber,
  failureOutcome(controller, job) {
    const outcome = controller.store.get('jobWriteOutcome:' + job.id)
    const noWrites = outcome?.writesStarted === false
      && (!Object.hasOwn(outcome, 'writeApplied') || outcome.writeApplied === false)
    return { code: 'BATCH_RECYCLE_FAILED', unsafe: !noWrites }
  },
  childExecuteOptions: ({ plan }) => ({ forceOffFallback: plan.forceOffFallback }),
  memberMessage: status => status === 'succeeded' ? '已退役、擦除並回到 available；可開始新一輪部署' : null,
  batchFields: plan => ({ ipaBaseline: plan.ipaBaseline, forceOffFallback: plan.forceOffFallback }),
})
