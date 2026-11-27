import { randomUUID } from 'node:crypto'
import { batchDigest, batchError, only, uuid, MAX_BATCH_NODES } from './batch-core.mjs'
import { snapshotHash, CUSTOMER_HOLD_REASON } from './domain.mjs'

const messages = {
  IP_INVALID: '請輸入私有 IPv4 位址',
  IP_OUTSIDE_SUBNET: '新 IP 不在此機器的子網內',
  IP_RESERVED_ADDRESS: '新 IP 是網路、廣播或閘道位址',
  IP_OUTSIDE_ALLOCATION_POOL: '新 IP 不在可配置範圍內',
  IP_SUBNET_UNAVAILABLE: '無法核對 Neutron 子網與可配置範圍',
  IP_IN_USE_BY_NODE: '新 IP 已登記給另一台機器',
  IP_IN_USE_BY_PORT: '新 IP 已由其他 Neutron port 使用',
  BATCH_DUPLICATE_IP: '同一批次不可使用重複的 IP',
  IP_REQUIRES_IDLE_NODE: '已部署或使用中的機器不能改部署 IP',
  IP_PILOT_FIXED: '固定試點機的部署 IP 不可變更',
  IP_OLD_PORT_IDENTITY_CHANGED: '無法證明舊 port 屬於這台機器',
  IP_OLD_PORT_AMBIGUOUS: '舊 MAC 無法唯一對應已綁定的 port',
  IP_SUBNET_MISMATCH: '新 IP 與指定的部署子網不一致',
  IP_SUBNET_UNKNOWN: '部署子網不在佈建網路的已知子網中，請先重新讀取部署子網',
}
const issue = (code, fallback) => ({ code, message: messages[code] ?? fallback ?? '無法核對部署 IP 與網路狀態' })
const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請逐台核對節點與部署 IP') }
const drift = () => { throw batchError(409, 'BATCH_MEMBER_DRIFT', '部署 IP 或網路基準已改變，請重新準備') }

export const PARTIAL_IP_RELEASE = 'IP_NETWORK_PARTIALLY_RELEASED'
export const PARTIAL_IP_RELEASE_MESSAGE = '舊網路已部分解除，請重新做網路準備'
const reasonCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : null

export function networkPreparationInvalidation(store, cycleNumber) {
  // Use completion time across the entire cycle, even after jobs age out of
  // the UI's history window. Row order breaks same-millisecond completions.
  const latest = store.db?.prepare(`SELECT j.id, j.action, j.status FROM jobs j JOIN plans p ON p.id = j.plan_id
    WHERE j.cycle_number = ? AND j.finished_at IS NOT NULL
      AND ((j.action = 'ready' AND j.status = 'completed') OR (j.action = 'set_ip' AND (
        (j.status = 'completed' AND json_extract(p.value, '$.expected.oldIp') <> json_extract(p.value, '$.expected.newIp'))
        OR (j.status = 'failed' AND j.result = ? AND json_extract(p.value, '$.expected.releaseNetwork') = 1))))
    ORDER BY j.finished_at DESC, j.rowid DESC LIMIT 1`).get(cycleNumber, PARTIAL_IP_RELEASE)
  return latest?.action === 'set_ip' ? { jobId: latest.id, partial: latest.status === 'failed' } : null
}

export function needsNetworkPreparation(store, cycleNumber) {
  return networkPreparationInvalidation(store, cycleNumber) !== null
}

export function networkStageJobs(invalidation, jobs) {
  return invalidation
    ? jobs.filter(job => job.action !== 'ready' || job.status !== 'completed')
    : jobs
}

