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

// T57 synthetic attacks. All transports are supplied in this file; no remote
// fallback, shared state, or UI dependency. Tests marked TODO still execute.
const idOf = (r,i=0) => r.nodes[i].profile.nodeUuid
const pre = r => r.fleet.batchPreflight({nodeUuids:[idOf(r)]},'ready').nodes[0]
const stage = c => c.state().stages.find(s=>s.id==='ready')
function clock(t){let now=Date.now();t.mock.method(Date,'now',()=>now);return ms=>{now+=ms}}
function age(c,ms){const inv=c.store.get('inventory');inv.report.captured_at=new Date(Date.now()-ms).toISOString();c.store.set('inventory',inv)}
function change(r,patch,i=0){const s=r.snapshots.get(idOf(r,i));Object.assign(s.node,patch);r.nodes[i].store.set('snapshot',s)}
function deployPlan(r,i=0){const c=r.nodes[i];return r.fleet.batchPlan({imageId:r.image.id,template:'#cloud-config\nusers: []\n',members:[{nodeUuid:idOf(r,i),storageTarget:{kind:'disk',memberWwns:[c.profile.disks[0].wwn]}}]},'operator-A').plan}
function confirmed(r,p){return r.fleet.batchConfirm({...consent(p),...(p.action==='batch_deploy'?{overwriteDisks:true}:{})},'operator-A',disabledDispatch)}

const parityCases={
  'erase absent':r=>r.nodes[0].store.db.exec("DELETE FROM jobs WHERE action='erase'"),
  'erase prior cycle':r=>r.nodes[0].store.db.exec("UPDATE jobs SET cycle_number=0 WHERE action='erase'"),
  'failed ready':r=>record(r.nodes[0],'ready','failed'),
  'unknown ready':r=>record(r.nodes[0],'ready','unknown'),
  'unknown power quarantine':r=>record(r.nodes[0],'power','unknown'),
  'maintenance':r=>change(r,{maintenance:true}),
  'active':r=>change(r,{provision_state:'active'}),
  'deploying':r=>change(r,{provision_state:'deploying'}),
  'available':r=>change(r,{provision_state:'available'}),
  'accepted':r=>r.nodes[0].store.set('acceptance',{at:new Date(Date.now()).toISOString(),notes:'synthetic'}),
  'burnin open':r=>r.nodes[0].store.set('burninOpen',{jobId:randomUUID()}),
  'burnin unknown':r=>record(r.nodes[0],'burnin','unknown'),
  'inventoryOnly no report':r=>{r.nodes[0].profile={...r.nodes[0].profile,inventoryOnly:true};r.nodes[0].store.set('inventory',null)},
  'inventoryOnly report':r=>{r.nodes[0].profile={...r.nodes[0].profile,inventoryOnly:true}},
}
for(const [name,mutate]of Object.entries(parityCases))test('1 stage oracle and overall eligibility: '+name,t=>{
  const r=readyRig(t,{count:1});mutate(r)
  const row=pre(r),s=stage(r.nodes[0]),reason=row.reasons.find(x=>x.code==='READY_STAGE_UNAVAILABLE')
  assert.equal(Boolean(reason),!s.enabled);if(reason)assert.equal(reason.message,s.reason)
  if(s.retryOf)assert.ok(row.reasons.some(x=>x.code==='READY_RETRY_SINGLE_NODE'))
  if(name==='burnin open')assert.ok(row.reasons.some(x=>x.code==='BURNIN_OPEN'))
  if(name==='burnin unknown')assert.ok(row.reasons.some(x=>x.code==='JOB_UNKNOWN'))
})
for(const delta of [-1,0,1])test('1 exact 30 minute inventory boundary '+delta,t=>{
  clock(t);const r=readyRig(t,{count:1});age(r.nodes[0],30*60000+delta)
  assert.equal(stage(r.nodes[0]).enabled,delta<=0);assert.equal(pre(r).eligible,delta<=0)
})

