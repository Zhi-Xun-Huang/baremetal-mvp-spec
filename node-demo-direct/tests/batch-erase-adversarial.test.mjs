import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Controller } from '../server/controller.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'
import { batchDigest } from '../server/batch-plan.mjs'

const operator = 't80-synthetic'
const manual = { deploy: true, inspect: true, ready: true, prepare: true, erase: true, dispatch: false }
const launchFlags = { ...manual, dispatch: true }
const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
const target = (...memberWwns) => ({ kind: 'raid', memberWwns })
const rejects = (fn, code) => assert.throws(fn, error => error.code === code)
const wwns = disks => disks.map(disk => disk.wwn).sort()
const syntheticDisk = suffix => ({ wwn: 'eui.synthetic-' + suffix, serial: 'SYN-' + suffix, model: 'SYN NVMe',
  size_bytes: 1e12, transport: 'nvme', status: 'complete', read_only: false, removable: false })

function record(c, action, status = 'completed') {
  const id = randomUUID(), planId = randomUUID()
  c.store.plan({ id: planId, action, cycleNumber: c.store.cycleNumber() })
  c.store.begin({ id, planId, action, title: 'Synthetic ' + action, idem: randomUUID() })
  c.store.status(id, status)
  return id
}

async function until(predicate, message = 'Expected synthetic boundary was not reached') {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(message)
}

function rig(t, { count = 2, seed = true, bmcAlias = false, sharedWwn = false } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t80-'))
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  const snapshots = new Map(), readGates = new Map(), eraseGates = new Map(), resume = new Map()
  const calls = [], releases = []
  const inventory = (id, disks, time = Date.now()) => {
    const report = { schema_version: 'aidc-hardware-inventory/v1', node_uuid: id, run_id: randomUUID(),
      captured_at: new Date(time).toISOString(), cpu: { architecture: 'x86_64', model_name: 'Synthetic', count: 8 },
      memory: { total_bytes: 32 * 1024 ** 3 }, system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' },
      coverage: { disks: 'complete' }, disks: { status: 'complete', devices: structuredClone(disks) }, gpus: { devices: [] } }
    return { report, report_sha256: batchDigest(report) }
  }
  const snapshot = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date(Date.now()).toISOString() })
  const ok = (id, mode = 'direct') => ({ ok: true, result: { snapshot: snapshot(id),
    storageMode: mode, raidCreated: mode === 'raid1', receiptDirectory: 'synthetic' } })
  const bridge = profile => ({
    profile,
    async invoke(action, payload) {
      const profile = this.profile
      const id = profile.nodeUuid
      if (action === 'snapshot') {
        const gate = readGates.get(id)
        if (gate) { readGates.delete(id); gate.entered = true; await gate.promise }
        return { ok: true, snapshot: snapshot(id) }
      }
      if (action === 'catalog') return { ok: true, catalog: { images: [image], checkedAt: snapshot(id).checkedAt, error: null } }
      assert.equal(action, 'erase', 'Only synthetic erase and snapshot are available')
      calls.push({ action, id, profile: structuredClone(profile), payload: structuredClone(payload) })
      return (await eraseGates.get(id).promise) ?? ok(id, payload.storageMode)
    },
    async resume(jobId) {
      calls.push({ action: 'resume', id: profile.nodeUuid, jobId })
      return resume.get(profile.nodeUuid) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    },
  })
  let root, fleet
  function open(registry) {
    root = new Store(join(folder, 'demo.sqlite'))
    const legacy = new Controller({ store: root, bridge: bridge(template), profile: template, machine: { disks: [], gpus: [] } })
    const pilot = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try {
      fleet = new Fleet({ legacy, folder, bridgeFactory: bridge, hardwareEnabled: true, batchDeploy: true,
        batchDispatch: false, batchErase: true, batchPrepare: true, batchInspect: true, batchReady: true })
    } finally {
      if (pilot === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = pilot
    }
    if (registry) {
      fleet.batchActionRegistry = registry
      if (fleet.batchStore) { fleet.batchStore.close(); fleet.batchStore = undefined }
    }
    // The real dispatcher and stores run with explicit ticks so checkpoints do not race a timer.
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 2 ** 30 })
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  const ids = Array.from({ length: count }, () => randomUUID())
  const rows = ids.map((nodeUuid, i) => {
    const nodeName = 't80-node-' + i
    const disks = Array.from({ length: 3 }, (_, disk) => syntheticDisk(i + '-' + disk))
    if (sharedWwn && i) disks[0].wwn = 'eui.synthetic-0-0'
    const observed = inventory(nodeUuid, disks)
    const profile = { nodeUuid, nodeName, registeredNode: true, inventoryOnly: false, disks,
      mac: '02:00:00:00:80:' + String(i + 1).padStart(2, '0'), ip: '10.80.0.' + (i + 10),
      bmcAddress: bmcAlias && i ? 'https://192.0.2.1:443/' : 'https://192.0.2.' + (i + 1),
      redfishSystemId: '/redfish/v1/Systems/Synthetic' + (bmcAlias && i ? '/' : ''),
      storageApproval: { planId: randomUUID(), diskCount: disks.length, inventoryRunId: observed.report.run_id,
        reportSha256: observed.report_sha256, approvedAt: observed.report.captured_at },
      approvedImages: [image] }
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: 'manageable',
      power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' },
    vifs: [{ ID: randomUUID() }] })
    const row = { profile, displayName: nodeName }
    fleet.attach(row)
    const c = fleet.node(nodeUuid), live = snapshot(nodeUuid)
    c.connected = true
    c.checkedAt = live.checkedAt
    c.store.set('snapshot', live)
    c.store.set('inventory', observed)
    c.store.set('catalog', { images: [image], checkedAt: live.checkedAt, error: null })
    if (seed) { record(c, 'prepare'); record(c, 'inspect') }
    eraseGates.set(nodeUuid, Promise.withResolvers())
    return row
  })
  root.set('registeredNodes', rows)
  const node = (i = 0) => fleet.node(ids[i])
  const eraseMember = (i, mode = 'direct', pair) => ({ nodeUuid: ids[i], storageMode: mode,
    ...(mode === 'raid1' ? { storageTarget: target(...(pair ?? wwns(node(i).profile.disks).slice(0, 2))) } : {}) })
  const make = (members = ids.map((_, i) => eraseMember(i)), concurrency = 1) => fleet.batchPlan({ members, concurrency }, operator, 'erase')
  const confirm = (plan, value = consent(plan)) => fleet.batchConfirm(value, operator, manual).batchId
  const launched = () => calls.filter(call => call.action === 'erase')
  t.after(async () => {
    fleet.dispatcher.stop()
    for (const release of releases) release()
    for (const gate of eraseGates.values()) gate.resolve()
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => [...fleet.controllers.values()].every(c => c.timers.size === 0 && !c.refreshPromise))
    close()
  })
  return {
    get fleet() { return fleet },
    node, ids, image, calls, launched, inventory, ok, snapshot, make, confirm, eraseMember,
    db: () => fleet.batchDatabase(),
    batch: id => fleet.batchGet(id),
    pre: (i = 0) => fleet.batchPreflight({ nodeUuids: [ids[i]] }, 'erase').nodes[0],
    patchSnapshot: (patch, i = 0) => {
      Object.assign(snapshots.get(ids[i]).node, patch)
      node(i).store.set('snapshot', snapshot(ids[i]))
    },
    start: id => assert.equal(fleet.dispatcher.start(id, launchFlags), true),
    tick: () => fleet.dispatcher.tick(),
    idle: () => Promise.allSettled(fleet.dispatcher.tasks.values()),
    finish: (i, result) => eraseGates.get(ids[i]).resolve(result),
    finishWithRead: (i, result) => resume.set(ids[i], result),
    pause: () => { const gate = Promise.withResolvers(); releases.push(gate.resolve); return gate },
    pauseExecuteRead(t, i) {
      const c = node(i), execute = c.execute.bind(c), gate = this.pause()
      t.mock.method(c, 'execute', (value, options) => { readGates.set(ids[i], gate); return execute(value, options) })
      return gate
    },
    restart(registry) { close(); open(registry) },
  }
}

