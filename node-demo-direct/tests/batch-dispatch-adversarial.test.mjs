// T38: adversarial tests for W-16 S3 batch dispatch.
// Synthetic placeholders only: no real machines, no OpenStack, no BMC, no network.
// Any tests exposing product defects must remain in this file and be marked with { todo: '...' }.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Controller } from '../server/controller.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'

const confirm = plan => ({
  planId: plan.id,
  digest: plan.digest,
  confirmation: plan.confirmation,
  exclusiveWindow: true,
  overwriteDisks: true,
  idempotencyKey: randomUUID(),
})

async function until(predicate, message = 'synthetic batch did not reach the expected state') {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(message)
}

function syntheticRig(t, { count = 3, concurrency = 2, enabled = true } = {}) {
  const cleanupState = { skip: false }
  let cleanup
  t.after(async () => { if (!cleanupState.skip) await cleanup?.() })
  const previousPilot = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  let base
  try { base = rig(t, { nodes: 1 }) }
  finally {
    if (previousPilot === undefined) delete process.env.AIDC_PILOT_NODE
    else process.env.AIDC_PILOT_NODE = previousPilot
  }
  const { fleet, store, calls, gates, snapshotGates, folder } = { ...base, folder: base.fleet.folder }
  const Bridge = fleet.legacy.bridge.constructor
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const snapshots = new Map(), rows = []
  const clock = { now: Date.now() }

  const factory = profile => new Bridge({
    profile,
    transport: async (action, payload, onEvent) => {
      calls.push({ seq: calls.length + 1, nodeUuid: profile.nodeUuid, action, payload })
      if (action === 'snapshot') {
        await snapshotGates.get(profile.nodeUuid)?.promise
        return { ok: true, snapshot: { ...structuredClone(snapshots.get(profile.nodeUuid)), checkedAt: new Date().toISOString() } }
      }
      if (action === 'catalog') return { ok: true, catalog: { checkedAt: new Date().toISOString(), error: null, images: [image] } }
      if (action === 'deploy') {
        onEvent?.({ kind: 'info', message: 'synthetic deploy ' + profile.nodeName })
        const outcome = await gates.get(profile.nodeUuid).promise
        if (outcome instanceof Error) throw outcome
        if (outcome?.ok === false) return outcome
        const snapshot = snapshots.get(profile.nodeUuid)
        snapshot.node.provision_state = 'active'
        snapshot.node.power_state = 'power on'
        return { ok: true, writesStarted: true, result: { snapshot: { ...structuredClone(snapshot), checkedAt: new Date().toISOString() } } }
      }
      throw new Error('Unexpected synthetic action ' + action)
    },
  })
  fleet.bridgeFactory = factory
  fleet.hardwareEnabled = true

  const nodes = Array.from({ length: count }, (_, index) => {
    const id = randomUUID(), captured = new Date().toISOString()
    const profile = {
      nodeUuid: id,
      nodeName: 'node-' + String.fromCharCode(65 + index),
      registeredNode: true,
      inventoryOnly: false,
      storageApproval: { runId: randomUUID() },
      ip: '10.0.0.' + (10 + index),
      mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0'),
      approvedImages: [{ id: image.id, sha512: image.sha512 }],
      disks: [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }],
    }
    const row = { profile, displayName: profile.nodeName }
    rows.push(row)
    fleet.attach(row)
    const controller = fleet.controllers.get(id)
    const snapshot = {
      checkedAt: captured,
      node: {
        uuid: id,
        name: profile.nodeName,
        provision_state: 'available',
        power_state: 'power off',
        deploy_interface: 'direct',
        maintenance: false,
        automated_clean: false,
      },
      vifs: [{ ID: randomUUID() }],
    }
    snapshots.set(id, snapshot)
    gates.set(id, deferred())
    controller.store.set('snapshot', snapshot)
    controller.store.set('catalog', { checkedAt: captured, images: [image], error: null })
    controller.store.set('inventory', {
      report_sha256: 'b'.repeat(64),
      report: {
        node_uuid: id,
        run_id: randomUUID(),
        captured_at: captured,
        cpu: { model_name: 'Synthetic CPU', count: 8 },
        system: {},
        memory: { total_bytes: 32 * 1024 ** 3 },
        disks: { devices: profile.disks },
        gpus: { devices: [] },
      },
    })
    const planId = randomUUID(), jobId = randomUUID()
    controller.store.plan({ id: planId, action: 'ready', cycleNumber: 1 })
    controller.store.begin({ id: jobId, planId, action: 'ready', title: 'ready', idem: randomUUID() })
    controller.store.status(jobId, 'completed')
    controller.connected = true
    controller.checkedAt = captured
    return controller
  })
  store.set('registeredNodes', rows)
  fleet.batchDeployEnabled = enabled
  fleet.batchDispatchEnabled = enabled
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5, now: () => clock.now })
  const input = {
    imageId: image.id,
    concurrency,
    template: defaultBatchTemplate(),
    namingRule: { prefix: 'node-', startIndex: 1 },
    members: nodes.map(controller => ({
      nodeUuid: controller.profile.nodeUuid,
      storageTarget: { kind: 'disk', memberWwns: [controller.profile.disks[0].wwn] },
    })),
  }
  const plan = fleet.batchPlan(input, 'operator-A').plan
  const value = confirm(plan)
  const start = () => fleet.batchConfirm(value, 'operator-A')
  const deployments = () => calls.filter(call => call.action === 'deploy')
  const finish = index => gates.get(nodes[index].profile.nodeUuid).resolve({ ok: true })
  const get = id => fleet.batchGet(id)

  cleanup = async () => {
    fleet.dispatcher.stop()
    for (const gate of snapshotGates.values()) gate.resolve()
    snapshotGates.clear()
    for (const gate of gates.values()) gate.resolve({ ok: true })
    await until(() => fleet.dispatcher.tasks.size === 0 && nodes.every(controller =>
      !['queued', 'running'].includes(controller.store.unresolved()?.status) && !controller.refreshPromise && !controller.catalogPromise))
  }

  return { ...base, nodes, input, image, plan, value, clock, snapshots, factory, rows, folder, start, deployments, finish, get, cleanupState }
}

