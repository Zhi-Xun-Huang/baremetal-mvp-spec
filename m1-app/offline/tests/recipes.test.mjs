// Contract tests for the W-06 slice-7 recipe center. RecipeService itself lands with parent
// integration in offline/recipes.mjs; until then this file cannot execute. All fixtures are
// synthetic sim-* seeds from the offline Engine; no real snapshot, credential or network input.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename, resolve } from 'node:path'
import { Engine, digest } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'

const kinds = ['raid', 'configdrive', 'erase', 'acceptance']
const semantic = record => ({ family_id: record.family_id, name: record.name, description: record.description, choice: record.choice, refs: record.refs })
const choice = e => ({
  image_id: 'sim-image-os',
  template_ids: kinds.map(kind => e.templates().find(t => t.kind === kind).id),
  timeout_profile_id: 'sim-timeout-default-v1',
  acceptance_profile_id: 'sim-acceptance-basic-v1',
})
const input = (e, over = {}) => ({ name: '標準部署配方', description: '核心整機配方', choice: choice(e), ...over })
const fixture = run => {
  const e = new Engine(), r = new RecipeService(e)
  try { run(e, r) } finally { e.close() }
}
const draft = (r, e, over = {}, key = 'recipe-fixture-key-1') => r.draft('operator', input(e, over), key)
const publish = (r, e, id, actor = 'approver') => {
  const d = r.draftView(id)
  return r.publish(actor, id, { digest: d.digest, revision: d.revision })
}

test('draft fixes choice/refs/family with the semantic digest; the same key replays the same draft even after publish', () => fixture((e, r) => {
  const first = draft(r, e)
  assert.match(first.id, /^sim-[a-zA-Z0-9-]+$/); assert.ok(first.id.length <= 120)
  assert.match(first.family_id, /^sim-recipe-family-/)
  assert.equal(first.state, 'draft'); assert.equal(first.revision, 1); assert.equal(first.base_id, null)
  assert.equal(first.created_by, 'sim-operator')
  assert.deepEqual(first.choice, input(e).choice)
  assert.equal(first.refs.templates.length, 4)
  assert.equal(first.digest, digest(semantic(first)))
  assert.equal(e.all('recipe_admission').length, 1)
  assert.equal(e.all('job').length, 0); assert.equal(e.all('plan').length, 0); assert.equal(e.all('approval').length, 0)
  const version = publish(r, e, first.id)
  assert.equal(version.version, 1)
  const replay = r.draft('operator', input(e), 'recipe-fixture-key-1')
  assert.equal(replay.id, first.id); assert.equal(replay.state, 'published'); assert.equal(replay.published_id, version.id)
  assert.equal(replay.digest, first.digest)
  assert.equal(e.all('recipe_admission').length, 1)
  assert.throws(() => r.draft('operator', { ...input(e), name: '改過的配方' }, 'recipe-fixture-key-1'), /IDEMPOTENCY_CONFLICT/)
  assert.throws(() => r.draft('operator', input(e), 'short'), /IDEMPOTENCY_KEY_REQUIRED/)
}))

test('edit is revision-controlled, re-fixes refs and updates the digest; stale revision and published drafts conflict', () => fixture((e, r) => {
  const d = draft(r, e)
  const edited = r.edit('operator', d.id, { name: d.name, description: d.description, choice: { ...d.choice, timeout_profile_id: 'sim-timeout-short-v1' }, revision: 1 })
  assert.equal(edited.revision, 2)
  assert.equal(edited.refs.profiles.timeout.id, 'sim-timeout-short-v1')
  assert.notEqual(edited.digest, d.digest)
  assert.equal(edited.digest, digest(semantic(edited)))
  assert.throws(() => r.edit('operator', d.id, { name: d.name, description: d.description, choice: d.choice, revision: 1 }), /RECIPE_DRAFT_CONFLICT/)
  const v = publish(r, e, d.id)
  assert.throws(() => r.edit('operator', d.id, { name: d.name, description: d.description, choice: d.choice, revision: 2 }), /RECIPE_DRAFT_CONFLICT/)
  const stored = r.draftView(d.id)
  assert.equal(stored.state, 'published'); assert.equal(stored.published_id, v.id)
  assert.equal(stored.revision, 2); assert.equal(stored.digest, edited.digest)
}))

