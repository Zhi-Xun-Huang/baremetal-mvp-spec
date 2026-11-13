import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { DeploymentCenter } from '../deployments.mjs'
const choice = e => ({ image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' })
const publish = (e, s, input = {}) => { const draft = s.draft('operator', { name: '標準運算節點', description: '', choice: choice(e), ...input }, 'recipe-draft-' + e.all('recipe_draft').length); return s.publish('approver', draft.id, { digest: draft.digest, revision: draft.revision }) }
const input = (nodeId, recipeId) => ({ title: '配方部署', node_id: nodeId, scenario: 'success', recipe_id: recipeId })
function stage(d, id) { d.prepare('operator', id); d.approve('approver', id); return d.run('operator', id) }
function fixture(fn) { const e = new Engine(), s = new RecipeService(e), d = new DeploymentCenter(e); try { fn(e, s, d) } finally { e.close() } }
test('published recipe creates a pinned order with nine independent jobs and no implicit approval', () => fixture((e, s, d) => {
  const v = publish(e, s), order = d.create('operator', input(e.all('node')[0].id, v.id), 'recipe-order-key')
  assert.deepEqual(e.must('deployment', order.id).input, v.choice)
  assert.deepEqual(e.must('deployment', order.id).refs, v.refs)
  assert.deepEqual(order.recipe, { id: v.id, family_id: v.family_id, name: v.name, version: v.version, digest: v.digest })
  assert.equal(e.all('job').length, 0); assert.equal(e.all('approval').length, 0)
  for (let i = 0; i < 9; i++) stage(d, order.id)
  assert.equal(d.get(order.id).accepted, true); assert.equal(e.all('job').length, 9)
}))
test('new version and recipe retirement never rebind an existing order; only new admission is refused', () => fixture((e, s, d) => {
  const v1 = publish(e, s), node = e.all('node')[0], payload = input(node.id, v1.id)
  const order = d.create('operator', payload, 'recipe-pinned-key')
  d.prepare('operator', order.id); const plan = d.get(order.id).phases[0].plan
  const v2 = publish(e, s, { base_id: v1.id, name: '標準運算節點新版', description: '第二版' })
  assert.equal(v2.version, 2); assert.equal(v2.family_id, v1.family_id)
  s.retire('approver', v1.id)
  assert.deepEqual(d.get(order.id).phases[0].plan, plan)
  assert.equal(d.get(order.id).recipe.version, 1)
  assert.equal(d.create('operator', payload, 'recipe-pinned-key').id, order.id)
  const other = e.register('operator', { name: 'sim-recipe-other' })
  assert.throws(() => d.create('operator', input(other.id, v1.id), 'recipe-retired-key'), /RECIPE_NOT_PUBLISHED/)
  d.approve('approver', order.id); d.run('operator', order.id)
  for (let i = 1; i < 9; i++) stage(d, order.id)
  assert.equal(d.get(order.id).accepted, true); assert.equal(d.get(order.id).recipe.version, 1)
  assert.equal(d.create('operator', input(other.id, v2.id), 'recipe-v2-order-key').recipe.version, 2)
}))
test('recipe inputs cannot be overridden and source or provenance tampering is rejected', () => fixture((e, s, d) => {
  const v = publish(e, s), payload = input(e.all('node')[0].id, v.id)
  for (const extra of [{ image_id: 'sim-image-os' }, { template_ids: v.choice.template_ids }, { timeout_profile_id: 'sim-timeout-short-v1' }])
    assert.throws(() => d.create('operator', { ...payload, ...extra }, 'recipe-override-key'), /SCHEMA_INVALID/)
  const order = d.create('operator', payload, 'recipe-source-key'), record = e.must('deployment', order.id)
  e.put('deployment', record.id, { ...record, recipe: { ...record.recipe, version: 99 } })
  assert.throws(() => d.get(order.id), /DEPLOYMENT_CHANGED/)
  e.put('deployment', record.id, record)
  const version = e.must('recipe_version', v.id)
  e.put('recipe_version', v.id, { ...version, name: 'changed outside approval' })
  assert.throws(() => d.get(order.id), /RECIPE_CHANGED/)
}))
test('underlying template retirement or content drift still blocks pinned recipe execution', () => {
  for (const cause of ['retire', 'content']) fixture((e, s, d) => {
    const v = publish(e, s), order = d.create('operator', input(e.all('node')[0].id, v.id), 'recipe-drift-order')
    const template = e.must('template', v.choice.template_ids[0])
    if (cause === 'retire') e.retire('approver', template.id)
    else e.put('template', template.id, { ...template, content: { ...template.content, root_level: 'changed' } })
    assert.throws(() => s.usableVersion(v.id))
    if (cause === 'retire') { assert.equal(d.get(order.id).can_prepare, false); assert.throws(() => d.prepare('operator', order.id)) }
    else { d.prepare('operator', order.id); assert.throws(() => d.approve('approver', order.id), /PLAN_CHANGED/) }
    assert.equal(e.all('job').length, 0); assert.equal(s.list().versions.find(r => r.id === v.id).usable, false)
  })
})
test('recipe/work-order namespaces and unknown job retirement never release or resubmit', () => fixture((e, s, d) => {
  const draft = s.draft('operator', { name: '隔離方案', description: '', choice: choice(e) }, 'shared-recipe-key')
  const v = s.publish('approver', draft.id, { digest: draft.digest, revision: draft.revision })
  const order = d.create('operator', { ...input(e.all('node')[0].id, v.id), scenario: 'submit-unknown' }, 'shared-recipe-key')
  for (let i = 0; i < 3; i++) stage(d, order.id)
  const before = e.details(d.get(order.id).phases[2].job.id)
  s.retire('approver', v.id); d.get(order.id); d.list()
  assert.deepEqual(e.details(before.job.id), before)
  assert.equal(e.owner(d.get(order.id).node), before.job.id)
  assert.equal(e.all('job').length, 3); assert.equal(d.get(order.id).can_run, false)
}))
test('recipe provenance and draft/version records survive isolated reopen without new jobs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-recipe-reopen-')), file = join(dir, 'test.sqlite')
  let now = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => now); let s = new RecipeService(e), d = new DeploymentCenter(e)
    const v = publish(e, s), order = d.create('operator', input(e.all('node')[0].id, v.id), 'recipe-reopen-key')
    d.prepare('operator', order.id); d.approve('approver', order.id); s.retire('approver', v.id)
    const source = d.get(order.id).recipe, count = e.all('recipe_version').length
    e.close(); e = null; now += 1000; e = new Engine(file, () => now); s = new RecipeService(e); d = new DeploymentCenter(e)
    assert.deepEqual(d.get(order.id).recipe, source); assert.equal(e.all('job').length, 0)
    assert.equal(s.version(v.id).state, 'retired'); assert.equal(e.all('recipe_version').length, count)
    assert.equal(d.run('operator', order.id).completed_count, 1)
  } finally {
    e?.close(); assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('sim-recipe-reopen-'))
    rmSync(dir, { recursive: true })
  }
})
