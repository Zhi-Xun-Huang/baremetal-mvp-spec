import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { request } from 'node:http'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'
import { createApi } from '../server/server.mjs'

const closeInput = count => ({ acknowledgeUnknown: true, confirmation: 'CLOSE ' + count })
const assertStatus = (fn, status, code) => assert.throws(fn, error => error.status === status && (!code || error.code === code))
const deployCount = r => r.calls.filter(call => call.action === 'deploy').length

function withoutPilot(work) {
  const old = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  try { return work() }
  finally { if (old === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = old }
}

function recoveryRig(t, count = 2) {
  const base = withoutPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls } = base
  const Bridge = fleet.legacy.bridge.constructor, snapshots = new Map(), outcomes = new Map()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const factory = profile => {
    const bridge = new Bridge({ profile, transport: async (action, payload) => {
      calls.push({ nodeUuid: profile.nodeUuid, action, payload })
      assert.notEqual(action, 'deploy', 'recovery must never send a deployment')
      if (action === 'snapshot') return { ok: true, snapshot: structuredClone(snapshots.get(profile.nodeUuid)) }
      if (action === 'catalog') return { ok: true, catalog: { checkedAt: new Date().toISOString(), images: [image], error: null } }
      assert.fail('Unexpected synthetic action ' + action)
    } })
    bridge.resume = async jobId => {
      calls.push({ nodeUuid: profile.nodeUuid, action: 'resume', jobId })
      const outcome = outcomes.get(profile.nodeUuid)
      return typeof outcome === 'function' ? outcome(jobId) : outcome ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }
  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = false; fleet.batchDispatchEnabled = false
  const rows = []
  const nodes = Array.from({ length: count }, (_, index) => {
    const id = randomUUID(), captured = new Date().toISOString()
    const profile = { nodeUuid: id, nodeName: 'node-' + String.fromCharCode(65 + index), registeredNode: true,
      inventoryOnly: false, storageApproval: { runId: randomUUID() }, ip: '10.0.0.' + (10 + index),
      mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0'), approvedImages: [{ id: image.id, sha512: image.sha512 }],
      disks: [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }] }
    const row = { profile, displayName: profile.nodeName }; rows.push(row); fleet.attach(row)
    const node = fleet.controllers.get(id)
    const snapshot = { checkedAt: captured, node: { uuid: id, name: profile.nodeName, provision_state: 'available',
      power_state: 'power off', deploy_interface: 'direct', maintenance: false, automated_clean: false }, vifs: [{ ID: randomUUID() }] }
    snapshots.set(id, snapshot)
    node.store.set('snapshot', snapshot)
    node.store.set('catalog', { checkedAt: captured, images: [image], error: null })
    node.store.set('inventory', { report: { node_uuid: id, run_id: randomUUID(), captured_at: captured,
      cpu: {}, memory: {}, system: {}, gpus: { devices: [] }, disks: { devices: profile.disks } } })
    const planId = randomUUID(), jobId = randomUUID()
    node.store.plan({ id: planId, action: 'ready', cycleNumber: 1 })
    node.store.begin({ id: jobId, planId, action: 'ready', title: 'ready', idem: randomUUID() })
    node.store.status(jobId, 'completed'); node.connected = true; node.checkedAt = captured
    return node
  })
  store.set('registeredNodes', rows)
  const input = { imageId: image.id, template: defaultBatchTemplate(), concurrency: 1,
    members: nodes.map(node => ({ nodeUuid: node.profile.nodeUuid, storageTarget: { kind: 'disk', memberWwns: [node.profile.disks[0].wwn] } })) }
  const { plan } = fleet.batchPlan(input, 'operator-A')
  const confirmation = { planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
    exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() }
  const { batchId } = fleet.batchConfirm(confirmation, 'operator-A'), db = fleet.batchDatabase()
  db.db.prepare("UPDATE batch_runs SET status='paused_restart',stop_reason='BATCH_RESTART_PAUSED' WHERE id=?").run(batchId)
  function member(index) { return db.recoveryMembers(batchId)[index] }
  function setMember(index, status, reason = null) {
    db.db.prepare('UPDATE batch_members SET status=?,result_code=? WHERE id=?').run(status, reason, member(index).id)
  }
  function seed(index, { jobStatus = 'unknown', memberStatus = 'unknown', action = 'deploy', admitting = false } = {}) {
    const current = member(index), node = nodes[index], planId = randomUUID(), jobId = randomUUID()
    node.store.plan({ id: planId, action, nodeUuid: node.profile.nodeUuid, cycleNumber: 1 })
    node.store.begin({ id: jobId, planId, action, title: 'synthetic', idem: current.child_idem })
    node.store.status(jobId, jobStatus)
    db.db.prepare('UPDATE batch_members SET status=?,result_code=?,child_plan_id=?,job_id=? WHERE id=?')
      .run(admitting ? 'admitting' : memberStatus, admitting ? 'BATCH_ADMISSION_INTERRUPTED' : 'BATCH_JOB_RESTART_UNKNOWN', planId, admitting ? null : jobId, current.id)
    return { jobId, planId, node }
  }
  return { ...base, nodes, snapshots, outcomes, factory, batchId, db, seed, member, setMember, confirmation, plan, image,
    get: () => fleet.batchGet(batchId), rows }
}