test('recipe roles: only operator drafts and edits, only an approver publishes and retires', () => fixture((e, r) => {
  const denied = fn => assert.throws(fn, error => error.code === 'ACCESS_DENIED' && error.status === 403)
  denied(() => r.draft('viewer', input(e), 'viewer-draft-key-1'))
  denied(() => r.draft('approver', input(e), 'approver-draft-key-1'))
  const d = draft(r, e)
  denied(() => r.edit('viewer', d.id, { name: 'x', description: '', choice: choice(e), revision: 1 }))
  assert.equal(r.draftView(d.id).revision, 1)
  denied(() => r.publish('operator', d.id, { digest: d.digest, revision: d.revision }))
  denied(() => r.publish('viewer', d.id, { digest: d.digest, revision: d.revision }))
  const v = publish(r, e, d.id)
  denied(() => r.retire('operator', v.id))
  denied(() => r.retire('viewer', v.id))
  assert.equal(r.version(v.id).state, 'published')
}))

test('publish binds the exact digest+revision into an immutable version and never creates a job', () => fixture((e, r) => {
  const d = draft(r, e)
  assert.throws(() => r.publish('approver', d.id, { digest: 'sha256:wrong', revision: d.revision }), /RECIPE_CHANGED|RECIPE_DRAFT_CONFLICT/)
  assert.throws(() => r.publish('approver', d.id, { digest: d.digest, revision: d.revision + 1 }), /RECIPE_DRAFT_CONFLICT/)
  const v = publish(r, e, d.id)
  assert.equal(v.version, 1); assert.equal(v.state, 'published')
  assert.equal(v.created_by, 'sim-operator'); assert.equal(v.published_by, 'sim-approver')
  assert.equal(v.digest, digest({ ...semantic(v), version: v.version }))
  assert.deepEqual(v.choice, d.choice); assert.deepEqual(v.refs, d.refs)
  assert.equal(r.draftView(d.id).published_id, v.id)
  assert.equal(e.all('job').length, 0); assert.equal(e.all('plan').length, 0); assert.equal(e.all('approval').length, 0)
  const jobs = e.all('job'), plans = e.all('plan'), approvals = e.all('approval')
  assert.equal(r.publish('approver', d.id, { digest: d.digest, revision: d.revision }).id, v.id)
  assert.throws(() => r.publish('approver', d.id, { digest: d.digest, revision: d.revision + 1 }), /RECIPE_DRAFT_CONFLICT|RECIPE_CHANGED/)
  assert.deepEqual(e.all('job'), jobs); assert.deepEqual(e.all('plan'), plans); assert.deepEqual(e.all('approval'), approvals)
  assert.equal(e.all('recipe_version').length, 1)
}))

test('a based draft continues the base family as v2 while v1 stays byte-identical and drafts never follow latest', () => fixture((e, r) => {
  const v1 = publish(r, e, draft(r, e).id)
  const based = draft(r, e, { name: '改良配方', base_id: v1.id }, 'recipe-based-key-1')
  assert.equal(based.base_id, v1.id); assert.equal(based.family_id, v1.family_id)
  const view = r.draftView(based.id)
  assert.notEqual(view.diff.before, null)
  assert.deepEqual(view.diff.before, semantic(v1))
  assert.deepEqual(view.diff.after, semantic(based))
  const fresh = draft(r, e, { name: '獨立新家族' }, 'recipe-fresh-key-1')
  assert.notEqual(fresh.family_id, v1.family_id)
  assert.throws(() => r.draft('operator', input(e, { base_id: 'sim-recipe-version-missing' }), 'recipe-base-missing-key'), /NOT_FOUND/)
  const v2 = publish(r, e, based.id)
  assert.equal(v2.version, 2); assert.equal(v2.family_id, v1.family_id)
  assert.deepEqual(r.version(v1.id), v1)
  const freshView = r.draftView(fresh.id)
  assert.equal(freshView.state, 'draft')
  assert.equal(freshView.digest, digest(semantic(freshView)))
  assert.notEqual(freshView.family_id, v1.family_id)
  assert.deepEqual(e.all('recipe_version').map(x => x.version).sort(), [1, 2])
}))

test('retire keeps history readable and digest-valid but no longer usable; replay does not revive', () => fixture((e, r) => {
  const d = draft(r, e), v = publish(r, e, d.id)
  const retired = r.retire('approver', v.id)
  assert.equal(retired.state, 'retired')
  const historical = r.version(v.id)
  assert.equal(historical.state, 'retired')
  assert.equal(historical.digest, digest({ ...semantic(historical), version: historical.version }))
  assert.deepEqual(historical.choice, v.choice)
  assert.throws(() => r.usableVersion(v.id), /RECIPE_NOT_PUBLISHED/)
  const list = r.list()
  assert.equal(list.versions[0].usable, false)
  assert.equal(typeof list.versions[0].blocked_reason, 'string')
  const replay = r.publish('approver', d.id, { digest: d.digest, revision: d.revision })
  assert.equal(replay.id, v.id); assert.equal(replay.state, 'retired')
  assert.equal(r.version(v.id).state, 'retired')
  assert.equal(e.all('recipe_version').length, 1)
}))

