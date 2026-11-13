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
  }
  return { ...base, nodes, rows, folder, factory, snapshots, physical, resumes, inventory, input, image, make, executions, finish, initialInspect }
}

for (const refresh of [false, true]) test(`full real Controller flow: ${refresh ? 'refresh available' : 'first manageable'}`, async t => {
  const r = inspectRig(t, { refresh }), plan = r.make()
  assert.equal(plan.action, 'batch_inspect'); assert.equal(plan.confirmation, 'INSPECT 2')
  assert.equal(plan.image, undefined); assert.equal(plan.configDrives, undefined)
  assert.equal(plan.members[0].mode, refresh ? 'refresh' : 'first')
  assert.equal(plan.members[0].restoreAvailable, refresh)
  const { batchId } = r.fleet.batchConfirm(consent(plan), 'operator-A')
  await until(() => r.executions().length === 1)
  r.finish(0); await until(() => r.executions().length === 2); r.finish(1)
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
  const result = r.fleet.batchGet(batchId)
  assert.equal(result.action, 'batch_inspect'); assert.equal(result.image, undefined)
  assert.equal(result.members[0].message, '盤點完成；新機請切換至該機核定磁碟')
  for (const call of r.executions()) {
    assert.equal(call.payload.refreshInventory === true, refresh)
    assert.equal(call.payload.restoreAvailable === true, refresh)
    assert.equal(call.payload.imageSelection, undefined); assert.equal(call.payload.configDriveSelection, undefined)
  }
  assert.equal(r.fleet.state(r.nodes[0].profile.nodeUuid).capabilities.batchInspect, true)
  assert.equal(r.fleet.batchBlocker(), null)
})

const cases = {
  ADMINISTRATIVE_PENDING: r => { r.fleet.claimed = true },
  NODE_NOT_FOUND: r => { r.fleet.controllers.delete(r.nodes[0].profile.nodeUuid) },
  NODE_NOT_ENROLLED: r => r.nodes[0].store.set('enrolled', false),
  HARDWARE_DISABLED: r => { r.nodes[0].hardwareEnabled = false },
  JOB_UNKNOWN: r => record(r.nodes[0], 'inspect', 'unknown'),
  JOB_IN_PROGRESS: r => record(r.nodes[0], 'inspect', 'running'),
  BURNIN_OPEN: r => r.nodes[0].store.set('burninOpen', { jobId: randomUUID() }),
  SNAPSHOT_REFRESH_REQUIRED: r => { r.nodes[0].connected = false },
  SNAPSHOT_IDENTITY_MISMATCH: r => { r.nodes[0].store.get('snapshot'); const s = structuredClone(r.snapshots.get(r.nodes[0].profile.nodeUuid)); s.node.name = 'wrong-node'; r.nodes[0].store.set('snapshot', s) },
  INSPECT_STAGE_UNAVAILABLE: r => { const s = r.snapshots.get(r.nodes[0].profile.nodeUuid); s.node.provision_state = 'active'; r.nodes[0].store.set('snapshot', s) },
  INSPECT_RETRY_SINGLE_NODE: r => record(r.nodes[0], 'inspect', 'failed'),
}
for (const [code, change] of Object.entries(cases)) test('preflight rejects ' + code, t => {
  const r = inspectRig(t, { count: 1 }), id = r.nodes[0].profile.nodeUuid
  change(r)
  const row = r.fleet.batchPreflight({ nodeUuids: [id] }, 'inspect').nodes[0]
  assert.equal(row.eligible, false); assert.ok(row.reasons.some(reason => reason.code === code))
  if (code === 'INSPECT_STAGE_UNAVAILABLE') assert.equal(row.reasons.find(reason => reason.code === code).message, r.nodes[0].state().stages.find(stage => stage.id === 'inspect').reason)
  if (code === 'NODE_NOT_FOUND') r.fleet.controllers.set(id, r.nodes[0])
})

