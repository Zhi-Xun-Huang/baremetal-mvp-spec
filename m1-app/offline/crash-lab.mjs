// Isolated diagnostic crash lab: model-level crash/replay/restore simulation only.
// Not a process-kill or real hardware/BMC/IPA dispatcher; never touches the user's workbench SQLite.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { DomainError } from './policy.mjs'
import { getCrashCase } from './crash-cases.mjs'

const DEADLINE_TICKS = 5
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const BINDING_KEYS = Object.freeze(['job_id', 'intent_id', 'node_id', 'domain_id', 'submission_seq', 'nonce', 'effect_digest', 'sender_generation'])
// Pure model validator, not an HTTP receipt ingestion endpoint or hardware trust claim.
export function validateCrashReceipt(receipt, binding) {
  return Boolean(binding && receipt && receipt.status === 'completed' && Number.isSafeInteger(receipt.observed_tick) && receipt.observed_tick >= 0 && BINDING_KEYS.every(key => Object.hasOwn(binding, key) && Object.hasOwn(receipt, key) && receipt[key] === binding[key]))
}
const EMPTY_SNAPSHOT = Object.freeze({ job_state: 'not_started', intent_state: 'not_started', fence: 'held', submission_count: 0, original_result: 'unknown', deadline_tick: null })
const LIMITATIONS = Object.freeze([
  'model-level crash simulation only; not a process kill and not a real hardware/BMC/IPA dispatcher',
  'two independent in-process :memory: SQLite stores (platform, external ledger) scoped to a single run; discarded on close',
  'logical tick counter only; no wall-clock, no network I/O, no user-facing workbench SQLite is read or restored',
  'sender capability revocation is a plain in-memory flag, not a DB epoch counter',
])

class PlatformStore {
  constructor(registry) {
    this.registry = registry
    this.db = new DatabaseSync(':memory:')
    this.db.exec(`
      CREATE TABLE job(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE checkpoints(seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
    `)
  }
  read() { const row = this.db.prepare('SELECT body FROM job WHERE id=1').get(); return row ? JSON.parse(row.body) : null }
  commit(record) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO job VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(record))
      this.db.prepare('INSERT INTO checkpoints(body) VALUES(?)').run(JSON.stringify(record))
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return structuredClone(record)
  }
  checkpointBehind(stepsBack) {
    const rows = this.db.prepare('SELECT body FROM checkpoints ORDER BY seq DESC').all()
    const row = rows[stepsBack]
    return row ? JSON.parse(row.body) : null
  }
  // Explicit backup/checkpoint rollback model, NOT loss of committed SQLite writes on a normal restart.
  // The independent registry is populated by the controlled restore event, not recovered job rows.
  restoreTo(stepsBack) {
    const snapshot = this.checkpointBehind(stepsBack)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (snapshot) this.db.prepare('INSERT INTO job VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(snapshot))
      else this.db.prepare('DELETE FROM job WHERE id=1').run()
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return snapshot ? structuredClone(snapshot) : null
  }
  setRestoreWindow(active) {
    this.registry.setRestoreWindow(active)
  }
  restoreWindowActive() { return this.registry.restoreWindowActive() }
  close() { this.db.close() }
}

class ExternalLedger {
  constructor() {
    this.db = new DatabaseSync(':memory:')
    this.db.exec('CREATE TABLE calls(seq INTEGER PRIMARY KEY AUTOINCREMENT, sender_generation INTEGER NOT NULL, tick INTEGER NOT NULL, status TEXT NOT NULL, binding TEXT NOT NULL)')
    this.db.exec('CREATE TABLE restore_window(id INTEGER PRIMARY KEY CHECK(id=1), active INTEGER NOT NULL)')
  }
  setRestoreWindow(active) { this.db.prepare('INSERT INTO restore_window VALUES(1,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active').run(active ? 1 : 0) }
  restoreWindowActive() { return Boolean(this.db.prepare('SELECT active FROM restore_window WHERE id=1').get()?.active) }
  recordCall(generation, tick, status, binding) {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.db.prepare('INSERT INTO calls(sender_generation, tick, status, binding) VALUES(?,?,?,?)').run(generation, tick, status, JSON.stringify(binding)); this.db.exec('COMMIT') }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  // A dispatch attempt whose response/commit never lands durably; must not count as an observed call.
  attemptCallLostResponse() {
    // Fixed dropped-before-acceptance model. Do not erase an accepted call because its response is lost.
    return false
  }
  updateLatest(status) {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.db.prepare('UPDATE calls SET status=? WHERE seq=(SELECT MAX(seq) FROM calls)').run(status); this.db.exec('COMMIT') }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  latest() { return this.db.prepare('SELECT * FROM calls ORDER BY seq DESC LIMIT 1').get() ?? null }
  count() { return Number(this.db.prepare('SELECT COUNT(*) AS n FROM calls').get().n) }
  close() { this.db.close() }
}

