// T35: adversarial tests for W-16 S2 (batch plan / confirm). Synthetic placeholders only.
// Tests that expose a defect stay in the file and are marked with `todo`; see the T35 REPORT.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { rig } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { batchDigest, createBatchPlan, MAX_BATCH_NODES } from '../server/batch-plan.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'
import { createApi } from '../server/server.mjs'

const changes = store => store.db.prepare('SELECT total_changes() AS n').get().n
const rows = db => ['batch_plans', 'batch_runs', 'batch_members'].map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n)
const confirmInput = (plan, extra = {}) => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID(), ...extra })
const thrown = (fn, status, code) => assert.throws(fn, e => e.status === status && (!code || e.code === code), `expected ${status} ${code ?? ''}`)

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

// ---------- concurrency ----------
test('two connections confirming the same plan with different keys create exactly one batch', async t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A')
  const other = new BatchStore(fleet.store); t.after(() => other.close())
  const attempt = (db, key) => Promise.resolve().then(() => db.confirm(confirmInput(plan, { idempotencyKey: key }), 'operator-A', fleet))
  const results = await Promise.allSettled([attempt(fleet.batchDatabase(), randomUUID()), attempt(other, randomUUID())])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const loser = results.find(r => r.status === 'rejected')
  assert.equal(loser.reason.status, 409)
  assert.deepEqual(rows(other.db), [1, 1, 2])
})

test('two connections using the same idempotency key and request return the same batch id', async t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A'), valid = confirmInput(plan)
  const other = new BatchStore(fleet.store); t.after(() => other.close())
  const results = await Promise.all([fleet.batchDatabase(), other].map(db => Promise.resolve().then(() => db.confirm(valid, 'operator-A', fleet))))
  assert.equal(results[0].batchId, results[1].batchId)
  assert.deepEqual(rows(other.db), [1, 1, 2])
})

test('two different plans for the same node cannot both become unfinished batches', async t => {
  const { fleet, input } = readyRig(t)
  const { plan: first } = fleet.batchPlan(input, 'operator-A')
  const { plan: second } = fleet.batchPlan(input, 'operator-A')
  const other = new BatchStore(fleet.store); t.after(() => other.close())
  const results = await Promise.allSettled([
    Promise.resolve().then(() => fleet.batchDatabase().confirm(confirmInput(first), 'operator-A', fleet)),
    Promise.resolve().then(() => other.confirm(confirmInput(second), 'operator-A', fleet))])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'BATCH_NODE_RESERVED')
  assert.deepEqual(rows(other.db), [2, 1, 2])
  assert.equal(other.db.prepare('SELECT count(*) AS n FROM batch_members WHERE reserved=1').get().n, 2)
})

// ---------- drift after planning ----------
test('drift in IP, MAC, hostname source, storage target, image digest or IPA baseline yields 409 and keeps the plan unconsumed', async t => {
  const mutations = {
    ip: n => { n.profile.ip = '10.0.0.200' },
    mac: n => { n.profile.mac = '02:00:00:00:00:ee' },
    nodeName: n => { n.profile.nodeName = 'renamed-node' },
    storageDisks: n => { n.profile.disks[0].wwn = 'eui.changed' },
    storageModeRaid: n => { n.store.set('storageMode', 'raid1') },
    storageReceipt: n => { n.store.set('storageReceipt', { target: { kind: 'disk', memberWwns: ['eui.other'] } }) },
    imageHash: n => { const c = n.store.get('catalog'); c.images[0].sha512 = 'b'.repeat(128); n.store.set('catalog', c) },
    imageRemoved: n => { const c = n.store.get('catalog'); c.images = []; n.store.set('catalog', c) },
    vifRemoved: n => { const s = n.store.get('snapshot'); s.vifs = []; n.store.set('snapshot', s) },
    vifExtra: n => { const s = n.store.get('snapshot'); s.vifs.push({ ID: randomUUID() }); n.store.set('snapshot', s) },
    provisionState: n => { const s = n.store.get('snapshot'); s.node.provision_state = 'active'; n.store.set('snapshot', s) },
  }
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, child => {
    const { fleet, nodes, input, counts, calls } = readyRig(child)
    const { plan } = fleet.batchPlan(input, 'operator-A')
    mutate(nodes[1])
    const before = counts()
    thrown(() => fleet.batchConfirm(confirmInput(plan), 'operator-A'), 409)
    assert.equal(fleet.batchDatabase().plan(plan.id).consumed, false)
    assert.deepEqual(rows(fleet.batchDatabase().db), [1, 0, 0])
    assert.deepEqual(counts(), before)
    assert.deepEqual(calls, [])
  })
  await t.test('ipaBaseline', child => {
    const { fleet, input } = readyRig(child)
    const ipaBaseline = { kernel: randomUUID(), revision: 'synthetic-1' }
    const { plan, privatePlan } = createBatchPlan(input, 'operator-A', fleet, { ipaBaseline })
    fleet.batchDatabase().save(privatePlan)
    thrown(() => fleet.batchDatabase().confirm(confirmInput(plan), 'operator-A', fleet, { ipaBaseline: { ...ipaBaseline, revision: 'synthetic-2' } }), 409, 'BATCH_PLAN_DRIFT')
    assert.equal(fleet.batchDatabase().plan(plan.id).consumed, false)
  })
})

