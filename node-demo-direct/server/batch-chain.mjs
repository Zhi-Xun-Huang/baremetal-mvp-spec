import { randomUUID } from 'node:crypto'
import { actionsFor } from './batch-actions.mjs'
import { batchDigest, batchError, BATCH_PLAN_TTL_MS, only, uuid } from './batch-core.mjs'
import { batchOperator, createBatchPlan, parseBatchPlan } from './batch-plan.mjs'
import { observeBatchIp } from './batch-ip.mjs'

const running = ['ip_running', 'ip_done', 'ready_running']
const terminal = ['completed', 'partial', 'cancelled', 'closed_unresolved']
const unresolved = ['needs_reconciliation', 'paused_restart', 'closed_unresolved']
const dispatchWindowMs = 30 * 60_000
const conflict = (code, message) => batchError(409, code, message)
const invalid = () => { throw batchError(400, 'BATCH_INPUT_INVALID', '請核對選取節點、部署 IP 與並行數') }
const drift = () => conflict('BATCH_PLAN_DRIFT', '部署 IP 或網路準備資格已變更，請重新準備組合計畫')
const reservedIssue = { code: 'BATCH_NODE_RESERVED', message: '批次仍保留這台機器' }
const phaseMessages = {
  IP_REQUIRES_RECONCILIATION: '第一段有結果待核對，第二段已停止。核對後可另外建立批次網路準備。',
  IP_CANCELLED: '第一段已取消，第二段未啟動。',
  READY_CANCELLED: '第二段已取消。',
  READY_REQUIRES_RECONCILIATION: '第二段有結果待核對，請查看網路準備批次。',
  CHAIN_EXPIRED: '組合批次派發期限已過。',
  NO_READY_MEMBERS: '沒有機器符合第二段網路準備資格。',
  BATCH_DIGEST_MISMATCH: '組合計畫摘要不符，第二段未啟動。',
}
const reason = (code, message) => ({ code, message })

export function readyIpEnabled(fleet) {
  return fleet.batchDeployEnabled && fleet.batchReadyEnabled && fleet.batchIpEnabled && fleet.batchReadyWithIpEnabled
}

function parse(value, fleet, preflight = false) {
  if (preflight && only(value, ['nodeUuids']) && Array.isArray(value.nodeUuids)) {
    value = { members: value.nodeUuids.map(nodeUuid => ({ nodeUuid })) }
  }
  if (!only(value, preflight ? ['members'] : ['members', 'concurrency']) || !Array.isArray(value.members)
      || !value.members.every(member => only(member, ['nodeUuid', 'ip'])
        && (!Object.hasOwn(member, 'ip') || typeof member.ip === 'string'))) invalid()
  const parsed = parseBatchPlan({ ...value, members: value.members.map(({ nodeUuid }) => ({ nodeUuid })) },
    actionsFor(fleet).requireId('ready'))
  return { concurrency: parsed.concurrency, members: parsed.members.map((member, index) => {
    const ip = value.members[index].ip
    return ip ? { ...member, ip } : member
  }) }
}

function readyInput(members, concurrency) {
  return { members: members.map(({ nodeUuid }) => ({ nodeUuid })), concurrency }
}

function profileIdentity(profile) {
  const { ip, registrationRevision, ...identity } = profile
  return batchDigest(identity)
}

function afterIpView(fleet, changes) {
  if (!changes.length) return fleet
  const view = Object.create(fleet)
  view.controllers = new Map(fleet.controllers)
  for (const { nodeUuid } of changes) {
    const c = fleet.controllers.get(nodeUuid)
    if (!c) continue
    // Project the completed ready step as invalidated after a successful IP
    // change. Keep failed ready jobs, current-cycle erase, snapshots and all
    // other state. The second batch runs against the real Store and Controller.
    const projected = Object.create(c)
    projected.store = Object.create(c.store)
    projected.store.jobs = () => c.store.jobs().filter(job =>
      job.action !== 'ready' || job.status !== 'completed' || job.cycleNumber !== c.store.cycleNumber())
    view.controllers.set(nodeUuid, projected)
  }
  return view
}

