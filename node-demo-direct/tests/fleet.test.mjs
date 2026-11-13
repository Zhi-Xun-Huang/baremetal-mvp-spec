import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {request as httpRequest} from 'node:http'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'
import {SshBridge} from '../server/bridge.mjs'
import {Fleet} from '../server/fleet.mjs'
import {createApi} from '../server/server.mjs'
import {pilot} from '../server/pilot-config.mjs'

const identity=()=>({displayName:'Synthetic replacement',nodeName:'synthetic-new',bmcAddress:'https://192.168.100.243',redfishSystemId:'/redfish/v1/Systems/1',mac:'02:11:22:33:44:55',ip:'192.168.100.30',verifyCa:true})
function rig(t,handler){
  const folder=mkdtempSync(join(tmpdir(),'aidc-fleet-test-')),store=new Store(join(folder,'demo.sqlite')),calls=[]
  const states=new Map()
  const factory=profile=>new SshBridge({profile,transport:async(action,payload)=>{
    calls.push({action,payload,node:profile.nodeUuid})
    if(handler){const result=await handler(action,payload,profile);if(result)return result}
    if(action==='enroll-node'||action==='resolve-enrollment')return {ok:true,registered:true,nodeUuid:payload.identity.nodeUuid,nodeName:payload.identity.nodeName,mac:payload.identity.mac}
    const snapshot={node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:states.get(profile.nodeUuid)??'enroll',power_state:'power off',maintenance:false,last_error:null},vifs:[],checkedAt:new Date().toISOString()}
    if(action==='snapshot')return {ok:true,snapshot,writesStarted:false}
    if(action==='prepare'){states.set(profile.nodeUuid,'manageable');snapshot.node.provision_state='manageable';return {ok:true,result:{snapshot}}}
    if(action==='inspect')return {ok:true,result:{snapshot,inventory:{report:{node_uuid:profile.nodeUuid,run_id:randomUUID(),captured_at:new Date().toISOString(),system:{manufacturer:'Synthetic',product_name:'NEW',serial_number:'NEW-SERIAL'},cpu:{model_name:'NEW-CPU',count:32},memory:{total_bytes:64*1024**3},gpus:{status:'partial',devices:[]},disks:{devices:Array.from({length:3},(_,i)=>({wwn:'SYN-'+i,serial:'NEW-'+i,model:'NEW-DISK',size_bytes:1000}))}},report_sha256:'SYN'}}}
    return {ok:false,writesStarted:false,reason:'SYN_UNSUPPORTED'}
  }})
  const legacy=new Controller({store,bridge:factory(pilot),hardwareEnabled:true})
  const fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory:factory})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  return {fleet,store,calls,folder,legacy}
}
async function register(fleet,input=identity()){
  const plan=fleet.planEnrollment(input)
  const result=await fleet.executeEnrollment({planId:plan.id,input:{...input,bmcUsername:'synthetic-user',bmcPassword:'SECRET-NEVER-STORE'},confirmation:plan.confirmation})
  assert.equal(result.status,'registered');return result.nodeId
}
test('registration isolates DB, plans and fresh arbitrary-count inventory, storing no credentials or old hardware',async t=>{
  const {fleet,store,calls}=rig(t),old=fleet.state().machine.id,nodeId=await register(fleet)
  assert.notEqual(old,nodeId);assert.equal(fleet.state(nodeId).machine.disks.length,0)
  assert.equal(fleet.state(nodeId).machine.cpu,'待盤點');assert.equal(fleet.state(nodeId).evidence.length,0)
  assert.equal(fleet.state().assets.length,2);assert.equal(fleet.state().machine.id,old)
  assert.equal(calls.filter(c=>!['enroll-node'].includes(c.action)).length,0)
  const all=JSON.stringify(store.db.prepare('SELECT value FROM kv').all())
  assert.ok(!all.includes('SECRET-NEVER-STORE'));assert.ok(!all.includes('synthetic-user'))
  const target=fleet.forNode(nodeId)
  for(const action of ['prepare','inspect','inspect']){
    const plan=await target.prepare(action)
    assert.equal(plan.nodeUuid,nodeId)
    await target.execute({planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,overwriteDisks:plan.destructive,idempotencyKey:randomUUID()})
    for(let i=0;i<20&&fleet.controllers.get(nodeId).store.unresolved();i++)await new Promise(resolve=>setTimeout(resolve,5))
  }
  const result=fleet.state(nodeId)
  assert.equal(result.machine.disks.length,3);assert.equal(result.machine.cpu,'NEW-CPU')
  assert.ok(result.machine.disks.every(d=>d.serial.startsWith('NEW-')))
  assert.ok(result.stages.filter(s=>['erase','ready','deploy','recycle'].includes(s.id)).every(s=>!s.enabled))
  await assert.rejects(target.prepare('erase',undefined,'direct'),/尚未核定/)
  assert.equal(fleet.state().machine.id,old);assert.equal(fleet.state().jobs.length,0)
  assert.equal(fleet.controllers.get(nodeId).configDriveVersion().id,'unconfigured')
})
test('unknown registration is retained and resolves the same UUID read-only without another create',async t=>{
  let create=0
  const {fleet,store}=rig(t,(action)=>{if(action==='enroll-node'){create++;throw new Error('SECRET-NEVER-STORE')}})
  const input=identity(),plan=fleet.planEnrollment(input)
  const r=await fleet.executeEnrollment({planId:plan.id,input:{...input,bmcUsername:'u',bmcPassword:'p'},confirmation:plan.confirmation})
  assert.equal(r.status,'unknown');assert.ok(!JSON.stringify(r).includes('SECRET'))
  assert.throws(()=>fleet.planEnrollment(input),/結果未知/)
  assert.equal((await fleet.resolveEnrollment(plan.id)).status,'registered');assert.equal(create,1)
  assert.equal(store.get('registeredNodes')[0].profile.nodeUuid,plan.nodeUuid)
})
test('unknown node never falls back to pilot; cross-node plans cannot execute',async t=>{
  const {fleet}=rig(t),nodeId=await register(fleet)
  assert.throws(()=>fleet.forNode(randomUUID()),/找不到指定節點/)
  const p=await fleet.forNode(nodeId).prepare('prepare')
  await assert.rejects(fleet.forNode(pilot.nodeUuid).execute({planId:p.id,confirmation:p.confirmation,exclusiveWindow:true,overwriteDisks:true,idempotencyKey:randomUUID()}),/不存在|已使用/)
})
test('new enroll preparation retry is offered only after a fresh idle observation',async t=>{
  const {fleet}=rig(t),nodeId=await register(fleet),target=fleet.forNode(nodeId),c=fleet.controllers.get(nodeId)
  const p=await target.prepare('prepare'),jobId=randomUUID()
  c.store.begin({id:jobId,action:'prepare',title:p.title,planId:p.id,idem:randomUUID()})
  c.store.status(jobId,'failed','SYN_MANAGE_FAILED')
  let stage=fleet.state(nodeId).stages.find(s=>s.id==='prepare')
  assert.equal(stage.enabled,true);assert.equal(stage.retryOf,jobId)
  const snapshot=c.store.get('snapshot');snapshot.node.target_provision_state='manageable';c.store.set('snapshot',snapshot)
  stage=fleet.state(nodeId).stages.find(s=>s.id==='prepare');assert.equal(stage.enabled,false)
})