test('interrupted admission without a node job alone becomes blocked, with pending nodes untouched and zero resubmits', async t => {
  const r = recoveryRig(t)
  r.setMember(0, 'admitting', 'BATCH_ADMISSION_INTERRUPTED')
  const pendingBefore = r.member(1)
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'blocked')
  assert.equal(result.members[0].resultCode, 'BATCH_ADMISSION_NOT_STARTED')
  assert.equal(r.member(0).reserved, 0)
  assert.deepEqual(r.member(1), pendingBefore)
  assert.equal(result.unresolvedCount, 1)
  assert.equal(r.calls.length, 0)
  r.fleet.batchCancel(r.batchId)
  assert.equal(r.get().status, 'partial')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('admission with an already committed running job never becomes blocked', async t => {
  const r = recoveryRig(t)
  const { jobId } = r.seed(0, { admitting: true, jobStatus: 'running' })
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].jobId, jobId)
  assert.equal(r.member(0).reserved, 1)
  assert.equal(deployCount(r), 0)
  assert.equal(r.calls.length, 0)
})

for (const outcome of ['completed','failed','unknown','throw']) test(`resume ${outcome} uses only the existing wait path and preserves correct result and fence`, async t => {
  const r = recoveryRig(t, 1), { node, jobId } = r.seed(0)
  if (outcome === 'throw') node.resumeJob = async () => { throw new Error('SYN-PRIVATE-FAILURE') }
  else r.outcomes.set(node.profile.nodeUuid, outcome === 'completed' ? { ok: true, result: {} }
    : { ok: false, jobStatus: outcome, reason: 'SYN_' + outcome.toUpperCase() })
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, outcome === 'completed' ? 'succeeded' : outcome === 'failed' ? 'failed' : 'unknown')
  assert.equal(result.status, outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'partial' : 'paused_restart')
  assert.equal(result.reconciling, false)
  assert.equal(Boolean(r.fleet.batchBlocker()), !['completed','failed'].includes(outcome))
  assert.equal(deployCount(r), 0)
  assert.ok(r.calls.every(call => ['resume'].includes(call.action) && call.jobId === jobId))
  if (outcome === 'throw') {
    node.resumeJob = async () => node.store.status(jobId, 'completed')
    assert.equal((await r.fleet.batchReconcile(r.batchId)).status, 'completed')
    assert.doesNotMatch(JSON.stringify(result), /SYN-PRIVATE-FAILURE/)
  }
})

test('single-flight merges concurrent reconciliation and close is blocked until the wait finishes', async t => {
  const r = recoveryRig(t), { node } = r.seed(0), gate = deferred()
  r.outcomes.set(node.profile.nodeUuid, () => gate.promise)
  const first = r.fleet.batchReconcile(r.batchId), second = r.fleet.batchReconcile(r.batchId)
  assert.strictEqual(first, second)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.calls.filter(call => call.action === 'resume').length, 1)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409)
  gate.resolve({ ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' })
  assert.strictEqual(await first, await second)
  assert.equal(r.get().reconciling, false)
  assert.equal(deployCount(r), 0)
})

for (const tamper of ['jobId','planId','action','idem']) test(`mismatched ${tamper} remains unknown and cannot release the global fence`, async t => {
  const r = recoveryRig(t, 1), { node, jobId } = r.seed(0, { jobStatus: 'completed' })
  if (tamper === 'jobId') r.db.db.prepare('UPDATE batch_members SET job_id=? WHERE id=?').run(randomUUID(), r.member(0).id)
  if (tamper === 'planId') r.db.db.prepare('UPDATE batch_members SET child_plan_id=? WHERE id=?').run(randomUUID(), r.member(0).id)
  if (tamper === 'action') node.store.db.prepare("UPDATE jobs SET action='inspect' WHERE id=?").run(jobId)
  if (tamper === 'idem') node.store.db.prepare('UPDATE jobs SET idem=? WHERE id=?').run(randomUUID(), jobId)
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_UNFENCED')
  assert.ok(r.fleet.batchBlocker())
  assert.equal(r.calls.length, 0)
})

