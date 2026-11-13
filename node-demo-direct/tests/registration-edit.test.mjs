import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'
import {SshBridge} from '../server/bridge.mjs'
import {Fleet} from '../server/fleet.mjs'
import {pilot} from '../server/pilot-config.mjs'
import {createApi} from '../server/server.mjs'

function identity(index=1){return {displayName:'Synthetic '+index,nodeName:'synthetic-edit-'+index,bmcAddress:'https://192.168.100.'+(100+index),redfishSystemId:'/redfish/v1/Systems/1',mac:'02:11:22:33:44:'+String(index).padStart(2,'0'),ip:'192.168.100.'+(20+index),verifyCa:true,bootInterface:'ipxe'}}
function rig(t,handler){
  const folder=mkdtempSync(join(tmpdir(),'aidc-registration-edit-')),store=new Store(join(folder,'demo.sqlite')),calls=[]
  const factory=profile=>new SshBridge({profile,transport:async(action,payload)=>{
    calls.push({action,payload,node:profile.nodeUuid,profile})
    const custom=await handler?.(action,payload,profile);if(custom!==undefined)return custom
    if(action==='snapshot')return {ok:true,writesStarted:false,snapshot:{node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'enroll',power_state:'power off',maintenance:false,last_error:null},vifs:[],checkedAt:new Date().toISOString()}}
    if(action==='registration-preview')return {ok:true,writesStarted:false,registration:{...payload.identity},snapshotDigest:'a'.repeat(64)}
    if(action==='registration-edit')return {ok:true,registered:true,writesStarted:true,nodeUuid:payload.identity.nodeUuid}
    if(action==='old-node-preview')return {ok:true,writesStarted:false,oldNode:{...payload.oldNode,eligible:true,snapshotDigest:'b'.repeat(64)}}
    if(action==='remove-old-node')return {ok:true,deleted:true,writesStarted:true}
    throw new Error('Unsupported synthetic action: '+action)
  }})
  const legacy=new Controller({store,bridge:factory(pilot),hardwareEnabled:true}),fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory:factory})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  function add(index=1){const nodeUuid=randomUUID();fleet.commitNode({nodeUuid,identity:identity(index)});return nodeUuid}
  return {fleet,store,calls,folder,add}
}
async function failedJob(fleet,id,status='failed'){
  const c=fleet.controllers.get(id),p=await c.prepare('prepare'),jobId=randomUUID()
  c.store.begin({id:jobId,action:'prepare',title:p.title,planId:p.id,idem:randomUUID()})
  c.store.event(jobId,'error','SYNTHETIC_ORIGINAL_EVIDENCE');c.store.status(jobId,status,'SYNTHETIC_MANAGE_FAILED')
  return jobId
}

for(const status of ['failed','unknown'])test('same-node '+status+' permits registration correction while retaining retry evidence and rejecting old plans',async t=>{
  const {fleet,store,add}=rig(t),id=add(),c=fleet.controllers.get(id),jobId=await failedJob(fleet,id,status)
  const oldPlan=await c.prepare('prepare'),oldHash=c.profileHash,oldBridge=c.bridge,jobsBefore=c.store.jobs()
  const input={...fleet.registration(id),displayName:'Corrected synthetic name',redfishSystemId:'/redfish/v1/Systems/corrected',verifyCa:false}
  const p=await fleet.prepareRegistrationEdit(id,input)
  const result=await fleet.executeRegistrationEdit(id,{planId:p.id,confirmation:p.confirmation,credentials:{bmcUsername:'EDIT_SECRET_USERNAME',bmcPassword:'EDIT_SECRET_PASSWORD'}})
  assert.deepEqual(result,{saved:true,nodeId:id})
  assert.equal(c.profile.redfishSystemId,input.redfishSystemId);assert.equal(c.profile.verifyCa,false)
  assert.notEqual(c.profileHash,oldHash);assert.notEqual(c.bridge,oldBridge)
  assert.equal(c.bridge.profile.redfishSystemId,input.redfishSystemId)
  assert.equal(c.baseMachine.name,input.displayName);assert.equal(c.connected,false)
  assert.deepEqual(c.store.jobs(),jobsBefore);assert.equal(c.store.getJob(jobId).status,status)
  assert.equal(c.store.getJob(jobId).retried_by,null)
  await assert.rejects(c.execute({planId:oldPlan.id,confirmation:oldPlan.confirmation,exclusiveWindow:true,overwriteDisks:true,idempotencyKey:randomUUID()}),/設定已變更/)
  const retry=await fleet.forNode(id).prepare('prepare');assert.equal(retry.retryOf,jobId)
  const all=JSON.stringify([store.db.prepare('SELECT value FROM kv').all(),c.store.db.prepare('SELECT value FROM kv').all()])
  assert.ok(!all.includes('EDIT_SECRET_USERNAME'));assert.ok(!all.includes('EDIT_SECRET_PASSWORD'))
  assert.equal(store.get('registeredNodes')[0].profile.redfishSystemId,input.redfishSystemId)
})

