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
import { BatchChain } from '../server/batch-chain.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { batchDigest } from '../server/batch-core.mjs'

const operator = 'synthetic-operator'
const featureFlags = { batchDeploy: true, batchReady: true, batchIp: true, batchReadyWithIp: true, batchDispatch: true }
const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, idempotencyKey: randomUUID(), ...(plan.releaseNetworkRequired ? { releaseNetwork: true } : {}) })

class FakeOpenStack {
  snapshots = new Map()
  ports = new Map()
  errors = new Map()
  receipts = new Map()
  occupied = new Set()
  gates = new Map()
  calls = []

  snapshot(id) { return { ...structuredClone(this.snapshots.get(id)), checkedAt: new Date().toISOString() } }

  bridge(profile) {
    const id = profile.nodeUuid
    return { profile, invoke: async (action, payload) => {
      this.calls.push({ id, action, payload, ip: profile.ip })
      const current = this.snapshots.get(id)
      if (action === 'snapshot') return { ok: true, snapshot: this.snapshot(id) }
      if (action === 'ip-preview') {
        const newIp = payload.newIp ?? profile.ip, vif = current.vifs[0]?.ID ?? null
        if (this.occupied.has(newIp)) return { ok: false, reason: 'IP_IN_USE_BY_PORT' }
        return { ok: true, observation: { nodeUuid: id, oldIp: profile.ip, newIp, state: current.node.provision_state,
          networkAttached: !!vif, oldVif: vif, releaseNetwork: !!vif && newIp !== profile.ip,
          subnetCidr: '10.82.0.0/24', gatewayIp: '10.82.0.1',
          allocationPools: [{ start: '10.82.0.10', end: '10.82.0.200' }], physicalPortId: id } }
      }
      if (action === 'set_ip') {
        const fault = this.errors.get(id)
        await this.gates.get(id)?.promise
        if (fault === 'failed') return { ok: false, jobStatus: 'failed', reason: 'IP_OLD_PORT_IDENTITY_CHANGED' }
        const { expected, jobId } = payload
        assert.equal(payload.exclusiveWindow, true)
        assert.equal(expected.oldIp, profile.ip)
        assert.equal(payload.releaseNetwork, Boolean(current.vifs.length))
        for (const port of current.vifs) this.ports.delete(port.ID)
        current.vifs = []
        current.node.provision_state = 'manageable'
        const receipt = { ok: true, jobId, expected, nodeUuid: id, ip: expected.newIp }
        this.receipts.set(jobId, receipt)
        if (fault === 'unknown') throw new Error('SYN_TRANSPORT_DISCONNECTED')
        return receipt
      }
      if (action === 'ip-receipt') return this.receipts.get(payload.jobId)
      if (action === 'ready') {
        const port = { ID: randomUUID() }
        current.vifs = [port]
        current.node.provision_state = 'available'
        this.ports.set(port.ID, { nodeUuid: id, ip: profile.ip })
        return { ok: true, result: { snapshot: this.snapshot(id), vif: port.ID } }
      }
      throw new Error('Unexpected synthetic action ' + action)
    } }
  }
}

async function until(action, tick = () => {}) {
  for (let i = 0; i < 300; i++) {
    tick()
    const result = action()
    if (result) return result
    await delay(5)
  }
  assert.fail('Batch did not reach the expected durable state')
}