test('hardware disabled reconciles bound local terminal jobs, never calls resume for unknown', async t => {
  const r = recoveryRig(t), first = r.seed(0), second = r.seed(1, { jobStatus: 'completed' })
  r.fleet.hardwareEnabled = false
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.deepEqual(result.members.map(member => member.status), ['unknown','succeeded'])
  assert.equal(first.node.store.getJob(first.jobId).status, 'unknown')
  assert.equal(second.node.store.getJob(second.jobId).status, 'completed')
  assert.equal(r.calls.length, 0)
  assert.ok(r.fleet.batchBlocker())
})

test('all bound terminal results release reservations only after explicit reconciliation', async t => {
  const r = recoveryRig(t)
  r.seed(0, { jobStatus: 'completed' })
  const { node, jobId } = r.seed(1, { jobStatus: 'failed' })
  node.store.set('jobWriteOutcome:' + jobId, { writesStarted: false, writeApplied: false })
  assert.ok(r.fleet.batchBlocker())
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.status, 'partial')
  assert.equal(result.unresolvedCount, 0)
  assert.equal(result.members[1].resultCode, 'BATCH_JOB_FAILED_NO_WRITES')
  assert.equal(r.fleet.batchBlocker(), null)
  assert.ok(r.db.recoveryMembers(r.batchId).every(member => member.reserved === 0))
  assert.equal(Object.values(result.counts).reduce((sum, count) => sum + count, 0), result.members.length)
  assert.equal(deployCount(r), 0)
})

for (const state of ['unknown','running','queued']) test(`close hands off a node with a bound ${state} job, retains its fence and permits other nodes to write`, async t => {
  const r = recoveryRig(t), { node, jobId } = r.seed(0, { jobStatus: state })
  const jobsBefore = node.store.jobs(), pendingBefore = r.nodes[1].store.jobs()
  assertStatus(() => r.fleet.assertBatchWritable(), 409)
  const result = r.fleet.batchClose(r.batchId, closeInput(1))
  assert.equal(result.status, 'closed_unresolved')
  assert.deepEqual(result.members.map(member => member.status), ['unknown','cancelled'])
  assert.equal(r.fleet.batchBlocker(), null)
  assert.equal(node.store.unresolved().id, jobId)
  assert.deepEqual(node.store.jobs(), jobsBefore)
  assert.deepEqual(r.nodes[1].store.jobs(), pendingBefore)
  assert.ok(r.db.recoveryMembers(r.batchId).every(member => member.reserved === 0))
  const attemptedPlan = randomUUID()
  node.store.plan({ id: attemptedPlan, action: 'deploy', cycleNumber: node.store.cycleNumber() })
  assert.throws(() => node.store.begin({ id: randomUUID(), action: 'deploy', title: 'synthetic', planId: attemptedPlan, idem: randomUUID() }), /已有執行中或結果未知/)
  const other = r.fleet.forNode(r.nodes[1].profile.nodeUuid)
  await other.saveAsset({ customer: 'synthetic', site: '', rack: '', owner: '', notes: '' })
  assert.equal(r.nodes[1].store.get('asset').customer, 'synthetic')
  assert.deepEqual(r.fleet.batchClose(r.batchId, closeInput(1)), result)
  assert.deepEqual(r.fleet.batchCancel(r.batchId), result)
  assert.equal(deployCount(r), 0)
})

test('close rejects bad consent, unbound or retried jobs, running members and disallowed batch states', t => {
  const r = recoveryRig(t), { node, jobId } = r.seed(0)
  for (const input of [null, [], {}, { acknowledgeUnknown: false, confirmation: 'CLOSE 1' }, closeInput(0),
    { ...closeInput(1), extra: true }, { ...closeInput(1), confirmation: 'close 1' }]) {
    assertStatus(() => r.fleet.batchClose(r.batchId, input), 400)
  }
  node.store.db.prepare('UPDATE jobs SET retried_by=? WHERE id=?').run(randomUUID(), jobId)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_UNFENCED')
  node.store.db.prepare('UPDATE jobs SET retried_by=NULL WHERE id=?').run(jobId)
  r.setMember(1, 'admitting')
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409)
  r.setMember(1, 'running')
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409)
  r.setMember(1, 'pending')
  for (const state of ['confirmed','dispatching','draining','completed','partial','cancelled']) {
    r.db.db.prepare('UPDATE batch_runs SET status=? WHERE id=?').run(state, r.batchId)
    assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409)
  }
})

