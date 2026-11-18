import { effectiveImages } from './image-approvals.mjs'
import { CUSTOMER_HOLD_REASON } from './domain.mjs'
import { normalizeBatchMac, normalizeBatchIPv4 } from './batch-configdrive.mjs'
import { inventoryFresh, retryIdle, stagesFor, storageTarget } from './domain.mjs'
import { checkRaidDeploymentTopology } from './storage-deployment-gate.mjs'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const isUuid = value => typeof value === 'string' && UUID.test(value)
// 2026-11-06 owner decision: burn-in is used when a customer reports a problem, so a result
// never blocks a batch. Failed/unclear results stay visible as warnings; an open session still fences.
const defaultPolicy = Object.freeze({ none: 'allow', warn: 'warn', fail: 'warn', incomplete: 'warn' })

function parseRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['nodeUuids', 'imageId'].includes(key))
      || !isUuid(input.imageId) || !Array.isArray(input.nodeUuids) || !input.nodeUuids.length
      || !input.nodeUuids.every(isUuid)) {
    throw new Error('批次預檢需要節點 UUID 清單與一個映像 ID')
  }
  return { nodeUuids: input.nodeUuids.map(id => id.toLowerCase()), imageId: input.imageId.toLowerCase() }
}

function resolvePolicy(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)
      || Object.entries(overrides).some(([status, action]) =>
        !Object.hasOwn(defaultPolicy, status) || !['allow', 'warn', 'block'].includes(action))) {
    throw new Error('跑測門檻設定不符')
  }
  return { ...defaultPolicy, ...overrides }
}

function checkBurnin(row, latest, policy) {
  let status = 'none'
  let issue = { code: 'BURNIN_NONE', message: '尚無自動 GPU 跑測判定' }
  if (latest?.level === 0) {
    issue = { code: 'BURNIN_MANUAL_ONLY', message: 'Level 0 手動模式沒有自動判定' }
  } else if (latest) {
    const validLevel = [1, 2, 3, 4].includes(latest.level)
    if (validLevel && latest.verdict === 'pass') return
    status = validLevel && ['warn', 'fail', 'incomplete'].includes(latest.verdict)
      ? latest.verdict : 'incomplete'
    issue = {
      code: 'BURNIN_' + status.toUpperCase(),
      message: { warn: '最近一次 GPU 跑測有警告', fail: '最近一次 GPU 跑測未通過', incomplete: '最近一次 GPU 跑測判定不完整' }[status],
    }
  }
  const decision = policy[status]
  if (decision === 'block') row.reasons.push(issue)
  if (decision === 'warn') row.warnings.push(issue)
}

function checkStorage(row, profile, mode, receipt) {
  const disks = profile.disks
  if (!['direct', 'raid1'].includes(mode) || !Array.isArray(disks) || !disks.length
      || disks.some(disk => typeof disk?.wwn !== 'string' || !disk.wwn.trim())
      || new Set(disks.map(disk => disk.wwn)).size !== disks.length) {
    row.reasons.push({ code: 'STORAGE_TARGET_UNAVAILABLE', message: '缺少可用的已核定儲存目標' })
    return
  }
  row.storageMode = mode
  try {
    checkRaidDeploymentTopology(mode, disks, profile.raidTargetBindingVersion)
  } catch {
    row.reasons.push({ code: 'RAID_TOPOLOGY_UNSUPPORTED', message: '目前 IPA 不支援此 RAID1 部署拓撲' })
    return
  }
  try {
    // Match the single-node controller's RAID target and legacy two-disk fallback.
    row.storageTargets = mode === 'raid1'
      ? [storageTarget(receipt?.target ?? { kind: 'raid', memberWwns: disks.map(disk => disk.wwn) }, disks, mode)]
      : disks.map(disk => storageTarget({ kind: 'disk', memberWwns: [disk.wwn] }, disks, mode))
  } catch {
    row.reasons.push({ code: 'STORAGE_TARGET_UNAVAILABLE', message: '現有儲存配置無法選定有效的系統碟或 RAID1 成員' })
  }
}

