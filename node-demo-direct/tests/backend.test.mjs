import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { createApi } from '../server/server.mjs'
import { stagesFor, snapshotHash, verifyConfirmation } from '../server/domain.mjs'
import { SshBridge } from '../server/bridge.mjs'
import { pilot } from '../server/pilot-config.mjs'

// Every transport here is fake; these tests must never open SSH or OpenStack.
function rig(t, { enabled = true, transport, images = [] } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'aidc-demo-test-')), 'test.sqlite')
  const store = new Store(path)
  const calls = []
  const snapshot = { node: { name: 'SYN-NODE', uuid: randomUUID(), provision_state: 'manageable', power_state: 'power off', last_error: null }, vifs: [], checkedAt: new Date().toISOString() }
  const bridge = new SshBridge({ transport: async (a, p, event) => {
    calls.push(a)
    if (a === 'snapshot') return { ok: true, snapshot: structuredClone({ ...snapshot, checkedAt: new Date().toISOString() }) }
    if (a === 'catalog') return { ok: true, catalog: { images: structuredClone(images), checkedAt: new Date().toISOString(), error: null, notice: 'SYNTHETIC' } }
    return transport ? transport(a, p, event) : { ok: true, result: {} }
  } })
  const ctl = new Controller({ store, bridge, hardwareEnabled: enabled })
  t.after(() => { ctl.shutdown(); store.close() })
  return { path, store, ctl, calls, snapshot }
}
async function enroll(ctl) {
  const p = await ctl.prepare('enroll')
  return ctl.execute({ planId: p.id, confirmation: p.confirmation, exclusiveWindow: true, idempotencyKey: randomUUID() })
}
function answer(p) { return { planId: p.id, confirmation: p.confirmation, exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() } }
function targetFor(ctl,mode='direct') {return {kind:mode==='raid1'?'raid':'disk',memberWwns:ctl.state().machine.disks.slice(0,mode==='raid1'?2:1).map(d=>d.wwn).sort()}}
async function settle(predicate) {
  for (let i = 0; i < 50; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 5)) }
  assert.fail('fake job did not settle')
}

test('default/read-only gating and GET-like state do not dispatch hardware', async t => {
  const { ctl, calls } = rig(t, { enabled: false })
  ctl.state(); ctl.state()
  assert.deepEqual(calls, [])
  await enroll(ctl)
  await assert.rejects(ctl.prepare('prepare'), /操作服務尚未啟用/)
  assert.ok(calls.every(a => a === 'snapshot'))
})
test('local enrollment works with hardware disabled and no live snapshot, dispatches zero bridge calls',async t=>{
  const {ctl,calls,store}=rig(t,{enabled:false})
  assert.equal(ctl.state().connection.historical,true)
  assert.equal(ctl.state().stages.find(s=>s.id==='enroll').enabled,true)
  const plan=await ctl.prepare('enroll')
  assert.equal(plan.destructive,false)
  const value={planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()}
  const first=await ctl.execute(value)
  assert.equal(ctl.state().machine.enrolled,true)
  assert.equal(store.jobs().find(j=>j.id===first.jobId).status,'completed')
  assert.deepEqual(await ctl.execute(value),first)
  await assert.rejects(ctl.execute({...value,idempotencyKey:randomUUID()}),/已使用|過期/)
  assert.deepEqual(calls,[])
  assert.equal(ctl.state().capabilities.hardwareEnabled,false)
  assert.equal(ctl.state().stages.find(s=>s.id==='prepare').enabled,false)
})
test('typed confirmation, expiry and overwritten disk consent are mandatory', () => {
  const plan = { confirmation: 'exact', destructive: true, expiresAt: new Date(Date.now() + 10000).toISOString() }
  for (const value of [{}, { confirmation: 'exact', exclusiveWindow: true }, { confirmation: 'EXACT', exclusiveWindow: true, overwriteDisks: true }]) assert.throws(() => verifyConfirmation(plan, value))
  verifyConfirmation(plan, { confirmation: 'exact', exclusiveWindow: true, overwriteDisks: true })
  assert.throws(() => verifyConfirmation({ ...plan, consumed: true }, {}))
  assert.throws(() => verifyConfirmation({ ...plan, expiresAt: '2000-01-01' }, {}))
})
test('state drift aborts before mutating dispatch', async t => {
  const { ctl, snapshot, calls } = rig(t)
  await enroll(ctl)
  const p = await ctl.prepare('prepare')
  snapshot.node.power_state = 'power on'
  await assert.rejects(ctl.execute(answer(p)), /狀態已改變/)
  assert.ok(calls.every(a => a === 'snapshot'))
})
test('one intent, double-submit dedupe, consumed plan cannot use a new key', async t => {
  let complete
  const { ctl, calls, store } = rig(t, { transport: () => new Promise(r => { complete = r }) })
  await enroll(ctl)
  const p = await ctl.prepare('prepare'), a = answer(p)
  const first = await ctl.execute(a), duplicate = await ctl.execute(a)
  assert.deepEqual(first, duplicate)
  await assert.rejects(ctl.execute({ ...a, idempotencyKey: randomUUID() }))
  assert.equal(calls.filter(x => x === 'prepare').length, 1)
  assert.ok(store.unresolved())
  complete({ ok: true, result: {} })
  await settle(() => !store.unresolved())
})
test('disconnect preserves unknown; manual prepare creates a new plan without dispatch', async t => {
  const { ctl, calls, store } = rig(t, { transport: async () => { throw new Error('synthetic disconnect') } })
  await enroll(ctl)
  const p = await ctl.prepare('prepare')
  await ctl.execute(answer(p)); await settle(() => store.unresolved()?.status === 'unknown')
  for (let i = 0; i < 5; i++) assert.equal(ctl.state().quarantine, true)
  const retry = await ctl.prepare('prepare')
  assert.equal(retry.retryOf,store.unresolved().id)
  assert.notEqual(retry.id,p.id)
  assert.equal(calls.filter(a => a === 'prepare').length, 1)
})
test('restart converts persisted intent to unknown with zero transport dispatch', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'aidc-demo-restart-')), 'test.sqlite')
  let store = new Store(path)
  const plan = { id: randomUUID(), action: 'prepare' }; store.plan(plan)
  store.begin({ id: randomUUID(), action: 'prepare', title: 'synthetic', planId: plan.id, idem: randomUUID() }); store.close()
  store = new Store(path)
  try {
    let dispatches = 0
    const ctl = new Controller({ store, bridge: { invoke: () => { dispatches++; throw new Error() } } })
    assert.equal(ctl.state().quarantine, true); assert.equal(dispatches, 0)
    assert.throws(() => store.begin({ id: randomUUID(), action: 'prepare', title: '', planId: plan.id, idem: randomUUID() }))
  } finally { store.close() }
})
test('cached snapshot is historical after restart, not fresh connection', t => {
  const { ctl, store, snapshot } = rig(t)
  store.set('snapshot', snapshot)
  assert.equal(ctl.state().connection.historical, true)
  assert.equal(ctl.state().connection.connected, false)
})