test('unknown work on another node prevents a registration correction',async t=>{
  const {fleet,add,calls}=rig(t),first=add(1),second=add(2)
  await failedJob(fleet,second,'unknown')
  await assert.rejects(fleet.prepareRegistrationEdit(first,{...fleet.registration(first),redfishSystemId:'/redfish/v1/Systems/corrected'}),/等待/)
  assert.equal(calls.filter(x=>x.action==='registration-preview').length,0)
})

test('uncertain registration update retains pending intent and resolves only by readback without another write',async t=>{
  let uncertain=true
  const {fleet,store,add,calls}=rig(t,(action)=>{if(action==='registration-edit'&&uncertain)throw new Error('SYNTHETIC_CONNECTION_LOST')})
  const id=add(),c=fleet.controllers.get(id),oldHash=c.profileHash
  const p=await fleet.prepareRegistrationEdit(id,{...fleet.registration(id),redfishSystemId:'/redfish/v1/Systems/corrected'})
  await assert.rejects(fleet.executeRegistrationEdit(id,{planId:p.id,confirmation:p.confirmation}),/CONNECTION_LOST/)
  assert.equal(store.get('registrationEditPending'),p.id);assert.equal(c.profileHash,oldHash)
  await assert.rejects(fleet.executeRegistrationEdit(id,{planId:p.id,confirmation:p.confirmation}),/等待/)
  assert.equal(calls.filter(x=>x.action==='registration-edit').length,1)
  uncertain=false
  assert.equal((await fleet.resolveRegistrationEdit(id)).saved,true)
  assert.equal(store.get('registrationEditPending'),null)
  assert.equal(c.profile.redfishSystemId,'/redfish/v1/Systems/corrected')
  assert.equal(calls.filter(x=>x.action==='registration-edit').length,1)
  assert.equal(calls.at(-1).action,'registration-preview')
})

test('selected-node removal targets its exact identity, removes the roster entry and retains historical DB',async t=>{
  const {fleet,store,add,calls,folder}=rig(t),id=add(1),other=add(2),c=fleet.controllers.get(id)
  const jobId=await failedJob(fleet,id)
  const original=c.store.jobs(),dbPath=join(folder,'nodes',id,'demo.sqlite')
  const p=await fleet.prepareNodeRemoval(id)
  assert.deepEqual(p.oldNode,{nodeUuid:id,nodeName:identity(1).nodeName,mac:identity(1).mac})
  assert.equal(p.selectedRemoval,true)
  assert.equal((await fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation})).deleted,true)
  const deletion=calls.find(x=>x.action==='remove-old-node')
  assert.deepEqual(deletion.payload.oldNode,p.oldNode)
  assert.equal(fleet.controllers.has(id),false);assert.equal(fleet.controllers.has(other),true)
  assert.ok(!fleet.state().assets.some(x=>x.machine.id===id));assert.ok(existsSync(dbPath))
  assert.ok(store.get('registeredNodes').find(x=>x.profile.nodeUuid===id).deletedAt)
  const history=new Store(dbPath,{recover:false})
  try {assert.deepEqual(history.jobs(),original);assert.equal(history.getJob(jobId).status,'failed')}finally{history.close()}
})

