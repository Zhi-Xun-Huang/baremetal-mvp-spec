import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { batchDigest, createBatchPlan } from '../server/batch-plan.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { inspectBatchAction } from '../server/batch-inspect.mjs'
import { readyBatchAction } from '../server/batch-ready.mjs'
import { prepareBatchAction } from '../server/batch-prepare.mjs'

const operator = 'synthetic-operator'
const features = { deploy: true, inspect: true, ready: true, prepare: true, erase: true, dispatch: true }
const noDispatch = { ...features, dispatch: false }
const checkCode = (fn, code) => assert.throws(fn, error => error.code === code)
const confirm = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
const raid = (...memberWwns) => ({ kind: 'raid', memberWwns })
const deferred = () => Promise.withResolvers()

async function until(predicate) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('Synthetic batch did not reach the expected state')
}

function record(controller, action, status = 'completed') {
  const planId = randomUUID(), id = randomUUID()
  controller.store.plan({ id: planId, action, cycleNumber: controller.store.cycleNumber() })
  controller.store.begin({ id, planId, action, title: 'Synthetic ' + action, idem: randomUUID() })
  controller.store.status(id, status)
  return id
}

function fixture(t, { counts = [1, 3], concurrency = 1, unprepared = [] } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t78-'))
  const snapshots = new Map(), gates = new Map(), resumes = new Map(), calls = []
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  const inventoryFor = (nodeUuid, disks, capturedAt = new Date(Date.now()).toISOString()) => {
    const report = {
      schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid, run_id: randomUUID(), captured_at: capturedAt,
      cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
      system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
      coverage: { disks: 'complete' }, disks: { status: 'complete',
        devices: disks.map(disk => ({ ...disk, status: 'complete', read_only: false, removable: false })) },
    }
    return { report, report_sha256: batchDigest(report) }
  }
  const snapshotFor = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date(Date.now()).toISOString() })
  const success = (id, storageMode) => ({ ok: true, result: { storageMode, raidCreated: storageMode === 'raid1',
    snapshot: snapshotFor(id), receiptDirectory: 'synthetic-receipt' } })
  const factory = profile => ({
    async invoke(action, payload) {
      const id = profile.nodeUuid
      calls.push({ action, id, payload: structuredClone(payload), profile: structuredClone(profile) })
      if (action === 'snapshot') return { ok: true, snapshot: snapshotFor(id) }
      assert.equal(action, 'erase', 'Only synthetic erase and snapshot are available')
      return (await gates.get(id).promise) ?? success(id, payload.storageMode)
    },
    async resume(jobId) {
      calls.push({ action: 'resume', id: profile.nodeUuid, jobId })
      return resumes.get(profile.nodeUuid) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    },
  })
  let root, fleet
  function open() {
    root = new Store(join(folder, 'demo.sqlite'))
    const legacy = new Controller({ store: root, profile: template, bridge: factory(template), hardwareEnabled: true,
      machine: { disks: [], gpus: [] }, assets: [] })
    const prior = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try {
      fleet = new Fleet({ legacy, folder, bridgeFactory: factory, hardwareEnabled: true,
        batchDeploy: true, batchInspect: true, batchReady: true, batchPrepare: true, batchDispatch: true })
    } finally {
      if (prior === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = prior
    }
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  }
  function close() {
    fleet.shutdown()
    fleet.closeChildren()
    root.close()
  }
  open()
  const initialEraseFlag = fleet.batchEraseEnabled
  fleet.batchEraseEnabled = true
  const rows = counts.map((count, index) => {
    const nodeUuid = randomUUID(), nodeName = 'synthetic-node-' + (index + 1)
    const disks = Array.from({ length: count }, (_, disk) => ({
      wwn: `eui.synthetic-${index}-${disk}`, serial: `SYN-${index}-${disk}`,
      model: 'Synthetic SSD', transport: disk ? 'sata' : 'nvme', size_bytes: 1e12,
    }))
    const inventory = inventoryFor(nodeUuid, disks)
    const profile = { nodeUuid, nodeName, registeredNode: true, inventoryOnly: false, disks,
      storageApproval: { planId: randomUUID(), approvedAt: inventory.report.captured_at,
        reportSha256: inventory.report_sha256, inventoryRunId: inventory.report.run_id, diskCount: disks.length },
      approvedImages: [image], ip: '10.222.0.' + (20 + index), mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0') }
    const row = { profile, displayName: nodeName }
    fleet.attach(row)
    const c = fleet.node(nodeUuid)
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: 'manageable', power_state: 'power off',
      maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [{ ID: randomUUID() }] })
    const snapshot = snapshotFor(nodeUuid)
    c.connected = true
    c.checkedAt = snapshot.checkedAt
    c.store.set('snapshot', snapshot)
    c.store.set('inventory', inventory)
    c.store.set('catalog', { images: [image], checkedAt: snapshot.checkedAt, error: null })
    if (!unprepared.includes(index)) {
      record(c, 'prepare')
      record(c, 'inspect')
    }
    gates.set(nodeUuid, deferred())
    return row
  })
  root.set('registeredNodes', rows)
  const ids = rows.map(({ profile }) => profile.nodeUuid)
  const input = { members: ids.map(nodeUuid => ({ nodeUuid, storageMode: 'direct' })), concurrency }
  const make = (requested = input) => fleet.batchPlan(requested, operator, 'erase').plan
  const launches = () => calls.filter(call => call.action === 'erase')
  const cleanup = []
  t.after(async () => {
    fleet.dispatcher.stop()
    for (const gate of gates.values()) gate.resolve()
    for (const callback of cleanup) callback()
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => [...fleet.controllers.values()].every(c => c.timers.size === 0 && !c.refreshPromise))
    close()
  })
  return {
    get fleet() { return fleet },
    node: (index = 0) => fleet.node(ids[index]), ids, input, make, calls, launches, initialEraseFlag, image,
    finish: (index, result) => gates.get(ids[index]).resolve(result),
    snapshot: (patch, index = 0) => {
      Object.assign(snapshots.get(ids[index]).node, patch)
      fleet.node(ids[index]).store.set('snapshot', snapshotFor(ids[index]))
    },
    preflight: () => fleet.batchPreflight({ nodeUuids: ids }, 'erase'),
    cleanup, resumes, success, inventoryFor,
    restart() { close(); open(); fleet.batchEraseEnabled = true },
  }
}