test('manual retry preserves unknown outcome, links new job atomically and deduplicates submits',async t=>{
  let attempts=0, payload
  const {ctl,store,calls}=rig(t,{transport:async(a,p)=>{
    payload=p;attempts++
    return attempts===1?{ok:false,writesStarted:true,reason:'SYN-PARTIAL'}:{ok:true,result:{}}
  }})
  await enroll(ctl)
  const firstPlan=await ctl.prepare('prepare'), firstAnswer=answer(firstPlan)
  const first=await ctl.execute(firstAnswer)
  await settle(()=>store.unresolved()?.status==='unknown')
  const retry=await ctl.prepare('prepare'), stale=await ctl.prepare('prepare')
  assert.equal(store.jobs().find(j=>j.id===first.jobId).retriedBy,null)
  assert.equal(calls.filter(a=>a==='prepare').length,1)
  const retryAnswer=answer(retry), second=await ctl.execute(retryAnswer)
  assert.deepEqual(await ctl.execute(retryAnswer),second)
  await settle(()=>store.jobs().find(j=>j.id===second.jobId)?.status==='completed')
  const original=store.jobs().find(j=>j.id===first.jobId)
  assert.equal(original.status,'unknown');assert.equal(original.result,'SYN-PARTIAL')
  assert.equal(original.retriedBy,second.jobId)
  assert.equal(store.jobs().find(j=>j.id===second.jobId).retryOf,first.jobId)
  assert.equal(payload.retryOf,first.jobId)
  assert.deepEqual(await ctl.execute(firstAnswer),first)
  await assert.rejects(ctl.execute(answer(stale)))
  assert.equal(calls.filter(a=>a==='prepare').length,2)
  assert.equal(ctl.state().quarantine,false)
})

test('retry is blocked during real node activity and live state drift, not released by prepare',async t=>{
  const {ctl,store,snapshot,calls}=rig(t,{transport:async()=>({ok:false,writesStarted:true,reason:'SYN'})})
  await enroll(ctl)
  await ctl.execute(answer(await ctl.prepare('prepare')))
  await settle(()=>store.unresolved()?.status==='unknown')
  const original=store.unresolved().id
  snapshot.node.provision_state='cleaning'
  await assert.rejects(ctl.prepare('prepare'),/閒置/)
  // clean failed + target manageable is how real Ironic rests after a failure (2026-10-30);
  // a different target is genuine activity and must still block.
  snapshot.node.provision_state='clean failed'
  snapshot.node.target_provision_state='available'
  await assert.rejects(ctl.prepare('prepare'),/閒置/)
  snapshot.node.target_provision_state=null
  snapshot.node.maintenance=true
  const retry=await ctl.prepare('prepare')
  assert.ok(retry.effects.some(e=>e.includes('maintenance')))
  assert.equal(snapshot.node.maintenance,true) // prepare only describes the change
  snapshot.node.reservation='SYN-WORKER'
  await assert.rejects(ctl.execute(answer(retry)),/狀態已改變/)
  assert.equal(store.unresolved().id,original)
  assert.equal(calls.filter(a=>a==='prepare').length,1)
})

test('retry transaction rollback leaves original unresolved; restart preserves linked history',()=>{
  const path=join(mkdtempSync(join(tmpdir(),'aidc-retry-')),'test.sqlite')
  let store=new Store(path)
  const p={id:randomUUID(),action:'erase'};store.plan(p)
  const first=store.begin({id:randomUUID(),action:'erase',title:'SYN',planId:p.id,idem:randomUUID()})
  store.status(first.id,'unknown','SYN-PARTIAL')
  const retry={id:randomUUID(),action:'erase',retryOf:first.id};store.plan(retry)
  const job={id:first.id,action:'erase',title:'SYN',planId:retry.id,idem:randomUUID(),retryOf:first.id}
  assert.throws(()=>store.begin(job)) // duplicate primary key after source linkage update
  assert.equal(store.jobs()[0].retriedBy,null)
  assert.equal(store.getPlan(retry.id).consumed,false)
  const next=store.begin({...job,id:randomUUID()});store.close()
  store=new Store(path)
  try {
    assert.equal(store.unresolved().id,next.id)
    assert.equal(store.jobs().find(j=>j.id===first.id).status,'unknown')
    assert.equal(store.jobs().find(j=>j.id===first.id).retriedBy,next.id)
    assert.equal(store.jobs().find(j=>j.id===next.id).retryOf,first.id)
  } finally {store.close()}
})