function fixture(t, { count = 3, options = {} } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t99-'))
  const cloud = new FakeOpenStack(), ids = Array.from({ length: count }, () => randomUUID())
  let root, fleet, now = Date.now
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  function open() {
    root = new Store(join(folder, 'demo.sqlite'))
    const legacy = new Controller({ store: root, profile: template, bridge: cloud.bridge(template),
      machine: { disks: [], gpus: [] }, assets: [], hardwareEnabled: true })
    const old = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try { fleet = new Fleet({ legacy, folder, bridgeFactory: profile => cloud.bridge(profile), hardwareEnabled: true, ...featureFlags, ...options }) }
    finally {
      if (old === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = old
    }
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 60_000, now: () => now() })
    const recovered = Boolean(fleet.readyIpChain?.timer)
    fleet.readyIpChain?.stop()
    fleet.readyIpChain = new BatchChain(fleet, { pollMs: 60_000, now: () => now() })
    return recovered
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  const node = i => fleet.node(ids[i])
  const rows = ids.map((nodeUuid, i) => {
    const nodeName = 'synthetic-ready-ip-' + i, ip = '10.82.0.' + (20 + i)
    const profile = { nodeUuid, nodeName, ip, registeredNode: true, inventoryOnly: false, approvedImages: [],
      mac: '02:00:00:82:00:0' + i, network: 'syn-network', subnet: 'syn-subnet', project: 'syn-project',
      disks: [{ wwn: 'synthetic-wwn-' + i, serial: 'SYN-' + i, model: 'Synthetic NVMe', transport: 'nvme', size_bytes: 1e12 }],
      storageApproval: { diskCount: 1, reportSha256: 'a'.repeat(64) } }
    const row = { profile, displayName: nodeName }
    const vifs = i === 1 ? [{ ID: randomUUID() }] : []
    if (vifs.length) cloud.ports.set(vifs[0].ID, { nodeUuid, ip })
    cloud.snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: vifs.length ? 'available' : 'manageable',
      power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs })
    fleet.attach(row)
    const c = node(i), snapshot = cloud.snapshot(nodeUuid)
    c.store.set('snapshot', snapshot); c.connected = true; c.checkedAt = snapshot.checkedAt
    c.store.set('inventory', { report_sha256: 'b'.repeat(64), report: {
      node_uuid: nodeUuid, run_id: randomUUID(), captured_at: new Date().toISOString(),
      cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 4 }, memory: { total_bytes: 16 * 1024 ** 3 },
      system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
      disks: { devices: profile.disks }, coverage: { disks: 'complete' },
    } })
    for (const action of ['prepare', 'inspect', 'erase', ...(i === 1 ? ['ready'] : [])]) record(c, action)
    return row
  })
  root.set('registeredNodes', rows)
  const input = { members: ids.slice(0, 3).map((nodeUuid, i) => ({ nodeUuid, ...(i < 2 ? { ip: '10.82.0.' + (51 + i) } : {}) })), concurrency: 2 }
  t.after(async () => {
    fleet.readyIpChain.stop()
    fleet.dispatcher.stop()
    for (const gate of cloud.gates.values()) gate.resolve()
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => [...fleet.controllers.values()].every(c => !c.refreshPromise && c.timers.size === 0))
    close()
    rmSync(folder, { recursive: true })
  })
  function expire(i) {
    const c = node(i), inventory = c.store.get('inventory')
    inventory.report.captured_at = '2000-01-01T00:00:00.000Z'
    c.store.set('inventory', inventory)
  }
  function writes(action) { return cloud.calls.filter(call => call.action === action) }
  const chain = () => fleet.batchChain()
  async function make(request = input) {
    const result = await chain().plan(request, operator)
    assert.equal(result.eligible, true, JSON.stringify(result.nodes))
    return result.plan
  }
  const state = id => chain().get(id)
  const tick = () => fleet.dispatcher.tick()
  async function finish(batchId) {
    return until(() => {
      const batch = fleet.batchGet(batchId)
      return ['completed', 'partial', 'cancelled', 'needs_reconciliation'].includes(batch.status) ? batch : null
    }, tick)
  }
  return { cloud, ids, node, input, chain, make, state, tick, finish, expire, writes,
    get fleet() { return fleet }, get db() { return fleet.batchDatabase().db },
    jump(ms) { const date = Date.now() + ms; now = () => date }, restart() { close(); return open() },
    async begin(plan) { return (await chain().confirm(consent(plan), operator, { dispatch: true })).chainId } }
}

function record(c, action) {
  const id = randomUUID(), planId = randomUUID()
  c.store.plan({ id: planId, action, cycleNumber: c.store.cycleNumber() })
  c.store.begin({ id, planId, action, title: action, idem: randomUUID() })
  c.store.status(id, 'completed')
}

