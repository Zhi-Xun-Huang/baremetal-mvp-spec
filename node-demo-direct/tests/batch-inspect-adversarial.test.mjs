import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { request } from 'node:http'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { inspectBatchAction } from '../server/batch-inspect.mjs'
import { batchDigest } from '../server/batch-plan.mjs'
import { createBatchActionRegistry } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { snapshotHash } from '../server/domain.mjs'

const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, idempotencyKey: randomUUID() })
const disabledDispatch = { deploy: true, inspect: true, dispatch: false }
const errorCode = (fn, code) => assert.throws(fn, error => error.code === code)
async function until(predicate) {
  for (let n = 0; n < 500; n++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('Synthetic inspect did not settle')
}
function noPilot(fn) {
  const previous = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  try { return fn() }
  finally { if (previous === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = previous }
}
function record(controller, action, status = 'completed', extra = {}) {
  const planId = randomUUID(), jobId = randomUUID()
  controller.store.plan({ id: planId, action, cycleNumber: controller.store.cycleNumber(), ...extra })
  controller.store.begin({ id: jobId, planId, action, title: 'Synthetic ' + action, idem: randomUUID() })
  controller.store.status(jobId, status)
  return jobId
}

function inspectRig(t, { count = 2, refresh = false, concurrency = 1 } = {}) {
  let cleanup
  t.after(async () => { await cleanup?.() })
  const base = noPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls, gates, snapshotGates } = base
  const initialInspect = fleet.batchInspectEnabled
  const folder = fleet.folder, Bridge = fleet.legacy.bridge.constructor
  const rows = [], snapshots = new Map(), physical = new Map(), resumes = new Map()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const inventory = nodeUuid => ({ report_sha256: 'b'.repeat(64), report: {
    schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid, run_id: randomUUID(), captured_at: new Date().toISOString(),
    cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
    system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
    coverage: { disks: 'complete' }, disks: { status: 'complete', devices: physical.get(nodeUuid) },
  } })
  const factory = profile => {
    const bridge = new Bridge({ profile, transport: async (action, payload) => {
      calls.push({ action, nodeUuid: profile.nodeUuid, payload })
      if (action === 'snapshot') {
        await snapshotGates.get(profile.nodeUuid)?.promise
        return { ok: true, snapshot: { ...structuredClone(snapshots.get(profile.nodeUuid)), checkedAt: new Date().toISOString() } }
      }
      if (action === 'catalog') return { ok: true, catalog: { images: [image], error: null, checkedAt: new Date().toISOString() } }
      assert.equal(action, 'inspect', 'inspection must never submit deployment/erase/catalog')
      const outcome = await gates.get(profile.nodeUuid).promise
      if (outcome?.ok === false) return outcome
      const snapshot = snapshots.get(profile.nodeUuid)
      snapshot.node.provision_state = payload.restoreAvailable ? 'available' : 'manageable'
      snapshot.node.power_state = 'power off'
      return { ok: true, result: { inventory: inventory(profile.nodeUuid),
        snapshot: { ...structuredClone(snapshot), checkedAt: new Date().toISOString() },
        ...(payload.refreshInventory ? { refreshInventory: true, storageMode: 'direct', ...(payload.restoreAvailable ? { vif: { id: randomUUID() } } : {}) } : {}),
      } }
    } })
    bridge.resume = async jobId => {
      calls.push({ action: 'resume', nodeUuid: profile.nodeUuid, jobId })
      return resumes.get(profile.nodeUuid) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }
  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = true; fleet.batchInspectEnabled = true; fleet.batchDispatchEnabled = true
  const nodes = Array.from({ length: count }, (_, index) => {
    const nodeUuid = randomUUID(), name = 'node-' + String.fromCharCode(97 + index)
    const disks = [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme',
      size_bytes: 1e12, status: 'complete', read_only: false, removable: false }]
    physical.set(nodeUuid, disks)
    const profile = { nodeUuid, nodeName: name, registeredNode: true, inventoryOnly: !refresh,
      disks: refresh ? disks : [], ...(refresh ? { storageApproval: { runId: randomUUID() } } : {}),
      approvedImages: [image], ip: '10.0.0.' + (11 + index), mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0') }
    const row = { profile, displayName: name }; rows.push(row); fleet.attach(row)
    const controller = fleet.controllers.get(nodeUuid), checkedAt = new Date().toISOString()
    snapshots.set(nodeUuid, { checkedAt, node: { uuid: nodeUuid, name, provision_state: refresh ? 'available' : 'manageable',
      power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: refresh ? [{ ID: randomUUID() }] : [] })
    controller.store.set('snapshot', snapshots.get(nodeUuid)); controller.connected = true; controller.checkedAt = checkedAt
    record(controller, 'prepare')
    if (refresh) {
      for (const action of ['inspect', 'erase', 'ready']) record(controller, action)
      controller.store.set('inventory', inventory(nodeUuid))
      controller.store.set('catalog', { images: [image], checkedAt, error: null })
    }
    gates.set(nodeUuid, deferred())
    return controller
  })
  store.set('registeredNodes', rows)
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  const input = { members: nodes.map(c => ({ nodeUuid: c.profile.nodeUuid })), concurrency }
  const make = (members = input.members) => fleet.batchPlan({ ...input, members }, 'operator-A', 'inspect').plan
  const executions = () => calls.filter(call => call.action === 'inspect')
  const finish = index => gates.get(nodes[index].profile.nodeUuid).resolve({ ok: true })
  // Registered before the shared rig cleanup so pending synthetic promises cannot
  // attempt a real transport or write a closed Store on test teardown.
  cleanup = async () => {
    fleet.dispatcher.stop()
    for (const gate of snapshotGates.values()) gate.resolve()
    snapshotGates.clear()
    for (const gate of gates.values()) gate.resolve({ ok: true })
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => nodes.every(c => !['running','queued'].includes(c.store.unresolved()?.status) && !c.refreshPromise))
  }
  return { ...base, nodes, rows, folder, factory, snapshots, physical, resumes, inventory, input, image, make, executions, finish, initialInspect }
}

// T52: independent attacks against real Controller/Fleet/SQLite. The copied
// transport above has no remote fallback; only synthetic inspect/snapshot/catalog.
const idOf = r => r.nodes[0].profile.nodeUuid
const pre = (r, index = 0) => r.fleet.batchPreflight({ nodeUuids: [r.nodes[index].profile.nodeUuid] }, 'inspect').nodes[0]
const stage = c => c.state().stages.find(s => s.id === 'inspect')
const approve = (r, id) => { const p = r.fleet.prepareStorageApproval(id); return r.fleet.executeStorageApproval(id, { planId: p.id, confirmation: p.confirmation }) }
function changeNode(r, changes, index = 0) {
  const c = r.nodes[index], s = r.snapshots.get(c.profile.nodeUuid)
  Object.assign(s.node, changes); c.store.set('snapshot', s)
}
function deployPlan(r, index = 0) {
  const c = r.nodes[index]
  return r.fleet.batchPlan({ imageId: r.image.id, template: '#cloud-config\nusers: []\n',
    members: [{ nodeUuid: c.profile.nodeUuid, storageTarget: { kind: 'disk', memberWwns: [c.profile.disks[0].wwn] } }] }, 'operator-A').plan
}
function confirmNoDispatch(r, p) { return r.fleet.batchConfirm({ ...consent(p), ...(p.action === 'batch_deploy' ? { overwriteDisks: true } : {}) }, 'operator-A', disabledDispatch) }

const matrix = [
  ['new manageable', false, () => {}],
  ['new available', false, r => changeNode(r, { provision_state: 'available' })],
  ['new with prior inventory', false, r => { record(r.nodes[0], 'inspect'); r.nodes[0].store.set('inventory', r.inventory(idOf(r))) }],
  ['approved first', true, r => { r.nodes[0].store.db.exec("DELETE FROM jobs WHERE action IN ('inspect','erase','ready')"); changeNode(r, { provision_state: 'manageable' }) }],
  ['approved refresh available', true, () => {}],
  ['approved deploy completed', true, r => record(r.nodes[0], 'deploy')],
  ['approved recycle completed', true, r => record(r.nodes[0], 'recycle')],
  ['maintenance', true, r => changeNode(r, { maintenance: true })],
  ['powered on', true, r => changeNode(r, { power_state: 'power on' })],
  ['enroll', false, r => changeNode(r, { provision_state: 'enroll' })],
  ['accepted', true, r => r.nodes[0].store.set('acceptance', { at: new Date().toISOString(), notes: 'synthetic' })],
  ['unknown lifecycle job', false, r => record(r.nodes[0], 'prepare', 'unknown')],
  ['unknown burnin job', false, r => record(r.nodes[0], 'burnin', 'unknown')],
  ['running burnin job', false, r => record(r.nodes[0], 'burnin', 'running')],
  ['past cycle completed deploy ignored', true, r => { record(r.nodes[0], 'deploy'); r.nodes[0].store.db.exec("UPDATE jobs SET cycle_number=0 WHERE action='deploy'") }],
]
for (const [name, refresh, mutate] of matrix) test('A parity: ' + name, t => {
  const r = inspectRig(t, { count: 1, refresh }); mutate(r)
  try {
    const s = stage(r.nodes[0]), row = pre(r), disabled = row.reasons.find(x => x.code === 'INSPECT_STAGE_UNAVAILABLE')
    assert.equal(Boolean(disabled), !s.enabled)
    if (disabled) assert.equal(disabled.message, s.reason)
    assert.equal(row.mode, s.refreshInventory ? 'refresh' : 'first')
    // Job/burn-in reasons can impose a stronger gate than the stage itself.
    if (row.eligible) assert.equal(s.enabled, true)
  } finally {
    // Matrix jobs are seeded records, not workers; end the seeded running job.
    for (const j of r.nodes[0].store.jobs().filter(j => j.status === 'running')) r.nodes[0].store.status(j.id, 'failed')
  }
})

test('A stale Controller.checkedAt cannot be bypassed by a fresh snapshot.checkedAt', async t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0]
  c.checkedAt = new Date(Date.now() - 61000).toISOString()
  assert.equal(stage(c).enabled, false)
  assert.equal(pre(r).eligible, false, 'batch must respect Controller live-state gate')
})