test('successful ready retry replaces expired inventory with its actual returned observation',async t=>{
  let fresh
  const {ctl,store,snapshot}=rig(t,{transport:async()=>({ok:true,result:{vif:'SYN',inventory:fresh}})})
  seedBeforeErase(store,snapshot)
  for (const action of ['erase']) {
    const p={id:randomUUID(),action};store.plan(p)
    const j=store.begin({id:randomUUID(),action,title:'SYN',planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  }
  const sourcePlan={id:randomUUID(),action:'ready'};store.plan(sourcePlan)
  const source=store.begin({id:randomUUID(),action:'ready',title:'SYN',planId:sourcePlan.id,idem:randomUUID()})
  store.status(source.id,'unknown','SYN-FAILED')
  const old=store.get('inventory');old.report.captured_at='2000-01-01T00:00:00Z';store.set('inventory',old)
  fresh=structuredClone(old);fresh.report.captured_at=new Date().toISOString()
  const retry=await ctl.prepare('ready');await ctl.execute(answer(retry))
  await settle(()=>!store.unresolved())
  assert.equal(store.get('inventory').report.captured_at,fresh.report.captured_at)
  snapshot.node.provision_state='available'
  await ctl.refresh()
  assert.equal(ctl.state().stages.find(s=>s.id==='deploy').enabled,true)
})
test('asset endpoint cannot change hardware identities or accept markup as code', t => {
  const { ctl } = rig(t)
  const data = { customer: '<script>alert(1)</script>', site: '', rack: '', owner: '', notes: 'text' }
  assert.equal(ctl.saveAsset(data).machine.metadata.customer, data.customer)
  assert.throws(() => ctl.saveAsset({ ...data, nodeUuid: 'different' }))
  assert.throws(() => ctl.saveAsset({ ...data, notes: 'x'.repeat(2001) }))
})
test('API accepted is not OS accepted; only active + five human checks can accept', async t => {
  const { ctl, store, snapshot } = rig(t)
  await assert.rejects(ctl.accept({ boot: true }))
  await enroll(ctl)
  for (const action of ['prepare', 'inspect', 'erase', 'ready', 'deploy']) {
    const p = { id: randomUUID(), action }; store.plan(p)
    const j = store.begin({ id: randomUUID(), action, title: action, planId: p.id, idem: randomUUID() }); store.status(j.id, 'completed')
  }
  const checks = { boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true, notes: 'synthetic operator evidence' }
  await assert.rejects(ctl.accept(checks), /active/)
  snapshot.node.provision_state = 'active'
  await ctl.accept(checks)
  assert.equal(store.get('acceptance').source, 'operator-attestation')
})
test('freshness gate rejects expired inventory and snapshot hash ignores read timestamp', () => {
  const snapshot = { node: { provision_state: 'manageable' }, vifs: [], checkedAt: 'old' }
  assert.equal(snapshotHash(snapshot), snapshotHash({ ...snapshot, checkedAt: 'new' }))
  const stages = stagesFor({ enrolled: true, snapshot, hardwareEnabled: true, jobs: ['prepare', 'inspect'].map(action => ({ action, status: 'completed' })), inventory: { report: { captured_at: '2000-01-01' } } })
  assert.equal(stages.find(s => s.id === 'erase').enabled, false)
})
function seedDeployment(store, snapshot) {
  store.set('enrolled',true);snapshot.node.provision_state='available'
  store.set('inventory',{report:{captured_at:new Date().toISOString(),cpu:{model_name:'SYN CPU',count:8},memory:{total_bytes:2**30},system:{manufacturer:'SYN',product_name:'SYN',serial_number:'SYN'},gpus:{status:'partial',devices:[]}}})
  for (const action of ['prepare','inspect','erase','ready']) {
    const plan={id:randomUUID(),action};store.plan(plan)
    const j=store.begin({id:randomUUID(),action,title:action,planId:plan.id,idem:randomUUID()});store.status(j.id,'completed')
  }
}

test('mixed-disk RAID containment rejects preparation and prior plans without dispatching hardware',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN RAID OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,raidImageReady:true}]
  const {ctl,store,snapshot,calls}=rig(t,{images})
  seedDeployment(store,snapshot);store.set('storageMode','raid1')
  const target=targetFor(ctl,'raid1')
  const old=await ctl.prepare('deploy',images[0].id,undefined,target)
  // Every node now carries the binding-capable IPA; containment is for a profile without it.
  ctl.profile={...ctl.profile,raidTargetBindingVersion:undefined,disks:[...ctl.profile.disks,{wwn:'eui.synthetic-excluded',serial:'SYN-SMALL',model:'SYN SSD',size_bytes:480e9,transport:'nvme'}]}
  await assert.rejects(ctl.prepare('deploy',images[0].id,undefined,target),/避免寫入非目標磁碟/)
  await assert.rejects(ctl.execute(answer(old)),/避免寫入非目標磁碟/)
  assert.ok(calls.every(action=>['snapshot','catalog'].includes(action)))
  assert.equal(store.jobs().filter(job=>job.action==='deploy').length,0)
})
function seedBeforeErase(store,snapshot) {
  store.set('enrolled',true)
  store.set('inventory',{report:{captured_at:new Date().toISOString(),cpu:{model_name:'SYN',count:8},memory:{total_bytes:2**30},system:{manufacturer:'SYN',product_name:'SYN',serial_number:'SYN'},gpus:{devices:[]}}})
  for(const action of ['prepare','inspect']) {
    const p={id:randomUUID(),action};store.plan(p)
    const j=store.begin({id:randomUUID(),action,title:action,planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  }
}

test('expired inventory can be refreshed in available RAID mode without resetting completed storage/network phases',async t=>{
  let payload
  const {ctl,store,snapshot,calls}=rig(t,{transport:async(a,p)=>{
    assert.equal(a,'inspect');payload=p
    const fresh=structuredClone(store.get('inventory'));fresh.report.captured_at=new Date().toISOString()
    return {ok:true,result:{inventory:fresh,refreshInventory:true,storageMode:'raid1',vif:'SYN-VIF',snapshot:structuredClone(snapshot)}}
  }})
  seedDeployment(store,snapshot);store.set('storageMode','raid1')
  const receipt={mode:'raid1',configuredAt:'SYN',target:targetFor(ctl,'raid1')};store.set('storageReceipt',receipt)
  const old=store.get('inventory');old.report.captured_at='2000-01-01';store.set('inventory',old)
  await ctl.refresh()
  assert.equal(ctl.state().stages.find(s=>s.id==='deploy').enabled,false)
  const stage=ctl.state().stages.find(s=>s.id==='inspect');assert.equal(stage.enabled,true);assert.equal(stage.buttonLabel,'重新盤點')
  const plan=await ctl.prepare('inspect')
  assert.equal(plan.refreshInventory,true);assert.equal(plan.restoreAvailable,true);assert.equal(plan.destructive,false)
  const answerValue=answer(plan),job=await ctl.execute(answerValue);assert.deepEqual(await ctl.execute(answerValue),job)
  await settle(()=>!store.unresolved())
  assert.equal(payload.refreshInventory,true);assert.equal(payload.restoreAvailable,true);assert.equal(payload.storageMode,'raid1')
  assert.deepEqual(store.get('storageReceipt'),receipt);assert.equal(store.get('storageMode'),'raid1')
  for(const action of ['erase','ready']) assert.equal(ctl.state().stages.find(s=>s.id===action).status,'completed')
  assert.equal(ctl.state().stages.find(s=>s.id==='deploy').enabled,true)
  assert.notEqual(store.get('inventory').report.captured_at,old.report.captured_at)
  assert.ok(calls.every(a=>['snapshot','inspect'].includes(a)))
})

test('refresh retry retains available restoration intent and never dispatches erase/raid/deploy',async t=>{
  let attempts=0
  const {ctl,store,snapshot,calls}=rig(t,{transport:async(a,p)=>{
    assert.equal(a,'inspect');assert.equal(p.refreshInventory,true);assert.equal(p.restoreAvailable,true)
    if(++attempts===1) {snapshot.node.provision_state='manageable';return {ok:false,writesStarted:true,reason:'SYN-NETWORK-FAILED'}}
    snapshot.node.provision_state='available'
    return {ok:true,result:{inventory:store.get('inventory'),refreshInventory:true,storageMode:'direct',vif:'SYN-VIF',snapshot:structuredClone(snapshot)}}
  }})
  seedDeployment(store,snapshot)
  const first=await ctl.execute(answer(await ctl.prepare('inspect')))
  await settle(()=>store.unresolved()?.status==='unknown')
  const retry=await ctl.prepare('inspect');assert.equal(retry.retryOf,first.jobId);assert.equal(retry.restoreAvailable,true)
  await ctl.execute(answer(retry));await settle(()=>!store.unresolved())
  assert.equal(store.jobs().find(j=>j.id===first.jobId).status,'unknown')
  assert.equal(calls.filter(a=>a==='inspect').length,2);assert.ok(calls.every(a=>['snapshot','inspect'].includes(a)))
})

test('refresh cannot claim success by returning stale inventory or failing to restore available',async t=>{
  const {ctl,store,snapshot}=rig(t,{transport:async()=>({ok:true,result:{inventory:store.get('inventory'),refreshInventory:true,storageMode:'direct',snapshot:structuredClone(snapshot)}})})
  seedDeployment(store,snapshot)
  const old=store.get('inventory');old.report.captured_at='2000-01-01';store.set('inventory',old)
  await ctl.execute(answer(await ctl.prepare('inspect')))
  await settle(()=>store.unresolved()?.status==='unknown')
  assert.deepEqual(store.get('inventory'),old)
  assert.equal(ctl.state().stages.find(s=>s.id==='deploy').enabled,false)
})

test('refresh never bypasses active/maintenance/ongoing/hardware-disabled gates or completed deployment',async t=>{
  const {ctl,store,snapshot,calls}=rig(t);seedDeployment(store,snapshot)
  for(const change of [{provision_state:'active'},{power_state:'power on'},{maintenance:true},{reservation:'SYN-WORKER'}]) {
    Object.assign(snapshot.node,change)
    await assert.rejects(ctl.prepare('inspect'),/重新盤點需要/)
    Object.assign(snapshot.node,{provision_state:'available',power_state:'power off',maintenance:false,reservation:null})
  }
  ctl.hardwareEnabled=false;await assert.rejects(ctl.prepare('inspect'),/操作服務尚未啟用/);ctl.hardwareEnabled=true
  const p={id:randomUUID(),action:'deploy'};store.plan(p)
  const j=store.begin({id:randomUUID(),action:'deploy',title:'SYN',planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  await assert.rejects(ctl.prepare('inspect'),/已完成/)
  assert.ok(calls.every(a=>a==='snapshot'))
})

function seedNetworkFailure(store,snapshot) {
  seedDeployment(store,snapshot)
  for(const action of ['deploy','accept']) {
    const p={id:randomUUID(),action};store.plan(p)
    const j=store.begin({id:randomUUID(),action,title:action,planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  }
  snapshot.node.provision_state='manageable';store.set('storageMode','raid1')
  const p={id:randomUUID(),action:'recycle'};store.plan(p)
  const j=store.begin({id:randomUUID(),action:'recycle',title:'SYN',planId:p.id,idem:randomUUID()})
  store.status(j.id,'unknown','DANGLING_VIF_REQUIRES_OPERATOR_REPAIR')
  return j.id
}

test('new lifecycle archives evidence, preserves assets/history and dispatches no hardware',async t=>{
  const {ctl,store,snapshot,calls,path}=rig(t)
  const source=seedNetworkFailure(store,snapshot)
  store.status(source,'completed','SYN-RECYCLED')
  store.set('asset',{customer:'SYN',site:'SYN',rack:'SYN',owner:'SYN',notes:'SYN'})
  store.set('acceptance',{notes:'SYN accepted',at:new Date().toISOString()})
  store.set('eraseReport',{status:'completed',synthetic:true})
  store.set('snapshot',snapshot)
  const old=store.jobs(),before=calls.length,inventory=store.get('inventory')
  assert.equal(ctl.state().cycle.canStartNext,true)
  const next=ctl.startCycle({expectedCycleNumber:1,confirmed:true})
  assert.equal(calls.length,before);assert.equal(next.cycle.number,2);assert.equal(next.cycle.canStartNext,false)
  assert.equal(next.machine.enrolled,true);assert.equal(next.machine.metadata.customer,'SYN');assert.equal(next.machine.cpu,'SYN CPU')
  assert.equal(next.stages.find(s=>s.id==='enroll').status,'completed')
  assert.equal(next.stages.find(s=>s.id==='deploy').enabled,false)
  assert.notEqual(next.stages.find(s=>s.id==='prepare').status,'completed')
  assert.equal(store.get('inventory'),null);assert.equal(store.get('acceptance'),null)
  assert.deepEqual(store.get('cycleArchives')[0].inventory,inventory)
  assert.equal(store.get('cycleArchives')[0].eraseReport.synthetic,true)
  assert.deepEqual(store.jobs(),old)
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/已變更/)
  const prepare=await ctl.prepare('prepare');assert.equal(prepare.cycleNumber,2)
  assert.equal(prepare.retryOf,undefined)
  const reopened=new Store(path,{recover:false})
  try {assert.equal(reopened.cycleNumber(),2);assert.equal(reopened.get('cycleArchives').length,1);assert.deepEqual(reopened.jobs(),old)}finally{reopened.close()}
})

test('new cycle rejects incomplete/unknown/running lifecycle and requires explicit confirmation',t=>{
  const {ctl,store,snapshot,calls}=rig(t)
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/先完成/)
  const source=seedNetworkFailure(store,snapshot)
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/結果未知/)
  store.status(source,'running')
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/執行中/)
  store.status(source,'completed')
  for(const value of [{expectedCycleNumber:1},{expectedCycleNumber:1,confirmed:true,command:'SYN'}]) assert.throws(()=>ctl.startCycle(value),/確認/)
  assert.equal(store.cycleNumber(),1);assert.deepEqual(calls,[])
})

test('old-cycle unconsumed plans cannot execute or begin a job after rollover',async t=>{
  const {ctl,store,snapshot,calls}=rig(t)
  const source=seedNetworkFailure(store,snapshot);store.status(source,'completed')
  const old={id:randomUUID(),action:'prepare',confirmation:'SYN',destructive:false,expiresAt:new Date(Date.now()+60000).toISOString()}
  store.plan(old);ctl.startCycle({expectedCycleNumber:1,confirmed:true})
  await assert.rejects(ctl.execute(answer(old)),/上一輪/)
  assert.throws(()=>store.begin({id:randomUUID(),action:'prepare',title:'SYN',planId:old.id,idem:randomUUID()}),/上一輪/)
  assert.deepEqual(calls,[]);assert.equal(store.getPlan(old.id).consumed,false)
})

test('second lifecycle can complete and roll into a third without inheriting stage completion',async t=>{
  const {ctl,store,snapshot}=rig(t)
  const source=seedNetworkFailure(store,snapshot);store.status(source,'completed')
  ctl.startCycle({expectedCycleNumber:1,confirmed:true})
  for(const action of ['prepare','inspect','erase','ready','deploy','recycle']) {
    const p={id:randomUUID(),action,cycleNumber:2};store.plan(p)
    const j=store.begin({id:randomUUID(),action,title:'SYN',planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  }
  assert.equal(ctl.state().cycle.canStartNext,true)
  const next=ctl.startCycle({expectedCycleNumber:2,confirmed:true})
  assert.equal(next.cycle.number,3);assert.deepEqual(next.cycle.history.map(c=>c.number),[1,2])
  assert.equal(next.stages.filter(s=>s.status==='completed').length,1)
  assert.ok(next.jobs.some(j=>j.cycleNumber===2));assert.ok(next.jobs.some(j=>j.cycleNumber===1))
})

test('network-only continuation freezes proof, dispatches direct inspection/network, preserves original failure',async t=>{
  let payload
  const {ctl,store,snapshot,calls}=rig(t,{transport:async(a,p)=>{
    if(a==='recycle-evidence') return {ok:true,writesStarted:false,recycleEvidence:{sourceJobId:p.sourceJobId,receiptDigest:'a'.repeat(64),erasedDiskCount:2}}
    assert.equal(a,'recycle');payload=p
    return {ok:true,result:{networkOnly:true,storageMode:'direct',recycleSourceJobId:p.recycleSourceJobId,
      inventory:store.get('inventory'),vif:{id:randomUUID()}}}
  }})
  const source=seedNetworkFailure(store,snapshot)
  const p=await ctl.prepare('recycle')
  assert.equal(p.resumeNetworkOnly,true);assert.equal(p.destructive,false);assert.equal(p.storageMode,'direct')
  assert.equal(p.recycleSourceJobId,source);assert.equal(p.recycleReceiptDigest,'a'.repeat(64))
  assert.ok(p.disks.every(d=>d.role==='身分核對；不覆寫'))
  assert.equal(calls.filter(a=>a==='recycle').length,0)
  const a=answer(p),j=await ctl.execute(a);assert.deepEqual(await ctl.execute(a),j)
  await settle(()=>store.jobs().find(x=>x.id===j.jobId)?.status==='completed')
  assert.equal(payload.resumeNetworkOnly,true);assert.equal(payload.storageMode,'direct')
  const old=store.jobs().find(x=>x.id===source)
  assert.equal(old.status,'unknown');assert.equal(old.result,'DANGLING_VIF_REQUIRES_OPERATOR_REPAIR');assert.equal(old.retriedBy,j.jobId)
  assert.equal(store.get('storageMode'),'direct');assert.equal(calls.filter(a=>a==='recycle').length,1)
})

test('missing recycle proof stops preparation without consuming source or dispatching recycle',async t=>{
  const {ctl,store,snapshot,calls}=rig(t,{transport:async()=>({ok:false,writesStarted:false,reason:'MISSING_PROOF'})})
  const source=seedNetworkFailure(store,snapshot)
  await assert.rejects(ctl.prepare('recycle'),/擦除證據/)
  assert.equal(store.unresolved().id,source);assert.equal(calls.includes('recycle'),false)
})

test('failed network continuation never falls back to full recycle and retains original proof source',async t=>{
  const sources=[]
  const {ctl,store,snapshot}=rig(t,{transport:async(a,p)=>{
    if(a==='recycle-evidence') {sources.push(p.sourceJobId);return {ok:true,writesStarted:false,recycleEvidence:{sourceJobId:p.sourceJobId,receiptDigest:'b'.repeat(64),erasedDiskCount:2}}}
    assert.equal(p.resumeNetworkOnly,true)
    return {ok:false,writesStarted:true,reason:'RECYCLE_PROOF_CHANGED'}
  }})
  const source=seedNetworkFailure(store,snapshot)
  await ctl.execute(answer(await ctl.prepare('recycle')))
  await settle(()=>store.unresolved()?.id!==source)
  const retry=await ctl.prepare('recycle')
  assert.equal(retry.resumeNetworkOnly,true);assert.equal(retry.recycleSourceJobId,source)
  assert.deepEqual(sources,[source,source])
})

test('network continuation requires manageable/off/non-maintenance and rejects old full-recycle plan',async t=>{
  const {ctl,store,snapshot,calls}=rig(t,{transport:async(a,p)=>({ok:true,writesStarted:false,recycleEvidence:{sourceJobId:p.sourceJobId,receiptDigest:'c'.repeat(64),erasedDiskCount:2}})})
  seedNetworkFailure(store,snapshot)
  for(const change of [{power_state:'power on'},{maintenance:true},{provision_state:'available'}]) {
    Object.assign(snapshot.node,change)
    await assert.rejects(ctl.prepare('recycle'),/網路續作需要/)
    Object.assign(snapshot.node,{power_state:'power off',maintenance:false,provision_state:'manageable'})
  }
  const p=await ctl.prepare('recycle'),raw=store.getPlan(p.id)
  delete raw.resumeNetworkOnly;raw.id=randomUUID();store.plan(raw)
  await assert.rejects(ctl.execute(answer(raw)),/模式已改變/)
  assert.equal(calls.includes('recycle'),false)
})
test('erase requires explicit frozen mode; successful RAID result persists mode and roles',async t=>{
  let received
  const {ctl,store,snapshot,calls}=rig(t,{transport:async(a,p)=>{received=p;return{ok:true,result:{storageMode:p.storageMode,raidCreated:true}}}})
  seedBeforeErase(store,snapshot)
  await assert.rejects(ctl.prepare('erase'),/明確選擇/)
  await assert.rejects(ctl.prepare('erase',undefined,'raid5'),/明確選擇/)
  await assert.rejects(ctl.prepare('inspect',undefined,'raid1'),/只有擦除/)
  const plan=await ctl.prepare('erase',undefined,'raid1',targetFor(ctl,'raid1'))
  assert.equal(plan.storageMode,'raid1');assert.equal(plan.image,undefined)
  assert.ok(plan.disks.every(d=>d.role==='所選 OS RAID1 成員'))
  assert.ok(plan.effects.some(s=>s.includes('create_configuration')))
  await ctl.execute(answer(plan));await settle(()=>!store.unresolved())
  assert.equal(received.storageMode,'raid1')
  assert.equal(ctl.state().capabilities.storageMode,'raid1')
  assert.equal(ctl.state().storage.syncVerified,false)
  assert.equal(calls.filter(c=>c==='erase').length,1)
})
test('failed RAID after erase retains unknown outcome while allowing a manual retry plan',async t=>{
  const {ctl,store,snapshot,calls}=rig(t,{transport:async()=>({ok:false,writesStarted:true,reason:'SYN-RAID-FAILED'})})
  seedBeforeErase(store,snapshot)
  const plan=await ctl.prepare('erase',undefined,'raid1',targetFor(ctl,'raid1'));await ctl.execute(answer(plan))
  await settle(()=>store.unresolved()?.status==='unknown')
  assert.equal(ctl.state().capabilities.storageMode,'direct')
  assert.equal(ctl.state().quarantine,true)
  const retry=await ctl.prepare('erase',undefined,'raid1',targetFor(ctl,'raid1'))
  assert.equal(retry.retryOf,store.unresolved().id)
  assert.equal(calls.filter(c=>c==='erase').length,1)
})
test('deploy follows persisted RAID mode and image metadata, never accepts a mode override',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN ROCKY DRIVER',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,raidImageReady:true,rootfsUuid:randomUUID()}]
  let received
  const {ctl,store,snapshot}=rig(t,{images,transport:async(a,p)=>{received=p;return{ok:true,result:{}}}})
  seedDeployment(store,snapshot);store.set('storageMode','raid1')
  await assert.rejects(ctl.prepare('deploy',images[0].id,'direct'),/只有擦除/)
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl,'raid1'))
  assert.equal(plan.storageMode,'raid1');assert.equal(plan.image.rootfsUuid,images[0].rootfsUuid)
  assert.ok(plan.effects.some(s=>s.includes('OS RAID1')))
  await ctl.execute(answer(plan));await settle(()=>!store.unresolved())
  assert.equal(received.storageMode,'raid1');assert.deepEqual(received.imageSelection,images[0])
})
test('old direct deployment plan is invalid after mode changes, unsupported RAID images blocked',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10}]
  const {ctl,store,snapshot,calls}=rig(t,{images});seedDeployment(store,snapshot)
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl));store.set('storageMode','raid1')
  await assert.rejects(ctl.execute(answer(plan)),/儲存模式已變更/)
  await assert.rejects(ctl.prepare('deploy',images[0].id),/尚未核對/)
  assert.ok(!calls.includes('deploy'))
})
test('RAID acceptance requires explicit human RAID evidence, not just active or five checks',async t=>{
  const {ctl,store,snapshot}=rig(t);seedDeployment(store,snapshot);store.set('storageMode','raid1')
  const p={id:randomUUID(),action:'deploy'};store.plan(p)
  const j=store.begin({id:randomUUID(),action:'deploy',title:'deploy',planId:p.id,idem:randomUUID()});store.status(j.id,'completed')
  snapshot.node.provision_state='active'
  const checks={boot:true,network:true,rootDisk:true,gpu:true,excludedDisk:true,notes:'SYN md members+sync+reboot evidence'}
  await assert.rejects(ctl.accept(checks),/RAID 成員/)
  await ctl.accept({...checks,raid:true})
  assert.equal(store.get('acceptance').raid,true)
})
test('deploy requires explicit allowlisted image and freezes its complete selection',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,approvalSource:'SYN'}]
  const {ctl,store,snapshot,calls}=rig(t,{images});seedDeployment(store,snapshot)
  await assert.rejects(ctl.prepare('deploy'),/請選擇/)
  await assert.rejects(ctl.prepare('deploy',randomUUID()),/白名單/)
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl))
  assert.equal(plan.image.name,'SYN OS')
  images[0].sha512='b'.repeat(128)
  await assert.rejects(ctl.execute(answer(plan)),/映像或白名單已變更/)
  assert.ok(!calls.includes('deploy'))
})
test('selected image is passed unchanged to the fixed pilot, not replaced by a default',async t=>{
  const images=[{id:pilot.approvedImages[1].id,name:'SYN CHOSEN OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,approvalSource:'SYN'}]
  let received
  const {ctl,store,snapshot}=rig(t,{images,transport:async(a,p)=>{received=p;return{ok:true,result:{}}}})
  seedDeployment(store,snapshot)
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl));await ctl.execute(answer(plan))
  await settle(()=>!store.unresolved())
  assert.deepEqual(received.imageSelection,images[0])
  assert.equal(store.get('acceptance'),null)
})

