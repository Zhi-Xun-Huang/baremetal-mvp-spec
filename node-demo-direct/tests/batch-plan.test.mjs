import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { rig } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { batchDigest, createBatchPlan, verifyBatchConfirmation, MAX_BATCH_NODES } from '../server/batch-plan.mjs'
import { defaultBatchTemplate, renderBatchConfigDrives, normalizeBatchMac, normalizeBatchIPv4 } from '../server/batch-configdrive.mjs'
import { createApi } from '../server/server.mjs'

const changes = store => store.db.prepare('SELECT total_changes() AS n').get().n
const rows = db => ['batch_plans', 'batch_runs', 'batch_members'].map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n)
const confirmInput = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
function status(fn, expected, code) {
  assert.throws(fn, error => error.status === expected && (!code || error.code === code))
}

function readyRig(t, count = 2) {
  const setup = rig(t, { nodes: 1 }), { fleet } = setup
  fleet.controllers.clear()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const nodes = Array.from({ length: count }, (_, index) => {
    const store = new Store(':memory:'), nodeUuid = randomUUID()
    const profile = { nodeUuid, nodeName: 'node-' + String.fromCharCode(65 + index), inventoryOnly: false,
      ip: '10.0.0.' + (10 + index), mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0'),
      kernel: randomUUID(), ramdisk: randomUUID(), approvedImages: [{ id: image.id, sha512: image.sha512 }],
      disks: [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', size_bytes: 1e12, transport: 'nvme' }] }
    const checkedAt = new Date().toISOString()
    store.set('enrolled', true)
    store.set('snapshot', { checkedAt, node: { uuid: nodeUuid, name: profile.nodeName, provision_state: 'available',
      power_state: 'power off', deploy_interface: 'direct', maintenance: false, automated_clean: false }, vifs: [{ ID: randomUUID() }] })
    store.set('inventory', { report: { node_uuid: nodeUuid, captured_at: checkedAt, run_id: randomUUID() } })
    store.set('catalog', { checkedAt, images: [image], error: null })
    const planId = randomUUID(), id = randomUUID()
    store.plan({ id: planId, action: 'ready', cycleNumber: 1 })
    store.begin({ id, planId, action: 'ready', title: 'ready', idem: randomUUID() })
    store.status(id, 'completed')
    const controller = { store, profile, connected: true, checkedAt, hardwareEnabled: true, shutdown() {},
      bridge: { invoke() { assert.fail('S2 must not call any bridge') } } }
    fleet.controllers.set(nodeUuid, controller)
    return controller
  })
  const input = { imageId: image.id, members: nodes.map(node => ({ nodeUuid: node.profile.nodeUuid,
    storageTarget: { kind: 'disk', memberWwns: [node.profile.disks[0].wwn] } })), template: defaultBatchTemplate(),
    namingRule: { prefix: 'node-', startIndex: 1, padWidth: 2 } }
  fleet.batchEnabled = true
  fleet.batchDispatcher = () => ({ start() {} }) // Exercise confirmation synchronously in this fixture.
  return { ...setup, nodes, input, image, counts: () => [changes(fleet.store), ...nodes.map(node => changes(node.store))] }
}

test('new batch ConfigDrives use persisted deployment subnet settings', t => {
  const {fleet,input}=readyRig(t)
  fleet.store.set(fleet.deploySubnet.networkKey,{gateway:'10.0.0.254',dns:['10.0.0.4'],netmask:'255.255.254.0'})
  const {plan}=fleet.batchPlan(input,'operator')
  for (const drive of fleet.batchDatabase().plan(plan.id).plan.configDrives) {
    const network=JSON.parse(drive.text).network_data
    assert.equal(network.networks[0].netmask,'255.255.254.0')
    assert.equal(network.networks[0].routes[0].gateway,'10.0.0.254')
    assert.deepEqual(network.services,[{type:'dns',address:'10.0.0.4'}])
  }
})

test('plans freeze explicit node parameters and confirm pending members with zero node Store writes or jobs', t => {
  const { fleet, nodes, input, counts, calls } = readyRig(t)
  nodes[1].profile.disks.push({ ...nodes[1].profile.disks[0], wwn: 'eui.synthetic-raid-second', serial: 'SYN-RAID-SECOND' })
  nodes[1].store.set('storageMode', 'raid1')
  const target = { kind: 'raid', memberWwns: nodes[1].profile.disks.map(d => d.wwn).sort() }
  nodes[1].store.set('storageReceipt', { target })
  input.members[1].storageTarget = target
  input.concurrency = 4
  const before = counts(), jobs = nodes.map(node => node.store.jobs())
  const response = fleet.batchPlan(input, 'operator-A'), { plan } = response
  assert.equal(response.eligible, true)
  assert.equal(plan.confirmation, 'DEPLOY 2')
  assert.equal(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt), 120000)
  assert.equal(plan.concurrency, 4)
  assert.deepEqual(plan.members.map(member => member.hostname), ['node-01', 'node-02'])
  assert.deepEqual(plan.members[1].storageTarget, target)
  const saved = fleet.batchDatabase().plan(plan.id).plan
  assert.equal(saved.request.template, input.template)
  for (const [index, member] of plan.members.entries()) {
    assert.equal(member.inventoryRun, nodes[index].store.get('inventory').report.run_id)
    assert.equal(member.configDrive.sha256, saved.configDrives[index].sha256)
    assert.equal(member.profileHash, batchDigest(nodes[index].profile))
  }
  const { batchId } = fleet.batchConfirm(confirmInput(plan), 'operator-A')
  const batch = fleet.batchGet(batchId)
  assert.equal(batch.status, 'confirmed')
  assert.deepEqual(batch.members.map(member => member.status), ['pending', 'pending'])
  assert.ok(batch.members.every(member => member.jobId === null && member.childPlanId === null))
  assert.deepEqual(nodes.map(node => node.store.jobs()), jobs)
  assert.deepEqual(counts(), before)
  assert.deepEqual(calls, [])
  assert.deepEqual(rows(fleet.batchDatabase().db), [1, 1, 2])
  assert.equal(fleet.batchDatabase().plan(plan.id).consumed, true)
  assert.doesNotMatch(JSON.stringify({ response, batch }), /AAAASYNTHETIC_OPS_KEY|cloud-config|"text"|"template"|privatePlan/)
})

test('T121 manual execute remembers only a newly confirmed exact template and clears it on deletion', t => {
  const {fleet,input,nodes}=readyRig(t,1)
  const templates=fleet.batchConfigDriveTemplates(), marker='SYN_TEMPLATE_EXEC_817'
  const text=input.template+'# '+marker+'\n'
  const saved=templates.mutate('create',undefined,{name:'Remembered',text})
  const other=templates.mutate('create',undefined,{name:'Other',text:input.template})
  const operator='operator-A'
  const planFor=template=>fleet.batchPlan({...input,template},operator).plan
  const first=confirmInput(planFor(input.template))
  assert.equal(templates.list().lastUsedId,null)
  assert.throws(()=>fleet.batchConfirm({...first,overwriteDisks:false},operator))
  assert.equal(templates.list().lastUsedId,null)
  const accepted=fleet.batchConfirm(first,operator)
  assert.equal(templates.list().lastUsedId,other.id)
  const release=id=>{fleet.batchDatabase().cancel(id);fleet.batchDatabase().finish(id)}
  release(accepted.batchId)
  const edited=fleet.batchConfirm(confirmInput(planFor(text+'# edited\n')),operator)
  assert.equal(templates.list().lastUsedId,other.id)
  release(edited.batchId)
  const exact=fleet.batchConfirm(confirmInput(planFor(text)),operator)
  assert.equal(templates.list().lastUsedId,saved.id)
  const publicData={list:fleet.batchList(),batch:fleet.batchGet(exact.batchId),jobs:nodes[0].store.jobs()}
  assert.equal(JSON.stringify(publicData).includes(marker),false)
  assert.equal(fleet.batchConfirm(first,operator).batchId,accepted.batchId)
  assert.equal(templates.list().lastUsedId,saved.id)
  templates.mutate('delete',saved.id,{})
  assert.equal(templates.list().lastUsedId,null)
})

test('canonical digest is independent of object key order and covers every frozen leaf', t => {
  const { fleet, input } = readyRig(t)
  const options = { now: Date.now(), id: randomUUID(), ipaBaseline: { kernel: randomUUID(), revision: 'synthetic-1' } }
  const first = createBatchPlan(input, 'operator-A', fleet, options).plan
  const second = createBatchPlan(JSON.parse(JSON.stringify(input)), 'operator-A', fleet, options).plan
  assert.equal(first.digest, second.digest)
  const { digest, ...frozen } = first
  const reverse = value => Array.isArray(value) ? value.map(reverse) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, val]) => [key, reverse(val)])) : value
  assert.equal(batchDigest(reverse(frozen)), digest)
  function checkLeaves(value, path = []) {
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) checkLeaves(child, [...path, key])
    } else {
      const changed = structuredClone(frozen)
      const parent = path.slice(0, -1).reduce((object, key) => object[key], changed)
      parent[path.at(-1)] = typeof value === 'number' ? value + 1 : String(value) + '-changed'
      assert.notEqual(batchDigest(changed), digest, path.join('.'))
    }
  }
  checkLeaves(frozen)
  const changedIpa = createBatchPlan(input, 'operator-A', fleet, { ...options, ipaBaseline: { ...options.ipaBaseline, revision: 'synthetic-2' } }).plan
  assert.notEqual(changedIpa.digest, digest)
  const privatePlan = createBatchPlan(input, 'operator-A', fleet, options).privatePlan
  verifyBatchConfirmation(privatePlan, confirmInput(first), 'operator-A', fleet, options)
  status(() => verifyBatchConfirmation(privatePlan, confirmInput(first), 'operator-A', fleet,
    { ...options, ipaBaseline: { ...options.ipaBaseline, revision: 'synthetic-2' } }), 409, 'BATCH_PLAN_DRIFT')
})