test('A inventoryOnly failed inspect in clean failed mirrors the single-node retry stage', t => {
  const r = inspectRig(t, { count: 1 }); record(r.nodes[0], 'inspect', 'failed')
  changeNode(r, { provision_state: 'clean failed', target_provision_state: 'manageable' })
  assert.equal(stage(r.nodes[0]).enabled, true)
  assert.equal(pre(r).reasons.some(x => x.code === 'INSPECT_RETRY_SINGLE_NODE'), true)
  assert.equal(pre(r).reasons.some(x => x.code === 'INSPECT_STAGE_UNAVAILABLE'), false)
})

for (const refresh of [false, true]) for (const available of [false, true]) test(`B real child flags refresh=${refresh} available=${available}`, async t => {
  const r = inspectRig(t, { count: 1, refresh }); changeNode(r, { provision_state: available ? 'available' : 'manageable' })
  const row = pre(r)
  if (!row.eligible) { await assert.rejects(r.nodes[0].prepare('inspect')); return }
  const p = r.make(), child = await r.nodes[0].prepare('inspect'), saved = r.nodes[0].store.getPlan(child.id)
  assert.equal(Boolean(saved.refreshInventory), row.mode === 'refresh')
  assert.equal(Boolean(saved.restoreAvailable), row.restoreAvailable)
  inspectBatchAction.verify({ frozen: p.members[0], child, controller: r.nodes[0] })
})
for (const field of ['refreshInventory', 'restoreAvailable']) test('B drift between child prepare and verify refuses execute: ' + field, async t => {
  const r = inspectRig(t, { count: 1, refresh: true }), c = r.nodes[0], original = c.prepare.bind(c)
  c.prepare = async (...args) => { const child = await original(...args), saved = c.store.getPlan(child.id); saved[field] = !saved[field]; c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), child.id); return child }
  const { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(r.executions().length, 0)
})

