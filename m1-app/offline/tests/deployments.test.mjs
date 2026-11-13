import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { Engine } from '../engine.mjs'
import { DeploymentCenter } from '../deployments.mjs'
const fixture = run => {
  const e = new Engine(), d = new DeploymentCenter(e)
  try { run(e, d) } finally { e.close() }
}
const input = (e, scenario = 'success', node = e.all('node')[0]) => ({ title: '整機部署', node_id: node.id, image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), scenario })
const create = (e, d, scenario = 'success', key = 'deployment-fixture-key') => d.create('operator', input(e, scenario), key)
function stage(d, id) {
  let view = d.prepare('operator', id); assert.equal(view.can_approve, true)
  view = d.approve('approver', id); assert.equal(view.can_run, true)
  return d.run('operator', id)
}
function before(d, id, count) { let view; for (let i = 0; i < count; i++) view = stage(d, id); return view }
function startCurrent(e, d, id) {
  d.prepare('operator', id); d.approve('approver', id)
  const record = e.get('deployment', id), a = record.phases[d.get(id).current_index].attempts.at(-1)
  const job = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'deployment-' + a.plan_id)
  a.job_id = job.id; e.put('deployment', record.id, record); e.advance('operator', job.id)
  return job
}

test('deployment center delivers all nine independently approved jobs, with no parent fence', () => fixture((e, d) => {
  let view = create(e, d)
  assert.equal(e.all('job').length, 0); assert.equal(e.owner(view.node), null)
  assert.throws(() => d.run('operator', view.id), /APPROVAL_REQUIRED/)
  for (let i = 0; i < 9; i++) {
    view = stage(d, view.id)
    assert.equal(view.completed_count, i + 1)
    assert.equal(e.all('job').length, i + 1); assert.equal(e.all('approval').length, i + 1)
    assert.ok(view.phases[i].job.steps.every(s => s.submission_count === 1))
  }
  assert.equal(view.state, 'delivered'); assert.equal(view.accepted, true)
  assert.equal(e.owner(view.node), null); assert.equal(view.node.checks.length, 12)
  const before = e.all('job')
  assert.throws(() => d.run('operator', view.id), /STATE_NOT_ALLOWED/)
  assert.deepEqual(e.all('job'), before)
}))

test('create key deduplicates, rejects changed payload, and permits only one active order per node', () => fixture((e, d) => {
  const view = create(e, d)
  assert.equal(create(e, d).id, view.id)
  assert.equal(e.all('deployment').length, 1)
  assert.throws(() => d.create('operator', { ...input(e), title: 'changed' }, 'deployment-fixture-key'), /IDEMPOTENCY_CONFLICT/)
  assert.throws(() => create(e, d, 'success', 'another-create-key'), /DEPLOYMENT_EXISTS/)
  assert.throws(() => d.create('viewer', input(e), 'viewer-create-key'), /ACCESS_DENIED/)
  assert.throws(() => d.approve('operator', view.id), /ACCESS_DENIED/)
  assert.throws(() => d.prepare('approver', view.id), /ACCESS_DENIED/)
  assert.throws(() => d.create('operator', { ...input(e), endpoint: 'http://external.invalid' }, 'wrong-shape-key'), /SCHEMA_INVALID/)
}))

for (const scenario of ['erase-partial', 'submit-unknown']) test(scenario + ' keeps unknown fences after stop and read, with no new claim', () => fixture((e, d) => {
  const created = create(e, d, scenario); before(d, created.id, 2)
  const bad = stage(d, created.id), job = bad.phases[2].job
  assert.equal(bad.state, 'needs_attention'); assert.equal(bad.accepted, false)
  assert.equal(job.fence, 'quarantined'); assert.equal(e.owner(bad.node), job.id)
  assert.throws(() => d.prepare('operator', bad.id), /UNKNOWN|INCOMPLETE|STATE_NOT_ALLOWED/)
  assert.throws(() => d.prepare('operator', bad.id, true), /UNKNOWN|INCOMPLETE|STATE_NOT_ALLOWED/)
  const claims = job.steps.map(s => s.submission_count), jobs = e.all('job').length
  const stopped = d.stop('operator', bad.id)
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.accepted, false)
  assert.equal(e.owner(bad.node), job.id)
  assert.throws(() => d.run('operator', bad.id), /STATE_NOT_ALLOWED/)
  assert.deepEqual(d.get(bad.id).phases[2].job.steps.map(s => s.submission_count), claims)
  assert.equal(e.all('job').length, jobs)
}))