test('invalid inputs and unsafe templates write no plans or node data and never echo template content', t => {
  const { fleet, input, counts } = readyRig(t)
  const before = counts()
  for (const invalid of [
    { ...input, members: [] }, { ...input, members: [...input.members, input.members[0]] },
    { ...input, members: Array.from({ length: MAX_BATCH_NODES + 1 }, () => ({ ...input.members[0], nodeUuid: randomUUID() })) },
    ...[0, 5, -1, '2'].map(concurrency => ({ ...input, concurrency })),
    { ...input, extra: 'no' }, { ...input, template: '#cloud-config\nusers: [BROKEN-SECRET' },
    { ...input, template: '#cloud-config\nusers:\n - name: ops\n   passwd: SYN-PLAINTEXT-SECRET\n   lock_passwd: false\n' },
    ...['password: SYN-PLAINTEXT-SECRET', 'chpasswd:\n  list: |\n    ops:SYN-PLAINTEXT-SECRET',
      'chpasswd:\n  users:\n   - name: ops\n     password: SYN-PLAINTEXT-SECRET\n     type: text',
      'users:\n - name: ops\n   ssh_authorized_keys: [synthetic-key]\n   plain_text_passwd: SYN-PLAINTEXT-SECRET']
      .map(body => ({ ...input, template: '#cloud-config\n' + body + '\n' })),
    { ...input, members: [{ ...input.members[0], storageTarget: { kind: 'disk', memberWwns: ['unknown'] } }] },
    { ...input, members: input.members.map(member => ({ ...member, hostname: 'duplicate' })), namingRule: undefined },
  ]) {
    assert.throws(() => fleet.batchPlan(invalid, 'operator-A'), error => error.status === 400 && !/SECRET/.test(error.message))
  }
  assert.deepEqual(counts(), before)
  assert.equal(fleet.batchStore, undefined)
  const node = fleet.controllers.get(input.members[0].nodeUuid)
  node.connected = false
  const blocked = fleet.batchPlan(input, 'operator-A')
  assert.equal(blocked.eligible, false)
  assert.equal(blocked.plan, null)
  assert.equal(blocked.nodes[1].eligible, true)
  assert.equal(fleet.batchStore, undefined)
})