// ------------------------------------------------------------------------------------------------
// 1. Slot leakage & error resilience
// ------------------------------------------------------------------------------------------------

test('controller.prepare unexpected error settles member as blocked, releases reservation, and allows queue to proceed without deadlock', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  // Rig node 0's prepare to throw an unexpected precheck error
  r.nodes[0].prepare = async () => {
    throw new Error('Synthetic prepare internal database error')
  }

  const { batchId } = r.start()
  // Node 0 should be claimed, fail prepare, and settle as blocked
  await until(() => r.get(batchId).members[0].status === 'blocked')
  const m0 = r.get(batchId).members[0]
  assert.equal(m0.status, 'blocked')
  assert.equal(m0.resultCode, 'BATCH_CHILD_PRECHECK_FAILED')
  // Reserved must be released in the database (reserved=0)
  const row0 = r.fleet.batchDatabase().db.prepare('SELECT reserved FROM batch_members WHERE id=?').get(m0.memberId)
  assert.equal(row0.reserved, 0)

  // Node 1 should be claimed and admitted next
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)
  await until(() => r.get(batchId).members[1].status === 'succeeded')

  // Node 2 should then be claimed and admitted
  await until(() => r.deployments().length === 2)
  assert.equal(r.deployments()[1].nodeUuid, r.nodes[2].profile.nodeUuid)
  r.finish(2)

  // Batch finishes as partial (1 blocked, 2 succeeded)
  await until(() => r.get(batchId).status === 'partial')
  const batch = r.get(batchId)
  assert.equal(batch.counts.blocked, 1)
  assert.equal(batch.counts.succeeded, 2)
  assert.equal(batch.counts.running, 0)
  assert.equal(batch.counts.admitting, 0)
  assert.equal(r.fleet.batchBlocker(), null)
})