function assertNoJob(r, id, code) {
  const member = r.batch(id).members[0]
  assert.equal(member.status, 'blocked')
  assert.equal(member.resultCode, code)
  assert.equal(member.jobId, null)
  assert.equal(r.launched().length, 0)
}

function updateApproval(r, disks, i = 0) {
  const c = r.node(i), evidence = r.inventory(r.ids[i], disks)
  c.profile.disks = structuredClone(disks)
  c.profile.storageApproval = { ...c.profile.storageApproval, planId: randomUUID(),
    diskCount: disks.length, reportSha256: evidence.report_sha256, inventoryRunId: evidence.report.run_id }
  c.profileHash = createHash('sha256').update(JSON.stringify(c.profile)).digest('hex')
  c.baseMachine.disks = disks.map(disk => ({ ...disk, sizeBytes: disk.size_bytes }))
  c.store.set('inventory', evidence)
}

test('reverse order, mixed-case UUID and RAID membership stay attached to each intended node', async t => {
  const r = rig(t), a = r.eraseMember(0), b = r.eraseMember(1, 'raid1')
  b.nodeUuid = b.nodeUuid.toUpperCase()
  b.storageTarget.memberWwns.reverse()
  const p = r.make([b, a], 1).plan
  const id = r.confirm(p)
  r.start(id)
  for (const [i, nodeIndex] of [1, 0].entries()) {
    r.tick()
    await r.idle()
    const call = r.launched()[i], frozen = p.members[i]
    assert.equal(call.id, r.ids[nodeIndex])
    assert.equal(call.payload.expected.node.uuid, frozen.nodeUuid)
    assert.deepEqual(wwns(call.profile.disks), frozen.storageApproval.diskWwns)
    assert.equal(call.payload.storageMode, frozen.storageMode)
    assert.deepEqual(call.payload.storageTarget, frozen.storageTarget)
    assert.deepEqual(wwns(r.node(nodeIndex).store.getPlan(r.batch(id).members[i].childPlanId).disks),
      frozen.storageApproval.diskWwns)
    r.finish(nodeIndex)
    await until(() => !r.node(nodeIndex).store.unresolved())
  }
  r.tick()
  assert.equal(r.batch(id).status, 'completed')
})

test('UUID case variants cannot reserve the same node twice in one plan', t => {
  const r = rig(t), member = r.eraseMember(0)
  rejects(() => r.make([member, { ...member, nodeUuid: member.nodeUuid.toUpperCase() }]), 'BATCH_INPUT_INVALID')
})

const scopeChanges = [
  ['fresh inventory same WWNs', r => {
    const c = r.node()
    c.store.set('inventory', r.inventory(r.ids[0], c.profile.disks))
  }],
  ['reapproved same WWNs', r => updateApproval(r, r.node().profile.disks)],
  ['approval revoked', r => { delete r.node().profile.storageApproval }],
  ['different approved set', r => updateApproval(r, [...r.node().profile.disks.slice(1), syntheticDisk('replacement')])],
  ['added disk', r => updateApproval(r, [...r.node().profile.disks, syntheticDisk('new')])],
  ['approval digest differs', r => { r.node().profile.storageApproval.reportSha256 = 'b'.repeat(64) }],
]
for (const [name, mutate] of scopeChanges) for (const phase of ['confirm', 'admit', 'after child prepare']) {
  test(`scope change ${name} during ${phase} is refused`, async t => {
    const r = rig(t, { count: 1 }), c = r.node(), p = r.make([r.eraseMember(0, 'raid1')]).plan
    if (phase === 'confirm') {
      mutate(r)
      rejects(() => r.confirm(p), 'BATCH_PLAN_DRIFT')
      assert.equal(r.db().plan(p.id).consumed, false)
      return
    }
    const id = r.confirm(p)
    if (phase === 'admit') mutate(r)
    else {
      const prepare = c.prepare.bind(c)
      t.mock.method(c, 'prepare', async (...args) => {
        const child = await prepare(...args)
        mutate(r)
        return child
      })
    }
    const execute = t.mock.method(c, 'execute')
    r.start(id)
    r.tick()
    await r.idle()
    assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
    assert.equal(execute.mock.callCount(), 0)
    if (phase === 'after child prepare') assert.equal(c.store.getPlan(r.batch(id).members[0].childPlanId).consumed, false)
  })
}

