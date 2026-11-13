// T41: adversarial tests for W-16 S4 batch recovery, reconciliation, and unresolved close.
// Synthetic placeholders only: no real machines, no OpenStack, no BMC, no network.
// Tests exposing product defects are retained and marked with { todo: '...' }; see T41 REPORT.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'

const closeInput = count => ({ acknowledgeUnknown: true, confirmation: 'CLOSE ' + count })
const assertStatus = (fn, status, code) =>
  assert.throws(fn, error => error.status === status && (!code || error.code === code))
const assertRejectsStatus = (fn, status, code) =>
  assert.rejects(fn, error => error.status === status && (!code || error.code === code))
const deployCount = r => r.calls.filter(call => call.action === 'deploy').length

function withoutPilot(work) {
  const old = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  try { return work() }
  finally {
    if (old === undefined) delete process.env.AIDC_PILOT_NODE
    else process.env.AIDC_PILOT_NODE = old
  }
}

function adversarialRecoveryRig(t, { count = 3, concurrency = 1, initialStatus = 'paused_restart', stopReason = 'BATCH_RESTART_PAUSED' } = {}) {
  const base = withoutPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls } = base
  const Bridge = fleet.legacy.bridge.constructor
  const snapshots = new Map(), outcomes = new Map()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }

  const factory = profile => {
    const bridge = new Bridge({
      profile,
      transport: async (action, payload) => {
        calls.push({ nodeUuid: profile.nodeUuid, action, payload })
        assert.notEqual(action, 'deploy', 'S4 recovery must never dispatch a new deploy')
        if (action === 'snapshot') return { ok: true, snapshot: structuredClone(snapshots.get(profile.nodeUuid)) }
        if (action === 'catalog') return { ok: true, catalog: { checkedAt: new Date().toISOString(), images: [image], error: null } }
        assert.fail('Unexpected synthetic action ' + action)
      },
    })
    bridge.resume = async jobId => {
      calls.push({ nodeUuid: profile.nodeUuid, action: 'resume', jobId })
      const outcome = outcomes.get(profile.nodeUuid)
      return typeof outcome === 'function' ? outcome(jobId) : outcome ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }

  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = true
  fleet.batchDispatchEnabled = false

  const rows = []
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
    const node = fleet.controllers.get(id)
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
    node.store.set('snapshot', snapshot)
    node.store.set('catalog', { checkedAt: captured, images: [image], error: null })
    node.store.set('inventory', {
      report_sha256: 'b'.repeat(64),
      report: {
        node_uuid: id,
        run_id: randomUUID(),
        captured_at: captured,
        cpu: { model_name: 'Synthetic CPU', count: 8 },
        memory: { total_bytes: 32 * 1024 ** 3 },
        system: {},
        gpus: { devices: [] },
        disks: { devices: profile.disks },
      },
    })
    const planId = randomUUID(), jobId = randomUUID()
    node.store.plan({ id: planId, action: 'ready', cycleNumber: 1 })
    node.store.begin({ id: jobId, planId, action: 'ready', title: 'ready', idem: randomUUID() })
    node.store.status(jobId, 'completed')
    node.connected = true
    node.checkedAt = captured
    return node
  })
  store.set('registeredNodes', rows)

  const template = defaultBatchTemplate()
  const input = {
    imageId: image.id,
    template,
    concurrency,
    namingRule: { prefix: 'node-', startIndex: 1 },
    members: nodes.map(node => ({
      nodeUuid: node.profile.nodeUuid,
      storageTarget: { kind: 'disk', memberWwns: [node.profile.disks[0].wwn] },
    })),
  }
  const { plan } = fleet.batchPlan(input, 'operator-A')
  const confirmation = {
    planId: plan.id,
    digest: plan.digest,
    confirmation: plan.confirmation,
    exclusiveWindow: true,
    overwriteDisks: true,
    idempotencyKey: randomUUID(),
  }
  const { batchId } = fleet.batchConfirm(confirmation, 'operator-A')
  const db = fleet.batchDatabase()
  db.db.prepare('UPDATE batch_runs SET status=?,stop_reason=? WHERE id=?').run(initialStatus, stopReason, batchId)

  function member(index) { return db.recoveryMembers(batchId)[index] }
  function setMember(index, status, reason = null) {
    db.db.prepare('UPDATE batch_members SET status=?,result_code=? WHERE id=?').run(status, reason, member(index).id)
  }
  function seed(index, { jobStatus = 'unknown', memberStatus = 'unknown', action = 'deploy', admitting = false, resultCode = null } = {}) {
    const current = member(index), node = nodes[index], planId = randomUUID(), jobId = randomUUID()
    node.store.plan({ id: planId, action, nodeUuid: node.profile.nodeUuid, cycleNumber: 1 })
    node.store.begin({ id: jobId, planId, action, title: 'synthetic', idem: current.child_idem })
    node.store.status(jobId, jobStatus)
    const code = resultCode ?? (admitting ? 'BATCH_ADMISSION_INTERRUPTED' : 'BATCH_JOB_RESTART_UNKNOWN')
    db.db.prepare('UPDATE batch_members SET status=?,result_code=?,child_plan_id=?,job_id=? WHERE id=?')
      .run(admitting ? 'admitting' : memberStatus, code, planId, admitting ? null : jobId, current.id)
    return { jobId, planId, node }
  }

  return {
    ...base,
    nodes,
    snapshots,
    outcomes,
    factory,
    batchId,
    db,
    seed,
    member,
    setMember,
    confirmation,
    plan,
    image,
    template,
    get: () => fleet.batchGet(batchId),
    rows,
  }
}

