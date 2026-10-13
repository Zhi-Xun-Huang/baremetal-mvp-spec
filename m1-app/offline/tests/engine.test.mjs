import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../engine.mjs'
const node = e => e.all('node')[0]
const refs = e => ({ image_id: 'sim-image-os', template_ids: e.templates().filter(t => t.state === 'published').slice(0, 4).map(t => t.id) })
function planned(e, operation, fault = 'success', target = node(e)) {
  return e.plan('operator', { ...refs(e), node_id: target.id, operation, fault })
}
function submitted(e, plan, key = 'test-key-' + plan.id) {
  const approval = e.approve('approver', plan.id, { digest: plan.digest })
  return e.submit('operator', { plan_id: plan.id, approval_id: approval.id }, key)
}
function finish(e, operation, fault = 'success') {
  const plan = planned(e, operation, fault)
  assert.equal(plan.state, 'frozen', JSON.stringify(plan.reasons))
  let job = submitted(e, plan)
  for (let i = 0; i < 40 && ['queued', 'running'].includes(job.state); i++) job = e.advance('operator', job.id)
  return job
}
function managed(e) { finish(e, 'node_manage'); finish(e, 'inventory_inspect') }
function readyDeploy(e) {
  managed(e); finish(e, 'native_erase'); finish(e, 'inventory_inspect'); finish(e, 'raid_build'); finish(e, 'node_provide'); finish(e, 'vif_bind')
}
test('nine-stage simulation reaches basic readiness; never claims physical qualification', () => {
  const e = new Engine()
  try {
    readyDeploy(e); const deployment = finish(e, 'os_deploy')
    assert.equal(node(e).workload_ready, false)
    assert.equal(node(e).erase_proof, null)
    finish(e, 'acceptance_check')
    assert.equal(node(e).workload_ready, true)
    assert.equal(node(e).checks.length, 12)
    assert.equal(e.all('job').length, 9)
    assert.ok(e.all('job').every(j => j.steps.every(s => s.submission_count === 1)))
    assert.equal(deployment.state, 'succeeded')
    assert.equal(e.all('image')[0].bytes_verified, false)
  } finally { e.close() }
})
test('viewer cannot mutate; operator cannot approve or publish', () => {
  const e = new Engine()
  try {
    assert.throws(() => e.register('viewer', { name: 'sim-new' }), /ACCESS_DENIED/)
    const plan = planned(e, 'node_manage')
    assert.throws(() => e.approve('operator', plan.id, { digest: plan.digest }), /ACCESS_DENIED/)
    assert.throws(() => e.plan('approver', { ...refs(e), node_id: node(e).id, operation: 'node_manage', fault: 'success' }), /ACCESS_DENIED/)
  } finally { e.close() }
})
test('real identifiers, raw shell and secret template fields refused', () => {
  const e = new Engine()
  try {
    assert.throws(() => e.register('operator', { name: 'aidchulk03' }), /SYNTHETIC_TARGET_ONLY/)
    assert.throws(() => e.register('operator', { name: 'sim-ok', shell: 'touch' }), /SCHEMA_INVALID/)
    assert.throws(() => e.draft('operator', { kind: 'configdrive', content: { hostname: 'sim-host', network_profile: 'sim-isolated', password: 'not-real' } }), /SCHEMA_INVALID/)
    assert.throws(() => e.addImage('operator', { name: 'real-ubuntu', purpose: 'os' }), /SYNTHETIC_TARGET_ONLY/)
    assert.throws(() => e.plan('operator', { ...refs(e), node_id: '00000000-0000-4000-8000-000000000099', operation: 'native_erase', fault: 'success' }), /NOT_FOUND/)
  } finally { e.close() }
})
test('draft edit conflict, digest-bound publish and retired refs fail closed', () => {
  const e = new Engine()
  try {
    const content = { hostname: 'sim-custom', network_profile: 'sim-isolated' }
    const draft = e.draft('operator', { kind: 'configdrive', content, base_id: 'sim-template-configdrive-1' })
    const changed = e.editDraft('operator', draft.id, { content: { ...content, hostname: 'sim-next' }, revision: 1 })
    assert.throws(() => e.editDraft('operator', draft.id, { content, revision: 1 }), /DRAFT_CONFLICT/)
    assert.throws(() => e.publish('approver', draft.id, { digest: draft.digest }), /PLAN_CHANGED/)
    const published = e.publish('approver', draft.id, { digest: changed.digest })
    assert.equal(published.version, 2)
    assert.equal(e.must('template', 'sim-template-configdrive-1').content.hostname, 'sim-host')
    const plan = planned(e, 'node_manage')
    e.retire('approver', 'sim-template-raid-1')
    assert.throws(() => submitted(e, plan), /PLAN_CHANGED/)
  } finally { e.close() }
})
test('idempotency returns same original job and rejects changed request', () => {
  const e = new Engine()
  try {
    const plan = planned(e, 'node_manage'), approval = e.approve('approver', plan.id, { digest: plan.digest })
    const input = { plan_id: plan.id, approval_id: approval.id }
    const first = e.submit('operator', input, 'same-key-123')
    assert.equal(e.submit('operator', input, 'same-key-123').id, first.id)
    assert.throws(() => e.submit('operator', { ...input, approval_id: 'different' }, 'same-key-123'), /IDEMPOTENCY_CONFLICT/)
    assert.throws(() => e.submit('operator', input, 'other-key-123'), /APPROVAL_CONSUMED/)
    assert.equal(e.all('job').length, 1)
  } finally { e.close() }
})
test('node/domain fence blocks a concurrent plan and new job', () => {
  const e = new Engine()
  try {
    const p1 = planned(e, 'node_manage'), p2 = planned(e, 'node_manage')
    const a2 = e.approve('approver', p2.id, { digest: p2.digest })
    const j1 = submitted(e, p1)
    assert.equal(e.owner(node(e)), j1.id)
    assert.throws(() => planned(e, 'node_manage'), /NODE_BUSY/)
    assert.throws(() => e.submit('operator', { plan_id: p2.id, approval_id: a2.id }, 'second-job-123'), /NODE_BUSY/)
  } finally { e.close() }
})
test('RAID cannot follow five-of-six erase or pre-erase inventory', () => {
  const e = new Engine()
  try {
    managed(e)
    assert.ok(planned(e, 'raid_build').reasons.includes('ERASE_EVIDENCE_INCOMPLETE'))
    finish(e, 'native_erase')
    assert.ok(planned(e, 'raid_build').reasons.includes('POST_ERASE_INVENTORY_REQUIRED'))
    finish(e, 'inventory_inspect')
    assert.equal(planned(e, 'raid_build').state, 'frozen')
  } finally { e.close() }
  const partial = new Engine()
  try {
    managed(partial); const failed = finish(partial, 'native_erase', 'partial-erase')
    assert.equal(failed.state, 'failed'); assert.equal(failed.fence, 'quarantined')
    assert.equal(node(partial).erase_proof, null)
    assert.throws(() => planned(partial, 'raid_build'), /NODE_BUSY/)
    assert.ok(partial.all('artifact').some(a => a.payload.completed === 5))
  } finally { partial.close() }
})
test('unknown submission never retries nor releases even after stop and reconcile', () => {
  const e = new Engine()
  try {
    const job = submitted(e, planned(e, 'node_manage', 'unknown-submit'))
    const unknown = e.advance('operator', job.id)
    assert.equal(unknown.state, 'reconciling'); assert.equal(unknown.steps[0].submission_count, 1)
    e.stop('operator', job.id)
    e.reconcile('operator', job.id)
    assert.equal(e.must('job', job.id).fence, 'quarantined')
    assert.throws(() => e.advance('operator', job.id), /STATE_NOT_ALLOWED/)
    assert.equal(e.must('job', job.id).steps[0].submission_count, 1)
  } finally { e.close() }
})
test('stop during running erase completes current step then skips next; not succeeded', () => {
  const e = new Engine()
  try {
    managed(e)
    const j = submitted(e, planned(e, 'native_erase'))
    let current = j
    for (let i = 0; i < 5; i++) current = e.advance('operator', j.id) // preflight/delete complete, first erase sending
    assert.equal(current.steps[2].status, 'running')
    e.stop('operator', j.id)
    current = e.advance('operator', j.id)
    assert.equal(current.steps[2].status, 'succeeded')
    assert.equal(current.steps[3].status, 'skipped')
    assert.equal(current.state, 'cancelled')
    assert.equal(node(e).erase_proof, null)
  } finally { e.close() }
})
test('restart preserves records/events/deadline, quarantines sending, no automatic resume', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'aidc-offline-test-')), 'test.sqlite')
  let time = Date.now()
  let e = new Engine(path, () => time)
  const j = submitted(e, planned(e, 'node_manage')); e.advance('operator', j.id)
  const deadline = e.must('job', j.id).steps[0].deadline
  e.close(); time += 1000
  e = new Engine(path, () => time)
  try {
    const recovered = e.must('job', j.id)
    assert.equal(recovered.state, 'reconciling'); assert.equal(recovered.steps[0].deadline, deadline)
    assert.equal(recovered.steps[0].submission_count, 1)
    assert.equal(e.owner(node(e)), j.id)
    assert.ok(e.eventList(j.id).some(event => event.type === 'restart_reconcile'))
  } finally { e.close() }
})
test('plan expiry blocks new submission; in-flight deadline causes unknown, never force off', () => {
  let time = Date.now()
  const e = new Engine(':memory:', () => time)
  try {
    const plan = planned(e, 'node_manage')
    time += 16 * 60_000
    assert.throws(() => submitted(e, plan), /APPROVAL_EXPIRED/)
  } finally { e.close() }
  const t = new Engine(':memory:', () => time)
  try {
    const j = submitted(t, planned(t, 'node_manage')); t.advance('operator', j.id)
    time += 6 * 60_000
    const expired = t.advance('operator', j.id)
    assert.equal(expired.state, 'reconciling'); assert.equal(expired.reason, 'DEADLINE_EXCEEDED')
    assert.equal(expired.fence, 'quarantined')
  } finally { t.close() }
})
test('boot recovery is independently approved and original failed is not overwritten', () => {
  const e = new Engine()
  try {
    readyDeploy(e)
    const original = finish(e, 'os_deploy', 'boot-failed')
    assert.equal(original.reason, 'BOOT_FAILED_AFTER_WRITE')
    const plan = e.recoverPlan('operator', original.id, { ...refs(e), fault: 'success' })
    assert.equal(plan.operation, 'power_on')
    let recovery = submitted(e, plan)
    recovery = e.advance('operator', recovery.id); recovery = e.advance('operator', recovery.id)
    assert.equal(recovery.state, 'succeeded')
    const preserved = e.must('job', original.id)
    assert.equal(preserved.state, 'failed'); assert.equal(preserved.original_result, 'failed')
    assert.deepEqual(preserved.recovery_job_ids, [recovery.id])
    assert.equal(node(e).provision, 'deploy failed'); assert.equal(node(e).workload_ready, false)
  } finally { e.close() }
})
test('acceptance fail/pending never sets workload ready; all checks and artifacts retained', () => {
  const e = new Engine()
  try {
    readyDeploy(e); finish(e, 'os_deploy')
    const failed = finish(e, 'acceptance_check', 'acceptance-failed')
    assert.equal(failed.reason, 'OS_ACCEPTANCE_FAILED')
    assert.equal(node(e).workload_ready, false)
    assert.equal(node(e).checks.find(c => c.check_id === 'AX-04').result, 'fail')
  } finally { e.close() }
  const pending = new Engine()
  try {
    managed(pending); finish(pending, 'native_erase'); finish(pending, 'inventory_inspect'); finish(pending, 'raid_build', 'raid-pending'); finish(pending, 'node_provide'); finish(pending, 'vif_bind'); finish(pending, 'os_deploy')
    assert.equal(finish(pending, 'acceptance_check').reason, 'STORAGE_SYNC_PENDING')
    assert.equal(node(pending).checks.find(c => c.check_id === 'AX-08').waiting, true)
  } finally { pending.close() }
})
test('stale node revision causes preflight block before any dispatch', () => {
  const e = new Engine()
  try {
    const plan = planned(e, 'node_manage'), j = submitted(e, plan)
    const changed = node(e); changed.revision++; e.put('node', changed.id, changed)
    const blocked = e.advance('operator', j.id)
    assert.equal(blocked.state, 'blocked')
    assert.equal(blocked.steps[0].submission_count, 0)
  } finally { e.close() }
})