test('changed IPs with and without old network plus an unchanged node become available in a single chain', async t => {
  const r = fixture(t), [first, attached, unchanged] = r.ids
  assert.equal(r.fleet.batchPreflight({ nodeUuids: [attached] }, 'ready').eligible, false)
  const pre = await r.chain().preflight({ members: r.input.members })
  assert.equal(pre.eligible, true)
  assert.deepEqual(pre.nodes.map(row => [row.nodeUuid, row.changesIp, row.ip.networkAttached, row.ready.eligible]),
    [[first, true, false, true], [attached, true, true, true], [unchanged, false, false, true]])
  const oldPort = [...r.cloud.ports.keys()][0], plan = await r.make(), id = await r.begin(plan)
  assert.equal(r.state(id).phase, 'ip_running')
  assert.deepEqual(plan.ipMembers.map(row => row.nodeUuid), [first, attached])
  assert.equal(plan.confirmation, 'READY-IP 3')
  assert.equal(plan.releaseNetworkRequired, true)
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'ip_done')
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'ready_running')
  const readyId = r.state(id).readyBatchId
  await r.finish(readyId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'completed')
  assert.deepEqual(r.writes('set_ip').map(row => row.id).sort(), [first, attached].sort())
  assert.deepEqual(r.writes('ready').map(row => [row.id, row.ip]).sort(), [[first, '10.82.0.51'], [attached, '10.82.0.52'], [unchanged, '10.82.0.22']].sort())
  assert.equal(r.cloud.ports.has(oldPort), false)
  assert.deepEqual([...r.cloud.ports.values()].map(port => port.ip).sort(), ['10.82.0.22', '10.82.0.51', '10.82.0.52'])
  assert.deepEqual(r.state(id).members.map(row => row.readyStatus), ['succeeded', 'succeeded', 'succeeded'])
  assert.equal(r.fleet.batchList().batches.length, 2)
})

for (const failure of ['failed', 'blocked']) {
  test('a known first-stage ' + failure + ' excludes only the affected member', async t => {
    const r = fixture(t), [first] = r.ids, id = await r.begin(await r.make())
    if (failure === 'failed') r.cloud.errors.set(first, failure)
    else r.cloud.occupied.add(r.input.members[0].ip)
    await r.finish(r.state(id).ipBatchId)
    await r.chain().advance()
    await r.chain().advance()
    assert.equal(r.state(id).members[0].ipStatus, failure)
    assert.ok(r.state(id).members[0].exclusion.code)
    const readyId = r.state(id).readyBatchId
    assert.deepEqual(r.state(id).ready.members.map(row => row.nodeUuid), r.ids.slice(1))
    await r.finish(readyId)
    await r.chain().advance()
    assert.equal(r.state(id).phase, 'partial')
  })
}

test('unknown is durably latched before receipt reconciliation, even if the chain has not been polled', async t => {
  const r = fixture(t), id = await r.begin(await r.make()), firstId = r.state(id).ipBatchId
  r.cloud.errors.set(r.ids[0], 'unknown')
  const stopped = await r.finish(firstId)
  assert.equal(stopped.status, 'needs_reconciliation')
  assert.equal(r.state(id).phase, 'stopped')
  assert.equal(r.state(id).reason, 'IP_REQUIRES_RECONCILIATION')
  assert.equal((await r.fleet.batchReconcile(firstId)).status, 'completed')
  await r.chain().advance()
  r.restart()
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'stopped')
  assert.equal(r.state(id).readyBatchId, null)
  assert.equal(r.writes('ip-receipt').length, 1)
  assert.equal(r.writes('ready').length, 0)
})

for (const all of [false, true]) {
  test('second-stage preflight excludes ' + (all ? 'all' : 'only the affected') + ' expired inventories', async t => {
    const r = fixture(t), id = await r.begin(await r.make())
    await r.finish(r.state(id).ipBatchId)
    await r.chain().advance()
    for (const i of all ? [0, 1, 2] : [0]) r.expire(i)
    await r.chain().advance()
    const state = r.state(id)
    assert.equal(state.members[0].exclusion.code, 'READY_STAGE_UNAVAILABLE')
    if (all) {
      assert.equal(state.readyBatchId, null)
      assert.equal(state.phase, 'partial')
      assert.equal(r.fleet.batchList().batches.length, 1)
    } else {
      assert.deepEqual(state.ready.members.map(row => row.nodeUuid), r.ids.slice(1))
      await r.finish(state.readyBatchId)
      await r.chain().advance()
      assert.equal(r.state(id).phase, 'partial')
    }
  })
}