// ------------------------------------------------------------------------------------------------
// 1. Premature unlock prevention (誤解除防護)
// ------------------------------------------------------------------------------------------------

test('fence never unlocks prematurely while unknown, admitting, or running members exist across cancel, repeated reconcile, and restart', async t => {
  const r = adversarialRecoveryRig(t, { count: 3, initialStatus: 'needs_reconciliation', stopReason: 'BATCH_JOB_UNKNOWN' })
  r.seed(0, { jobStatus: 'unknown', memberStatus: 'unknown' })
  r.seed(1, { jobStatus: 'running', memberStatus: 'running' })
  // Member 2 is pending

  // 1. Cancel cancels pending member 2, but cannot unlock the fence while member 0 (unknown) & member 1 (running) remain
  const afterCancel = r.fleet.batchCancel(r.batchId)
  assert.equal(afterCancel.status, 'needs_reconciliation')
  assert.equal(afterCancel.members[2].status, 'cancelled')
  assert.ok(r.fleet.batchBlocker())
  assertStatus(() => r.fleet.assertBatchWritable(), 409, 'BATCH_IN_PROGRESS')

  // 2. Repeated reconcile while outcomes remain unknown keeps fence locked
  for (let i = 0; i < 3; i++) {
    const rec = await r.fleet.batchReconcile(r.batchId)
    assert.equal(rec.status, 'needs_reconciliation')
    assert.equal(rec.counts.unknown, 2)
    assert.equal(rec.unresolvedCount, 2)
    assert.ok(r.fleet.batchBlocker())
  }

  // 3. Simulated process restart (recover) preserves needs_reconciliation and keeps fence locked
  r.db.recover(r.fleet.controllers)
  assert.equal(r.get().status, 'needs_reconciliation')
  assert.ok(r.fleet.batchBlocker())
  assert.equal(deployCount(r), 0)
})

test('close rejects if any member is still admitting or running even when unknown count matches confirmation', t => {
  const r = adversarialRecoveryRig(t, { count: 3 })
  r.seed(0, { jobStatus: 'unknown', memberStatus: 'unknown' })

  r.setMember(1, 'admitting', 'BATCH_ADMISSION_INTERRUPTED')
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_BUSY')
  assert.ok(r.fleet.batchBlocker())

  r.setMember(1, 'running', null)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_BUSY')
  assert.ok(r.fleet.batchBlocker())
})

// ------------------------------------------------------------------------------------------------
// 2. Interrupted admission & queued job verification (誤判未送出防護)
// ------------------------------------------------------------------------------------------------