test('controller.saveConfigDrive throwing settles member as blocked, releases reservation, and queue continues', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  // Simulate saveConfigDrive throwing on node 0
  r.nodes[0].saveConfigDrive = () => {
    throw new Error('Synthetic ConfigDrive version conflict')
  }

  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CHILD_PRECHECK_FAILED')

  // Node 1 must continue and succeed
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)

  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).counts.blocked, 1)
  assert.equal(r.get(batchId).counts.succeeded, 1)
})

test('missing controller settles member as blocked with BATCH_MEMBER_MISSING, releases reservation, and queue continues', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()

  // Remove node 0 controller right before it is admitted
  const c0 = r.fleet.controllers.get(r.nodes[0].profile.nodeUuid)
  r.fleet.controllers.delete(r.nodes[0].profile.nodeUuid)

  r.fleet.dispatcher.tick()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_MEMBER_MISSING')

  // Node 1 proceeds
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)

  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).counts.blocked, 1)
  assert.equal(r.get(batchId).counts.succeeded, 1)

  // Restore controller for cleanup
  r.fleet.controllers.set(r.nodes[0].profile.nodeUuid, c0)
})

test('bridge deploy rejection (unexpected throw) settles member as unknown, transitions batch to draining and needs_reconciliation, and halts queue', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  const { batchId } = r.start()

  await until(() => r.deployments().length === 1)
  // Throw an abrupt Error from bridge
  r.gates.get(r.nodes[0].profile.nodeUuid).resolve(new Error('Fatal transport disconnect'))

  // Node 0 should transition to unknown
  await until(() => r.get(batchId).members[0].status === 'unknown')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_JOB_UNKNOWN')

  // Reservation for node 0 must remain held (reserved=1) to quarantine it
  const row0 = r.fleet.batchDatabase().db.prepare('SELECT reserved FROM batch_members WHERE id=?').get(r.get(batchId).members[0].memberId)
  assert.equal(row0.reserved, 1)

  // Batch must transition to needs_reconciliation
  await until(() => r.get(batchId).status === 'needs_reconciliation')

  // Zero bridge deploy calls for node 1 and node 2
  assert.equal(r.deployments().length, 1)
  assert.equal(r.get(batchId).counts.pending, 2)
  assert.equal(r.get(batchId).counts.unknown, 1)
  assert.equal(r.get(batchId).counts.running, 0)
  assert.equal(r.get(batchId).counts.admitting, 0)

  // Blocker remains active because batch is in needs_reconciliation
  assert.notEqual(r.fleet.batchBlocker(), null)
})

// ------------------------------------------------------------------------------------------------
// 2. Comprehensive mutual exclusion matrix
// ------------------------------------------------------------------------------------------------