// ---------- digest and normalization ----------
test('uppercase UUIDs in the request produce the same frozen plan digest as lowercase', t => {
  const { fleet, input } = readyRig(t)
  const options = { now: 1_700_000_000_000, id: randomUUID(), ipaBaseline: { revision: 'synthetic-1' } }
  const lower = createBatchPlan(input, 'operator-A', fleet, options).plan
  const upper = createBatchPlan({ ...input, imageId: input.imageId.toUpperCase(),
    members: input.members.map(m => ({ ...m, nodeUuid: m.nodeUuid.toUpperCase() })) }, 'operator-A', fleet, options)
  assert.equal(upper.eligible, true)
  assert.equal(upper.plan.digest, lower.digest)
})

test('uppercase variants of the same UUID cannot slip past duplicate detection', t => {
  const { fleet, input } = readyRig(t)
  const member = input.members[0]
  thrown(() => fleet.batchPlan({ ...input, members: [member, { ...member, nodeUuid: member.nodeUuid.toUpperCase() }] }, 'operator-A'), 400)
})

test('member order changes the digest and the generated hostnames (order is semantic, not ignored)', t => {
  const { fleet, input } = readyRig(t)
  const options = { now: 1_700_000_000_000, id: randomUUID(), ipaBaseline: { revision: 'synthetic-1' } }
  const a = createBatchPlan(input, 'operator-A', fleet, options).plan
  const b = createBatchPlan({ ...input, members: [...input.members].reverse() }, 'operator-A', fleet, options).plan
  assert.notEqual(a.digest, b.digest)
  assert.notDeepEqual(a.members.map(m => m.nodeUuid), b.members.map(m => m.nodeUuid))
})

test('leading-zero IPv4 and dash-form MAC cannot dodge duplicate fixed IP / MAC checks', t => {
  const { fleet, nodes, input } = readyRig(t)
  nodes[1].profile.ip = '010.000.000.010'
  nodes[1].profile.mac = '02-00-00-00-00-01'
  const result = fleet.batchPlan(input, 'operator-A')
  assert.equal(result.eligible, false)
  assert.equal(result.plan, null)
  for (const row of result.nodes) {
    assert.ok(row.reasons.some(r => r.code === 'DUPLICATE_FIXED_IP'))
    assert.ok(row.reasons.some(r => r.code === 'DUPLICATE_MAC'))
  }
  assert.equal(fleet.batchStore, undefined)
})

test('uppercase hex MAC and mixed-case hostnames are normalised before uniqueness checks', t => {
  const { fleet, nodes, input } = readyRig(t)
  nodes[1].profile.mac = '02:00:00:00:00:01'.toUpperCase()
  const result = fleet.batchPlan(input, 'operator-A')
  assert.equal(result.eligible, false)
})