test('strict request shape, shared limits, and no disk overwrite consent', t => {
  const r = inspectRig(t, { count: 1 }), id = r.nodes[0].profile.nodeUuid
  for (const input of [{ nodeUuids: [id], imageId: randomUUID() }, { nodeUuids: [] }, { nodeUuids: [id, id] }, { nodeUuids: ['bad'] }]) {
    errorCode(() => r.fleet.batchPreflight(input, 'inspect'), 'BATCH_INPUT_INVALID')
  }
  for (const input of [{ ...r.input, template: 'SYN-PRIVATE' }, { ...r.input, imageId: randomUUID() }, { members: [{ nodeUuid: id, storageTarget: {} }] }, { ...r.input, concurrency: 5 }]) {
    errorCode(() => r.fleet.batchPlan(input, 'operator-A', 'inspect'), 'BATCH_INPUT_INVALID')
  }
  const plan = r.make(), value = consent(plan)
  errorCode(() => r.fleet.batchConfirm({ ...value, exclusiveWindow: undefined }, 'operator-A'), 'BATCH_CONSENT_REQUIRED')
  errorCode(() => r.fleet.batchConfirm({ ...value, overwriteDisks: true }, 'operator-A'), 'BATCH_CONSENT_REQUIRED')
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
})

for (const offset of [-61000, 61000]) test('snapshot timestamp outside freshness window ' + offset, t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0], snapshot = r.snapshots.get(c.profile.nodeUuid)
  snapshot.checkedAt = new Date(Date.now() + offset).toISOString(); c.store.set('snapshot', snapshot)
  const result = r.fleet.batchPreflight({ nodeUuids: [c.profile.nodeUuid] }, 'inspect')
  assert.equal(result.eligible, false)
  assert.ok(result.nodes[0].reasons.some(reason => reason.code === 'SNAPSHOT_REFRESH_REQUIRED'))
})

test('inventory-only nodes cannot inherit the available refresh recovery path', t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0]
  record(c, 'inspect'); r.snapshots.get(c.profile.nodeUuid).node.provision_state = 'available'
  c.store.set('snapshot', r.snapshots.get(c.profile.nodeUuid))
  const row = r.fleet.batchPreflight({ nodeUuids: [c.profile.nodeUuid] }, 'inspect').nodes[0]
  assert.equal(row.eligible, false); assert.equal(row.mode, 'first')
  assert.equal(row.reasons.find(reason => reason.code === 'INSPECT_STAGE_UNAVAILABLE').message, c.state().stages.find(stage => stage.id === 'inspect').reason)
})

for (const concurrency of [1, 2, 4]) test('inspection slot limit ' + concurrency, async t => {
  const r = inspectRig(t, { count: 5, concurrency }), { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.executions().length === concurrency)
  assert.equal(r.fleet.batchGet(batchId).counts.running, concurrency)
  for (let index = 0; index < 5; index++) {
    if (index >= concurrency) await until(() => r.executions().length > index)
    const b = r.fleet.batchGet(batchId); assert.ok(b.counts.admitting + b.counts.running <= concurrency)
    r.finish(index)
  }
  await until(() => r.fleet.batchGet(batchId).status === 'completed')
})

for (const status of ['failed', 'unknown']) test(`inspection ${status}: ${status === 'failed' ? 'other nodes continue' : 'new admissions stop'}`, async t => {
  const r = inspectRig(t), { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.executions().length === 1)
  r.gates.get(r.nodes[0].profile.nodeUuid).resolve({ ok: false, jobStatus: status, reason: 'SYN_FAILURE', writesStarted: true })
  if (status === 'failed') {
    await until(() => r.executions().length === 2); r.finish(1)
    await until(() => r.fleet.batchGet(batchId).status === 'partial')
    assert.equal(r.fleet.batchGet(batchId).members[0].resultCode, 'BATCH_INSPECT_FAILED')
    assert.ok(r.fleet.batchDatabase().recoveryMembers(batchId).every(m => !m.reserved))
  } else {
    await until(() => r.fleet.batchGet(batchId).status === 'needs_reconciliation')
    assert.equal(r.executions().length, 1); assert.equal(r.fleet.batchGet(batchId).members[1].status, 'pending')
    assert.ok(r.fleet.batchBlocker())
  }
})

