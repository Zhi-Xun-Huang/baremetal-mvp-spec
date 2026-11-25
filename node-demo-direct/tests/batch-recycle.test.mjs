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
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'
import { batchDigest, createBatchPlan } from '../server/batch-plan.mjs'

const operator = 'synthetic-operator'
const features = { deploy: true, dispatch: true, recycle: true }
const noDispatch = { ...features, dispatch: false }
const rejectsCode = (fn, code) => assert.throws(fn, { code })
const confirm = plan => ({ planId: plan.id, confirmation: plan.confirmation, digest: plan.digest,
  idempotencyKey: randomUUID(), exclusiveWindow: true, overwriteDisks: true })

async function until(predicate) {
  for (let i = 0; i < 1000; i++) {
    const value = predicate()
    if (value) return value
    await delay(5)
  }
  assert.fail('Synthetic batch did not reach the expected state')
}

function record(controller, action, status = 'completed', result = '') {
  const id = randomUUID(), planId = randomUUID()
  controller.store.plan({ id: planId, action, cycleNumber: controller.store.cycleNumber() })
  controller.store.begin({ id, action, planId, title: action, idem: randomUUID() })
  controller.store.status(id, status, result)
  return id
}

function fixture(t, { count = 2, concurrency = 1, accepted = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'aidc-t92-'))
  const snapshots = new Map(), hooks = new Map(), gates = new Map(), resumes = new Map()
  const calls = [], cleanup = []
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const template = { nodeUuid: randomUUID(), nodeName: 'synthetic-template', disks: [] }
  const freshSnapshot = id => ({ ...structuredClone(snapshots.get(id)), checkedAt: new Date().toISOString() })
  function factory(profile) {
    const id = profile.nodeUuid
    return { profile: structuredClone(profile), async invoke(action, payload) {
      if (action === 'snapshot') {
        await hooks.get(id)?.()
        return { ok: true, snapshot: freshSnapshot(id) }
      }
      calls.push({ action, id, payload: structuredClone(payload), profile: structuredClone(this.profile) })
      assert.equal(action, 'recycle')
      const result = await gates.get(id).promise
      if (result) return result
      Object.assign(snapshots.get(id).node, { provision_state: 'available', power_state: 'power off' })
      return { ok: true, result: { snapshot: freshSnapshot(id), storageMode: 'direct' } }
    }, async resume(jobId) {
      calls.push({ action: 'resume', id, jobId })
      return resumes.get(id) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    } }
  }
  let root, fleet
  function open() {
    root = new Store(join(folder, 'demo.sqlite'))
    const legacy = new Controller({ store: root, bridge: factory(template), profile: template,
      hardwareEnabled: true, machine: { disks: [], gpus: [] }, assets: [] })
    const previous = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE = '0'
    try { fleet = new Fleet({ legacy, folder, bridgeFactory: factory, hardwareEnabled: true,
      batchEnabled: true }) }
    finally {
      if (previous === undefined) delete process.env.AIDC_PILOT_NODE
      else process.env.AIDC_PILOT_NODE = previous
    }
    fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  const ids = Array.from({ length: count }, () => randomUUID())
  const inventoryFor = (nodeUuid, disks) => {
    const report = { node_uuid: nodeUuid, run_id: randomUUID(), captured_at: new Date().toISOString(),
      cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
      system: { manufacturer: 'Synthetic', product_name: 'Synthetic server', serial_number: 'SYN' }, gpus: { devices: [] },
      coverage: { disks: 'complete' }, disks: { status: 'complete', devices: disks } }
    return { report, report_sha256: batchDigest(report) }
  }
  const rows = ids.map((nodeUuid, index) => {
    const nodeName = 'synthetic-recycle-' + index
    const disks = Array.from({ length: index === 1 ? 3 : 2 }, (_, disk) => ({ wwn: `eui.synthetic-${index}-${disk}`,
      serial: `SYN-${index}-${disk}`, model: 'Synthetic SSD', transport: disk ? 'sata' : 'nvme', size_bytes: 1e12 }))
    const inventory = inventoryFor(nodeUuid, disks)
    const profile = { nodeUuid, nodeName, disks, registeredNode: true, inventoryOnly: false,
      storageApproval: { planId: randomUUID(), approvedAt: inventory.report.captured_at, reportSha256: inventory.report_sha256,
        inventoryRunId: inventory.report.run_id, diskCount: disks.length }, approvedImages: [image],
      bmcAddress: `https://bmc-${index}.invalid`, redfishSystemId: '/redfish/v1/Systems/1',
      ip: `10.222.0.${20 + index}`, mac: `02:00:00:00:00:0${index}` }
    const row = { profile, displayName: `Display name ${index}` }
    fleet.attach(row)
    const c = fleet.node(nodeUuid)
    snapshots.set(nodeUuid, { node: { uuid: nodeUuid, name: nodeName, provision_state: 'active', power_state: 'power on',
      maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: [{ ID: randomUUID() }] })
    const snapshot = freshSnapshot(nodeUuid)
    c.connected = true; c.checkedAt = snapshot.checkedAt
    c.store.set('snapshot', snapshot); c.store.set('inventory', inventory)
    c.store.set('catalog', { images: [image], checkedAt: snapshot.checkedAt, error: null })
    for (const action of ['prepare', 'inspect', 'erase', 'ready']) record(c, action)
    const deployJobId = record(c, 'deploy')
    if (index === 1) {
      c.store.set('storageMode', 'raid1')
      c.store.set('storageReceipt', { target: { kind: 'raid', memberWwns: [disks[0].wwn, disks[1].wwn] } })
    }
    if (accepted) {
      // Keep the synthetic deploy and attestation ordered even on a coarse clock.
      const acceptedAt = Date.now()
      c.store.db.prepare('UPDATE jobs SET created_at=?, finished_at=? WHERE id=?').run(
        new Date(acceptedAt - 2).toISOString(), new Date(acceptedAt - 1).toISOString(), deployJobId)
      record(c, 'accept')
      c.store.set('acceptance', { nodeUuid, boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true,
        notes: 'Synthetic operator attestation', source: 'operator-attestation', at: new Date(acceptedAt).toISOString(),
        ...(index === 1 ? { raid: true } : {}) })
    }
    gates.set(nodeUuid, Promise.withResolvers())
    return row
  })
  root.set('registeredNodes', rows)
  const input = { members: ids.map(nodeUuid => ({ nodeUuid })), concurrency }
  const preflight = (nodeUuids = ids) => fleet.batchPreflight({ nodeUuids }, 'recycle')
  const make = (value = input) => {
    const result = fleet.batchPlan(value, operator, 'recycle')
    assert.ok(result.eligible, JSON.stringify(result.nodes))
    return result.plan
  }
  const batch = id => fleet.batchGet(id)
  t.after(async () => {
    fleet.dispatcher.stop()
    for (const gate of gates.values()) gate.resolve()
    for (const fn of cleanup) fn()
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => [...fleet.controllers.values()].every(c => !c.refreshPromise && c.timers.size === 0))
    close()
    rmSync(folder, { recursive: true })
  })
  return { get fleet() { return fleet }, node: (index = 0) => fleet.node(ids[index]), ids, input, calls, hooks, cleanup, image,
    preflight, make, batch, begin: (plan = make(), selected = features) => fleet.batchConfirm(confirm(plan), operator, selected).batchId,
    release: (index, result) => gates.get(ids[index]).resolve(result), resumes,
    setSnapshot(index, patch) {
      Object.assign(snapshots.get(ids[index]).node, patch)
      fleet.node(ids[index]).store.set('snapshot', freshSnapshot(ids[index]))
    }, restart() { close(); open() } }
}