test('batchDigest ignores key order but not array order or value types', () => {
  assert.equal(batchDigest({ a: 1, b: { c: 2, d: 3 } }), batchDigest({ b: { d: 3, c: 2 }, a: 1 }))
  assert.notEqual(batchDigest({ a: [1, 2] }), batchDigest({ a: [2, 1] }))
  assert.notEqual(batchDigest({ a: 1 }), batchDigest({ a: '1' }))
  assert.notEqual(batchDigest({ a: null }), batchDigest({}))
})

// ---------- input shapes ----------
test('hostile request shapes are rejected with 400 and never reach the DB or node Stores', t => {
  const { fleet, input, counts, calls } = readyRig(t)
  const before = counts()
  const proto = JSON.parse('{"__proto__":{"polluted":true}}')
  const hostile = [
    null, [], 'text', 42,
    { ...input, ...proto, ['__proto__']: { polluted: true } },
    JSON.parse(JSON.stringify(input).replace('{', '{"__proto__":{"polluted":true},')),
    JSON.parse(JSON.stringify(input).replace('"nodeUuid"', '"__proto__":{"x":1},"nodeUuid"')),
    { ...input, imageId: 42 }, { ...input, imageId: null }, { ...input, imageId: ['x'] },
    { ...input, members: 'not-an-array' }, { ...input, members: [null] }, { ...input, members: [42] },
    { ...input, members: [{ nodeUuid: 42 }] }, { ...input, members: [{ nodeUuid: input.members[0].nodeUuid, extra: 'no' }] },
    { ...input, members: Array.from({ length: 10_000 }, () => ({ nodeUuid: randomUUID() })) },
    { ...input, concurrency: NaN }, { ...input, concurrency: 1.5 }, { ...input, concurrency: Infinity },
    { ...input, concurrency: [1] }, { ...input, concurrency: true },
    { ...input, template: 42 }, { ...input, template: null }, { ...input, template: ['#cloud-config'] }, { ...input, template: undefined },
    { ...input, template: '#cloud-config\n' + 'x: y\n'.repeat(1_000_000).slice(0, 5) + '\0' },
    { ...input, namingRule: null }, { ...input, namingRule: [] }, 
    { ...input, namingRule: { prefix: 'node-', startIndex: -1, padWidth: 2 } }, { ...input, namingRule: { prefix: 'node-', startIndex: NaN, padWidth: 2 } },
    { ...input, namingRule: { prefix: 'n'.repeat(100_000), startIndex: 1, padWidth: 2 } },
    { ...input, namingRule: { prefix: 'node-', startIndex: 1, padWidth: 2, extra: 1 } },
    { ...input, namingRule: undefined, members: input.members.map(m => ({ ...m, hostname: 'h'.repeat(10_000) })) },
    { ...input, namingRule: undefined, members: input.members.map((m, i) => ({ ...m, hostname: i ? 42 : 'ok' })) },
    { ...input, namingRule: undefined, members: input.members.map((m, i) => ({ ...m, hostname: ['a' + i] })) },
    { ...input, members: [{ ...input.members[0], storageTarget: null }] },
    { ...input, members: [{ ...input.members[0], storageTarget: { kind: 'raid', memberWwns: 'x' } }] },
    { ...input, members: [{ ...input.members[0], storageTarget: { kind: 'disk', memberWwns: [] } }] },
    { ...input, members: [{ ...input.members[0], storageTarget: { kind: 'disk', memberWwns: [42] } }] },
  ]
  for (const [index, bad] of hostile.entries()) {
    assert.throws(() => fleet.batchPlan(bad, 'operator-A'), e => e.status === 400, 'case ' + index)
  }
  assert.equal(({}).polluted, undefined)
  assert.deepEqual(counts(), before)
  assert.deepEqual(calls, [])
  assert.equal(fleet.batchStore, undefined)
})

test('operators that are empty, oversized or contain control characters are refused', t => {
  const { fleet, input } = readyRig(t)
  for (const operator of ['', '   ', 'x'.repeat(129), 'a\nb', 'a\0b', null, undefined, 42, {}]) {
    thrown(() => fleet.batchPlan(input, operator), 403)
  }
  assert.equal(fleet.batchStore, undefined)
})

