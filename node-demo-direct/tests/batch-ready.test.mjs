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
import { readyBatchAction, batchReadyPreflight } from '../server/batch-ready.mjs'
import { batchDigest, createBatchPlan } from '../server/batch-plan.mjs'
import { createBatchActionRegistry } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { inspectBatchAction } from '../server/batch-inspect.mjs'

const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, idempotencyKey: randomUUID() })
const disabledDispatch = { deploy: true, inspect: true, ready: true, dispatch: false }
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

function readyRig(t, { count = 2, refresh = true, concurrency = 1 } = {}) {
  let cleanup
  t.after(async () => { await cleanup?.() })
  const base = noPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls, gates, snapshotGates } = base
  const initialReady = fleet.batchReadyEnabled
  const folder = fleet.folder, Bridge = fleet.legacy.bridge.constructor
  const rows = [], snapshots = new Map(), physical = new Map(), resumes = new Map()
  const image = { id: randomUUID(), name: 'synthetic-os', sha512: 'a'.repeat(128), raidImageReady: true }
  const inventory = nodeUuid => ({ report_sha256: 'b'.repeat(64), report: {
    schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid, run_id: randomUUID(), captured_at: new Date(Date.now()).toISOString(),
    cpu: { architecture: 'x86_64', model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
    system: { manufacturer: 'Synthetic', product_name: 'Fixture', serial_number: 'SYN' }, gpus: { devices: [] },
    coverage: { disks: 'complete' }, disks: { status: 'complete', devices: physical.get(nodeUuid) },
  } })
  const factory = profile => {
    const bridge = new Bridge({ profile, transport: async (action, payload) => {
      calls.push({ action, nodeUuid: profile.nodeUuid, payload })
      if (action === 'snapshot') {
        await snapshotGates.get(profile.nodeUuid)?.promise
        return { ok: true, snapshot: { ...structuredClone(snapshots.get(profile.nodeUuid)), checkedAt: new Date(Date.now()).toISOString() } }
      }
      assert.equal(action, 'ready', 'ready must never submit inspection/deployment/erase/catalog')
      const outcome = await gates.get(profile.nodeUuid).promise
      if (outcome?.ok === false) return outcome
      const snapshot = snapshots.get(profile.nodeUuid)
      snapshot.node.provision_state = 'available'; snapshot.node.power_state = 'power off'
      snapshot.vifs = [{ ID: randomUUID() }]
      return { ok: true, result: { snapshot: { ...structuredClone(snapshot), checkedAt: new Date(Date.now()).toISOString() } } }
    } })
    bridge.resume = async jobId => {
      calls.push({ action: 'resume', nodeUuid: profile.nodeUuid, jobId })
      return resumes.get(profile.nodeUuid) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }
  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = true; fleet.batchInspectEnabled = true; fleet.batchReadyEnabled = true; fleet.batchDispatchEnabled = true
  const nodes = Array.from({ length: count }, (_, index) => {
    const nodeUuid = randomUUID(), name = 'node-' + String.fromCharCode(97 + index)
    const disks = [{ wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme',
      size_bytes: 1e12, status: 'complete', read_only: false, removable: false }]
    physical.set(nodeUuid, disks)
    const profile = { nodeUuid, nodeName: name, registeredNode: true, inventoryOnly: !refresh,
      disks: refresh ? disks : [], ...(refresh ? { storageApproval: { runId: randomUUID() } } : {}),
      approvedImages: [image], ip: '10.0.0.' + (11 + index), mac: '02:00:00:00:00:' + String(index + 1).padStart(2, '0') }
    const row = { profile, displayName: name }; rows.push(row); fleet.attach(row)
    const controller = fleet.controllers.get(nodeUuid), checkedAt = new Date(Date.now()).toISOString()
    snapshots.set(nodeUuid, { checkedAt, node: { uuid: nodeUuid, name, provision_state: 'manageable',
      power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: refresh ? [{ ID: randomUUID() }] : [] })
    controller.store.set('snapshot', snapshots.get(nodeUuid)); controller.connected = true; controller.checkedAt = checkedAt
    record(controller, 'prepare')
    if (refresh) {
      for (const action of ['inspect', 'erase']) record(controller, action)
      controller.store.set('inventory', inventory(nodeUuid))
      controller.store.set('catalog', { images: [image], checkedAt, error: null })
    }
    gates.set(nodeUuid, deferred())
    return controller
  })
  store.set('registeredNodes', rows)
  fleet.dispatcher = new BatchDispatcher(fleet, { pollMs: 5 })
  const input = { members: nodes.map(c => ({ nodeUuid: c.profile.nodeUuid })), concurrency }
  const make = (members = input.members) => fleet.batchPlan({ ...input, members }, 'operator-A', 'ready').plan
  const executions = () => calls.filter(call => call.action === 'ready')
  const finish = index => gates.get(nodes[index].profile.nodeUuid).resolve({ ok: true })
  // Registered before the shared rig cleanup so pending synthetic promises cannot
  // attempt a real transport or write a closed Store on test teardown.
  cleanup = async () => {
    fleet.dispatcher.stop()
    for (const gate of snapshotGates.values()) gate.resolve()
    snapshotGates.clear()
    for (const gate of gates.values()) gate.resolve({ ok: true })
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await until(() => nodes.filter(c => fleet.controllers.get(c.profile.nodeUuid) === c).every(c => !['running','queued'].includes(c.store.unresolved()?.status) && !c.refreshPromise))
  }
  return { ...base, nodes, rows, folder, factory, snapshots, physical, resumes, inventory, input, image, make, executions, finish, initialReady }
}

const idOf = r => r.nodes[0].profile.nodeUuid
const pre = r => r.fleet.batchPreflight({nodeUuids:[idOf(r)]},'ready').nodes[0]
function change(r,patch) { Object.assign(r.snapshots.get(idOf(r)).node,patch); r.nodes[0].store.set('snapshot',r.snapshots.get(idOf(r))) }
function ageInventory(c,ms) { const i=c.store.get('inventory'); i.report.captured_at=new Date(Date.now()-ms).toISOString(); c.store.set('inventory',i) }

test('ready full flow, frozen shape, ConfigDrive untouched and no ConfigDrive input at transport',async t=>{
  const r=readyRig(t), c=r.nodes[0], originalGet=c.store.get.bind(c.store)
  c.store.set('configDrive',{id:'SYN-SELECTED',sha256:'c'.repeat(64)})
  c.store.set('configDriveVersions',[{id:'SYN-SAVED'}])
  const before=[originalGet('configDrive'),originalGet('configDriveVersions')]
  c.store.get=(key,...args)=>{assert.ok(!key.toLowerCase().includes('configdrive'),'batch capture must not read ConfigDrive');return originalGet(key,...args)}
  const p=r.make(); c.store.get=originalGet
  assert.equal(p.action,'batch_ready'); assert.equal(p.confirmation,'READY 2')
  assert.deepEqual(Object.keys(p.members[0]).sort(),['cycleNumber','nodeName','nodeUuid','profileHash','provisionState','snapshotHash','warnings'].sort())
  assert.equal(p.configDrives,undefined); assert.equal(p.mode,undefined)
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A')
  await until(()=>r.executions().length===1); r.finish(0)
  await until(()=>r.executions().length===2); r.finish(1)
  await until(()=>r.fleet.batchGet(batchId).status==='completed')
  assert.equal(r.fleet.batchGet(batchId).members[0].message,'網路準備完成，機器已轉為 available，可批次部署')
  assert.equal(c.store.get('snapshot').node.provision_state,'available')
  assert.deepEqual([c.store.get('configDrive'),c.store.get('configDriveVersions')],before)
  for(const call of r.executions()) { assert.equal(call.payload.configDriveSelection,undefined);assert.equal(call.payload.imageSelection,undefined) }
})

const causes={
  ADMINISTRATIVE_PENDING:r=>{r.fleet.claimed=true},
  NODE_NOT_FOUND:r=>{r.fleet.controllers.delete(idOf(r))},
  NODE_NOT_ENROLLED:r=>r.nodes[0].store.set('enrolled',false),
  HARDWARE_DISABLED:r=>{r.nodes[0].hardwareEnabled=false},
  JOB_UNKNOWN:r=>record(r.nodes[0],'prepare','unknown'),
  JOB_IN_PROGRESS:r=>{r.fleet.executingNodes.add(idOf(r))},
  BURNIN_OPEN:r=>r.nodes[0].store.set('burninOpen',{jobId:randomUUID()}),
  SNAPSHOT_REFRESH_REQUIRED:r=>{r.nodes[0].checkedAt=new Date(Date.now()-61000).toISOString()},
  SNAPSHOT_IDENTITY_MISMATCH:r=>change(r,{name:'wrong-node'}),
  READY_STAGE_UNAVAILABLE:r=>r.nodes[0].store.db.exec("DELETE FROM jobs WHERE action='erase'"),
  READY_RETRY_SINGLE_NODE:r=>record(r.nodes[0],'ready','failed'),
}
for(const [code,mutate]of Object.entries(causes))test('preflight reason '+code,t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],id=idOf(r);mutate(r)
  const row=pre(r); assert.equal(row.eligible,false);assert.ok(row.reasons.some(x=>x.code===code))
  if(code==='READY_STAGE_UNAVAILABLE')assert.equal(row.reasons.find(x=>x.code===code).message,c.state().stages.find(s=>s.id==='ready').reason)
  if(code==='NODE_NOT_FOUND')r.fleet.controllers.set(id,c)
})

