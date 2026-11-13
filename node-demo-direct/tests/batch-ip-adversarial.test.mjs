import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { needsNetworkPreparation, PARTIAL_IP_RELEASE, PARTIAL_IP_RELEASE_MESSAGE } from '../server/batch-ip.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { Controller } from '../server/controller.mjs'
import { stagesFor } from '../server/domain.mjs'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'
import { Store } from '../server/store.mjs'

const operator = 't87-operator'
const flags = { deploy: true, ip: true, ready: true, dispatch: false }
const consent = (plan, extra = {}) => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, idempotencyKey: randomUUID(), ...extra })

async function until(predicate) {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Synthetic batch did not reach the expected boundary')
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-t87-'))
  const image = { id: randomUUID(), name: 'T87 Synthetic OS', sha512: 'a'.repeat(128) }
  const rows = Array.from({ length: 3 }, (_, i) => {
    const name = 't87-node-' + i
    return { displayName: name, profile: { nodeUuid: randomUUID(), nodeName: name, ip: '10.87.0.' + (15 + i),
      mac: '02:00:00:87:00:0' + i, registeredNode: true, inventoryOnly: false,
      bmcAddress: 'https://192.0.2.' + (10 + i), redfishSystemId: '/redfish/v1/Systems/Synthetic',
      network: 'synthetic-network', subnet: 'synthetic-subnet', project: 'synthetic-project',
      storageApproval: { runId: randomUUID() }, approvedImages: [image],
      disks: [{ wwn: 'eui.synthetic' + i, serial: 'T87-' + i, model: 'T87 disk', transport: 'nvme', size_bytes: 1e12 }] } }
  })
  const ids = rows.map(row => row.profile.nodeUuid)
  const live = rows.map(({ profile }) => ({ node: { uuid: profile.nodeUuid, name: profile.nodeName,
    provision_state: 'manageable', power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [] }))
  const calls = [], outcomes = new Map(), receipts = new Map(), gate = new Map()
  const snapshot = i => ({ ...structuredClone(live[i]), checkedAt: new Date().toISOString() })
  function bridge(profile) {
    const i = ids.indexOf(profile.nodeUuid)
    return { async invoke(action, data) {
      calls.push({ i, action, data, ip: profile.ip })
      if (action === 'snapshot') return { ok: true, snapshot: snapshot(i) }
      if (action === 'catalog') return { ok: true, catalog: { images: [image], checkedAt: new Date().toISOString(), error: null } }
      if (action === 'ip-preview') {
        await gate.get(i)?.promise
        const newIp = data.newIp ?? profile.ip, oldVif = live[i].vifs[0]?.ID ?? null
        return { ok: true, observation: { nodeUuid: profile.nodeUuid, oldIp: profile.ip, newIp, oldVif,
          state: live[i].node.provision_state, networkAttached: Boolean(oldVif), releaseNetwork: Boolean(oldVif && newIp !== profile.ip),
          subnetCidr: '10.87.0.0/24', gatewayIp: '10.87.0.1', allocationPools: [{ start: '10.87.0.10', end: '10.87.0.200' }],
          physicalPortId: ids[i] } }
      }
      if (action === 'set_ip') {
        if (data.repairReadyFrom) {
          assert.equal(live[i].node.provision_state, 'available')
          assert.deepEqual(data.expectedVifs, live[i].vifs.map(vif => vif.ID))
          live[i].node.provision_state = 'manageable'
          live[i].node.last_error = null
          return { ok: true, writesStarted: true }
        }
        const outcome = outcomes.get(i)
        if (outcome === 'failed') return { ok: false, jobStatus: 'failed', reason: 'IP_IN_USE_BY_PORT', writesStarted: false }
        if (outcome === 'partial') {
          live[i].vifs = []
          return { ok: false, jobStatus: 'failed', reason: 'IP_OLD_PORT_IDENTITY_CHANGED', writesStarted: true,
            networkInvalidated: true, jobId: data.jobId, nodeUuid: ids[i], expected: data.expected }
        }
        if (outcome === 'unbound partial') {
          return { ok: false, jobStatus: 'failed', reason: 'IP_OLD_PORT_IDENTITY_CHANGED', writesStarted: true,
            networkInvalidated: true, jobId: randomUUID(), nodeUuid: ids[i], expected: data.expected }
        }
        live[i].vifs = []
        if (live[i].node.provision_state === 'available') live[i].node.provision_state = 'manageable'
        const result = { ok: true, jobId: data.jobId, expected: data.expected, nodeUuid: ids[i], ip: data.expected.newIp }
        receipts.set(data.jobId, result)
        if (outcome === 'lost reply') throw new Error('T87 synthetic lost reply')
        return result
      }
      if (action === 'ip-receipt') return outcomes.get(i) === 'receipt unavailable' ? undefined : receipts.get(data.jobId)
      if (action === 'ready') {
        assert.equal(live[i].node.provision_state, 'manageable')
        live[i].vifs = [{ ID: randomUUID() }]
        live[i].node.provision_state = 'available'
        return { ok: true, result: { snapshot: snapshot(i) } }
      }
      assert.fail('Unexpected synthetic action: ' + action)
    } }
  }
  let root, fleet
  function open() {
    root = new Store(join(dir, 'demo.sqlite'))
    const profile = { nodeUuid: randomUUID(), nodeName: 't87-template', disks: [] }
    const legacy = new Controller({ store: root, profile, bridge: bridge(profile), machine: { disks: [], gpus: [] } })
    const pilot = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try {
      fleet = new Fleet({ legacy, folder: dir, bridgeFactory: bridge, hardwareEnabled: true,
        batchIp: true, batchDeploy: true, batchDispatch: true, batchReady: true })
    } finally {
      if (pilot === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = pilot
    }
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  root.set('registeredNodes', rows)
  for (const row of rows) fleet.attach(row)
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }) })
  const node = (i = 0) => fleet.node(ids[i])
  function record(i, action, { status = 'completed', expected, at, result = '' } = {}) {
    const { store } = node(i), id = randomUUID(), planId = randomUUID()
    store.plan({ id: planId, action, cycleNumber: store.cycleNumber(), expected })
    store.begin({ id, action, title: action, planId, idem: randomUUID() })
    store.status(id, status, result)
    if (at) store.db.prepare('UPDATE jobs SET finished_at = ? WHERE id = ?').run(at, id)
    return id
  }
  function seed(i, { ready = true } = {}) {
    const { store, profile } = node(i)
    const now = new Date().toISOString()
    store.set('inventory', { report_sha256: 'b'.repeat(64), report: { node_uuid: ids[i], run_id: randomUUID(), captured_at: now,
      cpu: { architecture: 'x86_64', model_name: 'T87 CPU', count: 1 }, memory: { total_bytes: 2 ** 30 }, system: {},
      disks: { status: 'complete', devices: profile.disks }, gpus: { devices: [] }, coverage: { disks: 'complete' } } })
    store.set('catalog', { images: [image], checkedAt: now, error: null })
    for (const action of ['prepare', 'inspect', 'erase']) record(i, action)
    if (ready) { attach(i); record(i, 'ready') }
  }
  function attach(i) {
    live[i].node.provision_state = 'available'
    live[i].vifs = [{ ID: randomUUID() }]
  }
  const member = (i = 0, ip = '10.87.0.' + (51 + i)) => ({ nodeUuid: ids[i], ip })
  const refresh = () => fleet.batchRefresh(ids)
  async function make(members = [member()]) {
    await refresh()
    const result = await fleet.batchPlan({ members, concurrency: 1 }, operator, 'ip')
    assert.ok(result.plan, JSON.stringify(result.nodes))
    return result.plan
  }
  async function send(plan) {
    const { batchId } = await fleet.batchConfirm(consent(plan, plan.members.some(m => m.releaseNetwork) ? { releaseNetwork: true } : {}),
      operator, { ...flags, dispatch: true })
    await until(() => ['completed', 'partial', 'needs_reconciliation'].includes(fleet.batchGet(batchId)?.status))
    return fleet.batchGet(batchId)
  }
  function deployment(i = 0) {
    return { imageId: image.id, template: '#cloud-config\nusers: []\n',
      members: [{ nodeUuid: ids[i], storageTarget: { kind: 'disk', memberWwns: [node(i).profile.disks[0].wwn] } }] }
  }
  return { get fleet() { return fleet }, get root() { return root }, ids, calls, gate, outcomes, live,
    node, record, seed, attach, member, refresh, make, send, deployment, writes: () => calls.filter(c => c.action === 'set_ip'),
    restart() { close(); open() } }
}