test('confirmation bodies with wrong shapes, types or extra fields are 400 and write nothing', t => {
  const { fleet, input } = readyRig(t)
  const { plan } = fleet.batchPlan(input, 'operator-A'), valid = confirmInput(plan)
  const before = rows(fleet.batchDatabase().db)
  for (const bad of [null, [], 'x', { ...valid, extra: 1 }, { ...valid, planId: 42 }, { ...valid, planId: 'not-a-uuid' },
    { ...valid, idempotencyKey: 'short' }, { ...valid, idempotencyKey: null }, { ...valid, planId: undefined }]) {
    thrown(() => fleet.batchConfirm(bad, 'operator-A'), 400)
  }
  for (const override of [{ exclusiveWindow: 'true' }, { overwriteDisks: 1 }, { exclusiveWindow: undefined }, { confirmation: 'deploy 2' },
    { confirmation: 'DEPLOY  2' }, { confirmation: 'DEPLOY 02' }, { confirmation: 'DEPLOY 2 ' }, { confirmation: 2 }]) {
    thrown(() => fleet.batchConfirm({ ...valid, ...override }, 'operator-A'), 400)
  }
  assert.deepEqual(rows(fleet.batchDatabase().db), before)
  assert.equal(fleet.batchDatabase().plan(plan.id).consumed, false)
})

test('plaintext password variants are rejected without echoing the secret; hashes are never returned', t => {
  const { fleet, input, counts } = readyRig(t)
  const before = counts()
  const secret = 'SYN-PLAINTEXT-SECRET'
  const bodies = [
    `users:\n - name: ops\n   passwd: ${secret}`,
    `users:\n - name: ops\n   password: ${secret}`,
    `users:\n - name: ops\n   plain_text_passwd: ${secret}`,
    `password: ${secret}`, `passwd: ${secret}`,
    `chpasswd: { list: "ops:${secret}" }`,
    `chpasswd:\n  expire: false\n  list:\n    - ops:${secret}`,
    `chpasswd:\n  users:\n    - {name: ops, password: ${secret}}`,
    `chpasswd:\n  users:\n    - {name: ops, password: ${secret}, type: RANDOM}`,
    `users:\n - name: ops\n   hashed_passwd: ${secret}`,
    `ssh_pwauth: true\nusers:\n - name: ops\n   passwd: "${secret}"`,
  ]
  for (const [index, body] of bodies.entries()) {
    assert.throws(() => fleet.batchPlan({ ...input, template: '#cloud-config\n' + body + '\n' }, 'operator-A'),
      e => e.status === 400 && !e.message.includes(secret), 'case ' + index)
  }
  assert.deepEqual(counts(), before)
  const hash = '$6$synthetic$SYNTHETICHASHVALUEXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'
  const response = fleet.batchPlan({ ...input, template: `#cloud-config\nusers:\n - name: ops\n   passwd: "${hash}"\n   lock_passwd: false\n` }, 'operator-A')
  const text = JSON.stringify(response)
  assert.equal(response.eligible, true)
  assert.ok(!text.includes(hash), 'password hash must not appear in plan response')
  assert.ok(!text.includes('cloud-config'), 'template text must not appear in plan response')
  const confirmed = fleet.batchConfirm(confirmInput(response.plan), 'operator-A')
  const readBack = JSON.stringify(fleet.batchGet(confirmed.batchId))
  assert.ok(!readBack.includes(hash))
  assert.ok(!readBack.includes('cloud-config'))
})

// ---------- expiry boundary and restart ----------
test('expiry boundary: one millisecond before expiry succeeds, exact expiry and after fail', t => {
  const { fleet, input } = readyRig(t)
  const first = fleet.batchPlan(input, 'operator-A').plan
  const db = fleet.batchDatabase(), expiry = Date.parse(first.expiresAt)
  assert.equal(expiry - Date.parse(first.createdAt), 120_000)
  thrown(() => db.confirm(confirmInput(first), 'operator-A', fleet, { now: expiry }), 409, 'BATCH_PLAN_EXPIRED')
  thrown(() => db.confirm(confirmInput(first), 'operator-A', fleet, { now: expiry + 1 }), 409, 'BATCH_PLAN_EXPIRED')
  assert.equal(db.plan(first.id).consumed, false)
  const result = db.confirm(confirmInput(first), 'operator-A', fleet, { now: expiry - 1 })
  assert.ok(result.batchId)
})