test('missing node Store or missing job on an ordinary unknown never proves not-started', async t => {
  const r = recoveryRig(t)
  r.setMember(0, 'unknown', 'BATCH_JOB_RESTART_UNKNOWN')
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  const controller = r.fleet.controllers.get(r.nodes[0].profile.nodeUuid)
  r.fleet.controllers.delete(controller.profile.nodeUuid)
  r.setMember(0, 'unknown', 'BATCH_ADMISSION_INTERRUPTED')
  const missing = await r.fleet.batchReconcile(r.batchId)
  assert.equal(missing.members[0].status, 'unknown')
  assert.equal(missing.members[0].resultCode, 'BATCH_RECOVERY_READ_FAILED')
  r.fleet.controllers.set(controller.profile.nodeUuid, controller)
  assert.ok(r.fleet.batchBlocker())
  assert.equal(r.calls.length, 0)
})

function rebuildFleet(t, r) {
  r.fleet.shutdown(); r.fleet.closeChildren(); r.fleet.controllers.clear()
  const store = new Store(join(r.fleet.folder, 'demo.sqlite'))
  const profile = { nodeUuid: randomUUID(), nodeName: 'service-template', disks: [] }
  const legacy = new Controller({ store, profile, machine: { disks: [], gpus: [] }, assets: [], bridge: r.factory(profile) })
  const fleet = withoutPilot(() => new Fleet({ legacy, folder: r.fleet.folder, bridgeFactory: r.factory,
    hardwareEnabled: true, batchDeploy: true, batchDispatch: false }))
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); store.close() })
  return fleet
}

test('actual restart during reconciliation invalidates the old flight without unlocking or disturbing the new flight', async t => {
  const r = recoveryRig(t), { node } = r.seed(0), oldGate = deferred(), newGate = deferred()
  r.outcomes.set(node.profile.nodeUuid, () => oldGate.promise)
  const oldFlight = r.fleet.batchReconcile(r.batchId)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.get().reconciling, true)
  const callsBefore = r.calls.length, fleet = rebuildFleet(t, r)
  assert.equal(r.calls.length, callsBefore)
  assert.ok(fleet.batchBlocker())
  assert.equal(fleet.batchGet(r.batchId).reconciling, false)
  r.outcomes.set(node.profile.nodeUuid, () => newGate.promise)
  const newFlight = fleet.batchReconcile(r.batchId)
  await new Promise(resolve => setImmediate(resolve))
  oldGate.resolve({ ok: true, result: {} })
  assert.equal(await oldFlight, null)
  assert.equal(fleet.batchGet(r.batchId).reconciling, true)
  assertStatus(() => fleet.batchClose(r.batchId, closeInput(1)), 409)
  newGate.resolve({ ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' })
  const result = await newFlight
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.reconciling, false)
  assert.equal(deployCount(r), 0)
  assert.equal(r.calls.filter(call => call.nodeUuid === r.nodes[1].profile.nodeUuid).length, 0)
})

for (const phase of ['admitting','running']) test(`actual restart at ${phase} is reconciled from durable node jobs without deployment`, async t => {
  const r = recoveryRig(t)
  if (phase === 'admitting') r.setMember(0, 'admitting', 'BATCH_ADMISSION_INTERRUPTED')
  else r.seed(0, { memberStatus: 'running', jobStatus: 'running' })
  r.db.db.prepare("UPDATE batch_runs SET status='dispatching' WHERE id=?").run(r.batchId)
  const fleet = rebuildFleet(t, r)
  r.outcomes.set(r.nodes[0].profile.nodeUuid, { ok: true, result: {} })
  const result = await fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, phase === 'admitting' ? 'blocked' : 'succeeded')
  assert.equal(result.members[1].status, 'pending')
  assert.ok(fleet.batchBlocker())
  assert.equal(deployCount(r), 0)
  assert.equal(r.calls.filter(call => call.nodeUuid === r.nodes[1].profile.nodeUuid).length, 0)
})

