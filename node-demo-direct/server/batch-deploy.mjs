import { createHash } from 'node:crypto'
import { snapshotHash, storageTarget } from './domain.mjs'
import { currentIpa } from './ipa-baseline.mjs'
import { parseDocument } from 'yaml'
import { normalizeBatchMac, normalizeBatchIPv4, renderBatchConfigDrives, validateBatchTemplate, validateHostname } from './batch-configdrive.mjs'
import { batchDigest, batchError, uuid, object, only } from './batch-core.mjs'
import { batchPreflight } from './batch-preflight.mjs'
import { CONFIGDRIVE_MAX_VERSIONS } from './controller.mjs'

function templateIsValid(template) {
  try {
    if (!validateBatchTemplate(template).valid) return false
    const data = parseDocument(template, { uniqueKeys: true }).toJS()
    const hash = value => typeof value === 'string' && /^\$(1|5|6|y|2[aby])\$/.test(value)
    const safePasswordFields = value => !object(value) || ['password', 'passwd', 'hashed_passwd', 'plain_text_passwd']
      .every(key => value[key] == null || value[key] === '' || (key !== 'plain_text_passwd' && hash(value[key])))
    if (!safePasswordFields(data) || (Array.isArray(data?.users) && !data.users.every(safePasswordFields))) return false
    const change = data?.chpasswd
    if (change?.list !== undefined && (typeof change.list !== 'string' || !change.list.trim().split('\n')
      .every(line => line.indexOf(':') > 0 && hash(line.slice(line.indexOf(':') + 1).trim())))) return false
    if (change?.users !== undefined && (!Array.isArray(change.users)
      || !change.users.every(user => object(user) && user.type === 'hash' && hash(user.password)))) return false
    return true
  } catch { return false }
}

function parseDeployment(input) {
  if (!only(input, ['imageId', 'members', 'template', 'namingRule', 'concurrency']) || !uuid(input.imageId)
      || !input.members.every(member => only(member, ['nodeUuid','storageTarget','hostname']))) {
    throw batchError(400, 'BATCH_INPUT_INVALID', '請核對節點、映像及批次台數或並行上限')
  }
  const rule = input.namingRule
  if (rule !== undefined && (!only(rule, ['prefix', 'startIndex', 'padWidth'])
      || (rule.prefix !== undefined && typeof rule.prefix !== 'string')
      || [rule.startIndex, rule.padWidth].some(value => value !== undefined && (!Number.isInteger(value) || value < 0))
      || input.members.some(member => member.hostname !== undefined))) {
    throw batchError(400, 'BATCH_NAMING_INVALID', '請選擇命名規則或逐台主機名稱')
  }
  if (!templateIsValid(input.template)) {
    throw batchError(400, 'BATCH_TEMPLATE_INVALID', '共用範本無效；請檢查 YAML、登入設定及密碼雜湊')
  }
  return {
    imageId: input.imageId.toLowerCase(), concurrency: input.concurrency ?? 1, template: input.template,
    ...(input.namingRule === undefined ? {} : { namingRule: input.namingRule }),
    members: input.members.map(member => {
      const normalized = { ...member, nodeUuid: member.nodeUuid.toLowerCase() }
      if (member.hostname !== undefined) {
        const hostname = validateHostname(member.hostname)
        if (!hostname.valid) throw batchError(400, 'BATCH_NAMING_INVALID', '請核對逐台主機名稱格式')
        normalized.hostname = hostname.hostname
      }
      return normalized
    }),
  }
}

