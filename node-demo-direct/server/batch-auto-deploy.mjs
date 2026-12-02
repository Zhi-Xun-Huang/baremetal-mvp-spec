import { effectiveImages } from './image-approvals.mjs'
import { randomUUID } from 'node:crypto'
import { actionsFor } from './batch-actions.mjs'
import { batchDigest, batchError, BATCH_PLAN_TTL_MS, only, uuid } from './batch-core.mjs'
import { batchOperator, createBatchPlan, parseBatchConfirmation, parseBatchPlan } from './batch-plan.mjs'
import { normalizeBatchIPv4, normalizeBatchMac, renderBatchConfigDrives, generateBatchHostnames, checkBatchHostnames } from './batch-configdrive.mjs'
import { observeBatchIp } from './batch-ip.mjs'
import { markBatchTemplateUsed } from './batch-configdrive-templates.mjs'
import { approvalDisks, inventoryFresh, storageTarget } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'

const windowMs = 30 * 60_000
const totalMs = 12 * 60 * 60_000
const readyBudgetMs = 10 * 60_000
const terminal = ['completed', 'partial', 'cancelled', 'closed_unresolved']
const unresolved = ['paused_restart', 'needs_reconciliation', 'closed_unresolved']
const issue = (code, message) => ({ code, message })
const drift = () => issue('BATCH_MEMBER_DRIFT', '節點、部署設定或核准內容已變更')
const diskMismatch = () => issue('AUTO_DISKS_MISMATCH', '本次盤點與核定的磁碟 WWN、序號或顆數不符')
const startStateIssue = () => issue('AUTO_REQUIRES_MANAGEABLE_OFF',
  '全自動部署需要 manageable 或 available、關機的機器；已部署的機器請先退役回收')
const cycleExited = () => issue('AUTO_CYCLE_DECOMMISSIONED', '這台機器已退出或正在退出，不能開始新一輪')
const planDrift = () => batchError(409, 'BATCH_PLAN_DRIFT', '全自動部署基準已變更，請重新準備')
const emptyInstanceHashes = new Set([batchDigest({}), batchDigest(null)])
const unavailable = () => batchError(404, 'BATCH_NOT_FOUND', '找不到指定全自動批次')
const iso = time => new Date(time).toISOString()
const identity = ({ ip, registrationRevision, ...profile }) => batchDigest(profile)
// batch_ip may move a member to its expected subnet; compare identity against the original one.
const identityAt = (profile, member) => identity(member.originalSubnetId === undefined ? profile
  : { ...profile, subnet: member.originalSubnetId })
const expectedSubnet = member => member.expectedSubnetId ?? member.originalSubnetId
// The IP stage runs when either the address or the deployment subnet changes.
const ipChanges = member => member.originalIp !== member.expectedIp ||
  (member.expectedSubnetId !== undefined && member.expectedSubnetId !== member.originalSubnetId)
const ipMember = member => ({ nodeUuid: member.nodeUuid, ip: member.expectedIp,
  ...(member.expectedSubnetId !== undefined && member.expectedSubnetId !== member.originalSubnetId ? { subnetId: member.expectedSubnetId } : {}) })