test('new node can retry a second failed inspection without inheriting legacy network restoration',async t=>{
  const {fleet}=rig(t),id=await register(fleet),c=fleet.controllers.get(id),target=fleet.forNode(id)
  for(const action of ['prepare','inspect']){
    const p=await target.prepare(action)
    await target.execute({planId:p.id,confirmation:p.confirmation,exclusiveWindow:true,overwriteDisks:p.destructive,idempotencyKey:randomUUID()})
    for(let i=0;i<30&&c.store.unresolved();i++)await new Promise(resolve=>setTimeout(resolve,5))
  }
  const p=await target.prepare('inspect'),jobId=randomUUID()
  c.store.begin({id:jobId,action:'inspect',title:p.title,planId:p.id,idem:randomUUID()});c.store.status(jobId,'unknown','SYN_INSPECT_FAILED')
  const snapshot=c.store.get('snapshot');snapshot.node.provision_state='clean failed';snapshot.node.maintenance=true;c.store.set('snapshot',snapshot)
  const stage=fleet.state(id).stages.find(s=>s.id==='inspect')
  assert.equal(stage.enabled,true);assert.equal(stage.retryOf,jobId);assert.equal(stage.refreshInventory,false)
  snapshot.node.reservation='SYN-BUSY';c.store.set('snapshot',snapshot)
  assert.equal(fleet.state(id).stages.find(s=>s.id==='inspect').enabled,false)
})
test('old removal keeps exact archived identity, requires confirmation and only explicit delete',async t=>{
  const {fleet,calls}=rig(t,(action,payload)=>{
    if(action==='old-node-preview')return {ok:true,oldNode:{...payload.oldNode,eligible:true,snapshotDigest:'a'.repeat(64)}}
    if(action==='remove-old-node')return {ok:true,deleted:true,writesStarted:true}
  })
  const p=await fleet.prepareOldRemoval()
  assert.notEqual(p.nodeUuid,pilot.nodeUuid);assert.equal(p.nodeName,'aidchulk03')
  await assert.rejects(fleet.removeOldRecord({planId:p.id,confirmation:'wrong'}))
  assert.equal(calls.filter(c=>c.action==='remove-old-node').length,0)
  assert.equal((await fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation})).deleted,true)
  assert.equal(calls.filter(c=>c.action==='remove-old-node').length,1)
  await assert.rejects(fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation}))
})
test('old deletion proven no-write failure releases only its pending lock; unknown keeps it',async t=>{
  for(const writesStarted of [false,true]){
    const {fleet,store}=rig(t,(action,payload)=>{
      if(action==='old-node-preview')return {ok:true,oldNode:{...payload.oldNode,eligible:true,snapshotDigest:'a'.repeat(64)}}
      if(action==='remove-old-node')return {ok:false,deleted:false,writesStarted,reason:'SYN_DRIFT'}
    })
    const p=await fleet.prepareOldRemoval()
    if(writesStarted){await assert.rejects(fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation}));assert.equal(store.get('oldRemovalPending'),p.id)}
    else {const r=await fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation});assert.equal(r.canPrepareAgain,true);assert.equal(store.get('oldRemovalPending'),null);assert.ok((await fleet.prepareOldRemoval()).id)}
  }
})
test('HTTP explicit node header isolates state and LAN cannot transmit enrollment credentials',async t=>{
  const {fleet}=rig(t),id=await register(fleet),api=createApi(fleet,{port:5297,lanHosts:['192.168.100.29']})
  await new Promise(resolve=>api.listen(5297,'127.0.0.1',resolve))
  try{
    const base='http://127.0.0.1:5297/demo-api',boot=await(await fetch(base+'/bootstrap')).json()
    const state=await(await fetch(base+'/state',{headers:{'x-demo-node':id}})).json()
    assert.equal(state.machine.id,id);assert.equal(boot.state.machine.id,pilot.nodeUuid)
    assert.equal((await fetch(base+'/state',{headers:{'x-demo-node':randomUUID()}})).status,409)
    const headers={'content-type':'application/json','x-demo-csrf':boot.csrf,host:'192.168.100.29:5373',origin:'http://192.168.100.29:5373'}
    const status=await new Promise((ok,fail)=>{const req=httpRequest({hostname:'127.0.0.1',port:5297,path:'/demo-api/onboarding/execute',method:'POST',headers},res=>{res.resume();res.on('end',()=>ok(res.statusCode))});req.on('error',fail);req.end(JSON.stringify({input:{bmcPassword:'SECRET'}}))})
    assert.equal(status,403)
  }finally{api.closeAllConnections();await new Promise(resolve=>api.close(resolve))}
})
test('stage 9 on a new machine deletes the record in the same job and archives its card',async t=>{
  let removed=false
  const {fleet,calls}=rig(t,async(action,payload,profile)=>{
    if(action==='snapshot'&&removed)return {ok:false,writesStarted:false,reason:'NODE_NOT_FOUND'}
    if(action==='decommission'){removed=true;return {ok:true,result:{decommissioned:true,deleted:true,deletedPorts:[],leftoverPorts:[]},writesStarted:true,outcome:'done',jobStatus:'completed'}}
  })
  const nodeId=await register(fleet)
  const target=fleet.forNode(nodeId)
  const prepared=await target.prepare('prepare')
  await target.execute({planId:prepared.id,confirmation:prepared.confirmation,exclusiveWindow:true,overwriteDisks:prepared.destructive,idempotencyKey:randomUUID()})
  for(let i=0;i<20&&fleet.controllers.get(nodeId).store.unresolved();i++)await new Promise(resolve=>setTimeout(resolve,5))
  const plan=await target.prepare('decommission')
  assert.ok(plan.destructive && plan.effects.some(e=>e.includes('刪除 Ironic 節點紀錄')))
  await target.execute({planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,overwriteDisks:true,idempotencyKey:randomUUID()})
  for(let i=0;i<40&&fleet.controllers.has(nodeId);i++)await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal(fleet.controllers.has(nodeId),false)
  assert.ok(fleet.store.get('registeredNodes').find(r=>r.profile.nodeUuid===nodeId).deletedAt)
  assert.ok(!fleet.state().assets.some(a=>a.machine.id===nodeId))
  assert.equal(calls.filter(c=>c.action==='decommission').length,1)
  assert.equal(calls.filter(c=>c.action==='remove-old-node').length,0)
})