export function networkReadyAfterPartial(snapshot) {
  const node = snapshot?.node
  return node != null && ['manageable', 'available'].includes(node.provision_state)
    && node.power_state === 'power off' && node.maintenance === false
    && !['reservation', 'target_power_state', 'target_provision_state', 'instance_uuid', 'allocation_uuid', 'image_source']
      .some(key => node[key]) && !Object.keys(node.clean_step ?? {}).length && !Object.keys(node.deploy_step ?? {}).length
    && Array.isArray(snapshot.vifs) && snapshot.vifs.length <= 1 && snapshot.vifs.every(vif => uuid(vif.ID))
}

function privateIp(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)
    && value.split('.').every(n => Number(n) <= 255)
    && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value)
}

function parse(input) {
  if (!only(input, ['members', 'concurrency']) || !Array.isArray(input.members)
      || !input.members.every(m => only(m, ['nodeUuid', 'ip', 'subnetId']) && uuid(m.nodeUuid) && typeof m.ip === 'string'
        && (m.subnetId === undefined || uuid(m.subnetId)))) invalid()
  return { ...input, members: input.members.map(m => m.subnetId === undefined ? m : { ...m, subnetId: m.subnetId.toLowerCase() }) }
}

function preflightRequest(input) {
  if (only(input, ['nodeUuids']) && Array.isArray(input.nodeUuids)) {
    return membersOf(input.nodeUuids.map(nodeUuid => ({ nodeUuid })))
  }
  if (!only(input, ['members'])) invalid()
  return membersOf(parse(input).members)
}

function membersOf(members) {
  if (!members.length || members.length > MAX_BATCH_NODES || !members.every(m => uuid(m.nodeUuid))
      || new Set(members.map(m => m.nodeUuid.toLowerCase())).size !== members.length) invalid()
  return members.map(m => ({ ...m, nodeUuid: m.nodeUuid.toLowerCase() }))
}