const reason = (row, code) => row.reasons.find(issue => issue.code === code)
const stage = c => c.state().stages.find(item => item.id === 'recycle')

for (const provision_state of ['active','available','manageable','deploy failed']) {
  test('T141 single early recycle closes the unfinished cycle from '+provision_state,async t=>{
    const r=fixture(t,{count:1,accepted:false}),c=r.node()
    c.store.db.exec('DELETE FROM jobs')
    r.setSnapshot(0,{provision_state})
    assert.equal(stage(c).enabled,true)
    assert.equal(stage(c).earlyRecycle,true)
    const plan=await c.prepare('recycle')
    assert.ok(plan.effects.includes('本輪尚未交付驗收，回收會中止本輪'))
    if (provision_state==='active') assert.ok(plan.effects.some(s=>s.includes('結束現有 OS')))
    await assert.rejects(c.execute({...confirm(plan),overwriteDisks:false}),/確認/)
    const {jobId}=await c.execute(confirm(plan))
    r.release(0)
    await until(()=>c.store.getJob(jobId).status==='completed')
    assert.equal(c.state().jobs.find(j=>j.id===jobId).earlyRecycle,true)
    assert.equal(c.state().cycle.canStartNext,true)
    assert.equal(c.state().stages.find(s=>s.id==='prepare').enabled,false)
    assert.equal(c.startCycle({expectedCycleNumber:1,confirmed:true}).cycle.number,2)
  })
}

