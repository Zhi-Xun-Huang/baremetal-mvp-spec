import { defaultBatchActions } from './batch-actions.mjs'
import { ensureBatchTemplateSchema, markBatchTemplateUsed } from './batch-configdrive-templates.mjs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { batchDigest, batchError, batchOperator, parseBatchConfirmation, publicBatchPlan, verifyBatchConfirmation } from './batch-plan.mjs'

const stoppedBeforeExecute = 'BATCH_STOPPED_BEFORE_EXECUTE'

export class BatchStore {
  constructor(store, {actions=defaultBatchActions}={}) {
    this.actions=actions
    const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file
    // A separate connection to the Fleet DB keeps batch mutations out of every
    // node Store's connection, including the legacy node that shares this file.
    this.db = new DatabaseSync(file || ':memory:')
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS batch_plans (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, value TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1)));
      CREATE TABLE IF NOT EXISTS batch_runs (
        id TEXT PRIMARY KEY, plan_id TEXT UNIQUE NOT NULL REFERENCES batch_plans(id),
        operator TEXT NOT NULL, confirmed_at TEXT NOT NULL, idem TEXT UNIQUE NOT NULL,
        request_digest TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT, cancelled_at TEXT);
      CREATE TABLE IF NOT EXISTS batch_members (
        id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batch_runs(id),
        node_uuid TEXT NOT NULL, position INTEGER NOT NULL, status TEXT NOT NULL,
        child_plan_id TEXT, job_id TEXT, child_idem TEXT UNIQUE NOT NULL,
        reserved INTEGER NOT NULL DEFAULT 1 CHECK(reserved IN (0,1)),
        result_code TEXT, started_at TEXT, finished_at TEXT,
        UNIQUE(batch_id,node_uuid), UNIQUE(batch_id,position));
      CREATE UNIQUE INDEX IF NOT EXISTS batch_node_reservation ON batch_members(node_uuid) WHERE reserved=1;
      CREATE TABLE IF NOT EXISTS batch_chains (
        id TEXT PRIMARY KEY, plan TEXT NOT NULL, ip_plan TEXT,
        idem TEXT UNIQUE, request_digest TEXT, consent TEXT, phase TEXT,
        deadline INTEGER, dispatch INTEGER NOT NULL DEFAULT 0,
        ip_batch_id TEXT UNIQUE REFERENCES batch_runs(id),
        ready_batch_id TEXT UNIQUE REFERENCES batch_runs(id),
        reason TEXT, excluded TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS batch_auto_chains (
        id TEXT PRIMARY KEY, plan TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL,
        idem TEXT UNIQUE, request_digest TEXT, phase TEXT, reason TEXT,
        current_batch_id TEXT UNIQUE REFERENCES batch_runs(id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS batch_auto_one_running ON batch_auto_chains((1)) WHERE phase='running';
      CREATE TABLE IF NOT EXISTS batch_auto_reservations (
        node_uuid TEXT PRIMARY KEY, chain_id TEXT NOT NULL REFERENCES batch_auto_chains(id)
      );`)
    this.transaction(() => {
      ensureBatchTemplateSchema(this.db)
      const columns = this.db.prepare('PRAGMA table_info(batch_runs)').all().map(column => column.name)
      if (!columns.includes('dispatch_deadline_at')) this.db.exec('ALTER TABLE batch_runs ADD COLUMN dispatch_deadline_at TEXT')
      if (!columns.includes('reconcile_token')) this.db.exec('ALTER TABLE batch_runs ADD COLUMN reconcile_token TEXT')
      this.db.exec(`UPDATE batch_runs SET dispatch_deadline_at=strftime('%Y-%m-%dT%H:%M:%fZ',confirmed_at,'+30 minutes') WHERE dispatch_deadline_at IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS batch_one_dispatch ON batch_runs((1))
        WHERE status IN ('dispatching','draining','paused_restart','needs_reconciliation');`)
    })
  }

  save(plan) {
    this.db.prepare('INSERT INTO batch_plans(id,digest,created_by,created_at,expires_at,value) VALUES(?,?,?,?,?,?)')
      .run(plan.id, plan.digest, plan.createdBy, plan.createdAt, plan.expiresAt, JSON.stringify(plan))
  }

  plan(id) {
    const row = this.db.prepare('SELECT value,consumed FROM batch_plans WHERE id=?').get(id)
    return row ? { plan: JSON.parse(row.value), consumed: Boolean(row.consumed) } : null
  }

  confirm(rawInput, rawOperator, fleet, options = {}) {
    return this.transaction(() => this.confirmInTransaction(rawInput, rawOperator, fleet, { ...options, recordTemplateUse: true }))
  }

  // Chain confirmation uses the same transaction for the native batch,
  // its reservations, and the durable pointer to that batch.
  confirmInTransaction(rawInput, rawOperator, fleet, options = {}) {
    const input = parseBatchConfirmation(rawInput,this.actions), operator = batchOperator(rawOperator)
    const requestDigest = batchDigest({ operator, input })
    const prior = this.db.prepare('SELECT id,request_digest,plan_id FROM batch_runs WHERE idem=?').get(input.idempotencyKey)
    if (prior) {
      if (prior.request_digest !== requestDigest) throw batchError(409, 'BATCH_IDEMPOTENCY_CONFLICT', '冪等識別碼已用於其他請求')
      this.actions.requirePlan(this.plan(prior.plan_id).plan)
      return { batchId: prior.id }
    }
    const stored = this.plan(input.planId)
    if (!stored || stored.consumed) throw batchError(409, 'BATCH_PLAN_UNAVAILABLE', '計畫不存在或已使用，請重新準備')
    try {
      verifyBatchConfirmation(stored.plan, input, operator, fleet, options)
    } catch (error) {
      // Drift is reported only after the operator, digest and consent checks.
      // Preserve the adapter's specific conflict code at that boundary.
      if (error.code === 'BATCH_PLAN_DRIFT') this.actions.byPlan(stored.plan)?.verifyMemberConflicts?.(stored.plan.members, fleet)
      throw error
    }
    const conflict = this.db.prepare('SELECT 1 FROM batch_members WHERE node_uuid=? AND reserved=1')
    if (stored.plan.members.some(member => conflict.get(member.nodeUuid) || fleet.batchAutoReserved?.(member.nodeUuid))) {
      throw batchError(409, 'BATCH_NODE_RESERVED', '節點已由另一個未結束批次保留')
    }
    const batchId = randomUUID(), confirmedAt = new Date(options.now ?? Date.now()).toISOString()
    const deadline = Math.min(Date.parse(confirmedAt) + 30 * 60_000, options.dispatchDeadline ?? Infinity)
    this.db.prepare("INSERT INTO batch_runs(id,plan_id,operator,confirmed_at,idem,request_digest,status,dispatch_deadline_at) VALUES(?,?,?,?,?,?,'confirmed',?)")
      .run(batchId, input.planId, operator, confirmedAt, input.idempotencyKey, requestDigest, new Date(deadline).toISOString())
    const insert = this.db.prepare("INSERT INTO batch_members(id,batch_id,node_uuid,position,status,child_idem) VALUES(?,?,?,?,'pending',?)")
    for (const [position, member] of stored.plan.members.entries()) insert.run(randomUUID(), batchId, member.nodeUuid, position, randomUUID())
    this.db.prepare('UPDATE batch_plans SET consumed=1 WHERE id=?').run(input.planId)
    if (options.recordTemplateUse && stored.plan.action === 'batch_deploy')
      markBatchTemplateUsed(this.db, stored.plan.request?.template)
    return { batchId }
  }

  stopAutoChain(batchId) {
    const result = this.db.prepare(`UPDATE batch_auto_chains SET phase='stopped',reason='AUTO_RECONCILIATION_REQUIRED'
      WHERE current_batch_id=? AND phase='running' RETURNING id`).get(batchId)
    if (result) this.db.prepare('DELETE FROM batch_auto_reservations WHERE chain_id=?').run(result.id)
  }

  get(id) {
    const batch = this.db.prepare('SELECT * FROM batch_runs WHERE id=?').get(id)
    if (!batch) return null
    const plan = publicBatchPlan(this.plan(batch.plan_id).plan,this.actions)
    const members = this.db.prepare('SELECT * FROM batch_members WHERE batch_id=? ORDER BY position').all(id)
    return {
      ...this.actionFields(plan),
      batchId: batch.id, action: plan.action, planId: batch.plan_id, digest: plan.digest, status: batch.status,
      operator: batch.operator, confirmedAt: batch.confirmed_at, concurrency: plan.concurrency,
      dispatchDeadlineAt: batch.dispatch_deadline_at, stopReason: batch.stop_reason, cancelledAt: batch.cancelled_at,
      counts: Object.fromEntries(['pending','admitting','running','blocked','succeeded','failed','unknown','cancelled']
        .map(status => [status, members.filter(member => member.status === status).length])),
      unresolvedCount: members.filter(member => ['pending','admitting','running','unknown'].includes(member.status)).length,
      reconciling: Boolean(batch.reconcile_token),
      members: members.map((member, index) => ({ ...plan.members[index], memberId: member.id, status: member.status,
        childPlanId: member.child_plan_id, jobId: member.job_id, resultCode: member.result_code,
        startedAt: member.started_at, finishedAt: member.finished_at,
        message: member.result_code === stoppedBeforeExecute ? '批次已停止，這台未送出' : this.actionMessage(plan, member.status) })),
    }
  }

  // Display only: a broken adapter must not stop the batch state machine, which reads through get().
  actionFields(plan) {
    try { return this.actions.byPlan(plan)?.batchFields(plan) ?? {} }
    catch { return {} }
  }

  actionMessage(plan, status) {
    try { return this.actions.byPlan(plan)?.memberMessage(status) ?? null }
    catch { return null }
  }

  list(limit = 20) {
    return this.db.prepare('SELECT id FROM batch_runs ORDER BY confirmed_at DESC, rowid DESC LIMIT ?').all(limit).map(row => this.get(row.id))
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = work(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  // One connection owns both the batch writes and the cycle KV writes, so a
  // failure during validation or confirmation rolls all of them back together.
  transactionWithCycleStores(stores, work) {
    const mainFile = this.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file
    const attached = new Map()
    const access = new Map()
    try {
      for (const store of stores) {
        const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file
        if (!file) throw new Error('Cycle store must be file-backed')
        let schema = file === mainFile ? 'main' : attached.get(file)
        if (!schema) {
          schema = 'auto_cycle_' + attached.size
          this.db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(file)
          attached.set(file, schema)
        }
        const read = this.db.prepare(`SELECT value FROM ${schema}.kv WHERE key=?`)
        const write = this.db.prepare(`INSERT INTO ${schema}.kv(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        access.set(store, {
          get(key, fallback = null) {
            const row = read.get(key)
            return row ? JSON.parse(row.value) : fallback
          },
          apply(changes) {
            for (const [key, value] of Object.entries(changes)) write.run(key, JSON.stringify(value))
          },
        })
      }
      return this.transaction(() => work(access))
    } finally {
      for (const schema of attached.values()) this.db.exec(`DETACH DATABASE ${schema}`)
    }
  }

  active() {
    return this.db.prepare("SELECT id,status FROM batch_runs WHERE status IN ('dispatching','draining','paused_restart','needs_reconciliation') LIMIT 1").get() ?? null
  }

  reserved(nodeUuid) {
    return Boolean(this.db.prepare('SELECT 1 FROM batch_members WHERE node_uuid=? AND reserved=1 LIMIT 1').get(nodeUuid))
  }

  start(id) {
    return this.transaction(() => {
      if (this.active()) return false
      return this.db.prepare("UPDATE batch_runs SET status='dispatching' WHERE id=? AND status='confirmed'").run(id).changes === 1
    })
  }

  claim(id, now = Date.now()) {
    return this.transaction(() => {
      const batch = this.db.prepare('SELECT * FROM batch_runs WHERE id=?').get(id)
      if (batch?.status !== 'dispatching' || batch.stop_reason || batch.cancelled_at) return null
      const deadline = Math.min(Date.parse(batch.dispatch_deadline_at), Date.parse(batch.confirmed_at) + 2 * 60 * 60_000)
      if (!Number.isFinite(deadline) || now >= deadline) {
        this.db.prepare("UPDATE batch_members SET status='blocked',reserved=0,result_code='BATCH_DISPATCH_EXPIRED',finished_at=? WHERE batch_id=? AND status='pending'")
          .run(new Date(now).toISOString(), id)
        return null
      }
      const limit = this.plan(batch.plan_id).plan.concurrency
      if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw batchError(409, 'BATCH_CONCURRENCY_INVALID', '批次並行設定不符')
      const occupied = this.db.prepare("SELECT count(*) AS n FROM batch_members WHERE batch_id=? AND status IN ('admitting','running','unknown')").get(id).n
      if (occupied >= limit) return null
      const member = this.db.prepare("SELECT * FROM batch_members WHERE batch_id=? AND status='pending' ORDER BY position LIMIT 1").get(id)
      if (!member) return null
      this.db.prepare("UPDATE batch_members SET status='admitting',started_at=? WHERE id=? AND status='pending'")
        .run(new Date(now).toISOString(), member.id)
      member.status = 'admitting'
      member.started_at = new Date(now).toISOString()
      return member
    })
  }

  childPlan(memberId, planId) {
    this.db.prepare("UPDATE batch_members SET child_plan_id=? WHERE id=? AND status='admitting'").run(planId, memberId)
  }

  checkBeforeExecute(batchId, memberId) {
    const row = this.db.prepare(`SELECT batch.status AS batch_status, batch.stop_reason, batch.cancelled_at,
        member.status AS member_status, member.reserved
      FROM batch_members member JOIN batch_runs batch ON batch.id=member.batch_id
      WHERE batch.id=? AND member.id=?`).get(batchId, memberId)
    if (row?.batch_status === 'dispatching' && row.stop_reason === null && row.cancelled_at === null
        && row.member_status === 'admitting' && row.reserved === 1) return true

    // An interrupted admission may already be fenced as unknown. Only an
    // admission still owned by the dispatcher can be marked as unsubmitted.
    this.db.prepare(`UPDATE batch_members SET status='blocked',reserved=0,result_code=?,finished_at=?
      WHERE batch_id=? AND id=? AND status='admitting'`)
      .run(stoppedBeforeExecute, new Date().toISOString(), batchId, memberId)
    return false
  }

  assertBeforeBegin(batchId, memberId) {
    if (!this.checkBeforeExecute(batchId, memberId)) {
      throw batchError(409, stoppedBeforeExecute, '批次已停止，這台未送出')
    }
  }

  running(memberId, jobId) {
    return this.db.prepare("UPDATE batch_members SET status='running',job_id=? WHERE id=? AND status='admitting'").run(jobId, memberId).changes === 1
  }

  settle(id, memberId, status, code, unsafe = false) {
    this.transaction(() => {
      const result = this.db.prepare("UPDATE batch_members SET status=?,result_code=?,reserved=?,finished_at=? WHERE id=? AND batch_id=? AND status IN ('admitting','running')")
        .run(status, code, unsafe ? 1 : 0, new Date().toISOString(), memberId, id)
      if (result.changes && (status === 'unknown' || unsafe)) this.stopAutoChain(id)
      if (unsafe) this.db.prepare("UPDATE batch_runs SET status='draining',stop_reason=COALESCE(stop_reason,?) WHERE id=? AND status IN ('dispatching','draining')").run(code, id)
    })
  }

  cancel(id) {
    return this.transaction(() => this.cancelInTransaction(id))
  }

  cancelInTransaction(id) {
    const batch = this.get(id)
    if (!batch) throw batchError(404, 'BATCH_NOT_FOUND', '找不到指定批次')
    if (['completed','partial','cancelled','closed_unresolved'].includes(batch.status)) return batch
    const now = new Date().toISOString()
    this.db.prepare("UPDATE batch_members SET status='cancelled',reserved=0,result_code='BATCH_CANCELLED',finished_at=? WHERE batch_id=? AND status='pending'").run(now, id)
    // After a restart no dispatcher is running, so a paused batch must stay reconcilable
    // instead of draining: nothing would ever advance it out of that state.
    this.db.prepare("UPDATE batch_runs SET status=CASE WHEN status IN ('needs_reconciliation','paused_restart') THEN 'needs_reconciliation' ELSE 'draining' END,cancelled_at=COALESCE(cancelled_at,?) WHERE id=?").run(now, id)
    const current = this.get(id)
    if (current.status === 'needs_reconciliation' && current.unresolvedCount === 0 && !current.reconciling) this.finalize(id)
    return this.get(id)
  }

  finalize(id) {
    const batch = this.get(id)
    const status = batch.counts.succeeded === batch.members.length ? 'completed'
      : batch.counts.cancelled === batch.members.length ? 'cancelled' : 'partial'
    this.db.prepare('UPDATE batch_runs SET status=?,stop_reason=NULL WHERE id=?').run(status, id)
    this.db.prepare('UPDATE batch_members SET reserved=0 WHERE batch_id=?').run(id)
  }

  finish(id) {
    return this.transaction(() => {
      const batch = this.get(id)
      if (!batch || !['dispatching','draining'].includes(batch.status) || batch.counts.admitting || batch.counts.running) return
      if ((batch.stopReason && batch.stopReason !== 'BATCH_RESTART_PAUSED') || batch.counts.unknown) {
        this.db.prepare("UPDATE batch_runs SET status='needs_reconciliation' WHERE id=?").run(id)
        this.stopAutoChain(id)
      } else if (!batch.counts.pending) {
        this.finalize(id)
      }
    })
  }

  retireReadyIpChains() {
    return this.transaction(() => {
      const retired = this.db.prepare(
        "UPDATE batch_chains SET phase='stopped',reason='W20_RETIRED' WHERE phase IN ('ip_running','ip_done','ready_running') RETURNING ip_batch_id,ready_batch_id"
      ).all()
      for (const {ip_batch_id, ready_batch_id} of retired) {
        for (const id of [ip_batch_id, ready_batch_id]) {
          if (!id) continue
          const child = this.get(id)
          // Only release children that were confirmed but never dispatched.
          // Started children retain the ordinary restart and reconciliation fences.
          if (child?.status === 'confirmed' && child.counts.pending === child.members.length) {
            this.cancelInTransaction(id)
            this.finalize(id)
          }
        }
      }
      return retired.length
    })
  }

  recover(controllers) {
    this.transaction(() => {
      // The service singleton has been acquired before Fleet construction. An
      // interrupted reconcile can only be resumed by a new explicit request.
      this.db.exec('UPDATE batch_runs SET reconcile_token=NULL WHERE reconcile_token IS NOT NULL')
      const interrupted = this.db.prepare("SELECT id FROM batch_runs WHERE status IN ('dispatching','draining')").all()
      for (const { id } of interrupted) {
        this.db.prepare("UPDATE batch_runs SET status='paused_restart',stop_reason=COALESCE(stop_reason,'BATCH_RESTART_PAUSED') WHERE id=?").run(id)
        this.stopAutoChain(id)
        this.db.prepare("UPDATE batch_members SET status='unknown',result_code='BATCH_ADMISSION_INTERRUPTED' WHERE batch_id=? AND status='admitting'").run(id)
        const running = this.db.prepare("SELECT id,node_uuid,job_id FROM batch_members WHERE batch_id=? AND status='running'").all(id)
        for (const member of running) {
          const job = controllers.get(member.node_uuid)?.store.getJob(member.job_id)
          if (!job || job.status === 'unknown') this.db.prepare("UPDATE batch_members SET status='unknown',result_code='BATCH_JOB_RESTART_UNKNOWN' WHERE id=?").run(member.id)
        }
      }
    })
  }

  unknownAction(id) {
    this.transaction(()=>{
      this.db.prepare("UPDATE batch_members SET status='unknown',reserved=1,result_code='BATCH_ACTION_UNKNOWN' WHERE batch_id=? AND status IN ('admitting','running')").run(id)
      this.db.prepare("UPDATE batch_runs SET status='needs_reconciliation',stop_reason=COALESCE(stop_reason,'BATCH_ACTION_UNKNOWN') WHERE id=?").run(id)
    })
  }

  recoveryMembers(id) {
    return this.db.prepare('SELECT * FROM batch_members WHERE batch_id=? ORDER BY position').all(id)
  }

  beginReconcile(id, token) {
    return this.transaction(() => {
      const batch = this.get(id)
      if (!batch) throw batchError(404, 'BATCH_NOT_FOUND', '找不到指定批次')
      if (!['paused_restart','needs_reconciliation'].includes(batch.status) || batch.reconciling) {
        throw batchError(409, 'BATCH_RECOVERY_BUSY', '批次目前不可核對或已有核對進行中')
      }
      this.db.prepare('UPDATE batch_runs SET reconcile_token=? WHERE id=?').run(token, id)
      return this.recoveryMembers(id)
    })
  }

  completeReconcile(id, token, results, validate) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT reconcile_token FROM batch_runs WHERE id=?').get(id)
      if (row?.reconcile_token !== token) return this.get(id)
      const members = this.recoveryMembers(id)
      for (const result of results) {
        const member = members.find(item => item.id === result.memberId)
        if (!member || !['admitting','running','unknown'].includes(member.status)) continue
        const verified = validate(result, member)
        this.db.prepare('UPDATE batch_members SET status=?,result_code=?,job_id=COALESCE(?,job_id),reserved=?,finished_at=? WHERE id=?')
          .run(verified.status, verified.code, verified.jobId ?? null, verified.reserved ? 1 : 0,
            ['blocked','succeeded','failed'].includes(verified.status) ? new Date().toISOString() : null, member.id)
      }
      const batch = this.get(id)
      if (batch.unresolvedCount === 0) this.finalize(id)
      this.db.prepare('UPDATE batch_runs SET reconcile_token=NULL WHERE id=? AND reconcile_token=?').run(id, token)
      return this.get(id)
    })
  }

  endReconcile(id, token) {
    this.db.prepare('UPDATE batch_runs SET reconcile_token=NULL WHERE id=? AND reconcile_token=?').run(id, token)
  }

  closeUnresolved(id, input, verifyFence) {
    return this.transaction(() => {
      const batch = this.get(id)
      if (!batch) throw batchError(404, 'BATCH_NOT_FOUND', '找不到指定批次')
      if (!input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => !['acknowledgeUnknown','confirmation'].includes(key))
          || input.acknowledgeUnknown !== true || !batch.counts.unknown || input.confirmation !== 'CLOSE ' + batch.counts.unknown) {
        throw batchError(400, 'BATCH_CLOSE_CONFIRMATION_INVALID', '請確認未知機器的轉交並輸入正確確認碼')
      }
      if (batch.status === 'closed_unresolved') return batch
      if (!['paused_restart','needs_reconciliation'].includes(batch.status) || batch.reconciling || batch.counts.admitting || batch.counts.running) {
        throw batchError(409, 'BATCH_CLOSE_BUSY', '請先完成核對並等待入場或執行中的成員停止')
      }
      const unknown = this.recoveryMembers(id).filter(member => member.status === 'unknown')
      if (!unknown.every(verifyFence)) throw batchError(409, 'BATCH_CLOSE_UNFENCED', '未知機器缺少有效的單機圍欄，請先核對')
      this.db.prepare("UPDATE batch_members SET status='cancelled',result_code='BATCH_CLOSED_NOT_STARTED',finished_at=? WHERE batch_id=? AND status='pending'")
        .run(new Date().toISOString(), id)
      this.db.prepare('UPDATE batch_members SET reserved=0 WHERE batch_id=?').run(id)
      this.db.prepare("UPDATE batch_runs SET status='closed_unresolved' WHERE id=?").run(id)
      return this.get(id)
    })
  }

  close() {
    if (!this.closed) this.db.close()
    this.closed = true
  }
}
