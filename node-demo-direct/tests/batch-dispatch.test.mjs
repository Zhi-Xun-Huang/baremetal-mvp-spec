import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { spawn } from 'node:child_process'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Controller } from '../server/controller.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { defaultBatchTemplate } from '../server/batch-configdrive.mjs'
import { saveConfigDriveVersion } from '../server/configdrive.mjs'
import { createApi } from '../server/server.mjs'

const confirm = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('synthetic batch did not reach the expected state')
}
const changes = controller => controller.store.db.prepare('SELECT total_changes() AS n').get().n

function syntheticRig(t, { count = 3, concurrency = 2, enabled = true } = {}) {
  const cleanupState = { skip: false }
  let cleanup
  t.after(async () => { if (!cleanupState.skip) await cleanup?.() })
  const previousPilot = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  let base
  try { base = rig(t, { nodes: 1 }) }
  finally { if (previousPilot === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = previousPilot }
  const { fleet, store, calls, gates, snapshotGates, folder } = { ...base, folder: base.fleet.folder }
  const Bridge = fleet.legacy.bridge.constructor
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const snapshots = new Map(), rows = []
  const clock = { now: Date.now() }
  // Reuse batch-rig's transport-only SshBridge and deferred gates. No shell or
  // remote fallback is used for any action, including restart fixtures.
  const factory = profile => new Bridge({ profile, transport: async (action, payload, onEvent) => {
    calls.push({ seq: calls.length + 1, nodeUuid: profile.nodeUuid, action, payload })
    if (action === 'snapshot') {
      await snapshotGates.get(profile.nodeUuid)?.promise
      return { ok: true, snapshot: { ...structuredClone(snapshots.get(profile.nodeUuid)), checkedAt: new Date().toISOString() } }
    }
    if (action === 'catalog') return { ok: true, catalog: { checkedAt: new Date().toISOString(), error: null, images: [image] } }
    if (action === 'deploy') {
      onEvent?.({ kind: 'info', message: 'synthetic deploy ' + profile.nodeName })
      const outcome = await gates.get(profile.nodeUuid).promise
      if (outcome?.ok === false) return outcome
      const snapshot = snapshots.get(profile.nodeUuid)
      snapshot.node.provision_state = 'active'; snapshot.node.power_state = 'power on'
      return { ok: true, writesStarted: true, result: { snapshot: { ...structuredClone(snapshot), checkedAt: new Date().toISOString() } } }
    }
    throw new Error('Unexpected synthetic action ' + action)
  } })
  fleet.bridgeFactory = factory
  const nodes = Array.from({ length: count }, (_, index) => {
    const id = randomUUID(), captured = new Date().toISOString()
    const profile = { nodeUuid: id, nodeName: 'node-' + String.fromCharCode(65 + index), registeredNode: true,
      inventoryOnly: false, storageApproval: { runId: randomUUID() }, ip: '10.0.0.' + (10 + index),
      mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0'),
      approvedImages: [{ id: image.id, sha512: image.sha512 }],
      disks: [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme', size_bytes: 1e12 }] }
    const row = { profile, displayName: profile.nodeName }
    rows.push(row)
    fleet.attach(row)
    const controller = fleet.controllers.get(id)
    const snapshot = { checkedAt: captured, node: { uuid: id, name: profile.nodeName, provision_state: 'available',
      power_state: 'power off', deploy_interface: 'direct', maintenance: false, automated_clean: false }, vifs: [{ ID: randomUUID() }] }
    snapshots.set(id, snapshot); gates.set(id, deferred())
    controller.store.set('snapshot', snapshot)
    controller.store.set('catalog', { checkedAt: captured, images: [image], error: null })
    controller.store.set('inventory', { report_sha256: 'b'.repeat(64), report: { node_uuid: id, run_id: randomUUID(), captured_at: captured,
      cpu: { model_name: 'Synthetic CPU', count: 8 }, system: {}, memory: { total_bytes: 32 * 1024 ** 3 }, disks: { devices: profile.disks }, gpus: { devices: [] } } })
    const planId = randomUUID(), jobId = randomUUID()
    controller.store.plan({ id: planId, action: 'ready', cycleNumber: 1 })
    controller.store.begin({ id: jobId, planId, action: 'ready', title: 'ready', idem: randomUUID() })
    controller.store.status(jobId, 'completed')
    controller.connected = true; controller.checkedAt = captured
    return controller
  })
  store.set('registeredNodes', rows)
  fleet.batchDeployEnabled = enabled; fleet.batchDispatchEnabled = enabled
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5, now: () => clock.now })
  const input = { imageId: image.id, concurrency, template: defaultBatchTemplate(), namingRule: { prefix: 'node-', startIndex: 1 },
    members: nodes.map(controller => ({ nodeUuid: controller.profile.nodeUuid,
      storageTarget: { kind: 'disk', memberWwns: [controller.profile.disks[0].wwn] } })) }
  const plan = fleet.batchPlan(input, 'operator-A').plan
  const value = confirm(plan)
  const start = () => fleet.batchConfirm(value, 'operator-A')
  const deployments = () => calls.filter(call => call.action === 'deploy')
  const finish = index => gates.get(nodes[index].profile.nodeUuid).resolve({ ok: true })
  const get = id => fleet.batchGet(id)
  cleanup = async () => {
    fleet.dispatcher.stop()
    for (const gate of snapshotGates.values()) gate.resolve()
    snapshotGates.clear()
    for (const gate of gates.values()) gate.resolve({ ok: true })
    await until(() => fleet.dispatcher.tasks.size === 0 && nodes.every(controller =>
      !['queued','running'].includes(controller.store.unresolved()?.status) && !controller.refreshPromise && !controller.catalogPromise))
  }
  return { ...base, nodes, input, image, plan, value, clock, snapshots, factory, rows, folder, start, deployments, finish, get, cleanupState }
}

for (const mode of ['active','at cap','new content']) test(`batch deployment selects ConfigDrive by verified SHA: ${mode}`, async t => {
  const r=syntheticRig(t,{count:1,concurrency:1}), [controller]=r.nodes
  const { text }=r.fleet.batchDatabase().plan(r.plan.id).plan.configDrives[0]
  const other=text+'\n'
  const save=(body,label)=>controller.saveConfigDrive({text:body,label,expectedVersionId:controller.configDriveVersion().id}).configDrive
  const reused=mode==='new content'?null:save(text,'keep')
  let previous, before
  if(mode==='active') {
    // Mimic pre-upgrade metadata that still has a replaced batch version.
    previous={...saveConfigDriveVersion(controller.store.folder,other,controller.profile.nodeUuid),label:'batch:legacy'}
    before=[...controller.configDriveVersions(),previous]
    controller.store.set('configDriveVersions',before)
  } else {
    const last=mode==='at cap'?49:1
    for(let index=0;index<last;index++) previous=save(other+' '.repeat(index),`manual-${index}`)
    before=controller.configDriveVersions()
    if(mode==='at cap') assert.equal(before.length,50)
    else previous=save(other,'batch:previous')
  }
  const { batchId }=r.start()
  await until(()=>r.deployments().length===1 || r.get(batchId).members[0].status==='blocked')
  assert.equal(r.deployments().length,1,JSON.stringify(r.get(batchId).members))
  const active=controller.configDriveVersion(), selection=r.deployments()[0].payload.configDriveSelection
  assert.equal(selection.id,active.id)
  assert.equal(selection.sha256,r.plan.members[0].configDrive.sha256)
  assert.equal(Buffer.from(selection.dataBase64,'base64').toString('utf8'),text)
  if(reused) {
    assert.equal(active.id,reused.id)
    assert.deepEqual(controller.configDriveVersions(),before)
  } else {
    assert.equal(active.label,'batch:'+batchId)
    assert.deepEqual(controller.configDriveVersions(),[...before,active])
  }
  assert.equal(existsSync(join(controller.store.folder,'configdrives',previous.id+'.json')),mode!=='new content')
  r.finish(0)
  await until(()=>r.get(batchId).status==='completed')
  assert.equal(r.get(batchId).members[0].status,'succeeded')
})

test('batch does not activate an inactive ConfigDrive whose saved bytes fail SHA verification', async t => {
  const r=syntheticRig(t,{count:1,concurrency:1}), [controller]=r.nodes
  const { text }=r.fleet.batchDatabase().plan(r.plan.id).plan.configDrives[0]
  const old=controller.saveConfigDrive({text,expectedVersionId:controller.configDriveVersion().id}).configDrive
  const active=controller.saveConfigDrive({text:text+'\n',expectedVersionId:old.id,label:'batch:keep'}).configDrive
  writeFileSync(join(controller.store.folder,'configdrives',old.id+'.json'),text+'  ')
  const { batchId }=r.start()
  await until(()=>r.get(batchId).members[0].status==='blocked')
  assert.equal(r.deployments().length,0)
  assert.equal(controller.configDriveVersion().id,active.id)
  assert.deepEqual(controller.configDriveVersions(),active.versions)
})

for (const concurrency of [1, 2]) test(`S1/S2 slot limit ${concurrency} lasts until job terminal, with isolated results and just-in-time ConfigDrive`, async t => {
  const r = syntheticRig(t, { concurrency }), { batchId } = r.start()
  await until(() => r.deployments().length >= concurrency)
  assert.equal(r.deployments().length, concurrency)
  const batch = r.get(batchId)
  assert.equal(batch.counts.running, concurrency)
  for (let index = 0; index < r.nodes.length; index++) {
    assert.equal(r.nodes[index].configDriveVersions().length, index < concurrency ? 1 : 0)
    if (index < concurrency) {
      const version = r.nodes[index].configDriveVersion()
      assert.equal(version.sha256, r.plan.members[index].configDrive.sha256)
      assert.equal(version.label, 'batch:' + batchId)
      assert.equal(r.deployments()[index].payload.configDriveSelection.sha256, version.sha256)
      assert.equal(createHash('sha256').update(Buffer.from(r.deployments()[index].payload.configDriveSelection.dataBase64, 'base64')).digest('hex'), version.sha256)
    }
  }
  // Seeing active is insufficient while the worker job is still running.
  r.snapshots.get(r.nodes[0].profile.nodeUuid).node.provision_state = 'active'
  r.fleet.dispatcher.tick()
  assert.equal(r.deployments().length, concurrency)
  for (let index = 0; index < 3; index++) {
    if (index >= concurrency) await until(() => r.deployments().length > index)
    const before = r.get(batchId)
    assert.ok(before.counts.admitting + before.counts.running <= concurrency)
    r.finish(index)
    await until(() => r.get(batchId).members[index].status === 'succeeded')
  }
  await until(() => r.get(batchId).status === 'completed')
  assert.equal(r.get(batchId).counts.succeeded, 3)
  assert.equal(r.fleet.batchBlocker(), null)
  for (const [index, member] of r.get(batchId).members.entries()) {
    assert.equal(member.jobId, r.deployments()[index].payload.jobId)
    assert.equal(member.message, '部署完成，待交付驗收')
    const events = r.nodes[index].store.jobs().find(job => job.id === member.jobId).events
    assert.ok(events.some(event => event.message === 'synthetic deploy ' + r.nodes[index].profile.nodeName))
    assert.ok(!events.some(event => event.message.startsWith('synthetic deploy ') && event.message !== 'synthetic deploy ' + r.nodes[index].profile.nodeName))
  }
})

test('S3 a structured no-write failed job releases its slot and other nodes continue', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  r.gates.get(r.nodes[0].profile.nodeUuid).resolve({ ok: false, jobStatus: 'failed', writesStarted: false, writeApplied: false, reason: 'SYN_REJECTED' })
  await until(() => r.deployments().length === 2)
  r.finish(1)
  await until(() => r.deployments().length === 3)
  r.finish(2)
  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).members[0].status, 'failed')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_JOB_FAILED_NO_WRITES')
  assert.equal(r.get(batchId).counts.succeeded, 2)
  assert.equal(r.fleet.batchBlocker(), null)
})