test('administrative HTTP routes retain selected-node fencing and do not accept a different delete target',async t=>{
  const {fleet,add}=rig(t),id=add(),api=createApi(fleet,{port:5296})
  await new Promise(resolve=>api.listen(5296,'127.0.0.1',resolve))
  try{
    const base='http://127.0.0.1:5296/demo-api',boot=await(await fetch(base+'/bootstrap')).json()
    const post=(path,body={},node=id)=>fetch(base+'/onboarding/'+path,{method:'POST',headers:{'content-type':'application/json','x-demo-csrf':boot.csrf,'x-demo-node':node},body:JSON.stringify(body)})
    const registration=await(await post('registration/read')).json()
    assert.equal(registration.nodeName,identity().nodeName)
    assert.ok(!JSON.stringify(registration).includes('Password'))
    const plan=await(await post('registration/prepare',{...registration,redfishSystemId:'/redfish/v1/Systems/fixed'})).json()
    assert.equal((await post('registration/execute',{planId:plan.id,confirmation:plan.confirmation},pilot.nodeUuid)).status,409)
    assert.equal((await post('registration/execute',{planId:plan.id,confirmation:plan.confirmation})).status,200)
    const removal=await(await post('machine/prepare')).json()
    assert.equal((await post('machine/execute',{planId:removal.id,confirmation:removal.confirmation},pilot.nodeUuid)).status,409)
    assert.equal((await post('machine/execute',{planId:removal.id,confirmation:removal.confirmation})).status,200)
    assert.equal((await post('registration/read')).status,409)
  }finally{api.closeAllConnections();await new Promise(resolve=>api.close(resolve))}
})

test('late update reconciliation cannot clear a newer pending edit or run twice concurrently',async t=>{
  let release,started
  const entered=new Promise(resolve=>{started=resolve}),delayed=new Promise(resolve=>{release=resolve})
  let hold=false
  const {fleet,store,add}=rig(t,async(action,payload)=>{
    if(action==='registration-edit')throw new Error('SYN_UNCERTAIN')
    if(action==='registration-preview'&&hold){started();await delayed;return {ok:true,registration:payload.identity,snapshotDigest:'a'.repeat(64)}}
  })
  const id=add(),p=await fleet.prepareRegistrationEdit(id,{...fleet.registration(id),redfishSystemId:'/redfish/v1/Systems/corrected'})
  await assert.rejects(fleet.executeRegistrationEdit(id,{planId:p.id,confirmation:p.confirmation}))
  hold=true;const resolving=fleet.resolveRegistrationEdit(id);await entered
  await assert.rejects(fleet.resolveRegistrationEdit(id),/沒有此機器/)
  const other=randomUUID();store.set('registrationEditPending',other);release()
  await assert.rejects(resolving,/已變更/);assert.equal(store.get('registrationEditPending'),other)
  assert.equal(fleet.controllers.get(id).profile.redfishSystemId,'/redfish/v1/Systems/1')
})

test('old removal query cannot clear another pending deletion',async t=>{
  const {fleet,store,add,calls}=rig(t),id=add(),p=await fleet.prepareNodeRemoval(id)
  p.used=true;store.set('oldRemovalPlan:'+p.id,p)
  const other=randomUUID();store.set('oldRemovalPending',other)
  const before=calls.length
  await assert.rejects(fleet.resolveOldRemoval({planId:p.id}),/其他移除/)
  assert.equal(calls.length,before);assert.equal(store.get('oldRemovalPending'),other)
})

test('registration editor loads corrected Ironic system ID without silently replacing the local profile',async t=>{
  const {fleet,add,calls}=rig(t,(action,payload)=>action==='registration-preview'?{ok:true,registration:{...payload.identity,redfishSystemId:'/redfish/v1/Systems/CLI-fixed',verifyCa:false},snapshotDigest:'a'.repeat(64)}:undefined)
  const id=add(),input=await fleet.readRegistration(id)
  assert.equal(input.redfishSystemId,'/redfish/v1/Systems/CLI-fixed');assert.equal(input.verifyCa,false)
  assert.equal(fleet.controllers.get(id).profile.redfishSystemId,'/redfish/v1/Systems/1')
  assert.equal(calls.filter(c=>c.action==='registration-edit').length,0)
})