for (const scenario of ['ax-fail', 'ax-unknown']) test(scenario + ' creates a new approved acceptance and preserves the prior failure evidence', () => fixture((e, d) => {
  const created = create(e, d, scenario); before(d, created.id, 8)
  const bad = stage(d, created.id), job = bad.phases[8].job, prior = e.details(job.id)
  assert.equal(bad.can_retry_acceptance, true); assert.equal(bad.accepted, false)
  const retry = d.prepare('operator', bad.id, true)
  assert.equal(retry.phases[8].attempts.length, 2); assert.equal(retry.phases[8].plan.fault, 'success')
  assert.throws(() => d.run('operator', bad.id), /APPROVAL_REQUIRED/)
  d.approve('approver', bad.id)
  const good = d.run('operator', bad.id)
  assert.equal(good.accepted, true); assert.equal(good.state, 'delivered')
  assert.deepEqual(e.details(job.id), prior)
  assert.notEqual(good.phases[8].job.id, job.id)
}))

test('notification reject/explicit retry and lost acknowledgement/receipt reconciliation never unlock a job', () => fixture((e, d) => {
  const created = create(e, d, 'submit-unknown'); before(d, created.id, 2)
  const bad = stage(d, created.id), alert = bad.alerts[0], jobBefore = e.details(bad.phases[2].job.id)
  assert.equal(alert.delivery, 'pending')
  d.notifications.setMode('operator', { mode: 'reject' })
  let result = d.alertAction('operator', bad.id, 'send-alert', { alert_id: alert.id })
  assert.equal(result.alerts[0].delivery, 'failed'); assert.equal(e.all('notification_receipt').length, 0)
  d.notifications.setMode('operator', { mode: 'lost-ack' })
  result = d.alertAction('operator', bad.id, 'send-alert', { alert_id: alert.id })
  assert.equal(result.alerts[0].delivery, 'unknown'); assert.equal(e.all('notification_receipt').length, 1)
  assert.throws(() => d.alertAction('operator', bad.id, 'send-alert', { alert_id: alert.id }), /DELIVERY_UNKNOWN/)
  result = d.alertAction('operator', bad.id, 'ack-alert', { alert_id: alert.id })
  assert.equal(result.alerts[0].acknowledged, true); assert.equal(result.alerts[0].delivery, 'unknown')
  result = d.alertAction('operator', bad.id, 'reconcile-alert', { alert_id: alert.id })
  assert.equal(result.alerts[0].delivery, 'delivered'); assert.equal(result.alerts[0].attempt_count, 2)
  const receipt = result.alerts[0].receipt_id
  result = d.alertAction('operator', bad.id, 'send-alert', { alert_id: alert.id })
  assert.equal(result.alerts[0].attempt_count, 2); assert.equal(result.alerts[0].receipt_id, receipt)
  assert.equal(e.all('notification_receipt').length, 1)
  assert.deepEqual(e.details(bad.phases[2].job.id), jobBefore)
  assert.equal(e.owner(bad.node), bad.phases[2].job.id)
}))

test('cross-order alerts and viewer notification controls are refused', () => fixture((e, d) => {
  const created = create(e, d, 'ax-fail'); before(d, created.id, 8); const bad = stage(d, created.id)
  const secondNode = e.register('operator', { name: 'sim-other-order' })
  const other = d.create('operator', input(e, 'success', secondNode), 'other-node-order-key')
  assert.throws(() => d.alertAction('operator', other.id, 'send-alert', { alert_id: bad.alerts[0].id }), /NOT_FOUND/)
  assert.throws(() => d.alertAction('viewer', bad.id, 'ack-alert', { alert_id: bad.alerts[0].id }), /ACCESS_DENIED/)
  assert.throws(() => d.notifications.setMode('viewer', { mode: 'healthy' }), /ACCESS_DENIED/)
  assert.throws(() => d.notifications.setMode('operator', { mode: 'reset', endpoint: 'http://unsafe.invalid' }), /SCHEMA_INVALID/)
}))

test('degraded sink blocks prepare/new submit, but an existing current step can complete without a next claim', () => fixture((e, d) => {
  const created = create(e, d); before(d, created.id, 2)
  d.notifications.setMode('operator', { mode: 'reject' })
  assert.equal(d.get(created.id).can_prepare, false)
  assert.throws(() => d.prepare('operator', created.id), /NOTIFICATION_DEGRADED/)
  d.notifications.setMode('operator', { mode: 'healthy' })
  d.prepare('operator', created.id); d.approve('approver', created.id)
  const record = e.get('deployment', created.id), a = record.phases[2].attempts.at(-1)
  const job = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'deployment-' + a.plan_id)
  a.job_id = job.id; e.put('deployment', record.id, record)
  e.advance('operator', job.id)
  d.notifications.setMode('operator', { mode: 'reject' })
  assert.equal(d.get(created.id).can_run, true)
  const done = d.run('operator', created.id)
  assert.equal(done.phases[2].job.steps[0].status, 'succeeded')
  assert.equal(done.phases[2].job.steps[1].submission_count, 0)
  assert.equal(done.phases[2].job.state, 'running')
  d.stop('operator', created.id)
  assert.equal(e.owner(done.node), null) // stopping before next claim is a known cancelled local job
}))

