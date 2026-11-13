// T47: adversarial tests for W-17 S1 batch action framework.
// Synthetic placeholders only: no real machines, no OpenStack, no BMC, no network.
// Product defects are preserved with { todo: '...' } so the suite stays green; see T47 REPORT.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { BatchRecovery } from '../server/batch-recovery.mjs'
import {
  batchDigest,
  batchError,
  captureBatch,
  createBatchPlan,
  parseBatchConfirmation,
  parseBatchPlan,
  publicBatchPlan,
  verifyBatchConfirmation,
} from '../server/batch-plan.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'
import { rig, deferred } from './helpers/batch-rig.mjs'

const assertCode = (fn, expectedCode, expectedStatus) =>
  assert.throws(fn, err => err.code === expectedCode && (expectedStatus === undefined || err.status === expectedStatus))

const assertRejectsCode = (fn, expectedCode, expectedStatus) =>
  assert.rejects(fn, err => err.code === expectedCode && (expectedStatus === undefined || err.status === expectedStatus))

async function until(predicate, message = 'synthetic batch state did not settle in time') {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(message)
}

function withoutPilot(work) {
  const previous = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  try {
    return work()
  } finally {
    if (previous === undefined) delete process.env.AIDC_PILOT_NODE
    else process.env.AIDC_PILOT_NODE = previous
  }
}

function deploySyntheticRig(t, { count = 2, concurrency = 1, enabled = true } = {}) {
  const cleanupState = { skip: false }
  let cleanup
  t.after(async () => { if (!cleanupState.skip) await cleanup?.() })
  const base = withoutPilot(() => rig(t, { nodes: 1 }))
  const { fleet, store, calls, gates, snapshotGates } = base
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
      if (action === 'catalog') {
        return { ok: true, catalog: { checkedAt: new Date().toISOString(), error: null, images: [image] } }
      }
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
  const value = {
    planId: plan.id,
    digest: plan.digest,
    confirmation: plan.confirmation,
    exclusiveWindow: true,
    overwriteDisks: true,
    idempotencyKey: randomUUID(),
  }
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

  return { ...base, nodes, input, image, plan, value, clock, snapshots, factory, rows, start, deployments, finish, get, cleanupState }
}

function customFrameworkRig(t, { count = 2, concurrency = 1, patchAdapter = {} } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t47-'))
  const events = []
  const baseAdapter = {
    id: 'custom',
    planAction: 'batch_custom',
    jobAction: 'custom_step',
    consent: ['exclusiveWindow'],
    privateFields: ['customSecret'],
    executeFlags: { exclusiveWindow: true },
    parse(input) {
      return { members: input.members, concurrency: input.concurrency }
    },
    preflight(input) {
      return { eligible: true, nodes: input.nodeUuids.map(nodeUuid => ({ nodeUuid, eligible: true, reasons: [], warnings: [] })) }
    },
    capture(request, fleet) {
      return {
        eligible: true,
        nodes: [],
        concurrency: request.concurrency,
        members: request.members.map(m => ({
          nodeUuid: m.nodeUuid,
          nodeName: fleet.controllers.get(m.nodeUuid).profile.nodeName,
          cycleNumber: 1,
          proof: 'proof-' + m.nodeUuid,
        })),
        customSecret: { token: 'secret-value' },
      }
    },
    confirmation: frozen => 'CUSTOM ' + frozen.members.length,
    async prepare(ctx) {
      events.push({ step: 'prepare', nodeUuid: ctx.frozen.nodeUuid })
      return ctx.controller.prepare('custom_step')
    },
    verify(ctx) {
      events.push({ step: 'verify', nodeUuid: ctx.frozen.nodeUuid })
      const saved = ctx.controller.store.getPlan(ctx.child.id)
      if (!saved || saved.action !== 'custom_step' || saved.nodeUuid !== ctx.frozen.nodeUuid || saved.proof !== ctx.frozen.proof) {
        throw batchError(409, 'BATCH_CHILD_PLAN_MISMATCH', '子計畫與批次凍結值不符')
      }
    },
    matchesChild(frozen, child, job) {
      return Boolean(frozen && child && child.action === 'custom_step'
        && child.nodeUuid === frozen.nodeUuid && child.cycleNumber === frozen.cycleNumber
        && job.cycle_number === frozen.cycleNumber && child.proof === frozen.proof)
    },
    failureOutcome() {
      return { code: 'CUSTOM_FAILED', unsafe: true }
    },
    memberMessage: status => (status === 'succeeded' ? 'Custom succeeded' : null),
    batchFields: () => ({}),
    ...patchAdapter,
  }

  const actions = createBatchActionRegistry([deployBatchAction, baseAdapter])
  const rootStore = new Store(join(folder, 'fleet.sqlite'))
  const fleet = Object.create(Fleet.prototype)
  const profiles = Array.from({ length: count }, (_, i) => ({
    nodeUuid: randomUUID(),
    nodeName: 'node-' + String.fromCharCode(65 + i),
  }))

  Object.assign(fleet, {
    store: rootStore,
    controllers: new Map(),
    executingNodes: new Set(),
    hardwareEnabled: true,
    batchDeployEnabled: true,
    batchDispatchEnabled: true,
    batchActionRegistry: actions,
    administrativePending: () => false,
  })

  for (const profile of profiles) {
    const nodeStore = new Store(join(folder, profile.nodeUuid + '.sqlite'))
    const controller = {
      profile,
      store: nodeStore,
      connected: true,
      shutdown() {},
      async refresh() {
        events.push({ step: 'refresh', nodeUuid: profile.nodeUuid })
      },
      async prepare(action = 'custom_step', targetNodeUuid = profile.nodeUuid) {
        const plan = {
          id: randomUUID(),
          action,
          nodeUuid: targetNodeUuid,
          cycleNumber: nodeStore.cycleNumber(),
          proof: 'proof-' + targetNodeUuid,
          confirmation: 'CONFIRM-CHILD',
        }
        nodeStore.plan(plan)
        return plan
      },
      async execute(input) {
        events.push({ step: 'execute', nodeUuid: profile.nodeUuid, input })
        const prior = nodeStore.byIdempotency(input.idempotencyKey)
        if (prior) {
          if (prior.plan_id !== input.planId) throw new Error('同一 idempotency key 不可換計畫')
          return { jobId: prior.id }
        }
        const childPlan = nodeStore.getPlan(input.planId)
        if (!childPlan || childPlan.consumed) throw new Error('計畫已使用或不存在')
        if (input.confirmation !== childPlan.confirmation) throw new Error('確認碼不符')
        const jobId = randomUUID()
        nodeStore.begin({ id: jobId, planId: input.planId, action: childPlan.action, title: 'Custom', idem: input.idempotencyKey })
        nodeStore.status(jobId, 'running')
        return { jobId }
      },
      async resumeJob(jobId) {
        events.push({ step: 'resume', nodeUuid: profile.nodeUuid, jobId })
      },
    }
    fleet.controllers.set(profile.nodeUuid, controller)
  }

  fleet.batchDatabase().recover(fleet.controllers)
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })

  t.after(() => {
    fleet.dispatcher.stop()
    fleet.recovery?.stop()
    fleet.batchStore?.close()
    for (const c of fleet.controllers.values()) c.store.close()
    rootStore.close()
  })

  const input = { members: profiles.map(p => ({ nodeUuid: p.nodeUuid })), concurrency }
  const plan = () => fleet.batchPlan(input, 'operator-A', 'custom').plan
  const confirmInput = p => ({
    planId: p.id,
    digest: p.digest,
    confirmation: p.confirmation,
    exclusiveWindow: true,
    idempotencyKey: randomUUID(),
  })

  return { folder, events, profiles, fleet, rootStore, actions, baseAdapter, input, plan, confirmInput }
}