test('restart and reentrant advancement allocate one ready batch and retain the original batch IDs', async t => {
  const r = fixture(t), id = await r.begin(await r.make())
  const ipBatchId = r.state(id).ipBatchId
  await r.finish(ipBatchId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'ip_done')
  assert.equal(r.restart(), true)
  const chain = r.chain()
  const pulse = chain.advance()
  assert.equal(chain.advance(), pulse)
  await pulse
  await chain.advance()
  const readyId = r.state(id).readyBatchId
  assert.equal(r.state(id).ipBatchId, ipBatchId)
  assert.equal(r.fleet.batchList().batches.filter(batch => batch.action === 'batch_ready').length, 1)
  await r.finish(readyId)
  await chain.advance()
  r.restart()
  await r.chain().advance()
  assert.equal(r.state(id).readyBatchId, readyId)
  assert.equal(r.state(id).phase, 'completed')
  assert.equal(r.writes('ready').length, 3)
})

test('the ready reservation and chain link roll back together when chain persistence fails', async t => {
  const r = fixture(t), id = await r.begin(await r.make())
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  r.db.exec("CREATE TEMP TRIGGER block_synthetic_link BEFORE UPDATE OF ready_batch_id ON batch_chains BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;")
  await assert.rejects(r.chain().advance(), /synthetic failure/)
  assert.equal(r.state(id).phase, 'ip_done')
  assert.equal(r.state(id).readyBatchId, null)
  assert.equal(r.fleet.batchList().batches.length, 1)
  assert.ok(r.ids.every(nodeUuid => !r.fleet.batchNodeReserved(nodeUuid)))
  r.db.exec('DROP TRIGGER block_synthetic_link')
  await r.chain().advance()
  await r.finish(r.state(id).readyBatchId)
  assert.equal(r.fleet.batchList().batches.length, 2)
})

test('the second stage cannot advance a changed durable scope', async t => {
  const r = fixture(t), id = await r.begin(await r.make())
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  const plan = r.chain().read(id).plan
  plan.readyMembers[0].expectedIp = '10.82.0.90'
  r.db.prepare('UPDATE batch_chains SET plan=? WHERE id=?').run(JSON.stringify(plan), id)
  await r.chain().advance()
  assert.equal(r.state(id).reason, 'BATCH_DIGEST_MISMATCH')
  assert.equal(r.state(id).readyBatchId, null)
  assert.deepEqual(r.writes('ready'), [])
})

test('restart after ready is confirmed but before dispatch starts the existing child only once', async t => {
  const r = fixture(t), id = await r.begin(await r.make())
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  t.mock.method(r.fleet.dispatcher, 'start', () => false)
  await r.chain().advance()
  const { readyBatchId, ready } = r.state(id)
  assert.equal(ready.status, 'confirmed')
  assert.equal(r.restart(), true)
  await r.chain().advance()
  assert.equal(r.state(id).readyBatchId, readyBatchId)
  await r.finish(readyBatchId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'completed')
  assert.equal(r.fleet.batchList().batches.length, 2)
  assert.equal(r.writes('ready').length, 3)
})

for (const route of ['chain', 'native IP']) {
  test('cancelling via ' + route + ' never starts the ready stage', async t => {
    const r = fixture(t), id = await r.begin(await r.make())
    const ipBatchId = r.state(id).ipBatchId
    if (route === 'chain') r.chain().cancel(id, {})
    else r.fleet.batchCancel(ipBatchId)
    await r.finish(ipBatchId)
    await r.chain().advance()
    assert.equal(r.state(id).phase, 'cancelled')
    assert.equal(r.state(id).readyBatchId, null)
    assert.equal(r.writes('ready').length, 0)
  })
}

