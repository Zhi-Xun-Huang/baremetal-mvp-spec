import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'
import { MAX_BATCH_NODES } from '../server/batch-core.mjs'

const operator = 'synthetic-operator'
const checks = { boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true }
const notes = '已逐台確認開機、網路及磁碟。'
const acceptInput = (...ids) => ({ members: ids.map(nodeUuid => ({ nodeUuid })), ...checks, notes, attestedEach: true })
const cycleInput = (...ids) => ({ members: ids.map(nodeUuid => ({ nodeUuid, expectedCycleNumber: 1 })), confirmed: true })
const stage = (c, id = 'accept') => c.state().stages.find(item => item.id === id)

function record(c, action, status = 'completed', fields = {}) {
  const id = randomUUID(), planId = randomUUID()
  c.store.plan({ id: planId, action, nodeUuid: c.profile.nodeUuid, cycleNumber: c.store.cycleNumber(), ...fields })
  c.store.begin({ id, planId, action, title: action, idem: randomUUID() })
  c.store.status(id, status)
  return id
}

function hold(c) {
  const job = record(c, 'hold_start', 'running')
  const payload = JSON.stringify({ node_uuid: c.profile.nodeUuid, vif_id: randomUUID(), instance_info: { image_source: 'synthetic' } })
  c.store.saveCustomerHoldBackup(job, { payload, sha256: createHash('sha256').update(payload).digest('hex') })
  c.store.status(job, 'completed')
  assert.equal(c.store.customerHoldState().inconsistent, false)
  assert.equal(c.store.customerHoldState().blocked, true)
}

function fixture(t, { count = 1, deployed = true, batchDeploy = true, batchAccept = true, batchCycle = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-t94-'))
  const store = new Store(join(dir, 'demo.sqlite'))
  const snapshots = new Map(), calls = [], hooks = new Map()
  const fresh = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date().toISOString() })
  const factory = profile => ({ async invoke(action) {
    const id = profile.nodeUuid
    calls.push({ id, action })
    assert.equal(action, 'snapshot')
    const result = await hooks.get(id)?.()
    return result ?? { ok: true, snapshot: fresh(id) }
  } })
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  const legacy = new Controller({ store, profile: template, bridge: factory(template), hardwareEnabled: true,
    machine: { disks: [], gpus: [] }, assets: [] })
  const prev = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  let fleet
  try { fleet = new Fleet({ legacy, folder: dir, bridgeFactory: factory, hardwareEnabled: true,
    batchDeploy, batchAccept, batchCycle, batchPrepare: true }) }
  finally {
    if (prev === undefined) delete process.env.AIDC_PILOT_NODE
    else process.env.AIDC_PILOT_NODE = prev
  }
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); store.close(); rmSync(dir, { recursive: true }) })
  const ids = Array.from({ length: count }, (_, i) => {
    const nodeUuid = randomUUID(), nodeName = `synthetic-node-${i}`
    const profile = { nodeUuid, nodeName, registeredNode: true, inventoryOnly: false,
      disks: [{ wwn: `synthetic-wwn-${i}`, serial: `synthetic-serial-${i}`, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }],
      storageApproval: { diskCount: 1, reportSha256: 'a'.repeat(64) }, approvedImages: [],
      ip: `10.222.0.${20 + i}`, mac: `02:00:00:00:00:0${i}` }
    fleet.attach({ profile, displayName: nodeName })
    const c = fleet.node(nodeUuid)
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: deployed ? 'active' : 'manageable',
      power_state: deployed ? 'power on' : 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [] })
    const snapshot = fresh(nodeUuid)
    c.checkedAt = snapshot.checkedAt
    c.connected = true
    c.store.set('snapshot', snapshot)
    if (deployed) record(c, 'deploy')
    return nodeUuid
  })
  function snapshot(i, patch) {
    Object.assign(snapshots.get(ids[i]).node, patch)
    fleet.node(ids[i]).store.set('snapshot', fresh(ids[i]))
  }
  function reserve(i, active = false) {
    const plan = fleet.batchPlan({ members: [{ nodeUuid: ids[i] }] }, operator, 'prepare').plan
    assert.ok(plan)
    const { batchId } = fleet.batchConfirm({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
      idempotencyKey: randomUUID(), exclusiveWindow: true, overwriteDisks: true }, operator, { deploy: true, prepare: true, dispatch: false })
    if (active) assert.equal(fleet.batchDatabase().start(batchId), true)
    return batchId
  }
  return { fleet, store, calls, hooks, ids, node: (i = 0) => fleet.node(ids[i]), snapshot, reserve,
    preflight: (action, nodeUuids = ids) => fleet.batchLocalPreflight({ nodeUuids }, action),
    accept: (input = acceptInput(...ids)) => fleet.batchLocalExecute(input, 'accept'),
    cycle: (input = cycleInput(...ids)) => fleet.batchLocalExecute(input, 'cycle') }
}

