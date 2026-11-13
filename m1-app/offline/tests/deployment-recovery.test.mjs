// Candidate sixth-slice contract tests; parent implements the recovery methods and runs validation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { DeploymentCenter } from '../deployments.mjs'
import { DomainError } from '../policy.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'

const fixture = run => {
  const e = new Engine(), d = new DeploymentCenter(e)
  try { run(e, d) } finally { e.close() }
}
const refused = action => assert.throws(action, error => error instanceof DomainError)
function stage(d, id) {
  d.prepare('operator', id); d.approve('approver', id)
  return d.run('operator', id)
}
function order(e, d, scenario = 'boot-failed', count = 8) {
  let view = d.create('operator', {
    title: '開機復原契約', node_id: e.all('node')[0].id,
    image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), scenario,
  }, 'recovery-fixture-key')
  for (let i = 0; i < count; i++) view = stage(d, view.id)
  return view
}
const prepare = (d, id, fault = 'success') => d.prepareRecovery('operator', id, { fault })
const evidence = (e, id) => {
  const details = structuredClone(e.details(id))
  delete details.job.recovery_job_ids
  return details
}
const counts = e => ['plan', 'approval', 'job'].map(kind => e.all(kind).length)

test('boot recovery keeps original failure evidence and requires manual ninth-stage acceptance', () => fixture((e, d) => {
  const bad = order(e, d), original = bad.phases[7].job, prior = evidence(e, original.id)
  assert.equal(original.state, 'failed'); assert.equal(original.reason, 'BOOT_FAILED_AFTER_WRITE')
  assert.equal(original.fence, 'released'); assert.equal(e.owner(bad.node), null)
  const prepared = prepare(d, bad.id), plan = prepared.recovery.plan
  assert.equal(plan.operation, 'power_on'); assert.equal(plan.original_job_id, original.id)
  assert.deepEqual(plan.refs, bad.phases[7].plan.refs)
  assert.notEqual(plan.id, original.plan_id); assert.equal(prepared.recovery.job, null)
  const approved = d.approveRecovery('approver', bad.id)
  assert.equal(approved.recovery.approval.plan_id, plan.id)
  assert.notEqual(approved.recovery.approval.id, original.approval_id)
  const recovered = d.runRecovery('operator', bad.id), child = recovered.recovery.job
  assert.equal(child.state, 'succeeded'); assert.equal(child.operation, 'power_on')
  assert.equal(child.original_job_id, original.id); assert.equal(child.plan_id, plan.id)
  assert.equal(child.approval_id, approved.recovery.approval.id)
  assert.equal(recovered.phases[7].job.id, original.id)
  assert.equal(recovered.phases[7].state, 'recovered'); assert.equal(recovered.phases[7].resolved_by_recovery, true)
  assert.equal(recovered.completed_count, 8); assert.equal(recovered.current_index, 8)
  assert.equal(recovered.accepted, false); assert.equal(recovered.node.workload_ready, false)
  assert.equal(recovered.node.provision, 'deploy failed') // Power acknowledgement is not a boot/OS observation.
  assert.equal(recovered.phases[8].plan, null); assert.equal(e.all('job').length, 9)
  assert.deepEqual(e.must('job', original.id).recovery_job_ids, [child.id])
  assert.deepEqual(evidence(e, original.id), prior)
  assert.deepEqual(e.must('deployment', bad.id).boot_recovery_attempts, [{
    plan_id: plan.id, approval_id: approved.recovery.approval.id, job_id: child.id, fault: 'success',
  }])
  const delivered = stage(d, bad.id)
  assert.equal(delivered.accepted, true); assert.equal(delivered.state, 'delivered')
  assert.equal(delivered.node.workload_ready, true); assert.equal(delivered.node.checks.length, 12)
  assert.equal(delivered.node.provision, 'active')
  const observed = e.details(delivered.phases[8].job.id).artifacts.find(a => a.kind === 'boot-recovery-observation')
  assert.equal(observed.payload.original_job_id, original.id); assert.equal(observed.payload.recovery_job_id, child.id)
  assert.equal(observed.payload.acceptance_job_id, delivered.phases[8].job.id)
  assert.ok(delivered.node.checks.every(c => c.result === 'pass' && c.deployment_generation === delivered.node.generation))
  assert.deepEqual(evidence(e, original.id), prior)
}))