// ================================================================================================
// Section A: 部署行為一致性與 refreshImages 移動影響
// ================================================================================================

test('A-1: deployment parse, capture, confirmation error codes and admission call order match pre-refactor contract', async t => {
  const r = deploySyntheticRig(t, { count: 1, concurrency: 1, enabled: false })
  const nodeUuid = r.nodes[0].profile.nodeUuid
  const validTarget = { kind: 'disk', memberWwns: [r.nodes[0].profile.disks[0].wwn] }

  // 1. Input error codes
  assertCode(() => parseBatchPlan({ imageId: 'bad', members: [{ nodeUuid, storageTarget: validTarget }], template: defaultBatchTemplate() }), 'BATCH_INPUT_INVALID', 400)
  assertCode(() => parseBatchPlan({ imageId: r.image.id, members: [{ nodeUuid, storageTarget: validTarget, hostname: 'host-a' }], namingRule: { prefix: 'p-' }, template: defaultBatchTemplate() }), 'BATCH_NAMING_INVALID', 400)
  assertCode(() => parseBatchPlan({ imageId: r.image.id, members: [{ nodeUuid, storageTarget: validTarget }], template: 'not-cloud-config' }), 'BATCH_TEMPLATE_INVALID', 400)
  assertCode(() => r.fleet.batchPlan({ imageId: r.image.id, members: [{ nodeUuid, storageTarget: { kind: 'disk', memberWwns: ['eui.nonexistent'] } }], template: defaultBatchTemplate() }, 'operator-A'), 'BATCH_STORAGE_TARGET_INVALID', 400)

  // 2. Confirmation error codes
  assertCode(() => verifyBatchConfirmation(r.plan, r.value, 'operator-B', r.fleet), 'BATCH_OPERATOR_MISMATCH', 403)
  assertCode(() => verifyBatchConfirmation(r.plan, r.value, 'operator-A', r.fleet, { now: Date.parse(r.plan.expiresAt) + 1 }), 'BATCH_PLAN_EXPIRED', 409)
  assertCode(() => verifyBatchConfirmation(r.plan, { ...r.value, digest: '0'.repeat(64) }, 'operator-A', r.fleet), 'BATCH_DIGEST_MISMATCH', 409)
  assertCode(() => verifyBatchConfirmation(r.plan, { ...r.value, overwriteDisks: false }, 'operator-A', r.fleet), 'BATCH_CONSENT_REQUIRED', 400)

  // 3. Admission order for deploy:
  // Framework calls controller.refresh() ('snapshot') -> deploy.prepare calls refreshImages() ('catalog')
  // and controller.prepare('deploy') ('catalog' + 'snapshot') -> controller.execute() ('snapshot' + 'catalog' + 'deploy')
  r.fleet.batchDeployEnabled = true
  r.fleet.batchDispatchEnabled = true
  const { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  const actionsCalled = r.calls.filter(c => c.nodeUuid === nodeUuid).map(c => c.action)
  assert.deepEqual(actionsCalled, ['snapshot', 'catalog', 'catalog', 'snapshot', 'snapshot', 'catalog', 'deploy'])
  r.finish(0)
  await until(() => r.get(batchId).status === 'completed')
})

test('A-2: moving refreshImages into deploy.prepare avoids unnecessary catalog call when connected=false or deadline expired', async t => {
  const r = deploySyntheticRig(t, { count: 1, concurrency: 1 })
  const node0 = r.nodes[0]
  node0.refresh = async () => { node0.connected = false }

  const { batchId } = r.start()
  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).members[0].status, 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_LIVE_READ_FAILED')
  // Catalog was never queried because framework checked connected before calling adapter.prepare
  assert.equal(r.calls.filter(c => c.action === 'catalog').length, 0)
})