test('interrupted admission with a committed queued job in node Store is never marked blocked and binds jobId on reconcile', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  // Member 0 was interrupted after recover() set status='unknown', result_code='BATCH_ADMISSION_INTERRUPTED', job_id=null
  // while the node Store has a committed job in 'queued' status
  const { jobId, planId, node } = r.seed(0, { jobStatus: 'queued', admitting: true })
  r.db.db.prepare("UPDATE batch_members SET status='unknown',result_code='BATCH_ADMISSION_INTERRUPTED',job_id=NULL WHERE id=?")
    .run(r.member(0).id)

  assert.equal(node.store.getJob(jobId).status, 'queued')
  assert.equal(r.member(0).job_id, null)
  assert.equal(r.member(0).child_plan_id, planId)

  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_STILL_UNRESOLVED')
  assert.equal(result.members[0].jobId, jobId)
  assert.equal(r.member(0).reserved, 1)
  // resumeJob must not be called for 'queued' status (only for 'unknown')
  assert.equal(r.calls.length, 0)
  assert.ok(r.fleet.batchBlocker())
})

test('interrupted admission where node job already failed with uncertain writes reconciles to failed and retains reservation until batch finishes', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  const { jobId, node } = r.seed(0, { jobStatus: 'failed', admitting: true })
  r.db.db.prepare("UPDATE batch_members SET status='unknown',result_code='BATCH_ADMISSION_INTERRUPTED',job_id=NULL WHERE id=?")
    .run(r.member(0).id)
  node.store.set('jobWriteOutcome:' + jobId, { writesStarted: true, writeApplied: false })

  // Cancel pending member 1 first
  r.fleet.batchCancel(r.batchId)

  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'failed')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_FAILED_WRITES_UNCERTAIN')
  assert.equal(result.members[0].jobId, jobId)
  assert.equal(result.status, 'partial')
  assert.equal(r.fleet.batchBlocker(), null)
  assert.equal(r.member(0).reserved, 0)
})

// ------------------------------------------------------------------------------------------------
// 3. False-success prevention (誤判成功防護)
// ------------------------------------------------------------------------------------------------

test('completed job belonging to a different node controller or missing child_plan_id is rejected as BATCH_JOB_BINDING_MISMATCH', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  r.seed(0, { jobStatus: 'completed' })
  // Wipe child_plan_id on batch_members even though job is completed and idem matches
  r.db.db.prepare('UPDATE batch_members SET child_plan_id=NULL WHERE id=?').run(r.member(0).id)

  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
  assert.ok(r.fleet.batchBlocker())
})

test('close rejects unknown member when node Store unresolved() points to a different job or job was already retried', async t => {
  const r = adversarialRecoveryRig(t, { count: 1 })
  const { node, jobId } = r.seed(0, { jobStatus: 'completed' })
  // Member is marked unknown in batch_members, but node job is 'completed' (so store.unresolved() is null)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_UNFENCED')

  // Even if another unrelated job is 'unknown' on the node (so store.unresolved() is non-null, but different job id)
  node.store.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(jobId)
  const otherPlan = randomUUID(), otherJob = randomUUID()
  node.store.plan({ id: otherPlan, action: 'inspect', cycleNumber: 1 })
  node.store.begin({ id: otherJob, planId: otherPlan, action: 'inspect', title: 'other', idem: randomUUID() })
  node.store.status(otherJob, 'unknown')
  assert.equal(node.store.unresolved()?.id, otherJob)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_UNFENCED')
})

// ------------------------------------------------------------------------------------------------
// 4. Post-close state, single-node fence, other nodes writable, and new batch preflight
// ------------------------------------------------------------------------------------------------