for (const provision_state of ['cleaning', 'clean wait', 'manageable']) test('C failed inspect releases reservation but reentry remains gated: ' + provision_state, async t => {
  const r = inspectRig(t, { count: 1, refresh: true }), c = r.nodes[0], { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.executions().length === 1)
  changeNode(r, { provision_state, power_state: 'power on', target_provision_state: provision_state === 'manageable' ? null : 'manageable' })
  r.gates.get(idOf(r)).resolve({ ok: false, jobStatus: 'failed', reason: 'SYN_FAIL_STILL_BOOTED', writesStarted: true })
  await until(() => r.fleet.batchGet(batchId).status === 'partial' && !c.refreshPromise)
  assert.equal(r.fleet.batchDatabase().reserved(idOf(r)), false)
  assert.equal(r.fleet.batchBlocker(), null)
  assert.equal(pre(r).eligible, false)
  assert.ok(pre(r).reasons.some(x => x.code === 'INSPECT_RETRY_SINGLE_NODE'))
  const p = r.fleet.batchPlan(r.input, 'operator-A', 'inspect'); assert.equal(p.eligible, false)
  await assert.rejects(r.fleet.forNode(idOf(r)).prepare('inspect'))
  await assert.rejects(r.fleet.forNode(idOf(r)).prepare('erase', undefined, 'direct'))
  assert.equal(r.executions().length, 1, 'no automatic retry or second physical invocation')
})

