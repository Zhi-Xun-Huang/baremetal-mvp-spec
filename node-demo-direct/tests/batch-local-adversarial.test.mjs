import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'
import { MAX_BATCH_NODES } from '../server/batch-core.mjs'

const operator = 'synthetic-t98-operator'
const checks = { boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true }
const notes = 'Synthetic operator attestation'
const accept = ids => ({ ...checks, notes, attestedEach: true, members: ids.map(nodeUuid => ({ nodeUuid })) })
const cycle = (ids, expectedCycleNumber = 1) => ({ confirmed: true, members: ids.map(nodeUuid => ({ nodeUuid, expectedCycleNumber })) })

function record(c, action, status = 'completed') {
  const id = randomUUID(), planId = randomUUID()
  c.store.plan({ id: planId, action, nodeUuid: c.profile.nodeUuid, cycleNumber: c.store.cycleNumber() })
  c.store.begin({ id, planId, action, title: action, idem: randomUUID() })
  c.store.status(id, status)
  return id
}

function fixture(t, { count = 1, deployed = true, flags = {} } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t98-local-'))
  const root = new Store(join(folder, 'demo.sqlite'))
  const snapshots = new Map(), reads = new Map(), calls = [], gates = []
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  const observed = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date().toISOString() })
  const bridge = profile => ({ async invoke(action) {
    assert.equal(action, 'snapshot', 'Local actions must not invoke a destructive worker')
    const id = profile.nodeUuid
    calls.push(id)
    return await reads.get(id)?.() ?? { ok: true, snapshot: observed(id) }
  } })
  const legacy = new Controller({ store: root, profile: template, bridge: bridge(template), hardwareEnabled: true,
    machine: { disks: [], gpus: [] }, assets: [] })
  const previous = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  let fleet
  try {
    fleet = new Fleet({ legacy, folder, bridgeFactory: bridge, hardwareEnabled: true, batchDeploy: true,
      batchAccept: true, batchCycle: true, batchPrepare: true, ...flags })
  } finally {
    if (previous === undefined) delete process.env.AIDC_PILOT_NODE
    else process.env.AIDC_PILOT_NODE = previous
  }
  const ids = Array.from({ length: count }, (_, i) => {
    const nodeUuid = randomUUID(), nodeName = 'synthetic-local-' + i
    const profile = { nodeUuid, nodeName, registeredNode: true, inventoryOnly: false, approvedImages: [],
      storageApproval: { diskCount: 1, reportSha256: 'a'.repeat(64) },
      disks: [{ wwn: 'eui.synthetic-' + i, serial: 'SYN-' + i, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }],
      ip: '10.232.0.' + (20 + i), mac: '02:00:00:00:01:0' + i }
    fleet.attach({ profile, displayName: nodeName })
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: deployed ? 'active' : 'manageable',
      power_state: deployed ? 'power on' : 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [] })
    const c = fleet.node(nodeUuid), snapshot = observed(nodeUuid)
    c.store.set('snapshot', snapshot); c.checkedAt = snapshot.checkedAt; c.connected = true
    if (deployed) record(c, 'deploy')
    return nodeUuid
  })
  t.after(async () => {
    for (const gate of gates) gate.resolve()
    await Promise.allSettled([...fleet.controllers.values()].map(c => c.refreshPromise))
    fleet.shutdown(); fleet.closeChildren(); root.close()
    rmSync(folder, { recursive: true })
  })
  function snapshot(i, patch) {
    Object.assign(snapshots.get(ids[i]).node, patch)
    fleet.node(ids[i]).store.set('snapshot', observed(ids[i]))
  }
  function prepareReservation(i) {
    const plan = fleet.batchPlan({ members: [{ nodeUuid: ids[i] }] }, operator, 'prepare').plan
    assert.ok(plan)
    return { planId: plan.id, confirmation: plan.confirmation, digest: plan.digest, idempotencyKey: randomUUID(),
      exclusiveWindow: true, overwriteDisks: true }
  }
  function reserve(i, active = false, input = prepareReservation(i)) {
    const { batchId } = fleet.batchConfirm(input, operator, { deploy: true, prepare: true, dispatch: false })
    if (active) assert.equal(fleet.batchDatabase().start(batchId), true)
    return batchId
  }
  function holdRead(i) {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers()
    gates.push(gate)
    reads.set(ids[i], () => { entered.resolve(); return gate.promise })
    return { entered: entered.promise, release: gate.resolve }
  }
  const node = (i = 0) => fleet.node(ids[i])
  return { fleet, root, ids, calls, reads, node, snapshot, prepareReservation, reserve, holdRead,
    accept: (value = accept(ids)) => fleet.batchLocalExecute(value, 'accept'),
    cycle: (value = cycle(ids)) => fleet.batchLocalExecute(value, 'cycle'),
    preflight: (action, value = { nodeUuids: ids }) => fleet.batchLocalPreflight(value, action) }
}

