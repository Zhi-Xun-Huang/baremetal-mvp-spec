import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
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
       at TEXT NOT NULL,kind TEXT NOT NULL,message TEXT NOT NULL);`)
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
  cycleNumber() { return this.get('cycleNumber',1) }
  cycleCompletion() {
    const last=this.db.prepare("SELECT id,status FROM jobs WHERE cycle_number=? AND action='recycle' ORDER BY rowid DESC LIMIT 1").get(this.cycleNumber())
    return {canStartNext:!this.unresolved() && last?.status==='completed',recycleJobId:last?.id ?? null}
  }
  startCycle(expected) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const number=this.cycleNumber()
      if (expected!==number) throw new Error('生命週期已變更，請更新畫面；不重複建立')
      if (this.unresolved()) throw new Error('仍有執行中或結果未知的工作，不能開始新一輪')
      const completion=this.cycleCompletion()
      if (!completion.canStartNext) throw new Error('請先完成本輪退役與回收入池')
      const archives=this.get('cycleArchives',[])
      archives.push({number,closedAt:new Date().toISOString(),recycleJobId:completion.recycleJobId,
        inventory:this.get('inventory'),eraseReport:this.get('eraseReport'),acceptance:this.get('acceptance'),storageReceipt:this.get('storageReceipt'),deployTarget:this.get('deployTarget'),configDrive:this.get('configDrive')})
      this.set('cycleArchives',archives)
      if(this.get('inventory')) this.set('lastInventory',this.get('inventory'))
      for(const key of ['inventory','eraseReport','acceptance','storageReceipt','deployTarget']) this.set(key,null)
      this.set('storageMode','direct');this.set('cycleNumber',number+1)
      this.db.exec('COMMIT')
      return number+1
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
      if (pending && (pending.status !== 'unknown' || pending.id !== job.retryOf)) throw new Error('已有執行中或結果未知的工作，不可重送')
      const p = this.getPlan(job.planId)
      if (!p || p.consumed) throw new Error('計畫已使用或不存在')
      if ((p.cycleNumber ?? 1)!==this.cycleNumber()) throw new Error('計畫屬於上一輪，請重新準備')
      if ((p.retryOf ?? null) !== (job.retryOf ?? null)) throw new Error('重試來源與計畫不符')
      if (job.retryOf) {
        const source = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(job.retryOf)
        const latest = this.db.prepare('SELECT id FROM jobs WHERE action=? ORDER BY rowid DESC LIMIT 1').get(job.action)
        if (!source || source.action !== job.action || !['failed','unknown'].includes(source.status) || source.retried_by || latest?.id !== source.id) throw new Error('原工作已重新嘗試或不是最新失敗工作')
        this.db.prepare('UPDATE jobs SET retried_by=? WHERE id=?').run(job.id, source.id)
      }
      this.db.prepare("INSERT INTO jobs(id,action,title,status,created_at,idem,plan_id,retry_of,cycle_number) VALUES(?,?,?,'queued',?,?,?,?,?)")
        .run(job.id, job.action, job.title, new Date().toISOString(), job.idem, job.planId, job.retryOf ?? null,this.cycleNumber())
      this.db.prepare('UPDATE plans SET consumed=1 WHERE id=?').run(job.planId)
      if (job.retryOf) this.event(job.retryOf, 'warning', '操作者確認後建立新嘗試：' + job.id + '；原結果與部分效果紀錄保留。')
      this.db.exec('COMMIT'); return { id: job.id, existing: false }
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  event(id, kind, message) {
    this.db.prepare('INSERT INTO events(job_id,at,kind,message) VALUES(?,?,?,?)').run(id, new Date().toISOString(), kind, String(message).slice(0, 1600))
  }
  status(id, status, result = '') {
    this.db.prepare('UPDATE jobs SET status=?,result=?,finished_at=? WHERE id=?')
      .run(status, result, ['completed', 'failed'].includes(status) ? new Date().toISOString() : null, id)
  }
  jobs() {
    return this.db.prepare('SELECT * FROM jobs ORDER BY rowid DESC LIMIT 100').all().map(r => ({
      id: r.id, action: r.action, title: r.title, status: r.status, createdAt: r.created_at,
      finishedAt: r.finished_at, result: r.result, retryOf: r.retry_of, retriedBy: r.retried_by, cycleNumber:r.cycle_number,
      resumeNetworkOnly: this.getPlan(r.plan_id)?.resumeNetworkOnly === true,
      refreshInventory: this.getPlan(r.plan_id)?.refreshInventory === true,
      events: this.db.prepare('SELECT at,kind,message FROM events WHERE job_id=? ORDER BY seq').all(r.id),
    }))
  }
  // Terminal jobs across all cycles for the evidence timeline; events stay in the job panel.
  history(limit = 500) {
    return this.db.prepare("SELECT * FROM jobs WHERE status NOT IN ('queued','running') ORDER BY rowid DESC LIMIT ?").all(limit).map(r => ({
      id: r.id, action: r.action, title: r.title, status: r.status, createdAt: r.created_at, finishedAt: r.finished_at,
      result: r.result, retryOf: r.retry_of, retriedBy: r.retried_by, cycleNumber: r.cycle_number }))
  }
  close() { this.db.close() }
}