test('a post-confirmation swap in the enrolled IPs blocks both members before writes', async t => {
  const r = fixture(t), plan = await r.make([r.member(0), r.member(1)])
  const { batchId } = await r.fleet.batchConfirm(consent(plan), operator, flags)
  const a = r.node(0).profile, b = r.node(1).profile
  ;[a.ip, b.ip] = [b.ip, a.ip]
  assert.equal(r.fleet.dispatcher.start(batchId, { ...flags, dispatch: true }), true)
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  assert.deepEqual(r.fleet.batchGet(batchId).members.map(m => m.resultCode), ['BATCH_MEMBER_DRIFT', 'BATCH_MEMBER_DRIFT'])
  assert.deepEqual(r.writes(), [])
})

test('another registration can neither take a confirmed target nor make an unchanged child succeed after profile drift', async t => {
  const r = fixture(t), plan = await r.make([r.member(0, r.node().profile.ip), r.member(1)])
  const { batchId } = await r.fleet.batchConfirm(consent(plan), operator, flags)
  const pending = Promise.withResolvers()
  r.gate.set(0, pending)
  t.after(pending.resolve)
  const readCount = r.calls.filter(c => c.i === 0 && c.action === 'ip-preview').length
  assert.equal(r.fleet.dispatcher.start(batchId, { ...flags, dispatch: true }), true)
  await until(() => r.calls.filter(c => c.i === 0 && c.action === 'ip-preview').length > readCount)
  r.node().profile.ip = '10.87.0.125'
  r.node(2).profile.ip = r.member(1).ip
  pending.resolve()
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  assert.deepEqual(r.fleet.batchGet(batchId).members.map(m => m.status), ['blocked', 'blocked'])
  assert.deepEqual(r.writes(), [])
})