for (const [label, setup, code] of [
  ['unprovisioned', r => { r.node().store.db.prepare("DELETE FROM jobs WHERE action='deploy'").run(); r.snapshot(0, { provision_state: 'manageable' }) }, 'ACCEPT_STAGE_UNAVAILABLE'],
  ['deployed record with non-active snapshot', r => r.snapshot(0, { provision_state: 'available' }), 'ACCEPT_STAGE_UNAVAILABLE'],
  ['already accepted', r => r.node().store.set('acceptance', { ...checks, notes: 'Old evidence', nodeUuid: r.ids[0] }), 'ALREADY_ACCEPTED'],
  ['inconsistent hold', r => r.node().store.set('customerHold', { corrupt: true }), 'CUSTOMER_HOLD'],
  ['administrative operation', r => { r.fleet.claimed = true }, 'ADMINISTRATIVE_PENDING'],
  ['in-flight execution intent', r => r.fleet.executingNodes.add(r.ids[0]), 'JOB_IN_PROGRESS'],
  ['running work', r => record(r.node(), 'power', 'running'), 'ACCEPT_STAGE_UNAVAILABLE'],
  ['unknown work', r => record(r.node(), 'power', 'unknown'), 'ACCEPT_STAGE_UNAVAILABLE'],
  ['active batch', r => r.reserve(0, true), 'BATCH_IN_PROGRESS'],
]) {
  test('local batch accept enforces the single-node rejection for ' + label, async t => {
    const r = fixture(t)
    setup(r)
    const before = r.node().store.get('acceptance')
    const row = (await r.preflight('accept')).results[0]
    const result = (await r.accept()).results[0]
    assert.equal(result.ok, false)
    assert.equal(result.code, code)
    assert.equal(row.eligible, false)
    assert.deepEqual(row.reasons, [{ code, message: result.message }])
    await assert.rejects(r.fleet.forNode(r.ids[0]).accept({ ...checks, notes }), { message: result.message })
    assert.deepEqual(r.node().store.get('acceptance'), before)
  })
}

test('a confirmed idle reservation blocks accept and cycle while another node can advance', async t => {
  const r = fixture(t, { count: 2 }), [reserved, free] = r.ids
  r.reserve(0)
  assert.deepEqual((await r.accept()).results.map(item => [item.nodeUuid, item.ok, item.code]),
    [[reserved, false, 'BATCH_NODE_RESERVED'], [free, true, undefined]])
  assert.deepEqual(r.calls, [free])
  record(r.node(), 'recycle')
  const freeJob = record(r.node(1), 'recycle')
  const previous = r.node(1).store.get('acceptance')
  assert.deepEqual((await r.cycle()).results.map(item => [item.nodeUuid, item.ok, item.code]),
    [[reserved, false, 'BATCH_NODE_RESERVED'], [free, true, undefined]])
  assert.equal(r.node().store.cycleNumber(), 1)
  assert.equal(r.node(1).store.cycleNumber(), 2)
  assert.equal(r.node(1).store.get('cycleArchives')[0].recycleJobId, freeJob)
  assert.deepEqual(r.node(1).store.get('cycleArchives')[0].acceptance, previous)
})