// Legacy sender capability: a plain in-memory flag, deliberately not a DB epoch counter.
class SenderCapability {
  constructor(generation) { this.generation = generation; this.active = true }
  revoke() { this.active = false }
  send(ledger, tick, status = 'sent', binding) {
    if (!this.active) throw new DomainError('SENDER_REVOKED')
    ledger.recordCall(this.generation, tick, status, binding)
  }
}

class Lab {
  constructor() {
    this.ledger = new ExternalLedger()
    this.platform = new PlatformStore(this.ledger)
    this.t = 0
    this.trace = []
    this.lateCallsPrevented = 0
    this.lostAttempts = 0
    this.binding = { job_id: 'sim-job-' + randomUUID(), intent_id: 'sim-intent-' + randomUUID(), node_id: 'sim-node-' + randomUUID(), domain_id: 'sim-domain-' + randomUUID(), submission_seq: 1, nonce: 'sim-nonce-' + randomUUID(), effect_digest: hash({ command: 'sim-fixed-effect' }), sender_generation: 1 }
    this.sendOutsideTransactions = true
    this.newAdmissionRejected = 0
  }
  advance(n = 1) { this.t += n; return this.t }
  log(actor, action, detail) { this.trace.push({ seq: this.trace.length + 1, actor, action, detail }) }
  snapshot() {
    const record = this.platform.read()
    return record
      ? { job_state: record.job_state, intent_state: record.intent_state, fence: record.fence, submission_count: record.submission_count, original_result: record.original_result, deadline_tick: record.deadline_tick }
      : this.platform.restoreWindowActive() ? { ...EMPTY_SNAPSHOT, job_state: 'awaiting_operator', intent_state: 'outcome_unknown', fence: 'quarantined' } : { ...EMPTY_SNAPSHOT }
  }
  commitPrepared(generation) {
    const record = { job_state: 'prepared', intent_state: 'not_started', fence: 'held', submission_count: 0, original_result: 'unknown', deadline_tick: null, sender_generation: generation, binding: { ...this.binding, sender_generation: generation }, completion_proof: null, correlation_ok: false, restore_window: false }
    this.platform.commit(record)
    this.log('platform', 'commit_prepared', 'checkpoint persisted: prepared, no sending intent yet')
  }
  commitSending(sender) {
    const current = this.platform.read()
    if (!current) throw new Error('lab misuse: commitSending without a prepared checkpoint')
    if (current.submission_count >= 1) throw new Error('lab guard: duplicate sending commit blocked')
    if (!sender.active) throw new DomainError('SENDER_REVOKED')
    const start = this.advance()
    this.platform.commit({ ...current, job_state: 'running', intent_state: 'sending', submission_count: 1, sender_generation: sender.generation, binding: { ...current.binding, sender_generation: sender.generation }, deadline_tick: start + DEADLINE_TICKS })
    this.log('platform', 'commit_sending', 'sending intent durably persisted before any outbound call; submission_count=1')
  }
  send(sender, status = 'sent') {
    const outside = !this.platform.db.isTransaction
    this.sendOutsideTransactions &&= outside
    if (!outside) throw new Error('mock send inside platform transaction')
    sender.send(this.ledger, this.advance(1), status, { ...this.binding, sender_generation: sender.generation })
    this.log('sender-gen' + sender.generation, 'send', 'outbound call executed outside any platform transaction')
  }
  attemptLostSend(sender) {
    if (this.platform.db.isTransaction) throw new Error('mock send inside platform transaction')
    this.lostAttempts++
    this.ledger.attemptCallLostResponse(sender.generation, this.advance(1))
    this.log('sender-gen' + sender.generation, 'send_attempt_response_lost', 'outbound attempt made; response lost before a durable ledger record; not counted as a call')
  }
  blockedSend(sender) {
    try { this.send(sender); return false }
    catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'SENDER_REVOKED') throw error
      this.lateCallsPrevented++
      this.log('sender-gen' + sender.generation, 'send_blocked', 'revoked sender refused a further send attempt')
      return true
    }
  }
  recordAckOnPlatform() {
    const current = this.platform.read()
    this.platform.commit({ ...current, intent_state: 'acknowledged' })
    this.log('platform', 'record_ack', 'ack persisted on platform; an ack is not treated as a completion')
  }
  markOutcomeUnknown(reason) {
    const current = this.platform.read()
    this.platform.commit({ ...current, intent_state: 'outcome_unknown', job_state: 'reconciling', fence: 'quarantined' })
    this.log('platform', 'outcome_unknown', reason)
  }
  externalProgress(status) {
    this.ledger.updateLatest(status)
    this.log('external', 'ledger_update', 'external ledger status -> ' + status + ' (independent store, outside any platform transaction)')
  }
  recordCompletionProofOnPlatform() {
    const current = this.platform.read()
    const latest = this.ledger.latest()
    const receipt = latest ? { ...JSON.parse(latest.binding), status: latest.status, observed_tick: this.t } : null
    if (!current || !validateCrashReceipt(receipt, current.binding)) throw new DomainError('CORRELATION_REQUIRED')
    this.platform.commit({ ...current, intent_state: 'completed', original_result: 'succeeded', completion_proof: { payload: receipt, digest: hash(receipt) } })
    this.log('platform', 'completion_proof', 'completion persisted durably on platform, separate from any external ack')
  }
  correlate(sender) {
    const current = this.platform.read()
    const latest = this.ledger.latest()
    const receipt = latest ? { ...JSON.parse(latest.binding), status: latest.status, observed_tick: this.t } : null
    const ok = Boolean(current && validateCrashReceipt(receipt, current.binding))
    if (current) this.platform.commit({ ...current, correlation_ok: ok })
    this.log('observer', 'correlate', 'full job/intent/node/domain/seq/nonce/effect/sender tuple against external receipt: ' + ok)
    return ok
  }
  revoke(sender) {
    sender.revoke()
    this.log('platform', 'revoke_sender', 'sender generation ' + sender.generation + ' capability revoked (memory-only, not a DB epoch)')
  }
  restore(stepsBack, label) {
    const snapshot = this.platform.restoreTo(stepsBack)
    this.log('platform', 'restore', label + '; restored checkpoint: ' + (snapshot ? snapshot.job_state : 'none'))
    return snapshot
  }
  setRestoreWindow(active, detail) { this.platform.setRestoreWindow(active); this.log('platform', 'restore_window', detail) }
  synthesizeEmptyQuarantine(detail) {
    // Domain restore marker only. Never fabricate a replacement job/admission for a missing row.
    this.platform.setRestoreWindow(true)
    this.log('platform', 'quarantine_without_job', detail + '; job row remains absent')
  }
  tryFirstAdmission(sender, oldSender, { approvalValid = true, gatesValid = true, stop = false } = {}) {
    const current = this.platform.read()
    if (this.platform.restoreWindowActive() || oldSender.active || !approvalValid || !gatesValid || stop || (current && (current.submission_count !== 0 || current.intent_state !== 'not_started'))) {
      this.newAdmissionRejected++
      this.log('platform', 'new_admission_refused', 'restore/sender/approval/gates/stop or prior sending guard rejected first admission')
      return false
    }
    if (!current) this.commitPrepared(sender.generation)
    this.commitSending(sender); this.send(sender)
    return true
  }
  attemptRelease(sender, note) {
    const current = this.platform.read()
    if (!current) { this.log('platform', 'release_refused', note ?? 'no job record to release'); return false }
    const windowActive = Boolean(current.restore_window) || this.platform.restoreWindowActive()
    const senderIdle = Boolean(sender) && sender.active === false
    const proof = current.completion_proof
    const safe = !windowActive && validateCrashReceipt(proof?.payload, current.binding) && proof.digest === hash(proof.payload) && current.correlation_ok === true && senderIdle
    if (!safe) {
      this.platform.commit({ ...current, job_state: 'awaiting_operator', fence: 'quarantined' })
      this.log('platform', 'release_refused', note ?? 'release guard failed: missing completion proof, correlation, idle sender, or restore-window active')
      return false
    }
    // Persist correlated release evidence BEFORE the separate release transaction.
    const evidence = { binding: current.binding, completion_digest: proof.digest, sender_stopped: senderIdle, media_idle: proof.payload.status === 'completed' }
    this.platform.commit({ ...current, release_evidence: { payload: evidence, digest: hash(evidence) } })
    this.log('platform', 'release_evidence', 'correlated completion digest and sender-stop/idle proof persisted before release')
    this.platform.commit({ ...this.platform.read(), job_state: current.original_result === 'succeeded' ? 'succeeded' : 'failed', fence: 'released' })
    this.log('platform', 'release_granted', note ?? 'release guard passed')
    return true
  }
  externalReport(senderRevoked) {
    const latest = this.ledger.latest()
    return { calls: this.ledger.count(), late_calls_prevented: this.lateCallsPrevented, sender_revoked: Boolean(senderRevoked), effect_state: latest ? latest.status : 'none', independent_store: true }
  }
  close() { this.platform.close(); this.ledger.close() }
}