test('mixed acceptance saves per-node attestation, appends notes, and enables recycle', async t => {
  const r = fixture(t, { count: 3 }), [direct, raid1, undeployed] = r.ids
  r.node(1).store.set('storageMode', 'raid1')
  r.node(2).store.db.prepare("DELETE FROM jobs WHERE action='deploy'").run()
  r.snapshot(2, { provision_state: 'manageable', power_state: 'power off' })
  const { results: preview } = await r.preflight('accept')
  assert.deepEqual(preview.map(row => [row.nodeUuid, row.eligible, row.storageMode, row.provisionState, row.cycleNumber]),
    [[direct, true, 'direct', 'active', 1], [raid1, true, 'raid1', 'active', 1], [undeployed, false, 'direct', 'manageable', 1]])
  const blocked = { code: 'ACCEPT_STAGE_UNAVAILABLE', message: stage(r.node(2)).reason }
  assert.deepEqual(preview[2].reasons, [blocked])
  assert.deepEqual(await r.accept({ ...acceptInput(...r.ids), raid: true }), { results: [
    { nodeUuid: direct, ok: true }, { nodeUuid: raid1, ok: true }, { nodeUuid: undeployed, ok: false, ...blocked },
  ] })
  for (let i = 0; i < 2; i++) {
    const { at, ...recorded } = r.node(i).store.get('acceptance')
    assert.ok(Number.isFinite(Date.parse(at)))
    assert.deepEqual(recorded, { ...checks, notes: notes + '（批次驗收，共 3 台）', nodeUuid: r.ids[i],
      source: 'operator-attestation', ...(i === 1 ? { raid: true } : {}) })
    assert.equal(stage(r.node(i), 'recycle').enabled, true)
  }
  assert.equal(r.node(2).store.get('acceptance'), null)
  assert.equal(r.fleet.batchStore, undefined)
  assert.deepEqual(r.fleet.batchList().batches, [])
  assert.equal(r.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='batch_runs'").get(), undefined)
  const calls = r.calls.length
  const repeat = await r.accept({ ...acceptInput(direct, raid1), raid: true })
  assert.deepEqual(repeat.results.map(row => row.code), ['ALREADY_ACCEPTED', 'ALREADY_ACCEPTED'])
  assert.equal(r.calls.length, calls)
})

test('accept validates complete request before refreshing or saving', async t => {
  const r = fixture(t, { count: 2 }), [id, raid] = r.ids, input = acceptInput(id)
  r.node(1).store.set('storageMode', 'raid1')
  const { attestedEach, ...missingAttestation } = input
  for (const bad of [missingAttestation, { ...input, attestedEach: 1 }, { ...input, unexpected: true }, { ...input, raid: false },
    ...Object.keys(checks).map(key => ({ ...input, [key]: 'true' })),
    { ...input, members: [] }, { ...input, members: [{ nodeUuid: id, raid: true }] }, { ...input, members: [{ nodeUuid: 'bad' }] },
    { ...input, members: Array.from({ length: MAX_BATCH_NODES + 1 }, () => ({ nodeUuid: randomUUID() })) },
    acceptInput(id, id.toUpperCase()), { ...input, notes: '   ab   ' }, { ...input, notes: 'a'.repeat(2001) }, { ...input, notes: 'a'.repeat(2000) },
  ]) await assert.rejects(r.accept(bad), { code: 'BATCH_INPUT_INVALID', status: 400 })
  await assert.rejects(r.accept(acceptInput(id, raid)), { code: 'BATCH_ACCEPT_RAID_REQUIRED', status: 400 })
  assert.equal(r.calls.length, 0)
  assert.equal(r.node().store.get('acceptance'), null)
  const suffix = '（批次驗收，共 1 台）'
  assert.equal((await r.accept({ ...input, notes: 'a'.repeat(2000 - suffix.length) })).results[0].ok, true)
  assert.equal(r.node().store.get('acceptance').notes.length, 2000)
  assert.equal((await r.accept({ ...acceptInput(raid), notes: 'abc', raid: true })).results[0].ok, true)
})

test('accepted members execute in request order with one outstanding refresh', async t => {
  const r = fixture(t, { count: 2 }), [first, second] = r.ids
  const reached = Promise.withResolvers(), release = Promise.withResolvers()
  r.hooks.set(first, () => { reached.resolve(); return release.promise })
  const result = r.accept()
  await Promise.race([reached.promise, result.then(() => assert.fail('First refresh did not start'))])
  try { assert.deepEqual(r.calls, [{ id: first, action: 'snapshot' }]) }
  finally { release.resolve() }
  assert.deepEqual((await result).results.map(item => item.ok), [true, true])
  assert.deepEqual(r.calls.map(call => call.id), [first, second])
})

test('snapshot unavailable, thrown refresh and cycle changed affect only their own member', async t => {
  const r = fixture(t, { count: 4 }), [one, two, three, four] = r.ids
  r.hooks.set(one, () => ({ ok: false, reason: 'SYN_READ_FAILURE' }))
  t.mock.method(r.node(1), 'refresh', () => { throw new Error('SYN_PRIVATE_DETAIL') })
  r.hooks.set(three, () => { r.node(2).store.set('cycleNumber', 2) })
  const { results } = await r.accept()
  assert.deepEqual(results.map(item => [item.nodeUuid, item.ok, item.code]), [[one, false, 'ACCEPT_STAGE_UNAVAILABLE'],
    [two, false, 'BATCH_LOCAL_FAILED'], [three, false, 'CYCLE_CHANGED'], [four, true, undefined]])
  assert.equal(results[0].message, stage(r.node()).reason)
  assert.doesNotMatch(JSON.stringify(results), /SYN_READ_FAILURE|SYN_PRIVATE_DETAIL/)
  assert.deepEqual(r.calls.map(call => call.id), [one, three, four])
})

test('accept revalidates a stale denial and invokes single-node acceptance only when the stage permits', async t => {
  const r = fixture(t, { count: 2 })
  const previous = r.node().store.get('snapshot')
  r.node().store.set('snapshot', { ...previous, node: { ...previous.node, provision_state: 'manageable' } })
  r.snapshot(1, { provision_state: 'manageable' })
  const recover = t.mock.method(r.node(), 'accept')
  const blocked = t.mock.method(r.node(1), 'accept')
  assert.deepEqual((await r.accept()).results.map(row => [row.ok, row.code]), [[true, undefined], [false, 'ACCEPT_STAGE_UNAVAILABLE']])
  assert.equal(recover.mock.callCount(), 1)
  assert.equal(blocked.mock.callCount(), 0)
  assert.deepEqual(r.calls.map(call => call.id), [r.ids[0], r.ids[0], r.ids[1]])
})

const acceptanceFences = [
  ['active batch', r => r.reserve(0, true), 'BATCH_IN_PROGRESS', false],
  ['administrative work', r => { r.fleet.claimed = true }, 'ADMINISTRATIVE_PENDING', true],
  ['node admitting another operation', r => r.fleet.executingNodes.add(r.ids[0]), 'JOB_IN_PROGRESS', true],
  ['inconsistent hold', r => r.node().store.set('customerHold', { bad: true }), 'CUSTOMER_HOLD', true],
  ['running job', r => record(r.node(), 'power', 'running'), 'ACCEPT_STAGE_UNAVAILABLE', true],
  ['unknown job', r => record(r.node(), 'power', 'unknown'), 'ACCEPT_STAGE_UNAVAILABLE', true],
  ['consistent hold on an active idle node', r => hold(r.node()), null, true],
  ['open burnin with otherwise eligible active snapshot', r => r.node().store.set('burninOpen', { origin: 'available' }), null, true],
]

for (const [label, setup, code, deployed] of acceptanceFences) test(`accept matches single-node behavior for ${label}`, async t => {
  const r = fixture(t, { deployed }), [id] = r.ids
  setup(r)
  const [preview] = (await r.preflight('accept')).results
  const [batch] = (await r.accept()).results
  if (code) {
    await assert.rejects(r.fleet.forNode(id).accept({ ...checks, notes }), { message: batch.message })
    assert.equal(batch.code, code)
    assert.equal(batch.ok, false)
    assert.deepEqual(preview.reasons, [{ code, message: batch.message }])
  } else {
    assert.equal(preview.eligible, true)
    assert.equal(batch.ok, true)
    r.node().store.set('acceptance', null)
    await r.fleet.forNode(id).accept({ ...checks, notes })
    assert.equal(r.node().store.get('acceptance').notes, notes)
  }
})

test('a confirmed idle batch fences only its reserved node in the new endpoints', async t => {
  const r = fixture(t, { count: 2, deployed: false })
  r.reserve(0)
  for (let i = 0; i < r.ids.length; i++) {
    record(r.node(i), 'deploy')
    r.snapshot(i, { provision_state: 'active' })
  }
  assert.deepEqual((await r.preflight('accept')).results.map(x => x.reasons[0]?.code), ['BATCH_NODE_RESERVED', undefined])
  assert.deepEqual((await r.accept()).results.map(row => [row.ok, row.code]), [[false, 'BATCH_NODE_RESERVED'], [true, undefined]])
  await r.fleet.forNode(r.ids[0]).accept({ ...checks, notes })
  record(r.node(), 'recycle')
  const [cycle] = (await r.cycle(cycleInput(r.ids[0]))).results
  assert.equal(cycle.code, 'BATCH_NODE_RESERVED')
})

test('batch cycle preserves history and compares expected cycles without a status refresh', async t => {
  const r = fixture(t, { count: 4 })
  const oldJob = record(r.node(), 'recycle')
  const original = { ...checks, notes }
  r.node().store.set('acceptance', original)
  record(r.node(1), 'recycle')
  record(r.node(3), 'recycle')
  hold(r.node(3))
  const input = cycleInput(...r.ids)
  input.members[1].expectedCycleNumber = 2
  const preview = await r.preflight('cycle')
  assert.deepEqual(preview.results.map(row => [row.eligible, row.cycleNumber]), [[true, 1], [true, 1], [false, 1], [false, 1]])
  const { results } = await r.cycle(input)
  assert.deepEqual(results.map(result => [result.ok, result.code]), [[true, undefined], [false, 'CYCLE_CHANGED'],
    [false, 'CYCLE_NOT_READY'], [false, 'CUSTOMER_HOLD']])
  for (let i = 1; i < r.ids.length; i++) await assert.rejects(r.fleet.forNode(r.ids[i]).startCycle({
    expectedCycleNumber: input.members[i].expectedCycleNumber, confirmed: true,
  }), { message: results[i].message })
  assert.equal(r.node().store.cycleNumber(), 2)
  assert.equal(r.node().store.get('acceptance'), null)
  const [archive] = r.node().store.get('cycleArchives')
  assert.equal(archive.recycleJobId, oldJob)
  assert.deepEqual(archive.acceptance, original)
  const [repeat] = (await r.cycle(cycleInput(r.ids[0]))).results
  assert.equal(repeat.code, 'CYCLE_CHANGED')
  assert.deepEqual(r.calls, [])
  assert.equal(r.fleet.batchStore, undefined)
})

for (const [label, setup, code] of [
  ['unclosed burnin', r => r.node().store.set('burninOpen', { origin: 'available' }), 'BURNIN_OPEN'],
  ['running work', r => record(r.node(), 'power', 'running'), 'CYCLE_NOT_READY'],
  ['unknown work', r => record(r.node(), 'power', 'unknown'), 'CYCLE_NOT_READY'],
  ['decommissioned', r => record(r.node(), 'decommission'), 'CYCLE_NOT_READY'],
  ['inconsistent hold', r => r.node().store.set('customerHold', { bad: true }), 'CUSTOMER_HOLD'],
]) test(`cycle matches single-node behavior for ${label}`, async t => {
  const r = fixture(t), [id] = r.ids
  record(r.node(), 'recycle')
  setup(r)
  const [preview] = (await r.preflight('cycle')).results
  const [batch] = (await r.cycle()).results
  assert.equal(batch.code, code)
  assert.deepEqual(preview.reasons, [{ code, message: batch.message }])
  await assert.rejects(r.fleet.forNode(id).startCycle({ expectedCycleNumber: 1, confirmed: true }), { message: batch.message })
  assert.deepEqual(r.calls, [])
})

test('cycle and preflight input are strict and unknown UUIDs remain per-member', async t => {
  const r = fixture(t), [id] = r.ids, unknown = randomUUID()
  for (const bad of [{ members: [] }, { ...cycleInput(id), confirmed: false }, { ...cycleInput(id), extra: true },
    { ...cycleInput(id), members: [{ nodeUuid: id }] }, { ...cycleInput(id), members: [{ nodeUuid: id, expectedCycleNumber: '1' }] },
    { ...cycleInput(id), members: [{ nodeUuid: id, expectedCycleNumber: 1, extra: true }] }, cycleInput(id, id.toUpperCase()),
  ]) await assert.rejects(r.cycle(bad), { code: 'BATCH_INPUT_INVALID' })
  for (const action of ['accept', 'cycle']) {
    for (const bad of [{ nodeUuids: [id], extra: true }, { nodeUuids: [] }, { nodeUuids: [id, id.toUpperCase()] }]) {
      await assert.rejects(r.fleet.batchLocalPreflight(bad, action), { code: 'BATCH_INPUT_INVALID' })
    }
    const [row] = (await r.preflight(action, [unknown])).results
    assert.equal(row.eligible, false)
    assert.equal(row.cycleNumber, null)
    assert.equal(row.reasons[0].code, 'NODE_NOT_FOUND')
  }
  const [absent, known] = (await r.accept(acceptInput(unknown, id.toUpperCase()))).results
  assert.equal(absent.code, 'NODE_NOT_FOUND')
  assert.deepEqual(known, { nodeUuid: id, ok: true })
})

async function apiFixture(t, options = {}) {
  const r = fixture(t, { count: 2, ...options })
  const csrf = 'synthetic-csrf', auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchAccept: true, batchCycle: true, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, body, { headers = {}, method = 'POST', raw = false } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'synthetic', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call }
}

