import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Fleet } from '../server/fleet.mjs'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { needsNetworkPreparation } from '../server/batch-ip.mjs'
import { createApi } from '../server/server.mjs'

const operator = 'synthetic'
const manual = { deploy: true, ip: true, dispatch: false }
const launch = { ...manual, dispatch: true }
const confirm = (plan, extra) => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, idempotencyKey: randomUUID(), ...extra })

async function until(fn) {
  for (let i = 0; i < 600; i++) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('Synthetic IP batch did not reach expected state')
}

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-batch-ip-'))
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  const calls = [], snapshots = new Map(), receipts = new Map(), failures = new Map(), occupied = new Set(), previewGates = new Map()
  const subnetOverrides = new Map()
  const image = { id: randomUUID(), name: 'synthetic', sha512: 'a'.repeat(128), raidImageReady: true }
  const profiles = ids.map((nodeUuid, i) => ({
    nodeUuid, nodeName: 'synthetic-ip-' + i, registeredNode: true, inventoryOnly: false, ip: '10.82.0.' + (15 + i),
    bmcAddress: 'https://10.82.1.' + (15 + i), redfishSystemId: '/redfish/v1/Systems/SYN', bootInterface: 'ipxe',
    network: 'syn-net', subnet: 'syn-subnet', project: 'syn-project', mac: '02:00:00:82:00:0' + (i + 1),
    storageApproval: { reportSha256: 'b'.repeat(64), diskCount: 1 },
    disks: [{ wwn: 'synthetic-wwn-' + i, serial: 'SYN-' + i, model: 'SYN NVMe', transport: 'nvme', size_bytes: 1e12 }],
    approvedImages: [image],
  }))
  for (const [i, p] of profiles.entries()) snapshots.set(p.nodeUuid, { node: { uuid: p.nodeUuid, name: p.nodeName,
    provision_state: i === 1 ? 'available' : 'manageable', power_state: 'power off',
    maintenance: false, automated_clean: false, deploy_interface: 'direct' },
    vifs: i === 1 ? [{ ID: randomUUID() }] : [] })
  const snapshot = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date().toISOString() })
  const bridge = profile => ({
    profile,
    async invoke(action, payload) {
      const id = profile.nodeUuid
      calls.push({ action, id, payload, ip: profile.ip })
      if (action === 'snapshot') return { ok: true, snapshot: snapshot(id) }
      if (action === 'catalog') return { ok: true, catalog: { images: [image], checkedAt: new Date().toISOString(), error: null } }
      if (action === 'ip-preview') {
        await previewGates.get(id)?.promise
        const newIp = payload.newIp ?? profile.ip, snap = snapshots.get(id), oldVif = snap.vifs[0]?.ID ?? null
        if (occupied.has(newIp)) return { ok: false, reason: 'IP_IN_USE_BY_PORT' }
        // T163: like the worker, report subnet fields only when a target subnet is named.
        const newSubnet = payload.newSubnetId ?? profile.subnet
        return { ok: true, observation: { nodeUuid: id, oldIp: profile.ip, newIp, state: snap.node.provision_state,
          networkAttached: !!oldVif, oldVif, releaseNetwork: !!oldVif && (newIp !== profile.ip || newSubnet !== profile.subnet),
          subnetCidr: '10.82.0.0/24', gatewayIp: '10.82.0.1',
          allocationPools: [{ start: '10.82.0.10', end: '10.82.0.200' }], physicalPortId: id,
          ...(payload.newSubnetId ? { oldSubnetId: profile.subnet, subnetId: payload.newSubnetId } : {}),
          ...subnetOverrides.get(id) } }
      }
      if (action === 'ip-receipt') return receipts.get(payload.jobId)
      if (action === 'set_ip') {
        const failure = failures.get(id)
        if (failure === 'failed') return { ok: false, jobStatus: 'failed', reason: 'IP_OLD_PORT_IDENTITY_CHANGED' }
        const { expected, jobId } = payload
        snapshots.get(id).vifs = []
        snapshots.get(id).node.provision_state = 'manageable'
        const result = { ok: true, jobId, expected, nodeUuid: id, ip: expected.newIp, ...(expected.subnetId ? { subnetId: expected.subnetId } : {}) }
        receipts.set(jobId, result)
        if (failure === 'lost response') throw new Error('synthetic disconnect')
        return result
      }
      if (action === 'ready') {
        snapshots.get(id).vifs = [{ ID: randomUUID() }]
        snapshots.get(id).node.provision_state = 'available'
        return { ok: true, result: { snapshot: snapshot(id) } }
      }
      throw new Error('Unexpected synthetic action')
    },
  })
  let root, fleet
  function open() {
    root = new Store(join(folder, 'demo.sqlite'))
    const profile = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
    const legacy = new Controller({ store: root, profile, bridge: bridge(profile), machine: { disks: [], gpus: [] } })
    const prior = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try {
      fleet = new Fleet({ legacy, folder, bridgeFactory: bridge, hardwareEnabled: true,
        batchEnabled: true })
    } finally {
      if (prior === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = prior
    }
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  const rows = profiles.map(profile => ({ profile, displayName: profile.nodeName }))
  root.set('registeredNodes', rows)
  for (const row of rows) fleet.attach(row)
  const node = i => fleet.node(ids[i])
  function record(i, action, status = 'completed', fields = {}) {
    const { store } = node(i), planId = randomUUID(), id = randomUUID()
    store.plan({ id: planId, action, cycleNumber: store.cycleNumber(), ...fields })
    store.begin({ id, planId, action, title: 'Synthetic', idem: randomUUID() })
    store.status(id, status)
    return id
  }
  t.after(close)
  return { get fleet() { return fleet }, ids, calls, occupied, failures, previewGates, subnetOverrides, node, record, image,
    writes: () => calls.filter(call => call.action === 'set_ip'),
    input: { members: ids.map((nodeUuid, i) => ({ nodeUuid, ip: i === 2 ? profiles[i].ip : '10.82.0.' + (51 + i) })), concurrency: 1 },
    async refresh() { await fleet.batchRefresh(ids) },
    snapshot: (i, patch) => Object.assign(snapshots.get(ids[i]).node, patch),
    vifs: (i, value) => { snapshots.get(ids[i]).vifs = value },
    restart() { close(); open() },
  }
}

test('mixed IP batch requires release consent, persists two IPs and does not write the unchanged member', async t => {
  const r = fixture(t)
  await r.refresh()
  const result = await r.fleet.batchPlan(r.input, operator, 'ip')
  assert.equal(result.eligible, true)
  const { plan } = result
  assert.equal(plan.confirmation, 'IP 3')
  assert.deepEqual(plan.members.map(m => [m.releaseNetwork, m.unchanged]), [[false, false], [true, false], [false, true]])
  assert.deepEqual(result.nodes[0].allocationPools, [{ start: '10.82.0.10', end: '10.82.0.200' }])
  await assert.rejects(r.fleet.batchConfirm(confirm(plan), operator, manual), { code: 'BATCH_CONSENT_REQUIRED' })
  const value = confirm(plan, { releaseNetwork: true })
  const { batchId } = await r.fleet.batchConfirm(value, operator, launch)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  const batch = r.fleet.batchGet(batchId)
  assert.deepEqual(batch.members.map(m => m.status), ['succeeded', 'succeeded', 'succeeded'])
  assert.match(batch.members[1].message, /請重新做網路準備/)
  assert.deepEqual(r.writes().map(call => call.id), r.ids.slice(0, 2))
  assert.deepEqual(r.ids.map((_, i) => r.node(i).profile.ip), r.input.members.map(m => m.ip))
  r.restart()
  assert.deepEqual(r.ids.map((_, i) => r.node(i).profile.ip), r.input.members.map(m => m.ip))
  assert.deepEqual(await r.fleet.batchConfirm(value, operator, manual), { batchId })
})

test('changed IP invalidates only network readiness until a new ready succeeds and ConfigDrive uses the new IP', async t => {
  const r = fixture(t), nodeUuid = r.ids[1], disk = r.node(1).profile.disks[0]
  for (const i of [1, 2]) {
    const { store, profile } = r.node(i)
    store.set('inventory', { report_sha256: 'b'.repeat(64), report: {
      schema_version: 'aidc-hardware-inventory/v1', node_uuid: r.ids[i], run_id: randomUUID(), captured_at: new Date().toISOString(),
      cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
      system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
      coverage: { disks: 'complete' }, disks: { status: 'complete', devices: [{ ...profile.disks[0], status: 'complete', read_only: false, removable: false }] },
    } })
    store.set('catalog', { images: [r.image], checkedAt: new Date().toISOString(), error: null })
    for (const action of ['prepare', 'inspect', 'erase', 'ready']) r.record(i, action)
  }
  r.snapshot(2, { provision_state: 'available' })
  r.vifs(2, [{ ID: randomUUID() }])
  await r.refresh()
  const input = { imageId: r.image.id, template: '#cloud-config\nusers: []\n',
    members: [{ nodeUuid, storageTarget: { kind: 'disk', memberWwns: [disk.wwn] } }] }
  const stage = (id, i = 1) => r.fleet.state(r.ids[i]).stages.find(s => s.id === id)
  const unaffected = r.fleet.state(r.ids[2]).stages
  const otherStages = () => r.fleet.state(nodeUuid).stages.filter(s => !['ready', 'deploy'].includes(s.id))
  const originalOtherStages = otherStages()
  const previousReady = r.node(1).store.jobs().find(j => j.action === 'ready')
  const { plan: original } = r.fleet.batchPlan(input, operator)
  assert.ok(original)
  assert.equal(original.members[0].ip, r.node(1).profile.ip)
  assert.equal(stage('ready').status, 'completed')
  assert.equal(stage('ready').enabled, false)
  assert.equal(stage('deploy').enabled, true)
  const member = r.input.members[1]
  const { plan: ipPlan } = await r.fleet.batchPlan({ members: [member, r.input.members[2]] }, operator, 'ip')
  const { batchId } = await r.fleet.batchConfirm(confirm(ipPlan, { releaseNetwork: true }), operator, launch)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  r.restart()
  await r.refresh()
  assert.equal(stage('ready').status, 'ready')
  assert.equal(stage('ready').enabled, true)
  assert.equal(stage('deploy').enabled, false)
  assert.deepEqual(otherStages(), originalOtherStages)
  assert.deepEqual(r.fleet.state(r.ids[2]).stages, unaffected)
  assert.deepEqual(r.node(1).store.jobs().find(j => j.id === previousReady.id), previousReady)
  const preflight = () => r.fleet.batchPreflight({ imageId: r.image.id, nodeUuids: [nodeUuid] })
  assert.equal(preflight().eligible, false)
  // A manually recreated port and available snapshot still do not satisfy Step 5.
  r.snapshot(1, { provision_state: 'available' })
  r.vifs(1, [{ ID: randomUUID() }])
  await r.refresh()
  assert.equal(stage('deploy').enabled, false)
  assert.ok(preflight().nodes[0].reasons.some(reason => reason.code === 'DEPLOY_STAGE_UNAVAILABLE'))
  await assert.rejects(r.fleet.forNode(nodeUuid).prepare('deploy', r.image.id, undefined, input.members[0].storageTarget), /請先完成上一個步驟/)
  r.snapshot(1, { provision_state: 'manageable' })
  r.vifs(1, [])
  await r.refresh()
  const { plan: ready } = r.fleet.batchPlan({ members: [{ nodeUuid }] }, operator, 'ready')
  assert.ok(ready)
  const { batchId: readyId } = r.fleet.batchConfirm(confirm(ready), operator, launch)
  await until(() => r.fleet.batchGet(readyId).status === 'completed')
  await r.refresh()
  assert.equal(stage('ready').status, 'completed')
  assert.equal(stage('ready').enabled, false)
  assert.equal(stage('deploy').enabled, true)
  assert.equal(preflight().eligible, true)
  assert.deepEqual(r.calls.filter(call => call.action === 'ready').map(call => call.ip), [member.ip])
  assert.equal(r.node(1).store.jobs().filter(j => j.action === 'ready' && j.status === 'completed').length, 2)
  assert.throws(() => r.fleet.batchConfirm(confirm(original, { overwriteDisks: true }), operator, manual), { code: 'BATCH_PLAN_DRIFT' })
  const { plan: current } = r.fleet.batchPlan(input, operator)
  assert.equal(current.members[0].ip, member.ip)
  const { configDrives } = r.fleet.batchDatabase().plan(current.id).plan
  assert.equal(JSON.parse(configDrives[0].text).network_data.networks[0].ip_address, member.ip)
})

test('network invalidation uses full current-cycle completion history and ignores failed or unchanged operations', t => {
  const r = fixture(t), { store } = r.node(0), cycle = store.cycleNumber()
  const change = { expected: { oldIp: '10.82.0.15', newIp: '10.82.0.51' } }
  const ready = r.record(0, 'ready')
  r.record(0, 'set_ip', 'failed', change)
  r.record(0, 'set_ip', 'completed', { expected: { oldIp: '10.82.0.15', newIp: '10.82.0.15' } })
  assert.equal(needsNetworkPreparation(store, cycle), false)
  const ip = r.record(0, 'set_ip', 'completed', change)
  r.record(0, 'ready', 'failed')
  for (let i = 0; i < 100; i++) r.record(0, 'enroll')
  assert.ok(store.jobs().every(job => job.id !== ip && job.id !== ready))
  assert.equal(needsNetworkPreparation(store, cycle), true)
  assert.equal(needsNetworkPreparation(store, cycle + 1), false)
  const renewed = r.record(0, 'ready')
  assert.equal(needsNetworkPreparation(store, cycle), false)
  // Job completion order takes precedence over creation order.
  store.db.prepare('UPDATE jobs SET finished_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', ip)
  assert.equal(needsNetworkPreparation(store, cycle), true)
  store.db.prepare('UPDATE jobs SET finished_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', renewed)
  assert.equal(needsNetworkPreparation(store, cycle), false)
})

test('validation rejects duplicate IP, existing registration, occupied port, invalid input and unauthorized release consent', async t => {
  const r = fixture(t)
  await r.refresh()
  const [a, b] = r.input.members
  const cases = [
    [[a, { ...b, ip: a.ip }], 'BATCH_DUPLICATE_IP'],
    [[{ ...a, ip: r.node(2).profile.ip }], 'IP_IN_USE_BY_NODE'],
    [[{ ...a, ip: '8.8.8.8' }], 'IP_INVALID'],
    [[{ ...a, ip: '10.82.0.71' }], 'IP_IN_USE_BY_PORT'],
  ]
  r.occupied.add('10.82.0.71')
  for (const [members, code] of cases) {
    const preflight = await r.fleet.batchPreflight({ members }, 'ip')
    assert.equal(preflight.eligible, false)
    assert.ok(preflight.nodes[0].reasons.some(issue => issue.code === code))
    assert.equal((await r.fleet.batchPlan({ members }, operator, 'ip')).plan, null)
  }
  await assert.rejects(r.fleet.batchPlan({ members: [{ ...a, releaseNetwork: true }] }, operator, 'ip'), { code: 'BATCH_INPUT_INVALID' })
  const { plan } = await r.fleet.batchPlan({ members: [a] }, operator, 'ip')
  await assert.rejects(r.fleet.batchConfirm(confirm(plan, { releaseNetwork: true }), operator, manual), { code: 'BATCH_CONSENT_REQUIRED' })
  assert.equal(r.writes().length, 0)
})

test('IP preflight fences active, maintenance, power-on, fixed pilot, burn-in, hold and reserved nodes', async t => {
  const r = fixture(t)
  const preflight = async code => {
    await r.refresh()
    const row = (await r.fleet.batchPreflight({ nodeUuids: [r.ids[0]] }, 'ip')).nodes[0]
    assert.equal(row.eligible, false)
    assert.ok(row.reasons.some(issue => issue.code === code), JSON.stringify(row))
  }
  r.snapshot(0, { provision_state: 'active' })
  await preflight('IP_REQUIRES_IDLE_NODE')
  r.snapshot(0, { provision_state: 'manageable', maintenance: true })
  await preflight('IP_REQUIRES_IDLE_NODE')
  r.snapshot(0, { maintenance: false, power_state: 'power on' })
  await preflight('IP_REQUIRES_IDLE_NODE')
  r.snapshot(0, { power_state: 'power off' })
  r.node(0).profile.registeredNode = false
  await preflight('IP_PILOT_FIXED')
  r.node(0).profile.registeredNode = true
  r.node(0).store.set('burninOpen', { jobId: randomUUID(), origin: 'available' })
  await preflight('BURNIN_OPEN')
  r.node(0).store.set('burninOpen', null)
  r.node(0).store.set('customerHold', 'synthetic-inconsistent')
  await preflight('CUSTOMER_HOLD')
  r.node(0).store.set('customerHold', null)
  const { plan } = await r.fleet.batchPlan({ members: [r.input.members[0]] }, operator, 'ip')
  await r.fleet.batchConfirm(confirm(plan), operator, manual)
  await preflight('BATCH_NODE_RESERVED')
  assert.equal(r.writes().length, 0)
})

for (const phase of ['confirmation', 'admission']) for (const conflict of ['registration', 'port']) {
  test(`IP ${phase} rechecks new ${conflict} conflicts`, async t => {
    const r = fixture(t), input = { members: [r.input.members[0]] }
    await r.refresh()
    const { plan } = await r.fleet.batchPlan(input, operator, 'ip')
    const accepted = phase === 'admission' ? await r.fleet.batchConfirm(confirm(plan), operator, manual) : null
    if (conflict === 'port') r.occupied.add(input.members[0].ip)
    else r.node(2).profile.ip = input.members[0].ip
    if (accepted) {
      assert.equal(r.fleet.dispatcher.start(accepted.batchId, launch), true)
      await until(() => r.fleet.batchGet(accepted.batchId).status === 'partial')
      assert.equal(r.fleet.batchGet(accepted.batchId).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
    } else {
      await assert.rejects(r.fleet.batchConfirm(confirm(plan), operator, manual), { code: 'BATCH_PLAN_DRIFT' })
      assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    }
    assert.equal(r.writes().length, 0)
  })
}

test('cancelling while an IP preview is in flight does not consume its child plan or write', async t => {
  const r = fixture(t), member = r.input.members[0]
  await r.refresh()
  const { plan } = await r.fleet.batchPlan({ members: [member] }, operator, 'ip')
  const { batchId } = await r.fleet.batchConfirm(confirm(plan), operator, manual)
  const previewCount = () => r.calls.filter(call => call.action === 'ip-preview').length
  const count = previewCount()
  const gate = Promise.withResolvers()
  r.previewGates.set(member.nodeUuid, gate)
  t.after(gate.resolve)
  assert.equal(r.fleet.dispatcher.start(batchId, launch), true)
  await until(() => previewCount() > count)
  r.fleet.batchCancel(batchId)
  gate.resolve()
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  const [row] = r.fleet.batchGet(batchId).members
  assert.equal(row.resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(r.node(0).store.getPlan(row.childPlanId).consumed, false)
  assert.equal(r.writes().length, 0)
})

for (const failure of ['failed', 'lost response']) test(`IP batch handles ${failure} without replay`, async t => {
  const r = fixture(t)
  await r.refresh()
  r.failures.set(r.ids[0], failure)
  const { plan } = await r.fleet.batchPlan(r.input, operator, 'ip')
  const { batchId } = await r.fleet.batchConfirm(confirm(plan, { releaseNetwork: true }), operator, launch)
  if (failure === 'failed') {
    await until(() => r.fleet.batchGet(batchId).status === 'partial')
    assert.deepEqual(r.fleet.batchGet(batchId).members.map(m => m.status), ['failed', 'succeeded', 'succeeded'])
    assert.equal(r.node(0).profile.ip, plan.members[0].oldIp)
  } else {
    await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
    assert.deepEqual(r.fleet.batchGet(batchId).members.map(m => m.status), ['unknown', 'pending', 'pending'])
    r.restart()
    const recovered = await r.fleet.batchReconcile(batchId)
    assert.equal(recovered.members[0].status, 'succeeded')
    assert.equal(r.node(0).profile.ip, plan.members[0].newIp)
    assert.equal(r.calls.filter(call => call.action === 'ip-receipt').length, 1)
  }
  assert.equal(r.writes().filter(call => call.id === r.ids[0]).length, 1)
})

test('HTTP exposes only enabled IP routes and returns a serialized synthetic preflight', async t => {
  const r = fixture(t)
  r.fleet.batchDispatcher().stop() // Keep the confirmed batch available for HTTP assertions.
  const server = createApi(r.fleet, { port: 0, batchEnabled: true })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/demo-api/'
  const { csrf } = await (await fetch(base + 'bootstrap')).json()
  const input = { members: [r.input.members[0]] }
  const post = (path, body, token = csrf) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-demo-csrf': token }, body: JSON.stringify(body) })
  assert.equal((await post('batch/ip/unknown', input)).status, 404)
  assert.equal((await post('batch/ip/preflight', input, 'wrong')).status, 403)
  const pre = await post('batch/ip/preflight', input)
  assert.equal(pre.status, 200)
  assert.equal((await pre.json()).nodes[0].subnetCidr, '10.82.0.0/24')
  const { plan } = await (await post('batch/ip/plans', input)).json()
  const response = await post('batch-deploy/execute', confirm(plan))
  assert.equal(response.status, 202)
  const { batchId } = await response.json()
  const batch = await (await fetch(base + 'batch-deploy/batches/' + batchId)).json()
  assert.equal(batch.action, 'batch_ip')
  assert.equal(batch.members[0].newIp, input.members[0].ip)
  assert.equal(r.writes().length, 0)
})

test('retiring an unfinished ready-ip chain releases a confirmed IP child without submitting work',async t=>{
  const r=fixture(t)
  await r.refresh()
  const {plan}=await r.fleet.batchPlan(r.input,operator,'ip')
  const {batchId}=await r.fleet.batchConfirm(confirm(plan,{releaseNetwork:true}),operator,manual)
  const db=r.fleet.batchDatabase()
  assert.equal(db.get(batchId).status,'confirmed')
  assert.equal(db.reserved(r.ids[0]),true)
  db.db.prepare("INSERT INTO batch_chains(id,plan,phase,ip_batch_id) VALUES(?,?,'ip_running',?)").run(randomUUID(),'{}',batchId)
  r.restart()
  assert.equal(r.fleet.batchGet(batchId).status,'cancelled')
  assert.ok(r.ids.every(id=>!r.fleet.batchDatabase().reserved(id)))
  assert.deepEqual(r.writes(),[])
})

test('T163 batch IP moves nodes from subnet A to subnet B and their ConfigDrive network follows', async t => {
  const r = fixture(t)
  const B = 'bbbbbbbb-0000-4000-8000-00000000000b'
  const netB = { gateway: '10.83.0.1', dns: ['10.83.0.53'], netmask: '255.255.255.128' }
  r.fleet.store.set('deploySubnetObserved:' + B, netB)
  await r.refresh()
  const members = [{ nodeUuid: r.ids[0], ip: '10.83.0.51', subnetId: B.toUpperCase() },
    { nodeUuid: r.ids[1], ip: '10.83.0.52', subnetId: B }, { nodeUuid: r.ids[2], ip: '10.82.0.17' }]
  const preflight = await r.fleet.batchPreflight({ members }, 'ip')
  assert.equal(preflight.eligible, true, JSON.stringify(preflight.nodes.map(n => n.reasons)))
  assert.deepEqual(preflight.nodes.map(n => [n.currentSubnetId, n.subnetId]), [['syn-subnet', B], ['syn-subnet', B], ['syn-subnet', 'syn-subnet']])
  const previews = r.calls.filter(c => c.action === 'ip-preview')
  assert.deepEqual(previews.map(c => c.payload.newSubnetId), [B, B, undefined])
  const { plan } = await r.fleet.batchPlan({ members, concurrency: 1 }, operator, 'ip')
  assert.deepEqual(plan.members.map(m => [m.oldSubnetId, m.subnetId, m.releaseNetwork, m.unchanged]),
    [['syn-subnet', B, false, false], ['syn-subnet', B, true, false], [undefined, undefined, false, true]])
  const { batchId } = await r.fleet.batchConfirm(confirm(plan, { releaseNetwork: true }), operator, launch)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  assert.deepEqual(r.writes().map(call => call.payload.expected.subnetId), [B, B])
  for (const i of [0, 1]) {
    assert.equal(r.node(i).profile.subnet, B)
    assert.equal(r.node(i).profile.ip, members[i].ip)
    assert.equal(r.node(i).configDriveNetwork().gateway, netB.gateway)
    assert.equal(r.node(i).state().machine.subnetId, B)
  }
  assert.equal(r.node(2).profile.subnet, 'syn-subnet')
  r.restart()
  assert.deepEqual(r.ids.map((_, i) => r.node(i).profile.subnet), [B, B, 'syn-subnet'])
})

test('T163 batch IP refuses a worker observation on a different subnet than requested', async t => {
  const r = fixture(t)
  const B = 'bbbbbbbb-0000-4000-8000-00000000000b'
  await r.refresh()
  r.subnetOverrides.set(r.ids[0], { subnetId: 'cccccccc-0000-4000-8000-00000000000c' })
  r.subnetOverrides.set(r.ids[2], { oldSubnetId: 'dddddddd-0000-4000-8000-00000000000d' })
  const members = [{ nodeUuid: r.ids[0], ip: '10.83.0.51', subnetId: B }, { nodeUuid: r.ids[2], ip: '10.82.0.60' }]
  const preflight = await r.fleet.batchPreflight({ members }, 'ip')
  assert.equal(preflight.eligible, false)
  assert.equal(preflight.nodes[0].reasons[0].code, 'IP_SUBNET_MISMATCH')
  assert.equal(preflight.nodes[1].reasons[0].code, 'IP_NETWORK_READ_FAILED')
  // A subnet the Demo never read is refused even when the worker accepts it.
  r.subnetOverrides.clear()
  const unknown = await r.fleet.batchPreflight({ members: [{ nodeUuid: r.ids[0], ip: '10.83.0.51', subnetId: B }] }, 'ip')
  assert.equal(unknown.nodes[0].reasons[0].code, 'IP_SUBNET_UNKNOWN')
  r.subnetOverrides.set(r.ids[0], { subnetId: B })
  const auto = await r.fleet.batchPreflight({ members: [{ nodeUuid: r.ids[0], ip: '10.83.0.51' }] }, 'ip')
  assert.equal(auto.nodes[0].reasons[0].code, 'IP_SUBNET_UNKNOWN', 'an auto-matched unread subnet is refused too')
  r.fleet.store.set('deploySubnetObserved:' + B, { gateway: '10.83.0.1', dns: [], netmask: '255.255.255.128' })
  const known = await r.fleet.batchPreflight({ members: [{ nodeUuid: r.ids[0], ip: '10.83.0.51' }] }, 'ip')
  assert.equal(known.eligible, true, 'the worker may place a new IP on a known subnet without naming it')
  assert.equal(known.nodes[0].subnetId, B)
  await assert.rejects(Promise.resolve().then(() => r.fleet.batchPreflight({ members: [{ nodeUuid: r.ids[0], ip: '10.83.0.51', subnetId: 'nope' }] }, 'ip')),
    { code: 'BATCH_INPUT_INVALID' })
  assert.equal(r.writes().length, 0)
})