test('all mutation entrances are rejected across dispatching, draining, paused_restart, and needs_reconciliation while reads succeed', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()
  const db = r.fleet.batchDatabase().db

  const activeStates = ['dispatching', 'draining', 'paused_restart', 'needs_reconciliation']
  const nodeId = r.nodes[0].profile.nodeUuid

  for (const state of activeStates) {
    db.prepare('UPDATE batch_runs SET status=? WHERE id=?').run(state, batchId)
    assert.equal(r.fleet.batchBlocker()?.status, state)

    // Verify all single-node write entrances on forNode throw BATCH_IN_PROGRESS
    const target = r.fleet.forNode(nodeId)
    await assert.rejects(() => target.power('on'), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.prepare('deploy', r.image.id), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.execute({ planId: randomUUID(), idempotencyKey: randomUUID() }), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.saveAsset({ name: 'test' }), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.startCycle(), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.accept(), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.saveConfigDrive({ text: 'test' }), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.activateConfigDrive('v1'), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.renameConfigDrive('v1', 'v2'), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => target.deleteConfigDrive('v1'), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')

    // Verify fleet administrative write entrances throw BATCH_IN_PROGRESS
    assert.throws(() => r.fleet.planEnrollment({}), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.executeEnrollment({ planId: randomUUID() }), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.resolveEnrollment(randomUUID()), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.prepareRegistrationEdit(nodeId, {}), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.resolveRegistrationEdit(nodeId), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    assert.throws(() => r.fleet.prepareStorageApproval(nodeId), err => err.status === 409 && err.code === 'BATCH_NODE_RESERVED')
    assert.throws(() => r.fleet.executeStorageApproval(nodeId, {}), err => err.status === 409 && err.code === 'BATCH_NODE_RESERVED')
    assert.throws(() => r.fleet.revokeStorageApproval(nodeId), err => err.status === 409 && err.code === 'BATCH_NODE_RESERVED')
    await assert.rejects(() => r.fleet.prepareNodeRemoval(nodeId), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.prepareOldRemoval(), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')
    await assert.rejects(() => r.fleet.removeOldRecord({}), err => err.status === 409 && err.code === 'BATCH_IN_PROGRESS')

    // Verify READ entrances succeed without throwing BATCH_IN_PROGRESS
    assert.ok(target.state())
    assert.ok(target.readConfigDrive())
    assert.ok(r.fleet.state(nodeId))
    assert.ok(r.fleet.batchGet(batchId))
    const ref = await target.refresh()
    assert.ok(ref)
  }

  // Restore status to completed so cleanup succeeds
  db.prepare("UPDATE batch_runs SET status='completed' WHERE id=?").run(batchId)
  db.prepare("UPDATE batch_members SET status='succeeded',reserved=0 WHERE batch_id=?").run(batchId)
})

// ------------------------------------------------------------------------------------------------
// 3. Re-entrancy, Concurrency & Tick Racing
// ------------------------------------------------------------------------------------------------

test('rapid concurrent dispatcher tick calls respect slot limit and never claim duplicate members', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  const { batchId } = r.start()

  // Fire 50 synchronous tick calls concurrently
  for (let i = 0; i < 50; i++) {
    r.fleet.dispatcher.tick()
  }

  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments().length, 1)
  const batch = r.get(batchId)
  assert.equal(batch.counts.running + batch.counts.admitting, 1)
  assert.equal(batch.counts.pending, 2)

  // Finish first node
  r.finish(0)
  await until(() => r.deployments().length === 2)

  // Fire another burst of ticks
  for (let i = 0; i < 50; i++) {
    r.fleet.dispatcher.tick()
  }

  assert.equal(r.deployments().length, 2)
  r.finish(1)
  await until(() => r.deployments().length === 3)
  r.finish(2)

  await until(() => r.get(batchId).status === 'completed')
  assert.equal(r.get(batchId).counts.succeeded, 3)
  assert.equal(r.deployments().length, 3)
})

test('dispatcher.start is idempotent: second start on active batch returns false and does not duplicate', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()

  // Second start on same batch
  const second = r.fleet.dispatcher.start(batchId)
  assert.equal(second, false)

  r.finish(0)
  await until(() => r.deployments().length === 2)
  r.finish(1)
  await until(() => r.get(batchId).status === 'completed')
  assert.equal(r.get(batchId).counts.succeeded, 2)
})

test('cancelling a batch in needs_reconciliation retains needs_reconciliation and held reservations', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()

  await until(() => r.deployments().length === 1)
  // Terminate node 0 with unknown
  r.gates.get(r.nodes[0].profile.nodeUuid).resolve(new Error('Uncertain bridge failure'))
  await until(() => r.get(batchId).status === 'needs_reconciliation')

  // Cancel the batch while it is in needs_reconciliation
  const cancelled = r.fleet.batchCancel(batchId)
  assert.equal(cancelled.status, 'needs_reconciliation')
  assert.ok(cancelled.cancelledAt)

  // Node 0 remains unknown with reserved=1
  const m0 = cancelled.members[0]
  assert.equal(m0.status, 'unknown')
  const row0 = r.fleet.batchDatabase().db.prepare('SELECT reserved FROM batch_members WHERE id=?').get(m0.memberId)
  assert.equal(row0.reserved, 1)

  // Node 1 was pending and must now be cancelled with reserved=0
  const m1 = cancelled.members[1]
  assert.equal(m1.status, 'cancelled')
  const row1 = r.fleet.batchDatabase().db.prepare('SELECT reserved FROM batch_members WHERE id=?').get(m1.memberId)
  assert.equal(row1.reserved, 0)

  // Blocker remains active because batch is in needs_reconciliation
  assert.notEqual(r.fleet.batchBlocker(), null)
})