test('template/content and profile drift block usability, edit and new drafts while the list still classifies honestly', () => fixture((e, r) => {
  const d = draft(r, e), v = publish(r, e, d.id)
  assert.equal(r.usableVersion(v.id).id, v.id)
  const editable = draft(r, e, { name: '未發布待修改' }, 'recipe-edit-drift-key')
  const template = e.get('template', v.refs.templates[0].id)
  e.put('template', template.id, { ...template, digest: 'sha256:tampered' })
  assert.throws(() => r.usableVersion(v.id), /RECIPE_INPUT_CHANGED/)
  assert.throws(() => r.edit('operator', editable.id, { name: editable.name, description: editable.description, choice: editable.choice, revision: editable.revision }), /RECIPE_INPUT_CHANGED/)
  assert.throws(() => draft(r, e, { name: '漂移後新配方' }, 'recipe-drift-key-2'), /RECIPE_INPUT_CHANGED|RECIPE_CHANGED/)
  e.put('template', template.id, template)
  assert.equal(r.publish('approver', d.id, { digest: d.digest, revision: d.revision }).id, v.id)
  const profile = e.get('profile', 'sim-acceptance-basic-v1')
  e.put('profile', profile.id, { ...profile, digest: 'sha256:profile-drift' })
  assert.throws(() => draft(r, e, { name: '設定檔漂移配方' }, 'recipe-drift-key-3'), /PROFILE_CHANGED|RECIPE_INPUT_CHANGED/)
  const list = r.list()
  assert.equal(list.runtime.storage_unavailable, false)
  assert.equal(list.versions[0].usable, false)
  assert.equal(typeof list.versions[0].blocked_reason, 'string')
  assert.ok(list.drafts.some(x => x.id === d.id))
}))

test('strict shapes, sim-only IDs, text bounds and plain JSON are enforced without leaking into storage errors', () => fixture((e, r) => {
  const four = choice(e).template_ids
  const bad = over => () => r.draft('operator', { ...input(e), ...over }, 'recipe-shape-key-1')
  assert.throws(bad({ choice: { ...choice(e), template_ids: four.slice(0, 3) } }), /SCHEMA_INVALID/)
  assert.throws(bad({ choice: { ...choice(e), template_ids: [four[0], four[0], four[2], four[3]] } }), /SCHEMA_INVALID/)
  assert.throws(bad({ choice: { ...choice(e), image_id: 'real-ubuntu-22-04' } }), /SCHEMA_INVALID/)
  assert.throws(bad({ choice: { ...choice(e), image_id: 'sim-image-missing' } }), /NOT_FOUND/)
  assert.throws(bad({ name: '' }), /SCHEMA_INVALID/)
  assert.throws(bad({ name: 'x'.repeat(81) }), /SCHEMA_INVALID/)
  assert.throws(bad({ name: '壞<名字>' }), /SCHEMA_INVALID/)
  assert.throws(bad({ description: 'x'.repeat(501) }), /SCHEMA_INVALID/)
  assert.throws(bad({ description: 'bad\x00control' }), /SCHEMA_INVALID/)
  assert.throws(bad({ extra: 1 }), /SCHEMA_INVALID/)
  assert.throws(() => r.draft('operator', input(e), 'k'), /IDEMPOTENCY_KEY_REQUIRED/)
  const multiline = draft(r, e, { description: '第一行\n第二行' }, 'recipe-multiline-key')
  assert.equal(multiline.description, '第一行\n第二行')
  assert.throws(() => r.edit('operator', multiline.id, { name: multiline.name, description: multiline.description, choice: multiline.choice, revision: 0 }), /SCHEMA_INVALID/)
  assert.throws(() => r.edit('operator', multiline.id, { name: multiline.name, description: multiline.description, choice: multiline.choice, revision: '1' }), /SCHEMA_INVALID/)
  assert.throws(() => r.edit('operator', multiline.id, { name: multiline.name, description: multiline.description, choice: multiline.choice, revision: 99 }), /RECIPE_DRAFT_CONFLICT/)
}))

