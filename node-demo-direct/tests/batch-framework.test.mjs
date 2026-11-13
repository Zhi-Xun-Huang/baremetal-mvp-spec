import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBatchPlan } from '../server/batch-plan.mjs'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { BatchRecovery } from '../server/batch-recovery.mjs'
import { batchDigest, parseBatchPlan } from '../server/batch-plan.mjs'
import { createBatchActionRegistry, defaultBatchActions } from '../server/batch-actions.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'

const fixedUuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
function goldenFixture() {
  const nodeUuid=fixedUuid(1), imageId=fixedUuid(2), captured='2026-01-01T00:00:00.000Z'
  const image={id:imageId,name:'synthetic-os',sha512:'a'.repeat(128)}
  const profile={nodeUuid,nodeName:'node-a',ip:'10.0.0.11',mac:'02:00:00:00:00:01',disks:[{wwn:'eui.synthetic',serial:'SYN-A',size_bytes:1e12}]}
  const values={catalog:{images:[image]},inventory:{report:{node_uuid:nodeUuid,run_id:fixedUuid(3),captured_at:captured}},snapshot:{checkedAt:captured,node:{uuid:nodeUuid,name:'node-a',provision_state:'available',power_state:'power off'},vifs:[{ID:fixedUuid(4)}]},storageReceipt:{target:{kind:'disk',memberWwns:['eui.synthetic']}}}
  const store={get:key=>values[key],cycleNumber:()=>1}
  const input={imageId,template:'#cloud-config\nusers: []\n',members:[{nodeUuid,storageTarget:{kind:'disk',memberWwns:['eui.synthetic']}}]}
  const fleet={controllers:new Map([[nodeUuid,{profile,store}]]),batchPreflight:()=>({eligible:true,nodes:[{nodeUuid,eligible:true,storageMode:'direct',storageTargets:[input.members[0].storageTarget],warnings:[]}]})}
  const options={id:fixedUuid(5),now:Date.parse(captured),ipaBaseline:{kernel:fixedUuid(6),ramdisk:fixedUuid(7)}}
  return {input,fleet,options}
}
export function goldenPlan() { const {input,fleet,options}=goldenFixture(); return createBatchPlan(input,'operator-A',fleet,options) }

