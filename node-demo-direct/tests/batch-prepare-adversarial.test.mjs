import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { readyBatchAction } from '../server/batch-ready.mjs'
import { batchDigest, publicBatchPlan } from '../server/batch-plan.mjs'
import { createBatchActionRegistry } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { inspectBatchAction } from '../server/batch-inspect.mjs'

const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
const disabledDispatch = { deploy: true, inspect: true, ready: true, prepare: true, dispatch: false }
const errorCode = (fn, code) => assert.throws(fn, error => error.code === code)
async function until(predicate) {
  for (let n = 0; n < 500; n++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('Synthetic prepare did not settle')
}
function noPilot(fn) {
  const previous = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  try { return fn() }
  finally { if (previous === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = previous }
}
function record(controller, action, status = 'completed', extra = {}) {
  const planId = randomUUID(), jobId = randomUUID()
  controller.store.plan({ id: planId, action, cycleNumber: controller.store.cycleNumber(), ...extra })
  controller.store.begin({ id: jobId, planId, action, title: 'Synthetic ' + action, idem: randomUUID() })
  controller.store.status(jobId, status)
  return jobId
}

function prepareRig(t, { count = 2, refresh = true, concurrency = 1, action: jobAction = 'prepare' } = {}) {
  let cleanup
  t.after(async () => { await cleanup?.() })
  const base = noPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls, gates, snapshotGates } = base
  const Bridge = fleet.legacy.bridge.constructor
  const rows = [], snapshots = new Map(), physical = new Map()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const inventory = nodeUuid => ({ report_sha256: 'b'.repeat(64), report: {
    schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid, run_id: randomUUID(), captured_at: new Date(Date.now()).toISOString(),
    cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
    system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
    coverage: { disks: 'complete' }, disks: { status: 'complete', devices: physical.get(nodeUuid) },
  } })
  const factory = profile => {
    const bridge = new Bridge({ profile, transport: async (action, payload) => {
      calls.push({ action, nodeUuid: profile.nodeUuid, payload })
      if (action === 'snapshot') {
        await snapshotGates.get(profile.nodeUuid)?.promise
        return { ok: true, snapshot: { ...structuredClone(snapshots.get(profile.nodeUuid)), checkedAt: new Date(Date.now()).toISOString() } }
      }
      if (action === 'catalog' && jobAction === 'deploy') {
        return { ok: true, catalog: { images: [image], checkedAt: new Date().toISOString() } }
      }
      assert.equal(action, jobAction)
      const outcome = await gates.get(profile.nodeUuid).promise
      if (outcome?.ok === false) return outcome
      const snapshot = snapshots.get(profile.nodeUuid)
      snapshot.node.provision_state = 'manageable'; snapshot.node.power_state = 'power off'
      snapshot.vifs = []
      return { ok: true, result: { snapshot: { ...structuredClone(snapshot), checkedAt: new Date(Date.now()).toISOString() } } }
    } })
    bridge.resume = async jobId => {
      calls.push({ action: 'resume', nodeUuid: profile.nodeUuid, jobId })
      return { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }
  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = true; fleet.batchInspectEnabled = true; fleet.batchReadyEnabled = true; fleet.batchPrepareEnabled = true; fleet.batchDispatchEnabled = true
  const nodes = Array.from({ length: count }, (_, index) => {
    const nodeUuid = randomUUID(), name = 'node-' + String.fromCharCode(97 + index)
    const disks = [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme',
      size_bytes: 1e12, status: 'complete', read_only: false, removable: false }]
    physical.set(nodeUuid, disks)
    const profile = { nodeUuid, nodeName: name, registeredNode: true, inventoryOnly: !refresh,
      disks: refresh ? disks : [], ...(refresh ? { storageApproval: { runId: randomUUID() } } : {}),
      approvedImages: [image], ip: '10.0.0.' + (11 + index), mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0') }
    const row = { profile, displayName: name }; rows.push(row); fleet.attach(row)
    const controller = fleet.controllers.get(nodeUuid), checkedAt = new Date(Date.now()).toISOString()
    snapshots.set(nodeUuid, { checkedAt, node: { uuid: nodeUuid, name, provision_state: refresh ? 'active' : 'enroll',
      power_state: refresh ? 'power on' : 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: refresh ? [{ ID: randomUUID() }] : [] })
    controller.store.set('snapshot', snapshots.get(nodeUuid)); controller.connected = true; controller.checkedAt = checkedAt
    if (refresh) {
      for (const action of ['inspect', 'erase']) record(controller, action)
      controller.store.set('inventory', inventory(nodeUuid))
      controller.store.set('catalog', { images: [image], checkedAt, error: null })
    }
    gates.set(nodeUuid, deferred())
    return controller
  })
  store.set('registeredNodes', rows)
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  const input = { members: nodes.map(c => ({ nodeUuid: c.profile.nodeUuid })), concurrency }
  const make = (forceOffFallback = undefined, members = input.members) => fleet.batchPlan({ ...input, members, forceOffFallback }, 'operator-A', 'prepare').plan
  const executions = () => calls.filter(call => call.action === jobAction)
  const finish = index => gates.get(nodes[index].profile.nodeUuid).resolve({ ok: true })
  // Registered before the shared rig cleanup so pending synthetic promises cannot
  // attempt a real transport or write a closed Store on test teardown.
  cleanup = async () => {
    fleet.dispatcher.stop()
    for (const gate of snapshotGates.values()) gate.resolve()
    snapshotGates.clear()
    for (const gate of gates.values()) gate.resolve({ ok: true })
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => nodes.filter(c => fleet.controllers.get(c.profile.nodeUuid) === c).every(c => !['running','queued'].includes(c.store.unresolved()?.status) && !c.refreshPromise))
  }
  return { fleet, calls, gates, nodes, snapshots, inventory, input, image, make, executions, finish }
}

const idOf = (r, i = 0) => r.nodes[i].profile.nodeUuid
const preflight = r => r.fleet.batchPreflight({ nodeUuids: [idOf(r)] }, 'prepare').nodes[0]
function change(r, patch, i = 0) {
  const snapshot = r.snapshots.get(idOf(r, i))
  Object.assign(snapshot.node, patch)
  r.nodes[i].store.set('snapshot', snapshot)
}
function confirm(r, plan, features = disabledDispatch) {
  const input = consent(plan)
  if (['batch_inspect', 'batch_ready'].includes(plan.action)) delete input.overwriteDisks
  return r.fleet.batchConfirm(input, 'operator-A', features)
}
function replacePlan(db, saved, updateDigest = false) {
  if (updateDigest) {
    const { digest, ...fields } = publicBatchPlan(saved)
    saved.digest = batchDigest(fields)
  }
  db.db.prepare('UPDATE batch_plans SET digest=?,value=? WHERE id=?')
    .run(saved.digest, JSON.stringify(saved), saved.id)
}

const parityCases = [
  ...['active', 'deploying', 'available', 'manageable', 'enroll', 'manage failed']
    .map(state => [state, r => change(r, { provision_state: state })]),
  ['maintenance', r => change(r, { maintenance: true })],
  ['inventoryOnly enroll', () => {}, false],
  ['inventoryOnly manage failed', r => change(r, { provision_state: 'manage failed', maintenance: true }), false],
  ['accepted', r => r.nodes[0].store.set('acceptance', { at: new Date().toISOString() })],
  ['quarantine from another action', r => record(r.nodes[0], 'erase', 'unknown'), true, 'JOB_UNKNOWN'],
  ['quarantine from prepare', r => record(r.nodes[0], 'prepare', 'unknown'), true, 'JOB_UNKNOWN'],
  ['burnin open', r => r.nodes[0].store.set('burninOpen', { jobId: randomUUID() }), true, 'BURNIN_OPEN'],
  ['failed prepare retry', r => record(r.nodes[0], 'prepare', 'failed')],
  ['failed prepare from prior cycle', r => {
    record(r.nodes[0], 'prepare', 'failed')
    r.nodes[0].store.set('cycleNumber', 2)
  }],
  ['completed prepare from prior cycle', r => {
    record(r.nodes[0], 'prepare')
    r.nodes[0].store.set('cycleNumber', 2)
  }],
]
for (const [name, mutate, refresh = true, additional] of parityCases) {
  test('eligibility tracks the real single-node stage: ' + name, t => {
    const r = prepareRig(t, { count: 1, refresh })
    mutate(r)
    const stage = r.nodes[0].state().stages.find(s => s.id === 'prepare')
    const row = preflight(r)
    const expected = [
      ...(additional ? [additional] : []),
      ...(!stage.enabled ? ['PREPARE_STAGE_UNAVAILABLE'] : []),
      ...(stage.retryOf ? ['PREPARE_RETRY_SINGLE_NODE'] : []),
    ]
    assert.deepEqual(row.reasons.map(x => x.code).sort(), expected.sort())
    assert.equal(row.eligible, expected.length === 0)
    if (!stage.enabled) assert.equal(row.reasons.find(x => x.code === 'PREPARE_STAGE_UNAVAILABLE').message, stage.reason)
    assert.equal(Boolean(r.make()), row.eligible)
    assert.equal(r.executions().length, 0)
  })
}

for (const key of ['overwriteDisks', 'exclusiveWindow']) {
  for (const value of [false, 'true', null, undefined]) {
    test('consent rejects ' + key + '=' + JSON.stringify(value), t => {
      const r = prepareRig(t, { count: 1 }), p = r.make()
      const input = { ...consent(p), [key]: value }
      if (value === undefined) delete input[key]
      errorCode(() => r.fleet.batchConfirm(input, 'operator-A'), 'BATCH_CONSENT_REQUIRED')
      assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
      assert.equal(r.executions().length, 0)
    })
  }
}
for (const confirmation of ['prepare 2', 'PREPARE 1', ' PREPARE 2', 'PREPARE 2 ', 'PREPARE　2', 'PREPARE 02', '']) {
  test('confirmation rejects ' + JSON.stringify(confirmation), t => {
    const r = prepareRig(t), p = r.make()
    errorCode(() => r.fleet.batchConfirm({ ...consent(p), confirmation }, 'operator-A'), 'BATCH_CONSENT_REQUIRED')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  })
}
for (const forceOffFallback of [true, false, 'true', null]) {
  test('confirmation rejects injected fallback ' + JSON.stringify(forceOffFallback), t => {
    const r = prepareRig(t, { count: 1 }), p = r.make(false)
    errorCode(() => r.fleet.batchConfirm({ ...consent(p), forceOffFallback }, 'operator-A'), 'BATCH_CONSENT_REQUIRED')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  })
}

for (const flag of [false, true]) {
  test('every parallel child receives the frozen fallback ' + flag, async t => {
    const r = prepareRig(t, { count: 3, concurrency: 3 })
    const spies = r.nodes.map(c => t.mock.method(c, 'execute', c.execute.bind(c)))
    const p = r.make(flag), input = consent(p)
    const { batchId } = r.fleet.batchConfirm(input, 'operator-A')
    await until(() => r.executions().length === 3)
    r.nodes.forEach((c, i) => {
      assert.equal(spies[i].mock.callCount(), 1)
      const [executeInput] = spies[i].mock.calls[0].arguments
      assert.equal(executeInput.forceOffFallback, flag)
      assert.equal(executeInput.exclusiveWindow, true)
      assert.equal(executeInput.overwriteDisks, true)
      const call = r.executions().find(item => item.nodeUuid === c.profile.nodeUuid)
      assert.equal(call.payload.forceOffFallback, flag ? true : undefined)
      r.finish(i)
    })
    await until(() => r.fleet.batchGet(batchId).status === 'completed')
    assert.equal(r.fleet.batchConfirm(input, 'operator-A').batchId, batchId)
    assert.equal(r.fleet.batchDispatcher().start(batchId), false)
    assert.equal(r.executions().length, 3)
  })
}

for (const phase of ['confirm', 'admission', 'private request']) {
  test('false fallback cannot be escalated by stored tampering at ' + phase, async t => {
    const r = prepareRig(t, { count: 1 }), p = r.make(false), db = r.fleet.batchDatabase()
    const confirmed = phase === 'confirm' ? null : confirm(r, p)
    const saved = db.plan(p.id).plan
    if (phase === 'private request') saved.request.forceOffFallback = true
    else saved.forceOffFallback = true
    replacePlan(db, saved)
    if (!confirmed) {
      errorCode(() => confirm(r, p), 'BATCH_DIGEST_MISMATCH')
      assert.equal(db.plan(p.id).consumed, false)
    } else {
      const spy = t.mock.method(r.nodes[0], 'execute', r.nodes[0].execute.bind(r.nodes[0]))
      assert.equal(r.fleet.batchDispatcher().start(confirmed.batchId), true)
      await until(() => r.fleet.batchGet(confirmed.batchId).status === 'partial')
      assert.equal(r.fleet.batchGet(confirmed.batchId).members[0].resultCode,
        phase === 'private request' ? 'BATCH_MEMBER_DRIFT' : 'BATCH_DIGEST_MISMATCH')
      assert.equal(spy.mock.callCount(), 0)
    }
    assert.equal(r.executions().length, 0)
  })
}

function parallelPlan(r, action) {
  if (action === 'prepare') return r.make(false)
  for (const [index, node] of r.nodes.entries()) {
    record(node, 'prepare')
    if (action === 'deploy') record(node, 'ready')
    change(r, { provision_state: action === 'deploy' ? 'available' : 'manageable', power_state: 'power off' }, index)
  }
  const input = action === 'deploy'
    ? { ...r.input, imageId: r.image.id, template: '#cloud-config\nusers: []\n',
      members: r.input.members.map((member, index) => ({ ...member,
        storageTarget: { kind: 'disk', memberWwns: [r.nodes[index].profile.disks[0].wwn] } })) }
    : r.input
  return r.fleet.batchPlan(input, 'operator-A', action).plan
}

for (const [action, outcome] of [
  ['prepare', 'failed'], ['prepare', 'unknown'],
  ['deploy', 'failed'], ['deploy', 'unknown'],
  ['inspect', 'unknown'], ['ready', 'unknown'],
]) {
  test(action + ' parallel admission cannot execute after another child becomes ' + outcome, async t => {
    const r = prepareRig(t, { count: 3, concurrency: 2, action })
    const [, sibling] = r.nodes
    const db = r.fleet.batchDatabase()
    const gate = deferred()
    let childPlan
    const prepare = sibling.prepare.bind(sibling)
    t.mock.method(sibling, 'prepare', async (...args) => {
      childPlan = await prepare(...args)
      await gate.promise
      return childPlan
    })
    const spy = t.mock.method(sibling, 'execute', sibling.execute.bind(sibling))
    const plan = parallelPlan(r, action)
    assert.ok(plan)
    const { batchId } = confirm(r, plan, { ...disabledDispatch, dispatch: true })
    const batch = () => r.fleet.batchGet(batchId)
    try {
      await until(() => childPlan && batch().members[0].status === 'running')
      assert.equal(batch().members[1].status, 'admitting')
      assert.equal(spy.mock.callCount(), 0)
      r.gates.get(idOf(r)).resolve({ ok: false, jobStatus: outcome, writesStarted: true, reason: 'SYN_STOP' })
      await until(() => batch().status === 'draining' && batch().members[0].status === outcome)
      assert.equal(batch().members[2].status, 'pending')
      assert.equal(db.reserved(idOf(r, 2)), true)
    } finally {
      gate.resolve()
    }
    await until(() => r.fleet.batchDispatcher().tasks.size === 0)
    assert.deepEqual({
      siblingExecute: spy.mock.callCount(),
      transportNodes: r.executions().map(call => call.nodeUuid),
    }, { siblingExecute: 0, transportNodes: [idOf(r)] }, 'no new execute or prepare transport after the stop was durable')
    await until(() => batch().status === 'needs_reconciliation')
    const [first, blocked] = batch().members
    assert.equal(first.status, outcome)
    assert.equal(db.reserved(idOf(r)), true)
    if (outcome === 'unknown') assert.equal(r.nodes[0].store.unresolved()?.id, first.jobId)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
    assert.equal(blocked.message, '批次已停止，這台未送出')
    assert.equal(blocked.childPlanId, childPlan.id)
    assert.equal(blocked.jobId, null)
    assert.equal(db.reserved(idOf(r, 1)), false)
    assert.equal(sibling.store.getPlan(childPlan.id).consumed, false)
    assert.equal(batch().members[2].status, 'pending')
  })
}

test('the last check blocks cancellation during synchronous child verification', async t => {
  const r = prepareRig(t, { count: 1 }), [node] = r.nodes, db = r.fleet.batchDatabase()
  const actions = createBatchActionRegistry(), prepare = actions.requireId('prepare')
  const registry = createBatchActionRegistry([deployBatchAction, inspectBatchAction, readyBatchAction, {
    ...prepare,
    verify(context) {
      prepare.verify(context)
      r.fleet.batchCancel(context.id)
    },
  }])
  r.fleet.batchActionRegistry = registry
  db.actions = registry
  const spy = t.mock.method(node, 'execute', node.execute.bind(node))
  const { batchId } = r.fleet.batchConfirm(consent(r.make(false)), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  const [blocked] = r.fleet.batchGet(batchId).members
  assert.equal(blocked.resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(blocked.status, 'blocked')
  assert.equal(node.store.getPlan(blocked.childPlanId).consumed, false)
  assert.equal(db.reserved(idOf(r)), false)
  assert.equal(spy.mock.callCount(), 0)
  assert.equal(r.executions().length, 0)
})

test('post-prepare check preserves the reservation of an admission already marked unknown', async t => {
  const r = prepareRig(t, { count: 1 }), [node] = r.nodes, db = r.fleet.batchDatabase()
  const gate = deferred(), prepare = node.prepare.bind(node)
  let childPlan
  t.mock.method(node, 'prepare', async (...args) => {
    childPlan = await prepare(...args)
    await gate.promise
    return childPlan
  })
  const spy = t.mock.method(node, 'execute', node.execute.bind(node))
  const { batchId } = r.fleet.batchConfirm(consent(r.make(false)), 'operator-A')
  const member = () => r.fleet.batchGet(batchId).members[0]
  try {
    await until(() => childPlan && member().status === 'admitting')
    db.unknownAction(batchId)
    assert.equal(member().status, 'unknown')
  } finally {
    gate.resolve()
  }
  await until(() => r.fleet.batchDispatcher().tasks.size === 0)
  assert.equal(member().status, 'unknown')
  assert.equal(member().resultCode, 'BATCH_ACTION_UNKNOWN')
  assert.equal(db.reserved(idOf(r)), true)
  assert.equal(node.store.getPlan(childPlan.id).consumed, false)
  assert.equal(spy.mock.callCount(), 0)
  assert.equal(r.executions().length, 0)
})

for (const oldRegistry of [false, true]) {
  test('interrupted false-fallback prepare stays fenced without replay; registry rollback=' + oldRegistry, async t => {
    const r = prepareRig(t, { count: 3, concurrency: 2 }), db = r.fleet.batchDatabase()
    const p = r.make(false)
    const all = r.fleet.batchActionRegistry ?? createBatchActionRegistry()
    const old = createBatchActionRegistry([deployBatchAction, inspectBatchAction, readyBatchAction])
    const use = actions => { r.fleet.batchActionRegistry = actions; db.actions = actions }
    if (oldRegistry) {
      use(old)
      errorCode(() => confirm(r, p), 'BATCH_ACTION_UNKNOWN')
      assert.equal(db.plan(p.id).consumed, false)
      use(all)
    }
    const { batchId } = confirm(r, p), c = r.nodes[0], jobId = randomUUID()
    const batch = () => r.fleet.batchGet(batchId)
    const spies = r.nodes.map(node => t.mock.method(node, 'execute', node.execute.bind(node)))
    assert.equal(db.start(batchId), true)
    const started = db.claim(batchId)
    const child = await c.prepare('prepare')
    db.childPlan(started.id, child.id)
    c.store.begin({ id: jobId, planId: child.id, action: 'prepare', title: 'Synthetic started', idem: started.child_idem })
    c.store.status(jobId, 'unknown')
    assert.equal(db.running(started.id, jobId), true)
    assert.equal(db.claim(batchId).node_uuid, idOf(r, 1))
    if (oldRegistry) use(old)
    db.recover(r.fleet.controllers)
    assert.equal(batch().status, 'paused_restart')
    assert.deepEqual(batch().members.map(m => m.status), ['unknown', 'unknown', 'pending'])
    assert.equal(db.reserved(idOf(r)), true)
    assert.equal(db.reserved(idOf(r, 1)), true)
    assert.equal(db.reserved(idOf(r, 2)), true)
    assert.equal(r.fleet.batchDispatcher().start(batchId), false)
    if (oldRegistry) {
      errorCode(() => r.fleet.batchReconcile(batchId), 'BATCH_ACTION_UNKNOWN')
      assert.equal(r.calls.filter(call => call.action === 'resume').length, 0)
      // The old registry cannot project an interrupted admission with no job.
      // Recover that member with the current adapter before testing close on rollback.
      use(all)
    }
    const result = await r.fleet.batchReconcile(batchId)
    assert.deepEqual(result.members.map(m => m.status), ['unknown', 'blocked', 'pending'])
    assert.deepEqual(r.calls.filter(call => call.action === 'resume'), [{ action: 'resume', nodeUuid: idOf(r), jobId }])
    assert.equal(db.reserved(idOf(r)), true)
    assert.equal(db.reserved(idOf(r, 1)), false)
    assert.equal(db.reserved(idOf(r, 2)), true)
    if (oldRegistry) use(old)
    assert.equal(r.fleet.batchCancel(batchId).members[2].status, 'cancelled')
    assert.equal(r.fleet.batchClose(batchId, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' }).status, 'closed_unresolved')
    assert.equal(r.fleet.batchBlocker(), null)
    assert.equal(c.store.unresolved().id, jobId)
    assert.equal(db.plan(p.id).plan.forceOffFallback, false)
    assert.equal(r.executions().length, 0)
    assert.deepEqual(spies.map(spy => spy.mock.callCount()), [0, 0, 0])
  })
}

test('explicit retry requires a new plan and a new forced-shutdown opt-in', async t => {
  const r = prepareRig(t, { count: 1 }), c = r.nodes[0]
  const original = r.make(false)
  const { batchId } = r.fleet.batchConfirm(consent(original), 'operator-A')
  await until(() => r.executions().length === 1)
  change(r, { provision_state: 'manageable', power_state: 'power off' })
  r.gates.get(idOf(r)).resolve({ ok: false, jobStatus: 'failed', reason: 'SYN_FAIL' })
  await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
  assert.equal(r.fleet.batchDatabase().reserved(idOf(r)), true)
  assert.equal(r.fleet.batchCancel(batchId).status, 'partial')
  assert.equal(r.fleet.batchDatabase().reserved(idOf(r)), false)
  assert.equal(r.make(true), null)
  assert.ok(preflight(r).reasons.some(reason => reason.code === 'PREPARE_RETRY_SINGLE_NODE'))
  await c.refresh()
  const child = await r.fleet.forNode(idOf(r)).prepare('prepare')
  assert.ok(child.retryOf)
  r.gates.set(idOf(r), deferred())
  const { jobId } = await r.fleet.forNode(idOf(r)).execute({ planId: child.id, confirmation: child.confirmation,
    exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
  await until(() => r.executions().length === 2)
  assert.ok(r.executions().every(call => call.payload.forceOffFallback === undefined))
  r.finish(0)
  await until(() => c.store.getJob(jobId).status === 'completed')
})

for (const [field, before, after] of [
  ['power_state', 'power on', 'power off'],
  ['power_state', 'power off', 'power on'],
  ['provision_state', 'active', 'manageable'],
]) {
  for (const phase of ['confirm', 'admission']) {
    test(`warn-only projection cannot hide ${field} ${before} -> ${after} at ${phase}`, async t => {
      const r = prepareRig(t, { count: 1 }), c = r.nodes[0], db = r.fleet.batchDatabase()
      change(r, { [field]: before })
      const p = r.make(), saved = db.plan(p.id).plan
      saved.members[0].warnings = [{ code: 'SYN_OLD_WARNING', message: 'Stored display wording' }]
      replacePlan(db, saved, true)
      const batch = phase === 'admission' ? confirm(r, saved) : null
      change(r, { [field]: after })
      if (!batch) {
        errorCode(() => confirm(r, saved), 'BATCH_PLAN_DRIFT')
        assert.equal(db.plan(p.id).consumed, false)
      } else {
        const spy = t.mock.method(c, 'execute', c.execute.bind(c))
        assert.equal(r.fleet.batchDispatcher().start(batch.batchId), true)
        await until(() => r.fleet.batchGet(batch.batchId).status === 'partial')
        assert.equal(r.fleet.batchGet(batch.batchId).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
        assert.equal(spy.mock.callCount(), 0)
      }
      assert.deepEqual(db.plan(p.id).plan, saved)
      assert.equal(r.executions().length, 0)
    })
  }
}

test('changed warning copy alone survives confirmation and admission with the original frozen digest', async t => {
  const r = prepareRig(t, { count: 1 }), p = r.make(), db = r.fleet.batchDatabase(), saved = db.plan(p.id).plan
  saved.members[0].warnings = [{ ...saved.members[0].warnings[0], message: 'Old display wording' }]
  replacePlan(db, saved, true)
  assert.notEqual(saved.digest, p.digest)
  assert.notDeepEqual(preflight(r).warnings, saved.members[0].warnings)
  const { batchId } = r.fleet.batchConfirm(consent(saved), 'operator-A')
  await until(() => r.executions().length === 1)
  r.finish(0)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  assert.deepEqual(db.plan(p.id).plan, saved)
})

for (const phase of ['confirm', 'admission']) {
  test('prior-cycle plan cannot execute at ' + phase, async t => {
    const r = prepareRig(t, { count: 1 }), c = r.nodes[0], p = r.make()
    const batch = phase === 'admission' ? confirm(r, p) : null
    c.store.set('cycleNumber', 2)
    assert.equal(preflight(r).eligible, true)
    if (!batch) {
      errorCode(() => confirm(r, p), 'BATCH_PLAN_DRIFT')
      assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
    } else {
      assert.equal(r.fleet.batchDispatcher().start(batch.batchId), true)
      await until(() => r.fleet.batchGet(batch.batchId).status === 'partial')
      assert.equal(r.fleet.batchGet(batch.batchId).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
    }
    assert.equal(r.executions().length, 0)
  })
}

for (const action of ['deploy', 'inspect', 'ready']) {
  for (const prepareFirst of [false, true]) {
    test(`global dispatch excludes ${action} and prepare, prepare first=${prepareFirst}`, async t => {
      const r = prepareRig(t), c = r.nodes[1], db = r.fleet.batchDatabase()
      record(c, 'prepare')
      change(r, { provision_state: 'manageable', power_state: 'power off' }, 1)
      const member = r.input.members[1]
      let input = { members: [member] }
      if (action === 'deploy') {
        record(c, 'ready')
        change(r, { provision_state: 'available' }, 1)
        input = { imageId: r.image.id, template: '#cloud-config\nusers: []\n',
          members: [{ ...member, storageTarget: { kind: 'disk', memberWwns: [c.profile.disks[0].wwn] } }] }
      }
      const other = r.fleet.batchPlan(input, 'operator-A', action).plan
      const prepare = r.make(false, [r.input.members[0]])
      const [first, second] = prepareFirst ? [prepare, other] : [other, prepare]
      assert.ok(first && second)
      const a = confirm(r, first), b = confirm(r, second)
      assert.equal(db.start(a.batchId), true)
      assert.equal(r.fleet.batchDispatcher().start(b.batchId), false)
      assert.equal(r.fleet.batchGet(b.batchId).status, 'confirmed')
      assert.equal(db.claim(b.batchId), null)
      await assert.rejects(r.fleet.forNode(idOf(r, 1)).prepare('prepare'), e => e.code === 'BATCH_IN_PROGRESS')
      assert.equal(r.executions().length, 0)
    })
  }
}

test('two confirmed plans cannot reserve the same node', t => {
  const r = prepareRig(t, { count: 1 }), a = r.make(false), b = r.make(true)
  confirm(r, a)
  errorCode(() => confirm(r, b), 'BATCH_NODE_RESERVED')
  assert.equal(r.fleet.batchDatabase().plan(b.id).consumed, false)
  assert.equal(r.executions().length, 0)
})

test('active prepare fences hardware writes and reserved disk approvals but permits an unreserved approval', async t => {
  const r = prepareRig(t), id = idOf(r, 1), db = r.fleet.batchDatabase()
  r.fleet.revokeStorageApproval(id)
  r.nodes[1].store.set('inventory', r.inventory(id))
  const p = r.make(false, [r.input.members[0]]), { batchId } = r.fleet.batchConfirm(consent(p), 'operator-A')
  await until(() => r.executions().length === 1)
  const bridge = r.nodes[0].bridge, frozen = db.plan(p.id)
  errorCode(() => r.fleet.revokeStorageApproval(idOf(r)), 'BATCH_NODE_RESERVED')
  await assert.rejects(r.fleet.forNode(id).prepare('prepare'), e => e.code === 'BATCH_IN_PROGRESS')
  await assert.rejects(r.fleet.forNode(id).execute({}), e => e.code === 'BATCH_IN_PROGRESS')
  const approval = r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id, { planId: approval.id, confirmation: approval.confirmation })
  assert.ok(r.fleet.controllers.get(id).profile.storageApproval)
  assert.equal(r.nodes[0].bridge, bridge)
  assert.deepEqual(db.plan(p.id), frozen)
  r.finish(0)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
})


async function httpRig(t,flags={}){
  const r=prepareRig(t,{count:1}),csrf='SYN-T62',auth={getSessionFromRequest:req=>req.headers.cookie==='SYN'?{username:'operator-A',csrf}:null}
  const server=createApi(r.fleet,{port:0,auth,batchDeploy:true,batchPrepare:true,batchDispatch:false,...flags})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
  const call=(path,body,headers={},method='POST',raw=false)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/demo-api/'+path,method,headers:{Cookie:'SYN','Content-Type':'application/json','X-Demo-CSRF':csrf,'X-Demo-Node':randomUUID(),...headers}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:res.statusCode,body:JSON.parse(text),text})})})
    req.on('error',reject);req.end(body===undefined?undefined:raw?body:JSON.stringify(body))
  });return {...r,call}
}
for(const endpoint of ['preflight','plans'])test('HTTP prepare '+endpoint+' security, parser and limits',async t=>{
  const r=await httpRig(t),path='batch/prepare/'+endpoint,body=endpoint==='plans'?r.input:{nodeUuids:[idOf(r)]}
  for(const [headers,status]of [[{Cookie:''},401],[{'X-Demo-CSRF':'wrong'},403],[{Host:'synthetic.invalid'},403],[{Origin:'https://synthetic.invalid'},403],[{'Content-Type':'application/json-evil'},415],[{'Content-Type':'text/plain'},415]])assert.equal((await r.call(path,body,headers)).status,status)
  for(const raw of ['{','null','[]','1','{"__proto__":{"polluted":true}}','{"constructor":{"prototype":{"polluted":true}}}'])assert.equal((await r.call(path,raw,{},'POST',true)).status,400)
  assert.equal({}.polluted,undefined)
  assert.equal((await r.call(path,' '.repeat(endpoint==='plans'?1024*1024+1:12001),{},'POST',true)).status,413)
  assert.equal((await r.call(path,undefined,{},'GET')).status,404)
  assert.equal((await r.call(path,body,{},'PUT')).status,404)
  assert.equal((await r.call(path,body,{'Content-Type':'application/json; charset=utf-8'})).status,200)
  assert.equal(r.executions().length,0)
})
for(const suffix of ['Prepare/preflight','prepare/preflight/','%70repare/plans','prepare/%70lans','prepare/../prepare/plans','prepare//plans','prepare/plans%2f','prepare/execute','unknown/plans'])test('HTTP path is explicit '+suffix,async t=>{
  const r=await httpRig(t);assert.equal((await r.call('batch/'+suffix,{})).status,404);assert.equal(r.calls.length,0)
})
for(const flags of [{batchDeploy:false,batchPrepare:false},{batchDeploy:false,batchPrepare:true},{batchDeploy:true,batchPrepare:false}])test('HTTP disabled flags '+JSON.stringify(flags),async t=>{
  const r=await httpRig(t,flags),p=r.make()
  for(const e of ['preflight','plans'])assert.equal((await r.call('batch/prepare/'+e,{})).status,404)
  const reply=await r.call('batch-deploy/execute',consent(p))
  assert.equal(reply.status,flags.batchDeploy?409:404);assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false);assert.equal(r.executions().length,0)
})
for(const endpoint of ['preflight','plans'])for(const status of [undefined,500])test(`HTTP ${endpoint} internal error status=${status} is masked`,async t=>{
  const r=await httpRig(t);r.fleet[endpoint==='plans'?'batchPlan':'batchPreflight']=()=>{throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'),status?{status,code:'SYN_INTERNAL'}:{})}
  const reply=await r.call('batch/prepare/'+endpoint,endpoint==='plans'?r.input:{nodeUuids:[idOf(r)]})
  assert.equal(reply.status,status??409);assert.doesNotMatch(reply.text,/SYN_PRIVATE|\/srv\/synthetic/)
})
test('HTTP prepare enabled but dispatch disabled confirms without starting hardware',async t=>{
  const r=await httpRig(t),p=(await r.call('batch/prepare/plans',r.input)).body.plan
  const reply=await r.call('batch-deploy/execute',consent(p))
  assert.equal(reply.status,202);assert.equal(r.fleet.batchGet(reply.body.batchId).status,'confirmed')
  assert.equal(r.executions().length,0)
})