test('IP preflight and planning reject busy nodes, pilot, burn-in, T70 hold and reserved nodes', async t => {
  const r = fixture(t), c = r.node(), node = r.live[0].node
  const input = { members: [r.member()] }
  async function check(code) {
    const reads = r.calls.filter(c => c.action === 'ip-preview').length
    await r.refresh()
    const pre = await r.fleet.batchPreflight(input, 'ip')
    assert.ok(pre.nodes[0].reasons.some(reason => reason.code === code), JSON.stringify(pre))
    assert.equal((await r.fleet.batchPlan(input, operator, 'ip')).plan, null)
    assert.equal(r.calls.filter(c => c.action === 'ip-preview').length, reads)
  }
  for (const [field, value] of [['provision_state', 'active'], ['provision_state', 'deploying'], ['provision_state', 'enroll'],
    ['maintenance', true], ['power_state', 'power on'], ['target_provision_state', 'available']]) {
    const prior = node[field]
    node[field] = value
    await check('IP_REQUIRES_IDLE_NODE')
    node[field] = prior
  }
  c.profile.registeredNode = false
  await check('IP_PILOT_FIXED')
  c.profile.registeredNode = true
  c.store.set('burninOpen', { jobId: randomUUID(), origin: 'available' })
  await check('BURNIN_OPEN')
  c.store.set('burninOpen', null)
  c.store.set('customerHold', { jobId: randomUUID() })
  assert.equal(c.store.customerHoldState().inconsistent, true)
  await check('CUSTOMER_HOLD')
  c.store.set('customerHold', null)
  const plan = await r.make()
  await r.fleet.batchConfirm(consent(plan), operator, flags)
  await check('BATCH_NODE_RESERVED')
  assert.deepEqual(r.writes(), [])
})