test('roles, preparation, approval and reads cannot implicitly dispatch recovery or advance a phase', () => fixture((e, d) => {
  const bad = order(e, d), initial = counts(e)
  refused(() => d.prepareRecovery('viewer', bad.id, { fault: 'success' }))
  refused(() => d.prepareRecovery('approver', bad.id, { fault: 'success' }))
  assert.deepEqual(counts(e), initial)
  prepare(d, bad.id)
  refused(() => d.approveRecovery('operator', bad.id))
  refused(() => d.approveRecovery('viewer', bad.id))
  refused(() => d.runRecovery('operator', bad.id))
  d.approveRecovery('approver', bad.id)
  refused(() => d.runRecovery('viewer', bad.id))
  refused(() => d.runRecovery('approver', bad.id))
  const snapshot = counts(e)
  const view = d.get(bad.id); d.list(); d.get(bad.id)
  assert.deepEqual(counts(e), snapshot); assert.equal(e.all('job').length, 8)
  assert.equal(view.current_index, 7); assert.equal(view.phases[8].plan, null)
  assert.equal(view.recovery.job, null); assert.equal(view.accepted, false)
}))

test('non-boot failures, stopped work orders and original unknown claims cannot prepare recovery', () => {
  for (const [scenario, count, stop] of [['ax-fail', 9, false], ['erase-partial', 3, false], ['submit-unknown', 3, false], ['boot-failed', 8, true]]) {
    fixture((e, d) => {
      const bad = order(e, d, scenario, count)
      if (stop) d.stop('operator', bad.id)
      const snapshot = counts(e), jobs = e.all('job'), owner = e.owner(d.get(bad.id).node)
      assert.equal(d.get(bad.id).can_prepare_recovery, false)
      refused(() => prepare(d, bad.id))
      assert.deepEqual(counts(e), snapshot); assert.deepEqual(e.all('job'), jobs)
      assert.equal(e.owner(d.get(bad.id).node), owner)
    })
  }
})

test('unknown recovery stop targets the child and keeps quarantine without another submission', () => fixture((e, d) => {
  const bad = order(e, d), originalId = bad.phases[7].job.id
  prepare(d, bad.id, 'unknown-submit'); d.approveRecovery('approver', bad.id)
  const unknown = d.runRecovery('operator', bad.id), child = unknown.recovery.job
  const prior = evidence(e, originalId), claims = child.steps.map(s => s.submission_count)
  assert.equal(child.fence, 'quarantined'); assert.equal(e.owner(unknown.node), child.id)
  assert.equal(unknown.accepted, false); assert.equal(unknown.can_prepare_recovery, false)
  refused(() => prepare(d, bad.id))
  const stopped = d.stop('operator', bad.id)
  assert.equal(e.must('job', child.id).stop_after_current_step, true)
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.accepted, false)
  refused(() => d.runRecovery('operator', bad.id))
  refused(() => prepare(d, bad.id))
  d.get(bad.id); d.list()
  assert.equal(e.must('job', child.id).fence, 'quarantined')
  assert.equal(e.owner(d.get(bad.id).node), child.id)
  assert.deepEqual(e.must('job', child.id).steps.map(s => s.submission_count), claims)
  assert.equal(e.all('job').length, 9)
  assert.equal(e.must('deployment', bad.id).boot_recovery_attempts.length, 1)
  assert.deepEqual(evidence(e, originalId), prior)
}))

test('changed image refs refuse recovery at prepare, approve and submit without consuming approval', () => {
  for (const gate of ['prepare', 'approve', 'run']) fixture((e, d) => {
    const bad = order(e, d)
    if (gate !== 'prepare') prepare(d, bad.id)
    if (gate === 'run') d.approveRecovery('approver', bad.id)
    const image = e.must('image', 'sim-image-os')
    e.put('image', image.id, { ...image, digest: 'sha256:synthetic-recovery-drift' })
    const snapshot = counts(e), approvals = e.all('approval')
    refused(() => gate === 'prepare' ? prepare(d, bad.id) : gate === 'approve' ? d.approveRecovery('approver', bad.id) : d.runRecovery('operator', bad.id))
    assert.deepEqual(counts(e), snapshot); assert.deepEqual(e.all('approval'), approvals)
    assert.equal(d.get(bad.id).accepted, false)
  })
})