// ------------------------------------------------------------------------------------------------
// 4. State machine invariants & terminal states
// ------------------------------------------------------------------------------------------------

test('state machine invariant: counts sum always equals member count across transitions', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  const { batchId } = r.start()

  const assertCountsSum = () => {
    const b = r.get(batchId)
    const sum = Object.values(b.counts).reduce((acc, n) => acc + n, 0)
    assert.equal(sum, b.members.length, `Counts sum ${sum} !== members length ${b.members.length}`)
  }

  assertCountsSum()
  await until(() => r.deployments().length === 1)
  assertCountsSum()

  r.finish(0)
  await until(() => r.deployments().length === 2)
  assertCountsSum()

  r.finish(1)
  await until(() => r.deployments().length === 3)
  assertCountsSum()

  r.finish(2)
  await until(() => r.get(batchId).status === 'completed')
  assertCountsSum()
})

test('settle cannot overwrite terminal members: succeeded, unknown, and cancelled remain immutable', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  const { batchId } = r.start()

  await until(() => r.deployments().length === 1)
  // Cancel while node 0 is running; node 1 and 2 are pending
  r.fleet.batchCancel(batchId)

  // Node 0 was running, finishes succeeded
  r.finish(0)
  await until(() => r.get(batchId).members[0].status === 'succeeded')

  // Node 1 and Node 2 were pending and are cancelled
  await until(() => r.get(batchId).members[1].status === 'cancelled')
  await until(() => r.get(batchId).members[2].status === 'cancelled')

  const db = r.fleet.batchDatabase()
  const m0Id = r.get(batchId).members[0].memberId
  const m1Id = r.get(batchId).members[1].memberId

  // Attempt to overwrite succeeded with failed or unknown via settle
  db.settle(batchId, m0Id, 'failed', 'FAKE_CODE', false)
  assert.equal(r.get(batchId).members[0].status, 'succeeded')

  db.settle(batchId, m0Id, 'unknown', 'FAKE_CODE', true)
  assert.equal(r.get(batchId).members[0].status, 'succeeded')

  // Attempt to overwrite cancelled with succeeded via settle
  db.settle(batchId, m1Id, 'succeeded', null, false)
  assert.equal(r.get(batchId).members[1].status, 'cancelled')
})

test('single succeeded member never masks an unknown or failed member to mark batch completed', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()

  await until(() => r.deployments().length === 1)
  r.finish(0)
  await until(() => r.get(batchId).members[0].status === 'succeeded')

  await until(() => r.deployments().length === 2)
  // Node 1 fails with no writes
  r.gates.get(r.nodes[1].profile.nodeUuid).resolve({ ok: false, jobStatus: 'failed', writesStarted: false, writeApplied: false, reason: 'REJECT' })

  await until(() => r.get(batchId).status === 'partial')
  const batch = r.get(batchId)
  assert.equal(batch.status, 'partial')
  assert.notEqual(batch.status, 'completed')
  assert.equal(batch.counts.succeeded, 1)
  assert.equal(batch.counts.failed, 1)
})

// ------------------------------------------------------------------------------------------------
// 5. Child plan parameter tamper matrix
// ------------------------------------------------------------------------------------------------

