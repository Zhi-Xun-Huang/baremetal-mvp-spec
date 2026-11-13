import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { Engine } from '../engine.mjs'
import { operations } from '../policy.mjs'

const target = e => e.all('node')[0]
const refs = e => ({ image_id: 'sim-image-os', template_ids: e.templates().filter(t => t.state === 'published').map(t => t.id) })
function plan(e, operation, fault = 'success') {
  return e.plan('operator', { ...refs(e), node_id: target(e).id, operation, fault })
}
function submit(e, p) {
  assert.equal(p.state, 'frozen', JSON.stringify(p.reasons))
  const approval = e.approve('approver', p.id, { digest: p.digest })
  return e.submit('operator', { plan_id: p.id, approval_id: approval.id }, 'ax-matrix-' + p.id)
}
function complete(e, job) {
  for (let i = 0; i < 40 && ['queued', 'running'].includes(job.state); i++) job = e.advance('operator', job.id)
  assert.ok(['succeeded', 'failed', 'blocked', 'cancelled'].includes(job.state))
  return job
}
const stage = (e, operation, fault = 'success') => complete(e, submit(e, plan(e, operation, fault)))
function deployed(e, raidFault = 'success') {
  for (const operation of ['node_manage', 'inventory_inspect', 'native_erase', 'inventory_inspect']) assert.equal(stage(e, operation).state, 'succeeded')
  assert.equal(stage(e, 'raid_build', raidFault).state, 'succeeded')
  for (const operation of ['node_provide', 'vif_bind', 'os_deploy']) assert.equal(stage(e, operation).state, 'succeeded')
}
const withEngine = run => {
  const e = new Engine()
  try { deployed(e); run(e) } finally { e.close() }
}
const artifact = (e, job) => e.details(job.id).artifacts.find(a => a.kind === 'acceptance')

test('AX success requires all twelve mandatory checks and persists correlated generation/profile', () => withEngine(e => {
  const job = stage(e, 'acceptance_check')
  const node = target(e), report = artifact(e, job)
  assert.equal(job.state, 'succeeded'); assert.equal(node.workload_ready, true)
  assert.equal(node.checks.length, 12)
  assert.ok(node.checks.every(c => c.required && c.result === 'pass' && c.label && !c.waiting && c.reason_code === null && c.deployment_generation === node.generation))
  assert.deepEqual(report.payload.checks, node.checks)
  assert.equal(report.payload.fault, 'success')
  assert.equal(report.plan_digest, job.plan_digest)
  assert.equal(e.dashboard().acceptance_scenarios.length, 24)
}))

for (let number = 1; number <= 12; number++) for (const result of ['fail', 'unknown']) {
  const suffix = String(number).padStart(2, '0'), checkId = 'AX-' + suffix, fault = 'ax-' + suffix + '-' + result
  test(checkId + ' ' + result + ' never marks workload ready and never resends the completed collector', () => withEngine(e => {
    const p = plan(e, 'acceptance_check', fault)
    const job = complete(e, submit(e, p)), node = target(e)
    const bad = node.checks.find(c => c.check_id === checkId)
    assert.equal(p.fault, fault); assert.equal(job.state, 'failed')
    assert.equal(job.outcome, 'failed'); assert.equal(job.original_result, 'failed')
    assert.equal(job.reason, result === 'fail' ? 'OS_ACCEPTANCE_FAILED' : 'OS_ACCEPTANCE_UNKNOWN')
    assert.equal(node.readiness, result === 'fail' ? 'failed' : 'validating')
    assert.equal(node.workload_ready, false); assert.equal(node.checks.length, 12)
    assert.equal(bad.result, result); assert.equal(bad.required, true); assert.equal(bad.waiting, false)
    assert.equal(bad.reason_code, result === 'fail' ? 'ACCEPTANCE_CHECK_FAILED' : 'ACCEPTANCE_CHECK_UNKNOWN')
    assert.ok(node.checks.filter(c => c.check_id !== checkId).every(c => c.result === 'pass'))
    assert.equal(job.steps[0].status, 'succeeded'); assert.equal(job.steps[0].submission_count, 1)
    assert.equal(job.fence, 'released'); assert.equal(e.owner(node), null)
    const prior = e.details(job.id)
    assert.throws(() => e.advance('operator', job.id), /STATE_NOT_ALLOWED/)
    assert.deepEqual(e.details(job.id), prior)
    assert.deepEqual(artifact(e, job).payload.checks, node.checks)
  }))
}

test('new AX faults reject unrelated operations, malformed IDs and arbitrary input reports', () => {
  const e = new Engine()
  try {
    for (const operation of Object.keys(operations).filter(op => !['acceptance_check', 'reboot_graceful'].includes(op))) assert.throws(() => plan(e, operation, 'ax-01-fail'), /SCENARIO_OPERATION_MISMATCH/)
    for (const fault of ['ax-1-fail', 'ax-13-fail', 'ax-01-pass', '__proto__']) assert.throws(() => plan(e, 'acceptance_check', fault), /SCHEMA_INVALID/)
    assert.throws(() => e.plan('operator', { ...refs(e), node_id: target(e).id, operation: 'acceptance_check', fault: 'ax-01-unknown', checks: [] }), /SCHEMA_INVALID/)
    assert.equal(e.all('plan').length, 0); assert.equal(e.all('job').length, 0)
  } finally { e.close() }
})

test('changing a frozen AX fault invalidates approval without dispatch', () => withEngine(e => {
  const p = plan(e, 'acceptance_check', 'ax-12-unknown')
  const before = e.all('approval').length
  e.put('plan', p.id, { ...p, fault: 'success' })
  assert.throws(() => e.approve('approver', p.id, { digest: p.digest }), /PLAN_CHANGED/)
  assert.equal(e.all('approval').length, before)
  assert.equal(e.all('job').filter(j => j.plan_id === p.id).length, 0)
}))

