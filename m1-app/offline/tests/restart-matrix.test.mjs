import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { Engine } from '../engine.mjs'

// Every case owns its synthetic database and advances the injected clock on reopen.
function isolated(run) {
  const testdir = mkdtempSync(join(tmpdir(), 'sim-restart-matrix-'))
  const path = join(testdir, 'test.sqlite')
  let time = Date.parse('2026-10-13T00:00:00.000Z')
  let engine
  const fixture = {
    get engine() { return engine },
    restart() {
      engine.close()
      engine = null
      time += 1000
      engine = new Engine(path, () => time)
      return engine
    },
  }
  try {
    engine = new Engine(path, () => time)
    run(fixture)
  } finally {
    try { engine?.close() }
    finally {
      assert.equal(dirname(resolve(testdir)), resolve(tmpdir()))
      assert.ok(basename(testdir).startsWith('sim-restart-matrix-'))
      rmSync(testdir, { recursive: true })
    }
  }
}

function submit(engine, operation = 'node_manage', fault = 'success') {
  const node = engine.all('node')[0]
  const plan = engine.plan('operator', {
    node_id: node.id, operation, fault, image_id: 'sim-image-os',
    template_ids: engine.all('template').filter(t => t.state === 'published').map(t => t.id),
  })
  assert.equal(plan.state, 'frozen', JSON.stringify(plan.reasons))
  const approval = engine.approve('approver', plan.id, { digest: plan.digest })
  const input = { plan_id: plan.id, approval_id: approval.id }
  const key = 'sim-restart-' + plan.id
  const job = engine.submit('operator', input, key)
  return { node, plan, approval, input, key, job }
}

function complete(engine, job) {
  for (let tick = 0; tick < 40 && ['queued', 'running'].includes(job.state); tick++) {
    job = engine.advance('operator', job.id)
  }
  assert.ok(['succeeded', 'failed', 'blocked', 'cancelled'].includes(job.state))
  return job
}

test('queued restart preserves consumed approval, idempotency and fence without dispatch', () => isolated(f => {
  const { node, plan, approval, input, key, job } = submit(f.engine)
  const consumed = f.engine.get('approval', approval.id)
  const events = f.engine.eventList(job.id)
  const engine = f.restart()
  assert.deepEqual(engine.get('job', job.id), job)
  assert.deepEqual(engine.get('plan', plan.id), plan)
  assert.deepEqual(engine.get('approval', approval.id), consumed)
  assert.equal(consumed.consumed_by, job.id)
  assert.equal(engine.owner(node), job.id)
  assert.deepEqual(engine.eventList(job.id), events)
  assert.deepEqual(engine.submit('operator', input, key), job)
  assert.throws(() => engine.submit('operator', input, key + '-new'), /APPROVAL_CONSUMED/)
  assert.throws(() => engine.submit('operator', { ...input, approval_id: 'sim-other' }, key), /IDEMPOTENCY_CONFLICT/)
  assert.equal(engine.all('job').length, 1)
}))

test('running restart quarantines without resending or changing start, deadline and count', () => isolated(f => {
  const { node, job } = submit(f.engine)
  const running = f.engine.advance('operator', job.id)
  assert.equal(running.state, 'running')
  assert.equal(running.steps[0].submission_count, 1)
  const engine = f.restart()
  const recovered = engine.get('job', job.id)
  assert.equal(recovered.state, 'reconciling')
  assert.equal(recovered.fence, 'quarantined')
  assert.equal(engine.owner(node), job.id)
  assert.deepEqual(recovered.steps, running.steps.map((step, index) => index === 0 ? { ...step, status: 'unknown' } : step))
  assert.throws(() => engine.advance('operator', job.id), /STATE_NOT_ALLOWED/)
  assert.deepEqual(engine.get('job', job.id), recovered)
  assert.equal(engine.eventList(job.id).filter(event => event.type === 'intent_sending').length, 1)
}))