test('mixed batch erases the full approved sets and creates RAID only on the selected pair', async t => {
  const r = fixture(t, { concurrency: 2 }), [directId, raidId] = r.ids
  const wwns = r.node(1).profile.disks.map(disk => disk.wwn)
  const requested = { members: [r.input.members[0], { nodeUuid: raidId, storageMode: 'raid1', storageTarget: raid(wwns[2], wwns[0]) }], concurrency: 2 }
  const pre = r.preflight()
  assert.equal(pre.eligible, true)
  assert.deepEqual(pre.nodes.map(row => row.storageModes), [['direct'], ['direct', 'raid1']])
  assert.deepEqual(pre.nodes[0].raidTargets, [])
  assert.match(pre.nodes[0].raidReason, /至少兩顆/)
  assert.deepEqual(pre.nodes[1].raidTargets, [raid(wwns[0], wwns[1]), raid(wwns[0], wwns[2]), raid(wwns[1], wwns[2])])
  const p = r.make(requested)
  assert.equal(p.action, 'batch_erase')
  assert.equal(p.confirmation, 'ERASE 2')
  assert.deepEqual(p.members.map(m => m.diskCount), [1, 3])
  assert.equal(Object.hasOwn(p.members[0], 'storageTarget'), false)
  assert.deepEqual(p.members[1].storageTarget, raid(wwns[0], wwns[2]))
  assert.deepEqual(p.members[1].storageApproval, { diskWwns: wwns, reportSha256: r.node(1).profile.storageApproval.reportSha256 })
  const { batchId } = r.fleet.batchConfirm(confirm(p), operator, features)
  await until(() => r.launches().length === 2)
  const [directCall, raidCall] = [directId, raidId].map(id => r.launches().find(call => call.id === id))
  assert.equal(directCall.payload.storageMode, 'direct')
  assert.equal(directCall.payload.storageTarget, undefined)
  assert.equal(raidCall.payload.storageMode, 'raid1')
  assert.deepEqual(raidCall.payload.storageTarget, raid(wwns[0], wwns[2]))
  for (const [index, call] of [directCall, raidCall].entries()) {
    assert.equal(call.payload.exclusiveWindow, true)
    assert.equal(call.payload.authorized, true)
    assert.equal(call.payload.retryOf, undefined)
    const c = r.node(index), job = c.store.getJob(call.payload.jobId), child = c.store.getPlan(job.plan_id)
    assert.deepEqual(child.disks.map(d => d.wwn).sort(), p.members[index].storageApproval.diskWwns)
    assert.deepEqual(call.profile.disks.map(d => d.wwn).sort(), p.members[index].storageApproval.diskWwns)
    assert.equal(child.consumed, true)
    r.finish(index)
  }
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  const batch = r.fleet.batchGet(batchId)
  assert.deepEqual(batch.members.map(m => m.message),
    ['擦除完成；可進行網路準備', '擦除完成並建立 OS RAID1；可進行網路準備'])
  assert.deepEqual(batch.members.map(m => m.storageMode), ['direct', 'raid1'])
  assert.deepEqual(r.fleet.batchList().batches[0], batch)
})