test('T141 early recycle keeps all idle and job fences',t=>{
  const r=fixture(t,{count:1,accepted:false}),c=r.node()
  for (const patch of [{provision_state:'clean failed'},{target_power_state:'power on'},{target_provision_state:'active'},
      {reservation:'conductor'},{maintenance:true},{allocation_uuid:randomUUID()},{service_step:{step:'busy'}}]) {
    r.setSnapshot(0,patch)
    assert.equal(stage(c).enabled,false)
    assert.equal(r.preflight().eligible,false)
    if (patch.provision_state) assert.match(stage(c).reason,/原步驟/)
    r.setSnapshot(0,{...Object.fromEntries(Object.keys(patch).map(k=>[k,null])),maintenance:false,provision_state:'manageable'})
  }
  c.profile.inventoryOnly=true
  assert.match(stage(c).reason,/第 9 步/)
  c.profile.inventoryOnly=false
  c.store.set('burninOpen',{origin:'manageable'})
  assert.equal(stage(c).enabled,false)
  c.store.set('burninOpen',null)
  c.store.set('customerHold',{invalid:true})
  assert.equal(stage(c).enabled,false)
  c.store.set('customerHold',null)
  const id=record(c,'power','running')
  assert.equal(stage(c).enabled,false)
  c.store.status(id,'unknown')
  assert.equal(stage(c).enabled,false)
})

test('T141 mixed delivery freezes per-node mode and rejects dispatch state drift',async t=>{
  const r=fixture(t,{accepted:false}),c=r.node(1)
  record(c,'accept')
  c.store.set('acceptance',{nodeUuid:r.ids[1],boot:true,network:true,rootDisk:true,gpu:true,excludedDisk:true,
    raid:true,at:new Date().toISOString(),source:'operator-attestation'})
  const plan=r.make()
  assert.deepEqual(plan.members.map(m=>[m.earlyRecycle,m.accepted,m.provisionState]),[[true,false,'active'],[false,true,'active']])
  const id=r.begin(plan,noDispatch)
  r.setSnapshot(0,{provision_state:'available'})
  r.fleet.batchDispatcher().start(id)
  r.release(1)
  await until(()=>r.batch(id).members[0].status==='blocked')
  assert.equal(r.calls.some(call=>call.id===r.ids[0]),false)
})

for (const forceOffFallback of [false, true]) {
  test(`direct and RAID1 recycle with forceOffFallback=${forceOffFallback}`, async t => {
    const r = fixture(t, { concurrency: 2 })
    const plan = r.make({ ...r.input, ...(forceOffFallback ? { forceOffFallback } : {}) })
    assert.equal(plan.action, 'batch_recycle')
    assert.equal(plan.confirmation, 'RECYCLE 2')
    assert.equal(plan.forceOffFallback, forceOffFallback)
    assert.deepEqual(plan.members.map(m => [m.storageMode, m.diskCount, m.accepted]), [['direct', 2, true], ['raid1', 3, true]])
    const id = r.begin(plan)
    await until(() => r.calls.length === 2)
    for (const [i, member] of plan.members.entries()) {
      const received = r.calls.find(call => call.id === member.nodeUuid)
      assert.equal(received.payload.storageMode, member.storageMode)
      assert.deepEqual(received.payload.storageTarget, member.storageTarget)
      assert.equal(received.payload.forceOffFallback, forceOffFallback || undefined)
      assert.equal(received.payload.authorized, true)
      assert.equal(received.payload.exclusiveWindow, true)
      assert.deepEqual(received.profile.disks.map(d => d.wwn).sort(), member.storageApproval.diskWwns)
      assert.equal(member.storageApproval.reportSha256, r.node(i).profile.storageApproval.reportSha256)
      r.release(i)
    }
    await until(() => r.batch(id).status === 'completed')
    assert.equal(r.batch(id).forceOffFallback, forceOffFallback)
    for (const [i, member] of r.batch(id).members.entries()) {
      const c = r.node(i)
      assert.equal(member.message, '已退役、擦除並回到 available；可開始新一輪部署')
      assert.equal(c.store.get('storageMode'), 'direct')
      assert.equal(c.store.get('snapshot').node.provision_state, 'available')
      assert.equal(c.state().cycle.canStartNext, true)
      const state = c.startCycle({ expectedCycleNumber: member.cycleNumber, confirmed: true })
      assert.equal(state.cycle.number, 2)
      assert.equal(state.cycle.history[0].recycleJobId, member.jobId)
      assert.equal(c.store.getJob(member.jobId).cycle_number, 1)
      assert.equal(r.batch(id).members[i].cycleNumber, 1)
    }
  })
}

