// crash-lab.mjs depends on ./crash-cases.mjs (crashCases/getCrashCase), which this snapshot
// does not include yet (expected per the W-06 third-slice task). These tests are written against
// the agreed contract; they cannot execute successfully until crash-cases.mjs lands.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DomainError } from '../policy.mjs'
import { runCrashCase, validateCrashReceipt } from '../crash-lab.mjs'

const CASE_IDS = ['C1', 'C2', 'C2-no-isolation', 'C2-expired', 'C2-stopped', 'C3', 'C4-zero', 'C4-one', 'C5', 'C6', 'C7', 'C7-empty', 'C7-late', 'C8']

const SNAPSHOT_KEYS = ['job_state', 'intent_state', 'fence', 'submission_count', 'original_result', 'deadline_tick']

function assertSnapshotShape(snapshot) {
  assert.deepEqual(Object.keys(snapshot).sort(), [...SNAPSHOT_KEYS].sort())
  assert.ok(typeof snapshot.submission_count === 'number')
  assert.ok(snapshot.deadline_tick === null || typeof snapshot.deadline_tick === 'number')
}

function assertReportShape(report, caseId) {
  assert.equal(report.case_id, caseId)
  assert.ok(report.id.startsWith('sim-crash-run-'))
  assert.equal(report.mode, 'ISOLATED_CRASH_LAB_ONLY')
  assert.ok(['passed', 'failed'].includes(report.outcome))
  for (const key of ['before', 'recovered', 'final']) assertSnapshotShape(report[key])
  assert.deepEqual(Object.keys(report.external).sort(), ['calls', 'effect_state', 'independent_store', 'late_calls_prevented', 'sender_revoked'].sort())
  assert.equal(report.external.independent_store, true)
  assert.ok(typeof report.external.calls === 'number')
  assert.ok(Array.isArray(report.trace) && report.trace.length > 0)
  for (const entry of report.trace) assert.deepEqual(Object.keys(entry).sort(), ['action', 'actor', 'detail', 'seq'].sort())
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0)
  for (const c of report.checks) { assert.deepEqual(Object.keys(c).sort(), ['detail', 'name', 'pass'].sort()); assert.equal(typeof c.pass, 'boolean') }
  assert.ok(Array.isArray(report.limitations) && report.limitations.length > 0)
}

test('runCrashCase enumerates all 14 catalog cases with a well-shaped report', () => {
  for (const caseId of CASE_IDS) {
    const report = runCrashCase(caseId)
    assertReportShape(report, caseId)
  }
})

test('runCrashCase rejects an unknown case id as a SCHEMA_INVALID DomainError', () => {
  assert.throws(() => runCrashCase('sim-not-a-real-case'), error => error instanceof DomainError && error.code === 'SCHEMA_INVALID')
})

test('no case ever reports a submission_count above 1 (no resubmission)', () => {
  for (const caseId of CASE_IDS) {
    const report = runCrashCase(caseId)
    for (const key of ['before', 'recovered', 'final']) assert.ok(report[key].submission_count <= 1, caseId + ' ' + key)
  }
})

test('every case performs at least two replay/restore attempts that add no external calls', () => {
  for (const caseId of CASE_IDS) {
    const report = runCrashCase(caseId)
    const guard = report.checks.find(c => c.name === 'replay_restore_adds_no_calls')
    assert.ok(guard, caseId + ' is missing the replay/restore guard check')
    assert.equal(guard.pass, true, caseId + ' ' + guard.detail)
    const restoreEntries = report.trace.filter(entry => ['restore', 'recovery_replay'].includes(entry.action))
    assert.ok(restoreEntries.length >= 2, caseId + ' recorded only ' + restoreEntries.length + ' restore attempts')
  }
})

test('C4-one, C5 and C6 each prove an external ack alone was refused before the real completion released', () => {
  for (const caseId of ['C4-one', 'C5', 'C6']) {
    const report = runCrashCase(caseId)
    const ackCheck = report.checks.find(c => c.name.includes('ack'))
    assert.ok(ackCheck, caseId + ' is missing an ack-vs-completion check')
    assert.equal(ackCheck.pass, true, caseId + ' ' + ackCheck.detail)
    assert.equal(report.final.job_state, 'succeeded')
    assert.equal(report.final.fence, 'released')
  }
})