for (const [kind, code] of [['node reservation', 'BATCH_NODE_RESERVED'], ['active batch', 'BATCH_IN_PROGRESS'],
  ['administrative work', 'ADMINISTRATIVE_PENDING']]) {
  test('batch accept respects ' + kind + ' established during the controller refresh', async t => {
    const r = fixture(t), pause = r.holdRead(0)
    const reservation = kind !== 'administrative work' ? r.prepareReservation(0) : null
    const pending = r.accept()
    await Promise.race([pause.entered, pending.then(() => assert.fail('Expected a pending snapshot'))])
    try {
      if (reservation) {
        r.reserve(0, kind === 'active batch', reservation)
        assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
      } else r.fleet.claimed = true
    } finally { pause.release() }
    const [row] = (await pending).results
    assert.equal(row.ok, false, 'Acceptance may not commit across a newly acquired fence')
    assert.equal(row.code, code)
    assert.equal(r.node().store.get('acceptance'), null)
  })
}

test('an inconsistent durable hold introduced during the final snapshot is reflected in the accept stage', async t => {
  const r = fixture(t), pause = r.holdRead(0), pending = r.accept()
  await Promise.race([pause.entered, pending.then(() => assert.fail('Expected a pending snapshot'))])
  try { r.node().store.set('customerHold', { corrupt: true }) }
  finally { pause.release() }
  const [row] = (await pending).results
  assert.equal(row.ok, false)
  assert.equal(row.message, '保留紀錄不一致，請核對')
  assert.equal(r.node().store.get('acceptance'), null)
})

test('batch accept does not apply old attestations to a later member that entered another cycle', async t => {
  const r = fixture(t, { count: 2 }), pause = r.holdRead(0)
  const pending = r.accept()
  await Promise.race([pause.entered, pending.then(() => assert.fail('Expected the first member to pause'))])
  try {
    const next = r.node(1)
    record(next, 'recycle')
    next.startCycle({ expectedCycleNumber: 1, confirmed: true })
    record(next, 'deploy')
    assert.equal(next.store.cycleNumber(), 2)
  } finally { pause.release() }
  const { results } = await pending
  assert.deepEqual(results.map(row => [row.nodeUuid, row.ok]), [[r.ids[0], true], [r.ids[1], false]])
  assert.equal(results[1].code, 'CYCLE_CHANGED')
  assert.equal(r.node(1).store.get('acceptance'), null)
})

test('batch accept cannot attest RAID1 without RAID consent when storage mode changes in its last read', async t => {
  const r = fixture(t), pause = r.holdRead(0), pending = r.accept()
  await Promise.race([pause.entered, pending.then(() => assert.fail('Expected the final snapshot to pause'))])
  try { r.node().store.set('storageMode', 'raid1') }
  finally { pause.release() }
  assert.equal((await pending).results[0].code, 'BATCH_ACCEPT_RAID_REQUIRED')
  assert.equal(r.node().store.get('acceptance'), null)
})

test('single-node acceptance also rejects missing RAID consent after the refresh', async t => {
  const r = fixture(t), pause = r.holdRead(0)
  const pending = r.fleet.forNode(r.ids[0]).accept({ ...checks, notes })
  const rejection = assert.rejects(pending, /請確認 OS RAID 成員/)
  await pause.entered
  try { r.node().store.set('storageMode', 'raid1') }
  finally { pause.release() }
  await rejection
  assert.equal(r.node().store.get('acceptance'), null)
})

test('batch acceptance rejects a foreign live node after admission', async t => {
  const r = fixture(t, { count: 2 }), pause = r.holdRead(0), pending = r.accept(accept([r.ids[0]]))
  await pause.entered
  pause.release({ ok: true, snapshot: r.node(1).store.get('snapshot') })
  assert.equal((await pending).results[0].code, 'SNAPSHOT_IDENTITY_MISMATCH')
  for (let i = 0; i < 2; i++) assert.equal(r.node(i).store.get('acceptance'), null)
})