const eligibility = [
  // 依 2026-11-20 使用者決定，未驗收的 active 節點可中止本輪。
  ['未驗收', false, () => {}, null, 'active'],
  ['已驗收', true, () => {}, null],
  ['完整回收重試', true, r => record(r.node(), 'recycle', 'failed', 'SYN_FAILED'), 'RECYCLE_RETRY_SINGLE_NODE'],
  ['網路續作', true, r => { r.setSnapshot(0, { provision_state: 'manageable', power_state: 'power off' });
    record(r.node(), 'recycle', 'failed', 'IP_OR_MAC_CONFLICT'); assert.equal(stage(r.node()).networkOnly, true) }, 'RECYCLE_RETRY_SINGLE_NODE'],
  ['跑測未收尾', true, r => r.node().store.set('burninOpen', { origin: 'available' }), 'BURNIN_OPEN'],
  ['客戶機圍欄', true, r => r.node().store.set('customerHold', { invalid: true }), 'CUSTOMER_HOLD'],
  ['已有執行中工作', true, r => record(r.node(), 'power', 'running'), 'JOB_IN_PROGRESS'],
  // 依 2026-11-20 使用者決定，未部署的 manageable 節點也可提前回收。
  ['未部署 manageable', false, r => r.setSnapshot(0, { provision_state: 'manageable', power_state: 'power off' }), null, 'manageable'],
  ['未核定磁碟', true, r => { r.node().profile.disks = [] }, 'RECYCLE_DISKS_NOT_APPROVED'],
  ['結果未知', true, r => record(r.node(), 'power', 'unknown'), 'JOB_UNKNOWN'],
  ['快照過期', true, r => { r.node().checkedAt = new Date(Date.now() - 65_000).toISOString() }, 'SNAPSHOT_REFRESH_REQUIRED'],
  ['行政工作未完成', true, r => { r.fleet.claimed = true }, 'ADMINISTRATIVE_PENDING'],
]

for (const [label, accepted, setup, code, earlyState] of eligibility) test(`preflight ${label}`, t => {
  const r = fixture(t, { count: 1, accepted })
  setup(r)
  const single = stage(r.node()), { nodes: [row] } = r.preflight()
  assert.equal(row.accepted, accepted)
  assert.equal(row.eligible, code === null)
  if (code) assert.ok(reason(row, code), JSON.stringify(row.reasons))
  assert.equal(reason(row, 'RECYCLE_STAGE_UNAVAILABLE')?.message, single.enabled ? undefined : single.reason)
  if (earlyState) {
    assert.equal(row.provisionState, earlyState)
    assert.equal(single.enabled, true)
    assert.equal(single.earlyRecycle, true)
    assert.equal(row.earlyRecycle, true)
  }
  if (label === '已驗收') assert.deepEqual(row.warnings.map(issue => issue.code), ['ACTIVE_OS_WILL_STOP', 'POWER_ON_SHUTDOWN'])
})

test('preflight rejects a completed accept job without an acceptance record', t => {
  const r = fixture(t, { count: 1, accepted: false }), c = r.node()
  const jobId = record(c, 'accept')
  assert.equal(c.store.getJob(jobId).status, 'completed')
  assert.equal(c.store.get('acceptance'), null)
  // 依 2026-11-20 使用者決定，已完成驗收工作但缺憑據時，兩個入口都要求重做第 7 步。
  const single = stage(c)
  assert.equal(single.enabled, false)
  assert.match(single.reason, /請先重新完成第 7 步驗收/)

  const { eligible, nodes: [row] } = r.preflight()
  assert.equal(eligible, false)
  assert.equal(row.accepted, false)
  assert.equal(row.eligible, false)
  assert.deepEqual(reason(row, 'RECYCLE_ACCEPTANCE_INVALID'), { code: 'RECYCLE_ACCEPTANCE_INVALID',
    message: single.reason })
  assert.equal(row.earlyRecycle, false)
  assert.deepEqual(r.calls, [])
})