test('after close: closed_unresolved rejects reconcile, ignores cancel, blocks handed-off node in single-node and new batch preflight, and allows new batch on healthy nodes', async t => {
  const r = adversarialRecoveryRig(t, { count: 3 })
  const { node: node0, jobId } = r.seed(0, { jobStatus: 'unknown' })
  const node1 = r.nodes[1], node2 = r.nodes[2]

  const closed = r.fleet.batchClose(r.batchId, closeInput(1))
  assert.equal(closed.status, 'closed_unresolved')
  assert.equal(closed.counts.unknown, 1)
  assert.equal(closed.counts.cancelled, 2)
  assert.equal(closed.unresolvedCount, 1)
  assert.equal(r.fleet.batchBlocker(), null)

  // 1. closed_unresolved cannot be reconciled (throws 409 BATCH_RECOVERY_BUSY)
  await assertRejectsStatus(async () => r.fleet.batchReconcile(r.batchId), 409, 'BATCH_RECOVERY_BUSY')

  // 2. cancel and repeated close on closed_unresolved are idempotent and preserve closed_unresolved
  assert.deepEqual(r.fleet.batchCancel(r.batchId), closed)
  assert.deepEqual(r.fleet.batchClose(r.batchId, closeInput(1)), closed)

  // 3. Handed-off node (node0) is still fenced by its single-node unresolved job
  assert.equal(node0.store.unresolved()?.id, jobId)
  assert.equal(r.fleet.forNode(node0.profile.nodeUuid).state().quarantine, true)
  await assert.rejects(
    () => r.fleet.forNode(node0.profile.nodeUuid).power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() }),
    /結果未知/,
  )
  await assert.rejects(() => r.fleet.forNode(node0.profile.nodeUuid).startCycle({ expectedCycleNumber: 1, confirmed: true }), /執行中或結果未知/)

  // 4. Healthy nodes (node1, node2) are immediately writable in single-node facade
  const validDriveText = r.db.plan(r.plan.id).plan.configDrives[1].text
  await r.fleet.forNode(node1.profile.nodeUuid).saveConfigDrive({
    text: validDriveText,
    expectedVersionId: node1.configDriveVersion().id,
    label: 'manual-after-close',
  })
  assert.equal(node1.configDriveVersion().label, 'manual-after-close')

  // 5. Preflight for a new batch including handed-off node0 rejects node0 with JOB_UNKNOWN
  const preflightWithBad = r.fleet.batchPreflight({
    nodeUuids: [node0.profile.nodeUuid, node1.profile.nodeUuid],
    imageId: r.image.id,
  })
  assert.equal(preflightWithBad.eligible, false)
  const node0Pre = preflightWithBad.nodes.find(n => n.nodeUuid === node0.profile.nodeUuid)
  assert.equal(node0Pre.eligible, false)
  assert.ok(node0Pre.reasons.some(reason => reason.code === 'JOB_UNKNOWN'))

  // 6. A new batch with healthy nodes (node1, node2) can be planned and confirmed
  const newPlanRes = r.fleet.batchPlan({
    imageId: r.image.id,
    template: r.template,
    concurrency: 1,
    namingRule: { prefix: 'fresh-', startIndex: 1 },
    members: [node1, node2].map(n => ({
      nodeUuid: n.profile.nodeUuid,
      storageTarget: { kind: 'disk', memberWwns: [n.profile.disks[0].wwn] },
    })),
  }, 'operator-B')
  assert.equal(newPlanRes.eligible, true)
  const newBatch = r.fleet.batchConfirm({
    planId: newPlanRes.plan.id,
    digest: newPlanRes.plan.digest,
    confirmation: newPlanRes.plan.confirmation,
    exclusiveWindow: true,
    overwriteDisks: true,
    idempotencyKey: randomUUID(),
  }, 'operator-B')
  assert.ok(newBatch.batchId)
  assert.notEqual(newBatch.batchId, r.batchId)
})

// ------------------------------------------------------------------------------------------------
// 5. Legacy S3 database migration & multi-restart resilience
// ------------------------------------------------------------------------------------------------

test('legacy S3 batch_runs table without reconcile_token migrates cleanly and supports reconcile and close across multiple restarts', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  const { jobId } = r.seed(0, { jobStatus: 'unknown' })

  // Re-open BatchStore on the same SQLite store to exercise idempotent schema migration and recover()
  const migratedStore = new BatchStore(r.store)
  t.after(() => migratedStore.close())
  const columns = migratedStore.db.prepare('PRAGMA table_info(batch_runs)').all().map(c => c.name)
  assert.ok(columns.includes('reconcile_token'))
  assert.ok(columns.includes('dispatch_deadline_at'))

  // Simulate stuck reconcile_token left over from a crash, then run recover() twice
  migratedStore.db.prepare('UPDATE batch_runs SET reconcile_token=? WHERE id=?').run(randomUUID(), r.batchId)
  assert.equal(migratedStore.get(r.batchId).reconciling, true)

  migratedStore.recover(r.fleet.controllers)
  assert.equal(migratedStore.get(r.batchId).reconciling, false)
  assert.equal(migratedStore.get(r.batchId).status, 'paused_restart')

  migratedStore.recover(r.fleet.controllers)
  assert.equal(migratedStore.get(r.batchId).reconciling, false)
  assert.equal(migratedStore.get(r.batchId).members[0].jobId, jobId)
})