for (const phase of ['confirm', 'admit']) test(`swapped ${phase} identity does not route an erase to a different node`, async t => {
  const r = rig(t), p = r.make([r.eraseMember(0)]).plan
  if (phase === 'confirm') {
    r.node().store.set('snapshot', r.snapshot(r.ids[1]))
    rejects(() => r.confirm(p), 'BATCH_PLAN_DRIFT')
    return
  }
  const id = r.confirm(p), [a, b] = [r.node(0), r.node(1)]
  r.fleet.controllers.set(r.ids[0], b)
  r.fleet.controllers.set(r.ids[1], a)
  r.start(id)
  r.tick()
  await r.idle()
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
})

test('a child plan copied from another node cannot erase either node', async t => {
  const r = rig(t), c = r.node(), other = r.node(1)
  const p = r.make([r.eraseMember(0)]).plan
  const child = await other.prepare('erase', undefined, 'direct')
  c.store.plan(other.store.getPlan(child.id))
  t.mock.method(c, 'prepare', async () => child)
  const id = r.confirm(p)
  r.start(id)
  r.tick()
  await r.idle()
  assertNoJob(r, id, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(c.store.getPlan(child.id).consumed, false)
  assert.equal(other.store.getPlan(child.id).consumed, false)
})

for (const [name, options, code] of [
  ['duplicate physical BMC target', { bmcAlias: true }, 'BATCH_DUPLICATE_BMC_SYSTEM'],
  ['WWN claimed by two nodes', { sharedWwn: true }, 'BATCH_DUPLICATE_DISK_WWN'],
]) {
  test(`two-node erase never reaches the bridge for ${name}`, t => {
    const r = rig(t, options)
    const preflight = r.fleet.batchPreflight({ nodeUuids: r.ids }, 'erase')
    assert.equal(preflight.eligible, false)
    for (const row of preflight.nodes) {
      assert.equal(row.eligible, false)
      const issue = row.reasons.find(item => item.code === code)
      assert.deepEqual(issue.nodeUuids, r.ids)
      if (options.sharedWwn) assert.equal(issue.wwn, 'eui.synthetic-0-0')
      for (const id of r.ids) assert.ok(issue.message.includes(id))
    }
    const members = r.ids.map((_, i) => r.eraseMember(i, 'raid1', wwns(r.node(i).profile.disks).slice(1)))
    const result = r.make(members, 2)
    assert.equal(result.plan, null)
    assert.ok(result.nodes.every(row => row.reasons.some(item => item.code === code)))
    assert.equal(r.launched().length, 0)
  })
}

for (const [code, introduce] of [
  ['BATCH_DUPLICATE_BMC_SYSTEM', r => {
    r.node(1).profile.bmcAddress = r.node().profile.bmcAddress + ':443/'
    r.node(1).profile.redfishSystemId = r.node().profile.redfishSystemId + '/'
  }],
  ['BATCH_DUPLICATE_DISK_WWN', r => {
    const disks = structuredClone(r.node(1).profile.disks)
    disks[0].wwn = r.node().profile.disks[0].wwn.toUpperCase()
    updateApproval(r, disks, 1)
  }],
]) for (const phase of ['confirm', 'admit', 'beforeBegin']) {
  test(`${code} is rechecked at ${phase}`, async t => {
    const r = rig(t), p = r.make().plan
    if (phase === 'confirm') {
      introduce(r)
      assert.throws(() => r.confirm(p), error => error.code === code && r.ids.every(id => error.message.includes(id)))
      assert.equal(r.db().plan(p.id).consumed, false)
      return
    }
    const id = r.confirm(p)
    const gate = phase === 'beforeBegin' ? r.pauseExecuteRead(t, 0) : null
    if (!gate) introduce(r)
    r.start(id)
    r.tick()
    if (gate) {
      await until(() => gate.entered)
      introduce(r)
      gate.resolve()
    }
    await r.idle()
    assertNoJob(r, id, code)
    if (gate) assert.equal(r.node().store.getPlan(r.batch(id).members[0].childPlanId).consumed, false)
  })
}

test('a common BMC address with different Redfish systems does not collide', t => {
  const r = rig(t, { bmcAlias: true })
  r.node(1).profile.redfishSystemId = '/redfish/v1/Systems/Other'
  assert.equal(r.fleet.batchPreflight({ nodeUuids: r.ids }, 'erase').eligible, true)
  assert.ok(r.make().plan)
})

for (const [name, update, code] of [
  ['direct target', m => ({ ...m, storageTarget: target('a', 'b') }), 'BATCH_INPUT_INVALID'],
  ['direct explicit null', m => ({ ...m, storageTarget: null }), 'BATCH_INPUT_INVALID'],
  ['RAID missing target', m => ({ ...m, storageMode: 'raid1' }), 'BATCH_INPUT_INVALID'],
  ['RAID repeats WWN', (m, r) => ({ ...m, storageMode: 'raid1',
    storageTarget: target(...Array(2).fill(r.node().profile.disks[0].wwn)) }), 'BATCH_INPUT_INVALID'],
  ['RAID uses another node WWN', (m, r) => ({ ...m, storageMode: 'raid1',
    storageTarget: target(r.node().profile.disks[0].wwn, r.node(1).profile.disks[0].wwn) }), 'BATCH_STORAGE_TARGET_INVALID'],
]) test(`rejects ${name}`, t => {
  const r = rig(t)
  rejects(() => r.make([update(r.eraseMember(0), r)]), code)
  assert.equal(r.launched().length, 0)
})

for (const [name, setup, expected, code] of [
  ['unapproved', r => r.fleet.revokeStorageApproval(r.ids[0]), false, 'ERASE_DISKS_NOT_APPROVED'],
  ['retry', r => record(r.node(), 'erase', 'failed'), false, 'ERASE_RETRY_SINGLE_NODE'],
  ['open burn-in', r => r.node().store.set('burninOpen', { jobId: randomUUID(), origin: 'available' }), false, 'BURNIN_OPEN'],
  ['active hold', r => record(r.node(), 'hold_start', 'failed'), false, 'CUSTOMER_HOLD'],
  ['missing T70 marker', r => {
    record(r.node(), 'hold_start', 'failed')
    r.node().store.set('customerHold', null)
    assert.equal(r.node().store.customerHoldState().inconsistent, true)
  }, false, 'CUSTOMER_HOLD'],
  ['malformed T70 marker', r => {
    r.node().store.set('customerHold', 'synthetic-corrupt')
    assert.equal(r.node().store.customerHoldState().inconsistent, true)
  }, false, 'CUSTOMER_HOLD'],
  ['active', r => r.patchSnapshot({ provision_state: 'active', power_state: 'power off' }), false, 'ERASE_REQUIRES_MANAGEABLE_OFF'],
  ['available', r => r.patchSnapshot({ provision_state: 'available' }), false, 'ERASE_REQUIRES_MANAGEABLE_OFF'],
  ['manageable but powered on', r => r.patchSnapshot({ power_state: 'power on' }), false, 'ERASE_REQUIRES_MANAGEABLE_OFF'],
  // T84: maintenance is turned away at preflight too, like active.
  ['maintenance', r => r.patchSnapshot({ maintenance: true }), false, 'ERASE_REQUIRES_MANAGEABLE_OFF'],
  ['previous cycle prerequisites', r => r.node().store.set('cycleNumber', 2), false, 'ERASE_STAGE_UNAVAILABLE'],
]) test(`batch erase eligibility and single-node stage for ${name}`, t => {
  const r = rig(t, { count: 1 })
  setup(r)
  const stage = r.node().state().stages.find(item => item.id === 'erase'), row = r.pre()
  assert.equal(row.reasons.find(reason => reason.code === 'ERASE_STAGE_UNAVAILABLE')?.message, stage.enabled ? undefined : stage.reason)
  assert.equal(row.reasons.some(reason => reason.code === 'ERASE_RETRY_SINGLE_NODE'), Boolean(stage.retryOf))
  assert.equal(row.eligible, expected)
  if (code) assert.ok(row.reasons.some(reason => reason.code === code), code)
  if (code === 'ERASE_REQUIRES_MANAGEABLE_OFF') {
    assert.equal(row.reasons.find(reason => reason.code === code).message, '擦除需要 manageable、關機且非 maintenance 的機器')
    assert.equal(r.make().plan, null)
  }
  if (name.includes('T70')) assert.equal(stage.reason, '保留紀錄不一致，請核對')
  assert.equal(r.launched().length, 0)
})

for (const phase of ['confirm', 'admit']) test(`old erase plan is rejected at ${phase} even after the next cycle becomes eligible`, async t => {
  const r = rig(t, { count: 1 }), p = r.make().plan, c = r.node()
  const id = phase === 'admit' ? r.confirm(p) : null
  c.store.set('cycleNumber', 2)
  record(c, 'prepare')
  record(c, 'inspect')
  assert.equal(r.pre().eligible, true)
  if (!id) {
    rejects(() => r.confirm(p), 'BATCH_PLAN_DRIFT')
    return
  }
  r.start(id)
  r.tick()
  await r.idle()
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
})

test('inventory freshness accepts exactly 30 minutes and rejects one millisecond older', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const r = rig(t, { count: 1 }), c = r.node()
  c.store.set('inventory', r.inventory(r.ids[0], c.profile.disks, now - 30 * 60_000))
  const p = r.make().plan
  assert.ok(p)
  assert.equal(r.pre().eligible, true)
  now++
  assert.equal(r.pre().eligible, false)
  rejects(() => r.confirm(p), 'BATCH_PLAN_DRIFT')
  assert.equal(r.db().plan(p.id).consumed, false)
})