test('recipe and write proof must remain bound to the original install, image, plan and generation', () => {
  const changes = [
    node => ({ ...node, write_completed: false }),
    node => ({ ...node, generation: node.generation + 1 }),
    ...['write_job_id', 'plan_digest', 'image_id', 'image_digest'].map(key => node => ({ ...node, recipe: { ...node.recipe, [key]: 'sim-unrelated-proof' } })),
    node => ({ ...node, recipe: { ...node.recipe, generation: node.generation + 1 } }),
  ]
  for (const change of changes) fixture((e, d) => {
    const bad = order(e, d), node = e.must('node', bad.node_id), snapshot = counts(e)
    e.put('node', node.id, change(node))
    assert.equal(d.get(bad.id).can_prepare_recovery, false)
    refused(() => prepare(d, bad.id))
    assert.deepEqual(counts(e), snapshot)
  })
})

test('degraded notifications gate recovery preparation, approval and approved submission', () => {
  for (const gate of ['prepare', 'approve', 'run']) fixture((e, d) => {
    const bad = order(e, d)
    if (gate !== 'prepare') prepare(d, bad.id)
    if (gate === 'run') d.approveRecovery('approver', bad.id)
    d.notifications.setMode('operator', { mode: 'reject' })
    const snapshot = counts(e), approvals = e.all('approval')
    refused(() => gate === 'prepare' ? prepare(d, bad.id) : gate === 'approve' ? d.approveRecovery('approver', bad.id) : d.runRecovery('operator', bad.id))
    assert.deepEqual(counts(e), snapshot); assert.deepEqual(e.all('approval'), approvals)
    if (gate === 'run') {
      assert.equal(d.get(bad.id).recovery.approval.consumed_by, null)
      d.notifications.setMode('operator', { mode: 'healthy' })
      assert.equal(d.runRecovery('operator', bad.id).recovery.job.state, 'succeeded')
    }
  })
})

test('legacy work orders without recovery attempts are readable without dispatch or implicit persistence', () => fixture((e, d) => {
  const bad = order(e, d), record = e.must('deployment', bad.id)
  delete record.boot_recovery_attempts; e.put('deployment', record.id, record)
  const snapshot = counts(e)
  const view = d.get(bad.id); d.list(); d.get(bad.id)
  assert.equal(view.phases[7].job.id, bad.phases[7].job.id)
  assert.equal(view.accepted, false); assert.equal(view.can_prepare_recovery, true)
  assert.deepEqual(counts(e), snapshot); assert.deepEqual(e.must('deployment', bad.id), record)
  prepare(d, bad.id)
  assert.equal(e.must('deployment', bad.id).boot_recovery_attempts.length, 1)
  assert.equal(e.all('job').length, 8)
}))

test('recovery plan expiration appends history only before dispatch and respects the ten-attempt limit', () => {
  let now = Date.parse('2026-10-14T00:00:00Z')
  const e = new Engine(':memory:', () => now), d = new DeploymentCenter(e)
  try {
    const bad = order(e, d)
    for (let i = 0; i < 10; i++) {
      const view = prepare(d, bad.id)
      assert.equal(view.recovery.attempts.length, i + 1)
      assert.equal(e.all('job').length, 8)
      now += 900001
    }
    assert.equal(d.get(bad.id).can_prepare_recovery, false)
    refused(() => prepare(d, bad.id))
    assert.equal(e.must('deployment', bad.id).boot_recovery_attempts.length, 10)
  } finally { e.close() }
})

test('stop/degradation during a known current recovery step permits truthful completion but never acceptance dispatch', () => {
  for (const mode of ['stop', 'degraded']) fixture((e, d) => {
    const bad = order(e, d); prepare(d, bad.id); d.approveRecovery('approver', bad.id)
    const record = e.must('deployment', bad.id), a = record.boot_recovery_attempts.at(-1)
    const job = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'deployment-recovery-' + a.plan_id)
    a.job_id = job.id; e.put('deployment', record.id, record); e.advance('operator', job.id)
    if (mode === 'stop') d.stop('operator', bad.id)
    else d.notifications.setMode('operator', { mode: 'reject' })
    assert.equal(d.get(bad.id).recovery.can_run, true)
    const view = d.runRecovery('operator', bad.id)
    assert.equal(view.recovery.job.state, 'succeeded'); assert.equal(view.accepted, false)
    assert.equal(view.phases[8].plan, null); assert.equal(e.all('job').length, 9)
    assert.equal(e.owner(view.node), null)
    if (mode === 'stop') { assert.equal(view.state, 'stopped'); assert.equal(view.can_prepare, false) }
  })
})