const stageCases = [
  ['manageable', () => {}, true, []],
  // T81/T82: batch erase needs a manageable, powered-off machine even where the single-node stage would show it.
  ['active', r => r.snapshot({ provision_state: 'active', power_state: 'power on' }), false, ['ERASE_REQUIRES_MANAGEABLE_OFF']],
  ['maintenance', r => r.snapshot({ maintenance: true }), false, ['ERASE_REQUIRES_MANAGEABLE_OFF']],
  ['erase already completed', r => record(r.node(), 'erase'), false, ['ERASE_STAGE_UNAVAILABLE']],
  ['erase retry', r => record(r.node(), 'erase', 'failed'), false, ['ERASE_RETRY_SINGLE_NODE']],
  ['unapproved', r => r.fleet.revokeStorageApproval(r.ids[0]), false, ['ERASE_DISKS_NOT_APPROVED']],
  ['expired inventory', r => {
    const c = r.node()
    c.store.set('inventory', r.inventoryFor(r.ids[0], c.profile.disks, new Date(Date.now() - 31 * 60_000).toISOString()))
  }, false, ['ERASE_STAGE_UNAVAILABLE']],
  ['open burn-in', r => r.node().store.set('burninOpen', { jobId: randomUUID(), origin: 'available' }), false, ['BURNIN_OPEN']],
  ['customer hold fence', r => record(r.node(), 'hold_start', 'failed'), false, ['CUSTOMER_HOLD']],
  ['unknown job', r => record(r.node(), 'erase', 'unknown'), false, ['JOB_UNKNOWN', 'ERASE_RETRY_SINGLE_NODE']],
  ['running job', r => record(r.node(), 'inspect', 'running'), false, ['JOB_IN_PROGRESS']],
  ['stale snapshot', r => { r.node().checkedAt = new Date(Date.now() - 61_000).toISOString() }, false, ['SNAPSHOT_REFRESH_REQUIRED']],
  ['mismatched snapshot', r => r.snapshot({ uuid: randomUUID() }), false, ['SNAPSHOT_IDENTITY_MISMATCH']],
  ['hardware disabled', r => { r.node().hardwareEnabled = false }, false, ['HARDWARE_DISABLED']],
  ['node not enrolled', r => r.node().store.set('enrolled', false), false, ['NODE_NOT_ENROLLED']],
]
for (const [label, mutate, eligible, reasonCodes] of stageCases) test('preflight and single-node erase stage: ' + label, t => {
  const r = fixture(t, { counts: [2] })
  mutate(r)
  const stage = r.node().state().stages.find(item => item.id === 'erase')
  const row = r.preflight().nodes[0]
  const unavailable = row.reasons.find(reason => reason.code === 'ERASE_STAGE_UNAVAILABLE')
  assert.equal(unavailable?.message, stage.enabled ? undefined : stage.reason)
  assert.equal(row.reasons.some(reason => reason.code === 'ERASE_RETRY_SINGLE_NODE'), Boolean(stage.retryOf))
  assert.equal(row.eligible, eligible)
  for (const code of reasonCodes) assert.ok(row.reasons.some(reason => reason.code === code), code)
  if (label === 'unapproved') {
    assert.deepEqual(row.storageModes, ['direct'])
    assert.equal(row.diskCount, 0)
    assert.deepEqual(row.raidTargets, [])
  }
  assert.equal(r.calls.length, 0)
})

test('erase preflight rejects missing nodes, pending administration and malformed UUID sets', t => {
  const r = fixture(t, { counts: [2] })
  assert.equal(r.fleet.batchPreflight({ nodeUuids: [randomUUID()] }, 'erase').nodes[0].reasons[0].code, 'NODE_NOT_FOUND')
  r.fleet.claimed = true
  assert.equal(r.preflight().nodes[0].reasons[0].code, 'ADMINISTRATIVE_PENDING')
  for (const input of [{ nodeUuids: [] }, { nodeUuids: [r.ids[0], r.ids[0].toUpperCase()] },
    { nodeUuids: [r.ids[0]], concurrency: 1 }]) {
    checkCode(() => r.fleet.batchPreflight(input, 'erase'), 'BATCH_INPUT_INVALID')
  }
})