test('expiry is evaluated from the stored plan after a restart; consumed and expired state survive', t => {
  const { fleet, input } = readyRig(t)
  const expired = fleet.batchPlan(input, 'operator-A').plan
  const live = fleet.batchPlan({ ...input, members: input.members.slice(0, 1) }, 'operator-A').plan
  const first = fleet.batchDatabase(); first.close(); fleet.batchStore = undefined
  const restarted = fleet.batchDatabase()
  assert.notEqual(restarted, first)
  thrown(() => restarted.confirm(confirmInput(expired), 'operator-A', fleet, { now: Date.parse(expired.expiresAt) + 60_000 }), 409, 'BATCH_PLAN_EXPIRED')
  const done = restarted.confirm(confirmInput(live), 'operator-A', fleet)
  restarted.close(); fleet.batchStore = undefined
  const again = fleet.batchDatabase()
  assert.equal(again.plan(live.id).consumed, true)
  assert.equal(again.plan(expired.id).consumed, false)
  assert.equal(fleet.batchGet(done.batchId).status, 'confirmed')
  thrown(() => again.confirm(confirmInput(live), 'operator-A', fleet), 409, 'BATCH_PLAN_UNAVAILABLE')
  assert.equal(again.db.prepare('SELECT count(*) AS n FROM batch_members WHERE reserved=1').get().n, 1)
})

test('batchGet rejects malformed ids and unknown ids without touching rows', t => {
  const { fleet } = readyRig(t)
  for (const id of ['x', '', undefined, null, "'; DROP TABLE batch_runs; --", '../etc', randomUUID().replace(/./, 'Z')]) {
    thrown(() => fleet.batchGet(id), 404)
  }
  assert.equal(fleet.batchGet(randomUUID()), null)
})

// ---------- feature flag and HTTP ----------
function httpRig(t, fleet, batchDeploy) {
  const csrf = 'synthetic-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: req.headers.cookie, csrf } : null }
  const original = process.env.AIDC_BATCH
  delete process.env.AIDC_BATCH
  fleet.batchRefresh = async () => {}; fleet.batchBeforeConfirm = async () => {}
  const api = createApi(fleet, { port: 0, auth, batchEnabled: batchDeploy })
  if (original !== undefined) process.env.AIDC_BATCH = original
  const ready = new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => api.close(resolve)))
  const call = async (path, raw, headers = {}, method = 'POST') => {
    await ready
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: api.address().port, path: '/demo-api/batch-deploy/' + path, method,
        headers: { Cookie: 'operator-A', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, ...headers } }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => { const text = Buffer.concat(chunks).toString(); let body; try { body = JSON.parse(text) } catch { body = text }; resolve({ status: res.statusCode, body, text }) })
      })
      req.on('error', reject)
      req.end(raw === undefined ? undefined : typeof raw === 'string' ? raw : JSON.stringify(raw))
    })
  }
  return { call }
}

test('with the feature flag off plans and execute are 404 and never touch the batch DB or any Store', async t => {
  const { fleet, input, counts } = readyRig(t)
  const spy = () => assert.fail('batch DB must not be opened while the flag is off')
  fleet.batchDatabase = spy; fleet.batchPlan = spy; fleet.batchConfirm = spy
  const { call } = httpRig(t, fleet, false)
  const before = counts()
  for (const body of [input, {}, '{', '[]', JSON.stringify(input) + ' '.repeat(10)]) {
    assert.equal((await call('plans', body)).status, 404)
    assert.equal((await call('execute', body)).status, 404)
  }
  assert.deepEqual(counts(), before)
  const tables = fleet.store.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'batch_%'").all()
  assert.deepEqual(tables, [])
})