// ================================================================================================
// Section B: execute 邊界後拒絕（查無 child_idem 工作）是否造成批次永久卡死（最優先）
// ================================================================================================

test('B-1: real Controller.execute pre-begin rejection marks only that member not started and the batch carries on', async t => {
  const r = deploySyntheticRig(t, { count: 2, concurrency: 1 })
  const c0 = r.nodes[0]
  // The node changes between prepare() and execute()'s own refresh, so execute refuses before store.begin.
  const origPrepare = c0.prepare.bind(c0)
  c0.prepare = async (...args) => {
    const child = await origPrepare(...args)
    r.snapshots.get(c0.profile.nodeUuid).node.power_state = 'power on'
    return child
  }
  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  const member0 = r.fleet.batchDatabase().recoveryMembers(batchId)[0]
  assert.equal(c0.store.byIdempotency(member0.child_idem), null, 'execute refused before store.begin')
  assert.equal(c0.store.getPlan(member0.child_plan_id)?.consumed, false, 'child plan was never consumed')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CHILD_PRECHECK_FAILED')
  assert.equal(member0.reserved, 0, 'the machine is released')
  assert.equal(r.get(batchId).stopReason, null, 'a refused member does not stop the batch')
  await until(() => r.get(batchId).members[1].status !== 'pending')
})

function uncertainMember(t) {
  const r = customFrameworkRig(t, { count: 1, concurrency: 1 })
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(r.plan()), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)
  return { r, batchId, db, member: db.claim(batchId) }
}

test('B-2: a member left uncertain with no job is released by reconcile', async t => {
  const { r, batchId, db, member } = uncertainMember(t)
  db.settle(batchId, member.id, 'unknown', 'BATCH_LOCAL_RESULT_UNCERTAIN', true)
  db.finish(batchId)
  assert.equal(r.fleet.batchGet(batchId).status, 'needs_reconciliation')
  assert.ok(r.fleet.batchBlocker())
  const reconciled = await r.fleet.batchReconcile(batchId)
  assert.equal(reconciled.members[0].status, 'blocked')
  assert.equal(reconciled.members[0].resultCode, 'BATCH_ADMISSION_NOT_STARTED')
  assert.equal(r.fleet.batchBlocker(), null)
  r.fleet.assertBatchWritable()
})

test('B-3: an uncertain member whose job does exist is never treated as not started', async t => {
  const { r, batchId, db, member } = uncertainMember(t)
  const c0 = r.fleet.controllers.get(member.node_uuid)
  const child = await c0.prepare('custom_step')
  db.childPlan(member.id, child.id)
  c0.store.begin({ id: randomUUID(), planId: child.id, action: 'custom_step', title: 'Custom', idem: member.child_idem })
  db.settle(batchId, member.id, 'unknown', 'BATCH_LOCAL_RESULT_UNCERTAIN', true)
  db.finish(batchId)
  const reconciled = await r.fleet.batchReconcile(batchId)
  assert.equal(reconciled.members[0].status, 'unknown')
  assert.ok(r.fleet.batchBlocker())
})

// ================================================================================================
// Section C: 轉接器繞不過安全邊界（惡意或寫錯的轉接器）
// ================================================================================================

test('C-1: deploy adapter prepare returning a child plan belonging to another node or already consumed is caught by verify', async t => {
  const r = deploySyntheticRig(t, { count: 2, concurrency: 1 })
  const c0 = r.nodes[0], c1 = r.nodes[1]
  // Node 0's prepare returns a plan created on Node 1
  c0.prepare = async () => {
    const wrongPlan = {
      id: randomUUID(),
      action: 'deploy',
      nodeUuid: c1.profile.nodeUuid,
      cycleNumber: 1,
      profileHash: c0.profileHash,
      snapshotHash: batchDigest(c0.store.get('snapshot')),
      storageMode: 'direct',
      storageTarget: r.input.members[0].storageTarget,
      image: r.image,
      configDrive: { id: c0.configDriveVersion().id, sha256: r.plan.members[0].configDrive.sha256 },
      confirmation: 'DEPLOY',
    }
    c0.store.plan(wrongPlan)
    return wrongPlan
  }

  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  await until(() => r.deployments().length === 1)
  r.finish(1)
  await until(() => r.get(batchId).status === 'partial')
})