test('five literal checks, attestedEach, member schema, and note boundaries are enforced before any writes', async t => {
  const r = fixture(t, { count: 2 }), [nodeUuid] = r.ids, input = accept(r.ids)
  const invalid = []
  for (const key of [...Object.keys(checks), 'attestedEach']) {
    for (const value of [false, 'true', null]) invalid.push({ ...input, [key]: value })
    const omitted = { ...input }
    delete omitted[key]
    invalid.push(omitted)
  }
  for (const change of [{ extra: true }, { notes: '  ab  ' }, { notes: 123 }, { notes: 'x'.repeat(2000) },
    { notes: 'x'.repeat(2001) }, { members: [] }, { members: [{ nodeUuid, attestedEach: true }] },
    { members: Array.from({ length: MAX_BATCH_NODES + 1 }, () => ({ nodeUuid: randomUUID() })) },
    { members: [{ nodeUuid }, { nodeUuid: nodeUuid.toUpperCase() }] },
  ]) invalid.push({ ...input, ...change })
  for (const body of invalid) await assert.rejects(r.accept(body), { status: 400, code: 'BATCH_INPUT_INVALID' })
  assert.deepEqual(r.calls, [])
  assert.equal(r.node().store.get('acceptance'), null)
  const suffix = '（批次驗收，共 2 台）'
  await assert.rejects(r.accept({ ...input, notes: '漢'.repeat(2001 - suffix.length) }), { code: 'BATCH_INPUT_INVALID' })
  const result = await r.accept({ ...input, notes: '漢'.repeat(2000 - suffix.length) })
  assert.deepEqual(result.results.map(item => item.ok), [true, true])
  assert.equal(r.node().store.get('acceptance').notes.length, 2000)
  assert.equal(r.node(1).store.get('acceptance').notes.endsWith(suffix), true)
})

test('a mixed batch requires literal RAID consent even for a selected RAID member that is ineligible', async t => {
  const r = fixture(t, { count: 2 })
  r.node(1).store.set('storageMode', 'raid1')
  r.snapshot(1, { provision_state: 'available' })
  await assert.rejects(r.accept(), { status: 400, code: 'BATCH_ACCEPT_RAID_REQUIRED' })
  for (const raid of [false, null, 'true']) await assert.rejects(r.accept({ ...accept(r.ids), raid }), { status: 400, code: 'BATCH_INPUT_INVALID' })
  assert.deepEqual(r.calls, [])
  r.snapshot(1, { provision_state: 'active' })
  const result = await r.accept({ ...accept(r.ids), raid: true })
  assert.deepEqual(result.results.map(row => row.ok), [true, true])
  assert.equal(Object.hasOwn(r.node().store.get('acceptance'), 'raid'), false)
  assert.equal(r.node(1).store.get('acceptance').raid, true)
})

test('a later member that becomes RAID1 before admission does not consume direct-only consent', async t => {
  const r = fixture(t, { count: 2 }), pause = r.holdRead(0), pending = r.accept()
  await Promise.race([pause.entered, pending.then(() => assert.fail('Expected the first member to pause'))])
  try { r.node(1).store.set('storageMode', 'raid1') }
  finally { pause.release() }
  const { results } = await pending
  assert.deepEqual(results.map(row => [row.ok, row.code]), [[true, undefined], [false, 'BATCH_ACCEPT_RAID_REQUIRED']])
  assert.equal(r.node(1).store.get('acceptance'), null)
  assert.deepEqual(r.calls, [r.ids[0]])
})