test('expired phase refresh, ref drift and work-order relation tamper do not bypass child plan validation', () => {
  let now = Date.parse('2026-10-14T00:00:00Z')
  const e = new Engine(':memory:', () => now), d = new DeploymentCenter(e)
  try {
    const order = create(e, d); d.prepare('operator', order.id)
    const old = d.get(order.id).phases[0].plan
    now += 900001
    assert.equal(d.get(order.id).can_prepare, true)
    const fresh = d.prepare('operator', order.id)
    assert.equal(fresh.phases[0].attempts.length, 2); assert.notEqual(fresh.phases[0].plan.id, old.id)
    const image = e.get('image', 'sim-image-os'); e.put('image', image.id, { ...image, digest: 'sha256:changed' })
    assert.throws(() => d.approve('approver', order.id), /DEPLOYMENT_INPUT_CHANGED/)
    const record = e.get('deployment', order.id); record.node_id = 'sim-other'
    e.put('deployment', record.id, record)
    assert.throws(() => d.get(order.id), /DEPLOYMENT_CHANGED/)
  } finally { e.close() }
})

test('terminal deployment and unknown notification receipt survive isolated restart without automatic dispatch/delivery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-deployment-restart-')), file = join(dir, 'test.sqlite')
  let now = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => now); let d = new DeploymentCenter(e)
    const order = create(e, d, 'ax-fail'); before(d, order.id, 8); const bad = stage(d, order.id)
    d.notifications.setMode('operator', { mode: 'lost-ack' })
    d.alertAction('operator', order.id, 'send-alert', { alert_id: bad.alerts[0].id })
    const beforeView = d.get(order.id), jobs = e.all('job'), receipts = e.all('notification_receipt')
    e.close(); e = null; now += 1000; e = new Engine(file, () => now); d = new DeploymentCenter(e)
    const after = d.get(order.id)
    assert.equal(after.alerts[0].delivery, 'unknown')
    assert.deepEqual(after.phases, beforeView.phases)
    assert.deepEqual(e.all('job'), jobs); assert.deepEqual(e.all('notification_receipt'), receipts)
    d.alertAction('operator', order.id, 'reconcile-alert', { alert_id: bad.alerts[0].id })
    assert.equal(e.all('notification_receipt').length, 1)
  } finally {
    e?.close()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('sim-deployment-restart-'))
    rmSync(dir, { recursive: true })
  }
})

test('notification degradation after approval consumes no approval or child admission', () => fixture((e, d) => {
  const order = create(e, d); before(d, order.id, 2)
  d.prepare('operator', order.id); const approved = d.approve('approver', order.id)
  const count = e.all('job').length, approvalId = approved.phases[2].approval.id
  d.notifications.setMode('operator', { mode: 'reject' })
  assert.equal(d.get(order.id).can_run, false)
  assert.throws(() => d.run('operator', order.id), /NOTIFICATION_DEGRADED/)
  assert.equal(e.all('job').length, count); assert.equal(e.must('approval', approvalId).consumed_by, null)
  d.notifications.setMode('operator', { mode: 'healthy' })
  assert.equal(d.run('operator', order.id).completed_count, 3)
}))

test('stop during a known running step completes only that step without claiming the next', () => fixture((e, d) => {
  const order = create(e, d); before(d, order.id, 2)
  const job = startCurrent(e, d, order.id)
  const stopped = d.stop('operator', order.id)
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.can_run, true)
  const done = d.run('operator', order.id), current = done.phases[2].job
  assert.equal(current.steps[0].status, 'succeeded')
  assert.equal(current.steps[1].submission_count, 0); assert.equal(current.state, 'cancelled')
  assert.equal(e.owner(done.node), null); assert.equal(done.can_run, false)
  assert.equal(e.all('job').length, 3); assert.equal(current.id, job.id)
  assert.throws(() => d.prepare('operator', order.id), /STATE_NOT_ALLOWED|STOP_AFTER_CURRENT_STEP/)
}))

test('running child restart is quarantined and GET/stop/run never dispatch another claim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-deployment-restart-')), file = join(dir, 'test.sqlite')
  let now = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => now); let d = new DeploymentCenter(e)
    const order = create(e, d); before(d, order.id, 2)
    const job = startCurrent(e, d, order.id), claims = e.must('job', job.id).steps.map(s => s.submission_count)
    e.close(); e = null; now += 1000; e = new Engine(file, () => now); d = new DeploymentCenter(e)
    const view = d.get(order.id)
    assert.equal(view.phases[2].job.fence, 'quarantined'); assert.equal(view.can_run, false)
    const details = e.details(job.id)
    d.get(order.id); d.list(); d.run('operator', order.id); d.stop('operator', order.id)
    assert.deepEqual(e.must('job', job.id).steps.map(s => s.submission_count), claims)
    assert.equal(e.owner(view.node), job.id); assert.equal(e.all('job').length, 3)
    assert.deepEqual(e.details(job.id).artifacts, details.artifacts)
  } finally {
    e?.close()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('sim-deployment-restart-'))
    rmSync(dir, { recursive: true })
  }
})