test('C-2: adapter prepare returning an already-consumed child plan is rejected before or at execute and never double-runs', async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      async prepare(ctx) {
        const child = await ctx.controller.prepare('custom_step')
        // Mark the child plan as already consumed before returning
        ctx.controller.store.db.prepare('UPDATE plans SET consumed=1 WHERE id=?').run(child.id)
        return child
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).status !== 'dispatching')
  // Because child plan was already consumed, controller.execute throws '計畫已使用或不存在', no job is created in Store
  const c0 = r.fleet.controllers.get(r.profiles[0].nodeUuid)
  assert.equal(c0.store.jobs().length, 0)
})

test('C-3: adapter prepare calling controller.execute directly behind framework back is caught by framework execute binding', async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      async prepare(ctx) {
        const child = await ctx.controller.prepare('custom_step')
        // Malicious adapter calls execute itself with its own random idempotencyKey!
        await ctx.controller.execute({
          planId: child.id,
          confirmation: child.confirmation,
          exclusiveWindow: true,
          idempotencyKey: randomUUID(),
        })
        return child
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A')
  // Framework will call controller.execute with member.child_idem, which will fail because child.id is already consumed
  // and member.child_idem is not bound to the rogue job!
  await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
  const batch = r.fleet.batchGet(batchId)
  assert.equal(batch.members[0].status, 'unknown')
  assert.notEqual(batch.members[0].status, 'succeeded', 'rogue job must never be adopted as succeeded')
})

test('C-4: adapter verify mutating frozen or plan in place cannot corrupt persisted batch_plans or bypass subsequent checks', async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      verify(ctx) {
        // Maliciously mutate frozen and plan in place during verify
        ctx.frozen.nodeUuid = randomUUID()
        ctx.frozen.proof = 'tampered-in-verify'
        ctx.plan.action = 'tampered_action'
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).members[0].status === 'running')
  // Persisted plan in SQLite is unaffected by in-memory mutation in verify()
  const persistedPlan = r.fleet.batchDatabase().plan(p.id).plan
  assert.equal(persistedPlan.action, 'batch_custom')
  assert.equal(persistedPlan.members[0].nodeUuid, r.profiles[0].nodeUuid)
  assert.equal(persistedPlan.members[0].proof, 'proof-' + r.profiles[0].nodeUuid)
})

test('C-5: adapter capture returning members in a different order or mutating request.members is rejected by createBatchPlan', t => {
  const r = customFrameworkRig(t, {
    count: 2,
    patchAdapter: {
      capture(request, fleet) {
        const reversed = [...request.members].reverse()
        return {
          eligible: true,
          nodes: [],
          concurrency: request.concurrency,
          members: reversed.map(m => ({
            nodeUuid: m.nodeUuid,
            nodeName: fleet.controllers.get(m.nodeUuid).profile.nodeName,
            cycleNumber: 1,
          })),
          customSecret: {},
        }
      },
    },
  })
  assertCode(() => r.fleet.batchPlan(r.input, 'operator-A', 'custom'), 'BATCH_CAPTURE_INVALID', 409)
})

test('C-5b: adapter confirmation(frozen) mutating its argument cannot change the plan', t => {
  const r = customFrameworkRig(t, {
    count: 2,
    patchAdapter: {
      confirmation(frozen) {
        frozen.members.reverse()
        frozen.concurrency = 999
        return 'CUSTOM 2'
      },
    },
  })
  const { plan } = r.fleet.batchPlan(r.input, 'operator-A', 'custom')
  assert.deepEqual(plan.members.map(member => member.nodeUuid), r.input.members.map(member => member.nodeUuid))
  assert.equal(plan.concurrency, r.input.concurrency ?? 1)
})

test('C-6: adapter confirmation returning empty string or undefined must be rejected instead of allowing empty confirmation', {
}, t => {
  for (const badConfirmation of ['', undefined, null]) {
    const r = customFrameworkRig(t, {
      count: 1,
      patchAdapter: {
        confirmation: () => badConfirmation,
      },
    })
    assert.throws(() => {
      const p = r.plan()
      r.fleet.batchConfirm({
        planId: p.id,
        digest: p.digest,
        confirmation: badConfirmation,
        exclusiveWindow: true,
        idempotencyKey: randomUUID(),
      }, 'operator-A', { deploy: false, dispatch: false })
    }, 'Empty or non-string confirmation code must not be accepted')
  }
})

test('C-7: adapter with empty consent array rejects any extra consent flags and succeeds when no consent flags are passed', t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      consent: [],
      executeFlags: {},
    },
  })
  const p = r.plan()
  // Passing exclusiveWindow when adapter.consent is [] must be rejected with BATCH_CONSENT_REQUIRED
  assertCode(() => r.fleet.batchConfirm({
    planId: p.id,
    digest: p.digest,
    confirmation: p.confirmation,
    exclusiveWindow: true,
    idempotencyKey: randomUUID(),
  }, 'operator-A', { deploy: false, dispatch: false }), 'BATCH_CONSENT_REQUIRED', 400)

  // Passing only base fields succeeds
  const res = r.fleet.batchConfirm({
    planId: p.id,
    digest: p.digest,
    confirmation: p.digest ? p.confirmation : '',
    idempotencyKey: randomUUID(),
  }, 'operator-A', { deploy: false, dispatch: false })
  assert.ok(res.batchId)
})