test('cancel while set IP is in flight ends the chain even after the submitted write succeeds', async t => {
  const r = fixture(t), gate = Promise.withResolvers()
  r.cloud.gates.set(r.ids[0], gate)
  const plan = await r.make({ members: r.input.members, concurrency: 1 }), id = await r.begin(plan)
  await until(() => r.writes('set_ip').length === 1, r.tick)
  try { r.chain().cancel(id, {}) }
  finally { gate.resolve() }
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'cancelled')
  assert.equal(r.state(id).ip.members[0].status, 'succeeded')
  assert.equal(r.state(id).ip.members[1].status, 'cancelled')
  assert.equal(r.state(id).readyBatchId, null)
  assert.equal(r.writes('ready').length, 0)
})

test('an expired chain stops before ready and an independent dispatch delays rather than consumes the second stage', async t => {
  const r = fixture(t, { count: 4 }), id = await r.begin(await r.make())
  await r.finish(r.state(id).ipBatchId)
  await r.chain().advance()
  const other = r.fleet.batchPlan({ members: [{ nodeUuid: r.ids[3] }] }, operator, 'ready').plan
  const { batchId } = r.fleet.batchConfirm(consent(other), operator, { deploy: true, ready: true, dispatch: true })
  assert.equal(r.fleet.batchGet(batchId).status, 'dispatching')
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'ip_done')
  assert.equal(r.state(id).readyBatchId, null)
  await r.finish(batchId)
  r.jump(31 * 60_000)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'stopped')
  assert.equal(r.state(id).reason, 'CHAIN_EXPIRED')
  assert.equal(r.state(id).readyBatchId, null)
})

test('a ready child waiting for dispatch expires and releases its reservations', async t => {
  const r = fixture(t, { count: 1 }), [nodeUuid] = r.ids
  const id = await r.begin(await r.make({ members: [{ nodeUuid }] }))
  t.mock.method(r.fleet.dispatcher, 'start', () => false)
  await r.chain().advance()
  assert.equal(r.state(id).ready.status, 'confirmed')
  assert.equal(r.fleet.batchNodeReserved(nodeUuid), true)
  r.jump(31 * 60_000)
  await r.chain().advance()
  assert.equal(r.state(id).reason, 'CHAIN_EXPIRED')
  assert.equal(r.state(id).ready.status, 'cancelled')
  assert.equal(r.fleet.batchNodeReserved(nodeUuid), false)
  assert.equal(r.writes('ready').length, 0)
})

test('omitted, empty and unchanged IPs skip IP entirely and use native ready bindings', async t => {
  const r = fixture(t, { count: 1 }), [nodeUuid] = r.ids
  for (const members of [[{ nodeUuid }], [{ nodeUuid, ip: '' }], [{ nodeUuid, ip: '10.82.0.20' }]]) {
    const requested = { members, concurrency: 1 }
    const normal = r.fleet.batchPlan({ members: [{ nodeUuid }], concurrency: 1 }, operator, 'ready').plan
    const plan = await r.make(requested)
    assert.deepEqual(plan.ipMembers, [])
    const [{ expectedIp, profileIdentityHash, ...native }] = plan.readyMembers
    assert.deepEqual(native, normal.members[0])
    assert.equal(expectedIp, '10.82.0.20')
  }
  const plan = await r.make({ members: [{ nodeUuid }] })
  const value = consent(plan)
  await assert.rejects(r.chain().confirm({ ...value, releaseNetwork: true }, operator, { dispatch: true }), { code: 'BATCH_CONSENT_REQUIRED' })
  const id = await r.begin(plan)
  assert.equal(r.state(id).phase, 'ip_done')
  await r.chain().advance()
  assert.equal(r.state(id).ipBatchId, null)
  assert.equal(r.state(id).ready.action, 'batch_ready')
  await r.finish(r.state(id).readyBatchId)
  await r.chain().advance()
  assert.equal(r.state(id).phase, 'completed')
  assert.deepEqual(r.writes('ip-preview'), [])
  assert.deepEqual(r.writes('set_ip'), [])
  assert.equal(r.writes('ready').length, 1)
})