for(const phase of ['preflight','plan','confirm','admission','prepare','execute'])test('2 expiry at '+phase+' never invokes ready transport',async t=>{
  const advance=clock(t),r=readyRig(t,{count:1}),c=r.nodes[0]
  age(c,30*60000-30000)
  if(phase==='preflight'){advance(60000);assert.equal(pre(r).eligible,false);return}
  assert.equal(pre(r).eligible,true)
  if(phase==='plan'){advance(60000);assert.equal(r.make(),null);return}
  const p=r.make()
  if(phase==='confirm'){advance(60000);errorCode(()=>confirmed(r,p),'BATCH_PLAN_DRIFT');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false);return}
  const {batchId}=confirmed(r,p)
  if(phase==='admission')advance(60000)
  if(phase==='prepare'){const f=c.prepare.bind(c);c.prepare=(...args)=>{advance(60000);return f(...args)}}
  if(phase==='execute'){const f=c.execute.bind(c);c.execute=(...args)=>{advance(60000);return f(...args)}}
  assert.equal(r.fleet.batchDispatcher().start(batchId),true)
  await until(()=>r.fleet.batchGet(batchId).status==='partial')
  const b=r.fleet.batchGet(batchId),raw=r.fleet.batchDatabase().recoveryMembers(batchId)[0]
  assert.equal(b.members[0].status,'blocked');assert.equal(r.executions().length,0)
  assert.equal(c.store.byIdempotency(raw.child_idem),null)
  if(raw.child_plan_id)assert.equal(c.store.getPlan(raw.child_plan_id).consumed,false)
})

for(const jump of [-30000,-61000])test('2 backward clock '+jump+' respects future timestamp tolerance',t=>{
  const advance=clock(t),r=readyRig(t,{count:1});advance(jump)
  const row=pre(r)
  assert.equal(row.eligible,jump>=-60000)
  if(!row.eligible)assert.ok(row.reasons.some(x=>x.code==='SNAPSHOT_REFRESH_REQUIRED'))
})
for(const [before,after]of [[9,8],[10.5,9.5],[9,10.5]])test(`T57a confirmation warning ${before} -> ${after} minutes succeeds without rewriting plan`,async t=>{
  const advance=clock(t),r=readyRig(t,{count:1});age(r.nodes[0],(30-before)*60000)
  const p=r.make(),saved=r.fleet.batchDatabase().plan(p.id).plan
  advance((before-after)*60000);await r.nodes[0].refresh()
  assert.equal(pre(r).warnings.length,after<10?1:0)
  assert.equal(p.members[0].warnings.length,before<10?1:0)
  // T57a owner decision supersedes the previous BATCH_PLAN_DRIFT expectation.
  assert.ok(confirmed(r,p).batchId)
  assert.deepEqual(r.fleet.batchDatabase().plan(p.id),{plan:saved,consumed:true})
  assert.equal(r.executions().length,0)
})
for(const field of ['profile','snapshot','provisionState'])test('T57a confirmation still rejects '+field+' drift',t=>{
  const r=readyRig(t,{count:1}),p=r.make()
  if(field==='profile')r.nodes[0].profile={...r.nodes[0].profile,drift:'SYN'}
  if(field==='snapshot'){const s=r.nodes[0].store.get('snapshot');s.vifs=[{ID:randomUUID()}];r.nodes[0].store.set('snapshot',s)}
  if(field==='provisionState')change(r,{provision_state:'available'})
  errorCode(()=>confirmed(r,p),'BATCH_PLAN_DRIFT')
  assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})
test('T57a confirmation expired inventory is never admitted by driftView',async t=>{
  const advance=clock(t),r=readyRig(t,{count:1});age(r.nodes[0],29.5*60000)
  const p=r.make();advance(60000);await r.nodes[0].refresh()
  errorCode(()=>confirmed(r,p),'BATCH_PLAN_DRIFT');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})