for (const outcome of [
  { jobStatus: 'unknown', writesStarted: true },
  { jobStatus: 'failed', writesStarted: true },
  { jobStatus: 'failed', writesStarted: false, writeApplied: true },
  { jobStatus: 'failed' },
]) test(`S4/S17 ${JSON.stringify(outcome)} stops new admissions while the other job drains`, async t => {
  const r = syntheticRig(t), { batchId } = r.start()
  await until(() => r.deployments().length === 2)
  r.gates.get(r.nodes[0].profile.nodeUuid).resolve({ ok: false, ...outcome, reason: 'SYN_UNCERTAIN' })
  await until(() => r.get(batchId).status === 'draining')
  assert.equal(r.get(batchId).members[2].status, 'pending')
  r.finish(1)
  await until(() => r.get(batchId).status === 'needs_reconciliation')
  const batch = r.get(batchId)
  assert.equal(batch.members[0].status, outcome.jobStatus)
  assert.equal(batch.members[1].status, 'succeeded')
  assert.equal(batch.members[2].status, 'pending')
  assert.equal(Object.values(batch.counts).reduce((a, b) => a + b, 0), 3)
  assert.equal(r.deployments().length, 2)
  r.fleet.batchConfirm(r.value, 'operator-A')
  assert.equal(r.deployments().length, 2)
})