test('combination confirmation checks release consent, both kinds of drift and duplicate confirmations before submitting', async t => {
  const r = fixture(t), plan = await r.make()
  const confirm = value => r.chain().confirm(value, operator, { dispatch: true })
  const value = consent(plan)
  for (const change of [{ releaseNetwork: false }, { confirmation: 'READY 3' }, { exclusiveWindow: false }]) {
    await assert.rejects(confirm({ ...value, ...change }), { code: 'BATCH_CONSENT_REQUIRED' })
  }
  const { releaseNetwork, ...missing } = value
  await assert.rejects(confirm(missing), { code: 'BATCH_CONSENT_REQUIRED' })
  await assert.rejects(confirm({ ...value, digest: batchDigest('different') }), { code: 'BATCH_DIGEST_MISMATCH' })
  r.cloud.occupied.add(r.input.members[0].ip)
  await assert.rejects(confirm(value), { code: 'BATCH_PLAN_DRIFT' })
  r.cloud.occupied.clear()
  const inventory = r.node(2).store.get('inventory')
  r.expire(2)
  await assert.rejects(confirm(value), { code: 'BATCH_PLAN_DRIFT' })
  r.node(2).store.set('inventory', inventory)
  assert.deepEqual(await Promise.all([confirm(value), confirm(value)]), [{ chainId: plan.id }, { chainId: plan.id }])
  assert.equal(r.fleet.batchList().batches.length, 1)
  await assert.rejects(confirm({ ...value, confirmation: 'READY-IP 2' }), { code: 'BATCH_IDEMPOTENCY_CONFLICT' })
})

async function loopback(t, r, flags = {}) {
  const csrf = 'synthetic-csrf', auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, ...featureFlags, ...flags })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, body, { headers = {}, method = 'POST', raw = false } = {}) => new Promise((resolve, reject) => {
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

for (const flag of ['batchDeploy', 'batchIp', 'batchReady', 'batchReadyWithIp']) {
  test('HTTP ready-ip is disabled without ' + flag, async t => {
    const options = { [flag]: false }, r = fixture(t, { options }), call = await loopback(t, r, options)
    for (const route of ['preflight', 'plans', 'execute', randomUUID() + '/cancel']) {
      assert.equal((await call('batch/ready-ip/' + route, {})).status, 404)
    }
    assert.equal((await call('batch/ready-ip/' + randomUUID(), undefined, { method: 'GET' })).status, 404)
    assert.equal(r.fleet.state(r.ids[0]).capabilities.batchReadyWithIp, false)
  })
}

test('HTTP ready-ip routes enforce common security, return typed phases and mask faults', async t => {
  const r = fixture(t), call = await loopback(t, r), route = 'batch/ready-ip/'
  for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': 'wrong' }, 403],
    [{ Origin: 'https://synthetic.invalid' }, 403], [{ Host: 'synthetic.invalid' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
    assert.equal((await call(route + 'plans', r.input, { headers })).status, status)
  }
  assert.equal((await call(route + 'plans/', r.input)).status, 404)
  assert.equal((await call(route + 'preflight', '{', { raw: true })).status, 400)
  assert.equal((await call(route + 'preflight', ' '.repeat(12_001), { raw: true })).status, 413)
  assert.equal((await call(route + 'preflight', { nodeUuids: r.ids })).status, 200)
  const result = await call(route + 'plans', r.input)
  assert.equal(result.status, 200)
  const confirmed = await call(route + 'execute', consent(result.body.plan))
  assert.equal(confirmed.status, 202)
  const query = await call(route + confirmed.body.chainId, undefined, { method: 'GET' })
  assert.equal(query.status, 200)
  assert.equal(query.body.phase, 'ip_running')
  const cancelled = await call(route + confirmed.body.chainId + '/cancel', {})
  assert.equal(cancelled.body.phase, 'cancelled')
  t.mock.method(r.chain(), 'plan', () => { throw new Error('SYN_INTERNAL') })
  const masked = await call(route + 'plans', r.input)
  assert.equal(masked.status, 500)
  assert.doesNotMatch(JSON.stringify(masked.body), /SYN_INTERNAL/)
  assert.equal(r.writes('ready').length, 0)
})
