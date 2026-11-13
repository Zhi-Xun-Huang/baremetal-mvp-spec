import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { DeploymentCenter } from '../deployments.mjs'
import { LifecycleCenter } from '../lifecycle.mjs'

function setup(path = ':memory:') {
  const e = new Engine(path), r = new RecipeService(e), l = new LifecycleCenter(e)
  let recipe = e.all('recipe_version')[0]
  if (!recipe) {
    const draft = r.draft('operator', { name: '測試配方', description: '純合成測試', choice: { image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' } }, 'lifecycle-recipe-seed')
    recipe = r.publish('approver', draft.id, { digest: draft.digest, revision: draft.revision })
  }
  return { e, l, input: { title: '生命週期測試', node_id: e.all('node')[0].id, recipe_id: recipe.id } }
}
function operation(l, id) { let v = l.prepare('operator', id); assert.equal(v.can_approve, true); v = l.approve('approver', id); assert.equal(v.can_run, true); return l.run('operator', id) }
function finish(l, id) { for (let i = 0; i < 30 && !l.get(id).can_next_cycle; i++) operation(l, id); return l.get(id) }

test('two complete guided cycles preserve plans, approvals, jobs and archived provenance', () => {
  const { e, l, input } = setup()
  try {
    let v = l.create('operator', input, 'lifecycle-create-1')
    assert.equal(v.current_stage, 'prepare'); assert.equal(v.stages[0].state, 'completed'); assert.equal(e.all('job').length, 0)
    v = operation(l, v.id)
    assert.equal(v.current_stage, 'inspect'); assert.equal(e.all('job').length, 1)
    v = finish(l, v.id)
    assert.equal(v.state, 'completed'); assert.equal(v.node.provision, 'manageable'); assert.equal(v.node.raid, null)
    assert.ok(v.history.every(h => h.job?.state === 'succeeded' && h.approval.plan_digest === h.plan.digest))
    assert.equal(v.history.filter(h => h.operation === 'acceptance_check').length, 1)
    const beforeJobs = e.all('job'), beforeHistory = v.history, count = beforeJobs.length
    v = l.nextCycle('operator', v.id, { expected_cycle: 1 })
    assert.equal(v.cycle, 2); assert.equal(v.current_stage, 'inspect'); assert.equal(v.stages.find(s => s.id === 'prepare').state, 'completed')
    assert.deepEqual(e.all('job'), beforeJobs); assert.deepEqual(v.history, beforeHistory)
    assert.throws(() => l.nextCycle('operator', v.id, { expected_cycle: 1 }), /LIFECYCLE_CYCLE_CHANGED/)
    v = finish(l, v.id); assert.equal(v.state, 'completed'); assert.ok(e.all('job').length > count)
    assert.deepEqual(e.all('job').slice(0, count), beforeJobs)
    assert.deepEqual(l.get(v.id).history.filter(h => h.cycle === 1), beforeHistory)
    const stored = e.must('lifecycle', v.id); stored.archives[0].stages[0].id = 'altered'; e.put('lifecycle', v.id, stored)
    assert.throws(() => l.get(v.id), /LIFECYCLE_CHANGED/)
  } finally { e.close() }
})

test('create idempotency, roles, one-node ownership and strict schema', () => {
  const { e, l, input } = setup()
  try {
    const v = l.create('operator', input, 'lifecycle-create-1')
    assert.equal(l.create('operator', input, 'lifecycle-create-1').id, v.id)
    assert.throws(() => l.create('operator', { ...input, title: 'other' }, 'lifecycle-create-1'), /IDEMPOTENCY_CONFLICT/)
    assert.throws(() => l.create('operator', input, 'lifecycle-create-2'), /LIFECYCLE_EXISTS/)
    assert.throws(() => l.create('viewer', input, 'lifecycle-create-3'), /ACCESS_DENIED/)
    assert.throws(() => l.create('operator', { ...input, fault: 'success' }, 'lifecycle-create-4'), /SCHEMA_INVALID/)
    assert.throws(() => l.prepare('approver', v.id), /ACCESS_DENIED/)
    assert.throws(() => l.approve('operator', v.id), /ACCESS_DENIED/)
    assert.throws(() => l.run('operator', v.id), /APPROVAL_REQUIRED/)
    assert.throws(() => l.nextCycle('operator', v.id, { expected_cycle: 1 }), /STATE_NOT_ALLOWED/)
    l.prepare('operator', v.id)
    assert.throws(() => l.run('operator', v.id), /APPROVAL_REQUIRED/)
    l.approve('approver', v.id)
    assert.throws(() => l.run('viewer', v.id), /ACCESS_DENIED/)
  } finally { e.close() }
})

test('batch and active deployment nodes cannot enter or mutate this single-node route', () => {
  for (const mode of ['batch', 'deployment']) {
    const { e, l, input } = setup()
    try {
      if (mode === 'batch') e.put('batch_member', 'sim-batch-member', { node_id: input.node_id })
      else new DeploymentCenter(e).create('operator', { ...input, scenario: 'success' }, 'deployment-existing-1')
      assert.throws(() => l.create('operator', input, 'lifecycle-create-1'), mode === 'batch' ? /BATCH_ACTION_REQUIRED/ : /DEPLOYMENT_EXISTS/)
      assert.equal(e.all('lifecycle').length, 0)
    } finally { e.close() }
  }
})

test('unknown submission and failure do not reset history, release fences or auto-prepare', () => {
  for (const outcome of ['reconciling', 'failed']) {
    const { e, l, input } = setup()
    try {
      const v = l.create('operator', input, 'lifecycle-create-1')
      l.prepare('operator', v.id); l.approve('approver', v.id)
      const r = e.must('lifecycle', v.id), a = r.stages[1].operations[0].attempts.at(-1)
      const j = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'lifecycle-' + a.plan_id)
      a.job_id = j.id; e.put('lifecycle', r.id, r)
      e.advance('operator', j.id)
      const saved = e.must('job', j.id); saved.state = outcome; saved.fence = 'quarantined'; saved.reason = 'SUBMISSION_OUTCOME_UNKNOWN'; e.put('job', j.id, saved)
      const before = e.details(j.id), blocked = l.get(v.id)
      assert.equal(blocked.state, 'needs_attention'); assert.equal(blocked.can_prepare, false); assert.equal(blocked.can_run, false); assert.equal(blocked.can_next_cycle, false)
      assert.throws(() => l.prepare('operator', v.id), /SUBMISSION_OUTCOME_UNKNOWN/)
      assert.throws(() => l.run('operator', v.id), /SUBMISSION_OUTCOME_UNKNOWN/)
      assert.deepEqual(e.details(j.id), before); assert.equal(e.owner(blocked.node), j.id)
    } finally { e.close() }
  }
})

test('recipe drift is rejected without admitting a replacement operation', () => {
  const { e, l, input } = setup()
  try {
    const v = l.create('operator', input, 'lifecycle-create-1')
    l.prepare('operator', v.id)
    const template = e.templates()[0]; template.content = { tampered: true }; e.put('template', template.id, template)
    assert.equal(l.get(v.id).can_approve, false)
    assert.throws(() => l.prepare('operator', v.id), /RECIPE_INPUT_CHANGED/)
  } finally { e.close() }
})

test('a plan from another node cannot be substituted into lifecycle history', () => {
  const { e, l, input } = setup()
  try {
    const v = l.create('operator', input, 'lifecycle-create-1'); l.prepare('operator', v.id)
    const other = e.register('operator', { name: 'sim-other-node' })
    const r = e.must('lifecycle', v.id), p = e.plan('operator', { ...r.input, node_id: other.id, operation: 'node_manage', fault: 'success' })
    r.stages[1].operations[0].attempts[0].plan_id = p.id; e.put('lifecycle', r.id, r)
    assert.throws(() => l.get(r.id), /LIFECYCLE_CHANGED/)
    assert.throws(() => l.approve('approver', r.id), /LIFECYCLE_CHANGED/)
  } finally { e.close() }
})

test('notification degradation blocks destructive admission and keeps completed evidence', () => {
  const { e, l, input } = setup()
  try {
    let v = l.create('operator', input, 'lifecycle-create-1'); operation(l, v.id); v = operation(l, v.id)
    assert.equal(v.current_stage, 'storage')
    l.notifications.setMode('operator', { mode: 'reject' })
    v = l.get(v.id); assert.equal(v.blocked_reason, 'NOTIFICATION_DEGRADED'); assert.equal(v.can_prepare, false)
    assert.throws(() => l.prepare('operator', v.id), /NOTIFICATION_DEGRADED/)
    assert.equal(e.all('job').length, 2)
  } finally { e.close() }
})

test('SQLite restart retains cycle progress and uses existing Engine restart gates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifecycle-test-')), path = join(dir, 'state.sqlite')
  try {
    const { e, l, input } = setup(path)
    const v = l.create('operator', input, 'lifecycle-create-1'); operation(l, v.id)
    const before = l.get(v.id); e.close()
    const reopened = new Engine(path)
    try {
      const after = new LifecycleCenter(reopened).get(v.id)
      assert.equal(after.cycle, 1); assert.equal(after.current_stage, 'inspect'); assert.deepEqual(after.history, before.history)
    } finally { reopened.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('interrupted in-flight job remains quarantined across SQLite restart with no replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lifecycle-test-')), path = join(dir, 'state.sqlite')
  try {
    const { e, l, input } = setup(path), v = l.create('operator', input, 'lifecycle-create-1')
    l.prepare('operator', v.id); l.approve('approver', v.id)
    const r = e.must('lifecycle', v.id), a = r.stages[1].operations[0].attempts.at(-1)
    const j = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'lifecycle-' + a.plan_id)
    a.job_id = j.id; e.put('lifecycle', r.id, r); e.advance('operator', j.id); e.close()
    const reopened = new Engine(path)
    try {
      const service = new LifecycleCenter(reopened), view = service.get(v.id)
      assert.equal(view.state, 'needs_attention'); assert.equal(view.can_run, false); assert.equal(view.can_prepare, false)
      assert.equal(reopened.owner(view.node), j.id)
      const before = reopened.details(j.id)
      assert.throws(() => service.run('operator', v.id))
      assert.deepEqual(reopened.details(j.id), before)
    } finally { reopened.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('expired inventory can be separately approved and refreshed without repeating storage or moving the main stage', () => {
  const { e, l, input } = setup()
  let clock = Date.now(); e.monotonic = null; e.now = () => clock
  try {
    let v = l.create('operator', input, 'lifecycle-create-1')
    while (v.current_stage !== 'deploy') v = operation(l, v.id)
    v = l.prepare('operator', v.id)
    const oldPlan = structuredClone(v.current_plan), beforeJobs = e.all('job'), beforeRaid = structuredClone(v.node.raid)
    clock += e.profileContent(oldPlan.refs.profiles.timeout, 'timeout').inventory_max_age_ms + 1
    v = l.get(v.id); assert.equal(v.can_run, false); assert.equal(v.can_approve, false); assert.equal(v.can_refresh_inventory, true)
    assert.throws(() => l.refreshInventory('approver', v.id), /ACCESS_DENIED/)
    v = l.refreshInventory('operator', v.id)
    assert.equal(v.current_stage, 'deploy'); assert.equal(v.current_plan.operation, 'inventory_inspect'); assert.equal(v.refreshing_inventory, true)
    assert.equal(e.all('job').length, beforeJobs.length); assert.equal(v.can_approve, true)
    assert.throws(() => l.run('operator', v.id), /APPROVAL_REQUIRED/)
    l.approve('approver', v.id); v = l.run('operator', v.id)
    assert.equal(v.current_stage, 'deploy'); assert.equal(v.refreshing_inventory, false); assert.equal(v.can_prepare, true)
    assert.deepEqual(v.node.raid, beforeRaid)
    assert.deepEqual(e.all('job').slice(0, beforeJobs.length), beforeJobs)
    assert.equal(e.all('job').at(-1).operation, 'inventory_inspect')
    assert.deepEqual(e.must('plan', oldPlan.id), oldPlan)
    v = operation(l, v.id); assert.equal(v.current_stage, 'accept'); assert.equal(v.node.provision, 'active')
    v = finish(l, v.id); assert.equal(v.can_next_cycle, true)
    const history = v.history; v = l.nextCycle('operator', v.id, { expected_cycle: 1 })
    assert.deepEqual(v.history, history)
    assert.equal(v.history.filter(h => h.stage_id === 'refresh-inventory').length, 1)
  } finally { e.close() }
})

test('unknown auxiliary inventory never resets the original stage or permits deployment', () => {
  const { e, l, input } = setup()
  try {
    let v = l.create('operator', input, 'lifecycle-create-1'); v = operation(l, v.id); v = operation(l, v.id)
    assert.equal(v.current_stage, 'storage')
    v = l.refreshInventory('operator', v.id); l.approve('approver', v.id)
    const r = e.must('lifecycle', v.id), a = r.refreshes.at(-1)
    const j = e.submit('operator', { plan_id: a.plan_id, approval_id: a.approval_id }, 'lifecycle-' + a.plan_id)
    a.job_id = j.id; e.put('lifecycle', r.id, r); e.advance('operator', j.id)
    const uncertain = e.must('job', j.id); uncertain.state = 'reconciling'; uncertain.reason = 'SUBMISSION_OUTCOME_UNKNOWN'; uncertain.fence = 'quarantined'; e.put('job', j.id, uncertain)
    v = l.get(v.id); assert.equal(v.current_stage, 'storage'); assert.equal(v.can_prepare, false); assert.equal(v.can_run, false); assert.equal(v.can_refresh_inventory, false)
    const before = e.details(j.id)
    assert.throws(() => l.refreshInventory('operator', v.id), /SUBMISSION_OUTCOME_UNKNOWN/)
    assert.throws(() => l.run('operator', v.id), /SUBMISSION_OUTCOME_UNKNOWN/)
    assert.deepEqual(e.details(j.id), before)
  } finally { e.close() }
})