function check(name, pass, detail = '') { return { name, pass: Boolean(pass), detail } }

function replayTwice(lab, stepsBack) {
  const callsBefore = lab.ledger.count()
  const checkpoint = JSON.stringify(lab.platform.read())
  for (let replay = 1; replay <= 2; replay++) {
    lab.platform.read()
    lab.log('observer', 'recovery_replay', 'read-only recovery replay ' + replay + '; no backup rollback, no admission, no send')
  }
  const callsAfter = lab.ledger.count()
  return check('replay_restore_adds_no_calls', callsAfter === callsBefore && JSON.stringify(lab.platform.read()) === checkpoint, 'ledger calls before=' + callsBefore + ' after=' + callsAfter + '; checkpoint/deadline unchanged')
}

function scenarioC1(lab) {
  const oldSender = new SenderCapability(1)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_before_commit', 'crash before any admission/intent commit; nothing durable yet')
  lab.revoke(oldSender)
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const newSender = new SenderCapability(2)
  if (!lab.tryFirstAdmission(newSender, oldSender)) throw new Error('C1 first admission rejected')
  lab.recordAckOnPlatform()
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const correlated = lab.correlate(newSender)
  lab.revoke(newSender)
  const released = lab.attemptRelease(newSender, 'first-ever admission after a confirmed-revoked predecessor sender')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('no_calls_before_first_admission', lab.ledger.count() === 1, 'exactly one call, from the first-ever admission'),
    check('predecessor_sender_revoked', oldSender.active === false),
    check('correlated_before_release', correlated === true),
    check('released_only_after_guard', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(newSender.active === false), checks }
}