for (const tamperField of ['cycleNumber', 'storageMode', 'storageTarget', 'image', 'configDriveSha256']) {
  test(`child plan parameter tamper: mismatched ${tamperField} results in BATCH_CHILD_PLAN_MISMATCH and zero deploy calls`, async t => {
    const r = syntheticRig(t, { count: 2, concurrency: 1 })
    const c0 = r.nodes[0]
    const origPrepare = c0.prepare.bind(c0)

    c0.prepare = async (...args) => {
      const child = await origPrepare(...args)
      const saved = c0.store.getPlan(child.id)
      if (tamperField === 'cycleNumber') saved.cycleNumber = (saved.cycleNumber ?? 1) + 1
      if (tamperField === 'storageMode') saved.storageMode = 'raid1'
      if (tamperField === 'storageTarget') saved.storageTarget = { kind: 'disk', memberWwns: ['eui.tampered-wwn'] }
      if (tamperField === 'image') saved.image = { ...saved.image, id: randomUUID(), sha512: 'f'.repeat(128) }
      if (tamperField === 'configDriveSha256') saved.configDrive = { ...saved.configDrive, sha256: 'c'.repeat(64) }
      c0.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), saved.id)
      return child
    }

    const { batchId } = r.start()
    await until(() => r.get(batchId).members[0].status === 'blocked')
    const m0 = r.get(batchId).members[0]
    assert.equal(m0.status, 'blocked')
    assert.equal(m0.resultCode, 'BATCH_CHILD_PLAN_MISMATCH')

    // Verify zero deploy calls for node 0
    assert.ok(!r.deployments().some(call => call.nodeUuid === c0.profile.nodeUuid))

    // Node 1 continues and succeeds
    await until(() => r.deployments().length === 1)
    assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
    r.finish(1)

    await until(() => r.get(batchId).status === 'partial')
    assert.equal(r.get(batchId).counts.blocked, 1)
    assert.equal(r.get(batchId).counts.succeeded, 1)
  })
}

// ------------------------------------------------------------------------------------------------
// 6. ConfigDrive just-in-time creation
// ------------------------------------------------------------------------------------------------

test('ConfigDrive versions are created strictly just-in-time: queued nodes receive zero versions until admission', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 1 })
  const { batchId } = r.start()

  await until(() => r.deployments().length === 1)
  // Node 0 is running: has 1 version
  assert.equal(r.nodes[0].configDriveVersions().length, 1)
  // Node 1 and Node 2 are pending: MUST have 0 versions
  assert.equal(r.nodes[1].configDriveVersions().length, 0)
  assert.equal(r.nodes[2].configDriveVersions().length, 0)

  r.finish(0)
  await until(() => r.deployments().length === 2)
  // Now Node 1 has 1 version, Node 2 still has 0 versions
  assert.equal(r.nodes[1].configDriveVersions().length, 1)
  assert.equal(r.nodes[2].configDriveVersions().length, 0)

  r.finish(1)
  await until(() => r.deployments().length === 3)
  assert.equal(r.nodes[2].configDriveVersions().length, 1)

  r.finish(2)
  await until(() => r.get(batchId).status === 'completed')
})

// ------------------------------------------------------------------------------------------------
// 7. Feature flag combinations & governance
// ------------------------------------------------------------------------------------------------

test('batchDeploy=true, batchDispatch=false confirms batch but does not start dispatcher; cancel drains reservations', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  r.fleet.batchDeployEnabled = true
  r.fleet.batchDispatchEnabled = false

  const { batchId } = r.start()
  const batch = r.get(batchId)
  assert.equal(batch.status, 'confirmed')
  assert.equal(r.deployments().length, 0)
  assert.equal(r.fleet.dispatcher.batchId, undefined)

  // Cancel can still be called to release reservations
  const cancelled = r.fleet.batchCancel(batchId)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.counts.cancelled, 2)
  const rows = r.fleet.batchDatabase().db.prepare('SELECT reserved FROM batch_members WHERE batch_id=?').all(batchId)
  assert.ok(rows.every(row => row.reserved === 0))
})

