import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'
import { Store } from '../server/store.mjs'

function refreshRig({ pending = false } = {}) {
  const ids = [randomUUID(), randomUUID(), randomUUID()], refreshed = []
  const controllers = new Map(ids.map(id => [id, { refreshPromise: null, catalogPromise: null, refresh: async () => { refreshed.push(id) } }]))
  return { ids, refreshed, controllers, fleet: { controllers, administrativePending: () => pending, batchRefresh: Fleet.prototype.batchRefresh,
    batchBeforeConfirm: Fleet.prototype.batchBeforeConfirm,
    batchDatabase: () => ({ plan: id => id === 'known' ? { plan: { members: [{ nodeUuid: ids[0] }] } } : null }) } }
}

test('batch refresh re-reads only the named known nodes and tolerates a failed read', async () => {
  const r = refreshRig()
  r.controllers.get(r.ids[1]).refresh = async () => { r.refreshed.push(r.ids[1]); throw new Error('synthetic') }
  await r.fleet.batchRefresh([r.ids[0].toUpperCase(), r.ids[1], randomUUID(), 'not-a-uuid', null])
  assert.deepEqual(new Set(r.refreshed), new Set([r.ids[0], r.ids[1]]))
  await r.fleet.batchRefresh('not-an-array')
  assert.equal(r.refreshed.length, 2)
})

test('batch refresh does nothing while administrative work is pending', async () => {
  const r = refreshRig({ pending: true })
  await r.fleet.batchRefresh(r.ids)
  assert.deepEqual(r.refreshed, [])
})

test('before confirm re-reads plan members and waits for every in-flight read on any node', async () => {
  const r = refreshRig()
  let settled = false, release
  r.controllers.get(r.ids[2]).catalogPromise = new Promise(resolve => { release = resolve })
  const waiting = r.fleet.batchBeforeConfirm({ planId: 'known' }).then(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(r.refreshed, [r.ids[0]])
  assert.equal(settled, false)
  release()
  await waiting
  assert.equal(settled, true)
})

test('before confirm leaves an unknown or malformed plan for batchConfirm to reject', async () => {
  const r = refreshRig()
  await r.fleet.batchBeforeConfirm({ planId: 'missing' })
  r.fleet.batchDatabase = () => { throw new Error('synthetic bind failure') }
  await r.fleet.batchBeforeConfirm({ planId: {} })
  assert.deepEqual(r.refreshed, [])
})

test('plan and confirm routes re-read before the synchronous freshness decision', async t => {
  const order = [], csrf = 'synthetic-csrf', nodeUuid = randomUUID()
  const fake = {
    async batchRefresh(ids) { order.push(['refresh', ids]) }, async batchBeforeConfirm(value) { order.push(['before', value.planId]) },
    batchPlan() { order.push(['plan']); return {} }, batchConfirm() { order.push(['confirm']); return { batchId: 'synthetic' } },
  }
  const api = createApi(fake, { port: 0, batchEnabled: true, auth: { getSessionFromRequest: () => ({ username: 'synthetic-user', csrf }) } })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => api.close(resolve)))
  const post = (path, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: api.address().port, method: 'POST', path: '/demo-api/batch-deploy/' + path,
      headers: { 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', reject); req.end(JSON.stringify(body))
  })
  assert.equal(await post('plans', { members: [{ nodeUuid }, null] }), 200)
  assert.equal(await post('execute', { planId: 'synthetic-plan' }), 202)
  assert.deepEqual(order, [['refresh', [nodeUuid, undefined]], ['plan'], ['before', 'synthetic-plan'], ['confirm']])
})

function seedJob(store, action, status = 'completed') {
  const id = randomUUID(), planId = randomUUID()
  store.plan({ id: planId, action, cycleNumber: store.cycleNumber() })
  store.begin({ id, action, title: action, planId, idem: randomUUID() })
  store.status(id, status)
  return id
}