test('D approving an unrelated node does not mutate frozen members or their bridge', async t => {
  const r = inspectRig(t, { count: 3 }), other = r.nodes[2], id = other.profile.nodeUuid
  other.store.set('inventory', r.inventory(id))
  const p = r.make(r.input.members.slice(0, 2)), { batchId } = r.fleet.batchConfirm(consent(p), 'operator-A')
  await until(() => r.executions().length === 1)
  const before = r.fleet.batchDatabase().plan(p.id), hashes = r.nodes.slice(0, 2).map(c => c.profileHash), bridges = r.nodes.slice(0, 2).map(c => c.bridge)
  approve(r, id)
  assert.deepEqual(r.fleet.batchDatabase().plan(p.id), before)
  assert.deepEqual(r.nodes.slice(0, 2).map(c => c.profileHash), hashes)
  r.nodes.slice(0, 2).forEach((c, i) => assert.equal(c.bridge, bridges[i]))
  assert.equal(r.store.get('registeredNodes').find(x => x.profile.nodeUuid === id).profile.inventoryOnly, false)
  r.finish(0); await until(() => r.executions().length === 2); r.finish(1)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
})

test('D succeeded member approval preserves get/reconcile/close of the remaining unknown member', async t => {
  const r = inspectRig(t), { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.executions().length === 1); r.finish(0)
  await until(() => r.executions().length === 2 && !r.nodes[0].refreshPromise)
  approve(r, idOf(r)); assert.equal(r.fleet.batchDatabase().reserved(idOf(r)), false)
  r.gates.get(r.nodes[1].profile.nodeUuid).resolve({ ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' })
  await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
  assert.deepEqual(r.fleet.batchGet(batchId).members.map(m => m.status), ['succeeded','unknown'])
  const rec = await r.fleet.batchReconcile(batchId)
  assert.equal(rec.members[0].status, 'succeeded'); assert.equal(rec.members[1].status, 'unknown')
  const closed = r.fleet.batchClose(batchId, { acknowledgeUnknown: true, confirmation: 'CLOSE 1' })
  assert.equal(closed.status, 'closed_unresolved'); assert.equal(r.fleet.batchBlocker(), null)
  assert.ok(r.nodes[1].store.unresolved())
})

for (const phase of ['confirmed','unknown']) test('D reservation rejects every approval entrance at ' + phase, async t => {
  const r = inspectRig(t, { count: 1 }), id = idOf(r), { batchId } = confirmNoDispatch(r, r.make())
  if (phase === 'unknown') { const db = r.fleet.batchDatabase(); db.start(batchId); const m = db.claim(batchId); db.settle(batchId, m.id, 'unknown', 'SYN_UNKNOWN', true); db.finish(batchId) }
  for (const fn of [() => r.fleet.prepareStorageApproval(id), () => r.fleet.executeStorageApproval(id, {}), () => r.fleet.revokeStorageApproval(id)]) errorCode(fn, 'BATCH_NODE_RESERVED')
  assert.equal(r.fleet.state(id).storageApproval.eligible, false)
})

test('D approval prepared before batch confirmation is refused at execution, without consuming it', t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0], id = idOf(r); c.store.set('inventory', r.inventory(id))
  const a = r.fleet.prepareStorageApproval(id), before = c.profileHash
  confirmNoDispatch(r, r.make())
  errorCode(() => r.fleet.executeStorageApproval(id, { planId: a.id, confirmation: a.confirmation }), 'BATCH_NODE_RESERVED')
  assert.equal(c.profileHash, before); assert.equal(r.store.get('storageApprovalPlan:' + a.id).used, undefined)
})
for (const order of ['approval-first', 'confirm-first']) test('D synchronous interleaving: ' + order, t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0], id = idOf(r); c.store.set('inventory', r.inventory(id))
  const a = r.fleet.prepareStorageApproval(id), p = r.make()
  if (order === 'approval-first') {
    r.fleet.executeStorageApproval(id, { planId: a.id, confirmation: a.confirmation })
    errorCode(() => confirmNoDispatch(r, p), 'BATCH_PLAN_DRIFT')
    assert.equal(r.fleet.batchDatabase().plan(p.id).consumed, false)
  } else {
    confirmNoDispatch(r, p)
    errorCode(() => r.fleet.executeStorageApproval(id, { planId: a.id, confirmation: a.confirmation }), 'BATCH_NODE_RESERVED')
  }
})

