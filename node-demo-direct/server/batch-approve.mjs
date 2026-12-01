import { randomUUID } from 'node:crypto'
import { batchDigest, batchError, BATCH_PLAN_TTL_MS, only, uuid } from './batch-core.mjs'
import { parsePreflightIds } from './batch-gate.mjs'
import { batchOperator } from './batch-plan.mjs'
import { approvalDisks, CUSTOMER_HOLD_REASON } from './domain.mjs'

const messages = {
  BATCH_INPUT_INVALID: '請核對要核定磁碟的節點清單',
  NODE_NOT_FOUND: '找不到指定節點，不會改用其他機器',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  ADMINISTRATIVE_PENDING: '有執行中或結果未知的行政工作，請先核對原工作',
  JOB_IN_PROGRESS: '這台機器有執行中或查詢中的工作，請等待結束再核定磁碟',
  JOB_UNKNOWN: '這台機器有結果未知的工作，請先核對原工作',
  CUSTOMER_HOLD: CUSTOMER_HOLD_REASON,
  BURNIN_OPEN: CUSTOMER_HOLD_REASON,
  APPROVAL_PILOT_FIXED: '固定試點機器使用既有磁碟設定，不需要核定',
  APPROVAL_ALREADY_APPROVED: '這台機器的磁碟已核定',
  INVENTORY_STALE: '盤點已超過 30 分鐘，請先在第 3 步重新盤點再核定。',
  APPROVAL_DISKS_INVALID: '無法核對本次盤點的完整磁碟清單，請檢查第 3 步硬體盤點',
  APPROVAL_REPORT_CHANGED: '盤點報告已變更，請重新核定',
  APPROVAL_CHILD_CHANGED: '單機核定計畫已失效，請重新準備',
  BATCH_APPROVE_FAILED: '磁碟核定未完成，請更新節點狀態後核對',
  BATCH_APPROVE_RESULT_UNCERTAIN: '批次核定結果待核對，請更新節點狀態，本計畫不可重送執行',
  BATCH_CONFIRMATION_INVALID: '批次核定確認欄位不符',
  BATCH_PLAN_NOT_FOUND: '找不到指定的批次核定計畫',
  BATCH_OPERATOR_MISMATCH: '只能確認自己建立的計畫',
  BATCH_PLAN_EXPIRED: '計畫已過期，請重新準備',
  BATCH_DIGEST_MISMATCH: '計畫摘要不符，請重新準備',
  BATCH_CONSENT_REQUIRED: '請輸入確認碼並確認已逐台核對完整磁碟清單',
}

// Single-node approval predates typed errors. Translate its fixed messages at
// this boundary without publishing exception text from storage or provider code.
const singleNodeCodes = new Map([
  ...['NODE_NOT_FOUND', 'ADMINISTRATIVE_PENDING', 'JOB_IN_PROGRESS', 'APPROVAL_PILOT_FIXED',
    'APPROVAL_ALREADY_APPROVED', 'INVENTORY_STALE', 'APPROVAL_REPORT_CHANGED'].map(code => [messages[code], code]),
  ['這台機器有執行中或結果未知的工作，請先核對原工作', 'JOB_UNKNOWN'],
  ['核定計畫已失效，請重新準備', 'APPROVAL_CHILD_CHANGED'],
])
const issue = code => ({ code, message: messages[code] })
const fail = (status, code) => batchError(status, code, messages[code])
const planKey = id => 'batchApprovalPlan:' + id
const childKey = id => 'storageApprovalPlan:' + id
const diskView = disks => disks.map(({ wwn, serial, model, transport, size_bytes }) =>
  ({ wwn, serial, model, transport, sizeBytes: size_bytes }))

function memberError(error, fleet, nodeUuid) {
  if (error?.code === 'BATCH_NODE_RESERVED') return issue(error.code)
  if (error?.message === CUSTOMER_HOLD_REASON) {
    return issue(fleet.controllers.get(nodeUuid)?.store.customerHoldState().blocked ? 'CUSTOMER_HOLD' : 'BURNIN_OPEN')
  }
  return issue(singleNodeCodes.get(error?.message) ?? 'BATCH_APPROVE_FAILED')
}

function transaction(store, work) {
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    store.db.exec('COMMIT')
    return value
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}