test('erase plan requires exact per-node mode and a pair from the approved WWNs', t => {
  const r = fixture(t, { counts: [3] }), nodeUuid = r.ids[0], wwns = r.node().profile.disks.map(d => d.wwn)
  for (const member of [
    { nodeUuid }, { nodeUuid, storageMode: 'anything' }, { nodeUuid, storageMode: 'raid1' },
    { nodeUuid, storageMode: 'direct', storageTarget: raid(...wwns.slice(0, 2)) },
    { nodeUuid, storageMode: 'direct', storageTarget: null },
    { nodeUuid, storageMode: 'raid1', storageTarget: raid(wwns[0], wwns[0]) },
    { nodeUuid, storageMode: 'raid1', storageTarget: { ...raid(wwns[0], wwns[1]), ignored: true } },
    { nodeUuid, storageMode: 'direct', overwriteDisks: true },
  ]) checkCode(() => r.make({ members: [member] }), 'BATCH_INPUT_INVALID')
  checkCode(() => r.make({ ...r.input, storageMode: 'direct' }), 'BATCH_INPUT_INVALID')
  checkCode(() => r.make({ members: [{ nodeUuid, storageMode: 'raid1', storageTarget: raid(wwns[0], 'eui.foreign') }] }),
    'BATCH_STORAGE_TARGET_INVALID')
  assert.equal(r.calls.length, 0)
})

test('confirmation requires ERASE N and both destructive consents', t => {
  const r = fixture(t), p = r.make()
  assert.equal(p.confirmation, 'ERASE 2')
  for (const [key, value] of [['overwriteDisks', undefined], ['exclusiveWindow', undefined], ['overwriteDisks', false],
    ['exclusiveWindow', false], ['confirmation', 'PREPARE 2'], ['confirmation', 'ERASE 1']]) {
    const input = confirm(p)
    if (value === undefined) delete input[key]
    else input[key] = value
    checkCode(() => r.fleet.batchConfirm(input, operator, noDispatch), 'BATCH_CONSENT_REQUIRED')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  }
  const { batchId } = r.fleet.batchConfirm(confirm(p), operator, noDispatch)
  assert.equal(r.fleet.batchGet(batchId).status, 'confirmed')
  assert.equal(r.launches().length, 0)
})

for (const reapprove of [false, true]) test(`confirmation rejects ${reapprove ? 'reapproval with a changed disk set' : 'revoked disk approval'}`, t => {
  const r = fixture(t, { counts: [2] }), c = r.node(), id = r.ids[0], p = r.make()
  const disks = [...c.profile.disks]
  r.fleet.revokeStorageApproval(id)
  if (reapprove) {
    disks[1] = { ...disks[1], wwn: 'eui.replacement', serial: 'SYN-REPLACEMENT' }
    c.store.set('inventory', r.inventoryFor(id, disks))
    const approval = r.fleet.prepareStorageApproval(id)
    r.fleet.executeStorageApproval(id, { planId: approval.id, confirmation: approval.confirmation })
    assert.equal(r.preflight().eligible, true)
  }
  checkCode(() => r.fleet.batchConfirm(confirm(p), operator, features), 'BATCH_PLAN_DRIFT')
  assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  assert.equal(r.launches().length, 0)
})

for (const drift of ['removed approval', 'changed WWN set', 'changed approval report']) test(`admission blocks ${drift} before execute`, async t => {
  const r = fixture(t, { counts: [2] }), c = r.node(), p = r.make()
  const { batchId } = r.fleet.batchConfirm(confirm(p), operator, noDispatch)
  // The ordinary approval entry point is fenced. Inject out-of-band drift to exercise admission.
  checkCode(() => r.fleet.revokeStorageApproval(r.ids[0]), 'BATCH_NODE_RESERVED')
  if (drift === 'removed approval') delete c.profile.storageApproval
  else if (drift === 'changed approval report') c.profile.storageApproval.reportSha256 = 'f'.repeat(64)
  else {
    c.profile.disks[0].wwn = 'eui.replacement'
    c.baseMachine.disks[0].wwn = 'eui.replacement'
  }
  let executes = 0
  t.mock.method(c, 'execute', () => { executes++; assert.fail('drifted member must not execute') })
  assert.equal(r.fleet.batchDispatcher().start(batchId, features), true)
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  const member = r.fleet.batchGet(batchId).members[0]
  assert.equal(member.status, 'blocked')
  assert.equal(member.resultCode, 'BATCH_MEMBER_DRIFT')
  assert.equal(member.childPlanId, null)
  assert.equal(executes, 0)
  assert.equal(r.launches().length, 0)
})