for(const future of [59999,60000,60001])test('2 future snapshot '+future,t=>{
  clock(t);const r=readyRig(t,{count:1}),s=r.nodes[0].store.get('snapshot');s.checkedAt=new Date(Date.now()+future).toISOString();r.nodes[0].store.set('snapshot',s)
  assert.equal(pre(r).eligible,future<=60000)
})
for(const field of ['profile','nodeName','cycleNumber','provisionState','vif'])test('2 warnings exclusion still catches '+field+' drift',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],p=r.make(),{batchId}=confirmed(r,p)
  age(c,22*60000) // A new warning is permitted, but identity drift is not.
  if(field==='profile')c.profile={...c.profile,unexpected:'SYN_DRIFT'}
  if(field==='nodeName')c.profile={...c.profile,nodeName:'different-node'}
  if(field==='cycleNumber')c.store.set('cycleNumber',2)
  if(field==='provisionState')change(r,{provision_state:'available'})
  if(field==='vif')r.snapshots.get(idOf(r)).vifs=[{ID:randomUUID()}]
  r.fleet.batchDispatcher().start(batchId);await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_MEMBER_DRIFT');assert.equal(r.executions().length,0)
})
test('2 editing stored warnings without digest cannot bypass framework integrity',async t=>{
  const r=readyRig(t,{count:1}),p=r.make(),{batchId}=confirmed(r,p),db=r.fleet.batchDatabase(),saved=db.plan(p.id).plan
  saved.members[0].warnings=[{code:'SYN',message:'tampered'}]
  db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved),p.id)
  r.fleet.batchDispatcher().start(batchId);await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_DIGEST_MISMATCH');assert.equal(r.executions().length,0)
})

for(const action of ['deploy','inspect'])for(const readyFirst of [false,true])test(`3 ${action} / ready dispatch exclusion readyFirst=${readyFirst}`,async t=>{
  const r=readyRig(t),c=r.nodes[1]
  if(action==='deploy'){record(c,'ready');change(r,{provision_state:'available',image_source:null,last_error:null},1)}
  const a=r.make([r.input.members[0]]),b=action==='deploy'?deployPlan(r,1):r.fleet.batchPlan({members:[r.input.members[1]]},'operator-A','inspect').plan
  assert.ok(b)
  const first=confirmed(r,readyFirst?a:b),second=confirmed(r,readyFirst?b:a)
  assert.equal(r.fleet.batchDatabase().start(first.batchId),true)
  assert.equal(r.fleet.batchDispatcher().start(second.batchId),false)
  await assert.rejects(r.fleet.forNode(idOf(r)).prepare('ready'),e=>e.code==='BATCH_IN_PROGRESS')
  assert.equal(r.executions().length,0)
})
test('3 two ready plans cannot reserve the same node twice',t=>{
  const r=readyRig(t,{count:1}),a=r.make(),b=r.make();confirmed(r,a)
  errorCode(()=>confirmed(r,b),'BATCH_NODE_RESERVED');assert.equal(r.fleet.batchDatabase().plan(b.id).consumed,false)
})
test('3 unreserved disk approval during ready leaves frozen member and bridge intact',async t=>{
  const r=readyRig(t),id=idOf(r,1),c=r.nodes[1]
  r.fleet.revokeStorageApproval(id);c.store.set('inventory',r.inventory(id))
  const p=r.make([r.input.members[0]]),{batchId}=r.fleet.batchConfirm(consent(p),'operator-A')
  await until(()=>r.executions().length===1)
  const bridge=r.nodes[0].bridge,frozen=r.fleet.batchDatabase().plan(p.id),a=r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id,{planId:a.id,confirmation:a.confirmation})
  assert.equal(r.nodes[0].bridge,bridge);assert.deepEqual(r.fleet.batchDatabase().plan(p.id),frozen)
  await assert.rejects(r.fleet.forNode(id).prepare('inspect'),e=>e.code==='BATCH_IN_PROGRESS')
  r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
})
test('3 previous-cycle deploy plan is invalid after a new ready completes',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0];record(c,'ready');change(r,{provision_state:'available',last_error:null,image_source:null})
  const old=deployPlan(r);assert.ok(old);record(c,'recycle');c.store.startCycle(1)
  c.store.set('inventory',r.inventory(idOf(r)));for(const a of ['prepare','inspect','erase'])record(c,a)
  change(r,{provision_state:'manageable'});r.snapshots.get(idOf(r)).vifs=[];c.store.set('snapshot',r.snapshots.get(idOf(r)))
  const {batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.executions().length===1);r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  errorCode(()=>confirmed(r,old),'BATCH_PLAN_DRIFT');assert.equal(r.fleet.batchDatabase().plan(old.id).consumed,false)
})