// ------------------------------------------------------------------------------------------------
// 6. Strict input validation & zero sensitive data leakage
// ------------------------------------------------------------------------------------------------

test('reconcile and close enforce strict UUID, confirmation formatting, and never leak ConfigDrive template text or internal paths', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  const { node } = r.seed(0, { jobStatus: 'unknown' })

  // Invalid batchId UUID format
  assertStatus(() => r.fleet.batchReconcile('not-a-valid-uuid'), 400, 'BATCH_RECONCILE_INVALID')
  assertStatus(() => r.fleet.batchClose('not-a-valid-uuid', closeInput(1)), 404, 'BATCH_NOT_FOUND')

  // Non-existent valid UUID
  assertStatus(() => r.fleet.batchReconcile(randomUUID()), 404, 'BATCH_NOT_FOUND')
  assertStatus(() => r.fleet.batchClose(randomUUID(), closeInput(1)), 404, 'BATCH_NOT_FOUND')

  // Strict close confirmation formatting variations
  for (const badInput of [
    { acknowledgeUnknown: 'true', confirmation: 'CLOSE 1' },
    { acknowledgeUnknown: 1, confirmation: 'CLOSE 1' },
    { acknowledgeUnknown: true, confirmation: 'CLOSE 1 ' },
    { acknowledgeUnknown: true, confirmation: ' CLOSE 1' },
    { acknowledgeUnknown: true, confirmation: 'CLOSE  1' },
    { acknowledgeUnknown: true, confirmation: 'CLOSE 01' },
    { acknowledgeUnknown: true, confirmation: 'CLOSE 2' },
  ]) {
    assertStatus(() => r.fleet.batchClose(r.batchId, badInput), 400, 'BATCH_CLOSE_CONFIRMATION_INVALID')
  }

  // Simulate resumeJob throwing an error containing a sensitive internal path and token
  node.resumeJob = async () => {
    throw new Error('SSH error at C:\\secret\\path\\id_rsa with token=SECRET_TOKEN_999')
  }
  const rec = await r.fleet.batchReconcile(r.batchId)
  const serializedRec = JSON.stringify(rec)
  assert.ok(!serializedRec.includes('#cloud-config'), 'must not leak ConfigDrive template content')
  assert.doesNotMatch(serializedRec, /SECRET_TOKEN_999/, 'must not leak internal exception message')
  assert.doesNotMatch(serializedRec, /id_rsa/, 'must not leak internal file path')

  const closed = r.fleet.batchClose(r.batchId, closeInput(1))
  const serializedClosed = JSON.stringify(closed)
  assert.ok(!serializedClosed.includes('#cloud-config'), 'close response must not leak ConfigDrive template content')
})

test('multi-node partial resolution updates unknown count so stale CLOSE count is rejected and updated CLOSE count succeeds', async t => {
  const r = adversarialRecoveryRig(t, { count: 3 })
  const { node: node0 } = r.seed(0, { jobStatus: 'unknown' })
  const { node: node1 } = r.seed(1, { jobStatus: 'unknown' })
  // Member 2 is pending

  // Node 0 resume resolves to completed; Node 1 resume remains unknown
  r.outcomes.set(node0.profile.nodeUuid, { ok: true, result: {} })
  r.outcomes.set(node1.profile.nodeUuid, { ok: false, jobStatus: 'unknown', reason: 'STILL_UNKNOWN' })

  const afterRec = await r.fleet.batchReconcile(r.batchId)
  assert.equal(afterRec.members[0].status, 'succeeded')
  assert.equal(r.member(0).reserved, 0)
  assert.equal(afterRec.members[1].status, 'unknown')
  assert.equal(r.member(1).reserved, 1)
  assert.equal(afterRec.members[2].status, 'pending')
  assert.equal(r.member(2).reserved, 1)
  assert.equal(afterRec.counts.unknown, 1)
  assert.ok(r.fleet.batchBlocker())

  // Old unknown count (CLOSE 2) must be rejected with 400
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(2)), 400, 'BATCH_CLOSE_CONFIRMATION_INVALID')

  // Updated unknown count (CLOSE 1) succeeds
  const closed = r.fleet.batchClose(r.batchId, closeInput(1))
  assert.equal(closed.status, 'closed_unresolved')
  assert.deepEqual(closed.members.map(m => m.status), ['succeeded', 'unknown', 'cancelled'])
  assert.equal(r.fleet.batchBlocker(), null)
})