const gate = () => { let resolve; const promise=new Promise(r=>{resolve=r});return {promise,resolve} }
async function until(fn) {
  for(let n=0;n<300;n++){if(fn())return;await new Promise(resolve=>setTimeout(resolve,5))}
  assert.fail('Synthetic framework state did not settle')
}
const confirm = plan => ({planId:plan.id,digest:plan.digest,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
const code = (fn, expected) => assert.throws(fn,e=>e.code===expected)

// This adapter exists only in this test module. Its parser accepts no image,
// template, naming, disk selection or ConfigDrive. Production only has deploy.
function syntheticAdapter(events, behavior) {
  return {
    id:'synthetic',planAction:'batch_synthetic',jobAction:'synthetic_step',
    consent:['exclusiveWindow'],privateFields:['syntheticPrivate'],executeFlags:{exclusiveWindow:true},
    parse(input) {
      assert.ok(Object.keys(input).every(k=>['members','concurrency'].includes(k)))
      return input
    },
    preflight(input) { return {eligible:true,nodes:input.nodeUuids.map(nodeUuid=>({nodeUuid,eligible:true,reasons:[],warnings:[]}))} },
    capture(request,fleet) {
      return {eligible:true,nodes:[],concurrency:request.concurrency,
        members:request.members.map(m=>({nodeUuid:m.nodeUuid,nodeName:fleet.controllers.get(m.nodeUuid).profile.nodeName,cycleNumber:1,proof:'synthetic-proof'})),
        syntheticPrivate:{value:'synthetic-private-not-public'}}
    },
    confirmation:frozen=>'SYNTHETIC '+frozen.members.length,
    async prepare(ctx) {
      events.push({kind:'adapter-prepare',node:ctx.frozen.nodeUuid})
      await behavior.prepareGate?.promise
      if(behavior.prepareThrows)throw new Error('synthetic prepare failure')
      return ctx.controller.prepare('synthetic_step')
    },
    verify({frozen,child,controller,fleet}) {
      const member=fleet.batchDatabase().recoveryMembers(fleet.dispatcher.batchId).find(m=>m.node_uuid===frozen.nodeUuid)
      assert.equal(member.child_plan_id,child.id,'framework must persist child before adapter comparison')
      const saved=controller.store.getPlan(child.id)
      assert.equal(saved.action,'synthetic_step');assert.equal(saved.proof,frozen.proof)
      events.push({kind:'adapter-verify',node:frozen.nodeUuid})
      behavior.afterVerify?.()
    },
    matchesChild(frozen,child,job) {
      return !!child && child.action==='synthetic_step' && child.nodeUuid===frozen.nodeUuid
        && child.cycleNumber===frozen.cycleNumber && job.cycle_number===frozen.cycleNumber && child.proof===frozen.proof
    },
    failureOutcome(_controller,job) { return {code:'SYNTHETIC_FAILED',unsafe:behavior.unsafe!==false} },
    memberMessage:status=>status==='succeeded'?'Synthetic action complete':null,
    batchFields:()=>({}),
  }
}

function frameworkRig(t,{count=3,concurrency=1}={}) {
  const folder=mkdtempSync(join(tmpdir(),'aidc-framework-')),events=[],behavior={},gates=new Map(),resumes=new Map()
  const adapter=syntheticAdapter(events,behavior),actions=createBatchActionRegistry([deployBatchAction,adapter])
  const profiles=Array.from({length:count},(_,i)=>({nodeUuid:randomUUID(),nodeName:'node-'+String.fromCharCode(65+i)}))
  let fleet
  function open() {
    const root=new Store(join(folder,'fleet.sqlite')),f=Object.create(Fleet.prototype)
    Object.assign(f,{store:root,controllers:new Map(),executingNodes:new Set(),hardwareEnabled:true,batchDeployEnabled:true,batchDispatchEnabled:true,batchActionRegistry:actions,administrativePending:()=>false})
    for(const profile of profiles) {
      const store=new Store(join(folder,profile.nodeUuid+'.sqlite'))
      const c={profile,store,connected:true,shutdown(){},
        async refresh(){events.push({kind:'refresh',node:profile.nodeUuid})},
        async refreshImages(){assert.fail('generic action must not read deployment catalog')},
        saveConfigDrive(){assert.fail('generic action must not save ConfigDrive')},
        configDriveVersions(){assert.fail('generic action must not inspect ConfigDrive')},
        async prepare(action) {
          assert.equal(action,'synthetic_step')
          const plan={id:randomUUID(),action,nodeUuid:profile.nodeUuid,cycleNumber:1,proof:'synthetic-proof',confirmation:'SYNTHETIC CHILD'}
          store.plan(plan);return plan
        },
        async execute(input) {
          events.push({kind:'execute',node:profile.nodeUuid,input})
          const member=f.batchDatabase().recoveryMembers(f.dispatcher.batchId).find(m=>m.node_uuid===profile.nodeUuid)
          assert.equal(member.child_plan_id,input.planId)
          if(behavior.throwBeforeCommit)throw new Error('synthetic transport uncertain')
          const jobId=randomUUID()
          store.begin({id:jobId,planId:input.planId,action:'synthetic_step',title:'Synthetic',idem:input.idempotencyKey})
          store.status(jobId,'running')
          if(behavior.throwAfterCommit)throw new Error('synthetic reply lost')
          gates.get(profile.nodeUuid).promise.then(status=>{if(!store.closed)store.status(jobId,status)})
          return {jobId}
        },
        async resumeJob(jobId) { events.push({kind:'resume',node:profile.nodeUuid});const status=resumes.get(profile.nodeUuid);if(status)store.status(jobId,status) },
      }
      if(!gates.has(profile.nodeUuid))gates.set(profile.nodeUuid,gate())
      f.controllers.set(profile.nodeUuid,c)
    }
    f.batchDatabase().recover(f.controllers)
    f.dispatcher=new BatchDispatcher(f,{pollMs:5})
    return f
  }
  function close(f) {f.dispatcher.stop();f.recovery?.stop();f.batchStore.close();for(const c of f.controllers.values())c.store.close();f.store.close()}
  fleet=open()
  t.after(()=>close(fleet))
  const input={members:profiles.map(p=>({nodeUuid:p.nodeUuid})),concurrency}
  const make=()=>fleet.batchPlan(input,'operator-A','synthetic').plan
  const r={events,behavior,gates,profiles,input,actions,adapter,resumes,make,
    get fleet(){return fleet},
    get db(){return fleet.batchDatabase()},
    start(plan=make()){const value=confirm(plan);const {batchId}=fleet.batchConfirm(value,'operator-A');return {plan,value,batchId}},
    done(index,status='completed'){gates.get(profiles[index].nodeUuid).resolve(status)},
    restart(){assert.equal(fleet.dispatcher.tasks.size,0);close(fleet);fleet=open();return fleet},
    calls:kind=>events.filter(e=>e.kind===kind),
  }
  return r
}

test('deployment digest golden was captured before extraction and old batch_deploy rows remain readable',t=>{
  const {plan,privatePlan}=goldenPlan()
  assert.equal(plan.digest,'8ee700d3de5cc77ff0774a73682b040457c575e09acb99161c839d19611c8e7b')
  assert.deepEqual(Object.keys(plan).sort(),['id','action','createdBy','createdAt','expiresAt','confirmation','image','ipaBaseline','concurrency','templateSha256','members','digest'].sort())
  const {fleet,input,options}=goldenFixture(),root=new Store(':memory:'),db=new BatchStore(root)
  t.after(()=>{db.close();root.close()})
  db.save(privatePlan)
  const {batchId}=db.confirm({...confirm(plan),overwriteDisks:true},'operator-A',fleet,options)
  assert.equal(db.get(batchId).image.id,input.imageId)
  assert.equal(db.list()[0].digest,plan.digest)
  assert.equal(db.plan(plan.id).plan.action,'batch_deploy')
})

test('synthetic plan-confirm-dispatch-complete never uses deployment fields or methods',async t=>{
  const r=frameworkRig(t,{count:1}),preflight=r.fleet.batchPreflight({nodeUuids:r.profiles.map(p=>p.nodeUuid)},'synthetic')
  assert.equal(preflight.eligible,true)
  const {plan,batchId}=r.start()
  assert.equal(plan.action,'batch_synthetic');assert.equal(plan.image,undefined);assert.equal(plan.configDrives,undefined);assert.equal(plan.syntheticPrivate,undefined)
  await until(()=>r.calls('execute').length===1)
  const request=r.calls('execute')[0].input
  assert.equal(request.overwriteDisks,undefined);assert.equal(request.exclusiveWindow,true)
  assert.ok(!JSON.stringify(request).includes('synthetic-private'))
  assert.deepEqual(r.events.slice(0,4).map(e=>e.kind),['refresh','adapter-prepare','adapter-verify','execute'])
  r.done(0);await until(()=>r.fleet.batchGet(batchId).status==='completed')
  assert.equal(r.fleet.batchGet(batchId).members[0].message,'Synthetic action complete')
  assert.equal(r.fleet.batchBlocker(),null)
  assert.equal(defaultBatchActions.byId('synthetic'),undefined)
})

for(const concurrency of [1,2,4])test(`generic concurrency ${concurrency} holds slots until job terminal`,async t=>{
  const r=frameworkRig(t,{count:5,concurrency}),{batchId}=r.start()
  await until(()=>r.calls('execute').length===concurrency)
  assert.equal(r.fleet.batchGet(batchId).counts.running,concurrency)
  for(let i=0;i<5;i++) {
    if(i>=concurrency)await until(()=>r.calls('execute').length>i)
    const b=r.fleet.batchGet(batchId);assert.ok(b.counts.admitting+b.counts.running<=concurrency)
    r.done(i)
  }
  await until(()=>r.fleet.batchGet(batchId).status==='completed')
  assert.equal(r.calls('execute').length,5)
})

for(const unsafe of [true,false])test(`adapter failure unsafe=${unsafe} governs further admission`,async t=>{
  const r=frameworkRig(t,{count:2}),{batchId}=r.start();r.behavior.unsafe=unsafe
  await until(()=>r.calls('execute').length===1);r.done(0,'failed')
  if(unsafe) {
    await until(()=>r.fleet.batchGet(batchId).status==='needs_reconciliation')
    assert.equal(r.calls('execute').length,1);assert.equal(r.fleet.batchGet(batchId).members[1].status,'pending')
  }else {
    await until(()=>r.calls('execute').length===2);r.done(1)
    await until(()=>r.fleet.batchGet(batchId).status==='partial')
  }
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'SYNTHETIC_FAILED')
})

test('prepare error blocks and releases reservation without executing',async t=>{
  const r=frameworkRig(t,{count:1});r.behavior.prepareThrows=true
  const {batchId}=r.start();await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].status,'blocked')
  assert.equal(r.db.recoveryMembers(batchId)[0].reserved,0);assert.equal(r.calls('execute').length,0)
})