test('S5 all started jobs unknown preserve quarantine and never claim the remaining node', async t => {
  const r = syntheticRig(t), { batchId } = r.start()
  await until(() => r.deployments().length === 2)
  for (let i = 0; i < 2; i++) r.gates.get(r.nodes[i].profile.nodeUuid).resolve({ ok: false, jobStatus: 'unknown', writesStarted: true, reason: 'SYN_TIMEOUT' })
  await until(() => r.get(batchId).status === 'needs_reconciliation')
  assert.deepEqual(r.get(batchId).members.map(member => member.status), ['unknown','unknown','pending'])
  assert.ok(r.nodes.slice(0, 2).every(controller => controller.store.unresolved()?.status === 'unknown'))
})

test('dispatch flags and hardware off leave confirmation read-only with zero bridge calls', async t => {
  const r = syntheticRig(t, { enabled: false })
  const before = r.nodes.map(changes)
  for (const features of [{ deploy: true, dispatch: false }, { deploy: false, dispatch: true }]) {
    const result = r.fleet.batchConfirm(r.value, 'operator-A', features)
    assert.equal(r.get(result.batchId).status, 'confirmed')
  }
  r.fleet.hardwareEnabled = false
  r.fleet.batchConfirm(r.value, 'operator-A', { deploy: true, dispatch: true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(r.calls, [])
  assert.deepEqual(r.nodes.map(changes), before)
})

test('child plan mismatch blocks before execute, later members continue', async t => {
  const r = syntheticRig(t, { concurrency: 1 })
  const controller = r.nodes[0], prepare = controller.prepare.bind(controller)
  controller.prepare = async (...args) => {
    const child = await prepare(...args)
    const saved = controller.store.getPlan(child.id)
    saved.image = { ...saved.image, name: 'different-os' }
    controller.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved), saved.id)
    return child
  }
  const { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(r.deployments()[0].nodeUuid, r.nodes[1].profile.nodeUuid)
  r.finish(1); await until(() => r.deployments().length === 2); r.finish(2)
  await until(() => r.get(batchId).status === 'partial')
})

test('queued node live drift blocks only that member before ConfigDrive or deployment writes', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  r.snapshots.get(r.nodes[1].profile.nodeUuid).node.power_state = 'power on'
  r.finish(0)
  await until(() => r.deployments().length === 2)
  assert.equal(r.deployments()[1].nodeUuid, r.nodes[2].profile.nodeUuid)
  assert.equal(r.get(batchId).members[1].status, 'blocked')
  assert.equal(r.get(batchId).members[1].resultCode, 'NODE_NOT_READY')
  assert.equal(r.nodes[1].configDriveVersions().length, 0)
  r.finish(2)
  await until(() => r.get(batchId).status === 'partial')
})