test('approval drift while preparing the child leaves the child unused', async t => {
  const r = fixture(t, { counts: [2] }), c = r.node(), prepare = c.prepare.bind(c)
  t.mock.method(c, 'prepare', async (...args) => {
    const child = await prepare(...args)
    c.profile.storageApproval.reportSha256 = 'f'.repeat(64)
    return child
  })
  t.mock.method(c, 'execute', () => assert.fail('a changed approval must not execute'))
  const { batchId } = r.fleet.batchConfirm(confirm(r.make()), operator, features)
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  const member = r.fleet.batchGet(batchId).members[0]
  assert.equal(member.resultCode, 'BATCH_MEMBER_DRIFT')
  assert.ok(member.childPlanId)
  assert.equal(c.store.getPlan(member.childPlanId).consumed, false)
  assert.equal(r.launches().length, 0)
})

test('changing only the inventory warning does not block confirmation or admission', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const r = fixture(t, { counts: [2] }), c = r.node()
  c.store.set('inventory', r.inventoryFor(r.ids[0], c.profile.disks, new Date(now - 19 * 60_000).toISOString()))
  const plan = r.make()
  assert.deepEqual(plan.members[0].warnings, [])
  now += 2 * 60_000 - 1_000
  await c.refresh()
  const warning = r.preflight().nodes[0].warnings[0]
  assert.equal(warning.code, 'INVENTORY_EXPIRING')
  assert.match(warning.message, /10 分鐘/)
  const { batchId } = r.fleet.batchConfirm(confirm(plan), operator, noDispatch)
  now += 60_000
  await c.refresh()
  assert.match(r.preflight().nodes[0].warnings[0].message, /9 分鐘/)
  assert.equal(r.fleet.batchDispatcher().start(batchId, features), true)
  await until(() => r.launches().length === 1)
  r.finish(0)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  assert.deepEqual(r.fleet.batchDatabase().plan(plan.id).plan.members[0].warnings, [])
  assert.equal(r.fleet.batchDatabase().plan(plan.id).plan.digest, plan.digest)
})

for (const phase of ['confirmation', 'admission']) test(`actually expired inventory is blocked at ${phase}`, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const r = fixture(t, { counts: [2] }), c = r.node()
  c.store.set('inventory', r.inventoryFor(r.ids[0], c.profile.disks, new Date(now - 29.5 * 60_000).toISOString()))
  const p = r.make()
  const started = phase === 'admission' ? r.fleet.batchConfirm(confirm(p), operator, noDispatch) : null
  now += 31_000
  await c.refresh()
  if (started) {
    assert.equal(r.fleet.batchDispatcher().start(started.batchId, features), true)
    await until(() => r.fleet.batchGet(started.batchId).status === 'partial')
    assert.equal(r.fleet.batchGet(started.batchId).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
  } else {
    checkCode(() => r.fleet.batchConfirm(confirm(p), operator, features), 'BATCH_PLAN_DRIFT')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  }
  assert.equal(r.launches().length, 0)
})

for (const [label, change] of [
  ['mode', child => { child.storageMode = 'direct' }],
  ['target', (child, wwns) => { child.storageTarget = raid(wwns[0], wwns[2]) }],
  ['foreign disk', child => { child.disks[0].wwn = 'eui.foreign' }],
  ['duplicate disk', child => { child.disks[0].wwn = child.disks[1].wwn }],
  ['disk count', child => { child.disks.pop() }],
  ['identity', child => { child.nodeUuid = randomUUID() }],
  ['snapshot', child => { child.snapshotHash = '0'.repeat(64) }],
  ['retry', child => { child.retryOf = randomUUID() }],
  ['destructive flag', child => { child.destructive = false }],
]) test(`changed durable child ${label} is refused before execute`, async t => {
  const r = fixture(t, { counts: [3] }), c = r.node(), wwns = c.profile.disks.map(d => d.wwn)
  const p = r.make({ members: [{ nodeUuid: r.ids[0], storageMode: 'raid1', storageTarget: raid(wwns[0], wwns[1]) }] })
  const prepare = c.prepare.bind(c)
  t.mock.method(c, 'prepare', async (...args) => {
    const child = await prepare(...args)
    const saved = c.store.getPlan(child.id)
    change(saved, wwns)
    c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), child.id)
    return child
  })
  t.mock.method(c, 'execute', () => assert.fail('mismatched child must not execute'))
  const { batchId } = r.fleet.batchConfirm(confirm(p), operator, features)
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  const member = r.fleet.batchGet(batchId).members[0]
  assert.equal(member.resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(c.store.getPlan(member.childPlanId).consumed, false)
  assert.equal(r.launches().length, 0)
})