for(const committed of [false,true])test(`execute exception committed=${committed} follows the durable job record`,async t=>{
  const r=frameworkRig(t,{count:1});r.behavior[committed?'throwAfterCommit':'throwBeforeCommit']=true
  const {batchId}=r.start()
  await until(()=>r.fleet.batchGet(batchId).members[0].status===(committed?'running':'blocked'))
  assert.equal(r.calls('execute').length,1)
  if(committed){const m=r.db.recoveryMembers(batchId)[0],c=r.fleet.controllers.get(m.node_uuid);assert.equal(c.store.byIdempotency(m.child_idem).id,m.job_id);c.store.status(m.job_id,'completed');await until(()=>r.fleet.batchGet(batchId).status==='completed')}
  else assert.equal(r.db.recoveryMembers(batchId)[0].reserved,0)
})

test('shared consent rejects missing required and extra listed or unlisted flags',t=>{
  const r=frameworkRig(t,{count:1}),plan=r.make(),valid=confirm(plan)
  for(const input of [{...valid,exclusiveWindow:false},{...valid,exclusiveWindow:undefined},{...valid,overwriteDisks:true},{...valid,extraConsent:true}]) {
    code(()=>r.fleet.batchConfirm(input,'operator-A'),'BATCH_CONSENT_REQUIRED')
  }
  assert.equal(r.db.plan(plan.id).consumed,false)
  assert.ok(r.fleet.batchConfirm(valid,'operator-A',{deploy:false,dispatch:false}).batchId)
})