test('refresh faults and per-member cycle drift preserve result ordering and only write the requested eligible rows', async t => {
  const r = fixture(t, { count: 4 }), [first, second, third, fourth] = r.ids
  t.mock.method(r.node(1), 'refresh', () => { throw new Error('SYN_INTERNAL_REFRESH') })
  r.reads.set(third, () => r.node(2).store.set('cycleNumber', 2))
  const payload = accept([third.toUpperCase(), fourth, second, first])
  const { results } = await r.accept(payload)
  assert.deepEqual(results.map(row => [row.nodeUuid, row.ok, row.code]), [
    [third, false, 'CYCLE_CHANGED'], [fourth, true, undefined],
    [second, false, 'BATCH_LOCAL_FAILED'], [first, true, undefined],
  ])
  assert.doesNotMatch(JSON.stringify(results), /SYN_INTERNAL_REFRESH/)
  assert.deepEqual(r.calls, [third, fourth, first])
  for (const i of [0, 3]) assert.equal(r.node(i).store.get('acceptance').nodeUuid, r.ids[i])
  for (const i of [1, 2]) assert.equal(r.node(i).store.get('acceptance'), null)
  const saved = r.node().store.get('acceptance')
  assert.equal((await r.accept({ ...accept([first]), notes: 'Replacement should not be saved' })).results[0].code, 'ALREADY_ACCEPTED')
  assert.deepEqual(r.node().store.get('acceptance'), saved)
})

test('simultaneous local acceptance requests for the same member record a single attestation', async t => {
  const r = fixture(t), pause = r.holdRead(0)
  const first = r.accept(), second = r.accept({ ...accept(r.ids), notes: 'Concurrent synthetic notes' })
  await Promise.race([pause.entered, first.then(() => assert.fail('Expected the first member to pause'))])
  pause.release()
  const outcomes = (await Promise.all([first, second])).map(reply => reply.results[0])
  assert.deepEqual(outcomes.map(row => [row.ok, row.code]), [[true, undefined], [false, 'ALREADY_ACCEPTED']])
  assert.equal(r.node().store.get('acceptance').notes, notes + '（批次驗收，共 1 台）')
  assert.deepEqual(r.calls, [r.ids[0]])
})

test('a member lookup that drifted to another controller cannot write the other machine', async t => {
  const r = fixture(t, { count: 3 }), pause = r.holdRead(0)
  const pending = r.accept(accept(r.ids.slice(0, 2)))
  await Promise.race([pause.entered, pending.then(() => assert.fail('Expected the first member to pause'))])
  const original = r.node(1)
  try {
    r.fleet.controllers.set(r.ids[1], r.node(2))
    pause.release()
    const { results } = await pending
    assert.deepEqual(results.map(row => [row.nodeUuid, row.ok, row.code]),
      [[r.ids[0], true, undefined], [r.ids[1], false, 'NODE_NOT_FOUND']])
    assert.equal(original.store.get('acceptance'), null)
    assert.equal(r.node(2).store.get('acceptance'), null)
  } finally {
    pause.release()
    r.fleet.controllers.set(r.ids[1], original)
  }
})