test('actual approval API cannot change the reserved scope while execute waits for a snapshot', async t => {
  const r = rig(t, { count: 1 }), p = r.make().plan, id = r.confirm(p)
  const gate = r.pauseExecuteRead(t, 0)
  r.start(id)
  r.tick()
  await until(() => gate.entered)
  rejects(() => r.fleet.revokeStorageApproval(r.ids[0]), 'BATCH_NODE_RESERVED')
  rejects(() => r.fleet.prepareStorageApproval(r.ids[0]), 'BATCH_NODE_RESERVED')
  gate.resolve()
  await r.idle()
  assert.deepEqual(wwns(r.launched()[0].profile.disks), p.members[0].storageApproval.diskWwns)
})

for (const [name, mutate] of scopeChanges) test(`pre-intent check rejects ${name} during execute snapshot`, async t => {
  const r = rig(t, { count: 1 }), p = r.make().plan, id = r.confirm(p)
  const gate = r.pauseExecuteRead(t, 0)
  r.start(id)
  r.tick()
  await until(() => gate.entered)
  assert.equal(r.node().store.unresolved(), null)
  mutate(r)
  gate.resolve()
  await r.idle()
  assert.deepEqual(r.launched().map(call => ({ profileWwns: wwns(call.profile.disks),
    inventoryDigest: call.payload.inventory.report_sha256 })), [])
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
  assert.equal(r.node().store.getPlan(r.batch(id).members[0].childPlanId).consumed, false)
})