test('a conflicting child idempotency key cannot bind a different completed job as batch success', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  const prior = r.nodes[0].store.getJob(r.nodes[0].store.jobs()[0].id)
  r.fleet.batchDatabase().db.prepare('UPDATE batch_members SET child_idem=? WHERE batch_id=? AND position=0').run(prior.idem, batchId)
  await until(() => r.get(batchId).status === 'needs_reconciliation')
  assert.equal(r.get(batchId).members[0].status, 'unknown')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_JOB_BINDING_MISMATCH')
  assert.equal(r.get(batchId).members[0].jobId, null)
  assert.equal(r.deployments().length, 0)
})

test('tampered ConfigDrive never writes a version or executes that member', async t => {
  const r = syntheticRig(t, { concurrency: 1 })
  const db = r.fleet.batchDatabase(), saved = db.plan(r.plan.id).plan
  saved.configDrives[0].text += '\n'
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved), r.plan.id)
  // Confirmation revalidates bytes, so simulate corruption after the valid confirmation.
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify({ ...saved, configDrives: saved.configDrives.map((drive, i) => i ? drive : { ...drive, text: drive.text.slice(0, -1) }) }), r.plan.id)
  const { batchId } = r.start()
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved), r.plan.id)
  await until(() => r.get(batchId).members[0].status === 'blocked')
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_CONFIGDRIVE_MISMATCH')
  assert.equal(r.nodes[0].configDriveVersions().length, 0)
  assert.equal(readdirSync(r.nodes[0].store.folder).includes('configdrives'), false)
  await until(() => r.deployments().length === 1); r.finish(1)
  await until(() => r.deployments().length === 2); r.finish(2)
  await until(() => r.get(batchId).status === 'partial')
})