function childKey(chainId, action) {
  const hash = batchDigest({ chainId, action }).slice(0, 32)
  return hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

function childConfirmation(plan, chainId, consent) {
  return { planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
    idempotencyKey: childKey(chainId, plan.action), exclusiveWindow: consent.exclusiveWindow,
    ...(plan.action === 'batch_ip' && consent.releaseNetwork ? { releaseNetwork: true } : {}) }
}

function parseConfirmation(input) {
  if (!only(input, ['planId', 'digest', 'confirmation', 'exclusiveWindow', 'releaseNetwork', 'idempotencyKey'])
      || !uuid(input.planId) || !uuid(input.idempotencyKey)) {
    throw batchError(400, 'BATCH_CONFIRMATION_INVALID', '批次確認欄位或冪等識別碼格式不符')
  }
  return { ...input, planId: input.planId.toLowerCase(), idempotencyKey: input.idempotencyKey.toLowerCase() }
}

function requireConfirmation(row, request, operator, now) {
  if (!row || row.phase !== null) throw conflict('BATCH_PLAN_UNAVAILABLE', '計畫不存在或已使用，請重新準備')
  const { digest, ...fields } = row.plan
  if (fields.createdBy !== operator) throw batchError(403, 'BATCH_OPERATOR_MISMATCH', '只能確認自己建立的計畫')
  if (!(Date.parse(fields.expiresAt) > now)) throw conflict('BATCH_PLAN_EXPIRED', '計畫已過期，請重新準備')
  if (request.digest !== digest || batchDigest(fields) !== digest) throw conflict('BATCH_DIGEST_MISMATCH', '計畫摘要不符，請重新準備')
  if (request.confirmation !== fields.confirmation || request.exclusiveWindow !== true
      || (fields.releaseNetworkRequired ? request.releaseNetwork !== true : Object.hasOwn(request, 'releaseNetwork'))) {
    throw batchError(400, 'BATCH_CONSENT_REQUIRED', '請輸入確認碼並勾選維護窗與所需的網路釋放同意')
  }
}

function readyProjection(members) {
  return members.map(({ warnings, ...member }) => member)
}

export class BatchChain {
  constructor(fleet, { now = Date.now, pollMs = 250 } = {}) {
    this.fleet = fleet
    this.store = fleet.batchDatabase()
    this.db = this.store.db
    this.now = now
    this.pollMs = pollMs
  }

  read(id) {
    const row = this.db.prepare('SELECT * FROM batch_chains WHERE id=?').get(id)
    return row && { ...row, plan: JSON.parse(row.plan), ipPlan: JSON.parse(row.ip_plan ?? 'null'),
      excluded: JSON.parse(row.excluded), consent: JSON.parse(row.consent ?? 'null') }
  }

  prior(input, operator) {
    const saved = this.db.prepare('SELECT id,request_digest FROM batch_chains WHERE idem=?').get(input.idempotencyKey)
    if (!saved) return null
    if (saved.request_digest !== batchDigest({ operator, input })) {
      throw conflict('BATCH_IDEMPOTENCY_CONFLICT', '冪等識別碼已用於其他請求')
    }
    return { chainId: saved.id }
  }

  async capture(request, operator, { details = false } = {}) {
    const { fleet } = this
    await fleet.batchRefresh(request.members.map(member => member.nodeUuid))
    const changes = request.members.filter(({ nodeUuid, ip }) => ip !== undefined && ip !== fleet.controllers.get(nodeUuid)?.profile.ip)
    const changing = new Set(changes.map(member => member.nodeUuid))
    const observations = await observeBatchIp(details
      ? request.members.map(member => changing.has(member.nodeUuid) ? member : { nodeUuid: member.nodeUuid })
      : changes, fleet)
    const ip = changes.length ? createBatchPlan({ members: changes, concurrency: request.concurrency }, operator, fleet,
      { action: 'ip', now: this.now(), ipObservations: observations }) : null
    const ready = actionsFor(fleet).requireId('ready').capture(readyInput(request.members, request.concurrency), afterIpView(fleet, changes))
    const ipRows = new Map(ip?.nodes.map(row => [row.nodeUuid, row]))
    const nodes = ready.nodes.map(row => {
      const controller = fleet.controllers.get(row.nodeUuid)
      const ipRow = ipRows.get(row.nodeUuid) ?? observations.get(row.nodeUuid)?.row ?? {
        nodeUuid: row.nodeUuid, currentIp: controller?.profile.ip ?? null, networkAttached: Boolean(controller?.store.get('snapshot')?.vifs?.length),
        subnetCidr: null, allocationPools: [], gatewayIp: null, provisionState: row.provisionState, warnings: [],
      }
      const readyRow = fleet.batchNodeReserved(row.nodeUuid)
        ? { ...row, eligible: false, reasons: [...row.reasons, reservedIssue] } : row
      const changesIp = changing.has(row.nodeUuid)
      return { nodeUuid: row.nodeUuid, changesIp, ip: changesIp ? ipRow : { ...ipRow, eligible: true, unchanged: true, reasons: [] },
        ready: readyRow, eligible: readyRow.eligible && (!changesIp || ipRow.eligible) }
    })
    const eligible = nodes.every(row => row.eligible)
    const readyMembers = eligible ? ready.members.map((member, i) => {
      const profile = fleet.controllers.get(member.nodeUuid).profile
      return { ...member, expectedIp: request.members[i].ip ?? profile.ip, profileIdentityHash: profileIdentity(profile) }
    }) : []
    return { eligible, nodes, readyMembers, ipaBaseline: ready.ipaBaseline, ip, observations }
  }

  async preflight(input) {
    const { eligible, nodes } = await this.capture(parse(input, this.fleet, true), 'preflight', { details: true })
    return { eligible, nodes }
  }

  async plan(input, rawOperator) {
    const request = parse(input, this.fleet), operator = batchOperator(rawOperator)
    const { eligible, nodes, readyMembers, ipaBaseline, ip } = await this.capture(request, operator)
    if (!eligible) return { eligible, nodes, plan: null }
    const now = this.now()
    const fields = { id: randomUUID(), action: 'batch_ready_ip', createdBy: operator, createdAt: new Date(now).toISOString(),
      // A native IP plan created first can expire slightly before this call returns.
      expiresAt: ip?.plan.expiresAt ?? new Date(now + BATCH_PLAN_TTL_MS).toISOString(),
      request, concurrency: request.concurrency, ipaBaseline, ipMembers: ip?.plan.members ?? [], readyMembers,
      confirmation: 'READY-IP ' + request.members.length, releaseNetworkRequired: ip?.plan.members.some(m => m.releaseNetwork) ?? false }
    const plan = { ...fields, digest: batchDigest(fields) }
    this.db.prepare('INSERT INTO batch_chains(id,plan,ip_plan) VALUES(?,?,?)').run(plan.id, JSON.stringify(plan), ip ? JSON.stringify(ip.privatePlan) : null)
    return { eligible, nodes, plan }
  }

  async confirm(input, rawOperator, features) {
    const value = parseConfirmation(input), operator = batchOperator(rawOperator)
    const duplicate = this.prior(value, operator)
    if (duplicate) return duplicate
    const initial = this.read(value.planId)
    requireConfirmation(initial, value, operator, this.now())
    const captured = await this.capture(initial.plan.request, operator)
    const result = this.store.transaction(() => {
      const raced = this.prior(value, operator)
      if (raced) return raced
      const now = this.now(), row = this.read(value.planId)
      requireConfirmation(row, value, operator, now)
      if (this.db.prepare("SELECT 1 FROM batch_auto_chains WHERE phase='running'").get())
        throw conflict('BATCH_IN_PROGRESS', '已有全自動批次部署進行中')
      if (!captured.eligible || batchDigest(captured.ip?.plan.members ?? []) !== batchDigest(row.plan.ipMembers)
          || batchDigest(captured.ip?.privatePlan.request ?? null) !== batchDigest(row.ipPlan?.request ?? null)
          || batchDigest(row.ipPlan?.members ?? []) !== batchDigest(row.plan.ipMembers)
          || batchDigest(readyProjection(captured.readyMembers)) !== batchDigest(readyProjection(row.plan.readyMembers))
          || batchDigest(captured.ipaBaseline) !== batchDigest(row.plan.ipaBaseline)) throw drift()
      const consent = { exclusiveWindow: value.exclusiveWindow, ...(value.releaseNetwork ? { releaseNetwork: true } : {}) }
      const deadline = now + dispatchWindowMs
      let ipId = null
      if (row.ipPlan) {
        this.store.save(row.ipPlan)
        const child = childConfirmation(row.ipPlan, row.id, consent)
        ipId = this.store.confirmInTransaction(child, operator, this.fleet, {
          now, dispatchDeadline: deadline, ipObservations: captured.observations,
        }).batchId
      }
      this.db.prepare('UPDATE batch_chains SET idem=?,request_digest=?,consent=?,phase=?,deadline=?,dispatch=?,ip_batch_id=? WHERE id=?')
        .run(value.idempotencyKey, batchDigest({ operator, input: value }), JSON.stringify(consent), ipId ? 'ip_running' : 'ip_done',
          deadline, features.dispatch ? 1 : 0, ipId, row.id)
      return { chainId: row.id }
    })
    this.startChild(this.read(result.chainId))
    this.wake()
    return result
  }

  get(id) {
    if (!uuid(id)) throw batchError(404, 'BATCH_NOT_FOUND', '找不到指定組合批次')
    const row = this.read(id.toLowerCase())
    if (!row?.phase) throw batchError(404, 'BATCH_NOT_FOUND', '找不到指定組合批次')
    const ip = row.ip_batch_id ? this.fleet.batchGet(row.ip_batch_id) : null
    const ready = row.ready_batch_id ? this.fleet.batchGet(row.ready_batch_id) : null
    const excluded = new Map(row.excluded.map(item => [item.nodeUuid, item]))
    return { chainId: row.id, planId: row.id, phase: row.phase,
      ipBatchId: row.ip_batch_id, readyBatchId: row.ready_batch_id, ip, ready,
      deadline: new Date(row.deadline).toISOString(), reason: row.reason,
      message: phaseMessages[row.reason] ?? null,
      members: row.plan.readyMembers.map(({ nodeUuid, expectedIp }) => {
        const first = ip?.members.find(member => member.nodeUuid === nodeUuid)
        const second = ready?.members.find(member => member.nodeUuid === nodeUuid)
        const skipped = excluded.get(nodeUuid)
        const exclusion = skipped ?? (row.reason && !second ? reason(row.reason, phaseMessages[row.reason]) : null)
        return { nodeUuid, expectedIp, ipStatus: first?.status ?? 'unchanged', readyStatus: second?.status ?? null,
          exclusion: exclusion ? { code: exclusion.code, message: exclusion.message } : null }
      }),
    }
  }

  cancel(id, input) {
    if (!only(input, [])) invalid()
    const state = this.get(id)
    if (state.phase === 'cancelled') return state
    if (!['ip_running', 'ip_done'].includes(state.phase)) throw conflict('BATCH_CHAIN_NOT_CANCELLABLE', '只能在第二段啟動前取消組合批次')
    if (state.ipBatchId) this.fleet.batchCancel(state.ipBatchId)
    this.db.prepare("UPDATE batch_chains SET phase='cancelled',reason='IP_CANCELLED' WHERE id=? AND phase IN ('ip_running','ip_done')").run(state.chainId)
    return this.get(state.chainId)
  }

  hasWork() {
    return Boolean(this.db.prepare("SELECT 1 FROM batch_chains WHERE phase IN ('ip_running','ip_done','ready_running') LIMIT 1").get())
  }

  wake() {
    if (this.stopped || this.timer || !this.hasWork()) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.advance().catch(() => {}).finally(() => this.wake())
    }, this.pollMs)
    this.timer.unref()
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }

  advance() {
    if (this.stopped) return Promise.resolve()
    return this.flight ??= this.advanceOpen().finally(() => { this.flight = null })
  }

  async advanceOpen() {
    const active = this.db.prepare("SELECT id FROM batch_chains WHERE phase IN ('ip_running','ip_done','ready_running') ORDER BY rowid").all()
    for (const { id } of active) {
      if (this.stopped) return
      const row = this.read(id)
      if (row.phase === 'ip_running') this.observeIp(row)
      else if (row.phase === 'ip_done') await this.prepareReady(row)
      else if (row.phase === 'ready_running') this.observeReady(row)
    }
  }

  changePhase(row, next, code = null, excluded = row.excluded) {
    this.db.prepare('UPDATE batch_chains SET phase=?,reason=?,excluded=? WHERE id=? AND phase=?')
      .run(next, code, JSON.stringify(excluded), row.id, row.phase)
  }

  startChild(row) {
    if (!row?.dispatch || !running.includes(row.phase) || row.deadline <= this.now()
        || !readyIpEnabled(this.fleet) || !this.fleet.batchDispatchEnabled) return
    const id = row.phase === 'ip_running' ? row.ip_batch_id : row.ready_batch_id
    if (id && this.store.get(id)?.status === 'confirmed') this.fleet.batchDispatcher().start(id)
  }

  observeIp(row) {
    const ip = this.store.get(row.ip_batch_id)
    if (unresolved.includes(ip.status) || ip.counts.unknown) return this.changePhase(row, 'stopped', 'IP_REQUIRES_RECONCILIATION')
    if (ip.cancelledAt) return this.changePhase(row, 'cancelled', 'IP_CANCELLED')
    if (terminal.includes(ip.status)) {
      if (this.store.recoveryMembers(ip.batchId).some(member => member.reserved)) return
      const excluded = ip.members.filter(member => member.status !== 'succeeded').map(member => ({
        nodeUuid: member.nodeUuid, code: member.resultCode ?? 'BATCH_IP_FAILED', message: member.message ?? '第一段設定部署 IP 未完成',
      }))
      return this.changePhase(row, 'ip_done', null, excluded)
    }
    if (row.deadline <= this.now() && ip.status === 'confirmed') return this.expire(row, ip.batchId)
    this.startChild(row)
  }

  expire(row, pendingBatchId) {
    if (!pendingBatchId) return this.changePhase(row, 'stopped', 'CHAIN_EXPIRED')
    // Release a never-started child's reservations in the same commit as expiry.
    this.store.transaction(() => {
      if (this.store.get(pendingBatchId)?.status !== 'confirmed') return
      this.changePhase(row, 'stopped', 'CHAIN_EXPIRED')
      this.store.cancelInTransaction(pendingBatchId)
      this.store.finalize(pendingBatchId)
    })
  }

  async prepareReady(row) {
    if (row.deadline <= this.now()) return this.expire(row)
    if (!readyIpEnabled(this.fleet) || this.store.active()) return
    const excluded = new Set(row.excluded.map(member => member.nodeUuid))
    await this.fleet.batchRefresh(row.plan.readyMembers.filter(member => !excluded.has(member.nodeUuid)).map(member => member.nodeUuid))
    if (this.stopped) return
    this.store.transaction(() => {
      const current = this.read(row.id)
      if (current.phase !== 'ip_done') return
      if (current.deadline <= this.now()) return this.expire(current)
      if (this.store.active() || !readyIpEnabled(this.fleet)) return
      const { digest, ...fields } = current.plan
      if (batchDigest(fields) !== digest) return this.changePhase(current, 'stopped', 'BATCH_DIGEST_MISMATCH')
      const ip = current.ip_batch_id ? this.store.get(current.ip_batch_id) : null
      if (ip && (unresolved.includes(ip.status) || ip.counts.unknown)) return this.changePhase(current, 'stopped', 'IP_REQUIRES_RECONCILIATION')
      if (ip && (!terminal.includes(ip.status) || this.store.recoveryMembers(ip.batchId).some(member => member.reserved))) return
      this.confirmReady(current, ip)
    })
    this.startChild(this.read(row.id))
  }

  confirmReady(row, ip) {
    const excluded = [...row.excluded], ineligible = new Set(excluded.map(member => member.nodeUuid))
    const selected = row.plan.readyMembers.filter(member => !ineligible.has(member.nodeUuid))
    const preflight = selected.length ? this.fleet.batchPreflight({ nodeUuids: selected.map(m => m.nodeUuid) }, 'ready').nodes : []
    const candidates = selected.filter((member, i) => {
      const { nodeUuid, expectedIp, cycleNumber, profileIdentityHash } = member
      const c = this.fleet.controllers.get(nodeUuid)
      const first = ip?.members.find(item => item.nodeUuid === nodeUuid)
      const identityOk = c?.profile.nodeUuid === nodeUuid && c.profile.ip === expectedIp && c.store.cycleNumber() === cycleNumber
        && profileIdentity(c.profile) === profileIdentityHash && (!first || c.profile.registrationRevision === first.jobId)
      const issue = !identityOk ? reason('BATCH_MEMBER_DRIFT', '節點、輪次或部署 IP 已變更')
        : this.store.reserved(nodeUuid) ? reservedIssue : preflight[i].reasons[0]
      if (issue) excluded.push({ nodeUuid, ...issue })
      return !issue
    })
    if (!candidates.length) return this.changePhase(row, 'partial', 'NO_READY_MEMBERS', excluded)
    const request = readyInput(candidates, row.plan.concurrency), now = this.now()
    const ready = createBatchPlan(request, row.plan.createdBy, this.fleet, { action: 'ready', now })
    if (!ready.eligible) return this.changePhase(row, 'partial', 'NO_READY_MEMBERS', [...excluded,
      ...ready.nodes.map(node => ({ nodeUuid: node.nodeUuid, ...(node.reasons[0] ?? reason('BATCH_PLAN_DRIFT', '網路準備計畫已變更')) }))])
    this.store.save(ready.privatePlan)
    const confirmation = childConfirmation(ready.plan, row.id, row.consent)
    const child = this.store.confirmInTransaction(confirmation, row.plan.createdBy, this.fleet, { now, dispatchDeadline: row.deadline })
    this.db.prepare("UPDATE batch_chains SET ready_batch_id=?,phase='ready_running',excluded=? WHERE id=? AND phase='ip_done'")
      .run(child.batchId, JSON.stringify(excluded), row.id)
  }

  observeReady(row) {
    const ready = this.store.get(row.ready_batch_id)
    if (unresolved.includes(ready.status) || ready.counts.unknown) return this.changePhase(row, 'stopped', 'READY_REQUIRES_RECONCILIATION')
    if (ready.cancelledAt) return this.changePhase(row, 'cancelled', 'READY_CANCELLED')
    if (terminal.includes(ready.status)) return this.changePhase(row, ready.status === 'completed' && !row.excluded.length ? 'completed' : 'partial')
    if (row.deadline <= this.now() && ready.status === 'confirmed') return this.expire(row, ready.batchId)
    this.startChild(row)
  }
}