test('sending without a matching receiver receipt stays unknown and cannot resend', () => fixture((e, d) => {
  const order = create(e, d, 'ax-fail'); before(d, order.id, 8); const bad = stage(d, order.id), alert = bad.alerts[0]
  const key = alert.delivery_key
  e.put('notification', alert.id, { alert_id: alert.id, delivery_key: key, state: 'sending', attempt_count: 1, receipt_id: null })
  d.alertAction('operator', order.id, 'reconcile-alert', { alert_id: alert.id })
  assert.equal(d.get(order.id).alerts[0].delivery, 'sending')
  assert.throws(() => d.alertAction('operator', order.id, 'send-alert', { alert_id: alert.id }), /DELIVERY_UNKNOWN/)
  e.put('notification_receipt', alert.id, { id: 'sim-receipt-wrong', alert_id: alert.id, delivery_key: 'wrong-key' })
  d.alertAction('operator', order.id, 'reconcile-alert', { alert_id: alert.id })
  assert.equal(d.get(order.id).alerts[0].receipt_id, null)
  assert.equal(d.get(order.id).alerts[0].attempt_count, 1)
}))

test('receiver acknowledgement commit failure preserves sending and receipt without replay', () => fixture((e, d) => {
  const order = create(e, d, 'ax-fail'); before(d, order.id, 8); const bad = stage(d, order.id), alert = bad.alerts[0]
  const jobs = e.all('job'); let commits = 0
  e.beforeCommit = () => { if (++commits === 3) throw new Error('fixed acknowledgement commit failure') }
  assert.throws(() => d.alertAction('operator', order.id, 'send-alert', { alert_id: alert.id }), /STORAGE_UNAVAILABLE/)
  assert.equal(e.must('notification', alert.id).state, 'sending')
  assert.equal(e.all('notification_receipt').length, 1)
  assert.equal(d.get(order.id).runtime.blocked, true); assert.deepEqual(e.all('job'), jobs)
  assert.throws(() => d.alertAction('operator', order.id, 'send-alert', { alert_id: alert.id }), /STORAGE_UNAVAILABLE/)
}))

test('final delivery readiness is invalidated by changed generation or frozen inputs', () => fixture((e, d) => {
  const order = create(e, d); before(d, order.id, 9)
  const node = e.must('node', order.node_id)
  e.put('node', node.id, { ...node, generation: node.generation + 1 })
  assert.equal(d.get(order.id).accepted, false); assert.equal(d.get(order.id).state, 'needs_attention')
  e.put('node', node.id, node)
  const image = e.must('image', 'sim-image-os')
  e.put('image', image.id, { ...image, digest: 'sha256:drift' })
  assert.equal(d.get(order.id).accepted, false)
}))

test('run commits each tick independently and storage failure preserves earlier completed evidence', () => fixture((e, d) => {
  const order = create(e, d); before(d, order.id, 2)
  d.prepare('operator', order.id); d.approve('approver', order.id)
  let commits = 0
  e.beforeCommit = () => { if (++commits === 5) throw new Error('fixed fifth tick commit failure') }
  assert.throws(() => d.run('operator', order.id), /STORAGE_UNAVAILABLE/)
  const job = d.get(order.id).phases[2].job
  assert.equal(job.steps[0].status, 'succeeded'); assert.equal(job.steps[1].status, 'running')
  assert.equal(job.steps[1].submission_count, 1)
  assert.ok(e.details(job.id).artifacts.some(a => a.kind === 'step-result' && a.payload.step === job.steps[0].name))
  assert.equal(e.owner(d.get(order.id).node), job.id)
}))

test('a completed unknown acceptance report may reobserve but an unknown collector claim may not', () => fixture((e, d) => {
  const order = create(e, d, 'ax-unknown'); before(d, order.id, 8); const bad = stage(d, order.id)
  assert.equal(bad.can_retry_acceptance, true)
  const job = e.must('job', bad.phases[8].job.id); job.steps[0].intent = 'outcome_unknown'
  e.put('job', job.id, job)
  assert.equal(d.get(order.id).can_retry_acceptance, false)
  assert.throws(() => d.prepare('operator', order.id, true), /OS_ACCEPTANCE_UNKNOWN/)
}))