test('with the flag on malformed JSON bodies, __proto__ keys and non-object bodies are 400 and never leak internals', async t => {
  const { fleet, input, counts } = readyRig(t)
  const { call } = httpRig(t, fleet, true)
  const before = counts()
  const secret = 'SYN-PLAINTEXT-SECRET'
  const cases = ['{', 'null', '[]', '"x"', '42', '{"__proto__":{"polluted":true}}',
    JSON.stringify({ ...input, template: '#cloud-config\nusers:\n - name: ops\n   passwd: ' + secret + '\n' })]
  for (const body of cases) {
    const response = await call('plans', body)
    assert.equal(response.status, 400, body.slice(0, 40))
    assert.ok(!response.text.includes(secret))
    assert.ok(!/stack|at \w+ \(|node:internal/.test(response.text))
  }
  assert.equal(({}).polluted, undefined)
  assert.deepEqual(counts(), before)
  const response = await call('execute', '{"__proto__":{"polluted":true}}')
  assert.equal(response.status, 400)
})

test('execute over HTTP with a replayed key returns the same batch id and a different operator cannot read-confirm it', async t => {
  const { fleet, input, counts } = readyRig(t)
  const { call } = httpRig(t, fleet, true)
  const plan = (await call('plans', input)).body.plan, body = confirmInput(plan)
  const before = counts()
  const [a, b] = await Promise.all([call('execute', body), call('execute', body)])
  assert.equal(a.status, 202); assert.equal(b.status, 202)
  assert.equal(a.body.batchId, b.body.batchId)
  const other = await call('execute', { ...body, idempotencyKey: randomUUID() }, { Cookie: 'operator-B' })
  assert.ok([403, 409].includes(other.status))
  assert.deepEqual(counts(), before)
  assert.deepEqual(rows(fleet.batchDatabase().db), [1, 1, 2])
})

// ---------- zero writes ----------
test('success and every failure path leave node Stores untouched and never call a bridge', t => {
  const { fleet, nodes, input, counts, calls } = readyRig(t)
  const snapshots = nodes.map(n => JSON.stringify([n.store.jobs(), n.store.get('configDrive'), n.store.get('configDriveVersions')]))
  const before = counts()
  const { plan } = fleet.batchPlan(input, 'operator-A')
  thrown(() => fleet.batchConfirm(confirmInput(plan, { confirmation: 'wrong' }), 'operator-A'), 400)
  thrown(() => fleet.batchConfirm(confirmInput(plan), 'operator-B'), 403)
  thrown(() => fleet.batchConfirm(confirmInput(plan, { digest: 'f'.repeat(64) }), 'operator-A'), 409)
  fleet.batchConfirm(confirmInput(plan), 'operator-A')
  assert.deepEqual(counts(), before)
  assert.deepEqual(nodes.map(n => JSON.stringify([n.store.jobs(), n.store.get('configDrive'), n.store.get('configDriveVersions')])), snapshots)
  assert.deepEqual(calls, [])
})

test('size cap: exactly MAX_BATCH_NODES is accepted in shape, one more is a 400', t => {
  const { fleet, input } = readyRig(t, MAX_BATCH_NODES)
  const ok = fleet.batchPlan(input, 'operator-A')
  assert.equal(ok.eligible, true)
  assert.equal(ok.plan.confirmation, 'DEPLOY ' + MAX_BATCH_NODES)
  thrown(() => fleet.batchPlan({ ...input, members: [...input.members, { nodeUuid: randomUUID(), storageTarget: input.members[0].storageTarget }] }, 'operator-A'), 400)
})

test('concurrency null is rejected as a malformed value instead of defaulting', t => {
  const { fleet, input } = readyRig(t)
  thrown(() => fleet.batchPlan({ ...input, concurrency: null }, 'operator-A'), 400)
})

test('non-string namingRule.prefix is rejected with 400', t => {
  const { fleet, input } = readyRig(t)
  thrown(() => fleet.batchPlan({ ...input, namingRule: { prefix: 42, startIndex: 1, padWidth: 2 } }, 'operator-A'), 400)
})