for (const [label, proof, shouldContinue] of [
  ['absent', null, false],
  ['recorded no writes', { writesStarted: false, writeApplied: false }, true],
  ['recorded writes started', { writesStarted: true, writeApplied: false }, false],
  ['contradictory', { writesStarted: false, writeApplied: true }, false],
  ['malformed', { writesStarted: false, writeApplied: 'unknown' }, false],
]) test(`failed erase uses only matching durable write evidence: ${label}`, async t => {
  const r = fixture(t), { batchId } = r.fleet.batchConfirm(confirm(r.make()), operator, features)
  await until(() => r.launches().length === 1)
  const jobId = r.launches()[0].payload.jobId
  if (proof) r.node().store.set('jobWriteOutcome:' + jobId, proof)
  else r.node().store.set('jobWriteOutcome:' + randomUUID(), { writesStarted: false, writeApplied: false })
  r.finish(0, { ok: false, jobStatus: 'failed', writesStarted: false, reason: 'SYN_FAILED' })
  await until(() => r.fleet.batchGet(batchId).members[0].status === 'failed')
  const failed = r.fleet.batchGet(batchId).members[0]
  assert.equal(failed.resultCode, 'BATCH_ERASE_FAILED')
  if (shouldContinue) {
    await until(() => r.launches().length === 2)
    assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
    r.finish(1)
    await until(() => r.fleet.batchGet(batchId).status === 'partial')
  } else {
    await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
    assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
    assert.equal(r.fleet.batchGet(batchId).members[1].status, 'pending')
    assert.equal(r.launches().length, 1)
  }
})