test('every changed deployment baseline rejects the whole confirmation without consuming the plan', async t => {
  const mutations = {
    snapshot: node => { const s = node.store.get('snapshot'); s.node.disable_power_off = true; node.store.set('snapshot', s) },
    inventoryRun: node => { const i = node.store.get('inventory'); i.report.run_id = randomUUID(); node.store.set('inventory', i) },
    inventoryContent: node => { const i = node.store.get('inventory'); i.report.disks = { devices: [] }; node.store.set('inventory', i) },
    vif: node => { const s = node.store.get('snapshot'); s.vifs[0].ID = randomUUID(); node.store.set('snapshot', s) },
    image: node => { const c = node.store.get('catalog'); c.images[0].name = 'changed-os'; node.store.set('catalog', c) },
    ipa: node => { node.profile.ramdisk = randomUUID() },
    diskSerial: node => { node.profile.disks[0].serial = 'CHANGED' },
    cycle: node => node.store.set('cycleNumber', 2),
    stale: node => { node.connected = false },
    openBurnin: node => node.store.set('burninOpen', { jobId: randomUUID() }),
  }
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, child => {
    const { fleet, nodes, input, counts } = readyRig(child)
    const { plan } = fleet.batchPlan(input, 'operator-A')
    mutate(nodes[0])
    const before = counts()
    status(() => fleet.batchConfirm(confirmInput(plan), 'operator-A'), 409, 'BATCH_PLAN_DRIFT')
    assert.equal(fleet.batchDatabase().plan(plan.id).consumed, false)
    assert.deepEqual(rows(fleet.batchDatabase().db), [1, 0, 0])
    assert.deepEqual(counts(), before)
  })
})