test('C-8: adapter failureOutcome throwing or returning invalid value in dispatcher.tick() must not leave running member unsettled forever', {
}, async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      failureOutcome() {
        throw new Error('adapter failureOutcome bug')
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).members[0].status === 'running')
  const member = r.fleet.batchGet(batchId).members[0]
  const c0 = r.fleet.controllers.get(member.nodeUuid)
  c0.store.status(member.jobId, 'failed')

  r.fleet.dispatcher.tick()
  // Even if failureOutcome throws, member should be settled conservatively (e.g. unknown or failed with unsafe=true) and batch moved to needs_reconciliation
  assert.equal(r.fleet.batchGet(batchId).status, 'needs_reconciliation')
})

test('C-8b: adapter failureOutcome throwing during reconcile settles as failed with an unproven outcome', async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      failureOutcome() {
        throw new Error('adapter failureOutcome bug during reconcile')
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)
  const claimed = db.claim(batchId)
  const c0 = r.fleet.controllers.get(claimed.node_uuid)
  const child = await c0.prepare('custom_step')
  db.childPlan(claimed.id, child.id)
  const jobId = randomUUID()
  c0.store.begin({ id: jobId, planId: child.id, action: 'custom_step', title: 'Custom', idem: claimed.child_idem })
  c0.store.status(jobId, 'failed')
  db.running(claimed.id, jobId)
  db.recover(r.fleet.controllers)

  const rec = await r.fleet.batchReconcile(batchId)
  assert.equal(rec.members[0].status, 'failed')
  assert.equal(rec.members[0].resultCode, 'BATCH_JOB_FAILED_WRITES_UNCERTAIN')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('C-9: adapter matchesChild throwing during reconcile fails closed to unknown (BATCH_RECOVERY_READ_FAILED)', async t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      matchesChild() {
        throw new Error('matchesChild internal error')
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)
  const claimed = db.claim(batchId)
  const c0 = r.fleet.controllers.get(claimed.node_uuid)
  const child = await c0.prepare('custom_step')
  db.childPlan(claimed.id, child.id)
  const jobId = randomUUID()
  c0.store.begin({ id: jobId, planId: child.id, action: 'custom_step', title: 'Custom', idem: claimed.child_idem })
  c0.store.status(jobId, 'completed')
  db.running(claimed.id, jobId)
  db.recover(r.fleet.controllers)

  const rec = await r.fleet.batchReconcile(batchId)
  assert.equal(rec.members[0].status, 'unknown')
  assert.equal(rec.members[0].resultCode, 'BATCH_RECOVERY_READ_FAILED')
  assert.equal(rec.counts.succeeded, 0)
  assert.ok(r.fleet.batchBlocker())
})

test('C-10: adapter memberMessage or batchFields throwing must not break BatchStore.get(), BatchStore.list(), cancel(), or finish()', {
}, t => {
  const r = customFrameworkRig(t, {
    count: 1,
    patchAdapter: {
      memberMessage() {
        throw new Error('memberMessage unexpected error')
      },
    },
  })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const batch = r.fleet.batchGet(batchId)
  assert.equal(batch.batchId, batchId)
  assert.equal(batch.members[0].message, null)
})

// ================================================================================================
// Section D: 未知動作失敗關閉（動作在批次進行中從註冊表消失）
// ================================================================================================

test('D-1: action disappears from registry while members are admitting, running, and pending: tick transitions admitting/running to unknown, leaves pending unstarted, and cancel cancels pending', async t => {
  const r = customFrameworkRig(t, { count: 3, concurrency: 2 })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)

  // Claim member 0 (becomes running) and member 1 (stays admitting); member 2 stays pending
  const m0 = db.claim(batchId)
  const m1 = db.claim(batchId)
  const c0 = r.fleet.controllers.get(m0.node_uuid)
  const child0 = await c0.prepare('custom_step')
  db.childPlan(m0.id, child0.id)
  const jobId0 = randomUUID()
  c0.store.begin({ id: jobId0, planId: child0.id, action: 'custom_step', title: 'Custom', idem: m0.child_idem })
  c0.store.status(jobId0, 'running')
  db.running(m0.id, jobId0)
  assert.equal(m1.status, 'admitting')

  // Simulate action disappearing from registry (e.g. plan action is no longer in defaultBatchActions)
  const defaultOnly = createBatchActionRegistry([deployBatchAction])
  r.fleet.batchActionRegistry = defaultOnly
  db.actions = defaultOnly

  r.fleet.dispatcher.batchId = batchId
  assertCode(() => r.fleet.dispatcher.tick(), 'BATCH_ACTION_UNKNOWN', 409)

  // Verify states after tick() encountered unknown action:
  const afterTick = r.fleet.batchGet(batchId)
  assert.equal(afterTick.status, 'needs_reconciliation')
  assert.equal(afterTick.stopReason, 'BATCH_ACTION_UNKNOWN')
  // m0 (was running) -> unknown (BATCH_ACTION_UNKNOWN), reserved=1
  // m1 (was admitting) -> unknown (BATCH_ACTION_UNKNOWN), reserved=1
  // m2 (was pending) -> pending, reserved=1
  assert.deepEqual(afterTick.members.map(m => m.status), ['unknown', 'unknown', 'pending'])
  assert.equal(afterTick.members[0].resultCode, 'BATCH_ACTION_UNKNOWN')
  assert.equal(afterTick.members[1].resultCode, 'BATCH_ACTION_UNKNOWN')

  // Cancel works even when action is unknown: cancels pending m2 and releases m2's reservation, while keeping m0 and m1 unknown & reserved
  const afterCancel = r.fleet.batchCancel(batchId)
  assert.equal(afterCancel.status, 'needs_reconciliation')
  assert.deepEqual(afterCancel.members.map(m => m.status), ['unknown', 'unknown', 'cancelled'])
  const rawMembers = db.recoveryMembers(batchId)
  assert.deepEqual(rawMembers.map(m => m.reserved), [1, 1, 0])
  assert.ok(r.fleet.batchBlocker())
})