for(const state of ['manageable','available','providing'])test('4 failed half-complete VIF in '+state+' fences batch retry and requires explicit single retry',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.executions().length===1)
  change(r,{provision_state:state,target_provision_state:state==='providing'?'available':null})
  r.snapshots.get(idOf(r)).vifs=[{ID:randomUUID()}]
  r.gates.get(idOf(r)).resolve({ok:false,jobStatus:'failed',writesStarted:true,reason:'VIF_NOT_ATTACHED'})
  await until(()=>r.fleet.batchGet(batchId).status==='partial'&&!c.refreshPromise)
  assert.equal(r.fleet.batchDatabase().reserved(idOf(r)),false);assert.equal(pre(r).eligible,false)
  assert.ok(pre(r).reasons.some(x=>x.code==='READY_RETRY_SINGLE_NODE'))
  if(state==='providing'){
    await assert.rejects(r.fleet.forNode(idOf(r)).prepare('ready'))
    assert.equal(r.fleet.batchPreflight({nodeUuids:[idOf(r)]},'inspect').eligible,false)
  }else{
    const retry=await r.fleet.forNode(idOf(r)).prepare('ready');assert.equal(retry.retryOf,c.store.jobs().find(j=>j.action==='ready').id)
  }
  assert.equal(r.executions().length,1)
})
test('4 failed ready does not globally fence a new inspect on an idle available node',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],{batchId}=r.fleet.batchConfirm(consent(r.make()),'operator-A')
  await until(()=>r.executions().length===1)
  change(r,{provision_state:'available'});r.snapshots.get(idOf(r)).vifs=[{ID:randomUUID()}]
  r.gates.get(idOf(r)).resolve({ok:false,jobStatus:'failed',writesStarted:true,reason:'VIF_NOT_ATTACHED'})
  await until(()=>r.fleet.batchGet(batchId).status==='partial'&&!c.refreshPromise)
  assert.equal(pre(r).eligible,false,'ready retries require single-node confirmation')
  const input={nodeUuids:[idOf(r)]}
  assert.equal(r.fleet.batchPreflight(input,'inspect').eligible,true)
  const child=await r.fleet.forNode(idOf(r)).prepare('inspect');assert.equal(child.refreshInventory,true)
  const p=r.fleet.batchPlan(r.input,'operator-A','inspect').plan
  assert.equal(r.fleet.batchGet(confirmed(r,p).batchId).status,'confirmed')
  assert.equal(r.executions().length,1,'no new inspect was executed by this test')
})