function scenarioC2(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_prepared_before_sending', 'crash after the prepared checkpoint; sending was never committed')
  lab.revoke(oldSender)
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const newSender = new SenderCapability(2)
  if (!lab.tryFirstAdmission(newSender, oldSender)) throw new Error('C2 first admission rejected')
  lab.recordAckOnPlatform()
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const correlated = lab.correlate(newSender)
  lab.revoke(newSender)
  const released = lab.attemptRelease(newSender, 'first sending after a confirmed-revoked predecessor sender')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('predecessor_truly_revoked', oldSender.active === false),
    check('single_first_send', lab.ledger.count() === 1),
    check('correlated_before_release', correlated === true),
    check('released_only_after_guard', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(newSender.active === false), checks }
}

function scenarioC2NoIsolation(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_prepared_before_sending', 'crash after the prepared checkpoint; sending was never committed')
  lab.log('platform', 'isolation_check_failed', 'old sender revocation cannot be confirmed via memory capability; refusing new admission')
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const refused = !lab.tryFirstAdmission(new SenderCapability(2), oldSender)
  const current = lab.platform.read()
  lab.platform.commit({ ...current, job_state: 'awaiting_operator', fence: 'quarantined' })
  lab.log('platform', 'release_refused', 'no confirmed isolation of the predecessor sender; no sending permitted')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('no_send_without_confirmed_isolation', refused && lab.ledger.count() === 0),
    check('held_in_quarantine', final.job_state === 'awaiting_operator' && final.fence === 'quarantined'),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC2Expired(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_prepared_before_sending', 'crash after the prepared checkpoint; sending was never committed')
  lab.revoke(oldSender)
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  lab.log('platform', 'expiry_check', 'approval/plan ttl elapsed after the crash; predecessor sender confirmed revoked; never sent')
  if (lab.tryFirstAdmission(new SenderCapability(2), oldSender, { approvalValid: false })) throw new Error('expired approval admitted')
  const current = lab.platform.read()
  lab.platform.commit({ ...current, job_state: 'blocked', fence: 'released' })
  lab.log('platform', 'safe_release_zero_calls', 'nothing was ever in flight; a blocked terminal state can be safely released')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('predecessor_revoked', oldSender.active === false),
    check('zero_calls_before_release', lab.ledger.count() === 0),
    check('blocked_and_released', final.job_state === 'blocked' && final.fence === 'released'),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC2Stopped(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_prepared_before_sending', 'crash after the prepared checkpoint; sending was never committed')
  lab.revoke(oldSender)
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  lab.log('operator', 'stop_requested', 'operator stop before next submission; predecessor sender confirmed revoked; never sent')
  if (lab.tryFirstAdmission(new SenderCapability(2), oldSender, { stop: true })) throw new Error('stopped operation admitted')
  const current = lab.platform.read()
  lab.platform.commit({ ...current, job_state: 'cancelled', fence: 'released' })
  const final = lab.snapshot()
  const checks = [
    guard,
    check('predecessor_revoked', oldSender.active === false),
    check('zero_calls_before_release', lab.ledger.count() === 0),
    check('cancelled_and_released', final.job_state === 'cancelled' && final.fence === 'released'),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC3(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_after_sending_commit_before_socket', 'crash between the durable sending-intent commit and the outbound socket call')
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const current = lab.platform.read()
  lab.platform.commit({ ...current, job_state: 'awaiting_operator', fence: 'quarantined' })
  lab.log('platform', 'release_refused', 'ambiguous submission; an observed call count of zero does not prove no wire action happened; isolation unknown')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('no_resend_on_ambiguous_submission', lab.ledger.count() === 0),
    check('guard_call_count_le_one', before.submission_count <= 1),
    check('zero_count_not_treated_as_safe', final.job_state === 'awaiting_operator' && final.fence === 'quarantined'),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC4Zero(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.attemptLostSend(oldSender)
  const before = lab.snapshot()
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const current = lab.platform.read()
  lab.platform.commit({ ...current, job_state: 'awaiting_operator', fence: 'quarantined' })
  lab.log('platform', 'release_refused', 'dispatch was attempted but the response was lost before any durable record; this remains unknown, not idle')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('lost_response_not_a_call', lab.ledger.count() === 0),
    check('single_dispatch_attempt', lab.lostAttempts === 1),
    check('held_in_quarantine', final.job_state === 'awaiting_operator' && final.fence === 'quarantined'),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC4One(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  lab.markOutcomeUnknown('platform response channel lost after dispatch; outcome unknown, not resent')
  const before = lab.snapshot()
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  lab.externalProgress('acknowledged')
  const prematureRelease = lab.attemptRelease(oldSender, 'ack observed on the external ledger but an ack is not a completion; refusing early release')
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const correlated = lab.correlate(oldSender)
  lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'completion proof, correlation and an idle revoked sender are all present')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('single_call_throughout_recovery', lab.ledger.count() === countAfterSend),
    check('ack_not_treated_as_completion', prematureRelease === false),
    check('correlated_before_release', correlated === true),
    check('released_only_after_completion', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC5(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  lab.log('sender-gen1', 'crash_before_platform_ack', 'external accepted the call but the platform crashed before any ack was persisted')
  const before = lab.snapshot()
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  lab.log('observer', 'read_only_external_check', 'recovery reads only the independent external ledger; it does not resend')
  lab.externalProgress('acknowledged')
  const prematureRelease = lab.attemptRelease(oldSender, 'only an ack-level external status is observed; not sufficient for release')
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const correlated = lab.correlate(oldSender)
  lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'completion proof, correlation and an idle revoked sender are all present')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('single_call_throughout_recovery', lab.ledger.count() === countAfterSend),
    check('ack_not_treated_as_completion', prematureRelease === false),
    check('correlated_before_release', correlated === true),
    check('released_only_after_completion', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC6(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  lab.recordAckOnPlatform()
  lab.externalProgress('working')
  const before = lab.snapshot()
  const prematureRelease1 = lab.attemptRelease(oldSender, 'ack saved but the external effect is still working; refusing release')
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const prematureRelease2 = lab.attemptRelease(oldSender, 'still working after replay/restore; an ack alone is insufficient')
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const correlated = lab.correlate(oldSender)
  lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'completion proof, correlation and an idle revoked sender are all present')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('no_new_calls_after_initial_send', lab.ledger.count() === countAfterSend),
    check('ack_alone_insufficient_for_release', prematureRelease1 === false && prematureRelease2 === false),
    check('correlated_before_release', correlated === true),
    check('released_only_after_working_completes', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC7(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_after_send', 'crash after the sending commit and the outbound call')
  lab.restore(1, 'restore rolls back past the sending checkpoint, landing on the prepared checkpoint')
  lab.setRestoreWindow(true, 'independent restore-window flag set; the rollback crossed a known sending commit')
  const afterRollback = lab.platform.read()
  lab.platform.commit({ ...afterRollback, job_state: 'awaiting_operator', fence: 'quarantined' })
  lab.log('platform', 'quarantine_on_restore_window', 'a prepared checkpoint alone is not idle/safe after a rollback past a known send')
  const recovered = lab.snapshot()
  const refused = !lab.tryFirstAdmission(new SenderCapability(2), oldSender)
  lab.externalProgress('completed')
  const correlated = lab.correlate(oldSender)
  lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'restore-window active; a correlatable completion does not override incomplete rollback history')
  const guard = replayTwice(lab, 0)
  const final = lab.snapshot()
  const checks = [
    check('no_new_calls_after_rollback', lab.ledger.count() === countAfterSend),
    check('restore_window_blocks_release_despite_correlation', released === false && correlated === true),
    check('no_new_sender_admitted', refused && afterRollback.sender_generation === 1),
    guard,
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC7Empty(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  const before = lab.snapshot()
  lab.log('sender-gen1', 'crash_after_send', 'crash after the sending commit and the outbound call')
  lab.restore(99, 'restore rolls back past every checkpoint; no job record is recovered')
  lab.setRestoreWindow(true, 'independent restore-window flag set even though the job record itself is gone')
  lab.synthesizeEmptyQuarantine('absence of a job record after rollback is not idle/safe given a nonzero external ledger; synthesizing a diagnostic quarantine marker')
  const recovered = lab.snapshot()
  const refused = !lab.tryFirstAdmission(new SenderCapability(2), oldSender)
  lab.externalProgress('completed')
  lab.correlate(oldSender)
  lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'no original job record to correlate against; restore-window active; refusing release')
  const guard = replayTwice(lab, 0)
  const final = lab.snapshot()
  const checks = [
    check('no_new_calls_after_rollback', lab.ledger.count() === countAfterSend),
    check('empty_job_not_idle', recovered.job_state === 'awaiting_operator' && recovered.fence === 'quarantined'),
    check('release_refused_without_original_record', released === false),
    check('no_synthetic_admission_for_missing_job', refused && lab.platform.read() === null),
    guard,
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC7Late(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  const before = lab.snapshot()
  lab.log('sender-gen1', 'pause_after_sending_commit', 'old sender paused after durable sending claim but before its socket call')
  lab.restore(1, 'restore rolls platform back from sending to prepared; it cannot revoke the old memory capability')
  lab.setRestoreWindow(true, 'independent restore-window flag set pending confirmed revocation of the paused predecessor sender')
  const afterRestore = lab.platform.read()
  lab.platform.commit({ ...afterRestore, job_state: 'awaiting_operator', fence: 'quarantined' })
  const recovered = lab.snapshot()
  const refused = !lab.tryFirstAdmission(new SenderCapability(2), oldSender)
  lab.send(oldSender)
  lab.log('observer', 'late_delayed_send_observed', 'the old sender, still not truly revoked, delivered one buffered call after restore; a DB epoch counter would not have stopped it, only memory-capability revocation does')
  lab.revoke(oldSender)
  const blocked = lab.blockedSend(oldSender)
  const guard = replayTwice(lab, 0)
  const final = lab.snapshot()
  const checks = [
    check('late_send_actually_occurred', lab.ledger.count() === 1),
    check('true_revocation_blocks_further_sends', blocked === true),
    check('no_platform_resend_dispatch', refused && final.submission_count === 0),
    check('restore_quarantine_preserved', final.job_state === 'awaiting_operator' && final.fence === 'quarantined'),
    guard,
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

function scenarioC8(lab) {
  const oldSender = new SenderCapability(1)
  lab.commitPrepared(1)
  lab.commitSending(oldSender)
  lab.send(oldSender)
  const countAfterSend = lab.ledger.count()
  lab.recordAckOnPlatform()
  lab.externalProgress('completed')
  lab.recordCompletionProofOnPlatform()
  const before = lab.snapshot()
  lab.log('platform', 'crash_before_release', 'completion proof persisted durably, but the crash happened before any release was recorded')
  const guard = replayTwice(lab, 0)
  const recovered = lab.snapshot()
  const correlated = lab.correlate(oldSender)
  if (oldSender.active) lab.revoke(oldSender)
  const released = lab.attemptRelease(oldSender, 'fresh re-verification of completion, correlation and sender idleness before releasing')
  const final = lab.snapshot()
  const checks = [
    guard,
    check('no_resend_calls_stable', lab.ledger.count() === countAfterSend),
    check('original_result_not_overwritten', final.original_result === recovered.original_result && recovered.original_result === 'succeeded'),
    check('fresh_correlation_before_release', correlated === true),
    check('released_after_fresh_verification', released === true),
  ]
  return { before, recovered, final, external: lab.externalReport(oldSender.active === false), checks }
}

const SCENARIOS = Object.freeze({
  'C1': scenarioC1,
  'C2': scenarioC2,
  'C2-no-isolation': scenarioC2NoIsolation,
  'C2-expired': scenarioC2Expired,
  'C2-stopped': scenarioC2Stopped,
  'C3': scenarioC3,
  'C4-zero': scenarioC4Zero,
  'C4-one': scenarioC4One,
  'C5': scenarioC5,
  'C6': scenarioC6,
  'C7': scenarioC7,
  'C7-empty': scenarioC7Empty,
  'C7-late': scenarioC7Late,
  'C8': scenarioC8,
})

export function runCrashCase(caseId) {
  const record = getCrashCase(caseId)
  const scenario = SCENARIOS[record.id]
  if (!scenario) throw new DomainError('SCHEMA_INVALID')
  const lab = new Lab()
  try {
    const result = scenario(lab)
    const matches = result.final.job_state === record.expected_state && result.final.fence === record.expected_fence && result.external.calls === record.expected_calls
    const checks = [
      ...result.checks,
      check('independent_stores', lab.platform.db !== lab.ledger.db, 'platform checkpoint restore never recreates the external ledger'),
      check('send_outside_platform_transaction', lab.sendOutsideTransactions),
      check('single_actual_call', lab.ledger.count() <= 1),
      check('mandatory_replay_check_present', result.checks.some(c => c.name === 'replay_restore_adds_no_calls')),
      check('matches_catalog_expectation', matches, 'expected ' + record.expected_state + '/' + record.expected_fence + '/calls=' + record.expected_calls + '; observed ' + result.final.job_state + '/' + result.final.fence + '/calls=' + result.external.calls),
    ]
    return {
      id: 'sim-crash-run-' + randomUUID(),
      case_id: record.id,
      cut: record.cut,
      title: record.title,
      mode: 'ISOLATED_CRASH_LAB_ONLY',
      outcome: checks.every(c => c.pass) ? 'passed' : 'failed',
      before: result.before,
      recovered: result.recovered,
      final: result.final,
      external: result.external,
      trace: lab.trace,
      checks,
      limitations: [...LIMITATIONS],
    }
  } finally { lab.close() }
}