test('beforeBegin refuses a worker bridge carrying a different disk set from the controller', async t => {
  const r = rig(t, { count: 1 }), p = r.make().plan, id = r.confirm(p)
  const gate = r.pauseExecuteRead(t, 0)
  r.start(id)
  r.tick()
  await until(() => gate.entered)
  const bridge = r.node().bridge
  bridge.profile = { ...bridge.profile, disks: [...bridge.profile.disks, syntheticDisk('unconfirmed')] }
  gate.resolve()
  await r.idle()
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
  assert.equal(r.node().store.getPlan(r.batch(id).members[0].childPlanId).consumed, false)
})

test('beforeBegin refuses a changed durable RAID target while execute waits', async t => {
  const r = rig(t, { count: 1 }), c = r.node()
  const id = r.confirm(r.make([r.eraseMember(0, 'raid1')]).plan)
  const gate = r.pauseExecuteRead(t, 0)
  r.start(id)
  r.tick()
  await until(() => gate.entered)
  const childId = r.batch(id).members[0].childPlanId, saved = c.store.getPlan(childId)
  saved.storageTarget = target(...wwns(c.profile.disks).slice(1))
  c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), childId)
  gate.resolve()
  await r.idle()
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
  assert.equal(c.store.getPlan(childId).consumed, false)
})

