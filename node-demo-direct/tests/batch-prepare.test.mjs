import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { request } from 'node:http'
import { rig, deferred } from './helpers/batch-rig.mjs'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { readyBatchAction } from '../server/batch-ready.mjs'
import { batchDigest, createBatchPlan, publicBatchPlan } from '../server/batch-plan.mjs'
import { createBatchActionRegistry } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { inspectBatchAction } from '../server/batch-inspect.mjs'

const consent = plan => ({ planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
  exclusiveWindow: true, overwriteDisks: true, idempotencyKey: randomUUID() })
const disabledDispatch = { deploy: true, inspect: true, ready: true, prepare: true, dispatch: false }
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

function prepareRig(t, { count = 2, refresh = true, concurrency = 1 } = {}) {
  let cleanup
  t.after(async () => { await cleanup?.() })
  const base = noPilot(() => rig(t, { nodes: 1 })), { fleet, store, calls, gates, snapshotGates } = base
  const initialPrepare = fleet.batchPrepareEnabled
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
      assert.equal(action, 'prepare', 'prepare must never submit inspection/deployment/erase/catalog')
      const outcome = await gates.get(profile.nodeUuid).promise
      if (outcome?.ok === false) return outcome
      const snapshot = snapshots.get(profile.nodeUuid)
      snapshot.node.provision_state = 'manageable'; snapshot.node.power_state = 'power off'
      snapshot.vifs = []
      return { ok: true, result: { snapshot: { ...structuredClone(snapshot), checkedAt: new Date(Date.now()).toISOString() } } }
    } })
    bridge.resume = async jobId => {
      calls.push({ action: 'resume', nodeUuid: profile.nodeUuid, jobId })
      return resumes.get(profile.nodeUuid) ?? { ok: false, jobStatus: 'unknown', reason: 'SYN_UNKNOWN' }
    }
    return bridge
  }
  fleet.bridgeFactory = factory
  fleet.batchDeployEnabled = true; fleet.batchInspectEnabled = true; fleet.batchReadyEnabled = true; fleet.batchPrepareEnabled = true; fleet.batchDispatchEnabled = true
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
    snapshots.set(nodeUuid, { checkedAt, node: { uuid: nodeUuid, name, provision_state: refresh ? 'active' : 'enroll',
      power_state: refresh ? 'power on' : 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' }, vifs: refresh ? [{ ID: randomUUID() }] : [] })
    controller.store.set('snapshot', snapshots.get(nodeUuid)); controller.connected = true; controller.checkedAt = checkedAt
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
  const make = (forceOffFallback = undefined, members = input.members) => fleet.batchPlan({ ...input, members, forceOffFallback }, 'operator-A', 'prepare').plan
  const executions = () => calls.filter(call => call.action === 'prepare')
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
  return { ...base, nodes, rows, folder, factory, snapshots, physical, resumes, inventory, input, image, make, executions, finish, initialPrepare }
}

const idOf = r => r.nodes[0].profile.nodeUuid
const pre = r => r.fleet.batchPreflight({nodeUuids:[idOf(r)]},'prepare').nodes[0]
function change(r,patch){const s=r.snapshots.get(idOf(r));Object.assign(s.node,patch);r.nodes[0].store.set('snapshot',s)}

for(const [refresh,force] of [[true,true],[true,false],[false,undefined]])test('prepare full flow '+JSON.stringify({refresh,force}),async t=>{
  const r=prepareRig(t,{count:1,refresh}),c=r.nodes[0],execute=c.execute.bind(c),calls=[]
  c.execute=value=>{calls.push(value);return execute(value)}
  const p=r.make(force)
  assert.equal(p.confirmation,'PREPARE 1')
  assert.equal(p.forceOffFallback,force??false)
  assert.equal(p.members[0].newMachine,!refresh)
  assert.equal(p.members[0].provisionState,refresh?'active':'enroll')
  assert.equal(p.members[0].powerState,refresh?'power on':'power off')
  assert.deepEqual(p.members[0].warnings.map(x=>x.code),refresh?['ACTIVE_OS_WILL_STOP','POWER_ON_SHUTDOWN']:[])
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A')
  await until(()=>r.executions().length===1)
  assert.equal(calls[0].forceOffFallback,force??false)
  assert.equal(calls[0].overwriteDisks,true);assert.equal(calls[0].exclusiveWindow,true)
  assert.equal(r.executions()[0].payload.forceOffFallback,force===true?true:undefined)
  r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  const b=r.fleet.batchGet(batchId)
  assert.equal(b.forceOffFallback,force??false);assert.equal(b.action,'batch_prepare')
  assert.equal(c.store.get('snapshot').node.provision_state,'manageable')
  assert.equal(b.members[0].message,'已回收至 manageable，可進行硬體盤點')
})

const cases={
  ADMINISTRATIVE_PENDING:r=>{r.fleet.claimed=true},
  NODE_NOT_FOUND:r=>r.fleet.controllers.delete(idOf(r)),
  NODE_NOT_ENROLLED:r=>r.nodes[0].store.set('enrolled',false),
  HARDWARE_DISABLED:r=>{r.nodes[0].hardwareEnabled=false},
  JOB_UNKNOWN:r=>record(r.nodes[0],'prepare','unknown'),
  JOB_IN_PROGRESS:r=>r.fleet.executingNodes.add(idOf(r)),
  BURNIN_OPEN:r=>r.nodes[0].store.set('burninOpen',{jobId:randomUUID()}),
  SNAPSHOT_REFRESH_REQUIRED:r=>{r.nodes[0].checkedAt=new Date(Date.now()-61000).toISOString()},
  SNAPSHOT_IDENTITY_MISMATCH:r=>change(r,{name:'synthetic-mismatch'}),
  PREPARE_STAGE_UNAVAILABLE:r=>record(r.nodes[0],'prepare'),
  PREPARE_RETRY_SINGLE_NODE:r=>record(r.nodes[0],'prepare','failed'),
}
for(const [code,mutate]of Object.entries(cases))test('preflight rejects '+code,t=>{
  const r=prepareRig(t,{count:1}),c=r.nodes[0],id=idOf(r)
  try{mutate(r);const row=pre(r);assert.equal(row.eligible,false);assert.ok(row.reasons.some(x=>x.code===code))}
  finally{r.fleet.controllers.set(id,c)}
})
for(const label of ['active','available','manageable','deploying','maintenance','retry','new enroll','new manage failed retry','burnin'])test('single-node stage parity '+label,t=>{
  const r=prepareRig(t,{count:1,refresh:!label.startsWith('new')}),c=r.nodes[0]
  if(['active','available','manageable','deploying'].includes(label))change(r,{provision_state:label})
  if(label==='maintenance')change(r,{maintenance:true})
  if(label==='retry'||label==='new manage failed retry')record(c,'prepare','failed')
  if(label==='new manage failed retry')change(r,{provision_state:'manage failed',maintenance:true})
  if(label==='burnin')c.store.set('burninOpen',{jobId:randomUUID()})
  const s=c.state().stages.find(s=>s.id==='prepare'),row=pre(r),reason=row.reasons.find(x=>x.code==='PREPARE_STAGE_UNAVAILABLE')
  assert.equal(Boolean(reason),!s.enabled);if(reason)assert.equal(reason.message,s.reason)
  assert.equal(row.reasons.some(x=>x.code==='PREPARE_RETRY_SINGLE_NODE'),!!s.retryOf)
  assert.equal(row.eligible,s.enabled&&!s.retryOf&&label!=='burnin')
})

test('strict plan shape, consent and frozen fallback integrity',t=>{
  const r=prepareRig(t,{count:1}),id=idOf(r)
  for(const input of [{...r.input,forceOffFallback:'true'},{...r.input,forceOffFallback:null},{members:[{nodeUuid:id,forceOffFallback:true}]},{...r.input,imageId:id},{...r.input,concurrency:5}])errorCode(()=>r.fleet.batchPlan(input,'operator-A','prepare'),'BATCH_INPUT_INVALID')
  const p=r.make(true),value=consent(p),db=r.fleet.batchDatabase()
  for(const key of ['exclusiveWindow','overwriteDisks']){const bad={...value};delete bad[key];errorCode(()=>r.fleet.batchConfirm(bad,'operator-A',disabledDispatch),'BATCH_CONSENT_REQUIRED')}
  errorCode(()=>r.fleet.batchConfirm({...value,forceOffFallback:true},'operator-A',disabledDispatch),'BATCH_CONSENT_REQUIRED')
  const fixed={action:'prepare',id:p.id,now:Date.parse(p.createdAt)}
  assert.equal(createBatchPlan({...r.input,forceOffFallback:true},'operator-A',r.fleet,fixed).plan.digest,p.digest)
  assert.notEqual(createBatchPlan({...r.input,forceOffFallback:false},'operator-A',r.fleet,fixed).plan.digest,p.digest)
  const raw=db.plan(p.id).plan;raw.forceOffFallback=false
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(raw),p.id)
  errorCode(()=>r.fleet.batchConfirm(value,'operator-A',disabledDispatch),'BATCH_DIGEST_MISMATCH')
  assert.equal(db.plan(p.id).consumed,false)
})

for(const [label,outcome,jobStatus,continues]of [
  ['durable no-write proof',{writesStarted:false,writeApplied:false},'failed',true],
  ['write started',{writesStarted:true,writeApplied:false},'failed',false],
  ['contradictory proof',{writesStarted:false,writeApplied:true},'failed',false],
  ['missing proof',null,'failed',false],
  ['unknown despite proof',{writesStarted:false,writeApplied:false},'unknown',false],
])test('failure policy '+label,async t=>{
  const r=prepareRig(t),c=r.nodes[0],{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A'),db=r.fleet.batchDatabase()
  await until(()=>r.executions().length===1)
  const job=c.store.unresolved();if(outcome)c.store.set('jobWriteOutcome:'+job.id,outcome)
  r.gates.get(idOf(r)).resolve({ok:false,jobStatus,writesStarted:outcome?.writesStarted??false,reason:'SYN_FAIL'})
  if(continues){await until(()=>r.executions().length===2);r.finish(1);await until(()=>r.fleet.batchGet(batchId).status==='partial');assert.equal(db.reserved(idOf(r)),false)}
  else{await until(()=>r.fleet.batchGet(batchId).status==='needs_reconciliation');assert.equal(r.executions().length,1);assert.equal(db.reserved(idOf(r)),true);assert.equal(r.fleet.batchGet(batchId).members[1].status,'pending')}
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,jobStatus==='unknown'?'BATCH_JOB_UNKNOWN':'BATCH_PREPARE_FAILED')
})

for(const field of ['profile','snapshot','powerState'])for(const phase of ['confirm','admit'])test(phase+' rejects '+field+' drift',async t=>{
  const r=prepareRig(t,{count:1}),c=r.nodes[0],p=r.make(),value=consent(p)
  const result=phase==='admit'?r.fleet.batchConfirm(value,'operator-A',disabledDispatch):null
  if(field==='profile')c.profile={...c.profile,syntheticDrift:true}
  if(field==='snapshot')change(r,{last_error:'SYN_CHANGED'})
  if(field==='powerState')change(r,{power_state:'power off'})
  if(!result){errorCode(()=>r.fleet.batchConfirm(value,'operator-A',disabledDispatch),'BATCH_PLAN_DRIFT');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)}
  else{r.fleet.batchDispatcher().start(result.batchId);await until(()=>r.fleet.batchGet(result.batchId).status==='partial');assert.equal(r.fleet.batchGet(result.batchId).members[0].resultCode,'BATCH_MEMBER_DRIFT')}
  assert.equal(r.executions().length,0)
})
test('warnings-only frozen difference is ignored at confirmation and admission without rewriting the plan',async t=>{
  const r=prepareRig(t,{count:1}),p=r.make(),db=r.fleet.batchDatabase(),saved=db.plan(p.id).plan
  saved.members[0].warnings=[{code:'SYN_HISTORIC_WARNING',message:'different text'}]
  const {digest,...fields}=publicBatchPlan(saved);saved.digest=batchDigest(fields)
  db.db.prepare('UPDATE batch_plans SET digest=?,value=? WHERE id=?').run(saved.digest,JSON.stringify(saved),p.id)
  const {batchId}=r.fleet.batchConfirm(consent(saved),'operator-A')
  await until(()=>r.executions().length===1);r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  assert.deepEqual(db.plan(p.id).plan,saved)
})