test('S13 cancellation before claim wins, remains idempotent and requires no hardware feature', t => {
  const r = syntheticRig(t, { enabled: false }), { batchId } = r.start()
  const cancelled = r.fleet.batchCancel(batchId)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.counts.cancelled, 3)
  assert.deepEqual(r.fleet.batchCancel(batchId), cancelled)
  r.fleet.batchConfirm(r.value, 'operator-A', { deploy: true, dispatch: true })
  assert.equal(r.calls.length, 0)
})

// T63 (2026-11-11) replaced "claim wins cancellation": a cancel that lands before the
// admitted member reaches Controller.execute now stops it too, so nothing new is sent.
test('S13 cancellation before execute stops an admitted node; unclaimed nodes release reservations', async t => {
  const r = syntheticRig(t, { concurrency: 1 })
  const gate = deferred(); r.snapshotGates.set(r.nodes[0].profile.nodeUuid, gate)
  const { batchId } = r.start()
  await until(() => r.get(batchId).counts.admitting === 1)
  const cancelling = r.fleet.batchCancel(batchId)
  assert.equal(cancelling.status, 'draining')
  assert.equal(cancelling.counts.cancelled, 2)
  gate.resolve(); r.snapshotGates.clear()
  await until(() => !['draining','dispatching'].includes(r.get(batchId).status))
  const done = r.get(batchId)
  assert.deepEqual(done.members.map(member => member.status), ['blocked','cancelled','cancelled'])
  assert.equal(done.members[0].resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(r.deployments().length, 0)
  assert.equal(r.fleet.batchBlocker(), null)
  assert.equal(done.status, 'partial')
})

test('dispatch deadline blocks only unstarted members, including the hard two-hour cap', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  const batch = r.get(batchId)
  assert.equal(Date.parse(batch.dispatchDeadlineAt) - Date.parse(batch.confirmedAt), 30 * 60_000)
  r.fleet.batchDatabase().db.prepare('UPDATE batch_runs SET dispatch_deadline_at=? WHERE id=?')
    .run(new Date(Date.parse(batch.confirmedAt) + 3 * 60 * 60_000).toISOString(), batchId)
  r.clock.now = Date.parse(batch.confirmedAt) + 2 * 60 * 60_000
  r.finish(0)
  await until(() => r.get(batchId).status === 'partial')
  assert.deepEqual(r.get(batchId).members.map(member => member.status), ['succeeded','blocked','blocked'])
  assert.equal(r.get(batchId).members[1].resultCode, 'BATCH_DISPATCH_EXPIRED')
})