test('deploy accepts either physical disk explicitly and freezes the selected WWN through dispatch',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10}]
  let received
  const {ctl,store,snapshot}=rig(t,{images,transport:async(a,p)=>{received=p;return{ok:true,result:{}}}})
  seedDeployment(store,snapshot)
  await assert.rejects(ctl.prepare('deploy',images[0].id),/明確選擇/)
  for(const target of [{kind:'disk',memberWwns:['UNKNOWN']},{kind:'disk',memberWwns:ctl.state().machine.disks.map(d=>d.wwn)},
      {kind:'disk',memberWwns:[ctl.state().machine.disks[0].wwn],path:'/dev/sda'}]) await assert.rejects(ctl.prepare('deploy',images[0].id,undefined,target),/明確選擇/)
  const second={kind:'disk',memberWwns:[ctl.state().machine.disks[1].wwn]}
  const plan=await ctl.prepare('deploy',images[0].id,undefined,second)
  assert.deepEqual(plan.storageTarget,second);assert.equal(plan.disks[0].role,'部署排除；不寫 OS')
  assert.equal(plan.disks[1].role,'所選 OS 部署目標')
  await ctl.execute(answer(plan));await settle(()=>!store.unresolved())
  assert.deepEqual(received.storageTarget,second);assert.deepEqual(store.get('deployTarget'),second)
  assert.equal(ctl.state().machine.disks[1].role,'OS 部署目標')
})