for(const mode of ['completed','failed','not-started','mismatch'])test(`durable restart and recovery of generic ${mode} never resubmits`,async t=>{
  const r=frameworkRig(t,{count:1}),plan=r.make(),{batchId}=r.fleet.batchConfirm(confirm(plan),'operator-A',{deploy:false,dispatch:false})
  r.db.start(batchId);const member=r.db.claim(batchId)
  if(mode!=='not-started') {
    const c=r.fleet.controllers.get(member.node_uuid),child=await c.prepare('synthetic_step'),jobId=randomUUID()
    r.db.childPlan(member.id,child.id)
    c.store.begin({id:jobId,planId:child.id,action:'synthetic_step',title:'Synthetic',idem:member.child_idem});c.store.status(jobId,'running');r.db.running(member.id,jobId)
    if(mode==='mismatch'){const altered={...c.store.getPlan(child.id),proof:'different'};c.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(altered),child.id)}
  }
  r.restart();assert.equal(r.fleet.batchGet(batchId).status,'paused_restart')
  if(mode==='completed'||mode==='failed')r.resumes.set(r.profiles[0].nodeUuid,mode)
  const result=await r.fleet.batchReconcile(batchId)
  assert.equal(result.members[0].status,{completed:'succeeded',failed:'failed','not-started':'blocked',mismatch:'unknown'}[mode])
  assert.equal(r.calls('execute').length,0)
  if(mode==='mismatch'){assert.ok(r.fleet.batchBlocker());assert.equal(r.calls('resume').length,0)}
})