test('D-2: when action disappears from registry across restart with an unresolved node job, batchClose cannot close because lookup() calls requirePlan(), permanently locking the global fence', {
}, async t => {
  const r = customFrameworkRig(t, { count: 1, concurrency: 1 })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)

  // Member 0 starts a real job in node Store, then service restarts with only defaultBatchActions (without 'custom')
  const m0 = db.claim(batchId)
  const c0 = r.fleet.controllers.get(m0.node_uuid)
  const child0 = await c0.prepare('custom_step')
  db.childPlan(m0.id, child0.id)
  const jobId0 = randomUUID()
  c0.store.begin({ id: jobId0, planId: child0.id, action: 'custom_step', title: 'Custom', idem: m0.child_idem })
  c0.store.status(jobId0, 'unknown')
  db.running(m0.id, jobId0)

  // Service restarts with only deploy registered
  const defaultOnly = createBatchActionRegistry([deployBatchAction])
  r.fleet.batchActionRegistry = defaultOnly
  db.actions = defaultOnly
  db.recover(r.fleet.controllers)

  assert.equal(r.fleet.batchGet(batchId).status, 'paused_restart')
  assert.equal(r.fleet.batchGet(batchId).members[0].status, 'unknown')
  assert.equal(c0.store.unresolved()?.id, jobId0, 'node 0 has a valid unresolved job fence in its Store')

  // Operator cannot reconcile (throws BATCH_ACTION_UNKNOWN)
  assertCode(() => r.fleet.batchReconcile(batchId), 'BATCH_ACTION_UNKNOWN', 409)

  // Operator attempts to close and hand off the fenced node so other nodes can work:
  const closed = r.fleet.batchClose(batchId, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })
  assert.equal(closed.status, 'closed_unresolved')
  assert.equal(r.fleet.batchBlocker(), null)
})

function vanishedAdapterRig(t) {
  const r = customFrameworkRig(t, { count: 1, concurrency: 1 })
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(r.plan()), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)
  const member = db.claim(batchId), controller = r.fleet.controllers.get(member.node_uuid)
  const restart = () => {
    const defaultOnly = createBatchActionRegistry([deployBatchAction])
    r.fleet.batchActionRegistry = defaultOnly
    db.actions = defaultOnly
    db.recover(r.fleet.controllers)
  }
  return { r, batchId, db, member, controller, restart }
}
const closeOne = (r, batchId) => r.fleet.batchClose(batchId, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })

test('D-4: adapter gone while the job still runs: reconcile hands the member to close, which keeps the node fence', async t => {
  const { r, batchId, db, member, controller, restart } = vanishedAdapterRig(t)
  const child = await controller.prepare('custom_step'), jobId = randomUUID()
  db.childPlan(member.id, child.id)
  controller.store.begin({ id: jobId, planId: child.id, action: 'custom_step', title: 'Custom', idem: member.child_idem })
  controller.store.status(jobId, 'running')
  db.running(member.id, jobId)
  restart()
  assert.equal(r.fleet.batchGet(batchId).members[0].status, 'running')
  assertCode(() => r.fleet.batchReconcile(batchId), 'BATCH_ACTION_UNKNOWN', 409)
  assert.equal(r.fleet.batchGet(batchId).members[0].status, 'unknown')
  assert.equal(closeOne(r, batchId).status, 'closed_unresolved')
  assert.equal(r.fleet.batchBlocker(), null)
  assert.equal(controller.store.unresolved()?.id, jobId, 'the node stays fenced by its own job')
})