for (const stop of ['cancel', 'failed sibling', 'unknown sibling']) test(`stop while erase execute waits for a snapshot: ${stop}`, async t => {
  const hasSibling = stop !== 'cancel'
  const r = rig(t, { count: hasSibling ? 3 : 1 }), index = hasSibling ? 1 : 0
  const p = r.make(undefined, hasSibling ? 2 : 1).plan, id = r.confirm(p)
  const gate = r.pauseExecuteRead(t, index)
  r.start(id)
  r.tick()
  await until(() => gate.entered && r.launched().length === (hasSibling ? 1 : 0))
  assert.equal(r.node(index).store.unresolved(), null)
  const childId = r.batch(id).members[index].childPlanId
  if (hasSibling) {
    r.finish(0, { ok: false, jobStatus: stop.startsWith('failed') ? 'failed' : 'unknown',
      reason: 'SYN_STOP', writesStarted: true })
    await until(() => ['failed', 'unknown'].includes(r.node().store.jobs().find(job => job.action === 'erase')?.status))
    r.tick()
    assert.equal(r.batch(id).members[2].status, 'pending')
  } else r.fleet.batchCancel(id)
  assert.equal(r.batch(id).status, 'draining')
  gate.resolve()
  await r.idle()
  assert.deepEqual(r.launched().map(call => call.id), hasSibling ? [r.ids[0]] : [])
  const stopped = r.batch(id).members[index]
  assert.equal(stopped.status, 'blocked')
  assert.equal(stopped.resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(stopped.jobId, null)
  assert.equal(r.fleet.batchNodeReserved(r.ids[index]), false)
  if (hasSibling) assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.equal(r.node(index).store.getPlan(childId).consumed, false)
})

test('T63 blocks a sibling still returning the child plan and leaves it unused', async t => {
  const r = rig(t, { count: 3 }), p = r.make(undefined, 2).plan, id = r.confirm(p)
  const b = r.node(1), prepare = b.prepare.bind(b), gate = r.pause()
  let child
  t.mock.method(b, 'prepare', async (...args) => {
    child = await prepare(...args)
    await gate.promise
    return child
  })
  const execute = t.mock.method(b, 'execute')
  r.start(id)
  r.tick()
  await until(() => child && r.launched().length === 1)
  r.finish(0, { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' })
  await until(() => r.node().store.unresolved()?.status === 'unknown')
  r.tick()
  gate.resolve()
  await r.idle()
  r.tick()
  assert.deepEqual(r.batch(id).members.map(m => m.status), ['unknown', 'blocked', 'pending'])
  assert.equal(r.batch(id).members[1].resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(b.store.getPlan(child.id).consumed, false)
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.equal(r.fleet.batchNodeReserved(r.ids[1]), false)
})

for (const outcome of ['proved pre-write failure', 'unproved failure', 'unknown even with proof']) {
  test(`dispatch stop policy and fence: ${outcome}`, async t => {
    const r = rig(t), id = r.confirm(r.make().plan)
    r.start(id)
    r.tick()
    await r.idle()
    const jobId = r.launched()[0].payload.jobId
    if (outcome !== 'unproved failure') r.node().store.set('jobWriteOutcome:' + jobId, { writesStarted: false })
    const status = outcome.startsWith('unknown') ? 'unknown' : 'failed'
    r.finish(0, { ok: false, jobStatus: status, reason: 'SYN_RESULT', writesStarted: false })
    await until(() => r.node().store.getJob(jobId).status === status)
    r.tick()
    await r.idle()
    const safe = outcome === 'proved pre-write failure'
    assert.equal(r.launched().length, safe ? 2 : 1)
    assert.equal(r.fleet.batchNodeReserved(r.ids[0]), !safe)
    assert.equal(r.batch(id).members[1].status, safe ? 'running' : 'pending')
    if (!safe) assert.equal(r.batch(id).status, 'needs_reconciliation')
    if (outcome === 'unproved failure') {
      const result = r.fleet.batchCancel(id)
      assert.equal(result.status, 'partial')
      assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
      assert.equal(r.launched().length, 1)
    }
  })
}

function oldRegistry() {
  return createBatchActionRegistry(['deploy', 'inspect', 'ready', 'prepare'].map(id => defaultBatchActions.requireId(id)))
}

for (const outcome of ['verified success', 'still unknown', 'binding differs', 'rollback without adapter']) {
  test(`restart recovery preserves the erase fence: ${outcome}`, async t => {
    const r = rig(t), id = r.confirm(r.make([r.eraseMember(0, 'raid1'), r.eraseMember(1)]).plan)
    r.start(id)
    r.tick()
    await r.idle()
    const jobId = r.launched()[0].payload.jobId, childId = r.batch(id).members[0].childPlanId
    r.finish(0, { ok: false, jobStatus: 'unknown', reason: 'SYN_UNCERTAIN' })
    await until(() => r.node().store.getJob(jobId).status === 'unknown')
    if (outcome === 'verified success') r.finishWithRead(0, r.ok(r.ids[0], 'raid1'))
    if (outcome === 'binding differs') {
      const saved = r.node().store.getPlan(childId)
      saved.storageMode = 'direct'
      r.node().store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), childId)
    }
    r.restart(outcome === 'rollback without adapter' ? oldRegistry() : undefined)
    assert.equal(r.batch(id).status, 'paused_restart')
    assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
    if (outcome === 'rollback without adapter') {
      rejects(() => r.fleet.batchReconcile(id), 'BATCH_ACTION_UNKNOWN')
      assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
    } else {
      const result = await r.fleet.batchReconcile(id)
      assert.equal(result.members[0].status, outcome === 'verified success' ? 'succeeded' : 'unknown')
      assert.equal(result.members[1].status, 'pending')
      assert.equal(r.calls.filter(call => call.action === 'resume').length, outcome === 'binding differs' ? 0 : 1)
      if (outcome === 'binding differs') {
        assert.equal(result.members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
        rejects(() => r.fleet.batchClose(id, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' }), 'BATCH_CLOSE_UNFENCED')
        assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
      }
    }
    if (outcome === 'verified success') {
      assert.equal(r.fleet.batchCancel(id).status, 'partial')
      assert.equal(r.node().store.unresolved(), null)
    }
    if (['still unknown', 'rollback without adapter'].includes(outcome)) {
      rejects(() => r.fleet.batchClose(id, { acknowledgeUnknown: true, confirmation: 'CLOSE 2' }), 'BATCH_CLOSE_CONFIRMATION_INVALID')
      const closed = r.fleet.batchClose(id, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })
      assert.equal(closed.status, 'closed_unresolved')
      assert.equal(closed.members[1].status, 'cancelled')
      assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
      assert.equal(r.node().store.unresolved()?.id, jobId)
    }
    assert.deepEqual(r.launched().map(call => call.id), [r.ids[0]])
  })
}

for (const key of ['overwriteDisks', 'exclusiveWindow']) {
  test(`confirmation requires a literal true for ${key}`, t => {
    const r = rig(t, { count: 1 }), p = r.make().plan
    for (const invalid of [undefined, null, false, 'true', 1, []]) {
      const value = consent(p)
      if (invalid === undefined) delete value[key]
      else value[key] = invalid
      rejects(() => r.confirm(p, value), 'BATCH_CONSENT_REQUIRED')
      assert.equal(r.db().plan(p.id).consumed, false)
    }
    assert.equal(r.launched().length, 0)
  })
}

test('confirmation rejects lookalike text, other operators and embedded storage changes', t => {
  const r = rig(t, { count: 1 }), p = r.make().plan
  for (const confirmation of ['erase 1', 'ERASE 01', 'ERASE 1 ', ' ERASE 1', 'ERASE　1', 'ERASE 2', 'PREPARE 1']) {
    rejects(() => r.confirm(p, { ...consent(p), confirmation }), 'BATCH_CONSENT_REQUIRED')
  }
  for (const field of [{ storageMode: 'raid1' }, { storageTarget: target('a', 'b') }, { overwriteDisks: 'true' }]) {
    rejects(() => r.confirm(p, { ...consent(p), ...field }), 'BATCH_CONSENT_REQUIRED')
  }
  rejects(() => r.fleet.batchConfirm(consent(p), 'other-synthetic-operator', manual), 'BATCH_OPERATOR_MISMATCH')
  assert.equal(r.db().plan(p.id).consumed, false)
})

test('replay returns the original batch but the same key cannot confirm another plan', t => {
  const r = rig(t), first = r.make([r.eraseMember(0)]).plan, second = r.make([r.eraseMember(1)]).plan
  const value = consent(first), id = r.confirm(first, value)
  assert.equal(r.confirm(first, value), id)
  assert.equal(r.confirm(first, { ...value, planId: value.planId.toUpperCase(), idempotencyKey: value.idempotencyKey.toUpperCase() }), id)
  rejects(() => r.confirm(second, { ...consent(second), idempotencyKey: value.idempotencyKey }), 'BATCH_IDEMPOTENCY_CONFLICT')
  assert.equal(r.db().plan(second.id).consumed, false)
  assert.equal(r.fleet.batchList().batches.length, 1)
})

for (const offset of [-1, 0, 1]) test(`confirmation expiry offset ${offset}ms`, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const r = rig(t, { count: 1 }), p = r.make().plan
  now = Date.parse(p.expiresAt) + offset
  await r.node().refresh()
  if (offset < 0) assert.ok(r.confirm(p))
  else {
    rejects(() => r.confirm(p), 'BATCH_PLAN_EXPIRED')
    assert.equal(r.db().plan(p.id).consumed, false)
  }
  assert.equal(r.launched().length, 0)
})

test('confirmed erase cannot be started or newly confirmed using the prior registry', async t => {
  const r = rig(t), started = r.make([r.eraseMember(0)]).plan, unconfirmed = r.make([r.eraseMember(1)]).plan
  const id = r.confirm(started)
  r.restart(oldRegistry())
  rejects(() => r.confirm(unconfirmed), 'BATCH_ACTION_UNKNOWN')
  rejects(() => r.fleet.dispatcher.start(id, launchFlags), 'BATCH_ACTION_UNKNOWN')
  assert.equal(r.db().plan(unconfirmed.id).consumed, false)
  assert.equal(r.batch(id).status, 'confirmed')
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.equal(r.launched().length, 0)
})

test('two erase plans cannot reserve the same node, even with different RAID choices', t => {
  const r = rig(t), a = r.make([r.eraseMember(0)]).plan, b = r.make([r.eraseMember(0, 'raid1')]).plan
  const id = r.confirm(a)
  rejects(() => r.confirm(b), 'BATCH_NODE_RESERVED')
  assert.equal(r.db().plan(b.id).consumed, false)
  assert.equal(r.fleet.batchCancel(id).status, 'cancelled')
  assert.ok(r.confirm(b))
})

for (const first of ['erase', 'inspect']) test(`same-node inspection and erase reserve each other, first=${first}`, t => {
  const r = rig(t), erase = r.make([r.eraseMember(0)]).plan
  const inspect = r.fleet.batchPlan({ members: [{ nodeUuid: r.ids[0] }] }, operator, 'inspect').plan
  const [one, two] = first === 'erase' ? [erase, inspect] : [inspect, erase]
  const confirmAction = plan => {
    const value = consent(plan)
    if (plan.action === 'batch_inspect') delete value.overwriteDisks
    return r.confirm(plan, value)
  }
  assert.ok(confirmAction(one))
  rejects(() => confirmAction(two), 'BATCH_NODE_RESERVED')
  assert.equal(r.db().plan(two.id).consumed, false)
})

function otherPlan(r, action, i) {
  const c = r.node(i), nodeUuid = r.ids[i]
  let input = { members: [{ nodeUuid }] }
  if (action !== 'prepare') record(c, 'prepare')
  if (['ready', 'deploy'].includes(action)) {
    record(c, 'inspect')
    record(c, 'erase')
  }
  if (action === 'deploy') {
    record(c, 'ready')
    r.patchSnapshot({ provision_state: 'available' }, i)
    input = { imageId: r.image.id, template: '#cloud-config\nusers: []\n',
      members: [{ nodeUuid, storageTarget: { kind: 'disk', memberWwns: [c.profile.disks[0].wwn] } }] }
  }
  return r.fleet.batchPlan(input, operator, action).plan
}

function otherConsent(plan) {
  const value = consent(plan)
  if (['batch_inspect', 'batch_ready'].includes(plan.action)) delete value.overwriteDisks
  return value
}

for (const action of ['prepare', 'inspect', 'ready', 'deploy']) test(`a different-node ${action} cannot dispatch alongside erase`, async t => {
  const r = rig(t, { seed: false })
  record(r.node(), 'prepare')
  record(r.node(), 'inspect')
  const other = otherPlan(r, action, 1), erase = r.make([r.eraseMember(0)]).plan
  assert.ok(other)
  const id = r.confirm(erase)
  r.start(id)
  r.tick()
  await r.idle()
  const otherId = r.confirm(other, otherConsent(other))
  assert.equal(r.fleet.dispatcher.start(otherId, launchFlags), false)
  assert.equal(r.batch(otherId).status, 'confirmed')
  assert.deepEqual(r.launched().map(call => call.id), [r.ids[0]])
})

for (const action of ['prepare', 'inspect', 'ready', 'deploy']) test(`cancelled ${action} cannot consume its plan after execute's last read`, async t => {
  const r = rig(t, { count: 1, seed: false }), p = otherPlan(r, action, 0)
  assert.ok(p)
  const id = r.confirm(p, otherConsent(p)), gate = r.pauseExecuteRead(t, 0)
  r.start(id)
  r.tick()
  await until(() => gate.entered)
  const childId = r.batch(id).members[0].childPlanId
  assert.equal(r.fleet.batchCancel(id).status, 'draining')
  gate.resolve()
  await r.idle()
  assertNoJob(r, id, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(r.node().store.getPlan(childId).consumed, false)
  assert.equal(r.node().store.jobByPlan(childId), null)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
})

test('active erase blocks single-node writes and reserved approval but allows separate disk approval', async t => {
  const r = rig(t), c = r.node(1)
  const localPlan = await c.prepare('erase', undefined, 'direct')
  const id = r.confirm(r.make([r.eraseMember(0)]).plan)
  r.start(id)
  r.tick()
  await r.idle()
  const local = r.fleet.forNode(r.ids[1])
  const code = error => error.code === 'BATCH_IN_PROGRESS'
  await assert.rejects(local.prepare('erase', undefined, 'direct'), code)
  await assert.rejects(local.execute({ ...consent(localPlan), digest: undefined }), code)
  rejects(() => r.fleet.revokeStorageApproval(r.ids[0]), 'BATCH_NODE_RESERVED')
  const disks = c.profile.disks
  r.fleet.revokeStorageApproval(r.ids[1])
  c.store.set('inventory', r.inventory(r.ids[1], disks))
  const approval = r.fleet.prepareStorageApproval(r.ids[1])
  const state = r.fleet.executeStorageApproval(r.ids[1], { planId: approval.id, confirmation: approval.confirmation })
  assert.equal(state.storageApproval.approved, true)
  assert.equal(c.store.getPlan(localPlan.id).consumed, false)
  assert.deepEqual(r.launched().map(call => call.id), [r.ids[0]])
})

for (const update of ['change mode', 'change RAID pair']) test(`persisted request cannot ${update} after confirmation`, async t => {
  const r = rig(t, { count: 1 }), member = r.eraseMember(0, 'raid1'), p = r.make([member]).plan
  const id = r.confirm(p), saved = r.db().plan(p.id).plan
  const next = update === 'change mode' ? r.eraseMember(0)
    : r.eraseMember(0, 'raid1', wwns(r.node().profile.disks).slice(1))
  saved.request.members[0] = next
  r.db().db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved), p.id)
  r.start(id)
  r.tick()
  await r.idle()
  assertNoJob(r, id, 'BATCH_MEMBER_DRIFT')
})

async function httpRig(t, flags = {}) {
  const r = rig(t, { count: 1 }), csrf = 'SYNTHETIC-CSRF'
  const auth = { getSessionFromRequest: req => req.headers.cookie === 'SYN-T80' ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchErase: true, batchDispatch: false, ...flags })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, { body, headers, method = 'POST', raw = false } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'SYN-T80', 'X-Demo-CSRF': csrf, 'Content-Type': 'application/json', 'X-Demo-Node': randomUUID(), ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        resolve({ status: res.statusCode, text, body: JSON.parse(text) })
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call, body: endpoint => endpoint === 'plans' ? { members: [r.eraseMember(0)] } : { nodeUuids: r.ids } }
}