test('same-millisecond ready and IP completions use journal order, ignoring failures, no-op and prior cycles', async t => {
  const r = fixture(t), { store } = r.node(), at = '2026-01-01T00:00:00.123Z'
  const expected = { oldIp: r.node().profile.ip, newIp: r.member().ip }
  r.record(0, 'ready', { at })
  r.record(0, 'set_ip', { expected, at })
  assert.equal(needsNetworkPreparation(store, 1), true)
  r.record(0, 'ready', { status: 'failed', at })
  assert.equal(needsNetworkPreparation(store, 1), true)
  r.record(0, 'ready', { at })
  r.record(0, 'set_ip', { expected: { ...expected, newIp: expected.oldIp }, at })
  r.record(0, 'set_ip', { expected, status: 'failed', at })
  assert.equal(needsNetworkPreparation(store, 1), false)
  const uncertain = r.record(0, 'set_ip', { expected, status: 'unknown' })
  assert.equal(needsNetworkPreparation(store, 1), false)
  store.status(uncertain, 'completed')
  store.set('cycleNumber', 2)
  assert.equal(needsNetworkPreparation(store, store.cycleNumber()), false)
  assert.equal(needsNetworkPreparation(store, 1), true)
})

test('unmodified node stages match stagesFor across available, manageable, active and failed-ready states', async t => {
  const r = fixture(t)
  r.seed(0)
  const c = r.node()
  for (const state of ['available', 'manageable', 'active', 'available']) {
    r.live[0].node.provision_state = state
    await r.refresh()
    const original = () => stagesFor({ enrolled: true, snapshot: c.store.get('snapshot'), jobs: c.store.jobs(),
      hardwareEnabled: true, inventory: c.store.get('inventory'), removable: true })
    assert.deepEqual(c.state().stages, original())
    if (state === 'active') r.record(0, 'ready', { status: 'failed' })
  }
})

function saveDrive(c, ip = c.profile.ip) {
  const text = JSON.stringify({ meta_data: { uuid: c.profile.nodeUuid, hostname: c.profile.nodeName },
    network_data: { links: [], networks: [{ type: 'ipv4', ip_address: ip }], services: [] },
    user_data: '#cloud-config\nusers: []\n' })
  c.saveConfigDrive({ text, expectedVersionId: c.configDriveVersion().id, label: 'T87 old version' })
  return { id: c.configDriveVersion().id, text }
}

test('old deploy plan and active ConfigDrive are invalidated while the historical version and no-op member survive', async t => {
  const r = fixture(t)
  r.seed(0); r.seed(1)
  const a = saveDrive(r.node(0)), b = saveDrive(r.node(1))
  await r.refresh()
  const input = r.deployment(), old = r.fleet.batchPlan(input, operator).plan
  assert.ok(old)
  assert.equal((await r.send(await r.make([r.member(), r.member(1, r.node(1).profile.ip)]))).status, 'completed')
  r.restart()
  await r.refresh()
  assert.equal(r.node().configDriveVersion().id, 'unconfigured')
  assert.equal((await r.node().readConfigDrive({ versionId: a.id })).text, a.text)
  assert.equal(r.node(1).configDriveVersion().id, b.id)
  assert.equal((await r.node(1).readConfigDrive()).text, b.text)
  assert.equal(r.node().state().stages.find(s => s.id === 'ready').enabled, true)
  r.attach(0)
  await r.refresh()
  assert.equal(r.node().state().stages.find(s => s.id === 'deploy').enabled, false)
  assert.equal(r.fleet.batchPlan(input, operator).plan, null)
  assert.throws(() => r.fleet.batchConfirm(consent(old, { overwriteDisks: true }), operator, flags), { code: 'BATCH_PLAN_DRIFT' })
  r.live[0].node.provision_state = 'manageable'
  r.live[0].vifs = []
  await r.refresh()
  const ready = r.fleet.batchPlan({ members: [{ nodeUuid: r.ids[0] }] }, operator, 'ready').plan
  assert.ok(ready)
  const { batchId } = r.fleet.batchConfirm(consent(ready), operator, { ...flags, dispatch: true })
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  const current = r.fleet.batchPlan(input, operator).plan
  assert.ok(current)
  const { configDrives } = r.fleet.batchDatabase().plan(current.id).plan
  assert.equal(JSON.parse(configDrives[0].text).network_data.networks[0].ip_address, r.member().ip)
})