for(const name of ['fresh','no erase','expired','inventoryOnly','inventoryOnly no report','ready completed','ready failed','maintenance','active','accepted','old-cycle ready','stale snapshot','stale controller'])test('ready stage parity: '+name,t=>{
  const r=readyRig(t,{count:1,refresh:!name.startsWith('inventoryOnly')}),c=r.nodes[0]
  if(name==='no erase')c.store.db.exec("DELETE FROM jobs WHERE action='erase'")
  if(name==='expired')ageInventory(c,31*60_000)
  if(name==='inventoryOnly')c.store.set('inventory',r.inventory(idOf(r)))
  if(name==='ready completed')record(c,'ready')
  if(name==='ready failed')record(c,'ready','failed')
  if(name==='maintenance')change(r,{maintenance:true})
  if(name==='active')change(r,{provision_state:'active'})
  if(name==='accepted')c.store.set('acceptance',{at:new Date(Date.now()).toISOString()})
  if(name==='old-cycle ready'){record(c,'ready');c.store.db.exec("UPDATE jobs SET cycle_number=0 WHERE action='ready'")}
  if(name==='stale snapshot'){const s=c.store.get('snapshot');s.checkedAt=new Date(Date.now()-61000).toISOString();c.store.set('snapshot',s)}
  if(name==='stale controller')c.checkedAt=new Date(Date.now()-61000).toISOString()
  const s=c.state().stages.find(s=>s.id==='ready'),row=pre(r),reason=row.reasons.find(x=>x.code==='READY_STAGE_UNAVAILABLE')
  assert.equal(Boolean(reason),!s.enabled);if(reason)assert.equal(reason.message,s.reason)
  assert.equal(row.reasons.some(x=>x.code==='READY_RETRY_SINGLE_NODE'),!!s.retryOf)
})