test('frozen node drift rejects confirmation and admission never executes changed member', async t => {
  const r = inspectRig(t, { count: 1 }), plan = r.make(), c = r.nodes[0]
  const original = c.profile
  c.profile = { ...c.profile, extra: 'drift' }
  errorCode(() => r.fleet.batchConfirm(consent(plan), 'operator-A'), 'BATCH_PLAN_DRIFT')
  c.profile = original
  const { batchId } = r.fleet.batchConfirm(consent(plan), 'operator-A', disabledDispatch)
  r.snapshots.get(c.profile.nodeUuid).node.power_state = 'power on'
  assert.equal(r.fleet.batchDispatcher().start(batchId), true)
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode, 'BATCH_MEMBER_DRIFT')
  assert.equal(r.executions().length, 0)
})

for (const field of ['action', 'nodeUuid', 'cycleNumber', 'profileHash', 'snapshotHash', 'retryOf', 'refreshInventory', 'restoreAvailable']) test('tampered inspect child ' + field, async t => {
  const r = inspectRig(t, { count: 1 }), c = r.nodes[0], prepare = c.prepare.bind(c)
  c.prepare = async (...args) => {
    const child = await prepare(...args), saved = c.store.getPlan(child.id)
    saved[field] = field === 'cycleNumber' ? 999 : field === 'refreshInventory' || field === 'restoreAvailable' ? true : 'tampered'
    c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), child.id)
    return child
  }
  const { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.fleet.batchGet(batchId).status === 'partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH'); assert.equal(r.executions().length, 0)
})

for (const phase of ['completed', 'failed', 'not-started']) test('persistent restart and reconcile ' + phase, async t => {
  const r = inspectRig(t, { count: 1 }), db = r.fleet.batchDatabase(), { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A', disabledDispatch)
  db.start(batchId); const member = db.claim(batchId)
  if (phase !== 'not-started') {
    const c = r.nodes[0], child = await c.prepare('inspect'), id = randomUUID()
    db.childPlan(member.id, child.id); c.store.begin({ id, planId: child.id, action: 'inspect', title: 'Synthetic', idem: member.child_idem }); c.store.status(id, 'running'); db.running(member.id, id)
  }
  r.fleet.shutdown(); r.fleet.closeChildren(); r.fleet.controllers.clear()
  const root = new Store(join(r.folder, 'demo.sqlite')), profile = { nodeUuid: randomUUID(), nodeName: 'service-template', disks: [] }
  const legacy = new Controller({ store: root, profile, bridge: r.factory(profile), machine: { disks: [], gpus: [] }, assets: [] })
  const fleet = noPilot(() => new Fleet({ legacy, folder: r.folder, bridgeFactory: r.factory, hardwareEnabled: true, batchDeploy: true, batchInspect: true }))
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); root.close() })
  r.resumes.set(r.nodes[0].profile.nodeUuid, phase === 'completed' ? { ok: true, result: {} } : { ok: false, jobStatus: 'failed', reason: 'SYN_FAILED' })
  assert.equal(fleet.batchGet(batchId).status, 'paused_restart')
  const result = await fleet.batchReconcile(batchId)
  assert.equal(result.members[0].status, { completed: 'succeeded', failed: 'failed', 'not-started': 'blocked' }[phase])
  assert.equal(r.executions().length, 0)
  if (phase === 'failed') assert.equal(result.members[0].resultCode, 'BATCH_INSPECT_FAILED')
})

test('inspect flag is fail-closed before consumption and state exposes the combined gate', t => {
  const r = inspectRig(t, { count: 1 }), plan = r.make()
  r.fleet.batchInspectEnabled = false
  errorCode(() => r.fleet.batchConfirm(consent(plan), 'operator-A'), 'BATCH_ACTION_DISABLED')
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
  assert.equal(r.fleet.state(r.nodes[0].profile.nodeUuid).capabilities.batchInspect, false)
  r.fleet.batchInspectEnabled = true; r.fleet.batchDeployEnabled = false
  errorCode(() => r.fleet.batchConfirm(consent(plan), 'operator-A'), 'BATCH_ACTION_DISABLED')
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
  assert.equal(r.executions().length, 0)
})

for (const enabled of [false, true]) test('Fleet inspect environment flag ' + enabled, t => {
  const previous = process.env.AIDC_BATCH_INSPECT
  try {
    if (enabled) process.env.AIDC_BATCH_INSPECT = '1'; else delete process.env.AIDC_BATCH_INSPECT
    const r = inspectRig(t, { count: 1 })
    assert.equal(r.initialInspect, enabled)
  } finally {
    if (previous === undefined) delete process.env.AIDC_BATCH_INSPECT; else process.env.AIDC_BATCH_INSPECT = previous
  }
})