test('D-5: adapter gone and no job ever started: close releases the machine', t => {
  const { r, batchId, restart } = vanishedAdapterRig(t)
  restart()
  assert.equal(r.fleet.batchGet(batchId).members[0].status, 'unknown')
  assert.equal(closeOne(r, batchId).status, 'closed_unresolved')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('D-6: adapter gone and a consumed child plan with no job cannot be proven idle, so close refuses', async t => {
  const { r, batchId, db, member, controller, restart } = vanishedAdapterRig(t)
  const child = await controller.prepare('custom_step')
  db.childPlan(member.id, child.id)
  controller.store.db.prepare('UPDATE plans SET consumed=1 WHERE id=?').run(child.id)
  restart()
  assertCode(() => closeOne(r, batchId), 'BATCH_CLOSE_UNFENCED', 409)
})

test('D-3: if all members are still pending when action disappears and batch is paused_restart, cancel CAN finalize and release the global fence', t => {
  const r = customFrameworkRig(t, { count: 2, concurrency: 1 })
  const p = r.plan()
  const { batchId } = r.fleet.batchConfirm(r.confirmInput(p), 'operator-A', { deploy: false, dispatch: false })
  const db = r.fleet.batchDatabase()
  db.start(batchId)

  // Service restarts before any member is claimed, and new version no longer has 'custom' action
  const defaultOnly = createBatchActionRegistry([deployBatchAction])
  r.fleet.batchActionRegistry = defaultOnly
  db.actions = defaultOnly
  db.recover(r.fleet.controllers)

  assert.equal(r.fleet.batchGet(batchId).status, 'paused_restart')
  assert.ok(r.fleet.batchBlocker())

  // Cancel cancels all pending members and finalizes batch to 'cancelled', releasing the global fence!
  const cancelled = r.fleet.batchCancel(batchId)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(r.fleet.batchBlocker(), null)
})

// ================================================================================================
// Section E: 舊資料相容與缺 action 畸形資料防護
// ================================================================================================

test('E-1: pre-refactor batch_plans row with action:"batch_deploy" supports get, list, confirm, and reconcile', async t => {
  const r = deploySyntheticRig(t, { count: 1, concurrency: 1, enabled: false })
  const db = r.fleet.batchDatabase()

  // Verify the saved plan in batch_plans has action: 'batch_deploy'
  const stored = db.plan(r.plan.id)
  assert.equal(stored.plan.action, 'batch_deploy')

  // Confirm, start, simulate restart with completed job, and reconcile
  const { batchId } = r.fleet.batchConfirm(r.value, 'operator-A', { deploy: false, dispatch: false })
  assert.equal(r.fleet.batchGet(batchId).status, 'confirmed')
  assert.equal(r.fleet.batchList().batches[0].batchId, batchId)
  assert.equal(r.fleet.batchGet(batchId).image.id, r.image.id)

  db.start(batchId)
  const claimed = db.claim(batchId)
  const c0 = r.nodes[0]
  const drive = stored.plan.configDrives[0]
  c0.saveConfigDrive({ text: drive.text, expectedVersionId: c0.configDriveVersion().id, label: 'batch:' + batchId })
  const child = await c0.prepare('deploy', r.image.id, undefined, r.input.members[0].storageTarget)
  db.childPlan(claimed.id, child.id)
  const jobId = randomUUID()
  c0.store.begin({ id: jobId, planId: child.id, action: 'deploy', title: 'deploy', idem: claimed.child_idem })
  c0.store.status(jobId, 'completed')
  db.running(claimed.id, jobId)
  db.recover(r.fleet.controllers)

  const reconciled = await r.fleet.batchReconcile(batchId)
  assert.equal(reconciled.status, 'completed')
  assert.equal(reconciled.members[0].status, 'succeeded')
  assert.equal(reconciled.members[0].message, '部署完成，待交付驗收')
})

test('E-2: malformed legacy plan missing action field (or action: null/empty) is never treated as deploy and fails closed with BATCH_ACTION_UNKNOWN', async t => {
  const r = deploySyntheticRig(t, { count: 1, concurrency: 1, enabled: false })
  const db = r.fleet.batchDatabase()

  for (const badAction of [undefined, null, '', 'deploy']) {
    const raw = db.plan(r.plan.id).plan
    if (badAction === undefined) delete raw.action
    else raw.action = badAction
    db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(raw), r.plan.id)

    // Must NOT fall back to deployBatchAction on confirm!
    assertCode(() => r.fleet.batchConfirm(r.value, 'operator-A'), 'BATCH_ACTION_UNKNOWN', 409)
  }

  // Restore valid action to confirm, then delete action from persisted JSON to test get/list/start/tick/reconcile
  const validRaw = db.plan(r.plan.id).plan
  validRaw.action = 'batch_deploy'
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(validRaw), r.plan.id)
  const { batchId } = r.fleet.batchConfirm(r.value, 'operator-A', { deploy: false, dispatch: false })

  delete validRaw.action
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(validRaw), r.plan.id)

  // get and list still work without throwing
  assert.equal(r.fleet.batchGet(batchId).batchId, batchId)
  assert.equal(r.fleet.batchList().batches.length, 1)

  // start, tick, and reconcile all reject with BATCH_ACTION_UNKNOWN and never run deploy
  r.fleet.batchDeployEnabled = true
  r.fleet.batchDispatchEnabled = true
  assertCode(() => r.fleet.dispatcher.start(batchId), 'BATCH_ACTION_UNKNOWN', 409)
  db.start(batchId)
  r.fleet.dispatcher.batchId = batchId
  assertCode(() => r.fleet.dispatcher.tick(), 'BATCH_ACTION_UNKNOWN', 409)
  assert.equal(r.fleet.batchGet(batchId).status, 'needs_reconciliation')
  assertCode(() => r.fleet.batchReconcile(batchId), 'BATCH_ACTION_UNKNOWN', 409)
  assert.equal(r.deployments().length, 0)
})

// ================================================================================================
// Section F: 註冊表驗證與不可變性
// ================================================================================================