for (const status of ['failed', 'unknown']) test(`${status} erase stops already admitting and pending siblings`, async t => {
  const r = fixture(t, { counts: [1, 2, 3], concurrency: 2 })
  const sibling = r.node(1), originalPrepare = sibling.prepare.bind(sibling)
  const prepared = deferred(), release = deferred()
  r.cleanup.push(release.resolve)
  t.mock.method(sibling, 'prepare', async (...args) => {
    const child = await originalPrepare(...args)
    prepared.resolve(child)
    await release.promise
    return child
  })
  let executes = 0
  t.mock.method(sibling, 'execute', () => { executes++; assert.fail('stopped sibling must not execute') })
  const { batchId } = r.fleet.batchConfirm(confirm(r.make()), operator, features)
  await until(() => r.launches().length === 1 && sibling.prepare.mock.callCount() === 1)
  const child = await prepared.promise
  r.finish(0, { ok: false, jobStatus: status, reason: 'SYN_STOP', writesStarted: true })
  await until(() => r.fleet.batchGet(batchId).members[0].status === status)
  release.resolve()
  await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
  const batch = r.fleet.batchGet(batchId)
  assert.equal(batch.stopReason, status === 'failed' ? 'BATCH_ERASE_FAILED' : 'BATCH_JOB_UNKNOWN')
  assert.deepEqual(batch.members.map(m => m.status), [status, 'blocked', 'pending'])
  assert.equal(batch.members[1].resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(batch.members[1].message, '批次已停止，這台未送出')
  assert.equal(sibling.store.getPlan(child.id).consumed, false)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.equal(r.fleet.batchNodeReserved(r.ids[1]), false)
  assert.equal(executes, 0)
  assert.equal(r.launches().length, 1)
})

for (const phase of ['completed', 'failed', 'not-started']) test(`restart reconciles ${phase} erase without sending again`, async t => {
  const r = fixture(t, { counts: [2] }), id = r.ids[0], c = r.node()
  const wwns = c.profile.disks.map(d => d.wwn)
  const p = r.make({ members: [{ nodeUuid: id, storageMode: 'raid1', storageTarget: raid(...wwns) }] })
  const { batchId } = r.fleet.batchConfirm(confirm(p), operator, noDispatch)
  const db = r.fleet.batchDatabase()
  db.start(batchId)
  const member = db.claim(batchId), child = await c.prepare('erase', undefined, 'raid1', raid(...wwns))
  db.childPlan(member.id, child.id)
  if (phase !== 'not-started') {
    const jobId = randomUUID()
    c.store.begin({ id: jobId, planId: child.id, action: 'erase', title: 'Synthetic erase', idem: member.child_idem })
    c.store.status(jobId, 'running')
    db.running(member.id, jobId)
    r.resumes.set(id, phase === 'completed' ? r.success(id, 'raid1') : { ok: false, jobStatus: 'failed', reason: 'SYN_FAILED' })
  }
  r.restart()
  assert.equal(r.fleet.batchGet(batchId).status, 'paused_restart')
  const result = await r.fleet.batchReconcile(batchId)
  assert.equal(result.members[0].status, { completed: 'succeeded', failed: 'failed', 'not-started': 'blocked' }[phase])
  if (phase === 'completed') assert.equal(r.fleet.batchGet(batchId).members[0].message, '擦除完成並建立 OS RAID1；可進行網路準備')
  if (phase === 'failed') assert.equal(result.members[0].resultCode, 'BATCH_ERASE_FAILED')
  if (phase === 'not-started') assert.equal(result.members[0].resultCode, 'BATCH_ADMISSION_NOT_STARTED')
  assert.equal(r.node().store.getPlan(child.id).consumed, phase !== 'not-started')
  assert.equal(r.calls.filter(call => call.action === 'resume').length, phase === 'not-started' ? 0 : 1)
  assert.equal(r.launches().length, 0)
})

test('erase feature requires the shared flag and is disabled before plan consumption', t => {
  const r = fixture(t, { counts: [1] }), p = r.make()
  for (const [deploy, erase] of [[false, false], [false, true], [true, false]]) {
    r.fleet.batchDeployEnabled = deploy
    r.fleet.batchEraseEnabled = erase
    assert.equal(r.fleet.state(r.ids[0]).capabilities.batchErase, false)
    assert.equal(r.fleet.emptyState().capabilities.batchErase, false)
    checkCode(() => r.fleet.batchConfirm(confirm(p), operator), 'BATCH_ACTION_DISABLED')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  }
  r.fleet.batchDeployEnabled = r.fleet.batchEraseEnabled = true
  assert.equal(r.fleet.state(r.ids[0]).capabilities.batchErase, true)
  assert.equal(r.fleet.emptyState().capabilities.batchErase, true)
})

for (const enabled of [false, true]) test(`AIDC_BATCH_ERASE environment enabled=${enabled}`, t => {
  const prior = process.env.AIDC_BATCH_ERASE
  try {
    if (enabled) process.env.AIDC_BATCH_ERASE = '1'
    else delete process.env.AIDC_BATCH_ERASE
    assert.equal(fixture(t, { counts: [1] }).initialEraseFlag, enabled)
  } finally {
    if (prior === undefined) delete process.env.AIDC_BATCH_ERASE
    else process.env.AIDC_BATCH_ERASE = prior
  }
})

async function httpFixture(t, options = {}) {
  const r = fixture(t, { counts: [2] })
  const csrf = 'SYN-CSRF'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchErase: true, batchDispatch: false, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, { body, headers = {}, method = 'POST', raw = false } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'SYN', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call }
}

for (const [batchDeploy, batchErase] of [[false, false], [false, true], [true, false]]) {
  test(`HTTP erase routes closed with deploy=${batchDeploy} erase=${batchErase}`, async t => {
    const r = await httpFixture(t, { batchDeploy, batchErase })
    for (const path of ['preflight', 'plans']) assert.equal((await r.call('batch/erase/' + path, { body: {} })).status, 404)
    assert.equal(r.calls.length, 0)
  })
}