test('request shape, confirmation, digest and reservation are strict', t => {
  const r = fixture(t, { count: 1 }), db = r.fleet.batchDatabase()
  for (const input of [{ ...r.input, unrelated: true }, { ...r.input, forceOffFallback: 'true' }, { ...r.input, forceOffFallback: null },
    { ...r.input, members: [{ nodeUuid: r.ids[0], forceOffFallback: true }] }, { ...r.input, concurrency: 0 }]) {
    rejectsCode(() => r.make(input), 'BATCH_INPUT_INVALID')
  }
  const plan = r.make(), truePlan = r.make({ ...r.input, forceOffFallback: true })
  const submit = value => r.fleet.batchConfirm(value, operator, noDispatch)
  for (const field of ['exclusiveWindow', 'overwriteDisks']) {
    const input = confirm(plan); delete input[field]
    rejectsCode(() => submit(input), 'BATCH_CONSENT_REQUIRED')
  }
  rejectsCode(() => submit({ ...confirm(plan), confirmation: 'RECYCLE 2' }), 'BATCH_CONSENT_REQUIRED')
  rejectsCode(() => submit({ ...confirm(truePlan), digest: plan.digest }), 'BATCH_DIGEST_MISMATCH')
  const stored = db.plan(plan.id).plan
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify({ ...stored, forceOffFallback: true }), plan.id)
  rejectsCode(() => submit(confirm(plan)), 'BATCH_DIGEST_MISMATCH')
  assert.equal(db.plan(plan.id).consumed, false)
  submit(confirm(truePlan))
  assert.ok(reason(r.preflight().nodes[0], 'BATCH_NODE_RESERVED'))
})

for (const [label, change] of [
  ['approved disks', c => { c.profile.disks[0].wwn = 'eui.changed' }],
  ['approval report SHA', c => { c.profile.storageApproval.reportSha256 = 'f'.repeat(64) }],
  ['inventory report', c => {
    const inventory = c.store.get('inventory')
    c.store.set('inventory', { ...inventory, report: { ...inventory.report, run_id: randomUUID() } })
  }],
  ['storage mode', c => c.store.set('storageMode', 'raid1')],
]) {
  for (const boundary of ['confirmation', 'admission', 'beforeBegin']) test(`${label} drift at ${boundary} blocks without writes`, async t => {
    const r = fixture(t, { count: 1 }), plan = r.make(), c = r.node()
    if (boundary === 'confirmation') {
      change(c)
      rejectsCode(() => r.begin(plan), 'BATCH_PLAN_DRIFT')
    } else {
      const id = r.begin(plan, noDispatch)
      if (boundary === 'admission') change(c)
      else {
        let reads = 0
        r.hooks.set(r.ids[0], () => { if (++reads === 3) change(c) })
      }
      assert.equal(r.fleet.batchDispatcher().start(id), true)
      const member = await until(() => r.batch(id).members.find(m => m.status === 'blocked'))
      assert.equal(member.resultCode, 'BATCH_MEMBER_DRIFT')
      if (boundary === 'beforeBegin') assert.equal(c.store.getPlan(member.childPlanId).consumed, false)
      assert.equal(member.jobId, null)
    }
    assert.deepEqual(r.calls, [])
  })
}