test('hardwareEnabled=false confirms batch but refuses dispatch; admit throws BATCH_HARDWARE_DISABLED', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  // Set hardwareEnabled = false after plan creation
  r.fleet.hardwareEnabled = false

  const { batchId } = r.start()
  const batch = r.get(batchId)
  assert.equal(batch.status, 'confirmed')
  assert.equal(r.deployments().length, 0)

  // Forcing dispatcher.start returns false
  const started = r.fleet.dispatcher.start(batchId)
  assert.equal(started, false)

  // Direct admission window check throws BATCH_HARDWARE_DISABLED
  assert.throws(() => r.fleet.dispatcher.checkAdmissionWindow(batchId), err =>
    err.status === 409 && err.code === 'BATCH_HARDWARE_DISABLED')
})

// ------------------------------------------------------------------------------------------------
// 8. Process restart & recovery
// ------------------------------------------------------------------------------------------------

test('process restart while member is admitting marks member unknown with BATCH_ADMISSION_INTERRUPTED and pauses batch', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const db = r.fleet.batchDatabase()
  const { batchId } = r.start()

  // Manually claim node 0 into admitting without running dispatcher admit
  r.fleet.dispatcher.stop()
  db.db.prepare("UPDATE batch_runs SET status='dispatching' WHERE id=?").run(batchId)
  db.claim(batchId, Date.now())
  assert.equal(r.get(batchId).members[0].status, 'admitting')

  // Simulate process restart
  db.recover(r.fleet.controllers)

  const batchAfter = r.get(batchId)
  assert.equal(batchAfter.status, 'paused_restart')
  assert.equal(batchAfter.stopReason, 'BATCH_RESTART_PAUSED')
  const m0 = batchAfter.members[0]
  assert.equal(m0.status, 'unknown')
  assert.equal(m0.resultCode, 'BATCH_ADMISSION_INTERRUPTED')
  const row0 = db.db.prepare('SELECT reserved FROM batch_members WHERE id=?').get(m0.memberId)
  assert.equal(row0.reserved, 1)

  // A second recover does not alter the state
  db.recover(r.fleet.controllers)
  assert.equal(r.get(batchId).status, 'paused_restart')
  assert.equal(r.get(batchId).members[0].status, 'unknown')

  // Cancelling this paused_restart batch drains pending node 1, preserves unknown node 0, and ends in needs_reconciliation
  const cancelled = r.fleet.batchCancel(batchId)
  assert.equal(cancelled.status, 'needs_reconciliation')
  assert.equal(cancelled.members[0].status, 'unknown')
  assert.equal(cancelled.members[1].status, 'cancelled')
})

// ------------------------------------------------------------------------------------------------
// 9. Profile drift, ConfigDrive mismatch, atomic claim & deadline hard cap
// ------------------------------------------------------------------------------------------------

test('profile drift during queue wait triggers BATCH_MEMBER_DRIFT and blocks member before execute', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const { batchId } = r.start()

  // Wait for node 0 to deploy
  await until(() => r.deployments().length === 1)

  // While node 0 is running, tamper node 1's profile (e.g. MAC address changed in profile)
  const c1 = r.nodes[1]
  c1.profile = { ...c1.profile, mac: '02:99:88:77:66:55' }
  c1.profileHash = createHash('sha256').update(JSON.stringify(c1.profile)).digest('hex')

  r.finish(0)
  await until(() => r.get(batchId).members[0].status === 'succeeded')

  // Node 1 is admitted, encounters profile drift, and must settle as blocked with BATCH_MEMBER_DRIFT
  await until(() => r.get(batchId).members[1].status === 'blocked')
  const m1 = r.get(batchId).members[1]
  assert.equal(m1.status, 'blocked')
  assert.equal(m1.resultCode, 'BATCH_MEMBER_DRIFT')

  // Zero deploy calls for node 1
  assert.equal(r.deployments().length, 1)

  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).counts.succeeded, 1)
  assert.equal(r.get(batchId).counts.blocked, 1)
})

