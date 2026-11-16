import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'

const operator = 'synthetic-operator'
const features = { deploy: true, dispatch: false, recycle: true, prepare: true }
const confirm = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  idempotencyKey: randomUUID(), exclusiveWindow: true, overwriteDisks: true })
const inputs = ids => ({ members: ids.map(nodeUuid => ({ nodeUuid })) })
const evidence = id => ({ boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true,
  notes: 'Synthetic operator attestation', at: new Date().toISOString(), nodeUuid: id, source: 'operator-attestation' })

function record(c, action, status = 'completed', result = '') {
  const jobId = randomUUID(), planId = randomUUID()
  c.store.plan({ id: planId, action, nodeUuid: c.profile.nodeUuid, cycleNumber: c.store.cycleNumber() })
  c.store.begin({ id: jobId, action, title: action, planId, idem: randomUUID() })
  c.store.status(jobId, status, result)
  return jobId
}

async function until(predicate) {
  const deadline = Date.now() + 8_000
  do {
    const result = predicate()
    if (result) return result
    await delay(5)
  } while (Date.now() < deadline)
  assert.fail('Synthetic lifecycle did not reach the expected checkpoint')
}

function fixture(t, { count = 2, accepted = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t98-recycle-'))
  const reads = new Map(), snapshots = new Map(), outcomes = new Map(), resumes = new Map(), held = []
  const calls = []
  const ids = Array.from({ length: count }, () => randomUUID())
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-registration-template', disks: [] }
  const snapshot = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date().toISOString() })
  function bridge(profile) {
    const id = profile.nodeUuid
    return {
      profile: structuredClone(profile),
      async invoke(action, value) {
        if (action === 'snapshot') {
          await reads.get(id)?.()
          return { ok: true, snapshot: snapshot(id) }
        }
        assert.equal(action, 'recycle', 'This fixture has no real hardware entry point')
        calls.push({ action, id, value: structuredClone(value), profile: structuredClone(this.profile) })
        return await outcomes.get(id)?.() ?? successful(id)
      },
      async resume(jobId) {
        calls.push({ action: 'resume', id, jobId })
        return resumes.get(id) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
      },
    }
  }
  function successful(id) {
    Object.assign(snapshots.get(id).node, { provision_state: 'available', power_state: 'power off' })
    return { ok: true, result: { snapshot: snapshot(id), storageMode: 'direct' } }
  }
  let root, fleet
  function open() {
    root = new Store(join(folder, 'demo.sqlite'))
    const legacy = new Controller({ store: root, profile: template, bridge: bridge(template),
      hardwareEnabled: true, machine: { disks: [], gpus: [] }, assets: [] })
    const prev = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try {
      fleet = new Fleet({ legacy, folder, bridgeFactory: bridge, hardwareEnabled: true, batchDeploy: true,
        batchDispatch: true, batchRecycle: true, batchPrepare: true })
    } finally {
      if (prev === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = prev
    }
    // Tick explicitly at each barrier. No timed admission races the assertions.
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 60_000 })
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  const node = (i = 0) => fleet.node(ids[i])
  const rows = ids.map((nodeUuid, index) => {
    const nodeName = 'synthetic-recycle-' + index
    const disks = Array.from({ length: 3 }, (_, n) => ({ wwn: 'eui.synthetic-' + index + '-' + n,
      serial: 'SYN-' + index + '-' + n, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }))
    const profile = { nodeUuid, nodeName, registeredNode: true, inventoryOnly: false, disks, approvedImages: [],
      storageApproval: { diskCount: disks.length, reportSha256: 'a'.repeat(64) },
      bmcAddress: 'https://synthetic-bmc-' + index + '.invalid', redfishSystemId: '/redfish/v1/Systems/1',
      ip: '10.231.0.' + (20 + index), mac: '02:00:00:00:00:0' + index }
    const row = { profile, displayName: nodeName }
    fleet.attach(row)
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: 'active', power_state: 'power on',
      maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [] })
    const c = node(index), observed = snapshot(nodeUuid)
    c.store.set('snapshot', observed); c.connected = true; c.checkedAt = observed.checkedAt
    record(c, 'deploy')
    if (accepted) c.store.set('acceptance', { ...evidence(nodeUuid), ...(index === 1 ? { raid: true } : {}) })
    if (index === 1) {
      c.store.set('storageMode', 'raid1')
      c.store.set('storageReceipt', { target: { kind: 'raid', memberWwns: disks.slice(0, 2).map(d => d.wwn) } })
    }
    return row
  })
  root.set('registeredNodes', rows)
  async function idle() {
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => [...fleet.controllers.values()].every(c => !c.refreshPromise && c.timers.size === 0))
  }
  t.after(async () => {
    fleet.dispatcher.stop()
    for (const gate of held) gate.resolve()
    await idle()
    close()
    rmSync(folder, { recursive: true })
  })
  function pause() {
    const gate = Promise.withResolvers()
    held.push(gate)
    return gate
  }
  function onRead(i, ordinal, callback) {
    let readsSeen = 0
    reads.set(ids[i], () => { if (++readsSeen === ordinal) return callback() })
  }
  function make(members = ids, options = {}) {
    const result = fleet.batchPlan({ ...inputs(members), ...options }, operator, 'recycle')
    assert.ok(result.eligible, JSON.stringify(result.nodes))
    return result.plan
  }
  function begin(plan, value = confirm(plan)) {
    return fleet.batchConfirm(value, operator, features).batchId
  }
  function dispatch(id) {
    assert.equal(fleet.dispatcher.start(id), true)
    fleet.dispatcher.tick()
  }
  const jobs = i => node(i).store.jobs().filter(job => job.action === 'recycle')
  return {
    get fleet() { return fleet }, node, ids, snapshots, snapshot, calls, outcomes, resumes, make, begin, dispatch,
    idle, pause, onRead, jobs, batch: id => fleet.batchGet(id), successful,
    tick: () => fleet.dispatcher.tick(),
    afterRestart() { close(); open() },
  }
}