test('legacy active-only ConfigDrive remains readable after changing deployment IP and reconciling the same receipt', async t => {
  const r = fixture(t), c = r.node()
  const version = saveDrive(c)
  c.store.set('configDriveVersions', null)
  assert.equal((await c.readConfigDrive({ versionId: version.id })).text, version.text)
  const batch = await r.send(await r.make())
  assert.equal(batch.status, 'completed')
  assert.equal(c.configDriveVersion().id, 'unconfigured')
  assert.equal((await c.readConfigDrive({ versionId: version.id })).text, version.text)
  const current = saveDrive(c, r.member().ip)
  const member = batch.members[0]
  r.fleet.commitBatchIp(c, c.store.getPlan(member.childPlanId), member.jobId)
  assert.equal(c.configDriveVersion().id, current.id)
  assert.deepEqual(c.configDriveVersions().map(item => item.id), [version.id, current.id])
  r.restart()
  assert.equal((await r.node().readConfigDrive({ versionId: version.id })).text, version.text)
})

test('ordinary failure and partial detach leave the old profile while the next member can finish', async t => {
  const r = fixture(t)
  r.seed(1)
  r.outcomes.set(0, 'failed'); r.outcomes.set(1, 'partial')
  const result = await r.send(await r.make([r.member(0), r.member(1), r.member(2)]))
  assert.deepEqual(result.members.map(m => m.status), ['failed', 'failed', 'succeeded'])
  assert.equal(result.members[1].resultCode, 'BATCH_IP_FAILED')
  assert.equal(r.node(1).profile.ip, result.members[1].oldIp)
  assert.equal(result.members[1].message, PARTIAL_IP_RELEASE_MESSAGE)
  assert.equal(r.node(1).store.getJob(result.members[1].jobId).result, PARTIAL_IP_RELEASE)
  assert.ok(r.node(1).store.jobs().find(job => job.id === result.members[1].jobId).events.some(event => event.message.includes('IP_OLD_PORT_IDENTITY_CHANGED')))
  assert.equal(r.fleet.batchNodeReserved(r.ids[1]), false)
  await r.refresh()
  assert.equal(r.live[1].node.provision_state, 'available')
  assert.equal(r.live[1].vifs.length, 0)
  assert.equal(r.fleet.batchPlan(r.deployment(1), operator).plan, null)
})

test('deploy stays disabled after a partial detach, even if the node is available and a VIF reappears', async t => {
  const r = fixture(t)
  r.seed(0)
  saveDrive(r.node())
  r.outcomes.set(0, 'partial')
  assert.equal((await r.send(await r.make())).status, 'partial')
  await r.refresh()
  assert.equal(r.live[0].node.provision_state, 'available')
  assert.deepEqual(r.live[0].vifs, [])
  const { imageId, members } = r.deployment()
  await assert.rejects(r.fleet.forNode(r.ids[0]).prepare('deploy', imageId, undefined, members[0].storageTarget),
    { message: PARTIAL_IP_RELEASE_MESSAGE })
  r.attach(0)
  await r.refresh()
  assert.equal(r.fleet.batchPreflight({ imageId, nodeUuids: [r.ids[0]] }).nodes[0].reasons
    .find(reason => reason.code === 'DEPLOY_STAGE_UNAVAILABLE').message, PARTIAL_IP_RELEASE_MESSAGE)
  assert.equal(r.fleet.batchPlan(r.deployment(), operator).plan, null)
  r.outcomes.set(1, 'unbound partial')
  const unrelated = await r.send(await r.make([r.member(1)]))
  assert.equal(unrelated.members[0].status, 'unknown')
  assert.equal(needsNetworkPreparation(r.node(1).store, r.node(1).store.cycleNumber()), false)
})

