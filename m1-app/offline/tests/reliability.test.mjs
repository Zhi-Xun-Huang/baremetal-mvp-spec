import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename, resolve } from 'node:path'
import { Engine } from '../engine.mjs'
import { DomainError } from '../policy.mjs'
const epoch = 1_800_000_000_000
const refs = e => ({ image_id: 'sim-image-os', template_ids: e.templates().slice(0, 4).map(t => t.id) })
const plan = (e, extra = {}) => e.plan('operator', { ...refs(e), node_id: e.all('node')[0].id, operation: 'node_manage', fault: 'success', ...extra })
const approval = (e, p) => e.approve('approver', p.id, { digest: p.digest })
const submit = (e, p, a = approval(e, p), key = p.id) => e.submit('operator', { plan_id: p.id, approval_id: a.id }, key)
function diskTest(run) {
  const directory = mkdtempSync(join(tmpdir(), 'aidc-reliability-'))
  let engine
  const open = (time, opts) => (engine = new Engine(join(directory, 'test.sqlite'), time, opts))
  const close = () => { engine?.close(); engine = null }
  try { run(open, close) }
  finally {
    close()
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
    assert.ok(basename(directory).startsWith('aidc-reliability-'))
    rmSync(directory, { recursive: true }) // exact test-owned temporary directory only
  }
}
test('profiles are frozen into digest; short profile supplies a durable 30-second deadline', () => {
  let time = epoch
  const e = new Engine(':memory:', () => time)
  try {
    const standard = plan(e), short = plan(e, { timeout_profile_id: 'sim-timeout-short-v1' })
    assert.notEqual(standard.digest, short.digest)
    assert.equal(short.refs.profiles.timeout.version, 1)
    assert.equal(short.refs.profiles.acceptance.id, 'sim-acceptance-basic-v1')
    assert.equal(Date.parse(short.expires_at) - Date.parse(short.created_at), 900000)
    const job = submit(e, short), started = e.advance('operator', job.id)
    assert.equal(Date.parse(started.steps[0].deadline) - Date.parse(started.steps[0].started_at), 30000)
    const before = e.must('node', job.node_id)
    time += 30000
    const unknown = e.advance('operator', job.id)
    assert.equal(unknown.reason, 'DEADLINE_EXCEEDED')
    assert.equal(unknown.fence, 'quarantined')
    assert.equal(unknown.steps[0].submission_count, 1)
    assert.deepEqual(e.must('node', job.node_id), before)
  } finally { e.close() }
})
test('expired plan cannot be rearmed by moving the clock backwards', () => {
  let time = epoch
  const e = new Engine(':memory:', () => time)
  try {
    const p = plan(e)
    time += 16 * 60000
    assert.throws(() => approval(e, p), /APPROVAL_EXPIRED/)
    time = epoch - 60000
    assert.throws(() => approval(e, p), /CLOCK_UNCERTAIN/)
    assert.equal(e.dashboard().runtime.blocked, true)
    assert.ok(e.eligibility(p.node_id).every(item => !item.allowed && item.reasons.includes('CLOCK_UNCERTAIN')))
    time = epoch + 24 * 60000
    assert.throws(() => e.observe('operator', p.node_id), /CLOCK_UNCERTAIN/)
    assert.equal(e.all('job').length, 0)
  } finally { e.close() }
})
test('clock rollback during a running step changes no result/evidence and keeps its fence', () => {
  let time = epoch
  const e = new Engine(':memory:', () => time)
  try {
    const j = submit(e, plan(e)); e.advance('operator', j.id)
    const before = e.details(j.id), node = e.must('node', j.node_id)
    time -= 1
    assert.throws(() => e.advance('operator', j.id), /CLOCK_UNCERTAIN/)
    assert.deepEqual(e.details(j.id), before)
    assert.deepEqual(e.must('node', j.node_id), node)
    assert.equal(e.owner(node), j.id)
  } finally { e.close() }
})
test('forward wall jump versus monotonic time, and monotonic regression, latch CLOCK_UNCERTAIN', () => {
  for (const fault of ['forward-wall', 'backward-mono', 'invalid-mono']) {
    let time = epoch, mono = 1000
    const e = new Engine(':memory:', () => time, { monotonic: () => mono })
    try {
      const p = plan(e)
      if (fault === 'forward-wall') { time += 60000; mono += 1 }
      if (fault === 'backward-mono') mono--
      if (fault === 'invalid-mono') mono = NaN
      assert.throws(() => approval(e, p), /CLOCK_UNCERTAIN/)
      assert.equal(e.dashboard().runtime.reason, 'CLOCK_UNCERTAIN')
      assert.equal(e.all('job').length, 0)
    } finally { e.close() }
  }
})
test('nonfinite or throwing clocks reject mutation and eligibility without raw RangeError/500', () => {
  for (const invalid of [NaN, Infinity, -Infinity, -1, 1.1, '1800000000000', () => { throw new Error('clock failure') }]) {
    let time = epoch
    const e = new Engine(':memory:', () => typeof time === 'function' ? time() : time)
    try {
      const node = e.all('node')[0]
      time = invalid
      assert.ok(e.eligibility(node.id).every(item => !item.allowed))
      assert.throws(() => e.observe('operator', node.id), /CLOCK_UNCERTAIN/)
      assert.equal(e.must('node', node.id).revision, node.revision)
    } finally { e.close() }
  }
})
test('clock fault watermark/latch persists across restart; restoring time does not clear it', () => diskTest((open, close) => {
  let time = epoch
  let e = open(() => time), p = plan(e)
  time -= 100
  assert.throws(() => approval(e, p), /CLOCK_UNCERTAIN/)
  close(); time = epoch + 1000; e = open(() => time)
  assert.equal(e.dashboard().runtime.reason, 'CLOCK_UNCERTAIN')
  assert.throws(() => e.register('operator', { name: 'sim-no-reset' }), /CLOCK_UNCERTAIN/)
}))
test('future and invalid stored observations detected on startup even with existing watermark', () => {
  for (const value of [new Date(epoch + 86400000).toISOString(), 'not-a-timestamp']) diskTest((open, close) => {
    let e = open(() => epoch), node = e.all('node')[0]
    node.observed_at = value; e.put('node', node.id, node)
    close(); e = open(() => epoch + 1000)
    assert.equal(e.runtimeStatus().reason, 'CLOCK_UNCERTAIN')
    assert.throws(() => plan(e), /CLOCK_UNCERTAIN/)
    assert.equal(e.must('node', node.id).observed_at, value)
  })
})
test('future inventory is not fresh and invalid frozen expiry fails closed', () => {
  const e = new Engine(':memory:', () => epoch)
  try {
    const node = e.all('node')[0]
    node.provision = 'manageable'
    node.inventory = { collected_at: new Date(epoch + 60000).toISOString(), generation: node.generation, node_revision: node.revision }
    e.put('node', node.id, node)
    assert.ok(plan(e, { operation: 'native_erase' }).reasons.includes('INVENTORY_STALE'))
    const p = plan(e, { operation: 'power_on' }); p.expires_at = 'invalid'; e.put('plan', p.id, p)
    assert.throws(() => approval(e, p), /CLOCK_UNCERTAIN/)
  } finally { e.close() }
})
test('commit failure rolls back approval consumption, idempotency, both fences and events', () => diskTest((open, close) => {
  let armed = false, time = epoch
  let e = open(() => time, { beforeCommit() { if (armed) throw new Error('synthetic persistence fault') } })
  const p = plan(e), a = approval(e, p), node = e.all('node')[0], beforeAudit = e.auditList()
  armed = true
  assert.throws(() => submit(e, p, a), /STORAGE_UNAVAILABLE/)
  assert.equal(e.must('approval', a.id).consumed_by, null)
  assert.equal(e.all('job').length, 0)
  assert.equal(e.owner(node), null)
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM idempotency').get().n, 0)
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0)
  assert.deepEqual(e.auditList(), beforeAudit)
  assert.throws(() => submit(e, p, a), /STORAGE_UNAVAILABLE/)
  close(); time += 1000; e = open(() => time)
  assert.equal(e.dashboard().runtime.reason, 'STORAGE_UNAVAILABLE')
  assert.throws(() => plan(e), /STORAGE_UNAVAILABLE/)
}))
test('effect persistence failure rolls back node/step/artifact together and never resubmits', () => {
  let armed = false
  const e = new Engine(':memory:', () => epoch, { beforeCommit() { if (armed) throw new Error('synthetic full disk') } })
  try {
    const j = submit(e, plan(e)); e.advance('operator', j.id)
    const node = e.must('node', j.node_id), details = e.details(j.id)
    armed = true
    assert.throws(() => e.advance('operator', j.id), /STORAGE_UNAVAILABLE/)
    assert.deepEqual(e.details(j.id), details)
    assert.deepEqual(e.must('node', j.node_id), node)
    assert.equal(e.owner(node), j.id)
    assert.equal(e.must('job', j.id).steps[0].submission_count, 1)
    assert.throws(() => e.advance('operator', j.id), /STORAGE_UNAVAILABLE/)
  } finally { e.close() }
})
test('BEGIN/COMMIT failures and rollback failure latch unavailable without masking with raw SQL error', () => {
  for (const stage of ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']) {
    const e = new Engine(':memory:', () => epoch)
    try {
      const original = e.db.exec.bind(e.db)
      e.db.exec = sql => { if (sql === stage) throw new Error('synthetic SQLite fault'); return original(sql) }
      if (stage === 'ROLLBACK') assert.throws(() => e.tx(() => { throw new Error('first failure') }), /STORAGE_UNAVAILABLE/)
      else assert.throws(() => e.observe('operator', e.all('node')[0].id), /STORAGE_UNAVAILABLE/)
      e.db.exec = original
      assert.equal(e.runtimeStatus().reason, 'STORAGE_UNAVAILABLE')
      assert.throws(() => e.observe('operator', e.all('node')[0].id), /STORAGE_UNAVAILABLE/)
    } finally { e.close() }
  }
})
test('legacy plans without pinned profiles stay historical and cannot execute', () => {
  const e = new Engine(':memory:', () => epoch)
  try {
    const p = plan(e), j = submit(e, p)
    delete p.refs.profiles; e.put('plan', p.id, p)
    assert.throws(() => approval(e, p), /LEGACY_PROFILE_UNPINNED/)
    const blocked = e.advance('operator', j.id)
    assert.equal(blocked.state, 'blocked')
    assert.equal(blocked.reason, 'LEGACY_PROFILE_UNPINNED')
    assert.equal(blocked.steps[0].submission_count, 0)
    assert.equal(e.owner(e.all('node')[0]), null)
  } finally { e.close() }
})
test('profile drift before claim blocks; drift after claim quarantines without fabricated completion', () => {
  for (const started of [false, true]) {
    const e = new Engine(':memory:', () => epoch)
    try {
      const j = submit(e, plan(e)); if (started) e.advance('operator', j.id)
      const p = e.must('profile', 'sim-timeout-default-v1'); p.content.step_timeout_ms = 1000; e.put('profile', p.id, p)
      const result = e.advance('operator', j.id)
      assert.equal(result.reason, 'PROFILE_CHANGED')
      assert.equal(result.state, started ? 'reconciling' : 'blocked')
      assert.equal(result.steps[0].submission_count, started ? 1 : 0)
      assert.equal(result.fence, started ? 'quarantined' : 'released')
      assert.equal(e.all('artifact').length, 0)
    } finally { e.close() }
  }
})
test('cancelled plan cannot receive another approval or job, but same-key replay is original', () => {
  const e = new Engine(':memory:', () => epoch)
  try {
    const p = plan(e), a1 = approval(e, p), a2 = approval(e, p), j = submit(e, p, a1)
    e.stop('operator', j.id)
    assert.throws(() => approval(e, p), /PLAN_ALREADY_SUBMITTED/)
    assert.throws(() => submit(e, p, a2, 'new-other-key'), /PLAN_ALREADY_SUBMITTED/)
    assert.equal(submit(e, p, a1).id, j.id)
    assert.equal(e.all('job').length, 1)
  } finally { e.close() }
})
test('changed pinned IPA or template contents block execution before claim', () => {
  for (const kind of ['image', 'template']) {
    const e = new Engine(':memory:', () => epoch)
    try {
      const j = submit(e, plan(e))
      const key = kind === 'image' ? 'sim-image-ipa_kernel' : 'sim-template-configdrive-1'
      const record = e.must(kind, key)
      if (kind === 'image') record.digest = 'sha256:corrupt'
      else record.content.hostname = 'sim-tampered'
      e.put(kind, key, record)
      const result = e.advance('operator', j.id)
      assert.equal(result.state, 'blocked'); assert.equal(result.steps[0].submission_count, 0)
    } finally { e.close() }
  }
})