function checkNode(row, controller, imageId, policy, now, admitting) {
  const { profile, store } = controller
  const add = (code, message) => row.reasons.push({ code, message })
  const snapshot = store.get('snapshot')
  const inventory = store.get('inventory')
  const node = snapshot?.node
  const mode = store.get('storageMode', 'direct')
  const enrolled = store.get('enrolled', false) === true
  const pending = store.unresolved()
  const age = now - Date.parse(snapshot?.checkedAt)
  const fresh = controller.connected === true && !!node && age >= -60_000 && age <= 60_000

  if (store.customerHoldState?.().blocked) add('CUSTOMER_HOLD', CUSTOMER_HOLD_REASON)
  if (!enrolled) add('NODE_NOT_ENROLLED', '請先完成機器入庫')
  if (profile.inventoryOnly) add('INVENTORY_ONLY', '請先核定這台機器的儲存與部署設定')
  if (!controller.hardwareEnabled) add('HARDWARE_DISABLED', '操作服務尚未啟用')
  if (pending?.status === 'unknown') add('JOB_UNKNOWN', '上次操作結果不明，請先逐台核對')
  else if (pending || admitting) add('JOB_IN_PROGRESS', '本機正在受理或執行工作')
  if (store.get('burninOpen')) add('BURNIN_OPEN', CUSTOMER_HOLD_REASON)
  if (!fresh) add('SNAPSHOT_REFRESH_REQUIRED', '需更新狀態')
  else if (node.uuid !== row.nodeUuid || node.name !== profile.nodeName) {
    add('SNAPSHOT_IDENTITY_MISMATCH', '節點快照身分不符')
  } else if (node.provision_state !== 'available' || node.power_state !== 'power off'
      || !retryIdle(snapshot) || node.maintenance !== false || node.deploy_interface !== 'direct'
      || node.automated_clean !== false || node.last_error || node.image_source) {
    add('NODE_NOT_READY', '需要閒置、關機且可部署的 available 節點')
  }
  const freshInventory = inventoryFresh(inventory)
  if (!freshInventory) add('INVENTORY_STALE', '請重新取得本機硬體盤點')
  else if (inventory.report.node_uuid !== row.nodeUuid) add('INVENTORY_IDENTITY_MISMATCH', '盤點報告不屬於這台機器')

  if (row.reasons.length === 0) {
    const cycleNumber = store.cycleNumber()
    const deploy = stagesFor({
      enrolled, snapshot, jobs: store.jobs().filter(job => job.cycleNumber === cycleNumber),
      hardwareEnabled: controller.hardwareEnabled, accepted: store.get('acceptance'), inventory,
    }).find(stage => stage.id === 'deploy')
    if (!deploy?.enabled || deploy.retryOf) {
      add('DEPLOY_STAGE_UNAVAILABLE', '請在單機頁完成部署前步驟或處理原部署工作')
    }
  }

  if (!row.reasons.some(reason => reason.code === 'INVENTORY_ONLY')) {
    checkStorage(row, profile, mode, store.get('storageReceipt'))
  }
  const catalog = store.get('catalog')
  const approved = effectiveImages(controller)?.find(image => image.id === imageId)
  const image = Array.isArray(catalog?.images) ? catalog.images.find(image => image.id === imageId) : null
  if (!catalog || catalog.error || !catalog.checkedAt || !Array.isArray(catalog.images)) {
    add('IMAGE_CATALOG_UNAVAILABLE', '請先更新核准映像目錄')
  }
  else if (!approved || !image || !image.sha512 || image.sha512 !== approved.sha512) {
    add('IMAGE_NOT_APPROVED', '所選映像不在本機目前的核准目錄')
  } else if (mode === 'raid1' && image.raidImageReady !== true) {
    add('RAID_IMAGE_NOT_READY', '映像尚未核對 RAID1 開機需求')
  }
  checkBurnin(row, store.get('burninLatest'), policy)

  const vif = Array.isArray(snapshot?.vifs) && snapshot.vifs.length === 1 ? snapshot.vifs[0]?.ID : null
  if (fresh && !isUuid(vif)) add('VIF_REQUIRED', '節點需要單一有效的部署 VIF')
  const ip = normalizeBatchIPv4(profile.ip)
  const mac = normalizeBatchMac(profile.mac)
  if (!ip || !mac) add('NETWORK_IDENTITY_UNAVAILABLE', '本機缺少有效的固定 IP 或部署網卡 MAC')
  return { ip, mac, vif: isUuid(vif) ? vif.toLowerCase() : null }
}

export function batchPreflight(input, {
  controllers, executingNodes, administrativePending, burninPolicy = {}, now = Date.now(),
}) {
  const { nodeUuids, imageId } = parseRequest(input)
  const policy = resolvePolicy(burninPolicy)
  const nodes = nodeUuids.map(nodeUuid => ({
    nodeUuid, eligible: false, reasons: [], warnings: [], storageMode: null,
    storageTargets: [], configDrive: 'pending-template',
  }))
  const identities = new Map()
  for (const row of nodes) {
    if (administrativePending) {
      row.reasons.push({ code: 'ADMINISTRATIVE_PENDING', message: '行政工作進行中' })
      continue
    }
    const controller = controllers.get(row.nodeUuid)
    if (!controller || controller.profile.nodeUuid !== row.nodeUuid) {
      row.reasons.push({ code: 'NODE_NOT_FOUND', message: '找不到指定節點' })
      continue
    }
    if (identities.has(row.nodeUuid)) continue
    identities.set(row.nodeUuid, checkNode(row, controller, imageId, policy, now, executingNodes.has(row.nodeUuid)))
  }

  if (!administrativePending) {
    for (const [field, code, message] of [
      ['uuid', 'DUPLICATE_NODE_UUID', '批次內有重複的節點 UUID'],
      ['ip', 'DUPLICATE_FIXED_IP', '所選節點使用相同的固定 IP'],
      ['vif', 'DUPLICATE_VIF', '所選節點使用相同的 VIF'],
      ['mac', 'DUPLICATE_MAC', '所選節點使用相同的部署網卡 MAC'],
    ]) {
      const values = field === 'uuid' ? nodeUuids : [...identities.values()].map(identity => identity[field])
      const seen = new Set(), duplicates = new Set()
      for (const value of values) {
        if (value && seen.has(value)) duplicates.add(value)
        if (value) seen.add(value)
      }
      for (const row of nodes) {
        const value = field === 'uuid' ? row.nodeUuid : identities.get(row.nodeUuid)?.[field]
        if (duplicates.has(value)) row.reasons.push({ code, message })
      }
    }
  }
  for (const row of nodes) row.eligible = row.reasons.length === 0
  return { imageId, eligible: nodes.every(row => row.eligible), nodes }
}