// All reads are from already collected controller state. S3 will revalidate against
// OpenStack at admission. No refresh, node plan, ConfigDrive save or worker here.
function captureDeployment(input, fleet, { ipaBaseline = currentIpa } = {}) {
  const preflight = fleet.batchPreflight({ imageId: input.imageId, nodeUuids: input.members.map(member => member.nodeUuid) })
  if (!preflight.eligible) return { eligible: false, nodes: preflight.nodes, plan: null }
  let image
  const members = input.members.map((requested, index) => {
    const controller = fleet.controllers.get(requested.nodeUuid)
    const { profile, store } = controller
    const row = preflight.nodes[index]
    let target
    try {
      target = storageTarget(requested.storageTarget, profile.disks, row.storageMode)
      if (!row.storageTargets.some(candidate => batchDigest(candidate) === batchDigest(target))) throw new Error()
    } catch {
      throw batchError(400, 'BATCH_STORAGE_TARGET_INVALID', '請逐台明確選擇已核定的系統碟或既有 RAID')
    }
    const selected = store.get('catalog').images.find(item => item.id === input.imageId)
    if (image && batchDigest(selected) !== batchDigest(image)) {
      throw batchError(409, 'BATCH_IMAGE_INCONSISTENT', '各節點映像基準不一致，請更新映像目錄')
    }
    image = selected
    const inventory = store.get('inventory')
    if (!uuid(inventory?.report?.run_id)) throw batchError(409, 'BATCH_INVENTORY_RUN_REQUIRED', '盤點缺少可追溯的 run ID，請重新盤點')
    return {
      nodeUuid: requested.nodeUuid, nodeName: profile.nodeName, cycleNumber: store.cycleNumber(),
      profileHash: batchDigest(profile), snapshotHash: snapshotHash(store.get('snapshot')),
      inventoryRun: inventory.report.run_id, inventoryCapturedAt: inventory.report.captured_at, inventoryHash: batchDigest(inventory),
      storageMode: row.storageMode, storageTarget: target, storageReceiptHash: batchDigest(store.get('storageReceipt')),
      vifId: store.get('snapshot').vifs[0].ID.toLowerCase(), ip: normalizeBatchIPv4(profile.ip), mac: normalizeBatchMac(profile.mac),
      hostname: requested.hostname ?? profile.nodeName, warnings: row.warnings,
    }
  })
  let rendered
  try {
    rendered = renderBatchConfigDrives({ templateUserData: input.template, nodes: members, namingRule: input.namingRule })
  } catch {
    throw batchError(400, 'BATCH_CONFIGDRIVE_INVALID', 'ConfigDrive 範本或命名設定無效')
  }
  if (!rendered.ok) throw batchError(400, 'BATCH_CONFIGDRIVE_INVALID', 'ConfigDrive 範本、網路或主機名稱設定無效')
  return {
    eligible: true, nodes: preflight.nodes, image, ipaBaseline: structuredClone(ipaBaseline), concurrency: input.concurrency,
    templateSha256: createHash('sha256').update(input.template).digest('hex'),
    members: members.map((member, index) => ({ ...member, hostname: rendered.items[index].hostname,
      configDrive: { sha256: rendered.items[index].sha256, sizeBytes: rendered.items[index].sizeBytes } })),
    configDrives: rendered.items,
  }
}

function verifyDeploymentMember(plan, frozen, fleet) {
    const { request, configDrives, digest, ...fields } = plan
    if (batchDigest(fields) !== digest) throw batchError(409, 'BATCH_DIGEST_MISMATCH', '批次計畫摘要不符')
    const requested = plan.request.members.find(member => member.nodeUuid === frozen.nodeUuid)
    const captured = captureDeployment({ ...plan.request, namingRule: undefined,
      members: [{ ...requested, hostname: frozen.hostname }] }, fleet)
    if (!captured.eligible) throw batchError(409, captured.nodes[0]?.reasons[0]?.code ?? 'BATCH_MEMBER_BLOCKED', '本機部署前檢查未通過')
    if (batchDigest(captured.members[0]) !== batchDigest(frozen) || batchDigest(captured.image) !== batchDigest(plan.image)
        || batchDigest(captured.ipaBaseline) !== batchDigest(plan.ipaBaseline)) {
      throw batchError(409, 'BATCH_MEMBER_DRIFT', '本機部署基準已變更')
    }
    const drive = plan.configDrives.find(item => item.nodeUuid === frozen.nodeUuid)
    const hash = typeof drive?.text === 'string' ? createHash('sha256').update(drive.text).digest('hex') : null
    if (hash !== frozen.configDrive.sha256 || captured.configDrives[0].text !== drive?.text) {
      throw batchError(409, 'BATCH_CONFIGDRIVE_MISMATCH', '批次 ConfigDrive 內容與凍結摘要不符')
    }
    return drive
  }