for(const remaining of [600001,600000,599999,60000,1,0,-1])test('inventory expiry warning boundary '+remaining,t=>{
  const now=Date.now();t.mock.method(Date,'now',()=>now)
  const r=readyRig(t,{count:1});ageInventory(r.nodes[0],30*60_000-remaining)
  const row=batchReadyPreflight({nodeUuids:[idOf(r)]},r.fleet,{now}).nodes[0]
  assert.equal(row.warnings.length,remaining>0&&remaining<600000?1:0)
  if(row.warnings.length)assert.deepEqual(row.warnings[0],{code:'INVENTORY_EXPIRING',message:`盤點將於 ${Math.ceil(remaining/60000)} 分鐘內過期，過期後這台會在入場時被擋下`})
})

test('strict shape, duplicate IDs, concurrency and consent',t=>{
  const r=readyRig(t,{count:1}),id=idOf(r)
  for(const x of [{nodeUuids:[id],imageId:randomUUID()},{nodeUuids:[id,id.toUpperCase()]},{nodeUuids:[]},{nodeUuids:['bad']}])errorCode(()=>r.fleet.batchPreflight(x,'ready'),'BATCH_INPUT_INVALID')
  for(const x of [{...r.input,template:'no'},{members:[{nodeUuid:id,configDrive:{}}]},{...r.input,concurrency:5}])errorCode(()=>r.fleet.batchPlan(x,'operator-A','ready'),'BATCH_INPUT_INVALID')
  const p=r.make()
  for(const patch of [{exclusiveWindow:false},{overwriteDisks:true},{overwriteDisks:false}])errorCode(()=>r.fleet.batchConfirm({...consent(p),...patch},'operator-A'),'BATCH_CONSENT_REQUIRED')
  assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})