test('the pilot node edits BMC connection settings, persists them across restart and keeps its fixed network and disks',async t=>{
  const {fleet,store,calls}=rig(t),c=fleet.legacy,disks=structuredClone(c.profile.disks)
  const current=fleet.registration(pilot.nodeUuid)
  assert.deepEqual([current.bmcAddress,current.redfishSystemId,current.bootInterface],['https://192.168.1.243','/redfish/v1/Systems/system','ipxe'])
  await assert.rejects(fleet.prepareRegistrationEdit(pilot.nodeUuid,{...current,mac:'02:11:22:33:44:99'}),/MAC 與 OS IP/)
  await assert.rejects(fleet.prepareRegistrationEdit(pilot.nodeUuid,{...current,ip:'192.168.2.99'}),/MAC 與 OS IP/)
  const input={...current,displayName:'aidchela01 主機',verifyCa:true}
  const p=await fleet.prepareRegistrationEdit(pilot.nodeUuid,input)
  assert.deepEqual(await fleet.executeRegistrationEdit(pilot.nodeUuid,{planId:p.id,confirmation:p.confirmation,credentials:{bmcUsername:'PILOT_SECRET_USER',bmcPassword:'PILOT_SECRET_PASSWORD'}}),{saved:true,nodeId:pilot.nodeUuid})
  assert.equal(calls.filter(x=>x.action==='registration-edit').length,1)
  assert.equal(c.profile.verifyCa,true);assert.equal(c.baseMachine.name,'aidchela01 主機');assert.deepEqual(c.profile.disks,disks)
  assert.equal(c.profile.mac,pilot.mac);assert.equal(c.profile.ip,pilot.ip);assert.equal(c.bridge.profile.verifyCa,true)
  assert.ok(!JSON.stringify(store.db.prepare('SELECT value FROM kv').all()).includes('PILOT_SECRET'))
  const hashBefore=c.profileHash
  // A restarted service applies the saved pilot settings again.
  const again=new Fleet({legacy:new Controller({store,bridge:new SshBridge({profile:pilot,transport:async()=>({ok:false})}),hardwareEnabled:true}),folder:mkdtempSync(join(tmpdir(),'aidc-pilot-')),hardwareEnabled:true})
  t.after(()=>{again.shutdown();again.closeChildren()})
  assert.equal(again.legacy.profile.verifyCa,true);assert.equal(again.legacy.baseMachine.name,'aidchela01 主機')
  assert.equal(again.registration(pilot.nodeUuid).displayName,'aidchela01 主機')
  assert.equal(again.legacy.profileHash,hashBefore)
})

test('the pilot cannot move its BMC identity while a storage configuration is in place',async t=>{
  const {fleet}=rig(t),c=fleet.legacy
  c.store.set('storageReceipt',{mode:'raid1'})
  await assert.rejects(fleet.prepareRegistrationEdit(pilot.nodeUuid,{...fleet.registration(pilot.nodeUuid),bmcAddress:'https://192.168.1.250'}),/回收入池/)
})

test('a deployed node explains that only credentials, CA and name can change',async t=>{
  const {fleet,add}=rig(t,(action,payload)=>action==='registration-preview'?{ok:true,writesStarted:false,registration:{...payload.identity,bootInterface:'ipxe',state:'active',networkAttached:false},snapshotDigest:'a'.repeat(64)}:undefined)
  const id=add(),current=fleet.registration(id)
  await assert.rejects(fleet.prepareRegistrationEdit(id,{...current,redfishSystemId:'/redfish/v1/Systems/other'}),/只能更新 BMC 帳密/)
  const p=await fleet.prepareRegistrationEdit(id,{...current,verifyCa:false,displayName:'renamed'})
  assert.equal(p.identityChanged,false)
})

test('boot method is fixed to iPXE for new enrollment and registration edits',async t=>{
  const {fleet,add}=rig(t),id=add(),current=fleet.registration(id)
  for(const bootInterface of ['pxe','redfish-virtual-media']){
    assert.throws(()=>fleet.planEnrollment({...identity(9),bootInterface}),/固定為 iPXE/)
    await assert.rejects(fleet.prepareRegistrationEdit(id,{...current,bootInterface}),/固定為 iPXE/)
  }
  const plan=fleet.planEnrollment(identity(9))
  assert.ok(plan.summary.some(line=>line.includes('iPXE（固定）')))
})