function rig(t) {
  const fleet = Object.assign(Object.create(Fleet.prototype), {
    store: new Store(':memory:'),
    controllers: new Map(),
    executingNodes: new Set(),
    claimed: false,
    batchBurninPolicy: {},
  })
  const imageId = randomUUID()
  const image = { id: imageId, sha512: 'a'.repeat(128), raidImageReady: true }
  const bridge = { invoke() { assert.fail('preflight must not call a worker') } }
  const nodes = ['A', 'B'].map((label, index) => {
    const nodeUuid = randomUUID()
    const profile = {
      nodeUuid, nodeName: 'node-' + label, inventoryOnly: false, ip: '192.0.2.' + (10 + index),
      mac: '02:00:00:00:00:0' + (index + 1), approvedImages: [{ id: imageId, sha512: image.sha512 }],
      disks: [{ wwn: 'eui.synthetic-' + label }],
    }
    const store = new Store(':memory:')
    const checkedAt = new Date().toISOString()
    store.set('enrolled', true)
    store.set('snapshot', {
      checkedAt,
      node: { uuid: nodeUuid, name: profile.nodeName, provision_state: 'available', power_state: 'power off',
        deploy_interface: 'direct', maintenance: false, automated_clean: false },
      vifs: [{ ID: randomUUID() }],
    })
    store.set('inventory', { report: { node_uuid: nodeUuid, captured_at: checkedAt } })
    store.set('catalog', { checkedAt, images: [image], error: null })
    seedJob(store, 'ready')
    const controller = { store, profile, hardwareEnabled: true, connected: true, checkedAt, bridge }
    fleet.controllers.set(nodeUuid, controller)
    return controller
  })
  t.after(() => {
    for (const node of nodes) node.store.close()
    fleet.store.close()
  })
  const input = { nodeUuids: nodes.map(node => node.profile.nodeUuid), imageId }
  return { fleet, nodes, input, image, inspect: () => fleet.batchPreflight(input) }
}

const codes = issues => issues.map(issue => issue.code)
const changeCount = store => store.db.prepare('SELECT total_changes() AS count').get().count

test('preflight returns ordered eligible rows, shared image and explicit direct targets with zero Store writes', t => {
  const { fleet, nodes, input, inspect } = rig(t)
  const stores = [fleet.store, ...nodes.map(node => node.store)]
  const before = stores.map(changeCount)
  const result = inspect()
  assert.equal(result.eligible, true)
  assert.equal(result.imageId, input.imageId)
  assert.deepEqual(result.nodes.map(row => row.nodeUuid), input.nodeUuids)
  for (const [index, row] of result.nodes.entries()) {
    assert.equal(row.configDrive, 'pending-template')
    assert.deepEqual(row.reasons, [])
    assert.deepEqual(codes(row.warnings), [])
    assert.deepEqual(row.storageTargets, [{ kind: 'disk', memberWwns: [nodes[index].profile.disks[0].wwn] }])
    assert.deepEqual(nodes[index].store.jobs().map(job => job.action), ['ready'])
  }
  assert.deepEqual(stores.map(changeCount), before)
})

test('preflight keeps stale or busy nodes isolated and reports missing nodes without fallback', t => {
  const { fleet, nodes: [node], input, inspect } = rig(t)
  const snapshot = node.store.get('snapshot')
  node.store.set('snapshot', { ...snapshot, checkedAt: new Date(Date.now() - 61_000).toISOString() })
  node.store.set('inventory', { report: { node_uuid: node.profile.nodeUuid, captured_at: new Date(Date.now() - 31 * 60_000).toISOString() } })
  const running = seedJob(node.store, 'inspect', 'queued')
  input.nodeUuids.push(randomUUID())
  for (const status of ['queued', 'running', 'unknown']) {
    node.store.status(running, status)
    const result = inspect()
    assert.equal(result.eligible, false)
    assert.deepEqual(result.nodes.map(row => row.eligible), [false, true, false])
    assert.deepEqual(codes(result.nodes[0].reasons), [
      status === 'unknown' ? 'JOB_UNKNOWN' : 'JOB_IN_PROGRESS', 'SNAPSHOT_REFRESH_REQUIRED', 'INVENTORY_STALE',
    ])
    assert.deepEqual(codes(result.nodes[2].reasons), ['NODE_NOT_FOUND'])
  }
  node.store.status(running, 'completed')
  node.store.set('snapshot', snapshot)
  fleet.executingNodes.add(node.profile.nodeUuid)
  assert.ok(codes(inspect().nodes[0].reasons).includes('JOB_IN_PROGRESS'))
})