test('isolated database reopen preserves running recovery quarantine and delivered evidence without automatic claims', () => {
  for (const finish of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'sim-recovery-restart-')), file = join(dir, 'test.sqlite')
    let now = Date.parse('2026-10-14T00:00:00Z'), e
    try {
      e = new Engine(file, () => now); let d = new DeploymentCenter(e)
      const bad = order(e, d); prepare(d, bad.id); d.approveRecovery('approver', bad.id)
      if (finish) { d.runRecovery('operator', bad.id); stage(d, bad.id) }
      else {
        const record = e.must('deployment', bad.id), a = record.boot_recovery_attempts.at(-1)
        const job = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'deployment-recovery-' + a.plan_id)
        a.job_id = job.id; e.put('deployment', record.id, record); e.advance('operator', job.id)
      }
      const old = d.get(bad.id), claims = old.recovery.job.steps.map(s => s.submission_count), proof = evidence(e, bad.phases[7].job.id)
      e.close(); e = null; now += 1000; e = new Engine(file, () => now); d = new DeploymentCenter(e)
      const reopened = d.get(bad.id); d.list()
      assert.deepEqual(reopened.recovery.job.steps.map(s => s.submission_count), claims)
      assert.deepEqual(evidence(e, bad.phases[7].job.id), proof)
      if (finish) { assert.equal(reopened.accepted, true); assert.equal(reopened.state, 'delivered') }
      else {
        assert.equal(reopened.recovery.job.fence, 'quarantined'); assert.equal(reopened.recovery.can_run, false)
        assert.ok(reopened.alerts.some(a => a.job_id === reopened.recovery.job.id))
        refused(() => d.runRecovery('operator', bad.id)); d.stop('operator', bad.id)
        assert.equal(e.owner(reopened.node), reopened.recovery.job.id); assert.equal(e.all('job').length, 9)
      }
    } finally {
      e?.close()
      assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('sim-recovery-restart-'))
      rmSync(dir, { recursive: true })
    }
  }
})

test('failed recovery admission commit rolls back approval, job, original relation and fences together', () => fixture((e, d) => {
  const bad = order(e, d); prepare(d, bad.id); const approved = d.approveRecovery('approver', bad.id)
  const original = e.details(bad.phases[7].job.id)
  e.beforeCommit = () => { throw new Error('fixed admission failure') }
  assert.throws(() => d.runRecovery('operator', bad.id), /STORAGE_UNAVAILABLE/)
  assert.equal(e.must('approval', approved.recovery.approval.id).consumed_by, null)
  assert.equal(e.must('deployment', bad.id).boot_recovery_attempts[0].job_id, null)
  assert.equal(e.all('job').length, 8); assert.deepEqual(e.details(original.job.id), original)
  assert.equal(e.owner(bad.node), null)
}))

test('wrong original relation or missing original boot proof cannot authorize or deliver recovery', () => fixture((e, d) => {
  const bad = order(e, d); prepare(d, bad.id)
  const p = d.get(bad.id).recovery.plan
  e.put('plan', p.id, { ...p, original_job_id: 'sim-wrong-original' })
  refused(() => d.get(bad.id))
  e.put('plan', p.id, p); d.approveRecovery('approver', bad.id); d.runRecovery('operator', bad.id)
  const child = d.get(bad.id).recovery.job
  e.put('job', child.id, { ...child, steps: [] })
  refused(() => d.get(bad.id))
  e.put('job', child.id, child)
  const boot = e.details(bad.phases[7].job.id).artifacts.find(a => a.kind === 'boot-after-write')
  e.put('artifact', boot.id, { ...boot, payload: { ...boot.payload, generation: -1 } })
  assert.equal(d.get(bad.id).can_prepare, false)
  refused(() => d.prepare('operator', bad.id)); assert.equal(d.get(bad.id).accepted, false)
}))