test('fault-marker save failure immediately returns STORAGE_UNAVAILABLE, not the earlier domain rejection', () => {
  const e = new Engine(':memory:', () => epoch)
  try {
    const put = e.put.bind(e)
    e.put = (kind, key, value) => { if (kind === 'meta' && !e.db.isTransaction) throw new Error('synthetic fault-marker failure'); return put(kind, key, value) }
    assert.throws(() => e.tx(() => { throw new DomainError('PLAN_CHANGED', 409) }), error => error.code === 'STORAGE_UNAVAILABLE' && error.status === 503)
    e.put = put
    assert.equal(e.runtimeStatus().reason, 'STORAGE_UNAVAILABLE')
    assert.throws(() => plan(e), /STORAGE_UNAVAILABLE/)
  } finally { e.close() }
})
test('legacy alert timestamp in the future latches startup without inventing a fresh result', () => diskTest((open, close) => {
  let e = open(() => epoch)
  e.put('alert', 'sim-legacy-alert', { id: 'sim-legacy-alert', time: new Date(epoch + 86400000).toISOString() })
  e.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('meta', 'runtime')
  close(); e = open(() => epoch + 1000)
  assert.equal(e.runtimeStatus().reason, 'CLOCK_UNCERTAIN')
  assert.equal(e.get('alert', 'sim-legacy-alert').time, new Date(epoch + 86400000).toISOString())
}))