test('preflight requires enrollment, a deployable lifecycle step, idle direct node and single VIF', t => {
  const { nodes: [first, second], inspect } = rig(t)
  first.store.set('enrolled', false)
  first.profile.inventoryOnly = true
  const snapshot = first.store.get('snapshot')
  first.store.set('snapshot', { ...snapshot, node: { ...snapshot.node, power_state: 'power on' }, vifs: [] })
  seedJob(second.store, 'deploy', 'failed')
  const result = inspect()
  assert.deepEqual(codes(result.nodes[0].reasons), [
    'NODE_NOT_ENROLLED', 'INVENTORY_ONLY', 'NODE_NOT_READY', 'VIF_REQUIRED',
  ])
  assert.deepEqual(codes(result.nodes[1].reasons), ['DEPLOY_STAGE_UNAVAILABLE'])
})

test('preflight applies RAID topology, configured member and cached image gates', t => {
  const { nodes: [node], image, inspect } = rig(t)
  const [disk] = node.profile.disks
  const second = { wwn: 'eui.synthetic-raid-second' }
  node.profile.disks.push(second, { wwn: 'eui.synthetic-raid-extra' })
  node.store.set('storageMode', 'raid1')
  node.store.set('storageReceipt', { target: { kind: 'raid', memberWwns: [second.wwn, disk.wwn] } })
  assert.ok(codes(inspect().nodes[0].reasons).includes('RAID_TOPOLOGY_UNSUPPORTED'))

  node.profile.raidTargetBindingVersion = 'aidc-os-raid-target/v1'
  const catalog = node.store.get('catalog')
  node.store.set('catalog', { ...catalog, images: [{ ...image, raidImageReady: false }] })
  assert.ok(codes(inspect().nodes[0].reasons).includes('RAID_IMAGE_NOT_READY'))
  node.store.set('catalog', catalog)
  assert.deepEqual(inspect().nodes[0].storageTargets, [{ kind: 'raid', memberWwns: [disk.wwn, second.wwn] }])
  assert.equal(inspect().nodes[0].eligible, true)

  node.store.set('storageReceipt', { target: { kind: 'raid', memberWwns: [second.wwn, 'eui.synthetic-unapproved'] } })
  node.profile.approvedImages[0].sha512 = 'b'.repeat(128)
  assert.deepEqual(codes(inspect().nodes[0].reasons), ['STORAGE_TARGET_UNAVAILABLE', 'IMAGE_NOT_APPROVED'])
})

test('preflight separates latest burnin verdict policy, manual-only result, and open session fence', t => {
  const { fleet, nodes: [first, second], inspect } = rig(t)
  first.store.set('burninLatest', { level: 2, verdict: 'fail' })
  second.store.set('burninLatest', { level: 3, verdict: 'incomplete' })
  let result = inspect()
  assert.equal(result.eligible, true)
  assert.deepEqual(result.nodes.map(row => codes(row.reasons)), [[], []])
  assert.deepEqual(result.nodes.map(row => codes(row.warnings)), [['BURNIN_FAIL'], ['BURNIN_INCOMPLETE']])
  fleet.batchBurninPolicy = { fail: 'block', incomplete: 'allow' }
  result = inspect()
  assert.deepEqual(result.nodes.map(row => codes(row.reasons)), [['BURNIN_FAIL'], []])
  assert.deepEqual(result.nodes.map(row => codes(row.warnings)), [[], []])
  fleet.batchBurninPolicy = {}
  first.store.set('burninLatest', { level: 0, verdict: 'pass' })
  second.store.set('burninLatest', { level: 2, verdict: 'warn' })
  assert.deepEqual(inspect().nodes.map(row => codes(row.warnings)), [[], ['BURNIN_WARN']])
  fleet.batchBurninPolicy = { none: 'block' }
  second.store.set('burninOpen', { level: 0 })
  assert.deepEqual(inspect().nodes.map(row => codes(row.reasons)), [['BURNIN_MANUAL_ONLY'], ['BURNIN_OPEN']])
  second.store.set('burninOpen', null)
  second.store.set('burninLatest', { level: 1, verdict: 'pass' })
  assert.deepEqual(inspect().nodes[1].warnings, [])
  fleet.batchBurninPolicy = { none: 'bad-policy' }
  assert.throws(inspect, /跑測門檻設定不符/)
})