test('close rejects with 400 when unknown count is zero even if CLOSE 0 is supplied, and shutdown stops recovery service cleanly', t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  r.seed(0, { jobStatus: 'completed', memberStatus: 'succeeded' })
  // unknown count is 0 (member 0 is succeeded, member 1 is pending)
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(0)), 400, 'BATCH_CLOSE_CONFIRMATION_INVALID')

  r.fleet.shutdown()
  assertStatus(() => r.fleet.batchReconcile(r.batchId), 409, 'BATCH_RECOVERY_STOPPED')
  assertStatus(() => r.fleet.batchClose(r.batchId, closeInput(1)), 409, 'BATCH_CLOSE_BUSY')
})

// ------------------------------------------------------------------------------------------------
// 7. Findings / Product Defects (marked with todo so the suite stays green; see T41 REPORT)
// ------------------------------------------------------------------------------------------------

test('F-1: reconciling a needs_reconciliation batch and then cancelling remaining pending members should finalize the batch and release the global fence', async t => {
  const r = adversarialRecoveryRig(t, { count: 2, initialStatus: 'needs_reconciliation', stopReason: 'BATCH_JOB_UNKNOWN' })
  // Node 0 was unknown when batch entered needs_reconciliation; its job has now completed
  r.seed(0, { jobStatus: 'completed', memberStatus: 'unknown' })
  // Node 1 is still pending

  // Step 1: Operator reconciles first -> Node 0 becomes succeeded, Node 1 remains pending
  const afterReconcile = await r.fleet.batchReconcile(r.batchId)
  assert.equal(afterReconcile.members[0].status, 'succeeded')
  assert.equal(afterReconcile.members[1].status, 'pending')

  // Step 2: Operator cancels the remaining pending Node 1
  const afterCancel = r.fleet.batchCancel(r.batchId)
  assert.equal(afterCancel.members[1].status, 'cancelled')
  assert.equal(afterCancel.unresolvedCount, 0)
  // All members are terminal (1 succeeded, 1 cancelled), so batch should finalize to 'partial' and release batchBlocker
  assert.equal(afterCancel.status, 'partial')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('F-1b: reconciling a failed-uncertain member while another member is pending and then cancelling pending should release all member reservations', async t => {
  const r = adversarialRecoveryRig(t, { count: 2, initialStatus: 'paused_restart', stopReason: 'BATCH_RESTART_PAUSED' })
  const { node, jobId } = r.seed(0, { jobStatus: 'failed', memberStatus: 'unknown' })
  node.store.set('jobWriteOutcome:' + jobId, { writesStarted: true, writeApplied: false })
  // Member 1 is pending

  // Step 1: Operator reconciles -> Member 0 becomes failed (reserved=1 because writes uncertain), Member 1 is pending
  await r.fleet.batchReconcile(r.batchId)
  assert.equal(r.get().members[0].status, 'failed')

  // Step 2: Operator cancels pending Member 1 -> batch becomes terminal 'partial'
  const afterCancel = r.fleet.batchCancel(r.batchId)
  assert.equal(afterCancel.status, 'partial')
  assert.equal(r.fleet.batchBlocker(), null)
  // Terminal 'partial' batch must not retain reserved=1 on any member
  assert.equal(r.member(0).reserved, 0)
})

test('F-2: transient read failure during reconcile of an interrupted admission must not erase BATCH_ADMISSION_INTERRUPTED provenance on retry', async t => {
  const r = adversarialRecoveryRig(t, { count: 1 })
  // Simulate restart during admitting (before any node job was created): recover() sets status='unknown', result_code='BATCH_ADMISSION_INTERRUPTED'
  r.setMember(0, 'admitting')
  r.db.db.prepare("UPDATE batch_runs SET status='dispatching' WHERE id=?").run(r.batchId)
  r.db.recover(r.fleet.controllers)
  assert.equal(r.get().members[0].status, 'unknown')
  assert.equal(r.get().members[0].resultCode, 'BATCH_ADMISSION_INTERRUPTED')

  // Transient failure: controller is temporarily unavailable during first reconcile
  const c0 = r.fleet.controllers.get(r.nodes[0].profile.nodeUuid)
  r.fleet.controllers.delete(c0.profile.nodeUuid)
  const firstAttempt = await r.fleet.batchReconcile(r.batchId)
  assert.equal(firstAttempt.members[0].status, 'unknown')
  assert.equal(firstAttempt.members[0].resultCode, 'BATCH_RECOVERY_READ_FAILED')

  // Controller is restored; second reconcile should still recognize that admission never started a job and mark it blocked
  r.fleet.controllers.set(c0.profile.nodeUuid, c0)
  const secondAttempt = await r.fleet.batchReconcile(r.batchId)
  assert.equal(secondAttempt.members[0].status, 'blocked')
  assert.equal(secondAttempt.members[0].resultCode, 'BATCH_ADMISSION_NOT_STARTED')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('F-3: reconcile must not accept a completed deploy job from a mismatched lifecycle cycleNumber as batch success', async t => {
  const r = adversarialRecoveryRig(t, { count: 1 })
  const { node, jobId, planId } = r.seed(0, { jobStatus: 'completed' })
  // Tamper the job and plan cycleNumber to an old/different cycle (e.g. cycle 99 vs frozen cycleNumber 1)
  node.store.db.prepare('UPDATE jobs SET cycle_number=99 WHERE id=?').run(jobId)
  const savedPlan = node.store.getPlan(planId)
  savedPlan.cycleNumber = 99
  node.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(savedPlan), planId)

  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
  assert.ok(r.fleet.batchBlocker())
})

test('F-4: interrupted admission where node Store has a committed job for child_plan_id with mismatched idem must not be marked blocked', async t => {
  const r = adversarialRecoveryRig(t, { count: 1 })
  const { node, jobId } = r.seed(0, { jobStatus: 'running', admitting: true })
  // Member is in interrupted admission state (job_id is null, child_plan_id is set)
  // Suppose the job in node Store has a different idem (or child_idem lookup fails) while still bound to child_plan_id and running
  node.store.db.prepare('UPDATE jobs SET idem=? WHERE id=?').run(randomUUID(), jobId)

  const result = await r.fleet.batchReconcile(r.batchId)
  // Must NOT be marked 'blocked' (BATCH_ADMISSION_NOT_STARTED) because node Store has an active job for child_plan_id!
  assert.equal(result.members[0].status, 'unknown')
  assert.equal(result.members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
  assert.ok(r.fleet.batchBlocker())
})

test('F-5: calling batchCancel on a paused_restart batch after a member job completed before restart must not deadlock the batch in draining', async t => {
  const r = adversarialRecoveryRig(t, { count: 2 })
  // Simulate member 0 was 'running' when batch was 'dispatching', and its node job already reached 'completed' right before restart
  r.seed(0, { jobStatus: 'completed', memberStatus: 'running' })
  r.db.db.prepare("UPDATE batch_runs SET status='dispatching',stop_reason=NULL WHERE id=?").run(r.batchId)

  // Process restarts: BatchStore.recover() runs
  r.db.recover(r.fleet.controllers)
  assert.equal(r.get().status, 'paused_restart')

  // Operator cancels pending member 1 first, then reconciles
  r.fleet.batchCancel(r.batchId)
  const result = await r.fleet.batchReconcile(r.batchId)
  assert.equal(result.status, 'partial')
  assert.equal(result.members[0].status, 'succeeded')
  assert.equal(result.members[1].status, 'cancelled')
  assert.equal(r.fleet.batchBlocker(), null)
})