for (const [code, duplicate] of [
  ['BATCH_DUPLICATE_BMC_SYSTEM', r => Object.assign(r.node(1).profile,
    { bmcAddress: 'https://BMC-0.invalid.:443/', redfishSystemId: '/redfish/v1/Systems/1/' })],
  ['BATCH_DUPLICATE_DISK_WWN', r => { r.node(0).profile.disks[0].wwn = r.node(1).profile.disks[2].wwn.toUpperCase() }],
]) test(`${code} blocks preview, freeze, confirmation and admission`, async t => {
  const r = fixture(t), plan = r.make(), original = structuredClone(r.node(1).profile), disk = r.node(0).profile.disks[0].wwn
  duplicate(r)
  for (const row of r.preflight().nodes) assert.deepEqual(reason(row, code).nodeUuids, r.ids)
  assert.equal(r.fleet.batchPlan(r.input, operator, 'recycle').plan, null)
  rejectsCode(() => r.begin(plan), code)
  Object.assign(r.node(1).profile, original); r.node(0).profile.disks[0].wwn = disk
  const id = r.begin(plan, noDispatch)
  duplicate(r)
  r.fleet.batchDispatcher().start(id)
  await until(() => r.batch(id).counts.blocked === 2)
  assert.ok(r.batch(id).members.every(member => member.resultCode === code))
  assert.deepEqual(r.calls, [])
})

function tamper(c, childId, fields) {
  const plan = c.store.getPlan(childId)
  c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify({ ...plan, ...fields }), childId)
}