test('preflight marks all participants in duplicate UUID, IP, MAC and VIF conflicts', t => {
  const { nodes: [first, second], input, inspect } = rig(t)
  second.profile.ip = first.profile.ip
  first.profile.mac = '02:00:00:00:00:ab'
  second.profile.mac = '02:00:00:00:00:AB'
  second.store.set('snapshot', { ...second.store.get('snapshot'), vifs: first.store.get('snapshot').vifs })
  input.nodeUuids.push(input.nodeUuids[0].toUpperCase())
  const result = inspect()
  const collisions = ['DUPLICATE_FIXED_IP', 'DUPLICATE_VIF', 'DUPLICATE_MAC']
  assert.deepEqual(result.nodes.map(row => codes(row.reasons)), [
    ['DUPLICATE_NODE_UUID', ...collisions], collisions, ['DUPLICATE_NODE_UUID', ...collisions],
  ])
  assert.equal(result.nodes.every(row => !row.eligible), true)
})

test('administrative pending blocks every selected row before accessing node stores', t => {
  const { fleet, nodes, inspect } = rig(t)
  fleet.store.set('registrationEditPending', randomUUID())
  for (const node of nodes) node.store.get = () => assert.fail('administration gate must short-circuit')
  assert.deepEqual(inspect().nodes.map(row => row.reasons), Array.from({ length: 2 }, () =>
    [{ code: 'ADMINISTRATIVE_PENDING', message: '行政工作進行中' }]))
})

test('batch preflight HTTP uses normal guards and does not route via the selected node header', async t => {
  const { fleet, input, nodes } = rig(t)
  const csrf = 'synthetic-csrf'
  fleet.forNode = () => assert.fail('batch route must not select a default controller')
  const auth = {
    getSessionFromRequest(req) {
      return req.headers.cookie === 'synthetic-session=valid' ? { username: 'synthetic-user', csrf } : null
    },
  }
  const order = [], evaluate = fleet.batchPreflight.bind(fleet)
  fleet.batchRefresh = async ids => { order.push(['refresh', ids]) }
  fleet.batchPreflight = value => { order.push(['preflight']); return evaluate(value) }
  const api = createApi(fleet, { port: 0, auth, batchEnabled:true })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => api.close(resolve)))
  const url = `http://127.0.0.1:${api.address().port}/demo-api/batch-deploy/preflight`
  function post(body = input, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: {
        Cookie: 'synthetic-session=valid', 'Content-Type': 'application/json',
        'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers,
      } }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }
  const stores = [fleet.store, ...nodes.map(node => node.store)]
  const before = stores.map(changeCount)
  const response = await post()
  assert.equal(response.status, 200)
  assert.equal(response.body.eligible, true)
  assert.deepEqual(order, [['refresh', input.nodeUuids], ['preflight']])
  assert.equal((await post(input, { Cookie: 'synthetic-session=invalid' })).status, 401)
  assert.equal((await post(input, { 'X-Demo-CSRF': 'bad' })).status, 403)
  assert.equal((await post(input, { Origin: 'https://synthetic.invalid' })).status, 403)
  assert.equal((await post(input, { Host: 'synthetic.invalid' })).status, 403)
  assert.equal((await post(input, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post({ ...input, extra: 'x'.repeat(12_100) })).status, 413)
  assert.equal((await post({ ...input, nodeUuids: [] })).status, 409)
  assert.equal((await post({ ...input, imageId: 'not-a-uuid' })).status, 409)
  assert.equal((await post({ ...input, burninPolicy: { fail: 'allow' } })).status, 409)
  assert.deepEqual(stores.map(changeCount), before)
})
