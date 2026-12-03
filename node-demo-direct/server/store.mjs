import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { CUSTOMER_HOLD_INCONSISTENT, CUSTOMER_HOLD_REASON, customerHoldFenced } from './domain.mjs'

const sha256 = text => createHash('sha256').update(text).digest('hex')
export class Store {
  constructor(path, { recover = true } = {}) {
    this.folder=dirname(path)
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY,value TEXT NOT NULL,consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,action TEXT NOT NULL,title TEXT NOT NULL,
       status TEXT NOT NULL,created_at TEXT NOT NULL,finished_at TEXT,result TEXT NOT NULL DEFAULT '',
       idem TEXT UNIQUE NOT NULL,plan_id TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT NOT NULL REFERENCES jobs(id),
       at TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS customer_hold_backups(
        job_id TEXT PRIMARY KEY REFERENCES jobs(id), payload TEXT NOT NULL, sha256 TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS customer_hold_backup_bindings(
        job_id TEXT PRIMARY KEY REFERENCES jobs(id), sha256 TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS customer_hold_binding_no_update
        BEFORE UPDATE ON customer_hold_backup_bindings
        BEGIN SELECT RAISE(ABORT, 'customer hold backup binding is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS customer_hold_binding_no_delete
        BEFORE DELETE ON customer_hold_backup_bindings
        BEGIN SELECT RAISE(ABORT, 'customer hold backup binding is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS customer_hold_binding_no_replace
        BEFORE INSERT ON customer_hold_backup_bindings
        WHEN EXISTS (SELECT 1 FROM customer_hold_backup_bindings WHERE job_id=NEW.job_id)
        BEGIN SELECT RAISE(ABORT, 'customer hold backup binding is immutable'); END;`)
    const columns = this.db.prepare('PRAGMA table_info(jobs)').all().map(c => c.name)
    if (!columns.includes('retry_of')) this.db.exec('ALTER TABLE jobs ADD COLUMN retry_of TEXT')
    if (!columns.includes('retried_by')) this.db.exec('ALTER TABLE jobs ADD COLUMN retried_by TEXT')
    if (!columns.includes('cycle_number')) this.db.exec('ALTER TABLE jobs ADD COLUMN cycle_number INTEGER NOT NULL DEFAULT 1')
    this.db.exec(`DROP INDEX IF EXISTS one_unresolved;
      CREATE UNIQUE INDEX one_unresolved ON jobs((1))
      WHERE status IN ('running','queued') OR (status='unknown' AND retried_by IS NULL);`)
    if (recover) {
      const interrupted = this.db.prepare("SELECT id FROM jobs WHERE status IN ('running','queued')").all()
      for (const row of interrupted) {
        this.db.prepare("UPDATE jobs SET status='unknown',result='程序中斷；結果待核對，不會自動重送' WHERE id=?").run(row.id)
        this.event(row.id, 'warning', '服務重新啟動：原操作結果待核對，已保留隔離鎖。')
      }
    }
  }
  get(key, fallback = null) { const r = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key); return r ? JSON.parse(r.value) : fallback }
  set(key, value) {
    this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value))
    if ((key === 'inventory' || key === 'acceptance') && value) this.recordEvidence(key, value)
  }
  // Append-only summaries so re-inventory, re-acceptance or a cleared key never
  // removes an earlier timeline entry. Full reports stay in their own keys.
  recordEvidence(key, value) {
    const entry = key === 'inventory'
      ? value.report?.captured_at && { kind: 'inventory', observedAt: value.report.captured_at, gpuStatus: value.report.gpus?.status ?? null, diskCount: value.report.disks?.devices?.length ?? 0 }
      : value.at && { kind: 'acceptance', observedAt: value.at, notes: value.notes ?? '' }
    if (!entry) return
    const log = this.get('evidenceArchive', [])
    if (log.some(e => e.kind === entry.kind && e.observedAt === entry.observedAt)) return
    log.push({ ...entry, cycleNumber: this.cycleNumber() })
    this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('evidenceArchive', JSON.stringify(log))
  }
  plan(value) { this.db.prepare('INSERT INTO plans(id,value) VALUES(?,?)').run(value.id, JSON.stringify(value)) }
  getPlan(id) { const r = this.db.prepare('SELECT value,consumed FROM plans WHERE id=?').get(id); return r && { ...JSON.parse(r.value), consumed: Boolean(r.consumed) } }
  getJob(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) ?? null }
  jobByPlan(planId) { return this.db.prepare('SELECT * FROM jobs WHERE plan_id=?').get(planId) ?? null }
  cycleNumber() { return this.get('cycleNumber',1) }
  hasCycleAcceptanceEvidence() {
    const cycle=this.cycleNumber()
    return this.get('evidenceArchive',[]).some(e=>e.kind==='acceptance' && e.cycleNumber===cycle) ||
      !!this.db.prepare("SELECT 1 FROM jobs WHERE cycle_number=? AND action='accept' AND status='completed' LIMIT 1").get(cycle)
  }
  cycleCompletion() {
    const last=this.db.prepare("SELECT id,status FROM jobs WHERE cycle_number=? AND action='recycle' ORDER BY rowid DESC LIMIT 1").get(this.cycleNumber())
    // A node tidied up for removal (stage 9) has no network left: it does not start another cycle.
    const decommissioned=this.db.prepare("SELECT 1 FROM jobs WHERE cycle_number=? AND action='decommission' AND status='completed' LIMIT 1").get(this.cycleNumber())
    return {canStartNext:!this.db.prepare("SELECT 1 FROM jobs WHERE action NOT IN ('burnin','burnin_finish') AND (status IN ('running','queued') OR (status='unknown' AND retried_by IS NULL)) LIMIT 1").get() && last?.status==='completed' && !decommissioned,recycleJobId:last?.id ?? null,decommissioned:!!decommissioned}
  }
  cycleStartChanges(expected) {
    const number=this.cycleNumber()
    if (expected!==number) throw new Error('生命週期已變更，請更新畫面；不重複建立')
    if (this.unresolved()) throw new Error('仍有執行中或結果未知的工作，不能開始新一輪')
    const completion=this.cycleCompletion()
    if (!completion.canStartNext) throw new Error('請先完成本輪退役與回收入池')
    const inventory=this.get('inventory')
    const archives=[...this.get('cycleArchives',[]),
      {number,closedAt:new Date().toISOString(),recycleJobId:completion.recycleJobId,
        inventory,eraseReport:this.get('eraseReport'),acceptance:this.get('acceptance'),storageReceipt:this.get('storageReceipt'),deployTarget:this.get('deployTarget'),configDrive:this.get('configDrive')}]
    return {cycleArchives:archives,...(inventory?{lastInventory:inventory}:{}),
      inventory:null,eraseReport:null,acceptance:null,storageReceipt:null,deployTarget:null,storageMode:'direct',cycleNumber:number+1}
  }
  startCycle(expected) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changes=this.cycleStartChanges(expected)
      for(const [key,value] of Object.entries(changes)) this.set(key,value)
      this.db.exec('COMMIT')
      return changes.cycleNumber
    } catch(error) { this.db.exec('ROLLBACK');throw error }
  }
  unresolved() { return this.db.prepare("SELECT id,status,action FROM jobs WHERE status IN ('queued','running') OR (status='unknown' AND retried_by IS NULL) LIMIT 1").get() ?? null }
  byIdempotency(idem) { return this.db.prepare('SELECT id,plan_id FROM jobs WHERE idem=?').get(idem) ?? null }
  begin(job) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.byIdempotency(job.idem)
      if (prior) { if (prior.plan_id !== job.planId) throw new Error('同一 idempotency key 不可換計畫'); this.db.exec('COMMIT'); return { id: prior.id, existing: true } }
      const pending = this.unresolved()
      const p = this.getPlan(job.planId)
      if (!p || p.consumed) throw new Error('計畫已使用或不存在')
      const open = this.get('burninOpen')
      const finishing=pending?.status==='unknown' && ['burnin_finish','hold_release'].includes(job.action)
        && (p.burninPreviousJobId ?? p.burninSourceJobId)===pending.id && ['burnin','burnin_finish'].includes(pending.action)
      if(finishing)this.db.prepare('UPDATE jobs SET retried_by=? WHERE id=?').run(job.id,pending.id)
      if (pending && !finishing && (pending.status !== 'unknown' || pending.id !== job.retryOf)) throw new Error('已有執行中或結果未知的工作，不可重送')
      if (open && (customerHoldFenced.has(job.action) || job.action === 'burnin')) throw new Error(CUSTOMER_HOLD_REASON)
      if ((p.cycleNumber ?? 1)!==this.cycleNumber()) throw new Error('計畫屬於上一輪，請重新準備')
      if ((p.retryOf ?? null) !== (job.retryOf ?? null)) throw new Error('重試來源與計畫不符')
      if (job.action.startsWith('hold_') || customerHoldFenced.has(job.action)
          || ['burnin','burnin_finish','power','enroll','accept'].includes(job.action)) {
        const hold = this.customerHoldState()
        if (hold.inconsistent) throw new Error(CUSTOMER_HOLD_INCONSISTENT)
        if (['hold_start','burnin'].includes(job.action) || customerHoldFenced.has(job.action)) {
          if (hold.blocked) throw new Error(CUSTOMER_HOLD_REASON)
        } else if (job.action.startsWith('hold_') && (!hold.jobId || hold.jobId !== p.holdId ||
            (job.action === 'hold_restore' && (!hold.backup || hold.backup.sha256 !== p.holdDigest)))) {
          throw new Error(CUSTOMER_HOLD_INCONSISTENT)
        }
        if (p.origin==='active' && ['burnin_finish','hold_release'].includes(job.action)
            && (hold.jobId!==p.holdId || hold.backup?.sha256!==p.holdDigest || !open
                || open.jobId!==p.burninPreviousJobId || (job.action==='hold_release' && !open.cleanupDone)))
          throw new Error(CUSTOMER_HOLD_INCONSISTENT)
      }
      if (job.retryOf) {
        const source = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(job.retryOf)
        const latest = this.db.prepare('SELECT id FROM jobs WHERE action=? ORDER BY rowid DESC LIMIT 1').get(job.action)
        // A no-write retry can leave a newer failed row while the original job owns the fence.
        const ownsOfflineFence = job.action==='force_remove' && pending?.status==='unknown' && pending.id===source?.id
        if (!source || source.action !== job.action || !['failed','unknown'].includes(source.status) ||
            source.retried_by || (!ownsOfflineFence && latest?.id!==source.id)) throw new Error('原工作已重新嘗試或不是最新失敗工作')
        this.db.prepare('UPDATE jobs SET retried_by=? WHERE id=?').run(job.id, source.id)
      }
      this.db.prepare("INSERT INTO jobs(id,action,title,status,created_at,idem,plan_id,retry_of,cycle_number) VALUES(?,?,?,'queued',?,?,?,?,?)")
        .run(job.id, job.action, job.title, new Date().toISOString(), job.idem, job.planId, job.retryOf ?? null,this.cycleNumber())
      this.db.prepare('UPDATE plans SET consumed=1 WHERE id=?').run(job.planId)
      if (job.burninConfirmation) this.set('burninConfirmation:'+job.id,job.burninConfirmation)
      if (job.action === 'hold_start' || (job.action === 'burnin' && p.origin === 'active')) {
        this.set('customerHold',{ jobId:job.id, startedAt:this.getJob(job.id).created_at })
      }
      if (job.retryOf) this.event(job.retryOf, 'warning', '操作者確認後建立新嘗試：' + job.id + '；原結果與部分效果紀錄保留。')
      this.db.exec('COMMIT'); return { id: job.id, existing: false }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  customerHoldState() {
    let active = null
    let backupIssue = false
    const inconsistent = () => ({
      blocked:true,inconsistent:true,backupIssue,jobId:active?.id ?? null,startedAt:active?.created_at ?? null,backup:null,
    })
    try {
      // Only a completed, consumed restore/release for this open generation
      // closes it. Read the journal across cycles, independent of the marker.
      const jobs = this.db.prepare(`SELECT j.id,j.action,j.status,j.result,j.created_at,p.value,p.consumed
        FROM jobs j LEFT JOIN plans p ON p.id=j.plan_id
        WHERE j.action IN ('hold_start','hold_restore','hold_release')
           OR (j.action IN ('burnin','burnin_finish') AND json_extract(p.value,'$.origin')='active')
        ORDER BY j.rowid`).all()
      const orphan = this.db.prepare(`SELECT 1 FROM (
        SELECT job_id FROM customer_hold_backups UNION ALL SELECT job_id FROM customer_hold_backup_bindings
      ) evidence LEFT JOIN jobs j ON j.id=evidence.job_id
      LEFT JOIN plans p ON p.id=j.plan_id
      WHERE j.id IS NULL OR NOT (j.action='hold_start' OR (j.action='burnin' AND coalesce(json_extract(p.value,'$.origin'),'')='active'))
      LIMIT 1`).get()
      if (orphan) return inconsistent()
      for (const job of jobs) {
        const plan = JSON.parse(job.value)
        if (['hold_start','burnin'].includes(job.action)) {
          if (active) return inconsistent()
          active = job
          if (job.consumed !== 1 || plan?.action !== job.action || plan.holdId != null) return inconsistent()
          if (job.action === 'burnin' && job.status === 'failed' && job.result === 'BURNIN_HOLD_NOT_STARTED') active = null
        } else {
          if (job.consumed !== 1 || plan?.action !== job.action || !active || plan.holdId !== active.id) return inconsistent()
          const restore = job.action !== 'hold_release'
          const binding = restore ? this.customerHoldBinding(active.id) : null
          if (binding && plan.holdDigest !== binding.sha256) return inconsistent()
          if (job.status === 'completed') {
            if (restore) {
              const saved = this.customerHoldBackup(active.id)
              if (!saved || plan.holdDigest !== saved.sha256 || sha256(saved.payload) !== saved.sha256) return inconsistent()
            }
            active = null
          }
        }
      }
      const marker = this.get('customerHold')
      if (!active) {
        if (marker !== null) return inconsistent()
        // A DB without any hold history has never needed a marker. If history
        // exists the normal close path has explicitly recorded a null marker.
        if (jobs.length && !this.db.prepare("SELECT 1 FROM kv WHERE key='customerHold'").get()) return inconsistent()
        return {blocked:false,inconsistent:false,jobId:null,startedAt:null,backup:null}
      }
      if (!marker || typeof marker !== 'object' || Array.isArray(marker) || marker.jobId !== active.id
          || marker.startedAt !== active.created_at || !Number.isFinite(Date.parse(marker.startedAt))) return inconsistent()
      const backup = this.customerHoldBackup(active.id)
      const binding = this.customerHoldBinding(active.id)
      if (backup || binding || active.status === 'completed') {
        const owner = JSON.parse(active.value).nodeUuid
        backupIssue = true
        if (typeof owner !== 'string' || !backup || !binding || binding.sha256 !== backup.sha256
            || sha256(backup.payload) !== backup.sha256) return inconsistent()
        const data = JSON.parse(backup.payload), info = data?.instance_info
        if (data?.node_uuid !== owner || typeof data.vif_id !== 'string' || !data.vif_id
            || !info || typeof info !== 'object' || Array.isArray(info) || !Object.keys(info).length
            || Object.hasOwn(info,'configdrive')) return inconsistent()
        backupIssue = false
      }
      return {blocked:true,inconsistent:false,jobId:active.id,startedAt:active.created_at,backup}
    } catch { return inconsistent() }
  }
  customerHoldBinding(id) {
    return this.db.prepare('SELECT sha256 FROM customer_hold_backup_bindings WHERE job_id=?').get(id) ?? null
  }
  customerHoldBackup(id) {
    return this.db.prepare('SELECT payload,sha256 FROM customer_hold_backups WHERE job_id=?').get(id) ?? null
  }
  saveCustomerHoldBackup(id, {payload,sha256}) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const hold = this.customerHoldState()
      if (hold.inconsistent || hold.jobId !== id || this.getJob(id)?.status !== 'running') throw new Error(CUSTOMER_HOLD_INCONSISTENT)
      this.db.prepare('INSERT INTO customer_hold_backups(job_id,payload,sha256) VALUES(?,?,?)').run(id,payload,sha256)
      this.db.prepare('INSERT INTO customer_hold_backup_bindings(job_id,sha256) VALUES(?,?)').run(id,sha256)
      const saved = this.customerHoldState()
      if (saved.inconsistent || saved.backup?.payload !== payload || saved.backup.sha256 !== sha256) throw new Error(CUSTOMER_HOLD_INCONSISTENT)
      this.db.exec('COMMIT')
      return saved.backup
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  finishCustomerHold(id, holdId, message) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const hold = this.customerHoldState(), job = this.getJob(id)
      const plan = job && this.getPlan(job.plan_id)
      if (hold.inconsistent || !hold.jobId || hold.jobId !== holdId || !plan?.consumed || plan.holdId !== holdId
          || !['hold_restore','hold_release','burnin_finish'].includes(job.action) || job.action !== plan.action
          || (job.action !== 'hold_release' && (!hold.backup || plan.holdDigest !== hold.backup.sha256))) {
        throw new Error(CUSTOMER_HOLD_INCONSISTENT)
      }
      this.status(id,'completed',message)
      this.set('customerHold',null)
      if (plan.origin === 'active') this.set('burninOpen',null)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  cancelUnstartedBurninHold(id) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const hold = this.customerHoldState(), job = this.getJob(id)
      if (hold.inconsistent || hold.jobId !== id || job?.action !== 'burnin') throw new Error(CUSTOMER_HOLD_INCONSISTENT)
      this.status(id,'failed','BURNIN_HOLD_NOT_STARTED')
      this.set('customerHold',null)
      this.set('burninOpen',null)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  event(id, kind, message) {
    this.db.prepare('INSERT INTO events(job_id,at,kind,message) VALUES(?,?,?,?)').run(id, new Date().toISOString(), kind, String(message).slice(0, 1600))
  }
  status(id, status, result = '') {
    this.db.prepare('UPDATE jobs SET status=?,result=?,finished_at=? WHERE id=?')
      .run(status, result, ['completed', 'failed'].includes(status) ? new Date().toISOString() : null, id)
  }
  failOfflineRemovalWithoutWrite(id, reason, message) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const job=this.getJob(id)
      if (job?.action!=='force_remove' || job.status!=='running')
        throw new Error('OFFLINE_RECONCILE_INVALID')
      this.status(id,'failed',reason)
      this.event(id,'error',message)
      if (job.retry_of) {
        const restored=this.db.prepare(`UPDATE jobs SET retried_by=NULL
          WHERE id=? AND action='force_remove' AND status='unknown' AND retried_by=?`).run(job.retry_of,id)
        if (restored.changes) {
          this.set('offlineRemovalReadback:'+job.retry_of,null)
          this.event(id,'warning','原工作 '+job.retry_of+' 恢復為待核對。')
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  finishOfflineRemovalPartial(id, partialEffects) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const job=this.getJob(id)
      if (job?.action!=='force_remove' || job.status!=='unknown' || job.retried_by)
        throw new Error('OFFLINE_RECONCILE_INVALID')
      const resolution='operator_closed_partial'
      this.set('offlineRemovalResolution:'+id,{resolution,partialEffects,at:new Date().toISOString()})
      this.status(id,'failed','OFFLINE_CLOSED_PARTIAL')
      this.event(id,'warning','操作者唯讀終結離線退出。請在 Ironic 解除 maintenance，依需要刪除保留 port 或改回 description，再走一般第 8／9 步。')
      this.db.exec('COMMIT')
      return {jobId:id,status:'failed',resolution,partialEffects}
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  jobs() {
    return this.db.prepare('SELECT * FROM jobs ORDER BY rowid DESC LIMIT 100').all().map(r => ({
      id: r.id, action: r.action, title: r.title, status: r.status, createdAt: r.created_at,
      finishedAt: r.finished_at, result: r.result, retryOf: r.retry_of, retriedBy: r.retried_by, cycleNumber:r.cycle_number,
      ...(r.action==='recycle' && this.getPlan(r.plan_id)?.earlyRecycle?{earlyRecycle:true}:{}),
      resumeNetworkOnly: !r.action.startsWith('hold_') && this.getPlan(r.plan_id)?.resumeNetworkOnly === true,
      refreshInventory: !r.action.startsWith('hold_') && this.getPlan(r.plan_id)?.refreshInventory === true,
      events: this.db.prepare('SELECT at,kind,message FROM events WHERE job_id=? ORDER BY seq').all(r.id),
    }))
  }
  // Terminal jobs across all cycles for the evidence timeline; events stay in the job panel.
  history(limit = 500) {
    return this.db.prepare("SELECT * FROM jobs WHERE status NOT IN ('queued','running') ORDER BY rowid DESC LIMIT ?").all(limit).map(r => ({
      id: r.id, action: r.action, title: r.title, status: r.status, createdAt: r.created_at, finishedAt: r.finished_at,
      result: r.result, retryOf: r.retry_of, retriedBy: r.retried_by, cycleNumber: r.cycle_number,
      ...(r.action==='recycle' && this.getPlan(r.plan_id)?.earlyRecycle?{earlyRecycle:true}:{}) }))
  }
  close() { this.db.close() }
}