test('completed inspection can approve disks while the next node is still running', async t => {
  const r = inspectRig(t), { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A')
  await until(() => r.executions().length === 1); r.finish(0)
  await until(() => r.executions().length === 2 && !r.nodes[0].refreshPromise)
  const id = r.nodes[0].profile.nodeUuid, reservedId = r.nodes[1].profile.nodeUuid
  assert.ok(r.fleet.batchBlocker()); assert.equal(r.fleet.state(id).storageApproval.eligible, true)
  const approval = r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id, { planId: approval.id, confirmation: approval.confirmation })
  assert.equal(r.nodes[0].profile.inventoryOnly, false)
  errorCode(() => r.fleet.prepareStorageApproval(reservedId), 'BATCH_NODE_RESERVED')
  assert.equal(r.fleet.state(reservedId).storageApproval.reason, '批次仍保留這台機器，請等待批次結束或完成核對。')
  await assert.rejects(r.fleet.forNode(id).prepare('inspect'), error => error.code === 'BATCH_IN_PROGRESS')
  r.finish(1); await until(() => r.fleet.batchGet(batchId).status === 'completed')
})

test('deployment batch permits only unreserved disk approvals and revocation, not single-node inspection', async t => {
  const r = inspectRig(t, { count: 3, refresh: true }), first = r.nodes[0]
  const plan = r.fleet.batchPlan({ imageId: r.image.id, template: '#cloud-config\nusers: []\n', members: [{ nodeUuid: first.profile.nodeUuid,
    storageTarget: { kind: 'disk', memberWwns: [first.profile.disks[0].wwn] } }] }, 'operator-A').plan
  const { batchId } = r.fleet.batchConfirm({ ...consent(plan), overwriteDisks: true }, 'operator-A', disabledDispatch)
  r.fleet.batchDatabase().start(batchId)
  errorCode(() => r.fleet.revokeStorageApproval(first.profile.nodeUuid), 'BATCH_NODE_RESERVED')
  const c = r.nodes[1], id = c.profile.nodeUuid
  r.fleet.revokeStorageApproval(id); c.store.set('inventory', r.inventory(id))
  const approval = r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id, { planId: approval.id, confirmation: approval.confirmation })
  await assert.rejects(r.fleet.forNode(id).prepare('inspect'), error => error.code === 'BATCH_IN_PROGRESS')
  await assert.rejects(r.fleet.forNode(id).saveAsset({}), error => error.code === 'BATCH_IN_PROGRESS')
  r.fleet.claimed = true
  assert.throws(() => r.fleet.revokeStorageApproval(id), /行政工作/)
})

async function httpRig(t, options = {}) {
  const r = inspectRig(t, { count: 1 }), csrf = 'synthetic-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: req.headers.cookie, csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchInspect: true, batchDispatch: false, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, body, headers = {}, method = 'POST', raw = false) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'operator-A', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject); req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call }
}

for (const flags of [{ batchDeploy: false, batchInspect: false }, { batchDeploy: false, batchInspect: true }, { batchDeploy: true, batchInspect: false }]) test('HTTP disabled gates ' + JSON.stringify(flags), async t => {
  const r = await httpRig(t, flags)
  for (const path of ['preflight', 'plans']) assert.equal((await r.call('batch/inspect/' + path, {})).status, 404)
  assert.equal(r.calls.length, 0)
})