test('F-1: createBatchActionRegistry rejects duplicate id, duplicate planAction, missing methods, reserved privateFields, and invalid executeFlags', () => {
  const base = {
    id: 'a1',
    planAction: 'batch_a1',
    jobAction: 'job_a1',
    consent: ['exclusiveWindow'],
    privateFields: ['secretField'],
    executeFlags: { exclusiveWindow: true },
    parse: x => x,
    preflight: () => ({ eligible: true, nodes: [] }),
    capture: () => ({ eligible: true, nodes: [], members: [], concurrency: 1 }),
    confirmation: () => 'CONFIRM 1',
    prepare: async () => ({ id: randomUUID() }),
    verify: () => {},
    matchesChild: () => true,
    failureOutcome: () => ({ code: 'FAIL', unsafe: true }),
    memberMessage: () => null,
    batchFields: () => ({}),
  }

  // 1. Duplicate id
  assert.throws(() => createBatchActionRegistry([base, { ...base, planAction: 'batch_a2' }]), /Invalid batch action adapter/)

  // 2. Duplicate planAction
  assert.throws(() => createBatchActionRegistry([base, { ...base, id: 'a2' }]), /Invalid batch action adapter/)

  // 3. Missing required methods
  for (const method of ['parse', 'preflight', 'capture', 'confirmation', 'prepare', 'verify', 'matchesChild', 'failureOutcome', 'memberMessage', 'batchFields']) {
    assert.throws(() => createBatchActionRegistry([{ ...base, [method]: null }]), /Invalid batch action adapter/)
  }

  // 4. Non-array consent or privateFields, or duplicate consent
  assert.throws(() => createBatchActionRegistry([{ ...base, consent: 'exclusiveWindow' }]), /Invalid batch action adapter/)
  assert.throws(() => createBatchActionRegistry([{ ...base, privateFields: null }]), /Invalid batch action adapter/)
  assert.throws(() => createBatchActionRegistry([{ ...base, consent: ['exclusiveWindow', 'exclusiveWindow'] }]), /Invalid batch action adapter/)

  // 5. Reserved keys in consent or executeFlags
  for (const reserved of ['planId', 'confirmation', 'digest', 'idempotencyKey']) {
    assert.throws(() => createBatchActionRegistry([{ ...base, consent: [reserved] }]), /Invalid batch action adapter/)
    assert.throws(() => createBatchActionRegistry([{ ...base, executeFlags: { [reserved]: true } }]), /Invalid batch action adapter/)
  }

  // 6. executeFlags key not in consent, or value !== true
  assert.throws(() => createBatchActionRegistry([{ ...base, executeFlags: { unconsentedFlag: true } }]), /Invalid batch action adapter/)
  assert.throws(() => createBatchActionRegistry([{ ...base, executeFlags: { exclusiveWindow: false } }]), /Invalid batch action adapter/)

  // 7. Reserved keys in privateFields
  for (const reserved of ['id', 'action', 'digest', 'members', 'request']) {
    assert.throws(() => createBatchActionRegistry([{ ...base, privateFields: [reserved] }]), /Invalid batch action adapter/)
  }
})

test('F-2: createBatchActionRegistry freezes registry, adapter copy, consent, privateFields, and executeFlags against post-registration mutation', () => {
  const mutableConsent = ['exclusiveWindow']
  const mutablePrivate = ['secretField']
  const mutableFlags = { exclusiveWindow: true }
  const mutableAdapter = {
    id: 'mut',
    planAction: 'batch_mut',
    jobAction: 'job_mut',
    consent: mutableConsent,
    privateFields: mutablePrivate,
    executeFlags: mutableFlags,
    parse: x => x,
    preflight: () => ({ eligible: true, nodes: [] }),
    capture: () => ({ eligible: true, nodes: [], members: [], concurrency: 1 }),
    confirmation: () => 'CONFIRM 1',
    prepare: async () => ({ id: randomUUID() }),
    verify: () => {},
    matchesChild: () => true,
    failureOutcome: () => ({ code: 'FAIL', unsafe: true }),
    memberMessage: () => null,
    batchFields: () => ({}),
  }

  const registry = createBatchActionRegistry([mutableAdapter])

  // Mutating original input objects after registration must not affect the registered adapter
  mutableConsent.push('injectedConsent')
  mutablePrivate.push('injectedPrivate')
  mutableFlags.planId = 'injected-plan-id'
  mutableAdapter.jobAction = 'hijacked_job'

  const registered = registry.byId('mut')
  assert.deepEqual(registered.consent, ['exclusiveWindow'])
  assert.deepEqual(registered.privateFields, ['secretField'])
  assert.deepEqual(registered.executeFlags, { exclusiveWindow: true })
  assert.equal(registered.jobAction, 'job_mut')

  // Attempting to mutate the registered objects directly throws TypeError
  assert.throws(() => { registry.byId = () => null }, TypeError)
  assert.throws(() => { registered.jobAction = 'other' }, TypeError)
  assert.throws(() => { registered.consent.push('x') }, TypeError)
  assert.throws(() => { registered.privateFields.push('x') }, TypeError)
  assert.throws(() => { registered.executeFlags.planId = 'x' }, TypeError)
  assert.throws(() => { registry.consentFields.push('x') }, TypeError)
})

test('F-3: createBatchActionRegistry must reject reserved public metadata keys (createdBy, createdAt, expiresAt, confirmation) in privateFields', {
}, () => {
  const base = {
    id: 'bad_priv',
    planAction: 'batch_bad_priv',
    jobAction: 'job_bad_priv',
    consent: ['exclusiveWindow'],
    privateFields: ['createdBy'],
    executeFlags: { exclusiveWindow: true },
    parse: x => x,
    preflight: () => ({ eligible: true, nodes: [] }),
    capture: () => ({ eligible: true, nodes: [], members: [], concurrency: 1 }),
    confirmation: () => 'CONFIRM 1',
    prepare: async () => ({ id: randomUUID() }),
    verify: () => {},
    matchesChild: () => true,
    failureOutcome: () => ({ code: 'FAIL', unsafe: true }),
    memberMessage: () => null,
    batchFields: () => ({}),
  }
  assert.throws(() => createBatchActionRegistry([base]), /Invalid batch action adapter/)
})