async function httpRig(t, options = {}) {
  const r = inspectRig(t, { count: 1 }), csrf = 'SYN-T52-CSRF'
  const auth = { getSessionFromRequest: req => req.headers.cookie === 'synthetic-session' ? { username: 'operator-A', csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchInspect: true, batchDispatch: false, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, body, headers = {}, method = 'POST', raw = false) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'synthetic-session', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': idOf(r), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, text, body: text ? JSON.parse(text) : null }) })
    })
    req.on('error', reject); req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call }
}

for (const suffix of ['Inspect/preflight','inspect/preflight/','%69nspect/preflight','inspect/%70reflight','inspect/../inspect/preflight','inspect//preflight','inspect/plans%2f','erase/plans','inspect/execute','INSPECT/plans']) test('E path variant never executes: ' + suffix, async t => {
  const r = await httpRig(t)
  const reply = await r.call('batch/' + suffix, { nodeUuids: [idOf(r)] })
  assert.equal(reply.status, 404); assert.equal(r.calls.length, 0)
  assert.equal(r.fleet.batchList().batches.length, 0)
})

for (const endpoint of ['preflight', 'plans']) test('E HTTP auth/CSRF/Host/Origin/type/method guards: ' + endpoint, async t => {
  const r = await httpRig(t), body = endpoint === 'preflight' ? { nodeUuids: [idOf(r)] } : r.input, path = 'batch/inspect/' + endpoint
  for (const [headers, status] of [[{ Cookie: '' },401],[{ 'X-Demo-CSRF':'' },403],[{ 'X-Demo-CSRF':'x'.repeat(300) },403], [{ Host:'synthetic.invalid' },403],[{ Origin:'https://synthetic.invalid' },403],[{ 'Content-Type':'text/plain' },415]]) {
    assert.equal((await r.call(path, body, headers)).status, status)
  }
  assert.equal((await r.call(path, undefined, {}, 'GET')).status, 404)
  assert.equal((await r.call(path, body, {}, 'PUT')).status, 404)
  assert.equal(r.calls.length, 0)
})
for (const endpoint of ['preflight','plans']) test('E malformed JSON, prototype pollution, limits: ' + endpoint, async t => {
  const r = await httpRig(t), path = 'batch/inspect/' + endpoint
  for (const text of ['{','[]','null','"text"','{"__proto__":{"polluted":true}}','{"constructor":{"prototype":{"polluted":true}}}']) {
    assert.equal((await r.call(path, text, {}, 'POST', true)).status, 400)
    assert.equal({}.polluted, undefined)
  }
  const limit = endpoint === 'plans' ? 1024 * 1024 : 12000
  assert.equal((await r.call(path, ' '.repeat(limit + 1), {}, 'POST', true)).status, 413)
  assert.equal(r.executions().length, 0)
})