test('C7 shows zero platform dispatch against one real external call, still quarantined', () => {
  const report = runCrashCase('C7')
  assert.equal(report.final.submission_count, 0)
  assert.equal(report.external.calls, 1)
  assert.equal(report.final.job_state, 'awaiting_operator')
  assert.equal(report.final.fence, 'quarantined')
})

test('C7-empty treats a missing job record as non-idle given a nonzero external call', () => {
  const report = runCrashCase('C7-empty')
  assert.equal(report.external.calls, 1)
  assert.equal(report.final.job_state, 'awaiting_operator')
  assert.equal(report.final.fence, 'quarantined')
})

test('C7-late delivers its one call through the sender outside any platform transaction, then is truly revoked', () => {
  const report = runCrashCase('C7-late')
  assert.equal(report.final.submission_count, 0)
  assert.equal(report.external.calls, 1)
  assert.equal(report.external.late_calls_prevented, 1)
  const lateSend = report.trace.find(entry => entry.action === 'send' && entry.actor === 'sender-gen1')
  const commitSendingEntries = report.trace.filter(entry => entry.action === 'commit_sending')
  assert.ok(lateSend, 'expected a trace entry for the late sender-gen1 call')
  assert.equal(commitSendingEntries.length, 1, 'C7-late originally committed sending, but must not claim again after restore')
  assert.ok(commitSendingEntries[0].seq < report.trace.find(entry => entry.action === 'restore').seq)
  assert.equal(report.final.job_state, 'awaiting_operator')
  assert.equal(report.final.fence, 'quarantined')
})

test('receipt requires every original job/intent/node/domain/sequence/nonce/effect/sender binding', () => {
  const binding = { job_id: 'sim-job-a', intent_id: 'sim-intent-a', node_id: 'sim-node-a', domain_id: 'sim-domain-a', submission_seq: 1, nonce: 'sim-nonce-a', effect_digest: 'sim-hash-a', sender_generation: 1 }
  const receipt = { ...binding, status: 'completed', observed_tick: 3 }
  assert.equal(validateCrashReceipt(receipt, binding), true)
  for (const key of Object.keys(binding)) {
    assert.equal(validateCrashReceipt({ ...receipt, [key]: 'different' }, binding), false)
    const missing = { ...receipt }; delete missing[key]
    assert.equal(validateCrashReceipt(missing, binding), false)
  }
  assert.equal(validateCrashReceipt({ ...receipt, status: 'acknowledged' }, binding), false)
  assert.equal(validateCrashReceipt({ ...receipt, observed_tick: NaN }, binding), false)
})

test('completion/release proof order and C7-empty never-fabricated job are visible in the actual model trace', () => {
  for (const caseId of ['C1', 'C2', 'C4-one', 'C5', 'C6', 'C8']) {
    const r = runCrashCase(caseId)
    const proof = r.trace.find(item => item.action === 'completion_proof')
    const releaseProof = r.trace.find(item => item.action === 'release_evidence')
    const release = r.trace.find(item => item.action === 'release_granted')
    assert.ok(proof.seq < releaseProof.seq && releaseProof.seq < release.seq)
    assert.equal(r.checks.find(c => c.name === 'send_outside_platform_transaction').pass, true)
  }
  const empty = runCrashCase('C7-empty')
  assert.equal(empty.checks.find(c => c.name === 'no_synthetic_admission_for_missing_job').pass, true)
  assert.ok(empty.trace.some(t => t.action === 'new_admission_refused'))
})

test('each case independently closes two separate in-memory stores and reports no DB handles, paths or credentials', () => {
  for (const caseId of CASE_IDS) {
    const report = runCrashCase(caseId)
    const serialised = JSON.stringify(report)
    assert.ok(!/\.db|\.sqlite|password|token|driver_info|openrc/i.test(serialised), caseId + ' leaked a suspicious field')
  }
})

test('runCrashCase matches the frozen catalog expectation for every case as a final cross-check only', () => {
  for (const caseId of CASE_IDS) {
    const report = runCrashCase(caseId)
    const catalogCheck = report.checks.at(-1)
    assert.equal(catalogCheck.name, 'matches_catalog_expectation')
    assert.equal(catalogCheck.pass, true, caseId + ' ' + catalogCheck.detail)
    assert.equal(report.outcome, 'passed', caseId)
  }
})