test('unknown action allows reads but rejects confirmation, replay, dispatch and recovery without adopting jobs',async t=>{
  const r=frameworkRig(t,{count:1}),plan=r.make(),value=confirm(plan)
  const corrupt=()=>{const p=r.db.plan(plan.id).plan;p.action='batch_unregistered';r.db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(p),plan.id)}
  corrupt();code(()=>r.fleet.batchConfirm(value,'operator-A'),'BATCH_ACTION_UNKNOWN')
  // Restore once only to create a historically valid persisted batch.
  const saved=r.db.plan(plan.id).plan;saved.action='batch_synthetic';r.db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved),plan.id)
  const {batchId}=r.fleet.batchConfirm(value,'operator-A',{deploy:false,dispatch:false})
  corrupt();assert.equal(r.fleet.batchGet(batchId).status,'confirmed');assert.equal(r.fleet.batchList().batches.length,1)
  code(()=>r.fleet.batchConfirm(value,'operator-A'),'BATCH_ACTION_UNKNOWN')
  code(()=>r.fleet.batchDispatcher().start(batchId),'BATCH_ACTION_UNKNOWN')
  r.db.start(batchId);r.db.claim(batchId)
  r.fleet.dispatcher.batchId=batchId
  code(()=>r.fleet.dispatcher.tick(),'BATCH_ACTION_UNKNOWN')
  assert.equal(r.fleet.batchGet(batchId).members[0].status,'unknown')
  assert.equal(r.fleet.batchGet(batchId).stopReason,'BATCH_ACTION_UNKNOWN')
  code(()=>r.fleet.batchReconcile(batchId),'BATCH_ACTION_UNKNOWN')
  assert.equal(r.fleet.batchGet(batchId).members[0].status,'unknown');assert.equal(r.calls('execute').length,0);assert.equal(r.calls('resume').length,0)
})

test('shared bounds and duplicate checks run before adapter parser',t=>{
  const r=frameworkRig(t,{count:1}),member=r.input.members[0]
  for(const input of [{members:[]},{members:[member,member]},{members:[{nodeUuid:'not-a-uuid'}]},{members:Array.from({length:9},()=>({nodeUuid:randomUUID()}))},{members:[member],concurrency:5},{members:[member],concurrency:0}]) {
    code(()=>r.fleet.batchPlan(input,'operator-A','synthetic'),'BATCH_INPUT_INVALID')
  }
})

test('framework checks connection and both deadline boundaries before execute',async t=>{
  const r=frameworkRig(t,{count:1}),c=r.fleet.controllers.get(r.profiles[0].nodeUuid)
  c.connected=false;const first=r.start()
  await until(()=>r.fleet.batchGet(first.batchId).status==='partial')
  assert.equal(r.fleet.batchGet(first.batchId).members[0].resultCode,'BATCH_LIVE_READ_FAILED');assert.equal(r.calls('adapter-prepare').length,0)
  c.connected=true
  const second=r.make();r.behavior.afterVerify=()=>{r.fleet.dispatcher.now=()=>Date.now()+3*60*60_000}
  const {batchId}=r.start(second);await until(()=>r.fleet.batchGet(batchId).status==='partial')
  assert.equal(r.fleet.batchGet(batchId).members[0].resultCode,'BATCH_DISPATCH_EXPIRED');assert.equal(r.calls('execute').length,0)
})

test('private adapter capture drift is not included in digest but prevents confirmation',t=>{
  const r=frameworkRig(t,{count:1}),plan=r.make(),saved=r.db.plan(plan.id).plan
  saved.syntheticPrivate.value='tampered'
  r.db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved),plan.id)
  code(()=>r.fleet.batchConfirm(confirm(plan),'operator-A'),'BATCH_PLAN_DRIFT')
})

test('registry cannot replace framework execute identifiers via consent flags',()=>{
  const adapter=syntheticAdapter([],{} )
  for(const executeFlags of [{planId:'different'},{confirmation:'different'},{idempotencyKey:'different'},{exclusiveWindow:false}]) {
    assert.throws(()=>createBatchActionRegistry([{...adapter,executeFlags}]),/Invalid batch action/)
  }
  assert.throws(()=>createBatchActionRegistry([{...adapter,consent:['idempotencyKey']}]),/Invalid batch action/)
})