for (const endpoint of ['preflight', 'plans']) {
  test(`HTTP erase ${endpoint}: auth, CSRF, Host, Origin, method, JSON and exact byte limit`, async t => {
    const r = await httpRig(t), path = 'batch/erase/' + endpoint, body = r.body(endpoint)
    for (const [headers, status] of [
      [{ Cookie: '' }, 401],
      [{ 'X-Demo-CSRF': '' }, 403],
      [{ 'X-Demo-CSRF': 'invalid' }, 403],
      [{ Host: 'synthetic.invalid' }, 403],
      [{ Origin: 'https://synthetic.invalid' }, 403],
      [{ 'Content-Type': 'application/json-evil' }, 415],
      [{ 'Content-Type': 'text/plain' }, 415],
    ]) assert.equal((await r.call(path, { body, headers })).status, status)
    for (const raw of ['{', 'null', '[]', '1', '{"__proto__":{}}', '{"constructor":{}}']) {
      assert.equal((await r.call(path, { body: raw, raw: true })).status, 400)
    }
    for (const method of ['GET', 'PUT']) assert.equal((await r.call(path, { body: method === 'PUT' ? body : undefined, method })).status, 404)
    const json = JSON.stringify(body), bytes = endpoint === 'plans' ? 1024 * 1024 : 12_000
    const padded = json.padEnd(bytes, ' ')
    assert.equal((await r.call(path, { body: padded + ' ', raw: true })).status, 413)
    assert.equal((await r.call(path, { body: padded, raw: true, headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status, 200)
    assert.equal(r.launched().length, 0)
  })
  for (const status of [undefined, 500]) test(`HTTP erase ${endpoint} masks internal error status ${status}`, async t => {
    const r = await httpRig(t)
    t.mock.method(r.fleet, endpoint === 'plans' ? 'batchPlan' : 'batchPreflight', () => {
      throw Object.assign(new Error('SYN-PRIVATE-DETAIL /srv/synthetic'), { status, code: 'SYN_INTERNAL' })
    })
    const response = await r.call('batch/erase/' + endpoint, { body: r.body(endpoint) })
    assert.equal(response.status, status ?? 409)
    assert.doesNotMatch(response.text, /SYN-PRIVATE-DETAIL|\/srv\/synthetic|SYN_INTERNAL/)
  })
}

test('HTTP erase routes do not accept alternate spellings or a wildcard action', async t => {
  const r = await httpRig(t)
  for (const route of ['Erase/preflight', 'erase/preflight/', '%65rase/plans', 'erase/%70lans',
    'erase/../erase/plans', 'erase//plans', 'erase/plans%2f', 'erase/execute', 'unknown/plans']) {
    assert.equal((await r.call('batch/' + route, { body: {} })).status, 404, route)
  }
  assert.equal(r.launched().length, 0)
})

for (const [batchDeploy, batchErase] of [[false, false], [false, true], [true, false]]) {
  test(`HTTP erase feature is fenced when deploy=${batchDeploy} erase=${batchErase}`, async t => {
    const r = await httpRig(t, { batchDeploy, batchErase }), p = r.make().plan
    for (const endpoint of ['preflight', 'plans']) {
      assert.equal((await r.call('batch/erase/' + endpoint, { body: r.body(endpoint) })).status, 404)
    }
    const reply = await r.call('batch-deploy/execute', { body: consent(p) })
    assert.equal(reply.status, batchDeploy ? 409 : 404)
    if (batchDeploy) assert.equal(reply.body.code, 'BATCH_ACTION_DISABLED')
    assert.equal(r.db().plan(p.id).consumed, false)
    assert.equal(r.launched().length, 0)
  })
}

test('HTTP shared confirmation rejects storage overrides and can return an erase batch without dispatch', async t => {
  const r = await httpRig(t)
  const prepared = await r.call('batch/erase/plans', { body: r.body('plans') })
  assert.equal(prepared.status, 200)
  const p = prepared.body.plan
  for (const change of [{ storageMode: 'raid1' }, { storageTarget: target('a', 'b') }, { exclusiveWindow: null }]) {
    const reply = await r.call('batch-deploy/execute', { body: { ...consent(p), ...change } })
    assert.equal(reply.status, 400)
    assert.equal(reply.body.code, 'BATCH_CONSENT_REQUIRED')
  }
  assert.equal(r.db().plan(p.id).consumed, false)
  const accepted = await r.call('batch-deploy/execute', { body: consent(p) })
  assert.equal(accepted.status, 202)
  const batch = await r.call('batch-deploy/batches/' + accepted.body.batchId, { method: 'GET' })
  assert.equal(batch.body.action, 'batch_erase')
  assert.equal(batch.body.status, 'confirmed')
  assert.equal(r.launched().length, 0)
})