for(const concurrency of [2,4])test('bounded ready slots '+concurrency,async t=>{
  const r=readyRig(t,{count:5,concurrency}),{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.executions().length===concurrency)
  assert.equal(r.fleet.batchGet(batchId).counts.running,concurrency)
  for(let i=0;i<5;i++){await until(()=>r.executions().length>i);const b=r.fleet.batchGet(batchId);assert.ok(b.counts.admitting+b.counts.running<=concurrency);r.finish(i)}
  await until(()=>r.fleet.batchGet(batchId).status==='completed')
})

for(const timing of ['before capture','inside prepare'])test('expired inventory blocks without execute: '+timing,async t=>{
  const r=readyRig(t),c=r.nodes[0],p=r.make()
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A',disabledDispatch)
  let executeCalls=0;const execute=c.execute.bind(c);c.execute=(...args)=>{executeCalls++;return execute(...args)}
  if(timing==='before capture')ageInventory(c,31*60_000)
  else {const prepare=c.prepare.bind(c);c.prepare=(...args)=>{ageInventory(c,31*60_000);return prepare(...args)}}
  r.fleet.batchDispatcher().start(batchId)
  await until(()=>r.fleet.batchGet(batchId).members[0].status==='blocked')
  assert.equal(executeCalls,0)
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,timing==='before capture'?'BATCH_MEMBER_DRIFT':'BATCH_CHILD_PRECHECK_FAILED')
  await until(()=>r.executions().length===1);assert.equal(r.executions()[0].nodeUuid,r.nodes[1].profile.nodeUuid);r.finish(1)
  await until(()=>r.fleet.batchGet(batchId).status==='partial')
})

for(const [plannedMinutes,admissionMinutes]of [[11,9],[9,8],[1,-1]])test(`T55a remaining inventory ${plannedMinutes} -> ${admissionMinutes} minutes`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now)
  const r=readyRig(t,{count:1}),c=r.nodes[0]
  ageInventory(c,(30-plannedMinutes)*60_000)
  const p=r.make(),frozen=structuredClone(r.fleet.batchDatabase().plan(p.id).plan)
  assert.equal(p.members[0].warnings.length,plannedMinutes<10?1:0)
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A',disabledDispatch)
  let executeCalls=0;const execute=c.execute.bind(c);c.execute=(...args)=>{executeCalls++;return execute(...args)}
  now+=(plannedMinutes-admissionMinutes)*60_000
  assert.equal(r.fleet.batchDispatcher().start(batchId),true)
  if(admissionMinutes>0){
    await until(()=>r.executions().length===1);assert.equal(executeCalls,1)
    r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  }else{
    await until(()=>r.fleet.batchGet(batchId).status==='partial')
    assert.equal(r.fleet.batchGet(batchId).members[0].status,'blocked')
    assert.equal(executeCalls,0);assert.equal(r.executions().length,0)
  }
  assert.deepEqual(r.fleet.batchDatabase().plan(p.id).plan,frozen,'saved warnings and digest remain untouched')
})

for(const status of ['failed','unknown'])test('ready '+status+' outcome and reservation',async t=>{
  const r=readyRig(t),{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.executions().length===1)
  r.gates.get(idOf(r)).resolve({ok:false,jobStatus:status,reason:'SYN_FAIL',writesStarted:true})
  if(status==='failed'){
    await until(()=>r.executions().length===2);r.finish(1);await until(()=>r.fleet.batchGet(batchId).status==='partial')
    assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_READY_FAILED');assert.equal(r.fleet.batchDatabase().reserved(idOf(r)),false)
  }else{await until(()=>r.fleet.batchGet(batchId).status==='needs_reconciliation');assert.equal(r.executions().length,1);assert.equal(r.fleet.batchDatabase().reserved(idOf(r)),true)}
})

test('confirm and admission drift do not execute changed node',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],p=r.make(),original=c.profile
  c.profile={...original,drift:true};errorCode(()=>r.fleet.batchConfirm(consent(p),'operator-A'),'BATCH_PLAN_DRIFT');c.profile=original
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A',disabledDispatch)
  change(r,{power_state:'power on'});r.fleet.batchDispatcher().start(batchId)
  await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_MEMBER_DRIFT');assert.equal(r.executions().length,0)
})
for(const field of ['action','nodeUuid','cycleNumber','profileHash','snapshotHash','retryOf','destructive'])test('child mismatch '+field,async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],prepare=c.prepare.bind(c)
  c.prepare=async(...args)=>{const child=await prepare(...args),saved=c.store.getPlan(child.id);saved[field]=field==='cycleNumber'?999:field==='destructive'?true:'tampered';c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved),child.id);return child}
  const {batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_CHILD_PLAN_MISMATCH');assert.equal(r.executions().length,0)
})