test('partial detach survives restart and single-node ready repairs networking with the original IP', async t => {
  const r = fixture(t)
  r.seed(0)
  r.outcomes.set(0, 'partial')
  const result = await r.send(await r.make())
  assert.equal(result.members[0].status, 'failed')
  r.restart()
  await r.refresh()
  assert.equal(r.live[0].vifs.length, 0)
  assert.equal(r.node().profile.ip, result.members[0].oldIp)
  assert.equal(r.node().state().stages.find(s => s.id === 'ready').enabled, true)
  assert.equal(r.node().state().stages.find(s => s.id === 'ready').reason, PARTIAL_IP_RELEASE_MESSAGE)
  const facade = r.fleet.forNode(r.ids[0]), plan = await facade.prepare('ready')
  const { jobId } = await facade.execute({ planId: plan.id, confirmation: plan.confirmation,
    exclusiveWindow: true, idempotencyKey: randomUUID() })
  await until(() => r.node().store.getJob(jobId)?.status === 'completed' && !r.node().refreshPromise)
  const manage = r.calls.find(call => call.action === 'set_ip' && call.data.repairReadyFrom)
  assert.equal(manage.data.repairReadyFrom, result.members[0].jobId)
  assert.deepEqual(r.calls.filter(call => call.action === 'ready').map(call => call.ip), [result.members[0].oldIp])
  assert.equal(r.writes().filter(call => !call.data.repairReadyFrom).length, 1)
  assert.equal(r.node().state().stages.find(s => s.id === 'ready').status, 'completed')
  assert.equal(r.node().state().stages.find(s => s.id === 'deploy').enabled, true)
  assert.equal(needsNetworkPreparation(r.node().store, r.node().store.cycleNumber()), false)
})

test('unknown stops dispatch and restart reconciles through exactly one read-only receipt lookup', async t => {
  const r = fixture(t)
  r.outcomes.set(0, 'lost reply')
  const plan = await r.make([r.member(0), r.member(1)])
  const batch = await r.send(plan)
  assert.deepEqual(batch.members.map(m => m.status), ['unknown', 'pending'])
  assert.equal(r.node().profile.ip, plan.members[0].oldIp)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  r.restart()
  const reconciled = await r.fleet.batchReconcile(batch.batchId)
  assert.equal(reconciled.members[0].status, 'succeeded')
  assert.equal(r.node().profile.ip, plan.members[0].newIp)
  assert.equal(r.calls.filter(c => c.action === 'ip-receipt').length, 1)
  assert.deepEqual(r.writes().map(c => c.i), [0])
})

test('an explicitly closed IP batch keeps the node fenced but still supports later receipt reconciliation', {
  todo: 'T87-F4: close makes a late verifiable set_ip receipt unreachable',
}, async t => {
  const r = fixture(t)
  r.outcomes.set(0, 'lost reply')
  const plan = await r.make(), batch = await r.send(plan)
  const [{ jobId }] = batch.members
  assert.equal(batch.status, 'needs_reconciliation')
  r.outcomes.set(0, 'receipt unavailable')
  assert.equal((await r.fleet.batchReconcile(batch.batchId)).members[0].status, 'unknown')
  const closed = r.fleet.batchClose(batch.batchId, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })
  assert.equal(closed.status, 'closed_unresolved')
  assert.equal(r.node().store.unresolved().id, jobId)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), false)
  r.restart()
  r.outcomes.delete(0)
  const checked = await r.fleet.batchReconcile(batch.batchId)
  assert.equal(checked.members[0].status, 'succeeded')
  assert.equal(r.node().profile.ip, plan.members[0].newIp)
  assert.equal(r.writes().length, 1)
})