const networkFor = (fleet, member, c) => fleet.deploySubnet?.defaultsFor(member.expectedSubnetId ?? c?.profile.subnet)
const pairs = disks => disks.map(({ wwn, serial }) => [wwn, serial]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
const imageFor = (c, id) => {
  const catalog = c.store.get('catalog')
  const image = catalog?.images?.find(item => item.id === id)
  const approved = effectiveImages(c)?.find(item => item.id === id)
  return !catalog?.error && catalog?.checkedAt && image?.sha512 && image.sha512 === approved?.sha512 ? image : null
}


function parse(input, fleet) {
  const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對全自動部署的機器、儲存目標與 IP') }
  if (!only(input, ['imageId', 'template', 'namingRule', 'concurrency', 'members']) || !Array.isArray(input.members)) invalid()
  const members = input.members.map(member => {
    if (!only(member, ['nodeUuid', 'storageMode', 'storageTarget', 'hostname', 'ip', 'subnetId'])
        || !['direct', 'raid1'].includes(member.storageMode)
        || (member.ip !== undefined && normalizeBatchIPv4(member.ip) !== member.ip)
        || (member.subnetId !== undefined && !uuid(member.subnetId))) invalid()
    const { storageMode, ip, subnetId, ...deployment } = member
    return deployment
  })
  const { members: parsed, ...rest } = parseBatchPlan({ ...input, members }, actionsFor(fleet).requireId('deploy'))
  return { ...rest, members: parsed.map((member, index) => ({ ...member,
    storageMode: input.members[index].storageMode,
    ...(input.members[index].ip === undefined ? {} : { ip: input.members[index].ip }),
    ...(input.members[index].subnetId === undefined ? {} : { subnetId: input.members[index].subnetId.toLowerCase() }),
  })) }
}

function matchingDisks(controller, member) {
  try {
    const inventory = controller.store.get('inventory')
    const disks = approvalDisks(inventory, member.nodeUuid)
    return disks.length === member.disks.length && disks.length === controller.profile.storageApproval?.diskCount &&
      batchDigest(pairs(disks)) === batchDigest(pairs(member.disks)) &&
      batchDigest(pairs(disks)) === batchDigest(pairs(controller.profile.disks))
  } catch { return false }
}

function approvedInventory(controller, binding, member) {
  return uuid(binding?.jobId) && matchingDisks(controller, member) &&
    binding.hash === batchDigest(controller.store.get('inventory'))
}

function configDrive(template, member, defaults) {
  const ip=member.expectedIp
  const rendered = renderBatchConfigDrives({ templateUserData: template, defaults,
    nodes: [{ nodeUuid: member.nodeUuid, nodeName: member.nodeName, ip, mac: member.mac }],
    hostnames: [member.hostname] })
  return rendered.ok ? rendered.items[0].sha256 : null
}

function projectIpObservation(observation) {
  if (!observation || !inspectionPrecedesIp) return observation
  // Every member reaching IP has completed inspection, which detaches the
  // Ironic VIF before cleaning and leaves the Neutron port in place.
  return { ...observation, state: 'manageable', networkAttached: false, oldVif: null, releaseNetwork: false }
}

function idleOff(node, provisionState) {
  return node?.provision_state === provisionState && node.power_state === 'power off' &&
    node.maintenance === false && !node.reservation && !node.target_provision_state && !node.target_power_state
}

function canPrepareAvailable(node) {
  const hasStep = step => step != null && (typeof step !== 'object' || Object.keys(step).length !== 0)
  return idleOff(node, 'available') && !node.instance_uuid && !node.allocation_uuid &&
    emptyInstanceHashes.has(node.instanceInfoHash) && !node.image_source && !node.root_device &&
    !node.last_error && !hasStep(node.clean_step) && !hasStep(node.deploy_step)
}

function exiting(store, completion = store.cycleCompletion()) {
  return completion.decommissioned || store.jobs().some(job =>
    job.cycleNumber === store.cycleNumber() && job.action === 'decommission')
}

function controllerWithKv(controller, get) {
  const view = Object.create(controller)
  view.store = Object.create(controller.store)
  view.store.get = get
  return view
}

function storedStorageGuard(member, controller) {
  const receipt = controller.store.get('storageReceipt')
  const expectedTarget = member.storageMode === 'raid1' ? member.storageTarget : null
  if (controller.store.get('storageMode') !== member.storageMode || receipt?.mode !== member.storageMode ||
      batchDigest(receipt.target ?? null) !== batchDigest(expectedTarget)) return drift()
  return null
}

function readyStorageGuard(member, controller) {
  if (inventoryFresh(controller.store.get('inventory')) && !matchingDisks(controller, member)) return diskMismatch()
  return storedStorageGuard(member, controller)
}

const nodeMember = ({ nodeUuid }) => ({ nodeUuid })
const inspect = {
  action: 'inspect',
  toNativeMember: nodeMember,
  beforeSave(row, remaining, fleet) {
    for (const { nodeUuid } of remaining)
      row.state.priorRuns[nodeUuid] = fleet.controllers.get(nodeUuid).store.get('inventory')?.report?.run_id ?? null
  },
  onMemberSucceeded(row, member, controller) {
    const { nodeUuid, jobId } = member
    const binding = { jobId, hash: controller?.store.get('inspectInventory:' + jobId) }
    const frozen = row.plan.members.find(m => m.nodeUuid === nodeUuid)
    const runId = controller?.store.get('inventory')?.report?.run_id
    if (!controller || runId === row.state.priorRuns[nodeUuid] || !approvedInventory(controller, binding, frozen))
      return diskMismatch()
    row.state.inventory[nodeUuid] = binding
    return null
  },
}

export const STAGE_SPECS = Object.freeze({
  prepare: {
    action: 'prepare',
    toNativeMember: nodeMember,
    toNativeInput: () => ({ forceOffFallback: false }),
    selectMember: member => member.prepareRequired,
    startGuard(member, node) {
      if (!member.prepareRequired || !canPrepareAvailable(node) ||
          node.provision_state !== member.initialProvisionState || node.power_state !== member.initialPowerState) return drift()
      return null
    },
  },
  inspect: {
    ...inspect,
    startGuard: (member, node) => member.initialProvisionState && !idleOff(node, 'manageable') ? drift() : null,
  },
  erase: {
    action: 'erase',
    toNativeMember: member => ({ nodeUuid: member.nodeUuid, storageMode: member.storageMode,
      ...(member.storageMode === 'raid1' ? { storageTarget: member.storageTarget } : {}) }),
    stageGuard: (member, controller, binding) => approvedInventory(controller, binding, member) ? null : diskMismatch(),
    observeIpAfter: true,
  },
  reinspect: {
    ...inspect,
    stageGuard: storedStorageGuard,
    observeIpAfter: true,
    shouldSkip(candidates, fleet, now) {
      return candidates.every(member => {
        const controller = fleet.controllers.get(member.nodeUuid)
        const captured = Date.parse(controller?.store.get('inventory')?.report?.captured_at)
        return controller && matchingDisks(controller, member) && captured + windowMs - now() > readyBudgetMs
      })
    },
  },
  ip: {
    action: 'ip',
    toNativeMember: ipMember,
    selectMember: ipChanges,
    stageGuard: storedStorageGuard,
    compatible: (member, frozen) => member.newIp === frozen.expectedIp && member.oldIp === frozen.originalIp &&
      (member.subnetId ?? frozen.originalSubnetId) === expectedSubnet(frozen) &&
      member.releaseNetwork === frozen.releaseNetwork && member.networkHash === frozen.ipNetworkHash,
    onMemberSucceeded(row, { nodeUuid, jobId }) {
      row.state.ipJobs[nodeUuid] = jobId
    },
  },
  ready: {
    action: 'ready',
    toNativeMember: nodeMember,
    usesDesiredNetwork: true,
    stageGuard: readyStorageGuard,
  },
  deploy: {
    action: 'deploy',
    toNativeMember: ({ nodeUuid, storageTarget, hostname }) => ({ nodeUuid, storageTarget, hostname }),
    toNativeInput: row => ({ imageId: row.plan.imageId, template: row.request.template }),
    usesDesiredNetwork: true,
    stageGuard: readyStorageGuard,
    compatible: (member, frozen, plan) => member.configDrive.sha256 === frozen.configDriveSha256 &&
      batchDigest(plan.image) === frozen.imageHash && member.hostname === frozen.hostname &&
      member.ip === frozen.expectedIp && member.storageMode === frozen.storageMode &&
      batchDigest(member.storageTarget) === batchDigest(frozen.storageTarget),
  },
})
Object.values(STAGE_SPECS).forEach(Object.freeze)
const stages = Object.keys(STAGE_SPECS)
const inspectionPrecedesIp = stages.slice(0, stages.indexOf('ip')).includes('inspect')

function candidateMembers(spec, candidates, fleet, now) {
  if (spec.shouldSkip?.(candidates, fleet, now)) return []
  return spec.selectMember ? candidates.filter(spec.selectMember) : candidates
}

function autoStageGuard(member, spec, c, plan, binding, ipJobId, networkDefaults) {
  const moved = spec.usesDesiredNetwork
  const ip = moved ? member.expectedIp : member.originalIp
  const subnet = moved ? expectedSubnet(member) : member.originalSubnetId
  if (!c || c.profile.nodeUuid !== member.nodeUuid || c.store.cycleNumber() !== member.cycleNumber
      || identityAt(c.profile, member) !== member.identityHash || c.profile.ip !== ip
      || (subnet !== undefined && c.profile.subnet !== subnet)
      || (c.profile.registrationRevision ?? null) !== (ipJobId ?? member.registrationRevision)) return drift()
  const node = c.store.get('snapshot')?.node
  const startIssue = spec.startGuard?.(member, node)
  if (startIssue) return startIssue
  if (batchDigest(imageFor(c, plan.imageId)) !== member.imageHash ||
      batchDigest(currentIpa) !== plan.ipaHash ||
      configDrive(plan.template, member, networkDefaults) !== member.configDriveSha256) return drift()
  return spec.stageGuard?.(member, c, binding) ?? null
}
const stoppedMessage = {
  AUTO_STAGE_EXPIRED: '已超過下一段的 30 分鐘啟動期限',
  AUTO_CHAIN_EXPIRED: '全自動流程已達 12 小時上限',
  AUTO_RECONCILIATION_REQUIRED: '本段有結果待核對，已停止後續步驟',
  AUTO_NO_MEMBERS: '沒有機器符合後續步驟資格',
  AUTO_STAGE_FAILED: '無法安全完成階段切換，請核對狀態',
  BATCH_DIGEST_MISMATCH: '全自動計畫摘要不符，已停止',
  BATCH_ACTION_DISABLED: '必要的批次功能已關閉',
}

export class BatchAutoDeploy {
  constructor(fleet, { now = Date.now, pollMs = 250 } = {}) {
    this.fleet = fleet
    this.store = fleet.batchDatabase()
    this.db = this.store.db
    this.now = now
    this.pollMs = pollMs
    this.nativeFleet = Object.create(fleet)
    this.nativeFleet.batchAutoReserved = () => false
    this.nativeFleet.batchNodeReserved = id => this.store.reserved(id)
  }

  enabled() { return this.fleet.batchEnabled }
  requireEnabled() {
    if (!this.enabled()) throw batchError(404, 'BATCH_ACTION_DISABLED', '全自動批次部署尚未啟用')
  }
  read(id) {
    const row = this.db.prepare('SELECT * FROM batch_auto_chains WHERE id=?').get(id)
    return row && { ...row, plan: JSON.parse(row.plan), request: JSON.parse(row.request), state: JSON.parse(row.state) }
  }
  active() {
    return this.db.prepare("SELECT id FROM batch_auto_chains WHERE phase='running' LIMIT 1").get()
  }

  async observe(request) {
    const ids = request.members.map(m => m.nodeUuid)
    await this.fleet.batchRefresh(ids)
    // Image reads are synthetic in tests and use the same catalogue as native deploy.
    await Promise.allSettled(ids.map(id => this.fleet.controllers.get(id)?.refreshImages()))
    const changes = request.members.flatMap(m => {
      const profile = this.fleet.controllers.get(m.nodeUuid)?.profile
      const moved = m.subnetId !== undefined && m.subnetId !== profile?.subnet
      if ((m.ip === undefined || m.ip === profile?.ip) && !moved) return []
      return [{ nodeUuid: m.nodeUuid, ip: m.ip ?? profile?.ip, ...(moved ? { subnetId: m.subnetId } : {}) }]
    })
    return observeBatchIp(changes, this.fleet)
  }

  async capture(request) {
    return this.captureCurrent(request, await this.observe(request))
  }

  captureCurrent(request, observations) {
    const ids = request.members.map(m => m.nodeUuid)
    const registry = actionsFor(this.fleet)
    let hostnames = request.members.map(m => m.hostname ?? this.fleet.controllers.get(m.nodeUuid)?.profile.nodeName)
    if (request.namingRule) {
      try { hostnames = generateBatchHostnames({ ...request.namingRule, count: ids.length }) }
      catch { hostnames = [] }
    }
    const named = checkBatchHostnames(hostnames)
    const images = ids.map(id => this.fleet.controllers.get(id))
      .filter(Boolean).map(c => imageFor(c, request.imageId)).filter(Boolean)
    const inconsistentImage = new Set(images.map(batchDigest)).size > 1
    const frozen = []
    const nodes = ids.map((nodeUuid, index) => {
      const selected = request.members[index]
      const c = this.fleet.controllers.get(nodeUuid)
      const node = c?.store.get('snapshot')?.node
      const completion = c?.store.cycleCompletion()
      const decommissioned = c && exiting(c.store, completion)
      const startCycleRequired = Boolean(completion?.canStartNext && !decommissioned)
      const expectedCycleNumber = c?.store.cycleNumber() ?? null
      const prepareRequired = startCycleRequired || node?.provision_state === 'available'
      const { action } = prepareRequired ? STAGE_SPECS.prepare : STAGE_SPECS.inspect
      let preflightFleet = this.fleet
      if (startCycleRequired && !c.store.unresolved()) {
        const changes = c.store.cycleStartChanges(expectedCycleNumber)
        const projected = controllerWithKv(c, (key, fallback) =>
          Object.hasOwn(changes, key) ? changes[key] : c.store.get(key, fallback))
        preflightFleet = Object.create(this.fleet)
        preflightFleet.controllers = new Map(this.fleet.controllers).set(nodeUuid, projected)
      }
      const preflight = registry.requireId(action).preflight({ nodeUuids: [nodeUuid] }, preflightFleet)
      const row = { mode: 'first', restoreAvailable: false, ...preflight.nodes[0] }
      const reasons = [...row.reasons]
      const add = (code, message) => reasons.push(issue(code, message))
      if (this.fleet.batchNodeReserved(nodeUuid)) add('BATCH_NODE_RESERVED', '批次仍保留這台機器')
      if (!named.valid) add('BATCH_NAMING_INVALID', '請核對各台主機名稱格式及唯一性')
      if (!c) return { ...row, eligible: false, reasons, startCycleRequired: false }
      const { profile, store } = c, disks = profile.disks
      const approved = profile.storageApproval
      const inventoryApproved = !profile.inventoryOnly && Array.isArray(disks) && disks.length > 0 &&
        disks.length === approved?.diskCount && /^[0-9a-f]{64}$/.test(approved.reportSha256 ?? '') &&
        ['wwn','serial'].every(key => disks.every(d => typeof d?.[key] === 'string' && d[key].trim()) &&
          new Set(disks.map(d => d[key])).size === disks.length)
      if (!inventoryApproved) add('AUTO_DISKS_NOT_APPROVED', '請先核定這台機器的磁碟')
      if (decommissioned) reasons.unshift(cycleExited())
      if (!(prepareRequired ? canPrepareAvailable(node) : idleOff(node, 'manageable')))
        reasons.push(startStateIssue())
      if (!prepareRequired && c.state().stages.find(stage => stage.id === 'prepare')?.status !== 'completed')
        add('AUTO_PREPARE_REQUIRED', '請先完成第 2 步回收至可管理')
      let target
      try { target = storageTarget(selected.storageTarget, disks, selected.storageMode) }
      catch { add('BATCH_STORAGE_TARGET_INVALID', '請選擇已核定的系統碟或 RAID1 成員') }
      if (selected.storageMode === 'raid1' && !c.state().capabilities.raidEnabled)
        add('BATCH_STORAGE_TARGET_INVALID', '這台機器目前無法建立 OS RAID1')
      const image = imageFor(c, request.imageId)
      if (!image) add('IMAGE_NOT_APPROVED', '所選映像不在本機目前的核准目錄')
      else if (inconsistentImage) add('BATCH_IMAGE_INCONSISTENT', '各節點映像基準不一致，請更新映像目錄')
      else if (selected.storageMode === 'raid1' && image.raidImageReady !== true)
        add('RAID_IMAGE_NOT_READY', '映像尚未核對 RAID1 開機需求')
      const observed = observations.get(nodeUuid)
      if (observed && !observed.row.eligible) reasons.push(...observed.row.reasons)
      const initialNetwork = observed?.observation
      const ipNetwork = projectIpObservation(initialNetwork)
      const expectedIp = selected.ip ?? profile.ip
      // The worker may place a new IP on another subnet even when none was named.
      const expectedSubnetId = selected.subnetId ?? initialNetwork?.subnetId ?? profile.subnet
      if (!normalizeBatchIPv4(expectedIp) || !normalizeBatchMac(profile.mac) ||
          request.members.some(m => m.nodeUuid !== nodeUuid &&
            (m.ip ?? this.fleet.controllers.get(m.nodeUuid)?.profile.ip) === expectedIp))
        add('AUTO_IP_CONFLICT', '請核對部署 IP 與網卡，批次部署 IP 不可重複')
      const member = { nodeUuid, nodeName: profile.nodeName, hostname: hostnames[index], mac: profile.mac,
        expectedCycleNumber, startCycleRequired, cycleNumber: expectedCycleNumber + Number(startCycleRequired),
        identityHash: identity(profile), registrationRevision: profile.registrationRevision ?? null,
        initialProvisionState: node?.provision_state ?? null, initialPowerState: node?.power_state ?? null, prepareRequired,
        originalIp: profile.ip, expectedIp,
        ...(profile.subnet === undefined ? {} : { originalSubnetId: profile.subnet, expectedSubnetId }),
        storageMode: selected.storageMode, storageTarget: target,
        disks: inventoryApproved ? structuredClone(disks) : [], image, imageHash: batchDigest(image),
        // Confirmation still rejects any replacement of the initial attachment.
        ...(initialNetwork?.oldVif ? { initialIpVif: initialNetwork.oldVif } : {}),
        ipNetworkHash: ipNetwork ? batchDigest(ipNetwork) : null,
        releaseNetwork: ipNetwork?.releaseNetwork === true }
      const hash = configDrive(request.template, member, networkFor(this.fleet, member, c))
      if (!hash) add('BATCH_CONFIGDRIVE_INVALID', '無法產生部署 ConfigDrive')
      frozen.push({ ...member, configDriveSha256: hash })
      return { ...row, eligible: !reasons.length, reasons, provisionState: member.initialProvisionState,
        powerState: member.initialPowerState, diskCount: member.disks.length, prepareRequired, startCycleRequired,
        originalIp: member.originalIp, expectedIp,
        ...(member.originalSubnetId === undefined ? {} : { originalSubnetId: member.originalSubnetId, expectedSubnetId }),
        releaseNetwork: member.releaseNetwork }
    })
    return { eligible: nodes.every(row => row.eligible), nodes, members: frozen }
  }

  async preflight(input) {
    this.requireEnabled()
    const { eligible, nodes } = await this.capture(parse(input, this.fleet))
    return { eligible, nodes }
  }

  async plan(input, rawOperator) {
    this.requireEnabled()
    const request = parse(input, this.fleet), operator = batchOperator(rawOperator)
    const { eligible, nodes, members } = await this.capture(request)
    if (!eligible) return { eligible, nodes, plan: null }
    const now = this.now()
    const fields = { id: randomUUID(), action: 'batch_auto_deploy', createdBy: operator,
      createdAt: iso(now), expiresAt: iso(now + BATCH_PLAN_TTL_MS), confirmation: 'AUTO-DEPLOY ' + members.length,
      ipaHash: batchDigest(currentIpa), concurrency: request.concurrency, imageId: request.imageId,
      templateHash: batchDigest(request.template), releaseNetworkRequired: members.some(m => m.releaseNetwork), members }
    const plan = { ...fields, digest: batchDigest(fields) }
    this.db.prepare('INSERT INTO batch_auto_chains(id,plan,request,state) VALUES(?,?,?,?)')
      .run(plan.id, JSON.stringify(plan), JSON.stringify(request), '{}')
    return { eligible, nodes, plan }
  }

  verify(row, input, operator) {
    if (!row || row.phase !== null) throw batchError(409, 'BATCH_PLAN_UNAVAILABLE', '計畫不存在或已使用')
    const { digest, ...fields } = row.plan
    if (fields.createdBy !== operator) throw batchError(403, 'BATCH_OPERATOR_MISMATCH', '只能確認自己建立的計畫')
    if (!(Date.parse(fields.expiresAt) > this.now())) throw batchError(409, 'BATCH_PLAN_EXPIRED', '計畫已過期')
    if (input.digest !== digest || digest !== batchDigest(fields) || fields.templateHash !== batchDigest(row.request.template))
      throw batchError(409, 'BATCH_DIGEST_MISMATCH', '計畫摘要不符')
    if (input.confirmation !== fields.confirmation || input.exclusiveWindow !== true || input.overwriteDisks !== true ||
        (fields.releaseNetworkRequired ? input.releaseNetwork !== true : Object.hasOwn(input, 'releaseNetwork')))
      throw batchError(400, 'BATCH_CONSENT_REQUIRED', '請確認維護窗、磁碟覆寫及所需的網路釋放同意')
  }

  prior(input, operator) {
    const row = this.db.prepare('SELECT id,request_digest FROM batch_auto_chains WHERE idem=?').get(input.idempotencyKey)
    if (!row) return null
    if (row.request_digest !== batchDigest({ input, operator }))
      throw batchError(409, 'BATCH_IDEMPOTENCY_CONFLICT', '冪等識別碼已用於其他請求')
    return { chainId: row.id }
  }

  async confirm(rawInput, rawOperator) {
    this.requireEnabled()
    if (!only(rawInput, ['planId','digest','confirmation','exclusiveWindow','overwriteDisks','releaseNetwork','idempotencyKey']))
      throw batchError(400, 'BATCH_CONFIRMATION_INVALID', '批次確認欄位不符')
    const input = parseBatchConfirmation(rawInput), operator = batchOperator(rawOperator)
    const prior = this.prior(input, operator)
    if (prior) return prior
    const initial = this.read(input.planId)
    this.verify(initial, input, operator)
    const observations = await this.observe(initial.request)
    const cycleMembers = initial.plan.members.filter(member => member.startCycleRequired)
    const stores = cycleMembers.map(({nodeUuid}) => {
      const controller = this.fleet.controllers.get(nodeUuid)
      if (!controller) throw planDrift()
      return controller.store
    })
    const result = this.store.transactionWithCycleStores(stores, access => {
      const raced = this.prior(input, operator)
      if (raced) return raced
      this.requireEnabled()
      const row = this.read(input.planId), now = this.now()
      this.verify(row, input, operator)
      if (this.active() || this.store.active())
        throw batchError(409, 'BATCH_IN_PROGRESS', '已有批次或組合流程進行中')
      const captured = this.captureCurrent(row.request, observations)
      if (!captured.eligible || batchDigest(captured.members) !== batchDigest(row.plan.members)) throw planDrift()
      const nativeFleet = Object.create(this.nativeFleet)
      nativeFleet.controllers = new Map(this.fleet.controllers)
      for (const member of cycleMembers) {
        const { nodeUuid, expectedCycleNumber } = member
        const c = this.fleet.controllers.get(nodeUuid)
        const kv = access.get(c.store)
        this.fleet.assertLocalLifecycleWritable(nodeUuid)
        this.fleet.assertApprovalWritable(nodeUuid)
        c.assertCustomerHoldWritable()
        if (exiting(c.store) || !kv) throw planDrift()
        kv.apply(c.store.cycleStartChanges(expectedCycleNumber))
        nativeFleet.controllers.set(nodeUuid, controllerWithKv(c, kv.get))
      }
      const deadline = now + totalMs
      const state = { index: 0, steps: [], excluded: [], inventory: {}, priorRuns: {}, ipJobs: {}, deadline, stageDeadline: now + windowMs }
      this.db.prepare("UPDATE batch_auto_chains SET phase='running',idem=?,request_digest=?,state=? WHERE id=?")
        .run(input.idempotencyKey, batchDigest({ input, operator }), JSON.stringify(state), row.id)
      for (const member of row.plan.members)
        this.db.prepare('INSERT INTO batch_auto_reservations(node_uuid,chain_id) VALUES(?,?)').run(member.nodeUuid,row.id)
      this.launch({ ...row, state }, row.plan.members.filter(STAGE_SPECS.prepare.selectMember),
        undefined, { nativeFleet, strict: cycleMembers.length > 0 })
      markBatchTemplateUsed(this.db, row.request.template)
      return { chainId: row.id }
    })
    this.wake()
    return result
  }

  finish(row, phase, reason = null) {
    this.db.prepare('UPDATE batch_auto_chains SET phase=?,reason=?,state=? WHERE id=?')
      .run(phase, reason, JSON.stringify(row.state), row.id)
    this.db.prepare('DELETE FROM batch_auto_reservations WHERE chain_id=?').run(row.id)
  }

  save(row) {
    this.db.prepare('UPDATE batch_auto_chains SET state=?,current_batch_id=? WHERE id=?')
      .run(JSON.stringify(row.state), row.state.steps.at(-1)?.batchId ?? null, row.id)
  }

  get(id) {
    const row = uuid(id) && this.read(id.toLowerCase())
    if (!row?.phase) throw unavailable()
    const { steps, excluded, deadline, stageDeadline } = row.state
    const batches = steps.map(step => {
      const batch = step.batchId ? this.fleet.batchGet(step.batchId) : null
      return { ...step, status: batch?.status ?? step.status, batch }
    })
    return { chainId: row.id, planId: row.id, phase: row.phase, reason: row.reason, message: stoppedMessage[row.reason] ?? null,
      deadline: iso(deadline), stageDeadline: iso(stageDeadline), steps: batches,
      members: row.plan.members.map(m => {
        const exclusion = excluded.find(item => item.nodeUuid === m.nodeUuid) ?? null
        const last = batches.findLast(step => step.batch?.members.some(member => member.nodeUuid === m.nodeUuid))
        return { nodeUuid: m.nodeUuid, hostname: m.hostname, expectedIp: m.expectedIp, stage: exclusion?.stage ?? last?.stage ?? null,
          ...(m.prepareRequired === false ? { prepareStatus: 'skipped' } : {}),
          status: exclusion ? 'excluded' : last?.batch.members.find(member => member.nodeUuid === m.nodeUuid).status ?? 'pending', exclusion }
      }) }
  }

  cancel(id, input) {
    if (!only(input, [])) throw batchError(400, 'BATCH_CANCEL_INVALID', '取消只接受空物件')
    let batchId
    const state = this.store.transaction(() => {
      const row = uuid(id) && this.read(id.toLowerCase())
      if (!row?.phase) throw unavailable()
      if (row.phase === 'cancelled') return this.get(id)
      if (row.phase !== 'running') throw batchError(409, 'BATCH_CHAIN_NOT_CANCELLABLE', '流程已結束')
      batchId = row.state.steps.at(-1)?.batchId
      if (batchId) this.store.cancelInTransaction(batchId)
      this.finish(row, 'cancelled')
      return this.get(id)
    })
    if (batchId) this.store.finish(batchId)
    return state
  }

  wake() {
    if (this.stopped || this.timer || !this.active()) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.advance().catch(() => {}).finally(() => this.wake())
    }, this.pollMs)
    this.timer.unref()
  }
  stop() { this.stopped = true; clearTimeout(this.timer) }
  advance() {
    if (this.stopped) return Promise.resolve()
    return this.flight ??= this.tick().finally(() => { this.flight = null })
  }

  guard(batchId, c) {
    const row = this.active()
    if (!row) return
    const chain = this.read(row.id)
    const step = chain.state.steps.at(-1)
    if (step?.batchId !== batchId) return
    const { digest, ...fields } = chain.plan
    if (batchDigest(fields) !== digest || fields.templateHash !== batchDigest(chain.request.template))
      throw batchError(409, 'BATCH_DIGEST_MISMATCH', '全自動計畫摘要不符，已停止')
    const reason = this.checkMember(chain, step.stage, c.profile.nodeUuid)
    if (reason) throw batchError(409, reason.code, reason.message)
    if (!this.enabled() || this.now() >= chain.state.deadline)
      throw batchError(409, 'BATCH_STOPPED_BEFORE_EXECUTE', '全自動流程已停止派發')
  }

  checkMember(row, stage, nodeUuid, fleet = this.fleet) {
    const member = row.plan.members.find(m => m.nodeUuid === nodeUuid), c = fleet.controllers.get(nodeUuid)
    return autoStageGuard(member, STAGE_SPECS[stage], c, { ...row.plan, template: row.request.template },
      row.state.inventory[nodeUuid], row.state.ipJobs[nodeUuid], networkFor(fleet, member, c))
  }

  exclude(row, stage, nodeUuid, reason) {
    row.state.excluded.push({ nodeUuid, stage, ...reason })
    this.db.prepare('DELETE FROM batch_auto_reservations WHERE chain_id=? AND node_uuid=?').run(row.id, nodeUuid)
  }

  launch(row, candidates, observations, { nativeFleet = this.nativeFleet, strict = false } = {}) {
    const stage = stages[row.state.index], spec = STAGE_SPECS[stage]
    const { action } = spec, adapter = actionsFor(this.fleet).requireId(action)
    const selected = candidates.filter(member => {
      const reason = this.checkMember(row, stage, member.nodeUuid, nativeFleet)
      if (strict && reason) throw planDrift()
      if (reason) this.exclude(row, stage, member.nodeUuid, reason)
      return !reason
    })
    const nativeMembers = selected.map(spec.toNativeMember)
    const input = spec.toNativeInput?.(row) ?? {}
    const options = { action, now: this.now(), ipObservations: observations }
    const capture = members => createBatchPlan({ ...input, members, concurrency: row.plan.concurrency },
      row.plan.createdBy, nativeFleet, options)
    let remaining = nativeMembers
    // Keep group conflict checks (duplicate BMC, disk WWNs, or IP) intact.
    // Retry planning only with ineligible members removed; no native work is repeated.
    while (remaining.length) {
      const result = capture(remaining)
      if (result.eligible) {
        const memberById = new Map(selected.map(m => [m.nodeUuid, m]))
        const incompatible = spec.compatible ? result.plan.members.filter(member =>
          !spec.compatible(member, memberById.get(member.nodeUuid), result.plan)) : []
        if (incompatible.length) {
          const blocked = new Set(incompatible.map(m => m.nodeUuid))
          for (const id of blocked) this.exclude(row, stage, id, drift())
          remaining = remaining.filter(m => !blocked.has(m.nodeUuid))
          continue
        }
        this.store.save(result.privatePlan)
        const consent = [...adapter.consent, ...(adapter.requiredConsent?.(result.privatePlan) ?? [])]
        const { id, digest, confirmation } = result.plan
        const confirmed = this.store.confirmInTransaction({ planId: id, digest, confirmation, idempotencyKey: randomUUID(),
          ...Object.fromEntries(consent.map(key => [key, true])) }, row.plan.createdBy, nativeFleet,
        { ...options, dispatchDeadline: Math.min(row.state.stageDeadline, row.state.deadline) })
        spec.beforeSave?.(row, remaining, this.fleet)
        row.state.steps.push({ stage, batchId: confirmed.batchId, status: 'started' })
        this.save(row)
        return
      }
      if (strict) throw planDrift()
      const blocked = result.nodes.filter(node => !node.eligible)
      if (!blocked.length) throw new Error('Stage eligibility inconsistent')
      for (const node of blocked) this.exclude(row, stage, node.nodeUuid, node.reasons[0] ?? drift())
      const rejected = new Set(blocked.map(node => node.nodeUuid))
      remaining = remaining.filter(member => !rejected.has(member.nodeUuid))
    }
    if (spec.selectMember) {
      const excluded = new Set(row.state.excluded.map(m => m.nodeUuid))
      const unchanged = row.plan.members.filter(m => !excluded.has(m.nodeUuid) && !spec.selectMember(m))
      if (unchanged.length) {
        row.state.steps.push({ stage, status: 'skipped', batchId: null })
        row.state.index++
        return this.launch(row, unchanged)
      }
    }
    this.finish(row, 'partial', 'AUTO_NO_MEMBERS')
  }

  async tick() {
    const active = this.active()
    if (!active) return
    let row = this.read(active.id)
    const step = row.state.steps.at(-1)
    const current = step?.batchId && this.store.get(step.batchId)
    const deadline = this.now() >= row.state.deadline ? 'AUTO_CHAIN_EXPIRED' :
      (!current || current.status === 'confirmed') && this.now() >= row.state.stageDeadline ? 'AUTO_STAGE_EXPIRED' :
      !this.enabled()
        ? 'BATCH_ACTION_DISABLED' : null
    if (!current || unresolved.includes(current.status) || current.counts.unknown || current.cancelledAt || deadline) {
      this.store.transaction(() => {
        const latest = this.read(row.id)
        if (latest.phase !== 'running' || batchDigest(latest.state) !== batchDigest(row.state)) return
        if (deadline && current && !terminal.includes(current.status)) this.store.cancelInTransaction(current.batchId)
        if (current?.counts.unknown || unresolved.includes(current?.status))
          this.finish(latest, 'stopped', 'AUTO_RECONCILIATION_REQUIRED')
        else if (current?.cancelledAt) this.finish(latest, 'cancelled')
        else this.finish(latest, 'stopped', deadline ?? 'AUTO_STAGE_FAILED')
      })
      if (deadline && current) this.store.finish(current.batchId)
      return
    }
    if (!terminal.includes(current.status)) {
      if (current.status === 'confirmed') this.fleet.batchDispatcher().start(current.batchId)
      return
    }
    if (this.store.recoveryMembers(current.batchId).some(m => m.reserved)) return

    const checkpoint = batchDigest(row.state)
    const finished = Math.max(...current.members.map(m => Date.parse(m.finishedAt)))
    const nextDeadline = Math.min(finished + windowMs, row.state.deadline)
    const rejected = new Set([...row.state.excluded, ...current.members.filter(m => m.status !== 'succeeded')].map(m => m.nodeUuid))
    const remainingIds = row.plan.members.filter(m => !rejected.has(m.nodeUuid)).map(m => m.nodeUuid)
    await this.fleet.batchRefresh(remainingIds)
    await Promise.allSettled(remainingIds.map(id => this.fleet.controllers.get(id)?.refreshImages()))
    // Read IP observations outside the database transaction; capture and native
    // confirmation recheck their binding against the synchronous current state.
    const completedSpec = STAGE_SPECS[step.stage]
    const ipMembers = row.plan.members.filter(STAGE_SPECS.ip.selectMember).map(STAGE_SPECS.ip.toNativeMember)
    const observations = completedSpec?.observeIpAfter && ipMembers.length
      ? await observeBatchIp(ipMembers, this.nativeFleet) : undefined
    if (this.stopped) return
    try {
      this.store.transaction(() => {
        row = this.read(row.id)
        if (row.phase !== 'running' || batchDigest(row.state) !== checkpoint) return
        if (!this.enabled())
          return this.finish(row, 'stopped', 'BATCH_ACTION_DISABLED')
        const { digest, ...fields } = row.plan
        if (batchDigest(fields) !== digest || fields.templateHash !== batchDigest(row.request.template))
          return this.finish(row, 'stopped', 'BATCH_DIGEST_MISMATCH')
        const batch = this.store.get(current.batchId)
        if (batch.counts.unknown || unresolved.includes(batch.status)) return this.finish(row, 'stopped', 'AUTO_RECONCILIATION_REQUIRED')
        if (batch.cancelledAt) return this.finish(row, 'cancelled')
        if (!terminal.includes(batch.status) || this.store.recoveryMembers(batch.batchId).some(m => m.reserved)) return
        row.state.steps.at(-1).status = batch.status
        for (const member of batch.members) {
          if (member.status !== 'succeeded') {
            this.exclude(row, step.stage, member.nodeUuid, issue(member.resultCode ?? 'AUTO_MEMBER_FAILED', '本段操作未完成'))
            continue
          }
          const c = this.fleet.controllers.get(member.nodeUuid)
          const reason = completedSpec?.onMemberSucceeded?.(row, member, c)
          if (reason) this.exclude(row, step.stage, member.nodeUuid, reason)
        }
        const excluded = new Set(row.state.excluded.map(m => m.nodeUuid))
        const candidates = row.plan.members.filter(m => !excluded.has(m.nodeUuid))
        if (step.stage === stages.at(-1)) return this.finish(row, excluded.size ? 'partial' : 'completed')
        if (!candidates.length) return this.finish(row, 'partial', 'AUTO_NO_MEMBERS')
        if (this.now() >= row.state.deadline) return this.finish(row, 'stopped', 'AUTO_CHAIN_EXPIRED')
        if (!Number.isFinite(nextDeadline)) return this.finish(row, 'stopped', 'AUTO_STAGE_FAILED')
        if (!(nextDeadline > this.now())) return this.finish(row, 'stopped', 'AUTO_STAGE_EXPIRED')
        if (this.store.active()) return
        row.state.stageDeadline = nextDeadline
        // Persisted W-21 workflows created before prepare was added have
        // different numeric indexes. Advance from the recorded stage name.
        row.state.index = stages.indexOf(step.stage) + 1
        for (; row.state.index < stages.length; row.state.index++) {
          const stage = stages[row.state.index], spec = STAGE_SPECS[stage]
          const next = candidateMembers(spec, candidates, this.fleet, () => this.now())
          if (next.length) return this.launch(row, next, observations)
          row.state.steps.push({ stage, status: 'skipped', batchId: null })
        }
      })
    } catch {
      this.store.transaction(() => {
        const latest = this.read(row.id)
        if (latest.phase === 'running' && batchDigest(latest.state) === checkpoint)
          this.finish(latest, 'stopped', 'AUTO_STAGE_FAILED')
      })
    }
  }
}