test('actual restart after close retains terminal batch, node fence and writable unrelated nodes', async t => {
  const r = recoveryRig(t), { jobId } = r.seed(0)
  const closed = r.fleet.batchClose(r.batchId, closeInput(1)), fleet = rebuildFleet(t, r)
  assert.deepEqual(fleet.batchGet(r.batchId), closed)
  assert.deepEqual(fleet.batchClose(r.batchId, closeInput(1)), closed)
  assert.deepEqual(fleet.batchCancel(r.batchId), closed)
  assert.equal(fleet.batchBlocker(), null)
  assert.equal(fleet.controllers.get(r.nodes[0].profile.nodeUuid).store.unresolved().id, jobId)
  await fleet.forNode(r.nodes[1].profile.nodeUuid).saveAsset({ customer: 'synthetic', site: '', rack: '', owner: '', notes: '' })
  assert.equal(deployCount(r), 0)
  assert.equal(r.calls.length, 0)
})

test('binding drift during a resume cannot adopt a terminal result from another job or plan', async t => {
  const r = recoveryRig(t, 1), { node, jobId } = r.seed(0), gate = deferred()
  r.outcomes.set(node.profile.nodeUuid, () => gate.promise)
  const flight = r.fleet.batchReconcile(r.batchId)
  await new Promise(resolve => setImmediate(resolve))
  r.db.db.prepare('UPDATE batch_members SET child_plan_id=? WHERE id=?').run(randomUUID(), r.member(0).id)
  gate.resolve({ ok: true, result: {} })
  const result = await flight
  assert.equal(node.store.getJob(jobId).status, 'completed')
  assert.equal(result.members[0].status, 'unknown')
  assert.ok(r.fleet.batchBlocker())
  assert.equal(deployCount(r), 0)
})

test('reconcile releases its flight after unexpected projection failure and a later request can retry the read', async t => {
  const r = recoveryRig(t, 1), { node } = r.seed(0)
  r.fleet.hardwareEnabled = false
  const original = node.store.byIdempotency.bind(node.store)
  node.store.byIdempotency = () => { throw new Error('SYN_PRIVATE_READ_FAILURE') }
  const failedRead = await r.fleet.batchReconcile(r.batchId)
  assert.equal(failedRead.members[0].status, 'unknown')
  assert.equal(failedRead.reconciling, false)
  node.store.byIdempotency = original
  await r.fleet.batchReconcile(r.batchId)
  assert.equal(r.get().reconciling, false)
  assert.equal(r.calls.length, 0)
})

test('HTTP recovery keeps authentication, CSRF and Host-Origin and works with dispatch disabled', async t => {
  const r = recoveryRig(t), { node } = r.seed(0)
  r.fleet.hardwareEnabled = false
  r.fleet.forNode = () => assert.fail('recovery must ignore selected node')
  const csrf = 'synthetic-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: 'operator-A', csrf } : null }
  const servers = [true, false].map(batchDeploy => createApi(r.fleet, { port: 0, auth, batchDeploy, batchDispatch: false }))
  for (const server of servers) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
  }
  function post(action, body = {}, headers = {}, server = servers[0]) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
        path: '/demo-api/batch-deploy/batches/' + r.batchId + '/' + action,
        headers: { Cookie: 'synthetic', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject); req.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
  }
  for (const action of ['reconcile','close']) {
    assert.equal((await post(action, {}, { Cookie: '' })).status, 401)
    assert.equal((await post(action, {}, { 'X-Demo-CSRF': 'wrong' })).status, 403)
    assert.equal((await post(action, {}, { Host: 'synthetic.invalid' })).status, 403)
    assert.equal((await post(action, {}, { Origin: 'https://synthetic.invalid' })).status, 403)
    assert.equal((await post(action, {}, { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await post(action, '{')).status, 400)
    assert.equal((await post(action, '[]')).status, 400)
    assert.equal((await post(action, {}, {}, servers[1])).status, 404)
    assert.equal((await post(action, { extra: 'x'.repeat(12100) })).status, 413)
  }
  assert.equal((await post('reconcile', { extra: true })).status, 400)
  assert.equal((await post('reconcile')).status, 200)
  assert.equal(r.calls.length, 0)
  const closed = await post('close', closeInput(1))
  assert.equal(closed.status, 200)
  assert.equal(closed.body.status, 'closed_unresolved')
  assert.equal(node.store.unresolved().status, 'unknown')
  assert.equal(r.calls.length, 0)
})
