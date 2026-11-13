import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { operations, faults, templateDefaults, validateTemplate, requireRole, shape, DomainError } from './policy.mjs'
import { profileDefaults, validateProfile } from './profiles.mjs'
import { getCrashCase } from './crash-cases.mjs'
import { runCrashCase } from './crash-lab.mjs'
import { acceptanceChecks, acceptanceScenarios, acceptanceFault } from './acceptance-cases.mjs'
const clone = value => structuredClone(value)
// Restricted JSON types; sorted object keys, ordered arrays. Candidate offline digest, NOT RFC8785 sign-off.
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
  return JSON.stringify(value)
}
export const digest = value => 'sha256:' + createHash('sha256').update(stable(value)).digest('hex')
const id = prefix => 'sim-' + prefix + '-' + randomUUID()
const terminal = ['succeeded', 'failed', 'blocked', 'cancelled']
export class Engine {
  constructor(path = ':memory:', now = Date.now, { beforeCommit = null, monotonic = now === Date.now ? () => performance.now() : null } = {}) {
    this.now = now
    this.monotonic = monotonic
    this.lastClockSample = null
    // Constructor-only test hook; deliberately not an HTTP fault/control or external effect.
    this.beforeCommit = beforeCommit
    this.initializing = true
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS events(job_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(job_id,seq));
        CREATE TABLE IF NOT EXISTS fences(resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS idempotency(actor TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, job_id TEXT NOT NULL, PRIMARY KEY(actor,key));
        CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
      `)
      if (this.db.prepare('PRAGMA quick_check').all().some(row => Object.values(row)[0] !== 'ok')) {
        this.db.close(); throw new DomainError('STORAGE_UNAVAILABLE', 503)
      }
      this.runtime = this.get('meta', 'runtime') ?? { version: 1, watermark_ms: null, clock_uncertain: false, storage_unavailable: false }
      // Validate observation timestamps on every restart, including nested inventory/step evidence.
      // Expiry/deadline may legitimately be in the future, and are validated against pinned durations later.
      {
        let invalidStamp = false
        const parseStamp = value => { const stamp = Date.parse(value); if (!Number.isFinite(stamp)) invalidStamp = true; return stamp }
        const stamps = this.db.prepare('SELECT body FROM records').all().flatMap(row => {
          const record = JSON.parse(row.body)
          const values = ['observed_at', 'created_at', 'updated_at', 'published_at', 'time'].filter(key => Object.hasOwn(record, key)).map(key => record[key])
          if (record.inventory) values.push(record.inventory.collected_at)
          for (const step of record.steps ?? []) if (typeof step === 'object') for (const key of ['started_at', 'completed_at']) if (step[key] != null) values.push(step[key])
          return values.map(parseStamp).filter(Number.isFinite)
        })
        for (const [table, key] of [['events', 'received_at'], ['audit', 'time']]) {
          for (const row of this.db.prepare('SELECT body FROM ' + table).all()) stamps.push(parseStamp(JSON.parse(row.body)[key]))
        }
        const latest = Math.max(0, ...stamps.filter(Number.isFinite))
        if (this.runtime.watermark_ms === null && stamps.length) this.runtime.watermark_ms = latest
        if (invalidStamp || latest > this.sampleNow()) this.runtime.clock_uncertain = true
      }
      // A latched fault is read-only across restart; restarting is NOT an acknowledgement/reset.
      if (this.runtime.storage_unavailable) { this.initializing = false; return }
      try { this.guardClock() } catch (error) { if (error.code !== 'CLOCK_UNCERTAIN') throw error }
      if (this.runtime.clock_uncertain || this.runtime.storage_unavailable) { this.initializing = false; return }
      if (!this.get('meta', 'schema')) this.tx(() => {
        this.put('meta', 'schema', { version: 2, mode: 'OFFLINE_SIMULATOR_ONLY' })
        for (const [kind, content] of Object.entries(templateDefaults)) {
          this.put('template', 'sim-template-' + kind + '-1', { id: 'sim-template-' + kind + '-1', kind, version: 1, state: 'published', content, digest: digest(content), created_by: 'sim-seed', published_by: 'sim-seed', created_at: this.time() })
        }
        for (const purpose of ['os', 'ipa_kernel', 'ipa_ramdisk']) {
          this.put('image', 'sim-image-' + purpose, { id: 'sim-image-' + purpose, name: 'sim-' + purpose, purpose, arch: 'x86_64', digest: digest({ synthetic: purpose }), qualification: 'simulator-only', bytes_verified: false })
        }
        this.register('operator', { name: 'sim-node-A' })
      })
      this.tx(() => {
        for (const profile of profileDefaults) {
          const record = { ...clone(profile), digest: digest(profile.content) }
          const existing = this.get('profile', profile.id)
          if (!existing) this.put('profile', profile.id, record)
          else if (digest(existing.content) !== record.digest || existing.digest !== record.digest || existing.kind !== record.kind || existing.version !== record.version) throw new DomainError('PROFILE_CHANGED', 409)
        }
        this.put('meta', 'schema', { version: 2, mode: 'OFFLINE_SIMULATOR_ONLY' })
      })
      // Restart cannot retry a durable sending/running step; known queued work remains queued.
      this.tx(() => {
        for (const job of this.all('job')) if (!terminal.includes(job.state) && !['queued', 'reconciling', 'awaiting_operator'].includes(job.state)) {
          job.state = 'reconciling'; job.outcome = 'unknown'; job.fence = 'quarantined'
          if (job.steps[job.index]?.status === 'running') job.steps[job.index].status = 'unknown'
          this.put('job', job.id, job); this.event(job, 'restart_reconcile', '重啟後只對帳，不重送；離線模擬')
          this.alert(job, 'AL-02', 'simulator_restart')
        }
      })
      this.initializing = false
    } catch (error) { try { this.db.close() } catch {} throw error }
  }
  close() { this.db.close() }
  sampleNow() { try { return this.now() } catch { return NaN } }
  wallNow() { return this.txNow ?? this.sampleNow() }
  time() { return new Date(this.wallNow()).toISOString() }
  clockReason(sample) {
    if (!Number.isSafeInteger(sample) || sample < 0 || sample > 8_639_999_999_100_000 || (this.runtime.watermark_ms !== null && (!Number.isSafeInteger(this.runtime.watermark_ms) || sample < this.runtime.watermark_ms))) return 'CLOCK_UNCERTAIN'
    return null
  }
  persistFault() {
    // Never write a fault marker into an ambiguously open transaction.
    if (this.db.isTransaction) return
    try { this.put('meta', 'runtime', this.runtime) }
    catch { this.runtime.storage_unavailable = true }
  }
  guardClock() {
    if (this.runtime.storage_unavailable) throw new DomainError('STORAGE_UNAVAILABLE', 503)
    const sample = this.sampleNow()
    let skew = false
    if (this.monotonic) {
      let mono
      try { mono = this.monotonic() } catch { mono = NaN }
      const previous = this.lastClockSample
      skew = !Number.isFinite(mono) || (previous && (mono < previous.mono || Math.abs((sample - previous.wall) - (mono - previous.mono)) > 5000))
      this.lastClockSample = { wall: sample, mono }
    }
    if (this.runtime.clock_uncertain || this.clockReason(sample) || skew) {
      this.runtime.clock_uncertain = true; this.persistFault()
      throw new DomainError('CLOCK_UNCERTAIN', 503)
    }
    this.runtime.watermark_ms = sample
    return sample
  }
  runtimeStatus() {
    // Read paths detect and latch anomalies too; a later healthy time cannot silently clear them.
    try { this.guardClock() } catch {}
    const code = this.runtime.storage_unavailable ? 'STORAGE_UNAVAILABLE' : this.runtime.clock_uncertain ? 'CLOCK_UNCERTAIN' : null
    return { blocked: Boolean(code), reason: code, watermark_ms: this.runtime.watermark_ms, clock_uncertain: this.runtime.clock_uncertain, storage_unavailable: this.runtime.storage_unavailable, clock_monitor: this.monotonic ? 'wall-vs-monotonic; 5000ms skew bound; process-local' : 'injected virtual clock; watermark only', recovery: 'no-reset-endpoint; preserve DB and inspect offline', mode: 'simulation-only' }
  }
  tx(fn) {
    // Allow seed transaction to invoke registration without opening another transaction.
    if (this.inTransaction) return fn()
    this.txNow = this.guardClock()
    try {
      this.db.exec('BEGIN IMMEDIATE'); this.inTransaction = true
      this.put('meta', 'runtime', this.runtime)
      const result = fn()
      if (!this.initializing) this.beforeCommit?.()
      this.db.exec('COMMIT')
      return clone(result ?? null)
    } catch (error) {
      let rollbackFailed = false
      if (this.inTransaction) { try { this.db.exec('ROLLBACK') } catch { rollbackFailed = true } }
      if (!(error instanceof DomainError) || rollbackFailed) {
        this.runtime.storage_unavailable = true; this.persistFault()
        throw new DomainError('STORAGE_UNAVAILABLE', 503)
      }
      if (error.code === 'CLOCK_UNCERTAIN') this.runtime.clock_uncertain = true
      // Keep the watermark even when a domain validation rejected a transaction.
      this.persistFault()
      if (this.runtime.storage_unavailable) throw new DomainError('STORAGE_UNAVAILABLE', 503)
      throw error
    } finally { this.inTransaction = false; this.txNow = undefined }
  }
  get(kind, key) { const row = this.db.prepare('SELECT body FROM records WHERE kind=? AND id=?').get(kind, key); return row ? JSON.parse(row.body) : null }
  must(kind, key) { const record = this.get(kind, key); if (!record) throw new DomainError('NOT_FOUND', 404); return record }
  all(kind) { return this.db.prepare('SELECT body FROM records WHERE kind=? ORDER BY rowid').all(kind).map(row => JSON.parse(row.body)) }
  put(kind, key, value) { this.db.prepare('INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body').run(kind, key, JSON.stringify(value)) }
  audit(actor, action, target, detail = '') {
    this.db.prepare('INSERT INTO audit(body) VALUES(?)').run(JSON.stringify({ actor, action, target, detail, time: this.time(), mode: 'simulation' }))
  }
  auditList() { return this.db.prepare('SELECT seq,body FROM audit ORDER BY seq DESC LIMIT 200').all().map(row => ({ ...JSON.parse(row.body), seq: row.seq })) }
  event(job, type, message) {
    const seq = Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM events WHERE job_id=?').get(job.id).seq)
    this.db.prepare('INSERT INTO events VALUES(?,?,?)').run(job.id, seq, JSON.stringify({ seq, job_id: job.id, node_id: job.node_id, plan_digest: job.plan_digest, type, message, received_at: this.time(), mode: 'simulation' }))
  }
  eventList(jobId) { this.must('job', jobId); return this.db.prepare('SELECT body FROM events WHERE job_id=? ORDER BY seq').all(jobId).map(row => JSON.parse(row.body)) }
  alert(job, code, reason) {
    const key = job.id + ':' + code
    if (!this.get('alert', key)) this.put('alert', key, { id: key, code, job_id: job.id, reason, time: this.time(), delivery: 'local-outbox-only', acknowledged: false })
  }
  register(actorName, input) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['name'], ['name'])
    if (typeof input.name !== 'string' || !/^sim-[a-zA-Z0-9-]{1,48}$/.test(input.name)) throw new DomainError('SYNTHETIC_TARGET_ONLY')
    return this.tx(() => {
      if (this.all('node').some(node => node.name === input.name)) throw new DomainError('IDENTITY_MISMATCH', 409)
      const node = { id: id('node'), asset_id: id('asset'), domain_id: id('domain'), name: input.name, provision: 'enroll', power: 'off', maintenance: false, revision: 1, generation: 1, inventory: null, erase_proof: null, raid: null, vif: false, write_completed: false, readiness: 'not_assessed', workload_ready: false, health: 'unknown', observed_at: this.time() }
      this.put('node', node.id, node); this.audit(actor.id, 'asset_register', node.id)
      return node
    })
  }
  resources(node) { return ['domain:' + node.domain_id, 'node:' + node.id].sort() }
  owner(node) { return this.resources(node).map(key => this.db.prepare('SELECT job_id FROM fences WHERE resource=?').get(key)?.job_id).find(Boolean) ?? null }
  saveNode(node) { node.revision++; node.observed_at = this.time(); this.put('node', node.id, node) }
  observe(actorName, nodeId) {
    const actor = requireRole(actorName, 'operator')
    return this.tx(() => {
      const node = this.must('node', nodeId)
      // A fresh simulator state observation is NOT new inventory, completion or fence-release evidence.
      this.saveNode(node); this.audit(actor.id, 'simulator_observe', node.id)
      return node
    })
  }
  templates() { return this.all('template') }
  draft(actorName, input) {
    const actor = requireRole(actorName, 'operator')
    shape(input, ['kind', 'content', 'base_id'], ['kind', 'content'])
    const content = validateTemplate(input.kind, input.content)
    return this.tx(() => {
      const base = input.base_id ? this.must('template', input.base_id) : null
      if (base && base.kind !== input.kind) throw new DomainError('SCHEMA_INVALID')
      const draft = { id: id('draft'), kind: input.kind, state: 'draft', content, digest: digest(content), base_id: base?.id ?? null, created_by: actor.id, revision: 1, created_at: this.time() }
      this.put('draft', draft.id, draft); this.audit(actor.id, 'template_draft', draft.id)
      return { ...draft, diff: { before: base?.content ?? null, after: content } }
    })
  }
  editDraft(actorName, draftId, input) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['content', 'revision'], ['content', 'revision'])
    return this.tx(() => {
      const draft = this.must('draft', draftId)
      if (draft.state !== 'draft' || draft.created_by !== actor.id || draft.revision !== input.revision) throw new DomainError('DRAFT_CONFLICT', 409)
      draft.content = validateTemplate(draft.kind, input.content); draft.digest = digest(draft.content); draft.revision++
      this.put('draft', draft.id, draft); this.audit(actor.id, 'template_edit', draft.id)
      return draft
    })
  }
  publish(actorName, draftId, input) {
    const actor = requireRole(actorName, 'approver'); shape(input, ['digest'], ['digest'])
    return this.tx(() => {
      const draft = this.must('draft', draftId)
      if (draft.created_by === actor.id || draft.state !== 'draft' || draft.digest !== input.digest) throw new DomainError('PLAN_CHANGED', 409)
      const version = Math.max(0, ...this.templates().filter(t => t.kind === draft.kind).map(t => t.version)) + 1
      const published = { ...draft, id: id('template'), state: 'published', version, published_by: actor.id, published_at: this.time() }
      this.put('template', published.id, published); draft.state = 'published'; draft.published_id = published.id; this.put('draft', draft.id, draft)
      this.audit(actor.id, 'template_publish', published.id)
      return published
    })
  }
  retire(actorName, templateId) {
    const actor = requireRole(actorName, 'approver')
    return this.tx(() => { const template = this.must('template', templateId); template.state = 'retired'; this.put('template', template.id, template); this.audit(actor.id, 'template_retire', template.id); return template })
  }
  addImage(actorName, input) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['name', 'purpose'], ['name', 'purpose'])
    if (!/^sim-[a-zA-Z0-9-]{1,48}$/.test(input.name) || !['os', 'ipa_kernel', 'ipa_ramdisk'].includes(input.purpose)) throw new DomainError('SYNTHETIC_TARGET_ONLY')
    return this.tx(() => {
      const image = { id: id('image'), name: input.name, purpose: input.purpose, arch: 'x86_64', digest: digest(input), qualification: 'simulator-only', bytes_verified: false }
      this.put('image', image.id, image); this.audit(actor.id, 'image_metadata_register', image.id)
      return image
    })
  }
  refs(input) {
    if (!Array.isArray(input.template_ids) || input.template_ids.length !== 4 || new Set(input.template_ids).size !== 4) throw new DomainError('TEMPLATE_REFS_REQUIRED')
    const templates = input.template_ids.map(key => this.must('template', key))
    if (!Object.keys(templateDefaults).every(kind => templates.filter(t => t.kind === kind).length === 1) || templates.some(t => t.state !== 'published')) throw new DomainError('UNPUBLISHED_INPUT')
    const image = this.must('image', input.image_id)
    if (image.purpose !== 'os') throw new DomainError('WRONG_IMAGE_PURPOSE')
    const profiles = Object.fromEntries(['timeout', 'acceptance'].map(kind => {
      const key = input[kind + '_profile_id'] ?? (kind === 'timeout' ? 'sim-timeout-default-v1' : 'sim-acceptance-basic-v1')
      const p = this.must('profile', key)
      if (p.kind !== kind) throw new DomainError('PROFILE_INVALID')
      validateProfile(kind, p.content)
      if (p.digest !== digest(p.content)) throw new DomainError('PROFILE_CHANGED', 409)
      return [kind, { id: p.id, kind: p.kind, version: p.version, digest: p.digest }]
    }))
    return { profiles, templates: templates.map(t => ({ id: t.id, digest: t.digest, kind: t.kind })), image: { id: image.id, digest: image.digest }, ipa: ['sim-image-ipa_kernel', 'sim-image-ipa_ramdisk'].map(key => { const i = this.must('image', key); return { id: i.id, digest: i.digest } }) }
  }
  profileContent(ref, kind) {
    if (!ref) throw new DomainError('LEGACY_PROFILE_UNPINNED', 409)
    const p = this.get('profile', ref.id)
    if (!p || p.kind !== kind || ref.kind !== kind || p.version !== ref.version || p.digest !== ref.digest || digest(p.content) !== ref.digest) throw new DomainError('PROFILE_CHANGED', 409)
    return validateProfile(kind, p.content)
  }
  freshInventory(node, timeout) {
    const age = this.wallNow() - Date.parse(node.inventory?.collected_at)
    return node.inventory && Number.isFinite(age) && age >= 0 && age < timeout.inventory_max_age_ms && node.inventory.generation === node.generation
  }
  gates(node, operation, originalJobId = null, timeout = profileDefaults.find(p => p.id === 'sim-timeout-default-v1').content) {
    const reasons = []
    if (!operations[operation] || ['asset_register', 'failure_reconcile'].includes(operation)) return ['SPECIAL_ROUTE_REQUIRED']
    // Offline sandbox: provision/power target-state and observation TTL are not gates.
    // Keep intent/job-state guards, clock integrity, fences and required evidence below.
    if (node.maintenance && !['maintenance_clear', 'failure_manage'].includes(operation)) reasons.push('MAINTENANCE_ACTIVE')
    const age = this.wallNow() - Date.parse(node.observed_at)
    if (!Number.isFinite(age) || age < 0) reasons.push('CLOCK_UNCERTAIN')
    if (['native_erase', 'raid_build'].includes(operation) && !this.freshInventory(node, timeout)) reasons.push('INVENTORY_STALE')
    if (['native_erase', 'raid_build'].includes(operation) && node.power !== 'off') reasons.push('MEDIA_NOT_IDLE')
    if (operation === 'raid_build' && (!node.erase_proof || node.erase_proof.generation !== node.generation || node.erase_proof.completed !== 6)) reasons.push('ERASE_EVIDENCE_INCOMPLETE')
    if (operation === 'raid_build' && node.erase_proof && (!node.inventory || node.inventory.node_revision <= node.erase_proof.node_revision)) reasons.push('POST_ERASE_INVENTORY_REQUIRED')
    if (operation === 'node_provide' && !node.raid) reasons.push('RAID_LAYOUT_REQUIRED')
    if (operation === 'os_deploy' && (!node.raid || !node.vif)) reasons.push('DEPLOYMENT_INPUTS_INCOMPLETE')
    if (operation === 'os_reinstall' && (!node.raid || !node.write_completed)) reasons.push('STORAGE_IMPACT_UNVERIFIED')
    if (operation === 'acceptance_check' && !node.write_completed) reasons.push('OS_OBSERVATION_UNKNOWN')
    if (operation === 'failure_manage' && (!node.recovery_evidence || !node.recovery_evidence.hardware_idle || !node.recovery_evidence.sender_stopped || node.recovery_evidence.generation !== node.generation)) reasons.push('RECOVERY_EVIDENCE_REQUIRED')
    if (node.provision === 'deploy failed' && operation === 'power_on') {
      const original = originalJobId ? this.get('job', originalJobId) : null
      if (!original || original.node_id !== node.id || original.state !== 'failed' || original.reason !== 'BOOT_FAILED_AFTER_WRITE' || !node.write_completed) reasons.push('RECOVERY_EVIDENCE_REQUIRED')
    }
    return [...new Set(reasons)]
  }
  eligibility(nodeId) {
    const node = this.must('node', nodeId)
    const runtime = this.runtimeStatus()
    return Object.entries(operations).map(([operation, policy]) => ({ operation, label: policy.label, allowed: !runtime.blocked && !this.owner(node) && this.gates(node, operation).length === 0, reasons: runtime.blocked ? [runtime.reason] : this.owner(node) ? ['NODE_BUSY'] : this.gates(node, operation), mode: 'simulation-only' }))
  }
  plan(actorName, input) {
    const actor = requireRole(actorName, 'operator')
    shape(input, ['node_id', 'operation', 'fault', 'image_id', 'template_ids', 'original_job_id', 'timeout_profile_id', 'acceptance_profile_id'], ['node_id', 'operation', 'fault', 'image_id', 'template_ids'])
    if (!faults.includes(input.fault) || typeof input.operation !== 'string' || !Object.hasOwn(operations, input.operation)) throw new DomainError('SCHEMA_INVALID')
    if (acceptanceFault(input.fault) && !['acceptance_check', 'reboot_graceful'].includes(input.operation)) throw new DomainError('SCENARIO_OPERATION_MISMATCH')
    return this.tx(() => {
      const node = this.must('node', input.node_id)
      const originalJobId = input.original_job_id ?? (input.operation === 'failure_manage' ? node.recovery_evidence?.job_id : null)
      if (originalJobId != null) {
        const original = typeof originalJobId === 'string' ? this.get('job', originalJobId) : null
        const bootRecovery = input.operation === 'power_on' && original?.reason === 'BOOT_FAILED_AFTER_WRITE' && node.write_completed
        const inspectRecovery = input.operation === 'failure_manage' && original?.reason === 'INSPECTION_FAILED' && node.recovery_evidence?.job_id === originalJobId
        if (!original || original.node_id !== node.id || original.state !== 'failed' || (!bootRecovery && !inspectRecovery)) throw new DomainError('RECOVERY_EVIDENCE_REQUIRED')
        if (bootRecovery && this.must('plan', original.plan_id).refs.image.id !== input.image_id) throw new DomainError('PLAN_CHANGED', 409)
      }
      if (this.owner(node)) throw new DomainError('NODE_BUSY', 409)
      const refs = this.refs(input)
      const timeout = this.profileContent(refs.profiles.timeout, 'timeout')
      const reasons = this.gates(node, input.operation, originalJobId, timeout)
      const frozen = { node_id: node.id, node_revision: node.revision, generation: node.generation, operation: input.operation, fault: input.fault, refs, original_job_id: originalJobId ?? null, actor: actor.id, mode: 'simulation-only' }
      const plan = { ...frozen, id: id('plan'), digest: digest(frozen), state: reasons.length ? 'blocked' : 'frozen', reasons, created_at: this.time(), expires_at: new Date(this.wallNow() + timeout.plan_ttl_ms).toISOString(), impact: '只改本地 SQLite 模擬記錄；零實機 I/O', steps: operations[input.operation].steps }
      this.put('plan', plan.id, plan); this.audit(actor.id, 'plan_freeze', plan.id, plan.digest)
      return plan
    })
  }
  validatePlan(plan) {
    if (plan.state !== 'frozen') throw new DomainError('PLAN_BLOCKED')
    const timeout = this.profileContent(plan.refs.profiles?.timeout, 'timeout')
    this.profileContent(plan.refs.profiles?.acceptance, 'acceptance')
    this.validateFrozenPlan(plan)
    const expires = Date.parse(plan.expires_at), created = Date.parse(plan.created_at)
    if (!Number.isFinite(expires) || !Number.isFinite(created) || created > this.wallNow() || expires !== created + timeout.plan_ttl_ms) throw new DomainError('CLOCK_UNCERTAIN', 503)
    if (expires <= this.wallNow()) throw new DomainError('APPROVAL_EXPIRED')
    const node = this.must('node', plan.node_id)
    if (node.revision !== plan.node_revision || node.generation !== plan.generation) throw new DomainError('PLAN_CHANGED', 409)
    for (const ref of plan.refs.templates) {
      const current = this.must('template', ref.id)
      if (current.digest !== ref.digest || current.state !== 'published') throw new DomainError('PLAN_CHANGED', 409)
    }
    if (this.must('image', plan.refs.image.id).digest !== plan.refs.image.digest) throw new DomainError('PLAN_CHANGED', 409)
    const reasons = this.gates(node, plan.operation, plan.original_job_id, timeout)
    if (reasons.length) throw new DomainError(reasons[0])
    return node
  }
  validateFrozenPlan(plan) {
    const frozen = Object.fromEntries(['node_id', 'node_revision', 'generation', 'operation', 'fault', 'refs', 'original_job_id', 'actor', 'mode'].map(key => [key, plan[key]]))
    if (digest(frozen) !== plan.digest || !Object.hasOwn(operations, plan.operation) || JSON.stringify(plan.steps) !== JSON.stringify(operations[plan.operation].steps)) throw new DomainError('PLAN_CHANGED', 409)
    for (const ref of [...plan.refs.templates, plan.refs.image, ...plan.refs.ipa]) {
      const kind = plan.refs.templates.includes(ref) ? 'template' : 'image'
      const current = this.must(kind, ref.id)
      if (current.digest !== ref.digest || (kind === 'template' && digest(current.content) !== ref.digest)) throw new DomainError('PLAN_CHANGED', 409)
    }
  }
  approve(actorName, planId, input) {
    const actor = requireRole(actorName, 'approver'); shape(input, ['digest'], ['digest'])
    return this.tx(() => {
      const plan = this.must('plan', planId); this.validatePlan(plan)
      if (this.all('job').some(job => job.plan_id === planId)) throw new DomainError('PLAN_ALREADY_SUBMITTED', 409)
      if (plan.digest !== input.digest || plan.actor === actor.id) throw new DomainError('APPROVAL_BINDING_INVALID', 403)
      const approval = { id: id('approval'), plan_id: planId, plan_digest: plan.digest, actor: actor.id, scope: plan.node_id, expires_at: plan.expires_at, consumed_by: null, created_at: this.time() }
      this.put('approval', approval.id, approval); this.audit(actor.id, 'approval', planId, plan.digest)
      return approval
    })
  }
  submit(actorName, input, key) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['plan_id', 'approval_id'], ['plan_id', 'approval_id'])
    if (typeof key !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED')
    return this.tx(() => {
      const hash = digest(input)
      const previous = this.db.prepare('SELECT * FROM idempotency WHERE actor=? AND key=?').get(actor.id, key)
      if (previous) { if (previous.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 409); return this.must('job', previous.job_id) }
      const plan = this.must('plan', input.plan_id)
      if (plan.actor !== actor.id) throw new DomainError('ACCESS_DENIED', 403)
      const node = this.validatePlan(plan), approval = this.must('approval', input.approval_id)
      if (approval.consumed_by) throw new DomainError('APPROVAL_CONSUMED', 409)
      if (this.all('job').some(job => job.plan_id === plan.id)) throw new DomainError('PLAN_ALREADY_SUBMITTED', 409)
      if (approval.plan_id !== plan.id || approval.plan_digest !== plan.digest || approval.scope !== node.id || approval.expires_at !== plan.expires_at || Date.parse(approval.expires_at) <= this.wallNow()) throw new DomainError('APPROVAL_BINDING_INVALID')
      if (this.owner(node)) throw new DomainError('NODE_BUSY', 409)
      const job = { id: id('job'), node_id: node.id, operation: plan.operation, plan_id: plan.id, plan_digest: plan.digest, approval_id: approval.id, state: 'queued', outcome: 'unknown', original_result: 'unknown', reason: null, fence: 'held', index: 0, stop_after_current_step: false, steps: plan.steps.map(name => ({ name, status: 'not_started', submission_count: 0, intent: null, started_at: null, deadline: null, completed_at: null })), fault: plan.fault, original_job_id: plan.original_job_id, recovery_job_ids: [], created_at: this.time(), updated_at: this.time(), mode: 'simulation-only' }
      for (const resource of this.resources(node)) this.db.prepare('INSERT INTO fences VALUES(?,?)').run(resource, job.id)
      approval.consumed_by = job.id; this.put('approval', approval.id, approval)
      this.put('job', job.id, job)
      this.db.prepare('INSERT INTO idempotency VALUES(?,?,?,?)').run(actor.id, key, hash, job.id)
      if (plan.original_job_id) { const original = this.must('job', plan.original_job_id); original.recovery_job_ids.push(job.id); this.put('job', original.id, original) }
      this.event(job, 'queued', '已接受模擬任務，不等於完成；fence 已持久化')
      this.audit(actor.id, 'job_submit', job.id, key)
      return job
    })
  }
  artifact(job, kind, payload) {
    const artifact = { id: id('artifact'), job_id: job.id, node_id: job.node_id, plan_digest: job.plan_digest, kind, payload, digest: digest(payload), created_at: this.time(), simulated: true }
    this.put('artifact', artifact.id, artifact)
    return artifact
  }
  finish(job, state, reason = null, release = true) {
    job.state = state; job.outcome = state === 'succeeded' ? 'succeeded' : state === 'failed' ? 'failed' : 'unknown'; job.original_result = job.outcome; job.reason = reason
    job.fence = release ? 'released' : 'quarantined'; job.updated_at = this.time()
    if (release) this.db.prepare('DELETE FROM fences WHERE job_id=?').run(job.id)
    this.put('job', job.id, job); this.event(job, state, reason ?? '模擬必要步驟完成')
    if (reason) this.alert(job, reason === 'ERASE_EVIDENCE_INCOMPLETE' ? 'AL-04' : reason === 'BOOT_FAILED_AFTER_WRITE' ? 'AL-10' : 'SIM-FAILURE', reason)
  }
  effect(node, job, step) {
    const plan = this.must('plan', job.plan_id)
    const acceptanceProfile = this.profileContent(plan.refs.profiles?.acceptance, 'acceptance')
    const templates = Object.fromEntries(plan.refs.templates.map(ref => [ref.kind, this.must('template', ref.id).content]))
    switch (step.name) {
      case 'verify_management': node.provision = 'manageable'; break
      case 'recovery_management': node.provision = 'manageable'; node.recovery_evidence = null; break
      case 'collect_inventory': node.inventory = { collected_at: this.time(), generation: node.generation, node_revision: node.revision, disk_ids: Array.from({ length: 6 }, (_, i) => 'sim-disk-' + (i + 1)), qualification: 'simulator-only', digest: digest({ node: node.id, generation: node.generation, disks: 6 }) }; break
      case 'delete_raid': node.raid = null; node.erase_proof = null; node.recovery_evidence = null; node.write_completed = false; node.workload_ready = false; node.readiness = 'not_assessed'; node.checks = []; break
      case 'collect_erase_proof': node.erase_proof = { generation: node.generation, completed: 6, job_id: job.id, node_revision: node.revision }; this.artifact(job, 'erase', node.erase_proof); break
      case 'create_raid': node.raid = { layout: 'sim-' + templates.raid.root_level.toUpperCase() + '+' + templates.raid.data_level.toUpperCase() + '+EFI' + (templates.raid.efi_mib / 1024) + 'GiB', sync: job.fault === 'raid-pending' ? 'pending' : 'completed' }; break
      case 'provide': node.provision = 'available'; break
      case 'attach_simulated_vif': node.vif = true; break
      case 'write_image':
        node.write_completed = true; node.generation++; node.erase_proof = null; node.readiness = 'not_assessed'; node.workload_ready = false; node.checks = []
        node.recipe = { image_id: plan.refs.image.id, image_digest: plan.refs.image.digest, hostname: templates.configdrive.hostname, write_job_id: job.id, plan_digest: plan.digest, generation: node.generation }
        this.artifact(job, 'simulated-write', node.recipe)
        break
      case 'boot_instance': node.power = 'on'; node.provision = 'active'; break
      case 'undeploy': node.provision = 'available'; node.write_completed = false; node.vif = false; node.workload_ready = false; node.readiness = 'not_assessed'; node.checks = []; break
      case 'power_on': node.power = 'on'; break
      case 'graceful_shutdown': case 'force_power': case 'drain_and_graceful_shutdown': node.power = 'off'; node.workload_ready = false; node.readiness = 'not_assessed'; break
      case 'maintenance_set': node.maintenance = true; node.workload_ready = false; node.readiness = 'not_assessed'; break
      case 'maintenance_clear': node.maintenance = false; break
      case 'graceful_restart': node.power = 'on'; node.workload_ready = false; node.readiness = 'validating'; node.checks = []; break
      case 'collect_fixed_ax_checks': case 'acceptance': {
        const selectedFault = acceptanceFault(plan.fault)
        const checks = acceptanceProfile.mandatory_checks.map(check_id => {
          const waiting = check_id === 'AX-08' && node.raid?.sync !== 'completed'
          let result = 'pass', reason_code = null
          // Existing observed failures and missing storage evidence take priority over an injected case.
          if (check_id === 'AX-02' && (node.recipe?.image_id !== plan.refs.image.id || node.recipe?.image_digest !== plan.refs.image.digest || node.recipe?.generation !== node.generation)) {
            result = 'fail'; reason_code = 'IMAGE_RECIPE_MISMATCH'
          } else if (check_id === 'AX-05' && node.recipe?.hostname !== templates.configdrive.hostname) {
            result = 'fail'; reason_code = 'HOST_ACCESS_MISMATCH'
          } else if (waiting) {
            result = 'unknown'; reason_code = 'STORAGE_SYNC_PENDING'
          } else if ((plan.fault === 'acceptance-failed' && check_id === 'AX-04') || (selectedFault?.check_id === check_id && selectedFault.result === 'fail')) {
            result = 'fail'; reason_code = 'ACCEPTANCE_CHECK_FAILED'
          } else if (selectedFault?.check_id === check_id && selectedFault.result === 'unknown') {
            result = 'unknown'; reason_code = 'ACCEPTANCE_CHECK_UNKNOWN'
          }
          return { check_id, label: acceptanceChecks.find(check => check.check_id === check_id).label, required: true, result, waiting, reason_code,
            deployment_generation: node.generation, received_at_utc: this.time(), source: 'simulator-frozen-profile',
            template_digest: plan.refs.templates.find(ref => ref.kind === 'acceptance').digest, profile_id: plan.refs.profiles.acceptance.id, profile_digest: plan.refs.profiles.acceptance.digest }
        })
        // Power acknowledgement alone never repairs deploy-failed or marks ready.
        // The fixed local collector may observe boot only during a NEW approved acceptance,
        // correlated to a completed recovery and the original write at the current generation.
        if (node.provision === 'deploy failed' && node.power === 'on' && !node.maintenance && node.write_completed && checks.every(c => c.result === 'pass')) {
          const original = node.recipe?.write_job_id ? this.get('job', node.recipe.write_job_id) : null
          const recovery = original?.state === 'failed' && original.reason === 'BOOT_FAILED_AFTER_WRITE' && original.fence === 'released' &&
            original.node_id === node.id && original.steps.length === 3 &&
            original.steps.find(s => s.name === 'write_image')?.status === 'succeeded' && original.steps.find(s => s.name === 'boot_instance')?.status === 'failed' &&
            original.steps.every(s => s.completed_at && s.submission_count === 1 && s.intent !== 'outcome_unknown') &&
            this.details(original.id).artifacts.some(a => a.kind === 'boot-after-write' && a.node_id === node.id && a.plan_digest === original.plan_digest &&
              a.digest === digest(a.payload) && a.payload.boot === 'failed' && a.payload.generation === node.generation && a.payload.hardware_idle === true && a.payload.sender_stopped === true) &&
            node.recipe.plan_digest === original.plan_digest && node.recipe.generation === node.generation
            ? this.all('job').find(r => {
              const p = this.must('plan', r.plan_id)
              return r.operation === 'power_on' && r.original_job_id === original.id && r.node_id === node.id &&
                original.recovery_job_ids.includes(r.id) && r.state === 'succeeded' && r.fence === 'released' &&
                r.plan_digest === p.digest && p.original_job_id === original.id && p.generation === node.generation &&
                digest(p.refs) === digest(plan.refs) && r.steps.length === 1 && r.steps[0].name === 'power_on' &&
                r.steps.every(s => s.status === 'succeeded' && s.completed_at && s.submission_count === 1 && s.intent !== 'outcome_unknown')
            }) : null
          if (recovery) {
            this.artifact(job, 'boot-recovery-observation', { original_job_id: original.id, recovery_job_id: recovery.id,
              acceptance_job_id: job.id, generation: node.generation, recipe_plan_digest: node.recipe.plan_digest,
              source: 'fixed-simulator-post-recovery-collector', boot: 'observed' })
            node.provision = 'active'
          }
        }
        node.checks = checks; node.workload_ready = node.provision === 'active' && node.power === 'on' && !node.maintenance && checks.every(c => c.result === 'pass')
        node.readiness = node.workload_ready ? 'passed' : checks.some(c => c.result === 'fail') ? 'failed' : 'validating'
        this.artifact(job, 'acceptance', { generation: node.generation, fault: plan.fault, checks, profile: plan.refs.profiles.acceptance, trust: 'simulated-only-no-SSH' })
        if (!node.workload_ready) return checks.some(c => c.result === 'fail') ? 'OS_ACCEPTANCE_FAILED' : checks.some(c => c.reason_code === 'STORAGE_SYNC_PENDING') ? 'STORAGE_SYNC_PENDING' : 'OS_ACCEPTANCE_UNKNOWN'
        break
      }
    }
    return null
  }
  advance(actorName, jobId) {
    const actor = requireRole(actorName, 'operator')
    return this.tx(() => {
      const job = this.must('job', jobId), node = this.must('node', job.node_id)
      if (!['queued', 'running'].includes(job.state)) throw new DomainError('STATE_NOT_ALLOWED', 409)
      if (this.owner(node) !== job.id) throw new DomainError('FENCE_MISSING', 409)
      const plan = this.must('plan', job.plan_id)
      let timeout
      try { timeout = this.profileContent(plan.refs.profiles?.timeout, 'timeout'); this.profileContent(plan.refs.profiles?.acceptance, 'acceptance'); this.validateFrozenPlan(plan) }
      catch (error) {
        if (!(error instanceof DomainError)) throw error
        if (job.steps.every(s => s.submission_count === 0)) this.finish(job, 'blocked', error.code)
        else { job.state = 'reconciling'; job.fence = 'quarantined'; job.reason = error.code; this.put('job', job.id, job); this.event(job, 'profile_blocked', error.code) }
        return job
      }
      if (job.state === 'queued') {
        try { this.validatePlan(this.must('plan', job.plan_id)) }
        catch (error) { if (!(error instanceof DomainError)) throw error; this.finish(job, 'blocked', error.code); return job }
        job.state = 'running'; this.event(job, 'preflight', '重新驗證 frozen plan／approved refs；全部是模擬 gate')
      }
      const step = job.steps[job.index]
      if (!step) throw new DomainError('STATE_NOT_ALLOWED')
      if (step.status === 'running') {
        let completionObserved = false
        if (!Number.isFinite(Date.parse(step.deadline)) || !Number.isFinite(Date.parse(step.started_at)) || Date.parse(step.started_at) > this.wallNow() || Date.parse(step.deadline) !== Date.parse(step.started_at) + timeout.step_timeout_ms) {
          step.status = 'unknown'; step.intent = 'outcome_unknown'; job.state = 'reconciling'; job.fence = 'quarantined'; job.reason = 'CLOCK_UNCERTAIN'
          this.runtime.clock_uncertain = true; this.put('meta', 'runtime', this.runtime)
          this.alert(job, 'AL-05', job.reason); this.event(job, 'clock_uncertain', '時間證據無效，禁止重送／放行')
        } else if (Date.parse(step.deadline) <= this.wallNow()) {
          step.status = 'unknown'; step.intent = 'outcome_unknown'; job.state = 'reconciling'; job.fence = 'quarantined'; job.reason = 'DEADLINE_EXCEEDED'
          this.alert(job, 'AL-05', job.reason); this.event(job, 'timeout', '持久 deadline 到期，不推定硬體停止，不重送')
        } else if (job.fault === 'partial-erase' && step.name === 'erase_disk_6') {
          completionObserved = true
          step.status = 'failed'; step.completed_at = this.time(); node.provision = 'clean failed'; node.readiness = 'blocked'
          this.artifact(job, 'partial-erase', { completed: 5, required: 6, generation: node.generation })
          this.finish(job, 'failed', 'ERASE_EVIDENCE_INCOMPLETE', false)
        } else if (job.fault === 'boot-failed' && step.name === 'boot_instance') {
          completionObserved = true
          step.status = 'failed'; step.completed_at = this.time(); node.provision = 'deploy failed'; node.power = 'off'; node.readiness = 'blocked'
          this.artifact(job, 'boot-after-write', { write_completed: node.write_completed, generation: node.generation, boot: 'failed', hardware_idle: true, sender_stopped: true, simulated: true })
          this.finish(job, 'failed', 'BOOT_FAILED_AFTER_WRITE')
        } else if (job.fault === 'inspect-failed' && step.name === 'collect_inventory') {
          completionObserved = true; step.status = 'failed'; step.completed_at = this.time()
          node.provision = 'inspect failed'; node.readiness = 'blocked'
          node.recovery_evidence = { job_id: job.id, generation: node.generation, hardware_idle: true, sender_stopped: true, source: 'fixed-simulator-terminal-report' }
          this.artifact(job, 'inspection-failure', node.recovery_evidence)
          this.finish(job, 'failed', 'INSPECTION_FAILED')
        } else {
          completionObserved = true
          step.status = 'succeeded'; step.completed_at = this.time()
          const reason = this.effect(node, job, step)
          this.event(job, 'step_completed', step.name + ' 完成（模擬）'); this.artifact(job, 'step-result', { step: step.name, status: step.status, generation: node.generation })
          job.index++
          if (reason) this.finish(job, 'failed', reason)
          else if (job.index === job.steps.length) this.finish(job, 'succeeded')
          else if (job.stop_after_current_step) {
            for (const remaining of job.steps.slice(job.index)) { remaining.status = 'skipped'; remaining.reason = 'skipped_by_request' }
            this.finish(job, 'cancelled', 'STOP_AFTER_CURRENT_STEP')
          }
        }
        if (completionObserved) this.saveNode(node)
      } else {
        // One logical step can claim submission once, no reset/retry path.
        if (step.submission_count !== 0) throw new DomainError('DUPLICATE_SUBMISSION', 409)
        step.submission_count = 1; step.intent = 'sending'; step.status = 'running'; step.started_at = this.time(); step.deadline = new Date(this.wallNow() + timeout.step_timeout_ms).toISOString()
        this.event(job, 'intent_sending', step.name + ' 提交意圖已保存；僅離線模擬')
        if (job.fault === 'unknown-submit') {
          step.status = 'unknown'; step.intent = 'outcome_unknown'; job.state = 'reconciling'; job.fence = 'quarantined'; job.reason = 'SUBMISSION_OUTCOME_UNKNOWN'
          this.alert(job, 'AL-01', job.reason); this.event(job, 'outcome_unknown', '注入回應遺失：禁止自動重送／釋放 fence')
        } else step.intent = 'acknowledged'
      }
      job.updated_at = this.time(); this.put('job', job.id, job); this.audit(actor.id, 'simulator_advance', job.id)
      return job
    })
  }
  stop(actorName, jobId) {
    const actor = requireRole(actorName, 'operator')
    return this.tx(() => {
      const job = this.must('job', jobId)
      if (terminal.includes(job.state)) throw new DomainError('STATE_NOT_ALLOWED', 409)
      job.stop_after_current_step = true
      if (job.state === 'queued' || (job.state === 'running' && job.steps[job.index]?.status === 'not_started')) {
        for (const step of job.steps.slice(job.index)) { step.status = 'skipped'; step.reason = 'skipped_by_request' }
        this.finish(job, 'cancelled', 'STOP_BEFORE_NEXT_SUBMISSION')
      } else { this.put('job', job.id, job); this.event(job, 'stop_requested', '只停未提交後續；不取消當前 step、不重送未知 intent') }
      this.audit(actor.id, 'stop_after_current_step', job.id)
      return job
    })
  }
  reconcile(actorName, jobId) {
    const actor = requireRole(actorName, 'operator')
    return this.tx(() => {
      const job = this.must('job', jobId)
      if (!['reconciling', 'awaiting_operator'].includes(job.state)) throw new DomainError('STATE_NOT_ALLOWED', 409)
      // Without a trustworthy post-restart/unknown outcome simulator report, fail closed.
      job.state = 'awaiting_operator'; job.fence = 'quarantined'
      this.put('job', job.id, job); this.event(job, 'reconcile_unknown', '模擬觀察仍不足；保留隔離，不把人按確認當停止證據')
      this.audit(actor.id, 'readonly_reconcile', job.id)
      return job
    })
  }
  recoverPlan(actorName, jobId, input) {
    const original = this.must('job', jobId)
    if (original.state !== 'failed' || original.reason !== 'BOOT_FAILED_AFTER_WRITE') throw new DomainError('RECOVERY_EVIDENCE_REQUIRED')
    shape(input, ['fault', 'image_id', 'template_ids', 'timeout_profile_id', 'acceptance_profile_id'], ['fault', 'image_id', 'template_ids'])
    return this.plan(actorName, { ...input, node_id: original.node_id, operation: 'power_on', original_job_id: jobId })
  }
  runCrashExperiment(actorName, input) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['case_id'], ['case_id'])
    getCrashCase(input.case_id); this.guardClock()
    // No main-platform transaction across the independent mock sender/observer model.
    const report = runCrashCase(input.case_id)
    return this.tx(() => {
      const record = { ...report, created_at: this.time() }
      // Separate diagnostic namespace: never an artifact/job/FenceRelease for a workbench machine.
      this.put('crash_run', record.id, record); this.audit(actor.id, 'isolated_crash_lab', record.id, record.case_id)
      return record
    })
  }
  dashboard() {
    return { mode: 'OFFLINE_SIMULATOR_ONLY', runtime: this.runtimeStatus(), profiles: this.all('profile'), acceptance_checks: acceptanceChecks, acceptance_scenarios: acceptanceScenarios, nodes: this.all('node'), images: this.all('image'), templates: this.templates(), drafts: this.all('draft'), plans: this.all('plan'), approvals: this.all('approval'), jobs: this.all('job'), alerts: this.all('alert'), audit: this.auditList(), operations: Object.entries(operations).map(([operation, p]) => ({ operation, label: p.label })), templateDefaults, faults }
  }
  details(jobId) {
    const job = this.must('job', jobId)
    return { job, events: this.eventList(jobId), artifacts: this.all('artifact').filter(a => a.job_id === jobId) }
  }
}