test('RAID creation requires explicit unique members and deploy cannot select physical members as a standalone disk',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN RAID OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,raidImageReady:true}]
  const {ctl,store,snapshot}=rig(t,{images});seedBeforeErase(store,snapshot)
  await assert.rejects(ctl.prepare('erase',undefined,'raid1'),/明確選擇/)
  const wwn=ctl.state().machine.disks[0].wwn
  await assert.rejects(ctl.prepare('erase',undefined,'raid1',{kind:'raid',memberWwns:[wwn,wwn]}),/明確選擇/)
  await assert.rejects(ctl.prepare('erase',undefined,'raid1',{kind:'raid',memberWwns:[wwn]}),/明確選擇/)
  seedDeployment(store,snapshot);store.set('storageMode','raid1')
  await assert.rejects(ctl.prepare('deploy',images[0].id,undefined,{kind:'disk',memberWwns:[wwn]}),/明確選擇/)
  const target=targetFor(ctl,'raid1'),plan=await ctl.prepare('deploy',images[0].id,undefined,target)
  assert.deepEqual(plan.storageTarget,target)
})
test('retired asset is not offered as the replacement server',t=>{
  const {ctl}=rig(t);const state=ctl.state()
  assert.equal(state.assets.length,1)
  assert.ok(!state.assets.some(a=>a.machine.name==='aidchulk03'))
  assert.deepEqual(state.machine.gpus,['1 × NVIDIA RTX PRO 6000 Blackwell'])
  assert.equal(state.machine.id,pilot.nodeUuid)
  assert.ok(state.machine.bmcUrl.startsWith('https://'))
  assert.ok(state.machine.bmcUrl.endsWith('/#/console/kvm'))
  assert.throws(()=>ctl.saveAsset({...state.machine.metadata,nodeUuid:randomUUID()}))
})