test('confirmation validates owner, digest, expiry, exact text and both consents', t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A'), valid = confirmInput(plan)
  status(() => fleet.batchConfirm(valid, 'operator-B'), 403)
  for (const override of [{ confirmation: 'DEPLOY 1' }, { exclusiveWindow: false }, { overwriteDisks: false }]) {
    status(() => fleet.batchConfirm({ ...valid, ...override }, 'operator-A'), 400)
  }
  status(() => fleet.batchConfirm({ ...valid, digest: '0'.repeat(64) }, 'operator-A'), 409)
  status(() => fleet.batchDatabase().confirm(valid, 'operator-A', fleet, { now: Date.parse(plan.expiresAt) }), 409, 'BATCH_PLAN_EXPIRED')
  assert.equal(fleet.batchDatabase().plan(plan.id).consumed, false)
  fleet.batchConfirm(valid, 'operator-A')
  status(() => fleet.batchConfirm({ ...valid, idempotencyKey: randomUUID() }, 'operator-A'), 409, 'BATCH_PLAN_UNAVAILABLE')
})

test('default plans use one slot and permit closed failed or incomplete burn-in results with warnings', t => {
  const { fleet, input, nodes } = readyRig(t)
  for (const verdict of ['warn', 'fail', 'incomplete']) {
    nodes[0].store.set('burninLatest', { level: 2, verdict })
    const { plan, eligible } = fleet.batchPlan(input, 'operator-A')
    assert.equal(eligible, true)
    assert.equal(plan.concurrency, 1)
    assert.equal(plan.members[0].warnings[0].code, 'BURNIN_' + verdict.toUpperCase())
  }
})

test('explicit hostnames are normalized before uniqueness checks and frozen into ConfigDrive', t => {
  const { fleet, input } = readyRig(t)
  const explicit = { ...input, namingRule: undefined, members: input.members.map((member, index) => ({ ...member, hostname: ' node-' + index + ' ' })) }
  const { plan } = fleet.batchPlan(explicit, 'operator-A')
  assert.deepEqual(plan.members.map(member => member.hostname), ['node-0', 'node-1'])
  explicit.members[1].hostname = 'NODE-0'
  status(() => fleet.batchPlan(explicit, 'operator-A'), 400)
})

test('idempotency replay returns the same batch after expiry and conflicts on changed request or operator', t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A'), valid = confirmInput(plan)
  const first = fleet.batchConfirm(valid, 'operator-A'), db = fleet.batchDatabase()
  assert.deepEqual(db.confirm(valid, 'operator-A', fleet, { now: Date.parse(plan.expiresAt) + 1000 }), first)
  assert.deepEqual(rows(db.db), [1, 1, 2])
  for (const override of [{ digest: 'a'.repeat(64) }, { confirmation: 'DEPLOY 9' }, { overwriteDisks: false }, { planId: randomUUID() }]) {
    status(() => fleet.batchConfirm({ ...valid, ...override }, 'operator-A'), 409, 'BATCH_IDEMPOTENCY_CONFLICT')
  }
  status(() => fleet.batchConfirm(valid, 'operator-B'), 409)
})