for (const [batchDeploy, batchAccept, batchCycle] of [[false, true, true], [true, false, true], [true, true, false], [true, false, false]]) {
  test(`HTTP gates ${batchDeploy}/${batchAccept}/${batchCycle}`, async t => {
    const r = await apiFixture(t, { batchDeploy, batchAccept, batchCycle })
    for (const [action, enabled] of [['accept', batchAccept], ['cycle', batchCycle]]) {
      const capability = action === 'accept' ? 'batchAccept' : 'batchCycle'
      assert.equal(r.fleet.state(r.ids[0]).capabilities[capability], batchDeploy && enabled)
      for (const suffix of ['', '/preflight']) {
        const res = await r.call('batch/' + action + suffix, {})
        assert.equal(res.status, batchDeploy && enabled ? 400 : 404)
      }
    }
    assert.deepEqual(r.calls, [])
  })
}

test('HTTP routes apply security gates, mask unexpected errors and return partial success as HTTP 200', async t => {
  const r = await apiFixture(t), [id, other] = r.ids
  const inputs = [['batch/accept', acceptInput(id, other)], ['batch/accept/preflight', { nodeUuids: [id] }],
    ['batch/cycle', cycleInput(id, other)], ['batch/cycle/preflight', { nodeUuids: [id] }]]
  for (const [route, body] of inputs) {
    for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': 'wrong' }, 403],
      [{ Host: 'synthetic.invalid' }, 403], [{ Origin: 'https://synthetic.invalid' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
      assert.equal((await r.call(route, body, { headers })).status, status)
    }
    assert.equal((await r.call(route, '{', { raw: true })).status, 400)
    assert.equal((await r.call(route, ' '.repeat(12_001), { raw: true })).status, 413)
    assert.equal((await r.call(route, undefined, { method: 'GET' })).status, 404)
  }
  for (const path of ['batch/accept/', 'batch/cycle/plans', 'batch/ACCEPT']) assert.equal((await r.call(path, {})).status, 404)
  const preflight = await r.call('batch/accept/preflight', { nodeUuids: r.ids })
  assert.equal(preflight.status, 200)
  assert.deepEqual(preflight.body.results.map(item => item.eligible), [true, true])
  t.mock.method(r.node(1), 'accept', () => { throw Object.assign(new Error('SYN_PRIVATE_MEMBER'), { status: 500 }) })
  const accepted = await r.call('batch/accept', acceptInput(id, other))
  assert.equal(accepted.status, 200)
  assert.deepEqual(accepted.body.results.map(item => [item.ok, item.code]), [[true, undefined], [false, 'BATCH_LOCAL_FAILED']])
  assert.doesNotMatch(JSON.stringify(accepted.body), /SYN_PRIVATE_MEMBER/)
  record(r.node(), 'recycle')
  const advanced = await r.call('batch/cycle', cycleInput(id, other))
  assert.equal(advanced.status, 200)
  assert.deepEqual(advanced.body.results.map(item => [item.ok, item.code]), [[true, undefined], [false, 'CYCLE_NOT_READY']])
  t.mock.method(r.fleet, 'batchLocalPreflight', () => { throw new Error('SYN_PRIVATE_HANDLER') })
  const masked = await r.call('batch/cycle/preflight', { nodeUuids: r.ids })
  assert.equal(masked.status, 500)
  assert.doesNotMatch(JSON.stringify(masked.body), /SYN_PRIVATE_HANDLER/)
})