for(const value of ['ready 1',' READY 1','READY 1 ','ＲＥＡＤＹ １','READY　1','READY 2',''])test('5 exact confirmation rejects '+JSON.stringify(value),t=>{
  const r=readyRig(t,{count:1}),p=r.make();errorCode(()=>r.fleet.batchConfirm({...consent(p),confirmation:value},'operator-A',disabledDispatch),'BATCH_CONSENT_REQUIRED');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)
})
for(const value of [true,false,null,0,1,'true',{},[]])test('5 overwriteDisks always rejected '+JSON.stringify(value),t=>{
  const r=readyRig(t,{count:1}),p=r.make();errorCode(()=>r.fleet.batchConfirm({...consent(p),overwriteDisks:value},'operator-A',disabledDispatch),'BATCH_CONSENT_REQUIRED')
})
test('5 idempotent replay returns same batch; another plan or payload cannot reuse key',t=>{
  const r=readyRig(t,{count:1}),a=r.make(),b=r.make(),value=consent(a),first=r.fleet.batchConfirm(value,'operator-A',disabledDispatch)
  assert.deepEqual(r.fleet.batchConfirm(value,'operator-A',disabledDispatch),first)
  errorCode(()=>r.fleet.batchConfirm({...consent(b),idempotencyKey:value.idempotencyKey},'operator-A',disabledDispatch),'BATCH_IDEMPOTENCY_CONFLICT')
  errorCode(()=>r.fleet.batchConfirm({...value,confirmation:'WRONG'},'operator-A',disabledDispatch),'BATCH_IDEMPOTENCY_CONFLICT')
  assert.equal(r.fleet.batchDatabase().plan(b.id).consumed,false)
})
for(const delta of [-1,0,1])test('5 plan expiry exact boundary '+delta,t=>{
  const advance=clock(t),r=readyRig(t,{count:1}),p=r.make();advance(120000+delta)
  // HTTP normally refreshes before confirmation. Preserve live observation here.
  const c=r.nodes[0],s=c.store.get('snapshot');s.checkedAt=new Date(Date.now()).toISOString();c.checkedAt=s.checkedAt;c.store.set('snapshot',s)
  if(delta<0)assert.ok(confirmed(r,p).batchId)
  else{errorCode(()=>confirmed(r,p),'BATCH_PLAN_EXPIRED');assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false)}
})
for(const started of [false,true])test('5 registry rollback without ready: confirm/reconcile fail closed, cancel/close work '+started,async t=>{
  const r=readyRig(t),p=r.make(),db=r.fleet.batchDatabase(),old=createBatchActionRegistry([deployBatchAction,inspectBatchAction])
  r.fleet.batchActionRegistry=old;db.actions=old;errorCode(()=>confirmed(r,p),'BATCH_ACTION_UNKNOWN');assert.equal(db.plan(p.id).consumed,false)
  const all=createBatchActionRegistry();r.fleet.batchActionRegistry=all;db.actions=all
  const {batchId}=confirmed(r,p);db.start(batchId)
  if(started){const m=db.claim(batchId),c=r.nodes[0],child=await c.prepare('ready'),jobId=randomUUID();db.childPlan(m.id,child.id);c.store.begin({id:jobId,planId:child.id,action:'ready',title:'synthetic',idem:m.child_idem});c.store.status(jobId,'unknown');db.running(m.id,jobId)}
  r.fleet.batchActionRegistry=old;db.actions=old;db.recover(r.fleet.controllers)
  errorCode(()=>r.fleet.batchReconcile(batchId),'BATCH_ACTION_UNKNOWN')
  const cancelled=r.fleet.batchCancel(batchId)
  if(started){assert.equal(cancelled.members[1].status,'cancelled');assert.equal(r.fleet.batchClose(batchId,{acknowledgeUnknown:true,confirmation:'CLOSE 1'}).status,'closed_unresolved');assert.ok(r.nodes[0].store.unresolved())}
  else assert.equal(cancelled.status,'cancelled')
  assert.equal(r.fleet.batchBlocker(),null);assert.equal(r.executions().length,0)
})