test('persistent reservations exclude overlapping batches but allow disjoint nodes across DB connections', t => {
  const { fleet, input } = readyRig(t, 3)
  const { plan: first } = fleet.batchPlan({ ...input, members: input.members.slice(0, 2) }, 'operator-A')
  const { plan: overlap } = fleet.batchPlan({ ...input, members: input.members.slice(1) }, 'operator-A')
  fleet.batchConfirm(confirmInput(first), 'operator-A')
  const other = new BatchStore(fleet.store)
  t.after(() => other.close())
  status(() => other.confirm(confirmInput(overlap), 'operator-A', fleet), 409, 'BATCH_NODE_RESERVED')
  assert.equal(other.plan(overlap.id).consumed, false)
  const { plan: disjoint } = fleet.batchPlan({ ...input, members: input.members.slice(2) }, 'operator-A')
  other.confirm(confirmInput(disjoint), 'operator-A', fleet)
  assert.deepEqual(rows(other.db), [3, 2, 3])
})

test('SQLite reopens preserve plans, batches and reservations, and failed member insert rolls back the entire confirmation', t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A'), valid = confirmInput(plan)
  const original = fleet.batchDatabase()
  original.close()
  fleet.batchStore = new BatchStore(fleet.store)
  const reopened = fleet.batchDatabase()
  assert.equal(reopened.plan(plan.id).plan.digest, plan.digest)
  status(() => reopened.confirm(valid, 'operator-A', fleet, { now: Date.parse(plan.expiresAt) }), 409)
  reopened.db.exec("CREATE TRIGGER synthetic_insert_failure BEFORE INSERT ON batch_members WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'synthetic failure'); END")
  assert.throws(() => fleet.batchConfirm(valid, 'operator-A'))
  assert.deepEqual(rows(reopened.db), [1, 0, 0])
  assert.equal(reopened.plan(plan.id).consumed, false)
  reopened.db.exec('DROP TRIGGER synthetic_insert_failure')
  const batch = fleet.batchConfirm(valid, 'operator-A')
  reopened.close()
  fleet.batchStore = new BatchStore(fleet.store)
  assert.equal(fleet.batchGet(batch.batchId).status, 'confirmed')
  assert.deepEqual(fleet.batchConfirm(valid, 'operator-A'), batch)
})

test('shared MAC and numeric IPv4 normalization align preflight, collision checks and rendered ConfigDrive', t => {
  const { fleet, nodes, input } = readyRig(t)
  assert.equal(normalizeBatchMac('02-AA-00-00-00-01'), '02:aa:00:00:00:01')
  assert.equal(normalizeBatchIPv4('010.000.000.010'), '10.0.0.10')
  nodes[0].profile.mac = '02-AA-00-00-00-01'
  nodes[0].profile.ip = '010.000.000.010'
  const { plan } = fleet.batchPlan(input, 'operator-A')
  const raw = JSON.parse(fleet.batchDatabase().plan(plan.id).plan.configDrives[0].text)
  assert.equal(raw.network_data.links[0].ethernet_mac_address, '02:aa:00:00:00:01')
  assert.equal(raw.network_data.networks[0].ip_address, '10.0.0.10')
  nodes[1].profile.ip = '10.0.0.10'
  nodes[1].profile.mac = '02:aa:00:00:00:01'
  const result = fleet.batchPreflight({ nodeUuids: input.members.map(m => m.nodeUuid), imageId: input.imageId })
  for (const row of result.nodes) assert.ok(row.reasons.some(r => r.code === 'DUPLICATE_FIXED_IP') && row.reasons.some(r => r.code === 'DUPLICATE_MAC'))
  assert.equal(renderBatchConfigDrives({ templateUserData: input.template, nodes: nodes.map(n => n.profile) }).ok, false)
})