export function batchApprovePreflight(fleet, input) {
  const ids = parsePreflightIds(input, () => { throw fail(400, 'BATCH_INPUT_INVALID') })
  const nodes = ids.map(nodeUuid => {
    const row = { nodeUuid, eligible: false, reasons: [], disks: [], reportSha256: null, capturedAt: null }
    let controller
    try {
      controller = fleet.approvalTarget(nodeUuid)
    } catch (error) {
      row.reasons.push(memberError(error, fleet, nodeUuid))
      return row
    }
    try {
      const inventory = controller.store.get('inventory')
      const disks = approvalDisks(inventory, nodeUuid)
      return { ...row, eligible: true, disks: diskView(disks),
        reportSha256: inventory.report_sha256, capturedAt: inventory.report.captured_at }
    } catch (error) {
      row.reasons.push(issue(singleNodeCodes.get(error?.message) ?? 'APPROVAL_DISKS_INVALID'))
      return row
    }
  })
  return { eligible: nodes.every(node => node.eligible), nodes }
}

export function batchApprovePlan(fleet, input, operator) {
  const createdBy = batchOperator(operator)
  const preflight = batchApprovePreflight(fleet, input)
  if (!preflight.eligible) return { ...preflight, plan: null }
  const { nodes } = preflight
  const createdAt = Date.now()
  const rejected = new Error('Rejected batch approval member')
  try {
    return transaction(fleet.store, () => {
      const members = []
      for (const node of nodes) {
        try {
          const child = fleet.prepareStorageApproval(node.nodeUuid)
          const saved = fleet.store.get(childKey(child.id))
          if (saved?.reportSha256 !== node.reportSha256 || batchDigest(child.disks) !== batchDigest(node.disks)) {
            throw fail(409, 'APPROVAL_REPORT_CHANGED')
          }
          members.push({ nodeUuid: node.nodeUuid, childPlanId: child.id, disks: child.disks, reportSha256: saved.reportSha256 })
        } catch (error) {
          node.eligible = false
          node.reasons.push(memberError(error, fleet, node.nodeUuid))
        }
      }
      if (members.length !== nodes.length) throw rejected
      const fields = { id: randomUUID(), createdBy, createdAt: new Date(createdAt).toISOString(),
        expiresAt: new Date(createdAt + BATCH_PLAN_TTL_MS).toISOString(), confirmation: 'APPROVE ' + members.length, members }
      const plan = { ...fields, digest: batchDigest(fields) }
      fleet.store.set(planKey(plan.id), { plan, consumed: false, result: null })
      return { ...preflight, plan }
    })
  } catch (error) {
    if (error !== rejected) throw error
    return { eligible: false, nodes, plan: null }
  }
}

export function batchApproveExecute(fleet, input, operator) {
  if (!only(input, ['planId', 'digest', 'confirmation', 'attestDisks']) || !uuid(input.planId)) {
    throw fail(400, 'BATCH_CONFIRMATION_INVALID')
  }
  const owner = batchOperator(operator), planId = input.planId.toLowerCase()
  const key = planKey(planId)
  const record = transaction(fleet.store, () => {
    const saved = fleet.store.get(key)
    if (!saved || saved.plan.id !== planId) throw fail(404, 'BATCH_PLAN_NOT_FOUND')
    if (saved.plan.createdBy !== owner) throw fail(403, 'BATCH_OPERATOR_MISMATCH')
    const { digest, ...fields } = saved.plan
    if (input.digest !== digest || batchDigest(fields) !== digest) throw fail(409, 'BATCH_DIGEST_MISMATCH')
    if (input.confirmation !== fields.confirmation || input.attestDisks !== true) throw fail(400, 'BATCH_CONSENT_REQUIRED')
    if (saved.result) return saved
    if (saved.consumed) throw fail(409, 'BATCH_APPROVE_RESULT_UNCERTAIN')
    const expires = Date.parse(fields.expiresAt)
    if (!Number.isFinite(expires) || Date.now() >= expires) throw fail(409, 'BATCH_PLAN_EXPIRED')
    // Claim durably before invoking any child. An interrupted confirmation is
    // fenced even if it did not reach the final result write.
    saved.consumed = true
    fleet.store.set(key, saved)
    return saved
  })
  if (record.result) return record.result

  const results = record.plan.members.map(({ nodeUuid, childPlanId, disks, reportSha256 }) => {
    try {
      const child = fleet.store.get(childKey(childPlanId))
      if (child?.id !== childPlanId || child.nodeUuid !== nodeUuid || child.reportSha256 !== reportSha256
          || !Array.isArray(child.disks) || batchDigest(diskView(child.disks)) !== batchDigest(disks)) {
        return { nodeUuid, status: 'failed', ...issue('APPROVAL_CHILD_CHANGED') }
      }
      fleet.executeStorageApproval(nodeUuid, { planId: childPlanId, confirmation: child.confirmation })
      return { nodeUuid, status: 'approved' }
    } catch (error) {
      return { nodeUuid, status: 'failed', ...memberError(error, fleet, nodeUuid) }
    }
  })
  const result = { results }
  fleet.store.set(key, { ...record, result })
  return result
}