async function httpRig(t,flags={}){
  const r=readyRig(t,{count:1}),csrf='SYN-T57',auth={getSessionFromRequest:req=>req.headers.cookie==='SYN'?{username:'operator-A',csrf}:null}
  const server=createApi(r.fleet,{port:0,auth,batchDeploy:true,batchReady:true,batchDispatch:false,...flags})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
  const call=(path,body,headers={},method='POST',raw=false)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/demo-api/'+path,method,headers:{Cookie:'SYN','Content-Type':'application/json','X-Demo-CSRF':csrf,'X-Demo-Node':randomUUID(),...headers}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>{const text=Buffer.concat(chunks).toString();resolve({status:res.statusCode,body:JSON.parse(text),text})})})
    req.on('error',reject);req.end(body===undefined?undefined:raw?body:JSON.stringify(body))
  });return {...r,call}
}
for(const endpoint of ['preflight','plans'])test('6 ready '+endpoint+' security, parser and limits',async t=>{
  const r=await httpRig(t),path='batch/ready/'+endpoint,body=endpoint==='plans'?r.input:{nodeUuids:[idOf(r)]}
  for(const [headers,status]of [[{Cookie:''},401],[{'X-Demo-CSRF':'wrong'},403],[{Host:'synthetic.invalid'},403],[{Origin:'https://synthetic.invalid'},403],[{'Content-Type':'application/json-evil'},415],[{'Content-Type':'text/plain'},415]])assert.equal((await r.call(path,body,headers)).status,status)
  for(const raw of ['{','null','[]','1','{"__proto__":{"polluted":true}}','{"constructor":{"prototype":{"polluted":true}}}'])assert.equal((await r.call(path,raw,{},'POST',true)).status,400)
  assert.equal({}.polluted,undefined)
  assert.equal((await r.call(path,' '.repeat(endpoint==='plans'?1024*1024+1:12001),{},'POST',true)).status,413)
  assert.equal((await r.call(path,undefined,{},'GET')).status,404)
  assert.equal((await r.call(path,body,{},'PUT')).status,404)
  assert.equal((await r.call(path,body,{'Content-Type':'application/json; charset=utf-8'})).status,200)
  assert.equal(r.executions().length,0)
})
for(const suffix of ['Ready/preflight','ready/preflight/','%72eady/plans','ready/%70lans','ready/../ready/plans','ready//plans','ready/plans%2f','ready/execute','unknown/plans'])test('6 path is explicit '+suffix,async t=>{
  const r=await httpRig(t);assert.equal((await r.call('batch/'+suffix,{})).status,404);assert.equal(r.calls.length,0)
})
for(const flags of [{batchDeploy:false,batchReady:false},{batchDeploy:false,batchReady:true},{batchDeploy:true,batchReady:false}])test('6 disabled flags '+JSON.stringify(flags),async t=>{
  const r=await httpRig(t,flags),p=r.make()
  for(const e of ['preflight','plans'])assert.equal((await r.call('batch/ready/'+e,{})).status,404)
  const reply=await r.call('batch-deploy/execute',consent(p))
  assert.equal(reply.status,flags.batchDeploy?409:404);assert.equal(r.fleet.batchDatabase().plan(p.id).consumed,false);assert.equal(r.executions().length,0)
})
for(const endpoint of ['preflight','plans'])for(const status of [undefined,500])test(`6 ${endpoint} internal error status=${status} is masked`,async t=>{
  const r=await httpRig(t);r.fleet[endpoint==='plans'?'batchPlan':'batchPreflight']=()=>{throw Object.assign(new Error('SYN_PRIVATE /srv/synthetic/secret'),status?{status,code:'SYN_INTERNAL'}:{})}
  const reply=await r.call('batch/ready/'+endpoint,endpoint==='plans'?r.input:{nodeUuids:[idOf(r)]})
  assert.equal(reply.status,status??409);assert.doesNotMatch(reply.text,/SYN_PRIVATE|\/srv\/synthetic/)
})
test('6 ready enabled but dispatch disabled confirms without starting hardware',async t=>{
  const r=await httpRig(t),p=(await r.call('batch/ready/plans',r.input)).body.plan
  const reply=await r.call('batch-deploy/execute',consent(p))
  assert.equal(reply.status,202);assert.equal(r.fleet.batchGet(reply.body.batchId).status,'confirmed')
  assert.equal(r.executions().length,0)
})

test('7 adapter paths read no ConfigDrive; inherited Controller display reads do not freeze or change it',async t=>{
  const r=readyRig(t,{count:1}),c=r.nodes[0],get=c.store.get.bind(c.store),set=c.store.set.bind(c.store),reads=[],writes=[]
  set('configDrive',{id:'SYN_ACTIVE',text:'SYN_CONFIGDRIVE'});set('configDriveVersions',[{id:'SYN_VERSION'}])
  const before=[get('configDrive'),get('configDriveVersions')]
  c.store.get=(k,...a)=>{if(k.toLowerCase().includes('configdrive'))reads.push(k);return get(k,...a)}
  c.store.set=(k,v)=>{if(k.toLowerCase().includes('configdrive'))writes.push(k);return set(k,v)}
  assert.equal(pre(r).eligible,true);const p=r.make();assert.deepEqual(reads,[])
  assert.doesNotMatch(JSON.stringify(p),/SYN_ACTIVE|SYN_CONFIGDRIVE|SYN_VERSION|configDrive/i)
  const {batchId}=r.fleet.batchConfirm(consent(p),'operator-A')
  await until(()=>r.executions().length===1);r.finish(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  assert.ok(reads.length>0,'Controller.state presentation reads are an existing acknowledged boundary')
  assert.deepEqual(writes,[]);assert.deepEqual([get('configDrive'),get('configDriveVersions')],before)
  assert.equal(r.executions()[0].payload.configDriveSelection,undefined)
})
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