test('an admission whose live queries return after the dispatch deadline never saves ConfigDrive or executes', async t => {
  const r = syntheticRig(t, { concurrency: 1 })
  const gate = deferred(); r.snapshotGates.set(r.nodes[0].profile.nodeUuid, gate)
  const { batchId } = r.start()
  await until(() => r.get(batchId).counts.admitting === 1)
  r.clock.now = Date.parse(r.get(batchId).dispatchDeadlineAt)
  gate.resolve(); r.snapshotGates.clear()
  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.get(batchId).counts.blocked, 3)
  assert.equal(r.get(batchId).members[0].resultCode, 'BATCH_DISPATCH_EXPIRED')
  assert.equal(r.nodes[0].configDriveVersions().length, 0)
  assert.equal(r.deployments().length, 0)
})

test('S12 dispatch fences every write entrance, permits reads, and ends the fence after normal drain', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  const id = r.nodes[1].profile.nodeUuid, api = r.fleet.forNode(id)
  const drive = r.fleet.batchDatabase().plan(r.plan.id).plan.configDrives[1]
  const configInput = { text: drive.text, expectedVersionId: r.nodes[1].configDriveVersion().id, label: 'synthetic-manual' }
  const before = changes(r.nodes[1])
  await assert.rejects(api.saveConfigDrive(configInput), /批次進行中/)
  await assert.rejects(api.prepare('deploy', r.image.id, undefined, r.input.members[1].storageTarget), /批次進行中/)
  assert.equal(changes(r.nodes[1]), before)
  for (const name of ['prepare','execute','power','saveConfigDrive','activateConfigDrive','renameConfigDrive','deleteConfigDrive','startCycle','accept','saveAsset']) {
    await assert.rejects(api[name]({}), /批次進行中/)
  }
  for (const method of ['planEnrollment','prepareOldRemoval','prepareNodeRemoval','prepareRegistrationEdit','executeRegistrationEdit','prepareStorageApproval','revokeStorageApproval']) {
    await assert.rejects(async () => r.fleet[method](id, {}), /批次進行中/)
  }
  await api.refresh(); await api.refreshImages()
  assert.ok(api.state().machine)
  assert.ok((await api.readConfigDrive()).text)
  r.fleet.batchCancel(batchId); r.finish(0)
  await until(() => r.get(batchId).status === 'partial')
  assert.equal(r.fleet.batchBlocker(), null)
  assert.doesNotThrow(() => r.fleet.assertBatchWritable())
  await api.saveConfigDrive(configInput)
  assert.equal(r.nodes[1].configDriveVersion().sha256, drive.sha256)
  await api.prepare('deploy', r.image.id, undefined, r.input.members[1].storageTarget)
})

test('S12 administrative work prevents initial dispatch and later claims; only one batch dispatches', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), db = r.fleet.batchDatabase()
  r.fleet.claimed = true
  assert.equal(r.fleet.batchDispatcher().start(randomUUID()), false)
  r.fleet.claimed = false
  const { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  assert.equal(db.start(randomUUID()), false)
  r.fleet.claimed = true
  r.finish(0)
  await until(() => r.get(batchId).counts.succeeded === 1)
  assert.equal(r.deployments().length, 1)
  r.fleet.claimed = false
  await until(() => r.deployments().length === 2); r.finish(1)
  await until(() => r.deployments().length === 3); r.finish(2)
  await until(() => r.get(batchId).status === 'completed')
})