test('cycle requests reject incorrect generations and serialize concurrent advancement with one archive', async t => {
  const r = fixture(t, { count: 2 }), [completed, undeployed] = r.ids
  const previous = { ...checks, notes, nodeUuid: completed, source: 'operator-attestation' }
  const job = record(r.node(), 'recycle')
  r.node().store.set('acceptance', previous)
  for (const number of [0, 2, Number.MAX_SAFE_INTEGER]) {
    const [row] = (await r.cycle(cycle([completed], number))).results
    assert.equal(row.code, 'CYCLE_CHANGED')
    await assert.rejects(r.fleet.forNode(completed).startCycle({ expectedCycleNumber: number, confirmed: true }), { message: row.message })
  }
  for (const number of [1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(r.cycle(cycle([completed], number)), { status: 400, code: 'BATCH_INPUT_INVALID' })
  }
  const [first, second] = await Promise.all([r.cycle(), r.cycle(cycle([completed]))])
  assert.deepEqual(first.results.map(row => [row.nodeUuid, row.ok, row.code]),
    [[completed, true, undefined], [undeployed, false, 'CYCLE_NOT_READY']])
  assert.equal(second.results[0].code, 'CYCLE_CHANGED')
  assert.equal(r.node().store.cycleNumber(), 2)
  assert.equal(r.node(1).store.cycleNumber(), 1)
  const archives = r.node().store.get('cycleArchives')
  assert.equal(archives.length, 1)
  assert.deepEqual([archives[0].number, archives[0].recycleJobId, archives[0].acceptance], [1, job, previous])
  assert.equal(r.node().store.getJob(job).cycle_number, 1)
  assert.equal(r.node().store.get('acceptance'), null)
  assert.deepEqual(r.calls, [])
})

for (const [label, setup, code] of [
  ['inconsistent hold', r => r.node().store.set('customerHold', { corrupt: true }), 'CUSTOMER_HOLD'],
  ['unclosed burnin', r => r.node().store.set('burninOpen', { origin: 'available' }), 'BURNIN_OPEN'],
  ['administrative work', r => { r.fleet.claimed = true }, 'ADMINISTRATIVE_PENDING'],
  ['running job', r => record(r.node(), 'power', 'running'), 'CYCLE_NOT_READY'],
  ['unknown job', r => record(r.node(), 'power', 'unknown'), 'CYCLE_NOT_READY'],
  ['active batch', r => r.reserve(0, true), 'BATCH_IN_PROGRESS'],
]) {
  test('batch cycle and single-node admission agree for ' + label, async t => {
    const r = fixture(t)
    record(r.node(), 'recycle')
    setup(r)
    const [preview] = (await r.preflight('cycle')).results
    const [row] = (await r.cycle()).results
    assert.equal(row.code, code)
    assert.deepEqual(preview.reasons, [{ code, message: row.message }])
    await assert.rejects(r.fleet.forNode(r.ids[0]).startCycle({ expectedCycleNumber: 1, confirmed: true }), { message: row.message })
    assert.equal(r.node().store.cycleNumber(), 1)
    assert.deepEqual(r.calls, [])
  })
}

async function http(t, r, options = {}) {
  const csrf = 'synthetic-t98-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchAccept: true, batchCycle: true, ...options })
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

for (const path of ['batch/accept/preflight', 'batch/cycle/preflight', 'batch/accept', 'batch/cycle']) {
  test('local HTTP ' + path + ' enforces the common security and masking rules', async t => {
    const r = fixture(t), call = await http(t, r)
    const preflight = path.endsWith('/preflight')
    const payload = preflight ? { nodeUuids: r.ids } : path.endsWith('/accept') ? accept(r.ids) : cycle(r.ids)
    for (const [headers, status] of [[{ Cookie: '' }, 401], [{ Origin: 'https://synthetic.invalid' }, 403],
      [{ Host: 'synthetic.invalid' }, 403], [{ 'X-Demo-CSRF': 'wrong' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
      assert.equal((await call(path, payload, { headers })).status, status)
    }
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await call(path, undefined, { method })).status, 404)
    assert.equal((await call(path, ' '.repeat(12_001), { raw: true })).status, 413)
    assert.equal((await call(path, 'null', { raw: true })).status, 400)
    assert.equal((await call(path + '/', payload)).status, 404)
    const fake = 'SYN_PRIVATE_ROUTE_DETAIL'
    t.mock.method(r.fleet, preflight ? 'batchLocalPreflight' : 'batchLocalExecute', () => { throw new Error(fake) })
    const failure = await call(path, payload)
    assert.equal(failure.status, 500)
    assert.equal(failure.body.code, 'BATCH_LOCAL_FAILED')
    assert.doesNotMatch(JSON.stringify(failure.body), new RegExp(fake))
    assert.deepEqual(r.calls, [])
  })
}

for (const [batchDeploy, batchAccept, batchCycle] of [[false, true, true], [true, false, true], [true, true, false]]) {
  test('local HTTP gates are independent for ' + [batchDeploy, batchAccept, batchCycle].join('/'), async t => {
    const flags = { batchDeploy, batchAccept, batchCycle }, r = fixture(t, { flags }), call = await http(t, r, flags)
    for (const [action, gate] of [['accept', batchAccept], ['cycle', batchCycle]]) {
      const enabled = batchDeploy && gate
      for (const suffix of ['', '/preflight']) assert.equal((await call('batch/' + action + suffix, {})).status, enabled ? 400 : 404)
      const state = r.fleet.state(r.ids[0])
      assert.equal(state.capabilities[action === 'accept' ? 'batchAccept' : 'batchCycle'], enabled)
    }
    assert.deepEqual(r.calls, [])
  })
}