test('tampered ConfigDrive in plan value triggers BATCH_CONFIGDRIVE_MISMATCH and blocks member before execute', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const db = r.fleet.batchDatabase()
  const { batchId } = r.start()

  // Tamper stored plan config drive text
  const stored = db.plan(r.plan.id)
  stored.plan.configDrives[0].text = 'tampered-userdata-text'
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(stored.plan), r.plan.id)

  await until(() => r.get(batchId).members[0].status === 'blocked')
  const m0 = r.get(batchId).members[0]
  assert.equal(m0.status, 'blocked')
  assert.equal(m0.resultCode, 'BATCH_CONFIGDRIVE_MISMATCH')

  // Zero deploy calls for node 0
  assert.ok(!r.deployments().some(call => call.nodeUuid === r.nodes[0].profile.nodeUuid))

  // Node 1 continues and succeeds
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)

  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).counts.succeeded, 1)
  assert.equal(r.get(batchId).counts.blocked, 1)
})

test('atomic claim never returns same member twice and strictly adheres to concurrency ceiling in SQLite', async t => {
  const r = syntheticRig(t, { count: 3, concurrency: 2 })
  const db = r.fleet.batchDatabase()
  const { batchId } = r.start()

  // Stop background polling so we test direct atomic claims
  r.fleet.dispatcher.stop()

  const c1 = db.claim(batchId, Date.now())
  const c2 = db.claim(batchId, Date.now())
  const c3 = db.claim(batchId, Date.now())

  assert.ok(c1)
  assert.ok(c2)
  assert.equal(c3, null, 'Third claim must be null because concurrency is 2')
  assert.notEqual(c1.id, c2.id, 'Claim 1 and Claim 2 must be different members')
  assert.notEqual(c1.node_uuid, c2.node_uuid, 'Claim 1 and Claim 2 must target different nodes')

  // Status in DB must both be admitting
  const members = r.get(batchId).members
  assert.equal(members[0].status, 'admitting')
  assert.equal(members[1].status, 'admitting')
  assert.equal(members[2].status, 'pending')
})

test('deadline hard cap of two hours overrides tampered future deadline to block overdue claims', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  const db = r.fleet.batchDatabase()
  const { batchId } = r.start()
  r.fleet.dispatcher.stop()

  // Tamper dispatch_deadline_at to be 5 hours in the future
  const fiveHoursLater = new Date(Date.now() + 5 * 60 * 60_000).toISOString()
  db.db.prepare('UPDATE batch_runs SET dispatch_deadline_at=? WHERE id=?').run(fiveHoursLater, batchId)

  // Fast forward clock past the 2-hour hard cap (e.g. 2 hours + 1 minute)
  const pastHardCap = Date.now() + 2 * 60 * 60_000 + 60_000
  const claimed = db.claim(batchId, pastHardCap)
  assert.equal(claimed, null)

  // Pending members must have been marked as blocked with BATCH_DISPATCH_EXPIRED
  const batch = r.get(batchId)
  assert.ok(batch.members.every(m => m.status === 'blocked'))
  assert.ok(batch.members.every(m => m.resultCode === 'BATCH_DISPATCH_EXPIRED'))
})

test('a node whose ConfigDrive versions are full is blocked with a precise code and the queue continues', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  r.nodes[0].configDriveVersions = () => Array.from({ length: 50 }, (_, i) => ({ id: 'old-' + i }))
  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CONFIGDRIVE_VERSIONS_FULL')
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)
  await until(() => r.get(batchId).status === 'partial')
})

test('a failed live read blocks that node with its own code, never deploys it, and the queue continues', async t => {
  const r = syntheticRig(t, { count: 2, concurrency: 1 })
  r.nodes[0].refresh = async () => { r.nodes[0].connected = false }
  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_LIVE_READ_FAILED')
  await until(() => r.deployments().length === 1)
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1)
  await until(() => r.get(batchId).status === 'partial')
})