test('confirmation binds release consent, exact IP N, digest and idempotency key', async t => {
  const r = fixture(t)
  r.seed(1)
  const plain = await r.make(), release = await r.make([r.member(1)])
  const deploy = r.fleet.batchPlan(r.deployment(1), operator).plan
  assert.ok(deploy)
  for (const [plan, extra, code] of [
    [plain, { releaseNetwork: true }, 'BATCH_CONSENT_REQUIRED'], [plain, { releaseNetwork: false }, 'BATCH_CONSENT_REQUIRED'],
    [release, {}, 'BATCH_CONSENT_REQUIRED'], [release, { releaseNetwork: 1 }, 'BATCH_CONSENT_REQUIRED'],
    [plain, { confirmation: 'IP 01' }, 'BATCH_CONSENT_REQUIRED'], [plain, { confirmation: 'ip 1' }, 'BATCH_CONSENT_REQUIRED'],
    [plain, { digest: deploy.digest }, 'BATCH_DIGEST_MISMATCH'],
  ]) {
    await assert.rejects(r.fleet.batchConfirm(consent(plan, extra), operator, flags), { code })
    assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
  }
  const valid = consent(plain)
  const accepted = await r.fleet.batchConfirm(valid, operator, flags)
  assert.deepEqual(await r.fleet.batchConfirm(valid, operator, flags), accepted)
  await assert.rejects(r.fleet.batchConfirm(consent(release, { releaseNetwork: true, idempotencyKey: valid.idempotencyKey }),
    operator, flags), { code: 'BATCH_IDEMPOTENCY_CONFLICT' })
  assert.deepEqual(r.writes(), [])
})

async function httpFixture(t, options = {}) {
  const r = fixture(t), csrf = 'T87-SYNTHETIC', cookie = 't87-session=yes'
  const auth = { getSessionFromRequest: req => req.headers.cookie === cookie ? { username: operator, csrf } : null }
  const server = createApi(r.fleet, { auth, port: 0, batchDeploy: true, batchIp: true, batchDispatch: false, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  function call(path, { body, method = 'POST', headers = {}, raw = false } = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
        headers: { Cookie: cookie, 'X-Demo-CSRF': csrf, 'Content-Type': 'application/json', 'X-Demo-Node': randomUUID(), ...headers } },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          try { const text = Buffer.concat(chunks).toString('utf8'); resolve({ status: res.statusCode, body: JSON.parse(text), text }) }
          catch (error) { reject(error) }
        })
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
    })
  }
  return { ...r, call }
}

for (const endpoint of ['preflight', 'plans']) {
  test(`HTTP ${endpoint} applies session, CSRF, Host, Origin, method, JSON shape and byte limits`, async t => {
    const r = await httpFixture(t), path = 'batch/ip/' + endpoint
    const body = endpoint === 'plans' ? { members: [r.member()] } : { nodeUuids: [r.ids[0]] }
    for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': '' }, 403], [{ 'X-Demo-CSRF': 'wrong' }, 403],
      [{ Host: 'synthetic.invalid' }, 403], [{ Origin: 'https://synthetic.invalid' }, 403],
      [{ 'Content-Type': 'application/json-evil' }, 415], [{ 'Content-Type': 'text/plain' }, 415]]) {
      assert.equal((await r.call(path, { body, headers })).status, status)
    }
    for (const bad of ['{', 'null', '[]', '1', '{"__proto__":{}}', '{"constructor":{}}']) {
      assert.equal((await r.call(path, { body: bad, raw: true })).status, 400)
    }
    for (const method of ['GET', 'PUT']) assert.equal((await r.call(path, { method, body: method === 'PUT' ? body : undefined })).status, 404)
    const padded = JSON.stringify(body).padEnd(endpoint === 'plans' ? 1024 * 1024 : 12_000)
    assert.equal((await r.call(path, { body: padded + ' ', raw: true })).status, 413)
    assert.equal((await r.call(path, { body: padded, raw: true, headers: { 'Content-Type': 'application/json; charset=utf-8' } })).status, 200)
    assert.deepEqual(r.writes(), [])
  })
  for (const status of [undefined, 500]) test(`HTTP ${endpoint} masks unexpected errors with status ${status}`, async t => {
    const r = await httpFixture(t)
    t.mock.method(r.fleet, endpoint === 'plans' ? 'batchPlan' : 'batchPreflight', async () => {
      throw Object.assign(new Error('SYN-INTERNAL /srv/synthetic'), { status, code: 'SYN_INTERNAL' })
    })
    const response = await r.call('batch/ip/' + endpoint, { body: { members: [r.member()] } })
    assert.equal(response.status, status ?? 409)
    assert.doesNotMatch(response.text, /SYN-INTERNAL|SYN_INTERNAL|\/srv\/synthetic/)
  })
}