export const deployBatchAction = Object.freeze({
  id: 'deploy', planAction: 'batch_deploy', jobAction: 'deploy',
  consent: Object.freeze(['exclusiveWindow','overwriteDisks']),
  privateFields: Object.freeze(['configDrives']),
  parse: parseDeployment,
  preflight(input, fleet) {
    return batchPreflight(input, {controllers:fleet.controllers, executingNodes:fleet.executingNodes,
      administrativePending:fleet.administrativePending(), burninPolicy:fleet.batchBurninPolicy})
  },
  capture: captureDeployment,
  confirmation: frozen => 'DEPLOY ' + frozen.members.length,
  async prepare({plan, frozen, controller, fleet, id, isStopped}) {
    await controller.refreshImages()
    if (isStopped()) return null
    const drive = verifyDeploymentMember(plan, frozen, fleet)
    const active = controller.configDriveVersion()
    if (active.sha256 !== frozen.configDrive.sha256) {
      const versions = controller.configDriveVersions()
      const reusable = versions.find(version => version.sha256 === frozen.configDrive.sha256)
      if (reusable) {
        controller.activateConfigDrive({ versionId: reusable.id, expectedVersionId: active.id })
      } else if (versions.length >= CONFIGDRIVE_MAX_VERSIONS) {
        throw batchError(409, 'BATCH_CONFIGDRIVE_VERSIONS_FULL', '節點的 ConfigDrive 版本已達上限，請先刪除舊版本')
      } else {
        controller.saveConfigDrive({ text: drive.text, expectedVersionId: active.id, label: 'batch:' + id })
      }
    }
    return controller.prepare('deploy', plan.image.id, undefined, frozen.storageTarget)
  },
  verify({plan, frozen, child, controller, fleet}) {
    const saved = controller.store.getPlan(child.id)
      verifyDeploymentMember(plan, frozen, fleet)
      if (!saved || saved.action !== 'deploy' || saved.nodeUuid !== frozen.nodeUuid || saved.cycleNumber !== frozen.cycleNumber
          || saved.profileHash !== controller.profileHash || batchDigest(controller.profile) !== frozen.profileHash
          || saved.snapshotHash !== frozen.snapshotHash || saved.retryOf
          || saved.storageMode !== frozen.storageMode || batchDigest(saved.storageTarget) !== batchDigest(frozen.storageTarget)
          || batchDigest(saved.image) !== batchDigest(plan.image) || saved.configDrive?.sha256 !== frozen.configDrive.sha256
          || saved.configDrive.id !== controller.configDriveVersion().id) {
        throw batchError(409, 'BATCH_CHILD_PLAN_MISMATCH', '子計畫與批次凍結值不符')
      }

  },
  executeFlags: Object.freeze({exclusiveWindow:true, overwriteDisks:true}),
  matchesChild(frozen, child, job) {
    return Boolean(frozen && child && child.action === 'deploy' && child.nodeUuid === frozen.nodeUuid
      && child.cycleNumber === frozen.cycleNumber && job.cycle_number === frozen.cycleNumber)
  },
  failureOutcome(controller, job) {
    const outcome=controller.store.get('jobWriteOutcome:' + job.id)
    const noWrites=outcome?.writesStarted===false && outcome.writeApplied!==true
    return {code:noWrites?'BATCH_JOB_FAILED_NO_WRITES':'BATCH_JOB_FAILED_WRITES_UNCERTAIN', unsafe:!noWrites}
  },
  memberMessage: status => status==='succeeded'?'部署完成，待交付驗收':null,
  batchFields: plan => ({image:plan.image, ipaBaseline:plan.ipaBaseline}),
})