test('unknown awaiting_operator gate and bounded restart events survive repeated reopen', () => isolated(f => {
  const { node, job } = submit(f.engine, 'node_manage', 'unknown-submit')
  const unknown = f.engine.advance('operator', job.id)
  assert.equal(unknown.state, 'reconciling')
  assert.equal(unknown.steps[0].status, 'unknown')
  f.restart()
  const waiting = f.engine.reconcile('operator', job.id)
  assert.equal(waiting.state, 'awaiting_operator')
  const events = f.engine.eventList(job.id)
  const observations = []
  for (let restart = 0; restart < 3; restart++) {
    const engine = f.restart()
    observations.push({ job: engine.get('job', job.id), events: engine.eventList(job.id), owner: engine.owner(node) })
    assert.throws(() => engine.advance('operator', job.id), /STATE_NOT_ALLOWED/)
  }
  // Deliberate regression requirement: reopening must not reset the manual gate
  // or append another restart event for an already quarantined unknown job.
  assert.deepEqual(observations, Array.from({ length: 3 }, () => ({ job: waiting, events, owner: job.id })))
}))

test('terminal succeeded, failed, blocked and cancelled results survive restart unchanged', () => {
  for (const state of ['succeeded', 'failed', 'blocked', 'cancelled']) isolated(f => {
    if (state === 'failed') complete(f.engine, submit(f.engine).job)
    const { job } = state === 'failed'
      ? submit(f.engine, 'inventory_inspect', 'inspect-failed') : submit(f.engine)
    let terminal
    if (state === 'cancelled') terminal = f.engine.stop('operator', job.id)
    else if (state === 'blocked') {
      const node = f.engine.get('node', job.node_id)
      f.engine.put('node', node.id, { ...node, revision: node.revision + 1 })
      terminal = f.engine.advance('operator', job.id)
    } else terminal = complete(f.engine, job)
    assert.equal(terminal.state, state)
    assert.equal(terminal.original_result, state === 'succeeded' || state === 'failed' ? state : 'unknown')
    const events = f.engine.eventList(job.id)
    const artifacts = f.engine.all('artifact')
    for (let restart = 0; restart < 2; restart++) {
      const engine = f.restart()
      assert.deepEqual(engine.get('job', job.id), terminal)
      assert.deepEqual(engine.eventList(job.id), events)
      assert.deepEqual(engine.all('artifact'), artifacts)
      assert.equal(engine.owner(engine.get('node', job.node_id)), null)
    }
  })
})

test('same key returns the original job after reconciling and terminal restart', () => {
  for (const state of ['reconciling', 'succeeded']) isolated(f => {
    const { job, input, key, approval } = submit(f.engine)
    const before = state === 'succeeded' ? complete(f.engine, job) : f.engine.advance('operator', job.id)
    const engine = f.restart()
    const recovered = engine.get('job', job.id)
    assert.equal(recovered.state, state)
    const events = engine.eventList(job.id)
    assert.deepEqual(engine.submit('operator', input, key), recovered)
    assert.equal(recovered.id, before.id)
    assert.equal(engine.get('approval', approval.id).consumed_by, job.id)
    assert.equal(engine.all('job').length, 1)
    assert.deepEqual(engine.eventList(job.id), events)
  })
})

test('durable event sequences strictly increase and preserve the prefix across restart', () => isolated(f => {
  const { job } = submit(f.engine)
  f.engine.advance('operator', job.id)
  const prefix = f.engine.eventList(job.id)
  f.restart()
  f.engine.reconcile('operator', job.id)
  f.engine.stop('operator', job.id)
  const events = f.engine.eventList(job.id)
  assert.deepEqual(events.slice(0, prefix.length), prefix)
  assert.ok(events.length > prefix.length)
  assert.equal(new Set(events.map(event => event.seq)).size, events.length)
  for (let index = 0; index < events.length; index++) {
    assert.equal(events[index].job_id, job.id)
    assert.ok(Number.isSafeInteger(events[index].seq))
    assert.ok(events[index].seq > (index === 0 ? 0 : events[index - 1].seq))
  }
}))