test('batch HTTP routes enforce feature flag, session ownership, body limits, CSRF and bypass selected node routing', async t => {
  const { fleet, input, counts } = readyRig(t)
  fleet.forNode = () => assert.fail('batch routes must not select a node')
  const csrf = 'synthetic-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: req.headers.cookie, csrf } : null }
  fleet.batchRefresh = async () => {}; fleet.batchBeforeConfirm = async () => {}
  const api = createApi(fleet, { port: 0, auth, batchEnabled: true })
  const originalFlag = process.env.AIDC_BATCH
  delete process.env.AIDC_BATCH
  const disabled = createApi(fleet, { port: 0, auth, batchEnabled:false })
  if (originalFlag !== undefined) process.env.AIDC_BATCH = originalFlag
  for (const server of [api, disabled]) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
  }
  function call(path, body, headers = {}, server = api, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/batch-deploy/' + path,
        method, headers: { Cookie: 'operator-A', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf,
          'X-Demo-Node': randomUUID(), ...headers } }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  const before = counts()
  const response = await call('plans', { ...input, template: input.template + '\n# ' + 'x'.repeat(15000) })
  assert.equal(response.status, 200)
  const plan = response.body.plan, confirmation = confirmInput(plan)
  assert.equal((await call('execute', confirmation, { Cookie: 'operator-B' })).status, 403)
  assert.equal((await call('plans', input, { Cookie: '' })).status, 401)
  assert.equal((await call('plans', input, { Origin: 'https://synthetic.invalid' })).status, 403)
  assert.equal((await call('plans', input, { Host: 'synthetic.invalid' })).status, 403)
  assert.equal((await call('execute', confirmation, { 'X-Demo-CSRF': 'wrong' })).status, 403)
  assert.equal((await call('plans', input, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await call('plans', { ...input, template: 'x'.repeat(1024 * 1024) })).status, 413)
  assert.equal((await call('plans', { ...input, members: [] })).status, 400)
  const invalid = await call('plans', { ...input, template: '#cloud-config\nusers: [SYN-PRIVATE-TEXT' })
  assert.equal(invalid.status, 400)
  assert.doesNotMatch(JSON.stringify(invalid), /SYN-PRIVATE-TEXT/)
  for (const path of ['plans', 'execute']) assert.equal((await call(path, input, {}, disabled)).status, 404)
  assert.equal((await call('preflight', { nodeUuids: input.members.map(m => m.nodeUuid), imageId: input.imageId }, {}, disabled)).status, 404)
  const executed = await call('execute', confirmation)
  assert.equal(executed.status, 202)
  const read = await call('batches/' + executed.body.batchId, undefined, {}, api, 'GET')
  assert.equal(read.status, 200)
  assert.equal(read.body.status, 'confirmed')
  assert.equal((await call('batches/' + randomUUID(), undefined, {}, api, 'GET')).status, 404)
  assert.deepEqual(counts(), before)
})

test('batch list shows confirmed batches newest first with a default template and creates no tables before first use', t => {
  const { fleet, input } = readyRig(t)
  const before = fleet.batchList()
  assert.deepEqual(before.batches, [])
  assert.match(before.defaultTemplate, /^#cloud-config/)
  const { plan } = fleet.batchPlan(input, 'operator-A')
  const { batchId } = fleet.batchConfirm(confirmInput(plan), 'operator-A')
  const listed = fleet.batchList().batches
  assert.deepEqual(listed.map(batch => batch.batchId), [batchId])
  assert.equal(JSON.stringify(listed).includes(input.template), false)
})

test('T163 mixed-subnet batch_deploy renders each ConfigDrive with its node subnet and keeps members digest-clean', t => {
  const { fleet, nodes, input } = readyRig(t)
  const secondary = 'bbbbbbbb-0000-4000-8000-00000000000b'
  fleet.store.set(fleet.deploySubnet.networkKey, { gateway: '10.0.0.254', dns: ['10.0.0.4'], netmask: '255.255.254.0' })
  fleet.store.set('deploySubnetObserved:' + secondary, { gateway: '10.0.8.1', dns: ['10.0.8.53'], netmask: '255.255.255.128' })
  nodes[0].profile.subnet = fleet.deploySubnet.primarySubnetId
  nodes[1].profile.subnet = secondary
  const { plan } = fleet.batchPlan(input, 'operator')
  assert.ok(plan.members.every(member => !('networkDefaults' in member)))
  const drives = fleet.batchDatabase().plan(plan.id).plan.configDrives
  const network = id => JSON.parse(drives.find(drive => drive.nodeUuid === id).text).network_data
  const [first, second] = nodes.map(node => network(node.profile.nodeUuid))
  assert.equal(first.networks[0].netmask, '255.255.254.0')
  assert.equal(first.networks[0].routes[0].gateway, '10.0.0.254')
  assert.equal(second.networks[0].netmask, '255.255.255.128')
  assert.equal(second.networks[0].routes[0].gateway, '10.0.8.1')
  assert.deepEqual(second.services, [{ type: 'dns', address: '10.0.8.53' }])
})