test('HTTP inspect routes share security, refresh, explicit action selection and shared execute/query', async t => {
  const r = await httpRig(t), ids = r.nodes.map(c => c.profile.nodeUuid)
  r.fleet.forNode = () => assert.fail('batch route must ignore selected node header')
  for (const path of ['preflight', 'plans']) {
    const url = 'batch/inspect/' + path, input = path === 'preflight' ? { nodeUuids: ids } : r.input
    for (const [headers, expected] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': 'wrong' }, 403], [{ Host: 'synthetic.invalid' }, 403], [{ Origin: 'https://synthetic.invalid' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
      assert.equal((await r.call(url, input, headers)).status, expected)
    }
    assert.equal((await r.call(url, '{', {}, 'POST', true)).status, 400)
    assert.equal((await r.call(url, input)).status, 200)
  }
  assert.ok(r.calls.some(c => c.action === 'snapshot'))
  const created = await r.call('batch/inspect/plans', r.input), plan = created.body.plan
  assert.equal(plan.action, 'batch_inspect')
  const response = await r.call('batch-deploy/execute', consent(plan))
  assert.equal(response.status, 202)
  const read = await r.call('batch-deploy/batches/' + response.body.batchId, undefined, {}, 'GET')
  assert.equal(read.body.action, 'batch_inspect'); assert.equal(read.body.status, 'confirmed')
  for (const path of ['batch/erase/plans', 'batch/inspect/unknown', 'batch/arbitrary/preflight']) assert.equal((await r.call(path, {})).status, 404)
  assert.equal((await r.call('batch/inspect/preflight', JSON.stringify({ nodeUuids: ids }) + ' '.repeat(13000), {}, 'POST', true)).status, 413)
  assert.equal((await r.call('batch/inspect/plans', JSON.stringify(r.input) + ' '.repeat(15000), {}, 'POST', true)).status, 200)
  assert.equal((await r.call('batch/inspect/plans', ' '.repeat(1024 * 1024 + 1), {}, 'POST', true)).status, 413)
  r.fleet.batchPlan = () => { throw new Error('SYN-PRIVATE /srv/synthetic/private/file') }
  const error = await r.call('batch/inspect/plans', r.input)
  assert.equal(error.status, 409); assert.doesNotMatch(JSON.stringify(error), /SYN-PRIVATE|\/srv\/synthetic/)
  r.fleet.batchPreflight = () => { throw new Error('SYN-PRIVATE /srv/synthetic/private/file') }
  const preflightError = await r.call('batch/inspect/preflight', { nodeUuids: ids })
  assert.equal(preflightError.status, 409); assert.doesNotMatch(JSON.stringify(preflightError), /SYN-PRIVATE|\/srv\/synthetic/)
})

test('shared execute refuses an inspect plan when only the API inspect flag is disabled', async t => {
  const r = await httpRig(t, { batchInspect: false }), plan = r.make()
  const result = await r.call('batch-deploy/execute', consent(plan))
  assert.equal(result.status, 409); assert.equal(result.body.code, 'BATCH_ACTION_DISABLED')
  assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false); assert.equal(r.executions().length, 0)
})

test('storage approval HTTP preserves the fixed batch-node reservation code', async t => {
  const r = await httpRig(t), plan = r.make(), id = r.nodes[0].profile.nodeUuid
  r.fleet.batchConfirm(consent(plan), 'operator-A', disabledDispatch)
  const result = await r.call('storage-approval/prepare', {}, { 'X-Demo-Node': id })
  assert.equal(result.status, 409); assert.equal(result.body.code, 'BATCH_NODE_RESERVED')
  assert.equal(result.body.error, '批次仍保留這台機器，請等待批次結束或完成核對。')
})

test('all reserved approval entrances use BATCH_NODE_RESERVED across active batch states', t => {
  const r = inspectRig(t, { count: 1 }), id = r.nodes[0].profile.nodeUuid
  const { batchId } = r.fleet.batchConfirm(consent(r.make()), 'operator-A', disabledDispatch)
  for (const state of ['dispatching', 'draining', 'paused_restart', 'needs_reconciliation']) {
    r.fleet.batchDatabase().db.prepare('UPDATE batch_runs SET status=? WHERE id=?').run(state, batchId)
    errorCode(() => r.fleet.prepareStorageApproval(id), 'BATCH_NODE_RESERVED')
    errorCode(() => r.fleet.executeStorageApproval(id, {}), 'BATCH_NODE_RESERVED')
    errorCode(() => r.fleet.revokeStorageApproval(id), 'BATCH_NODE_RESERVED')
    assert.equal(r.fleet.state(id).storageApproval.eligible, false)
    assert.equal(r.fleet.state(id).storageApproval.reason, '批次仍保留這台機器，請等待批次結束或完成核對。')
  }
})