for(const phase of ['completed','failed','not-started'])test('real DB restart reconcile '+phase,async t=>{
  const r=readyRig(t,{count:1}),db=r.fleet.batchDatabase(),{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A',disabledDispatch)
  db.start(batchId);const member=db.claim(batchId)
  if(phase!=='not-started'){const c=r.nodes[0],child=await c.prepare('ready'),id=randomUUID();db.childPlan(member.id,child.id);c.store.begin({id,planId:child.id,action:'ready',title:'synthetic',idem:member.child_idem});c.store.status(id,'running');db.running(member.id,id)}
  r.fleet.shutdown();r.fleet.closeChildren();r.fleet.controllers.clear()
  const root=new Store(join(r.folder,'demo.sqlite')),profile={nodeUuid:randomUUID(),nodeName:'service-template',disks:[]}
  const legacy=new Controller({store:root,profile,bridge:r.factory(profile),machine:{disks:[],gpus:[]},assets:[]})
  const fleet=noPilot(()=>new Fleet({legacy,folder:r.folder,bridgeFactory:r.factory,hardwareEnabled:true,batchDeploy:true,batchReady:true}))
  t.after(()=>{fleet.shutdown();fleet.closeChildren();root.close()})
  r.resumes.set(idOf(r),phase==='completed'?{ok:true,result:{}}:{ok:false,jobStatus:'failed',reason:'SYN_FAIL'})
  assert.equal(fleet.batchGet(batchId).status,'paused_restart')
  const result=await fleet.batchReconcile(batchId)
  assert.equal(result.members[0].status,{completed:'succeeded',failed:'failed','not-started':'blocked'}[phase]);assert.equal(r.executions().length,0)
  if(phase==='failed')assert.equal(result.members[0].resultCode,'BATCH_READY_FAILED')
})

test('ready action disabled before consumption; combined capability',t=>{
  const r=readyRig(t,{count:1}),p=r.make()
  for(const [deploy,ready]of [[true,false],[false,true],[false,false]]){
    r.fleet.batchDeployEnabled=deploy;r.fleet.batchReadyEnabled=ready
    errorCode(()=>r.fleet.batchConfirm(consent(p),'operator-A'),'BATCH_ACTION_DISABLED')
    assert.equal(r.fleet.state(idOf(r)).capabilities.batchReady,false);assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
  }
  r.fleet.batchDeployEnabled=true;r.fleet.batchReadyEnabled=true;assert.equal(r.fleet.state(idOf(r)).capabilities.batchReady,true)
})
for(const enabled of [false,true])test('ready environment default '+enabled,t=>{
  const prior=process.env.AIDC_BATCH_READY
  try{if(enabled)process.env.AIDC_BATCH_READY='1';else delete process.env.AIDC_BATCH_READY;assert.equal(readyRig(t,{count:1}).initialReady,enabled)}finally{if(prior===undefined)delete process.env.AIDC_BATCH_READY;else process.env.AIDC_BATCH_READY=prior}
})
test('ready and inspect digests cannot be interchanged',t=>{
  const r=readyRig(t,{count:1}),ready=r.make(),inspect=r.fleet.batchPlan(r.input,'operator-A','inspect').plan
  for(const [p,other]of [[ready,inspect],[inspect,ready]])errorCode(()=>r.fleet.batchConfirm({...consent(p),digest:other.digest},'operator-A'),'BATCH_DIGEST_MISMATCH')
})

async function httpRig(t,flags={}){
  const r=readyRig(t,{count:1}),csrf='SYN-CSRF',auth={getSessionFromRequest:req=>req.headers.cookie?{username:'operator-A',csrf}:null}
  const server=createApi(r.fleet,{port:0,auth,batchDeploy:true,batchReady:true,batchDispatch:false,...flags})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
  const call=(path,body,headers={},raw=false,method='POST')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/demo-api/'+path,method,headers:{Cookie:'SYN','Content-Type':'application/json','X-Demo-CSRF':csrf,'X-Demo-Node':randomUUID(),...headers}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}))})
    req.on('error',reject);req.end(body===undefined?undefined:raw?body:JSON.stringify(body))
  });return {...r,call}
}
for(const flags of [{batchDeploy:false,batchReady:false},{batchDeploy:false,batchReady:true},{batchDeploy:true,batchReady:false}])test('HTTP ready flags '+JSON.stringify(flags),async t=>{
  const r=await httpRig(t,flags);for(const p of ['preflight','plans'])assert.equal((await r.call('batch/ready/'+p,{})).status,404);assert.equal(r.calls.length,0)
})
test('HTTP ready successful routes, security parity, masking, size, unknown actions and query action',async t=>{
  const r=await httpRig(t),ids=[idOf(r)]
  for(const p of ['preflight','plans']){
    const path='batch/ready/'+p,body=p==='plans'?r.input:{nodeUuids:ids}
    for(const [headers,status]of [[{Cookie:''},401],[{'X-Demo-CSRF':'wrong'},403],[{Host:'synthetic.invalid'},403],[{Origin:'https://synthetic.invalid'},403],[{'Content-Type':'application/json-evil'},415]])assert.equal((await r.call(path,body,headers)).status,status)
    assert.equal((await r.call(path,'{',{},true)).status,400);assert.equal((await r.call(path,body)).status,200)
  }
  const p=(await r.call('batch/ready/plans',r.input)).body.plan
  const b=await r.call('batch-deploy/execute',consent(p));assert.equal(b.status,202)
  const read=await r.call('batch-deploy/batches/'+b.body.batchId,undefined,{},false,'GET');assert.equal(read.body.action,'batch_ready')
  for(const path of ['batch/ready/unknown','batch/READY/plans','batch/erase/plans'])assert.equal((await r.call(path,{})).status,404)
  assert.equal((await r.call('batch/ready/preflight',' '.repeat(12001),{},true)).status,413)
  assert.equal((await r.call('batch/ready/plans',' '.repeat(1024*1024+1),{},true)).status,413)
  for(const method of ['batchPlan','batchPreflight']){
    r.fleet[method]=()=>{throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic'),{status:500,code:'SYN'})}
    const e=await r.call('batch/ready/'+(method==='batchPlan'?'plans':'preflight'),method==='batchPlan'?r.input:{nodeUuids:ids})
    assert.equal(e.status,500);assert.doesNotMatch(JSON.stringify(e.body),/SYN_PRIVATE|\/srv\/synthetic/)
  }
  assert.ok(r.calls.some(c=>c.action==='snapshot'))
})
test('HTTP ready flag disabled refuses old plan without consumption',async t=>{
  const r=await httpRig(t,{batchReady:false}),p=r.make(),res=await r.call('batch-deploy/execute',consent(p))
  assert.equal(res.status,409);assert.equal(res.body.code,'BATCH_ACTION_DISABLED');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})

test('inspect digest golden is identical with the pre-ready registry',t=>{
  const now=Date.parse('2026-01-01T00:00:00.000Z');t.mock.method(Date,'now',()=>now)
  const nodeUuid='00000000-0000-4000-8000-000000000001',profile={nodeUuid,nodeName:'node-a',inventoryOnly:true,registeredNode:true,disks:[]}
  const snapshot={checkedAt:new Date(now).toISOString(),node:{uuid:nodeUuid,name:'node-a',provision_state:'manageable',power_state:'power off',maintenance:false},vifs:[]}
  const values={snapshot,enrolled:true,acceptance:null,inventory:null},store={get:(k,f=null)=>values[k]??f,unresolved:()=>null,cycleNumber:()=>1,jobs:()=>[{id:'prepare-job',action:'prepare',status:'completed',cycleNumber:1}]}
  const fleet={controllers:new Map([[nodeUuid,{profile,store,hardwareEnabled:true,connected:true,checkedAt:snapshot.checkedAt}]]),executingNodes:new Set(),administrativePending:()=>false}
  const input={members:[{nodeUuid}]},options={action:'inspect',now,id:'00000000-0000-4000-8000-000000000002',ipaBaseline:{kernel:'synthetic-kernel',ramdisk:'synthetic-ramdisk'}}
  const current=createBatchPlan(input,'operator-A',fleet,options)
  fleet.batchActionRegistry=createBatchActionRegistry([deployBatchAction,inspectBatchAction])
  assert.deepEqual(current,createBatchPlan(input,'operator-A',fleet,options))
  assert.equal(current.plan.digest,'388bddb4b56389bfc62926a271875430db2688ed4b6f5505f112e3bd4230272f')
})