test('adapter parsing and capture cannot change membership, concurrency or the plan action',t=>{
  const r=frameworkRig(t,{count:1})
  const apply=patch=>{r.fleet.batchActionRegistry=createBatchActionRegistry([{...r.adapter,...patch}])}
  apply({parse:input=>({...input,concurrency:4})})
  code(()=>r.fleet.batchPlan(r.input,'operator-A','synthetic'),'BATCH_INPUT_INVALID')
  apply({parse:input=>{input.concurrency=4;return input}})
  code(()=>r.fleet.batchPlan(r.input,'operator-A','synthetic'),'BATCH_INPUT_INVALID')
  apply({capture:(...args)=>({...r.adapter.capture(...args),action:'batch_deploy'})})
  code(()=>r.fleet.batchPlan(r.input,'operator-A','synthetic'),'BATCH_CAPTURE_INVALID')
})

test('generic unknown transfers through close with its real node fence unchanged',async t=>{
  const r=frameworkRig(t,{count:2}),plan=r.make()
  const {batchId}=r.fleet.batchConfirm(confirm(plan),'operator-A',{deploy:false,dispatch:false})
  r.db.start(batchId);const member=r.db.claim(batchId),c=r.fleet.controllers.get(member.node_uuid)
  const child=await c.prepare('synthetic_step'),jobId=randomUUID()
  r.db.childPlan(member.id,child.id)
  c.store.begin({id:jobId,planId:child.id,action:'synthetic_step',title:'Synthetic',idem:member.child_idem});c.store.status(jobId,'unknown');r.db.running(member.id,jobId)
  r.db.recover(r.fleet.controllers)
  const reconciled=await r.fleet.batchReconcile(batchId)
  assert.equal(reconciled.members[0].status,'unknown')
  const jobs=c.store.jobs(),closed=r.fleet.batchClose(batchId,{acknowledgeUnknown:true,confirmation:'CLOSE 1'})
  assert.equal(closed.status,'closed_unresolved');assert.equal(r.fleet.batchBlocker(),null)
  assert.equal(c.store.unresolved().id,jobId);assert.deepEqual(c.store.jobs(),jobs)
  assert.deepEqual(closed.members.map(m=>m.status),['unknown','cancelled']);assert.equal(r.calls('execute').length,0)
})

test('batch ES-module dependency graph has no cycles',()=>{
  const visited=new Set(),visiting=new Set()
  const visit=name=>{
    assert.ok(!visiting.has(name),'ES module cycle at '+name)
    if(visited.has(name))return
    visiting.add(name)
    const source=readFileSync(new URL('../server/'+name,import.meta.url),'utf8')
    for(const [,dependency] of source.matchAll(/from ['"]\.\/(batch-[^'"]+\.mjs)['"]/g))visit(dependency)
    visiting.delete(name);visited.add(name)
  }
  for(const name of ['batch-plan.mjs','batch-preflight.mjs','batch-store.mjs','batch-dispatch.mjs','batch-recovery.mjs','batch-actions.mjs'])visit(name)
  assert.ok(visited.has('batch-deploy.mjs'));assert.ok(visited.has('batch-core.mjs'))
})

test('unknown action never adopts an already completed running child as success',async t=>{
  const r=frameworkRig(t,{count:1}),plan=r.make()
  const {batchId}=r.fleet.batchConfirm(confirm(plan),'operator-A',{deploy:false,dispatch:false})
  r.db.start(batchId);const member=r.db.claim(batchId),c=r.fleet.controllers.get(member.node_uuid)
  const child=await c.prepare('synthetic_step'),jobId=randomUUID()
  r.db.childPlan(member.id,child.id)
  c.store.begin({id:jobId,planId:child.id,action:'synthetic_step',title:'Synthetic',idem:member.child_idem});c.store.status(jobId,'completed');r.db.running(member.id,jobId)
  const saved=r.db.plan(plan.id).plan;saved.action='batch_unregistered'
  r.db.db.prepare('UPDATE batch_plans SET value=? WHERE id=?').run(JSON.stringify(saved),plan.id)
  r.fleet.dispatcher.batchId=batchId
  code(()=>r.fleet.dispatcher.tick(),'BATCH_ACTION_UNKNOWN')
  assert.equal(r.fleet.batchGet(batchId).members[0].status,'unknown')
  code(()=>r.fleet.batchReconcile(batchId),'BATCH_ACTION_UNKNOWN')
  assert.equal(r.fleet.batchGet(batchId).counts.succeeded,0);assert.ok(r.fleet.batchBlocker())
})