test('publish commit failure rolls back cleanly, latches read-only storage and persists no version', () => fixture((e, r) => {
  const d = draft(r, e)
  e.beforeCommit = () => { throw new Error('fixed recipe publish commit failure') }
  assert.throws(() => publish(r, e, d.id), /STORAGE_UNAVAILABLE/)
  assert.equal(e.all('recipe_version').length, 0)
  assert.equal(r.draftView(d.id).state, 'draft')
  assert.equal(r.list().runtime.storage_unavailable, true)
  assert.throws(() => draft(r, e, {}, 'recipe-after-failure-key'), /STORAGE_UNAVAILABLE/)
  assert.throws(() => r.retire('approver', 'sim-recipe-version-x'), /STORAGE_UNAVAILABLE/)
  assert.equal(e.all('job').length, 0)
}))

test('drafts and versions survive restart read-only; reads mutate nothing and no implicit job appears', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-recipe-restart-')), file = join(dir, 'test.sqlite')
  let now = Date.parse('2026-10-14T00:00:00Z'), e
  try {
    e = new Engine(file, () => now); let r = new RecipeService(e)
    const d = draft(r, e), v = publish(r, e, d.id)
    const v2 = publish(r, e, draft(r, e, { name: '第二版配方', base_id: v.id }, 'recipe-restart-key-2').id)
    r.retire('approver', v.id)
    const before = { drafts: e.all('recipe_draft'), versions: e.all('recipe_version'), admissions: e.all('recipe_admission') }
    e.close(); e = null; now += 1000; e = new Engine(file, () => now); r = new RecipeService(e)
    assert.deepEqual(e.all('recipe_draft'), before.drafts)
    assert.deepEqual(e.all('recipe_version'), before.versions)
    assert.deepEqual(e.all('recipe_admission'), before.admissions)
    assert.equal(e.all('job').length, 0)
    const snapshot = () => JSON.stringify([e.all('recipe_draft'), e.all('recipe_version'), e.all('recipe_admission'), e.all('job')])
    const frozen = snapshot()
    const list = r.list()
    assert.equal(list.versions.length, 2)
    const usable = list.versions.filter(x => x.usable)
    assert.equal(usable.length, 1); assert.equal(usable[0].version, 2)
    assert.equal(list.versions.find(x => x.version === 1).usable, false)
    r.draftView(d.id); r.version(v.id); r.usableVersion(usable[0].id); r.list()
    assert.equal(snapshot(), frozen)
    assert.equal(r.version(v.id).state, 'retired')
    assert.equal(r.version(v2.id).state, 'published')
  } finally {
    e?.close()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('sim-recipe-restart-'))
    rmSync(dir, { recursive: true })
  }
})

test('ABA edits require the exact newest revision even when the semantic digest returns to its original value', () => fixture((e, r) => {
  const d = draft(r, e)
  r.edit('operator', d.id, { name: d.name, description: '中途改動', choice: d.choice, revision: 1 })
  const restored = r.edit('operator', d.id, { name: d.name, description: d.description, choice: d.choice, revision: 2 })
  assert.equal(restored.digest, d.digest); assert.equal(restored.revision, 3)
  assert.throws(() => r.publish('approver', d.id, { digest: d.digest, revision: 1 }), /RECIPE_DRAFT_CONFLICT/)
  assert.equal(r.publish('approver', d.id, { digest: restored.digest, revision: 3 }).version, 1)
}))

test('each family starts at v1 and cache replay survives underlying input retirement without revalidating availability', () => fixture((e, r) => {
  const first = draft(r, e), v1 = publish(r, e, first.id)
  const v2 = publish(r, e, draft(r, e, { base_id: v1.id }, 'recipe-family-v2-key').id)
  const other = publish(r, e, draft(r, e, { name: '另一個系列' }, 'recipe-other-family-key').id)
  assert.equal(v2.version, 2); assert.equal(other.version, 1)
  e.retire('approver', v1.choice.template_ids[0])
  assert.equal(r.draft('operator', input(e), 'recipe-fixture-key-1').id, first.id)
  assert.equal(r.publish('approver', first.id, { digest: first.digest, revision: first.revision }).id, v1.id)
  assert.equal(r.list().versions.length, 3); assert.ok(r.list().versions.every(v => v.usable === false))
}))

test('semantic edits, not a changed digest field alone, block publication without storage latch or new version', () => fixture((e, r) => {
  const d = draft(r, e), template = e.must('template', d.choice.template_ids[0])
  e.put('template', template.id, { ...template, content: { ...template.content, root_level: 'unsupported' } })
  assert.throws(() => r.publish('approver', d.id, { digest: d.digest, revision: d.revision }), /RECIPE_INPUT_CHANGED/)
  assert.equal(e.runtimeStatus().blocked, false); assert.equal(e.all('recipe_version').length, 0)
}))