for(const field of ['action','nodeUuid','cycleNumber','profileHash','snapshotHash','retryOf','destructive','shutdownMayBeNeeded'])test('child mismatch '+field,async t=>{
  const r=prepareRig(t,{count:1}),c=r.nodes[0],prepare=c.prepare.bind(c)
  c.prepare=async(...args)=>{const child=await prepare(...args),saved=c.store.getPlan(child.id);saved[field]=field==='cycleNumber'?999:['destructive','shutdownMayBeNeeded'].includes(field)?false:'tampered';c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(saved),child.id);return child}
  let executeCalls=0;c.execute=()=>{executeCalls++;assert.fail('invalid child must not execute')}
  const {batchId}=r.fleet.batchConfirm(consent(r.make(true)),'operator-A')
  await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_CHILD_PLAN_MISMATCH');assert.equal(executeCalls,0)
})


for(const phase of ['completed','failed','not-started'])test('real DB restart reconcile '+phase,async t=>{
  const r=prepareRig(t,{count:1}),db=r.fleet.batchDatabase(),{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A',disabledDispatch)
  db.start(batchId);const member=db.claim(batchId)
  if(phase!=='not-started'){const c=r.nodes[0],child=await c.prepare('prepare'),id=randomUUID();db.childPlan(member.id,child.id);c.store.begin({id,planId:child.id,action:'prepare',title:'synthetic',idem:member.child_idem});c.store.status(id,'running');db.running(member.id,id)}
  r.fleet.shutdown();r.fleet.closeChildren();r.fleet.controllers.clear()
  const root=new Store(join(r.folder,'demo.sqlite')),profile={nodeUuid:randomUUID(),nodeName:'service-template',disks:[]}
  const legacy=new Controller({store:root,profile,bridge:r.factory(profile),machine:{disks:[],gpus:[]},assets:[]})
  const fleet=noPilot(()=>new Fleet({legacy,folder:r.folder,bridgeFactory:r.factory,hardwareEnabled:true,batchDeploy:true,batchPrepare:true}))
  t.after(()=>{fleet.shutdown();fleet.closeChildren();root.close()})
  r.resumes.set(idOf(r),phase==='completed'?{ok:true,result:{}}:{ok:false,jobStatus:'failed',reason:'SYN_FAIL'})
  assert.equal(fleet.batchGet(batchId).status,'paused_restart')
  const result=await fleet.batchReconcile(batchId)
  assert.equal(result.members[0].status,{completed:'succeeded',failed:'failed','not-started':'blocked'}[phase]);assert.equal(r.executions().length,0)
  if(phase==='failed')assert.equal(result.members[0].resultCode,'BATCH_PREPARE_FAILED')
})

test('prepare action disabled before consumption; combined capability',t=>{
  const r=prepareRig(t,{count:1}),p=r.make()
  for(const [deploy,ready]of [[true,false],[false,true],[false,false]]){
    r.fleet.batchDeployEnabled=deploy;r.fleet.batchPrepareEnabled=ready
    errorCode(()=>r.fleet.batchConfirm(consent(p),'operator-A'),'BATCH_ACTION_DISABLED')
    assert.equal(r.fleet.state(idOf(r)).capabilities.batchPrepare,false);assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
  }
  r.fleet.batchDeployEnabled=true;r.fleet.batchPrepareEnabled=true;assert.equal(r.fleet.state(idOf(r)).capabilities.batchPrepare,true)
})
for(const enabled of [false,true])test('prepare environment default '+enabled,t=>{
  const prior=process.env.AIDC_BATCH_PREPARE
  try{if(enabled)process.env.AIDC_BATCH_PREPARE='1';else delete process.env.AIDC_BATCH_PREPARE;assert.equal(prepareRig(t,{count:1}).initialPrepare,enabled)}finally{if(prior===undefined)delete process.env.AIDC_BATCH_PREPARE;else process.env.AIDC_BATCH_PREPARE=prior}
})
test('prepare digest cannot be interchanged with deploy, inspect or ready',t=>{
  const r=prepareRig(t),prepare=r.make(false,[r.input.members[0]])
  record(r.nodes[1],'prepare');const snap=r.snapshots.get(r.nodes[1].profile.nodeUuid);snap.node.provision_state='manageable';snap.node.power_state='power off';r.nodes[1].store.set('snapshot',snap)
  const inspect=r.fleet.batchPlan({members:[r.input.members[1]]},'operator-A','inspect').plan
  const ready=r.fleet.batchPlan({members:[r.input.members[1]]},'operator-A','ready').plan
  record(r.nodes[1],'ready');snap.node.provision_state='available';r.nodes[1].store.set('snapshot',snap)
  const deploy=r.fleet.batchPlan({imageId:r.image.id,template:'#cloud-config\nusers: []\n',members:[{...r.input.members[1],storageTarget:{kind:'disk',memberWwns:[r.nodes[1].profile.disks[0].wwn]}}]},'operator-A').plan
  for(const other of [deploy,inspect,ready]){
    assert.ok(other)
    for(const [p,mismatch]of [[prepare,other],[other,prepare]]){
      const input={...consent(p),digest:mismatch.digest}
      if(['batch_ready','batch_inspect'].includes(p.action))delete input.overwriteDisks
      errorCode(()=>r.fleet.batchConfirm(input,'operator-A'),'BATCH_DIGEST_MISMATCH')
    }
  }
})

async function httpRig(t,flags={}){
  const r=prepareRig(t,{count:1}),csrf='SYN-CSRF',auth={getSessionFromRequest:req=>req.headers.cookie?{username:'operator-A',csrf}:null}
  const server=createApi(r.fleet,{port:0,auth,batchDeploy:true,batchPrepare:true,batchDispatch:false,...flags})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
  const call=(path,body,headers={},raw=false,method='POST')=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/demo-api/'+path,method,headers:{Cookie:'SYN','Content-Type':'application/json','X-Demo-CSRF':csrf,'X-Demo-Node':randomUUID(),...headers}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}))})
    req.on('error',reject);req.end(body===undefined?undefined:raw?body:JSON.stringify(body))
  });return {...r,call}
}
for(const flags of [{batchDeploy:false,batchPrepare:false},{batchDeploy:false,batchPrepare:true},{batchDeploy:true,batchPrepare:false}])test('HTTP prepare flags '+JSON.stringify(flags),async t=>{
  const r=await httpRig(t,flags);for(const p of ['preflight','plans'])assert.equal((await r.call('batch/prepare/'+p,{})).status,404);assert.equal(r.calls.length,0)
})
test('HTTP prepare successful routes, security parity, masking, size, unknown actions and query action',async t=>{
  const r=await httpRig(t),ids=[idOf(r)]
  for(const p of ['preflight','plans']){
    const path='batch/prepare/'+p,body=p==='plans'?r.input:{nodeUuids:ids}
    for(const [headers,status]of [[{Cookie:''},401],[{'X-Demo-CSRF':'wrong'},403],[{Host:'synthetic.invalid'},403],[{Origin:'https://synthetic.invalid'},403],[{'Content-Type':'application/json-evil'},415]])assert.equal((await r.call(path,body,headers)).status,status)
    assert.equal((await r.call(path,'{',{},true)).status,400);assert.equal((await r.call(path,body)).status,200)
  }
  const p=(await r.call('batch/prepare/plans',r.input)).body.plan
  const b=await r.call('batch-deploy/execute',consent(p));assert.equal(b.status,202)
  const read=await r.call('batch-deploy/batches/'+b.body.batchId,undefined,{},false,'GET');assert.equal(read.body.action,'batch_prepare')
  for(const path of ['batch/prepare/unknown','batch/PREPARE/plans','batch/erase/plans'])assert.equal((await r.call(path,{})).status,404)
  assert.equal((await r.call('batch/prepare/preflight',' '.repeat(12001),{},true)).status,413)
  assert.equal((await r.call('batch/prepare/plans',' '.repeat(1024*1024+1),{},true)).status,413)
  for(const method of ['batchPlan','batchPreflight']){
    r.fleet[method]=()=>{throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic'),{status:500,code:'SYN'})}
    const e=await r.call('batch/prepare/'+(method==='batchPlan'?'plans':'preflight'),method==='batchPlan'?r.input:{nodeUuids:ids})
    assert.equal(e.status,500);assert.doesNotMatch(JSON.stringify(e.body),/SYN_PRIVATE|\/srv\/synthetic/)
  }
  assert.ok(r.calls.some(c=>c.action==='snapshot'))
})
test('HTTP prepare flag disabled refuses old plan without consumption',async t=>{
  const r=await httpRig(t,{batchPrepare:false}),p=r.make(),res=await r.call('batch-deploy/execute',consent(p))
  assert.equal(res.status,409);assert.equal(res.body.code,'BATCH_ACTION_DISABLED');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})

test('ready golden is identical with the pre-prepare registry',t=>{
  const now=Date.parse('2026-01-01T00:00:00.000Z');t.mock.method(Date,'now',()=>now)
  const nodeUuid='00000000-0000-4000-8000-000000000001',profile={nodeUuid,nodeName:'node-a',registeredNode:true,inventoryOnly:false,disks:[]}
  const snapshot={checkedAt:new Date(now).toISOString(),node:{uuid:nodeUuid,name:'node-a',provision_state:'manageable',power_state:'power off',maintenance:false},vifs:[]}
  const values={snapshot,enrolled:true,inventory:{report:{captured_at:snapshot.checkedAt}}}
  const store={get:(key,f=null)=>values[key]??f,unresolved:()=>null,cycleNumber:()=>1,jobs:()=>[{id:'erase-job',action:'erase',status:'completed',cycleNumber:1}]}
  const fleet={controllers:new Map([[nodeUuid,{profile,store,hardwareEnabled:true,connected:true,checkedAt:snapshot.checkedAt}]]),executingNodes:new Set(),administrativePending:()=>false}
  const input={members:[{nodeUuid}]},options={action:'ready',now,id:'00000000-0000-4000-8000-000000000002',ipaBaseline:{kernel:'synthetic-kernel',ramdisk:'synthetic-ramdisk'}}
  const actual=createBatchPlan(input,'operator-A',fleet,options)
  fleet.batchActionRegistry=createBatchActionRegistry([deployBatchAction,inspectBatchAction,readyBatchAction])
  assert.ok(actual.plan)
  assert.deepEqual(actual,createBatchPlan(input,'operator-A',fleet,options))
  assert.equal(actual.plan.digest,'6e4c519ea118785940ef79bd2af699661b88471be56d60bd2ac3a430c0f05508')
})