test('IP routes require an exact path and reject ambiguous two-phase preflight shapes', async t => {
  const r = await httpFixture(t), id = r.ids[0], path = 'batch/ip/preflight'
  for (const suffix of ['Ip/preflight', 'ip/preflight/', '%69p/plans', 'ip/%70lans', 'ip/../ip/plans', 'ip//plans', 'ip/plans%2f', 'ip/execute', 'unknown/plans']) {
    assert.equal((await r.call('batch/' + suffix, { body: {} })).status, 404, suffix)
  }
  for (const body of [{ nodeUuids: [], members: [] }, { nodeUuids: [] }, { nodeUuids: [id, id.toUpperCase()] },
    { nodeUuids: [id], concurrency: 2 }, { nodeUuids: [null] }, { members: [null] }, { members: [{ nodeUuid: id }] },
    { members: [{ ...r.member(), hostname: 'forbidden' }] }, { members: [{ nodeUuid: id, ip: 10 }] }]) {
    assert.equal((await r.call(path, { body })).status, 400, JSON.stringify(body))
  }
  const selection = await r.call(path, { body: { nodeUuids: [id.toUpperCase()] } })
  assert.equal(selection.body.nodes[0].nodeUuid, id)
  assert.equal(selection.body.nodes[0].subnetCidr, '10.87.0.0/24')
  for (const ip of ['10.87.0.050', '0X0A.87.0.50', '::FFFF:10.87.0.50']) {
    const result = await r.call(path, { body: { members: [r.member(0, ip)] } })
    assert.equal(result.body.nodes[0].reasons[0].code, 'IP_INVALID')
  }
  assert.equal((await r.call(path, { body: { members: [r.member()] } })).body.eligible, true)
  assert.deepEqual(r.writes(), [])
})

for (const [batchDeploy, batchIp] of [[false, false], [false, true], [true, false]]) {
  test(`HTTP IP feature flags fence both routes and shared confirmation (${batchDeploy}, ${batchIp})`, async t => {
    const r = await httpFixture(t, { batchDeploy, batchIp }), plan = await r.make()
    for (const endpoint of ['preflight', 'plans']) assert.equal((await r.call('batch/ip/' + endpoint, { body: { members: [r.member()] } })).status, 404)
    const response = await r.call('batch-deploy/execute', { body: consent(plan) })
    assert.equal(response.status, batchDeploy ? 409 : 404)
    if (batchDeploy) assert.equal(response.body.code, 'BATCH_ACTION_DISABLED')
    assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    assert.deepEqual(r.writes(), [])
  })
}

test('HTTP shared confirmation rejects IP, hostname and disk overrides, then lists the confirmed IP batch', async t => {
  const r = await httpFixture(t), body = { members: [r.member()] }
  const prepared = await r.call('batch/ip/plans', { body })
  assert.equal(prepared.status, 200)
  const plan = prepared.body.plan
  for (const extra of [{ members: [r.member(0, '10.87.0.190')] }, { hostname: 'forbidden' }, { overwriteDisks: true }, { releaseNetwork: true }]) {
    const response = await r.call('batch-deploy/execute', { body: consent(plan, extra) })
    assert.equal(response.status, 400)
    assert.equal(response.body.code, 'BATCH_CONSENT_REQUIRED')
  }
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
  const accepted = await r.call('batch-deploy/execute', { body: consent(plan) })
  assert.equal(accepted.status, 202)
  const detail = await r.call('batch-deploy/batches/' + accepted.body.batchId, { method: 'GET' })
  const list = await r.call('batch-deploy/batches', { method: 'GET' })
  assert.equal(detail.body.action, 'batch_ip')
  assert.equal(detail.body.status, 'confirmed')
  assert.equal(detail.body.members[0].newIp, r.member().ip)
  assert.ok(list.body.batches.some(batch => batch.batchId === detail.body.batchId))
  assert.deepEqual(r.writes(), [])
})