for (const flags of [{ batchDeploy:false,batchInspect:false },{ batchDeploy:false,batchInspect:true },{ batchDeploy:true,batchInspect:false }]) test('E disabled feature combination ' + JSON.stringify(flags), async t => {
  const r = await httpRig(t, flags)
  for (const endpoint of ['preflight','plans']) assert.equal((await r.call('batch/inspect/' + endpoint, {})).status, 404)
  assert.equal(r.calls.length, 0)
})

test('E valid requests ignore selected-node header and refresh only requested nodes', async t => {
  const r = await httpRig(t), id = idOf(r)
  const p = await r.call('batch/inspect/preflight', { nodeUuids:[id] }, { 'X-Demo-Node':randomUUID() })
  assert.equal(p.status, 200); assert.equal(p.body.eligible, true)
  assert.ok(r.calls.length > 0); assert.ok(r.calls.every(c => c.nodeUuid === id && c.action === 'snapshot'))
})

for (const endpoint of ['preflight','plans']) test('E untyped internal errors never echo raw detail: ' + endpoint, async t => {
  const r = await httpRig(t)
  r.fleet[endpoint === 'plans' ? 'batchPlan' : 'batchPreflight'] = () => { throw new Error('SYN_PRIVATE /srv/synthetic/secret') }
  const reply = await r.call('batch/inspect/' + endpoint, endpoint === 'plans' ? r.input : { nodeUuids:[idOf(r)] })
  assert.equal(reply.status, 409); assert.doesNotMatch(reply.text, /SYN_PRIVATE|\/srv\/synthetic/)
})