for (const fields of [{ resumeNetworkOnly: true }, { storageMode: 'raid1' }, { destructive: false },
  { shutdownMayBeNeeded: false }, { profileHash: 'f'.repeat(64) }, { disks: [] }]) test(`child tampering ${Object.keys(fields)[0]}`, async t => {
  const r = fixture(t, { count: 1 }), c = r.node(), db = r.fleet.batchDatabase(), childPlan = db.childPlan.bind(db)
  t.mock.method(db, 'childPlan', (member, id) => { childPlan(member, id); tamper(c, id, fields) })
  const id = r.begin()
  const member = await until(() => r.batch(id).members.find(m => m.status === 'blocked'))
  assert.equal(member.resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(c.store.getPlan(member.childPlanId).consumed, false)
  assert.deepEqual(r.calls, [])
})

test('child changed during final refresh is rejected even when execute already loaded it', async t => {
  const r = fixture(t, { count: 1 }), id = r.begin()
  let reads = 0
  r.hooks.set(r.ids[0], () => {
    if (++reads === 3) tamper(r.node(), r.batch(id).members[0].childPlanId, { resumeNetworkOnly: true })
  })
  const member = await until(() => r.batch(id).members.find(m => m.status === 'blocked'))
  assert.equal(member.resultCode, 'BATCH_CHILD_PLAN_MISMATCH')
  assert.equal(r.node().store.getPlan(member.childPlanId).consumed, false)
  assert.deepEqual(r.calls, [])
})

test('RAID target drift in the last refresh never reaches the worker', async t => {
  const r = fixture(t), c = r.node(1)
  const plan = r.make({ members: [{ nodeUuid: r.ids[1] }] }), id = r.begin(plan)
  let reads = 0
  r.hooks.set(r.ids[1], () => {
    if (++reads !== 3) return
    const receipt = c.store.get('storageReceipt')
    receipt.target.memberWwns[1] = c.profile.disks[2].wwn
    c.store.set('storageReceipt', receipt)
  })
  const member = await until(() => r.batch(id).members.find(m => m.status === 'blocked'))
  assert.equal(member.resultCode, 'BATCH_MEMBER_DRIFT')
  assert.equal(c.store.getPlan(member.childPlanId).consumed, false)
  assert.deepEqual(r.calls, [])
})

for (const jobStatus of ['failed', 'unknown']) test(`${jobStatus} stops a sibling in execute's final refresh and leaves later members pending`, async t => {
  const r = fixture(t, { count: 3, concurrency: 2 })
  const hold = Promise.withResolvers(), reached = Promise.withResolvers()
  r.cleanup.push(hold.resolve)
  let reads = 0
  r.hooks.set(r.ids[1], () => { if (++reads === 3) { reached.resolve(); return hold.promise } })
  const id = r.begin()
  await Promise.race([reached.promise, delay(2500).then(() => assert.fail('Final refresh did not start'))])
  const first = await until(() => r.calls.find(call => call.id === r.ids[0]))
  r.release(0, { ok: false, jobStatus, writesStarted: false, reason: 'SYN_FAILED' })
  await until(() => r.batch(id).stopReason)
  hold.resolve()
  await until(() => r.batch(id).status === 'needs_reconciliation')
  const [failed, blocked, pending] = r.batch(id).members
  assert.equal(failed.status, jobStatus)
  assert.equal(failed.resultCode, jobStatus === 'failed' ? 'BATCH_RECYCLE_FAILED' : 'BATCH_JOB_UNKNOWN')
  assert.equal(r.node().store.getJob(first.payload.jobId).cycle_number, 1)
  assert.equal(r.node().state().cycle.canStartNext, false)
  assert.equal(blocked.resultCode, 'BATCH_STOPPED_BEFORE_EXECUTE')
  assert.equal(blocked.message, '批次已停止，這台未送出')
  assert.equal(r.node(1).store.getPlan(blocked.childPlanId).consumed, false)
  assert.equal(r.fleet.batchNodeReserved(r.ids[1]), false)
  assert.equal(r.fleet.batchNodeReserved(r.ids[0]), true)
  assert.equal(pending.status, 'pending')
  assert.equal(r.calls.length, 1)
})

test('durable no-write outcome permits the next node', async t => {
  const r = fixture(t), id = r.begin()
  const first = await until(() => r.calls[0])
  r.node().store.set('jobWriteOutcome:' + first.payload.jobId, { writesStarted: false, writeApplied: false })
  r.release(0, { ok: false, jobStatus: 'failed', writesStarted: false, reason: 'SYN_FAILED' })
  await until(() => r.calls.length === 2)
  r.release(1)
  await until(() => r.batch(id).status === 'partial')
  assert.deepEqual(r.batch(id).members.map(m => m.status), ['failed', 'succeeded'])
})

test('restart reconciles bound completed and unknown jobs after cycle advance without reissuing recycle', async t => {
  const r = fixture(t, { concurrency: 2 }), id = r.begin()
  await until(() => r.batch(id).counts.running === 2)
  const before = r.batch(id)
  r.fleet.dispatcher.stop()
  r.release(0)
  r.release(1, { ok: false, jobStatus: 'unknown', writesStarted: true, reason: 'SYN_UNKNOWN' })
  await until(() => [r.node(), r.node(1)].every(c => c.timers.size === 0))
  r.node().startCycle({ expectedCycleNumber: 1, confirmed: true })
  r.setSnapshot(1, { provision_state: 'available', power_state: 'power off' })
  const snapshot = r.node(1).store.get('snapshot')
  r.resumes.set(r.ids[1], { ok: true, result: { snapshot, storageMode: 'direct' } })
  r.restart()
  assert.equal(r.batch(id).status, 'paused_restart')
  assert.equal(r.node().store.cycleNumber(), 2)
  const settled = await r.fleet.batchReconcile(id)
  assert.equal(settled.status, 'completed')
  assert.deepEqual(settled.members.map(m => m.jobId), before.members.map(m => m.jobId))
  assert.deepEqual(settled.members.map(m => m.cycleNumber), [1, 1])
  assert.deepEqual(r.calls.map(call => call.action), ['recycle', 'recycle', 'resume'])
  assert.equal(r.calls.at(-1).jobId, before.members[1].jobId)
})

async function apiFixture(t, options = {}) {
  const r = fixture(t, { count: 1 })
  const csrf = 'synthetic-csrf', auth = { getSessionFromRequest: req => req.headers.cookie ? { username: operator, csrf } : null }
  r.fleet.batchDispatcher().stop() // Keep the confirmed batch available for HTTP assertions.
  const server = createApi(r.fleet, { port: 0, auth, batchEnabled: true, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (path, body, { headers = {}, method = 'POST', raw = false } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/demo-api/' + path, method,
      headers: { Cookie: 'synthetic', 'Content-Type': 'application/json', 'X-Demo-CSRF': csrf, ...headers } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : raw ? body : JSON.stringify(body))
  })
  return { ...r, call }
}


test('HTTP explicit routes, security, public errors and shared confirmation and query', async t => {
  const r = await apiFixture(t)
  for (const [path, body] of [['preflight', { nodeUuids: r.ids }], ['plans', r.input]]) {
    const route = 'batch/recycle/' + path
    for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-Demo-CSRF': 'wrong' }, 403],
      [{ Host: 'synthetic.invalid' }, 403], [{ Origin: 'https://synthetic.invalid' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
      assert.equal((await r.call(route, body, { headers })).status, status)
    }
    assert.equal((await r.call(route, '{', { raw: true })).status, 400)
    assert.equal((await r.call(route, undefined, { method: 'GET' })).status, 404)
    assert.equal((await r.call(route, body)).status, 200)
  }
  for (const path of ['batch/recycle/unknown', 'batch/recycle/plans/', 'batch/RECYCLE/plans']) assert.equal((await r.call(path, {})).status, 404)
  assert.equal(r.fleet.state(r.ids[0]).capabilities.batchRecycle, true)
  r.fleet.batchEnabled = false
  assert.equal(r.fleet.state(r.ids[0]).capabilities.batchRecycle, false)
  r.fleet.batchEnabled = true
  const plan = (await r.call('batch/recycle/plans', r.input)).body.plan
  assert.equal(Object.hasOwn(plan, 'request'), false)
  assert.equal(JSON.stringify(plan).includes('bmc-0.invalid'), false)
  const accepted = await r.call('batch-deploy/execute', confirm(plan))
  assert.equal(accepted.status, 202)
  const query = await r.call('batch-deploy/batches/' + accepted.body.batchId, undefined, { method: 'GET' })
  assert.equal(query.status, 200)
  assert.equal(query.body.action, 'batch_recycle')
  assert.deepEqual(query.body.members.map(m => [m.diskCount, m.storageMode]), [[2, 'direct']])
  t.mock.method(r.fleet, 'batchPlan', () => { throw Object.assign(new Error('SYN_PRIVATE'), { status: 500 }) })
  const unexpected = await r.call('batch/recycle/plans', r.input)
  assert.equal(unexpected.status, 500)
  assert.doesNotMatch(JSON.stringify(unexpected.body), /SYN_PRIVATE/)
  assert.deepEqual(r.calls, [])
})

test('existing registry actions keep their adapter implementations and reject recycle digest substitution', t => {
  const r = fixture(t, { count: 1 }), recycle = r.make()
  const ids = ['deploy', 'inspect', 'ready', 'prepare', 'erase', 'ip']
  const prior = createBatchActionRegistry(ids.map(id => defaultBatchActions.requireId(id)))
  const c = r.node(), [nodeUuid] = r.ids
  c.store.db.prepare("DELETE FROM jobs WHERE action IN ('prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept')").run()
  r.setSnapshot(0, { provision_state: 'manageable', power_state: 'power off' })
  const ip = '10.222.0.30'
  const ipObservations = new Map([[nodeUuid, { profileHash: batchDigest(c.profile), row: { eligible: true }, observation: {
    oldVif: c.store.get('snapshot').vifs[0].ID, state: 'manageable', networkAttached: true, oldIp: c.profile.ip,
    newIp: ip, releaseNetwork: true, subnetCidr: '10.222.0.0/24', allocationPools: [], gatewayIp: '10.222.0.1',
  } }]])
  for (const [action, input, precedingJob] of [
    ['ip', { members: [{ nodeUuid, ip }] }], ['prepare', r.input], ['inspect', r.input, 'prepare'],
    ['erase', { members: [{ nodeUuid, storageMode: 'direct' }] }, 'inspect'], ['ready', r.input, 'erase'],
    ['deploy', { imageId: r.image.id, template: '#cloud-config\nusers: []\n', members: [{ nodeUuid,
      storageTarget: { kind: 'disk', memberWwns: [c.profile.disks[0].wwn] } }] }, 'ready'],
  ]) {
    if (precedingJob) record(c, precedingJob)
    if (action === 'deploy') r.setSnapshot(0, { provision_state: 'available' })
    const deps = { action, now: Date.now(), id: randomUUID(), ipObservations }
    const existing = createBatchPlan(input, operator, r.fleet, deps)
    assert.ok(existing.plan, `${action}: ${JSON.stringify(existing.nodes)}`)
    r.fleet.batchActionRegistry = prior
    try { assert.deepEqual(existing, createBatchPlan(input, operator, r.fleet, deps)) }
    finally { r.fleet.batchActionRegistry = defaultBatchActions }
    r.fleet.batchDatabase().save(existing.privatePlan)
    for (const [plan, other] of [[recycle, existing.plan], [existing.plan, recycle]]) {
      const value = { ...confirm(plan), digest: other.digest }
      // Call BatchStore directly so IP's unrelated network observation never runs.
      rejectsCode(() => r.fleet.batchDatabase().confirm(value, operator, r.fleet), 'BATCH_DIGEST_MISMATCH')
      assert.equal(r.fleet.batchDatabase().plan(plan.id).consumed, false)
    }
  }
})