test('AX02/AX05 natural mismatches cannot be downgraded by an unknown injection', () => {
  for (const checkId of ['AX-02', 'AX-05']) withEngine(e => {
    const node = target(e)
    const recipe = { ...node.recipe, ...(checkId === 'AX-02' ? { image_digest: 'sha256:wrong' } : { hostname: 'sim-other' }) }
    e.put('node', node.id, { ...node, recipe })
    const job = stage(e, 'acceptance_check', checkId === 'AX-02' ? 'ax-02-unknown' : 'ax-05-unknown')
    assert.equal(job.reason, 'OS_ACCEPTANCE_FAILED')
    assert.equal(target(e).checks.find(c => c.check_id === checkId).result, 'fail')
    assert.equal(target(e).workload_ready, false)
  })
})

test('natural RAID pending retains waiting and its reason despite an injected AX08 failure', () => {
  const e = new Engine()
  try {
    deployed(e, 'raid-pending')
    const job = stage(e, 'acceptance_check', 'ax-08-fail')
    const check = target(e).checks.find(c => c.check_id === 'AX-08')
    assert.equal(job.reason, 'STORAGE_SYNC_PENDING'); assert.equal(check.result, 'unknown')
    assert.equal(check.waiting, true); assert.equal(check.reason_code, 'STORAGE_SYNC_PENDING')
    assert.equal(target(e).workload_ready, false)
  } finally { e.close() }
})

test('a new approved acceptance job preserves the prior failed report and result', () => withEngine(e => {
  const bad = stage(e, 'acceptance_check', 'ax-09-fail'), before = e.details(bad.id)
  const good = stage(e, 'acceptance_check', 'success')
  assert.notEqual(good.id, bad.id); assert.equal(good.state, 'succeeded')
  assert.deepEqual(e.details(bad.id), before)
  assert.equal(target(e).workload_ready, true)
  assert.equal(artifact(e, bad).payload.checks.find(c => c.check_id === 'AX-09').result, 'fail')
}))

test('deployment generation change clears current AX projection while historical evidence survives', () => withEngine(e => {
  const accepted = stage(e, 'acceptance_check'), prior = e.details(accepted.id), generation = target(e).generation
  const reinstall = stage(e, 'os_reinstall')
  assert.equal(reinstall.state, 'succeeded'); assert.equal(target(e).generation, generation + 1)
  assert.deepEqual(target(e).checks, []); assert.equal(target(e).workload_ready, false)
  assert.deepEqual(e.details(accepted.id), prior)
}))

test('reboot has its own frozen AX scenario after prior checks are invalidated', () => withEngine(e => {
  stage(e, 'acceptance_check')
  const job = stage(e, 'reboot_graceful', 'ax-03-unknown')
  assert.equal(job.reason, 'OS_ACCEPTANCE_UNKNOWN')
  assert.equal(target(e).checks.find(c => c.check_id === 'AX-03').result, 'unknown')
  assert.ok(job.steps.every(step => step.submission_count === 1))
  assert.equal(target(e).workload_ready, false)
}))

test('completed unknown AX report survives real isolated database reopen with no new claim/events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-ax-matrix-')), file = join(dir, 'matrix.sqlite')
  let stamp = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => stamp); deployed(e)
    const job = stage(e, 'acceptance_check', 'ax-12-unknown')
    const before = e.details(job.id), checks = target(e).checks
    e.close(); e = null; stamp += 1000; e = new Engine(file, () => stamp)
    assert.deepEqual(e.details(job.id), before); assert.deepEqual(target(e).checks, checks)
    assert.equal(target(e).workload_ready, false)
    assert.throws(() => e.advance('operator', job.id), /STATE_NOT_ALLOWED/)
    assert.deepEqual(e.details(job.id), before)
  } finally {
    e?.close()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
    assert.ok(basename(dir).startsWith('sim-ax-matrix-'))
    rmSync(dir, { recursive: true })
  }
})


for (const checkpoint of ['terminal-fail', 'collector-running']) test('AX isolated restart ' + checkpoint + ' retains results/claims without resending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-ax-restart-')), file = join(dir, 'matrix.sqlite')
  let stamp = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => stamp); deployed(e)
    let job = submit(e, plan(e, 'acceptance_check', 'ax-05-fail'))
    job = checkpoint === 'terminal-fail' ? complete(e, job) : e.advance('operator', job.id)
    const before = e.details(job.id), frozen = e.get('plan', job.plan_id)
    e.close(); e = null; stamp += 1000; e = new Engine(file, () => stamp)
    const restored = e.details(job.id)
    assert.deepEqual(e.get('plan', job.plan_id), frozen)
    assert.deepEqual(restored.artifacts, before.artifacts)
    if (checkpoint === 'terminal-fail') assert.deepEqual(restored, before)
    else {
      assert.equal(restored.job.state, 'reconciling'); assert.equal(restored.job.fence, 'quarantined')
      assert.equal(restored.job.steps[0].submission_count, 1)
      assert.equal(restored.job.steps[0].deadline, job.steps[0].deadline)
      assert.equal(e.owner(target(e)), job.id)
      assert.equal(restored.events.filter(event => event.type === 'intent_sending').length, 1)
    }
    assert.throws(() => e.advance('operator', job.id), /STATE_NOT_ALLOWED/)
    assert.deepEqual(e.details(job.id), restored)
  } finally {
    e?.close()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
    assert.ok(basename(dir).startsWith('sim-ax-restart-'))
    rmSync(dir, { recursive: true })
  }
})