test('ConfigDrive editor saves local versions, omits content from public state and invalidates old deployment plans',async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10}]
  const {ctl,store,snapshot,calls}=rig(t,{images})
  const text=JSON.stringify({meta_data:{uuid:pilot.nodeUuid},user_data:'#cloud-config\nhostname: SYN-PRIVATE-CONTENT',network_data:{}})
  // Editable at any time, also before erase.
  assert.equal(ctl.state().configDrive.editable,true)
  seedDeployment(store,snapshot)
  const next=ctl.saveConfigDrive({text,expectedVersionId:'baseline'})
  assert.equal(next.configDrive.editable,true);assert.notEqual(next.configDrive.id,'baseline')
  assert.equal(JSON.stringify(next).includes('SYN-PRIVATE-CONTENT'),false);assert.deepEqual(calls,[])
  assert.equal((await ctl.readConfigDrive()).text,text);assert.deepEqual(calls,[])
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl))
  assert.equal(plan.configDrive.id,next.configDrive.id);assert.equal(JSON.stringify(plan).includes('SYN-PRIVATE-CONTENT'),false)
  ctl.saveConfigDrive({text:text+'\n',expectedVersionId:next.configDrive.id})
  await assert.rejects(ctl.execute(answer(plan)),/ConfigDrive 版本已變更/)
  assert.equal(calls.includes('deploy'),false)
  assert.throws(()=>ctl.saveConfigDrive({text,expectedVersionId:next.configDrive.id}),/版本已變更/)
})