function assertNoOperation(r, id, i = 0) {
  const member = r.batch(id).members[i]
  assert.equal(member.status, 'blocked')
  assert.equal(member.jobId, null)
  if (member.childPlanId) assert.equal(r.node(i).store.getPlan(member.childPlanId).consumed, false)
  assert.equal(r.calls.some(call => call.id === r.ids[i]), false)
}

test('recycle reads actual attestation at preview and freeze rather than trusting prior eligibility', t => {
  const r = fixture(t, { accepted: false }), [id] = r.ids
  const preview = () => r.fleet.batchPreflight({ nodeUuids: [id] }, 'recycle')
  assert.equal(preview().nodes[0].accepted, false)
  r.node().store.set('acceptance', evidence(id))
  assert.equal(preview().eligible, true)
  r.node().store.set('acceptance', null)
  const result = r.fleet.batchPlan(inputs([id]), operator, 'recycle')
  assert.equal(result.plan, null)
  assert.equal(result.nodes[0].reasons[0].code, 'RECYCLE_STAGE_UNAVAILABLE')
  assert.deepEqual(r.calls, [])
})

for (const boundary of ['confirmation', 'admission', 'beforeBegin']) {
  test('recycle rejects withdrawn attestation at ' + boundary, async t => {
    const r = fixture(t, { count: 1 }), plan = r.make()
    const change = () => r.node().store.set('acceptance', null)
    if (boundary === 'confirmation') {
      change()
      assert.throws(() => r.begin(plan), { code: 'BATCH_PLAN_DRIFT' })
      assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    } else {
      const id = r.begin(plan)
      if (boundary === 'admission') change()
      else r.onRead(0, 3, change)
      r.dispatch(id)
      await r.idle()
      assertNoOperation(r, id)
    }
    assert.deepEqual(r.jobs(0), [])
  })
}

test('recycle rejects an attestation copied from a different node before it can freeze', t => {
  const r = fixture(t), [first] = r.ids
  r.node().store.set('acceptance', r.node(1).store.get('acceptance'))
  const result = r.fleet.batchPlan(inputs([first]), operator, 'recycle')
  assert.deepEqual({ eligible: result.eligible, planned: Boolean(result.plan), accepted: result.nodes[0].accepted },
    { eligible: false, planned: false, accepted: false })
  assert.ok(result.nodes[0].reasons.some(reason => reason.code === 'RECYCLE_ACCEPTANCE_INVALID'))
})