test('E BATCH_NODE_RESERVED whitelist returns only fixed text, ordinary batch errors remain masked', async t => {
  const r = await httpRig(t)
  r.fleet.prepareStorageApproval = () => { throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'), { code:'BATCH_NODE_RESERVED' }) }
  const reply = await r.call('storage-approval/prepare', {})
  assert.equal(reply.status, 409); assert.equal(reply.body.code, 'BATCH_NODE_RESERVED'); assert.doesNotMatch(reply.text, /SYN_PRIVATE|\/srv\/synthetic/)
  r.fleet.batchPlan = () => { throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'), { code:'SYN_OTHER' }) }
  assert.doesNotMatch((await r.call('batch/inspect/plans', r.input)).text, /SYN_PRIVATE|\/srv\/synthetic/)
})

test('E invalid JSON media-type prefix is not accepted as application/json', async t => {
  const r = await httpRig(t)
  assert.equal((await r.call('batch/inspect/preflight', { nodeUuids:[idOf(r)] }, { 'Content-Type':'application/json-evil' })).status, 415)
})

for (const first of ['inspect','deploy']) test('F active ' + first + ' prevents dispatch of other action and every single-node write', async t => {
  const r = inspectRig(t, { count:2, refresh:true }), pInspect = r.make([r.input.members[0]]), pDeploy = deployPlan(r,1)
  const a = first === 'inspect' ? pInspect : pDeploy, b = first === 'inspect' ? pDeploy : pInspect
  const { batchId } = confirmNoDispatch(r,a); assert.equal(r.fleet.batchDatabase().start(batchId), true)
  const next = confirmNoDispatch(r,b)
  assert.equal(r.fleet.batchDispatcher().start(next.batchId), false)
  assert.equal(r.fleet.batchGet(next.batchId).status, 'confirmed')
  assert.equal(r.executions().length, 0)
  await assert.rejects(r.fleet.forNode(idOf(r)).prepare('inspect'), e => e.code === 'BATCH_IN_PROGRESS')
})

for (const action of ['inspect','deploy']) test('F overlapping node reservation from ' + action + ' is atomic and leaves second plan reusable', t => {
  const r = inspectRig(t, { count:1, refresh:true }), a = action === 'inspect' ? r.make() : deployPlan(r), b = action === 'inspect' ? deployPlan(r) : r.make()
  confirmNoDispatch(r,a)
  errorCode(() => confirmNoDispatch(r,b), 'BATCH_NODE_RESERVED')
  assert.equal(r.fleet.batchDatabase().plan(b.id).consumed, false)
  assert.equal(r.fleet.batchDatabase().db.prepare('SELECT count(*) AS n FROM batch_members WHERE reserved=1').get().n,1)
})

test('F shared HTTP confirmation enforces inspect consent and cannot mix deploy digest', async t => {
  const r = await httpRig(t), p = r.make(), value = consent(p)
  for (const patch of [{ exclusiveWindow:false },{ overwriteDisks:true },{ overwriteDisks:false }]) {
    const res = await r.call('batch-deploy/execute', { ...value, ...patch })
    assert.equal(res.status,400); assert.equal(res.body.code,'BATCH_CONSENT_REQUIRED')
  }
  assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
  const refresh = inspectRig(t,{count:1,refresh:true}), d = deployPlan(refresh)
  const mismatch = await r.call('batch-deploy/execute', { ...value,digest:d.digest })
  assert.equal(mismatch.body.code,'BATCH_DIGEST_MISMATCH')
  const ok = await r.call('batch-deploy/execute',value)
  assert.equal(ok.status,202); assert.equal(r.fleet.batchGet(ok.body.batchId).action,'batch_inspect')
})

for (const started of [false,true]) test('F rollback registry without inspect: get/cancel/close stay usable; no dispatch ' + started, async t => {
  const r = inspectRig(t,{count:2}), { batchId } = confirmNoDispatch(r,r.make()), db = r.fleet.batchDatabase()
  db.start(batchId)
  if (started) { const m = db.claim(batchId), c = r.nodes[0], child = await c.prepare('inspect'), jobId = randomUUID(); db.childPlan(m.id,child.id); c.store.begin({ id:jobId,planId:child.id,action:'inspect',title:'synthetic',idem:m.child_idem }); c.store.status(jobId,'unknown'); db.running(m.id,jobId) }
  const registry = createBatchActionRegistry([deployBatchAction]); r.fleet.batchActionRegistry = registry; db.actions = registry; db.recover(r.fleet.controllers)
  assert.equal(r.fleet.batchGet(batchId).action,'batch_inspect')
  errorCode(() => r.fleet.batchReconcile(batchId),'BATCH_ACTION_UNKNOWN')
  const cancelled = r.fleet.batchCancel(batchId)
  if (started) { assert.equal(cancelled.members[1].status,'cancelled'); assert.equal(r.fleet.batchClose(batchId,{acknowledgeUnknown:true,confirmation:'CLOSE 1'}).status,'closed_unresolved'); assert.ok(r.nodes[0].store.unresolved()) }
  else assert.equal(cancelled.status,'cancelled')
  assert.equal(r.fleet.batchBlocker(),null); assert.equal(r.executions().length,0)
})

test('G refreshed report changes inventoryHash and invalidates an already frozen deploy plan', async t => {
  const r = inspectRig(t,{count:1,refresh:true}), c = r.nodes[0], old = deployPlan(r), before = c.store.get('inventory')
  const { batchId } = r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(() => r.executions().length === 1); r.finish(0)
  await until(() => r.fleet.batchGet(batchId).status === 'completed' && !c.refreshPromise)
  const after = c.store.get('inventory'); assert.notEqual(after.report.run_id,before.report.run_id)
  const fresh = deployPlan(r); assert.ok(fresh)
  assert.notEqual(fresh.members[0].inventoryHash,old.members[0].inventoryHash)
  assert.equal(fresh.members[0].inventoryHash,batchDigest(after))
  errorCode(() => confirmNoDispatch(r,old),'BATCH_PLAN_DRIFT')
  assert.equal(r.fleet.batchDatabase().plan(old.id).consumed,false)
})

test('G newly captured but expired inventory still fails deployment freshness', t => {
  const r = inspectRig(t,{count:1,refresh:true}), c = r.nodes[0], inv = c.store.get('inventory')
  inv.report.captured_at = new Date(Date.now()-31*60_000).toISOString(); c.store.set('inventory',inv)
  const result = r.fleet.batchPreflight({nodeUuids:[idOf(r)],imageId:r.image.id})
  assert.equal(result.eligible,false); assert.ok(result.nodes[0].reasons.some(x=>x.code==='INVENTORY_STALE'))
  assert.equal(deployPlan(r),null)
})

for (const endpoint of ['preflight','plans']) test('E typed internal 5xx detail must still be masked: ' + endpoint, async t => {
  const r = await httpRig(t)
  r.fleet[endpoint === 'plans' ? 'batchPlan' : 'batchPreflight'] = () => { throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'), { status:500, code:'SYN_DRIVER_FAILED' }) }
  const reply = await r.call('batch/inspect/' + endpoint, endpoint === 'plans' ? r.input : { nodeUuids:[idOf(r)] })
  assert.equal(reply.status,500); assert.doesNotMatch(reply.text,/SYN_PRIVATE|\/srv\/synthetic/)
})

test('E unrecognized storage-approval failure must not echo internal detail', { todo: 'T52-F4: existing generic non-batch catch echoes unexpected storage-approval error.message; whitelist itself is fixed' }, async t => {
  const r = await httpRig(t)
  r.fleet.prepareStorageApproval = () => { throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'), { code:'SYN_UNRECOGNIZED' }) }
  const reply = await r.call('storage-approval/prepare', {})
  assert.equal(reply.status,409); assert.doesNotMatch(reply.text,/SYN_PRIVATE|\/srv\/synthetic/)
})

test('E duplicate normalized UUIDs, unknown nested keys and prototype keys never create plans', async t => {
  const r = await httpRig(t), id = idOf(r)
  for (const body of [{nodeUuids:[id,id.toUpperCase()]}, {nodeUuids:Array(9).fill(id)}, {nodeUuids:[id], mode:'refresh'}]) {
    assert.equal((await r.call('batch/inspect/preflight',body)).status,400)
  }
  for (const text of [JSON.stringify({members:[{nodeUuid:id,refreshInventory:true}]}), `{"members":[{"nodeUuid":"${id}"}],"__proto__":{"polluted":true}}`]) {
    assert.equal((await r.call('batch/inspect/plans',text,{},'POST',true)).status,400)
  }
  assert.equal({}.polluted,undefined); assert.equal(r.executions().length,0)
  assert.equal(r.fleet.batchDatabase().db.prepare('SELECT count(*) AS n FROM batch_plans').get().n,0)
})