for (const phase of ['admitting','running']) test(`S6 actual Fleet and node Store restart at ${phase} never submits unstarted members`, async t => {
  const r = syntheticRig(t, { concurrency: 1 })
  if (phase === 'admitting') r.snapshotGates.set(r.nodes[0].profile.nodeUuid, deferred())
  const { batchId } = r.start()
  await until(() => r.get(batchId).members[0].status === phase)
  const callCount = r.calls.length
  r.fleet.shutdown()
  for (const gate of r.snapshotGates.values()) gate.resolve()
  r.snapshotGates.clear()
  for (const gate of r.gates.values()) gate.resolve({ ok: true })
  await Promise.all(r.fleet.dispatcher.tasks.values())
  await new Promise(resolve => setTimeout(resolve, 10))
  r.fleet.closeChildren(); r.fleet.controllers.clear(); r.cleanupState.skip = true

  const reopened = new Store(join(r.folder, 'demo.sqlite'))
  const template = { nodeUuid: randomUUID(), nodeName: 'service-template', disks: [] }
  const legacy = new Controller({ store: reopened, bridge: r.factory(template), profile: template, machine: { disks: [], gpus: [] }, assets: [] })
  const oldFlag = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  let fleet
  try { fleet = new Fleet({ legacy, folder: r.folder, hardwareEnabled: true, bridgeFactory: r.factory, batchDeploy: true, batchDispatch: true }) }
  finally { if (oldFlag === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = oldFlag }
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); reopened.close() })
  const batch = fleet.batchGet(batchId)
  assert.equal(batch.status, 'paused_restart')
  assert.deepEqual(batch.members.map(member => member.status), ['unknown','pending','pending'])
  assert.throws(() => fleet.assertBatchWritable(), /批次進行中/)
  assert.deepEqual(fleet.batchConfirm(r.value, 'operator-A'), { batchId })
  const cancelled = fleet.batchCancel(batchId)
  assert.equal(cancelled.counts.cancelled, 2)
  assert.equal(cancelled.counts.unknown, 1)
  assert.ok(fleet.batchBlocker())
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(r.calls.length, callCount)
})

test('restart of an unclaimed dispatch can cancel every pending member and release the global fence', t => {
  const r = syntheticRig(t, { enabled: false }), { batchId } = r.start()
  const db = r.fleet.batchDatabase()
  db.start(batchId); db.recover(r.fleet.controllers)
  assert.equal(r.get(batchId).status, 'paused_restart')
  assert.equal(r.fleet.batchCancel(batchId).status, 'cancelled')
  assert.equal(r.fleet.batchBlocker(), null)
})

test('existing S2 confirmed rows migrate with a thirty-minute deadline and retain their reservations', t => {
  const r = syntheticRig(t, { enabled: false }), { batchId } = r.start()
  const old = r.fleet.batchDatabase(), confirmedAt = r.get(batchId).confirmedAt
  old.db.exec('ALTER TABLE batch_runs DROP COLUMN dispatch_deadline_at')
  old.close()
  r.fleet.batchStore = new BatchStore(r.store)
  const batch = r.get(batchId)
  assert.equal(batch.status, 'confirmed')
  assert.equal(Date.parse(batch.dispatchDeadlineAt), Date.parse(confirmedAt) + 30 * 60_000)
  assert.equal(batch.counts.pending, 3)
  assert.equal(r.fleet.batchDatabase().db.prepare('SELECT count(*) AS n FROM batch_members WHERE reserved=1').get().n, 3)
  assert.equal(r.calls.length, 0)
})