function localMember(member, fleet, { admitting = false } = {}) {
  const { nodeUuid, ip } = member
  const row = { nodeUuid, eligible: false, reasons: [], warnings: [], currentIp: null, currentSubnetId: null, subnetId: null,
    networkAttached: false, subnetCidr: null, allocationPools: [], gatewayIp: null, provisionState: null, unchanged: false }
  const add = (code, fallback) => row.reasons.push(issue(code, fallback))
  const c = fleet.controllers.get(nodeUuid)
  if (!c || c.profile.nodeUuid !== nodeUuid) { add('NODE_NOT_FOUND', '找不到指定節點'); return { row } }
  const { profile, store } = c, snap = store.get('snapshot'), node = snap?.node, pending = store.unresolved()
  const age = Date.now() - Date.parse(snap?.checkedAt), observedAge = Date.now() - Date.parse(c.checkedAt)
  row.currentIp = profile.ip
  row.currentSubnetId = profile.subnet ?? null
  row.unchanged = ip !== undefined && ip === profile.ip && (member.subnetId === undefined || member.subnetId.toLowerCase() === profile.subnet)
  row.provisionState = node?.provision_state ?? null
  row.networkAttached = Array.isArray(snap?.vifs) && snap.vifs.length > 0
  if (fleet.administrativePending()) add('ADMINISTRATIVE_PENDING', '行政工作進行中')
  if (!profile.registeredNode) add('IP_PILOT_FIXED')
  if (store.get('enrolled', false) !== true) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
  if (!c.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
  if (!admitting && fleet.batchNodeReserved(nodeUuid)) add('BATCH_NODE_RESERVED', '批次仍保留這台機器')
  if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
  else if (pending || fleet.executingNodes.has(nodeUuid)) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
  if (store.customerHoldState().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
  if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
  if (!c.connected || !node || !(age >= -60_000 && age <= 60_000 && observedAge >= -60_000 && observedAge <= 60_000)) {
    add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
  } else if (node.uuid !== nodeUuid || node.name !== profile.nodeName) add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
  if (node && (!['manageable', 'available', ...(profile.inventoryOnly ? ['enroll'] : [])].includes(node.provision_state)
      || node.power_state !== 'power off' || node.maintenance !== false
      || ['reservation','target_power_state','target_provision_state','instance_uuid','allocation_uuid'].some(key => node[key])
      || Object.keys(node.clean_step ?? {}).length || Object.keys(node.deploy_step ?? {}).length)) add('IP_REQUIRES_IDLE_NODE')
  if (ip !== undefined && !privateIp(ip)) add('IP_INVALID')
  if (ip !== undefined && [...fleet.controllers].some(([id, other]) => id !== nodeUuid && other.profile.ip === ip)) add('IP_IN_USE_BY_NODE')
  return { row, c, snap }
}

async function observe(member, fleet, options) {
  const { row, c, snap } = localMember(member, fleet, options)
  if (row.reasons.length) return { row }
  const profileHash = batchDigest(c.profile)
  let reply
  const wantedSubnet = member.subnetId?.toLowerCase()
  try {
    reply = await c.bridge.invoke('ip-preview', { newIp: member.ip, ...(wantedSubnet ? { newSubnetId: wantedSubnet } : {}) })
  } catch { /* Fail closed. */ }
  const observation = reply?.observation
  // Older workers omit subnet fields: they never move a node off its current subnet.
  const oldSubnet = observation?.oldSubnetId ?? c.profile.subnet, newSubnet = observation?.subnetId ?? c.profile.subnet
  const subnetMismatch = reply?.ok && observation && wantedSubnet !== undefined && newSubnet !== wantedSubnet
  // A move to a subnet the Demo never read would leave ConfigDrive on the primary network values.
  const subnetUnknown = reply?.ok && observation && newSubnet !== c.profile.subnet && !fleet.deploySubnet?.knownSubnet(newSubnet)
  if (!reply?.ok || observation?.nodeUuid !== row.nodeUuid || observation.oldIp !== row.currentIp
      || observation.newIp !== (member.ip ?? row.currentIp) || observation.state !== row.provisionState
      || typeof observation.networkAttached !== 'boolean'
      || oldSubnet !== c.profile.subnet || subnetMismatch || subnetUnknown
      || observation.releaseNetwork !== (observation.networkAttached && (observation.oldIp !== observation.newIp || oldSubnet !== newSubnet))
      || !observation.subnetCidr || !Array.isArray(observation.allocationPools)
      || !Array.isArray(snap.vifs) || snap.vifs.length !== Number(observation.networkAttached)
      || (observation.oldVif ?? null) !== (snap.vifs[0]?.ID ?? null)
      || batchDigest(c.profile) !== profileHash) {
    const code = subnetMismatch ? 'IP_SUBNET_MISMATCH' : subnetUnknown ? 'IP_SUBNET_UNKNOWN'
      : reasonCode(reply?.reason) ?? 'IP_NETWORK_READ_FAILED'
    row.reasons.push(issue(code))
  } else {
    row.eligible = true
    Object.assign(row, { networkAttached: observation.networkAttached, subnetCidr: observation.subnetCidr,
      allocationPools: observation.allocationPools, gatewayIp: observation.gatewayIp, subnetId: newSubnet ?? null })
  }
  return { row, observation, profileHash }
}

export async function observeBatchIp(members, fleet) {
  const results = await Promise.all(members.map(member => observe(member, fleet)))
  return new Map(results.map(result => [result.row.nodeUuid, result]))
}

function capture(request, fleet, { ipObservations } = {}) {
  const seen = new Map()
  for (const member of request.members) {
    if (member.ip === undefined) continue
    seen.set(member.ip, (seen.get(member.ip) ?? 0) + 1)
  }
  const members = [], nodes = []
  for (const member of request.members) {
    const { row, c, snap } = localMember(member, fleet)
    const read = ipObservations?.get(member.nodeUuid)
    if (seen.get(member.ip) > 1) row.reasons.push(issue('BATCH_DUPLICATE_IP'))
    if (!row.reasons.length) {
      const result = read?.row
      if (!result?.eligible || batchDigest(c.profile) !== read.profileHash) {
        row.reasons.push(...(result?.reasons.length ? result.reasons : [issue('IP_NETWORK_READ_FAILED')]))
      } else {
        const o = read.observation
        if (o.state !== row.provisionState || (o.oldVif ?? null) !== (snap.vifs?.[0]?.ID ?? null) || snap.vifs?.length !== Number(o.networkAttached)) {
          row.reasons.push(issue('IP_NETWORK_DRIFT'))
        } else {
          Object.assign(row, { networkAttached: o.networkAttached, subnetCidr: o.subnetCidr, allocationPools: o.allocationPools,
            gatewayIp: o.gatewayIp, subnetId: o.subnetId ?? c.profile.subnet ?? null })
          members.push({ nodeUuid: row.nodeUuid, nodeName: c.profile.nodeName, profileHash: read.profileHash,
            snapshotHash: snapshotHash(snap), cycleNumber: c.store.cycleNumber(), oldIp: o.oldIp, newIp: o.newIp,
            ...(o.subnetId ? { oldSubnetId: o.oldSubnetId ?? c.profile.subnet, subnetId: o.subnetId } : {}),
            releaseNetwork: o.releaseNetwork, unchanged: row.unchanged, warnings: [], networkHash: batchDigest(o) })
        }
      }
    }
    row.eligible = row.reasons.length === 0
    nodes.push(row)
  }
  if (!nodes.every(row => row.eligible)) return { eligible: false, nodes, plan: null }
  return { eligible: true, nodes, members, concurrency: request.concurrency }
}

export async function batchIpPreflight(input, fleet) {
  const members = preflightRequest(input)
  const result = capture({ members }, fleet, { ipObservations: await observeBatchIp(members, fleet) })
  return { eligible: result.eligible, nodes: result.nodes }
}

function assertCurrent({ controller, fleet, frozen, child }) {
  const input = { nodeUuid: frozen.nodeUuid, ip: frozen.newIp }
  const { row, c, snap } = localMember(input, fleet, { admitting: true })
  if (!c || c !== controller || row.reasons.length || c.store.cycleNumber() !== frozen.cycleNumber
      || batchDigest(c.profile) !== frozen.profileHash || snapshotHash(snap) !== frozen.snapshotHash
      || batchDigest(child.expected) !== frozen.networkHash || child.expected.nodeUuid !== frozen.nodeUuid
      || child.expected.oldIp !== frozen.oldIp || child.expected.newIp !== frozen.newIp
      || (child.expected.subnetId ?? null) !== (frozen.subnetId ?? null)
      || child.expected.releaseNetwork !== frozen.releaseNetwork) drift()
}

function matches(frozen, child, job) {
  return child?.action === 'set_ip' && child.expected != null && child.nodeUuid === frozen.nodeUuid && child.cycleNumber === frozen.cycleNumber
    && (!job || job.cycle_number === frozen.cycleNumber) && child.profileHash === frozen.profileHash
    && batchDigest(child.expected) === frozen.networkHash
}

async function finish(context, jobId, result) {
  const { controller, fleet, frozen, child, isStopped } = context
  if (isStopped()) return
  const bound = result?.jobId === jobId && result.nodeUuid === frozen.nodeUuid
    && result.expected != null && batchDigest(result.expected) === frozen.networkHash
  if (result?.ok === true && bound && result.ip === frozen.newIp
      && (result.subnetId === undefined || result.subnetId === (child.expected.subnetId ?? controller.profile.subnet))) {
    fleet.commitBatchIp(controller, child, jobId)
    controller.store.status(jobId, 'completed', '部署 IP 已核對')
  } else if (result?.ok === false && result.jobStatus === 'failed') {
    const reason = reasonCode(result.reason) ?? 'BATCH_IP_FAILED'
    if (result.networkInvalidated === true) {
      if (!bound || !frozen.releaseNetwork) {
        controller.store.status(jobId, 'unknown', '部署 IP 結果待核對')
        return
      }
      controller.store.event(jobId, 'warning', `${PARTIAL_IP_RELEASE_MESSAGE}（${reason}）`)
      controller.store.status(jobId, 'failed', PARTIAL_IP_RELEASE)
    } else controller.store.status(jobId, 'failed', reason)
  } else controller.store.status(jobId, 'unknown', '部署 IP 結果待核對')
}

async function run(context, jobId, recovery = false) {
  const { controller, frozen, child, isStopped } = context
  try {
    const result = await controller.bridge.invoke(recovery ? 'ip-receipt' : 'set_ip', {
      jobId, expected: child.expected, authorized: true, exclusiveWindow: true, releaseNetwork: frozen.releaseNetwork,
    })
    await finish(context, jobId, result)
  } catch {
    if (!isStopped()) controller.store.status(jobId, 'unknown', '部署 IP 結果待核對')
  }
}

export const ipBatchAction = Object.freeze({
  id: 'ip', planAction: 'batch_ip', jobAction: 'set_ip',
  consent: Object.freeze(['exclusiveWindow']), optionalConsent: Object.freeze(['releaseNetwork']),
  requiredConsent: plan => plan.members.some(m => m.releaseNetwork) ? ['releaseNetwork'] : [],
  executeFlags: Object.freeze({ exclusiveWindow: true }), privateFields: Object.freeze([]),
  parse, capture, preflight: batchIpPreflight,
  confirmation: plan => 'IP ' + plan.members.length,
  async prepare(context) {
    const { frozen, fleet, controller } = context
    const read = await observe({ nodeUuid: frozen.nodeUuid, ip: frozen.newIp,
      ...(frozen.subnetId ? { subnetId: frozen.subnetId } : {}) }, fleet, { admitting: true })
    if (!read.row.eligible) {
      if (read.row.reasons.some(reason => reason.code === 'IP_OLD_PORT_AMBIGUOUS')) {
        throw batchError(409, 'IP_OLD_PORT_AMBIGUOUS', messages.IP_OLD_PORT_AMBIGUOUS)
      }
      drift()
    }
    const child = { id: randomUUID(), action: 'set_ip', confirmation: 'IP 1', nodeUuid: frozen.nodeUuid,
      profileHash: frozen.profileHash, originalProfileHash: controller.profileHash,
      cycleNumber: frozen.cycleNumber, expected: read.observation }
    assertCurrent({ ...context, child })
    controller.store.plan(child)
    return child
  },
  verify(context) {
    const { controller, frozen, child } = context
    if (!matches(frozen, controller.store.getPlan(child.id))) drift()
    assertCurrent(context)
  },
  execute(context, value, beforeBegin) {
    const { controller, frozen, child } = context
    beforeBegin(child, null)
    assertCurrent(context)
    const store = controller.store
    const begun = store.begin({ id: randomUUID(), action: 'set_ip', title: '更新部署 IP',
      planId: child.id, idem: value.idempotencyKey })
    if (!begun.existing) {
      if (frozen.unchanged) store.status(begun.id, 'completed', '部署 IP 維持原值')
      else {
        store.status(begun.id, 'running')
        void run(context, begun.id)
      }
    }
    return { jobId: begun.id }
  },
  resume(context, jobId) { return run(context, jobId, true) },
  matchesChild: matches,
  failureOutcome: (_controller, job) => ({ code: job?.result === 'IP_OLD_PORT_AMBIGUOUS' ? job.result : 'BATCH_IP_FAILED', unsafe: false }),
  memberMessage: (status, member) => status === 'succeeded' && member
    ? '部署 IP 已更新為 ' + member.newIp + (member.releaseNetwork ? '；請重新做網路準備' : '') : null,
  batchFields: () => ({}),
})