test('HTTP erase uses explicit routes, refresh, security gates, masking and shared confirmation/query', async t => {
  const r = await httpFixture(t)
  for (const [path, body, limit] of [['preflight', { nodeUuids: r.ids }, 12_000], ['plans', r.input, 1024 * 1024]]) {
    const route = 'batch/erase/' + path
    for (const [headers, status] of [
      [{ Cookie: '' }, 401],
      [{ 'X-Demo-CSRF': 'wrong' }, 403],
      [{ Host: 'synthetic.invalid' }, 403],
      [{ Origin: 'https://synthetic.invalid' }, 403],
      [{ 'Content-Type': 'application/json-evil' }, 415],
    ]) assert.equal((await r.call(route, { body, headers })).status, status)
    assert.equal((await r.call(route, { body: '{', raw: true })).status, 400)
    assert.equal((await r.call(route, { body: ' '.repeat(limit + 1), raw: true })).status, 413)
    assert.equal((await r.call(route, { method: 'GET' })).status, 404)
    const raw = JSON.stringify(body).replace(/^\{/, '{"__proto__":{},')
    assert.equal((await r.call(route, { body: raw, raw: true })).status, 400)
    const accepted = await r.call(route, { body })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.eligible, true)
  }
  const planned = await r.call('batch/erase/plans', { body: r.input })
  const plan = planned.body.plan
  assert.equal(plan.action, 'batch_erase')
  assert.equal(Object.hasOwn(plan, 'request'), false)
  const response = await r.call('batch-deploy/execute', { body: confirm(plan) })
  assert.equal(response.status, 202)
  const query = await r.call('batch-deploy/batches/' + response.body.batchId, { method: 'GET' })
  assert.equal(query.status, 200)
  assert.equal(query.body.action, 'batch_erase')
  assert.equal(query.body.members[0].storageMode, 'direct')
  assert.equal(query.body.members[0].diskCount, 2)
  assert.equal(r.launches().length, 0)
  assert.ok(r.calls.some(call => call.action === 'snapshot'))
  for (const path of ['batch/erase/unknown', 'batch/ERASE/plans', 'batch/erase/plans/']) {
    assert.equal((await r.call(path, { body: {} })).status, 404)
  }
  for (const [method, path, body] of [
    ['batchPlan', 'plans', r.input],
    ['batchPreflight', 'preflight', { nodeUuids: r.ids }],
  ]) {
    t.mock.method(r.fleet, method, () => {
      throw Object.assign(new Error('SYN_INTERNAL_DETAIL'), { status: 500, code: 'SYN_PRIVATE_CODE' })
    })
    const error = await r.call('batch/erase/' + path, { body })
    assert.equal(error.status, 500)
    assert.doesNotMatch(JSON.stringify(error.body), /SYN_INTERNAL_DETAIL|SYN_PRIVATE_CODE/)
  }
})

test('HTTP shared confirmation refuses a disabled erase plan without consuming it', async t => {
  const r = await httpFixture(t, { batchErase: false }), p = r.make()
  const response = await r.call('batch-deploy/execute', { body: confirm(p) })
  assert.equal(response.status, 409)
  assert.equal(response.body.code, 'BATCH_ACTION_DISABLED')
  assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  assert.equal(r.launches().length, 0)
})

test('four existing action plans keep their exact digest and cannot confirm against erase digest', t => {
  const r = fixture(t, { counts: [2, 1, 1], unprepared: [2] })
  const erase = r.make({ members: [r.input.members[0]] })
  const previousActions = createBatchActionRegistry([deployBatchAction, inspectBatchAction, readyBatchAction, prepareBatchAction])
  const oldActions = [
    ['prepare', { members: [{ nodeUuid: r.ids[2] }] }],
    ['inspect', { members: [{ nodeUuid: r.ids[1] }] }],
    ['ready', { members: [{ nodeUuid: r.ids[1] }] }],
    ['deploy', { imageId: r.image.id, template: '#cloud-config\nusers: []\n',
      members: [{ nodeUuid: r.ids[1], storageTarget: { kind: 'disk', memberWwns: [r.node(1).profile.disks[0].wwn] } }] }],
  ]
  for (const [action, input] of oldActions) {
    if (action === 'ready') record(r.node(1), 'erase')
    if (action === 'deploy') {
      record(r.node(1), 'ready')
      r.snapshot({ provision_state: 'available' }, 1)
    }
    const deps = { action, now: Date.now(), id: randomUUID() }
    const actual = createBatchPlan(input, operator, r.fleet, deps)
    assert.ok(actual.plan, action)
    r.fleet.batchActionRegistry = previousActions
    try { assert.deepEqual(actual, createBatchPlan(input, operator, r.fleet, deps)) }
    finally { r.fleet.batchActionRegistry = defaultBatchActions }
    r.fleet.batchDatabase().save(actual.privatePlan)
    for (const [plan, wrongDigest] of [[erase, actual.plan.digest], [actual.plan, erase.digest]]) {
      const value = { ...confirm(plan), digest: wrongDigest }
      if (['inspect', 'ready'].includes(action) && plan !== erase) delete value.overwriteDisks
      checkCode(() => r.fleet.batchConfirm(value, operator, noDispatch), 'BATCH_DIGEST_MISMATCH')
      assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    }
  }
})