test('separate Node processes share the atomic claim limit in the migrated Fleet SQLite', async t => {
  const r = syntheticRig(t, { concurrency: 1, enabled: false }), { batchId } = r.start()
  r.fleet.batchDatabase().start(batchId)
  const moduleUrl = new URL('../server/batch-store.mjs', import.meta.url).href
  const program = `import { DatabaseSync } from 'node:sqlite';
    import { BatchStore } from ${JSON.stringify(moduleUrl)};
    const root = new DatabaseSync(process.argv[1]);
    const store = new BatchStore({db:root});
    const claim = store.claim(process.argv[2]);
    process.stdout.write(JSON.stringify({id:claim?.id??null}));
    store.close();root.close();`
  function child() {
    return new Promise((resolve, reject) => {
      const processChild = spawn(process.execPath, ['--input-type=module', '-e', program, join(r.folder, 'demo.sqlite'), batchId], { windowsHide: true, stdio: ['ignore','pipe','pipe'] })
      let output = '', error = ''
      processChild.stdout.on('data', chunk => { output += chunk })
      processChild.stderr.on('data', chunk => { error += chunk })
      processChild.on('error', reject)
      processChild.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(error)))
    })
  }
  const claims = await Promise.all([child(), child(), child()])
  assert.equal(claims.filter(claim => claim.id).length, 1)
  assert.equal(r.get(batchId).counts.admitting, 1)
  assert.equal(r.calls.length, 0)
})

test('cancel API ignores selected node, enforces session/CSRF/Host-Origin and remains available with dispatch disabled', async t => {
  const r = syntheticRig(t, { concurrency: 1 }), { batchId } = r.start()
  await until(() => r.deployments().length === 1)
  r.fleet.forNode = () => assert.fail('batch cancel must not select a node')
  const csrf = 'synthetic-csrf'
  const auth = { getSessionFromRequest: req => req.headers.cookie ? { username: 'operator-A', csrf } : null }
  const server = createApi(r.fleet, { port: 0, auth, batchDeploy: false, batchDispatch: false })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  function post(body = {}, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST',
        path: '/demo-api/batch-deploy/batches/' + batchId + '/cancel', headers: { Cookie: 'synthetic',
          'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, 'X-Demo-Node': randomUUID(), ...headers } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject); req.end(JSON.stringify(body))
    })
  }
  assert.equal((await post({}, { Cookie: '' })).status, 401)
  assert.equal((await post({}, { 'X-Demo-CSRF': 'wrong' })).status, 403)
  assert.equal((await post({}, { Host: 'synthetic.invalid' })).status, 403)
  assert.equal((await post({}, { Origin: 'https://synthetic.invalid' })).status, 403)
  assert.equal((await post({ extra: true })).status, 400)
  const response = await post()
  assert.equal(response.status, 200)
  assert.equal(response.body.status, 'draining')
  assert.equal(response.body.counts.cancelled, 2)
  assert.equal((await post()).body.counts.cancelled, 2)
  r.finish(0)
  await until(() => r.get(batchId).status === 'partial')
})

test('HTTP execute honors the dispatch switch and enabling both switches admits the confirmed batch once', async t => {
  const r = syntheticRig(t, { count: 1, concurrency: 1, enabled: false })
  const csrf = 'synthetic-csrf', auth = { getSessionFromRequest: () => ({ username: 'operator-A', csrf }) }
  r.fleet.batchRefresh = async () => {}; r.fleet.batchBeforeConfirm = async () => {}
  const servers = [false, true].map(batchDispatch => createApi(r.fleet, { port: 0, auth, batchDeploy: true, batchDispatch }))
  for (const server of servers) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
  }
  function execute(server) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/demo-api/batch-deploy/execute',
        headers: { 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
      })
      req.on('error', reject); req.end(JSON.stringify(r.value))
    })
  }
  const preview = await execute(servers[0])
  assert.equal(preview.status, 202)
  assert.equal(r.get(preview.body.batchId).status, 'confirmed')
  assert.equal(r.calls.length, 0)
  const dispatched = await execute(servers[1])
  assert.deepEqual(dispatched, preview)
  await until(() => r.deployments().length === 1)
  r.finish(0)
  await until(() => r.get(dispatched.body.batchId).status === 'completed')
  await execute(servers[1])
  assert.equal(r.deployments().length, 1)
})