for (const boundary of ['confirmation', 'admission', 'beforeBegin']) {
  test('recycle rejects replacement of confirmed attestation at ' + boundary, async t => {
    const r = fixture(t), plan = r.make([r.ids[0]])
    const replace = () => r.node().store.set('acceptance', { ...r.node().store.get('acceptance'), gpu: false })
    if (boundary === 'confirmation') {
      replace()
      assert.throws(() => r.begin(plan), { code: 'BATCH_PLAN_DRIFT' })
      assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
      return
    }
    const id = r.begin(plan)
    if (boundary === 'admission') replace()
    else r.onRead(0, 3, replace)
    r.dispatch(id)
    await r.idle()
    assert.deepEqual(r.calls.map(call => call.action), [], 'Corrupt attestation must stop before the synthetic worker boundary')
    assertNoOperation(r, id)
    assert.equal(r.batch(id).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
  })
}

test('valid attestation replacement still invalidates a previously frozen recycle plan', t => {
  const r = fixture(t, { count: 1 }), plan = r.make()
  r.node().store.set('acceptance', { ...evidence(r.ids[0]), notes: 'A different completed attestation' })
  assert.throws(() => r.begin(plan), { code: 'BATCH_PLAN_DRIFT' })
  assert.deepEqual(r.calls, [])
})

test('recycle accepts a legacy-format record only when its timestamp belongs to the current lifecycle', t => {
  const r = fixture(t, { count: 1 }), c = r.node(), id = r.ids[0]
  const original = c.store.get('acceptance')
  assert.equal(Object.hasOwn(original, 'cycleNumber'), false)
  const prior = r.make()
  assert.match(prior.members[0].acceptanceHash, /^[a-f0-9]{64}$/)
  record(c, 'recycle')
  c.startCycle({ confirmed: true, expectedCycleNumber: 1 })
  record(c, 'deploy')
  c.store.set('acceptance', { ...original, at: '2000-01-01T00:00:00Z' })
  const preview = () => r.fleet.batchPreflight({ nodeUuids: [id] }, 'recycle').nodes[0]
  assert.equal(preview().accepted, false)
  assert.ok(preview().reasons.some(reason => reason.code === 'RECYCLE_ACCEPTANCE_INVALID'))
  c.store.set('acceptance', { ...evidence(id), cycleNumber: 1 })
  assert.equal(preview().accepted, false)
  c.store.set('acceptance', evidence(id))
  const current = r.make()
  assert.notEqual(current.members[0].acceptanceHash, prior.members[0].acceptanceHash)
  assert.equal(current.members[0].cycleNumber, 2)
})

test('recycle requires operator attestation and a RAID check for RAID1', t => {
  const r = fixture(t), c = r.node(1), id = r.ids[1], original = c.store.get('acceptance')
  for (const patch of [{ raid: false }, { source: 'synthetic-import' }, { at: 'not-a-timestamp' }]) {
    c.store.set('acceptance', { ...original, ...patch })
    const [row] = r.fleet.batchPreflight({ nodeUuids: [id] }, 'recycle').nodes
    assert.equal(row.eligible, false)
    assert.ok(row.reasons.some(issue => issue.code === 'RECYCLE_ACCEPTANCE_INVALID'))
  }
  c.store.set('acceptance', original)
  assert.equal(r.make([id]).members[0].storageMode, 'raid1')
})

test('recycle blocks when the original cycle changes between dispatch and the final intent', async t => {
  const r = fixture(t, { count: 1 }), id = r.begin(r.make())
  r.onRead(0, 3, () => {
    r.node().store.set('cycleNumber', 2)
    // Keep attestation truthy to isolate the cycle-number check.
    record(r.node(), 'deploy')
  })
  r.dispatch(id)
  await r.idle()
  assertNoOperation(r, id)
  assert.equal(r.batch(id).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
})

function alteredDisk(c) {
  c.bridge.profile.disks[0].serial = 'SYN-OTHER-DISK-SAME-WWN'
}
for (const [label, i, mutate, boundaries = ['confirmation', 'admission', 'beforeBegin']] of [
  ['approved disk identity changes', 0, c => { c.profile.disks[0].wwn += '-changed' }],
  ['direct becomes RAID1', 0, c => c.store.set('storageMode', 'raid1')],
  ['RAID1 becomes direct', 1, c => c.store.set('storageMode', 'direct')],
  ['RAID1 target changes to an approved spare', 1, c => {
    const receipt = c.store.get('storageReceipt')
    receipt.target.memberWwns[1] = c.profile.disks[2].wwn
    c.store.set('storageReceipt', receipt)
  }],
  ['worker-bound disk serial changes without changing the WWN', 0, alteredDisk, ['beforeBegin']],
]) {
  for (const when of boundaries) test('recycle refuses ' + label + ' at ' + when, async t => {
    const r = fixture(t), plan = r.make([r.ids[i]])
    if (when === 'confirmation') {
      mutate(r.node(i))
      assert.throws(() => r.begin(plan), { code: 'BATCH_PLAN_DRIFT' })
    } else {
      const id = r.begin(plan)
      if (when === 'admission') mutate(r.node(i))
      else r.onRead(i, 3, () => mutate(r.node(i)))
      r.dispatch(id)
      await r.idle()
      const member = r.batch(id).members[0]
      assert.equal(member.resultCode, 'BATCH_MEMBER_DRIFT')
      if (member.childPlanId) assert.equal(r.node(i).store.getPlan(member.childPlanId).consumed, false)
    }
    assert.deepEqual(r.calls, [])
  })
}

test('recycle rejects swapped snapshots and rejects a child from another store', async t => {
  const r = fixture(t)
  const id = r.begin(r.make([r.ids[0]]))
  r.onRead(0, 1, () => {
    const foreign = r.snapshot(r.ids[1])
    r.snapshots.set(r.ids[0], foreign)
  })
  r.dispatch(id)
  await r.idle()
  r.tick()
  assertNoOperation(r, id)
  const own = r.snapshot(r.ids[1])
  own.node.uuid = r.ids[0]; own.node.name = r.node().profile.nodeName
  r.snapshots.set(r.ids[0], own)
  await r.node().refresh()
  const next = r.make([r.ids[0]])
  const foreignPlan = await r.node(1).prepare('recycle')
  t.mock.method(r.node(), 'prepare', () => foreignPlan)
  const second = r.begin(next)
  r.dispatch(second)
  await r.idle()
  assertNoOperation(r, second)
  assert.equal(r.batch(second).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(r.node(1).store.getPlan(foreignPlan.id).consumed, false)
})

for (const [label, code, mutate] of [
  ['BMC', 'BATCH_DUPLICATE_BMC_SYSTEM', c => {
    c.profile.bmcAddress = 'https://SYNTHETIC-BMC-0.invalid.:443/'
    c.profile.redfishSystemId += '/'
  }],
  ['non-RAID WWN', 'BATCH_DUPLICATE_DISK_WWN', c => { c.profile.disks[2].wwn = ' EUI.SYNTHETIC-0-2 ' }],
]) {
  test('recycle does not freeze or confirm ' + label + ' overlap', t => {
    const r = fixture(t), plan = r.make()
    mutate(r.node(1))
    const preview = r.fleet.batchPreflight({ nodeUuids: r.ids }, 'recycle')
    assert.deepEqual(preview.nodes.map(row => row.reasons.find(issue => issue.code === code)?.nodeUuids), [r.ids, r.ids])
    assert.equal(r.fleet.batchPlan(inputs(r.ids), operator, 'recycle').plan, null)
    assert.throws(() => r.begin(plan), { code })
    assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    assert.deepEqual(r.calls, [])
  })

  test('recycle rejects ' + label + ' overlap at the final intent even when the changed peer is pending', async t => {
    const r = fixture(t), id = r.begin(r.make(r.ids, { concurrency: 1 }))
    r.onRead(0, 3, () => mutate(r.node(1)))
    r.dispatch(id)
    await r.idle()
    assert.equal(r.batch(id).members[0].resultCode, code)
    assert.equal(r.batch(id).members[1].status, 'pending')
    assertNoOperation(r, id)
    r.tick()
    await r.idle()
    assert.equal(r.batch(id).members[1].resultCode, code)
    assert.deepEqual(r.calls, [])
  })
}

for (const reason of ['SYN_ERASE_FAILED', 'IP_OR_MAC_CONFLICT']) {
  test('a failed recycle cannot be relaunched as a batch for ' + reason, t => {
    const r = fixture(t, { count: 1 })
    const failed = record(r.node(), 'recycle', 'failed', reason)
    Object.assign(r.snapshots.get(r.ids[0]).node, { provision_state: 'manageable', power_state: 'power off' })
    r.node().store.set('snapshot', r.snapshot(r.ids[0]))
    const single = r.node().state().stages.find(s => s.id === 'recycle')
    assert.equal(single.retryOf, failed)
    assert.equal(Boolean(single.networkOnly), reason === 'IP_OR_MAC_CONFLICT')
    const result = r.fleet.batchPlan(inputs(r.ids), operator, 'recycle')
    assert.ok(result.nodes[0].reasons.some(issue => issue.code === 'RECYCLE_RETRY_SINGLE_NODE'))
    assert.equal(result.plan, null)
    assert.deepEqual(r.calls, [])
  })
}

for (const mutation of [{ retryOf: randomUUID() }, { resumeNetworkOnly: true }]) {
  test('recycle refuses persisted child modified after creation with ' + Object.keys(mutation)[0], async t => {
    const r = fixture(t, { count: 1 }), id = r.begin(r.make()), db = r.fleet.batchDatabase()
    const bind = db.childPlan.bind(db)
    t.mock.method(db, 'childPlan', (memberId, childId) => {
      bind(memberId, childId)
      const c = r.node(), child = c.store.getPlan(childId)
      c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify({ ...child, ...mutation }), childId)
    })
    r.dispatch(id)
    await r.idle()
    assertNoOperation(r, id)
    assert.equal(r.batch(id).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  })
}

function changeStoredPlan(r, planId, update) {
  const db = r.fleet.batchDatabase(), plan = db.plan(planId).plan
  update(plan)
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(plan), planId)
}

test('persisted request and digest cannot enable force-off when the operator approved false', async t => {
  const r = fixture(t, { count: 2 })
  const plan = r.make([r.ids[0]], { forceOffFallback: false })
  const id = r.begin(plan)
  changeStoredPlan(r, plan.id, stored => { stored.request.forceOffFallback = true })
  r.dispatch(id)
  await r.idle()
  assertNoOperation(r, id)
  r.tick()
  const second = r.make([r.ids[1]], { forceOffFallback: false })
  const later = r.begin(second)
  let changed = false
  r.onRead(1, 3, () => {
    changeStoredPlan(r, second.id, stored => { stored.forceOffFallback = true })
    changed = true
  })
  r.dispatch(later)
  await r.idle()
  // The in-memory context may continue with the originally confirmed false, never the altered value.
  assert.equal(changed, true)
  assert.equal(r.calls.some(call => call.value?.forceOffFallback === true), false)
  if (r.calls.length) assert.deepEqual(r.calls.map(call => call.id), [r.ids[1]])
})

test('recycle rejects missing, null, false and string consent, extra confirmation flags, and changed idem payloads', t => {
  const r = fixture(t, { count: 1 }), plan = r.make()
  for (const key of ['exclusiveWindow', 'overwriteDisks']) {
    for (const value of [false, null, 'true', 1]) assert.throws(() => r.begin(plan, { ...confirm(plan), [key]: value }), { code: 'BATCH_CONSENT_REQUIRED' })
    const missing = confirm(plan)
    delete missing[key]
    assert.throws(() => r.begin(plan, missing), { code: 'BATCH_CONSENT_REQUIRED' })
  }
  for (const confirmation of ['recycle 1', 'RECYCLE 2', 'RECYCLE 1 ']) {
    assert.throws(() => r.begin(plan, { ...confirm(plan), confirmation }), { code: 'BATCH_CONSENT_REQUIRED' })
  }
  assert.throws(() => r.begin(plan, { ...confirm(plan), forceOffFallback: true }), { code: 'BATCH_CONSENT_REQUIRED' })
  const other = r.fleet.batchPlan(inputs(r.ids), operator, 'prepare').plan
  assert.ok(other)
  assert.throws(() => r.begin(plan, { ...confirm(plan), digest: other.digest }), { code: 'BATCH_DIGEST_MISMATCH' })
  assert.throws(() => r.begin(other, { ...confirm(other), digest: plan.digest }), { code: 'BATCH_DIGEST_MISMATCH' })
  const request = confirm(plan), id = r.begin(plan, request)
  assert.equal(r.begin(plan, request), id)
  assert.throws(() => r.begin(plan, { ...request, confirmation: 'RECYCLE 2' }), { code: 'BATCH_IDEMPOTENCY_CONFLICT' })
  assert.equal(r.fleet.batchList().batches.length, 1)
  assert.deepEqual(r.calls, [])
})

test('a registry from before recycle cannot confirm or dispatch it and cannot treat it as prepare', t => {
  const r = fixture(t, { count: 1 }), plan = r.make(), db = r.fleet.batchDatabase()
  const old = createBatchActionRegistry(['deploy', 'inspect', 'ready', 'prepare', 'erase', 'ip'].map(id => defaultBatchActions.requireId(id)))
  db.actions = old
  r.fleet.batchActionRegistry = old
  assert.throws(() => r.begin(plan), { code: 'BATCH_ACTION_UNKNOWN' })
  assert.equal(db.plan(plan.id).consumed, false)
  db.actions = defaultBatchActions
  r.fleet.batchActionRegistry = defaultBatchActions
  const id = r.begin(plan)
  db.actions = old
  r.fleet.batchActionRegistry = old
  assert.throws(() => r.dispatch(id), { code: 'BATCH_ACTION_UNKNOWN' })
  assert.equal(r.batch(id).status, 'confirmed')
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.deepEqual(r.calls, [])
})

for (const status of ['failed', 'unknown']) {
  test(status + ' prevents a waiting child from consuming its plan and blocks local writes while fenced', async t => {
    const r = fixture(t, { count: 3 }), id = r.begin(r.make(r.ids, { concurrency: 2 }))
    const result = r.pause(), finalRead = r.pause(), reached = Promise.withResolvers()
    r.outcomes.set(r.ids[0], () => result.promise)
    r.onRead(1, 3, () => { reached.resolve(); return finalRead.promise })
    r.dispatch(id)
    await reached.promise
    await until(() => r.batch(id).members[0].status === 'running')
    result.resolve({ ok: false, jobStatus: status, writesStarted: false, reason: 'SYN_RECYCLE_FAILURE' })
    await until(() => r.jobs(0)[0]?.status === status)
    r.tick()
    finalRead.resolve()
    await r.idle()
    r.tick()
    assert.equal(r.batch(id).status, 'needs_reconciliation')
    assert.equal(r.batch(id).members[1].resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
    assert.equal(r.batch(id).members[2].status, 'pending')
    assert.equal(r.batch(id).members[0].status, status)
    assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
    assertNoOperation(r, id, 1)
    const member = { nodeUuid: r.ids[0] }
    const cycle = await r.fleet.batchLocalExecute({ confirmed: true, members: [{ ...member, expectedCycleNumber: 1 }] }, 'cycle')
    const { at, nodeUuid, source, ...checks } = evidence(r.ids[0])
    const accept = await r.fleet.batchLocalExecute({ ...checks, attestedEach: true, members: [member] }, 'accept')
    assert.deepEqual([cycle.results[0].code, accept.results[0].code], ['BATCH_IN_PROGRESS', 'BATCH_IN_PROGRESS'])
    if (status === 'unknown') {
      const closed = r.fleet.batchClose(id, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })
      assert.equal(closed.status, 'closed_unresolved')
      assert.equal(r.node().store.unresolved()?.status, 'unknown')
      const later = await r.fleet.batchLocalExecute({ confirmed: true, members: [{ ...member, expectedCycleNumber: 1 }] }, 'cycle')
      assert.equal(later.results[0].code, 'CYCLE_NOT_READY')
    }
  })
}

test('paused recycle keeps the old child binding after a new cycle and never submits a replacement during reconcile', async t => {
  const r = fixture(t, { count: 2 }), id = r.begin(r.make(r.ids, { concurrency: 2 }))
  const lost = r.pause()
  r.outcomes.set(r.ids[1], () => lost.promise)
  r.dispatch(id)
  await until(() => r.batch(id).counts.running === 2)
  const original = r.batch(id).members.map(m => m.jobId)
  lost.resolve({ ok: false, jobStatus: 'unknown', writesStarted: true, reason: 'SYN_LOST_RESULT' })
  await r.idle()
  // Replay two durable stores with different progress at restart. The successful node
  // has archived its old cycle by the time the batch journal is reopened.
  r.node().store.startCycle(1)
  r.resumes.set(r.ids[1], r.successful(r.ids[1]))
  r.afterRestart()
  assert.equal(r.batch(id).status, 'paused_restart')
  assert.throws(() => r.fleet.batchClose(id, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' }), { code: 'BATCH_CLOSE_BUSY' })
  const settled = await r.fleet.batchReconcile(id)
  assert.equal(settled.status, 'completed')
  assert.deepEqual(settled.members.map(m => [m.jobId, m.cycleNumber]), original.map(jobId => [jobId, 1]))
  assert.equal(r.node().store.cycleNumber(), 2)
  assert.equal(r.node().store.get('cycleArchives')[0].recycleJobId, original[0])
  assert.deepEqual(r.calls.filter(call => call.action === 'resume').map(call => call.jobId), [original[1]])
  assert.equal(r.calls.filter(call => call.action === 'recycle').length, 2)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
  assert.equal(r.fleet.batchNodeReserved(r.ids[1]), false)
})

async function http(t, r, flags = {}) {
  const csrf = 'synthetic-t98-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { auth, port: 0, batchDeploy: true, batchRecycle: true, batchDispatch: false, ...flags })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, body, { method = 'POST', headers = {}, raw = false } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'synthetic', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
}

test('disabling recycle also rejects confirmation of a plan that already exists', async t => {
  const r = fixture(t, { count: 1 }), plan = r.make(), call = await http(t, r, { batchRecycle: false })
  assert.equal((await call('batch/recycle/preflight', { nodeUuids: r.ids })).status, 404)
  assert.equal((await call('batch/recycle/plans', inputs(r.ids))).status, 404)
  const res = await call('batch-deploy/execute', confirm(plan))
  assert.equal(res.status, 409)
  assert.equal(res.body.code, 'BATCH_ACTION_DISABLED')
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
  assert.deepEqual(r.calls, [])
})

for (const route of ['preflight', 'plans']) {
  test('recycle HTTP ' + route + ' rejects invalid requests and masks internal faults', async t => {
    const r = fixture(t, { count: 1 }), call = await http(t, r)
    const path = 'batch/recycle/' + route
    const value = route === 'preflight' ? { nodeUuids: r.ids } : inputs(r.ids)
    for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': 'incorrect' }, 403],
      [{ Host: 'synthetic.invalid' }, 403], [{ Origin: 'https://synthetic.invalid' }, 403], [{ 'Content-Type': 'application/jsonx' }, 415]]) {
      assert.equal((await call(path, value, { headers })).status, status)
    }
    assert.equal((await call(path, undefined, { method: 'GET' })).status, 404)
    assert.equal((await call(path + '/', value)).status, 404)
    assert.equal((await call(path, '[', { raw: true })).status, 400)
    assert.equal((await call(path, ' '.repeat(route === 'preflight' ? 12_001 : 1_048_577), { raw: true })).status, 413)
    assert.equal((await call(path, value)).status, 200)
    t.mock.method(r.fleet, route === 'preflight' ? 'batchPreflight' : 'batchPlan', () => {
      throw Object.assign(new Error('SYN_INTERNAL_DETAIL'), { status: 503, code: 'SYN_INTERNAL_CODE' })
    })
    const failure = await call(path, value)
    assert.equal(failure.status, 503)
    assert.doesNotMatch(JSON.stringify(failure.body), /SYN_INTERNAL/)
    assert.deepEqual(r.calls, [])
  })
}