for(const mode of ['direct','raid1']) test(`saved ConfigDrive exact bytes reach ${mode} deploy and cannot change during a job`,async t=>{
  const images=[{id:pilot.approvedImages[0].id,name:'SYN RAID OS',sha512:'a'.repeat(128),architecture:'x86_64',virtualSizeBytes:10**10,raidImageReady:true}]
  let payload,complete
  const {ctl,store,snapshot}=rig(t,{images,transport:async(a,p)=>{payload=p;return new Promise(r=>{complete=r})}})
  seedDeployment(store,snapshot);store.set('storageMode',mode)
  const text=JSON.stringify({meta_data:{uuid:pilot.nodeUuid},user_data:'#cloud-config\nhostname: SYN-CONFIG',network_data:{}})
  const state=ctl.saveConfigDrive({text,expectedVersionId:'baseline'})
  const plan=await ctl.prepare('deploy',images[0].id,undefined,targetFor(ctl,mode))
  await ctl.execute(answer(plan))
  assert.equal(payload.configDriveSelection.id,state.configDrive.id)
  assert.equal(Buffer.from(payload.configDriveSelection.dataBase64,'base64').toString('utf8'),text)
  assert.equal(payload.configDriveSelection.sha256,state.configDrive.sha256)
  // Saving during the job is allowed and only affects the next deploy: the running job keeps its bytes.
  const sent=payload.configDriveSelection.dataBase64
  const during=ctl.saveConfigDrive({text:text.replace('SYN-CONFIG','SYN-LATER'),expectedVersionId:state.configDrive.id})
  assert.notEqual(during.configDrive.id,state.configDrive.id);assert.equal(payload.configDriveSelection.dataBase64,sent)
  complete({ok:true,result:{}});await settle(()=>!store.unresolved())
  assert.equal(ctl.state().configDrive.editable,true)
  assert.equal(JSON.stringify(store.jobs()).includes('SYN-CONFIG'),false)
})
test('HTTP Host/Origin/CSRF, unicode token, arbitrary command, and reload protection', async t => {
  const { ctl, calls,store,snapshot } = rig(t)
  const api = createApi(ctl, { port: 0 })
  await new Promise(r => api.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => api.close(r)))
  const url = `http://127.0.0.1:${api.address().port}/demo-api`
  // node:http intentionally honors Host, unlike browser/Undici fetch.
  const fetch = (url, options = {}) => new Promise((ok, fail) => {
    const req = request(url, options, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => ok({ status: res.statusCode, json: async () => JSON.parse(Buffer.concat(chunks).toString()) }))
    }); req.on('error', fail); req.end(options.body)
  })
  const headers = { Host: '127.0.0.1:5373' }
  let r = await fetch(url + '/bootstrap', { headers }); const { csrf } = await r.json()
  assert.equal(r.status, 200)
  for (const extra of [{ Host: 'attacker.invalid' }, { Origin: 'https://evil.invalid' }]) assert.equal((await fetch(url + '/state', { headers: { ...headers, ...extra } })).status, 403)
  assert.equal((await fetch(url + '/execute', { method: 'POST', headers })).status, 403)
  const post = (path, data, token = csrf) => fetch(url + path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-Demo-CSRF': token }, body: JSON.stringify(data) })
  assert.equal((await post('/execute', {}, 'é'.repeat(64))).status, 403)
  assert.equal((await post('/plans', { action: 'enroll', command: 'unsafe' })).status, 409)
  assert.equal((await post('/asset', { name: 'other' })).status, 409)
  assert.equal((await post('/plans', { action: 'shell' })).status, 409)
  assert.equal((await post('/asset', { notes: 'x'.repeat(13000) })).status, 413)
  assert.equal((await fetch(url+'/configdrive/read',{method:'POST',headers})).status,403)
  assert.equal((await post('/configdrive/read',{path:'/etc/passwd'})).status,409)
  assert.equal((await post('/configdrive/save',{text:'{}',expectedVersionId:'baseline'})).status,409)
  assert.equal((await fetch(url+'/cycles',{method:'POST',headers})).status,403)
  assert.equal((await post('/cycles',{expectedCycleNumber:1,confirmed:true})).status,409)
  const source=seedNetworkFailure(store,snapshot);store.status(source,'completed')
  assert.equal((await post('/cycles',{expectedCycleNumber:1,confirmed:true,nodeUuid:'SYN'})).status,409)
  const next=await post('/cycles',{expectedCycleNumber:1,confirmed:true})
  assert.equal(next.status,200);assert.equal((await next.json()).cycle.number,2)
  assert.equal((await post('/cycles',{expectedCycleNumber:1,confirmed:true})).status,409)
  await fetch(url + '/state', { headers }); await fetch(url + '/bootstrap', { headers })
  assert.deepEqual(calls, [])
})
