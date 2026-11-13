import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'
import {SshBridge} from '../server/bridge.mjs'
import {Fleet} from '../server/fleet.mjs'
import {pilot} from '../server/pilot-config.mjs'
import {createApi} from '../server/server.mjs'

function identity(index=1){return {displayName:'Synthetic '+index,nodeName:'synthetic-approval-'+index,bmcAddress:'https://192.168.100.'+(100+index),redfishSystemId:'/redfish/v1/Systems/1',mac:'02:11:22:33:55:'+String(index).padStart(2,'0'),ip:'192.168.100.'+(20+index),verifyCa:true,bootInterface:'ipxe'}}
function rig(t,handler){
  const folder=mkdtempSync(join(tmpdir(),'aidc-storage-approval-')),calls=[]
  const factory=profile=>new SshBridge({profile,transport:async(action,payload)=>{
    calls.push({action,payload,profile})
    const custom=await handler?.(action,payload,profile);if(custom!==undefined)return custom
    if(action==='snapshot')return {ok:true,writesStarted:false,snapshot:{node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'manageable',power_state:'power off',maintenance:false,last_error:null},vifs:[],checkedAt:new Date().toISOString()}}
    if(action==='registration-preview')return {ok:true,writesStarted:false,registration:{...payload.identity,networkAttached:false},snapshotDigest:'a'.repeat(64)}
    if(action==='registration-edit')return {ok:true,registered:true,writesStarted:true,nodeUuid:payload.identity.nodeUuid}
    throw new Error('Unsupported synthetic action: '+action)
  }})
  function open(){
    const store=new Store(join(folder,'demo.sqlite'))
    const legacy=new Controller({store,bridge:factory(pilot),hardwareEnabled:true})
    const fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory:factory})
    return {store,fleet,close(){fleet.shutdown();fleet.closeChildren();store.close()}}
  }
  let current=open()
  t.after(()=>current.close())
  function add(index=1){const nodeUuid=randomUUID();current.fleet.commitNode({nodeUuid,identity:identity(index)});return nodeUuid}
  function reopen(){current.close();current=open();return current}
  return {get fleet(){return current.fleet},get store(){return current.store},calls,add,reopen}
}
function disk(i,extra={}){return {wwn:'eui.syn'+i,serial:'SYN-SERIAL-'+i,model:i<2?'SYN SATA 960':'SYN NVMe 1920',transport:i<2?'sata':'nvme',size_bytes:(i<2?960:1920)*10**9,status:'complete',read_only:false,removable:false,...extra}}
function inventory(nodeUuid,devices){
  return {report:{schema_version:'aidc-hardware-inventory/v1',node_uuid:nodeUuid,run_id:randomUUID(),captured_at:new Date().toISOString(),
    cpu:{architecture:'x86_64',model_name:'SYN CPU',count:8},memory:{total_bytes:64*1024**3},system:{manufacturer:'SYN',product_name:'SYN-1',serial_number:'SYN-0'},
    gpus:{status:'complete',devices:[]},coverage:{disks:'complete'},disks:{status:'complete',devices}},report_sha256:'c'.repeat(64)}
}

test('a fresh complete report of any disk count can be approved once and unlocks storage steps across restart',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  c.store.set('inventory',inventory(id,[0,1,2,3,4,5].map(i=>disk(i))))
  const view=r.fleet.state(id).storageApproval
  assert.equal(view.required,true);assert.equal(view.eligible,true);assert.equal(view.disks.length,6)
  const plan=r.fleet.prepareStorageApproval(id)
  assert.equal(plan.disks.length,6);assert.match(plan.confirmation,/6 顆磁碟/)
  assert.throws(()=>r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:'wrong'}),/失效/)
  const state=r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation})
  assert.equal(c.profile.inventoryOnly,false);assert.equal(c.profile.disks.length,6)
  assert.deepEqual(c.profile.disks.map(d=>Object.keys(d).sort()),c.profile.disks.map(()=>['model','role','serial','size_bytes','transport','wwn']))
  assert.equal(state.capabilities.inventoryOnly,undefined);assert.equal(state.storageApproval.approved,true)
  assert.equal(state.machine.disks.length,6)
  assert.ok(!state.stages.find(s=>s.id==='erase').reason.includes('核定'))
  assert.throws(()=>r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation}),/已核定/)
  assert.equal(c.bridge.profile.disks.length,6)
  const reopened=r.reopen(),again=reopened.fleet.controllers.get(id)
  assert.equal(again.profile.inventoryOnly,false);assert.equal(again.profile.disks.length,6)
  assert.equal(reopened.fleet.state(id).machine.disks.length,6)
})

test('removable, unsupported, stale or foreign reports cannot be approved',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  const cases=[
    [inventory(id,[disk(0),disk(1,{removable:true})]),/可移除/],
    [inventory(id,[disk(0),disk(1,{transport:'sas'})]),/NVMe／SATA/],
    [inventory(id,[disk(0),disk(1,{serial:'SYN-SERIAL-0'})]),/重複/],
    [inventory(randomUUID(),[disk(0)]),/不屬於/],
    [{...inventory(id,[disk(0)]),report:{...inventory(id,[disk(0)]).report,captured_at:new Date(Date.now()-31*60_000).toISOString()}},/30 分鐘/],
  ]
  for(const [value,reason] of cases){
    c.store.set('inventory',value)
    const view=r.fleet.state(id).storageApproval
    assert.equal(view.eligible,false);assert.match(view.reason,reason)
    assert.throws(()=>r.fleet.prepareStorageApproval(id),reason)
  }
  assert.equal(c.profile.inventoryOnly,true)
})

test('an approval can be revoked for a new inventory, but not after storage was configured',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  assert.throws(()=>r.fleet.revokeStorageApproval(id),/沒有已核定/)
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const plan=r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation})
  c.store.set('storageReceipt',{mode:'direct'})
  assert.throws(()=>r.fleet.revokeStorageApproval(id),/回收入池/)
  c.store.set('storageReceipt',null)
  const state=r.fleet.revokeStorageApproval(id)
  assert.equal(state.storageApproval.required,true);assert.equal(c.profile.inventoryOnly,true);assert.deepEqual(c.profile.disks,[])
  assert.equal(c.store.get('inventory'),null);assert.equal(r.store.get('registeredNodes')[0].profile.storageApproval,undefined)
  assert.equal(r.reopen().fleet.controllers.get(id).profile.inventoryOnly,true)
})

test('a non-x86_64 report cannot be approved',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id),value=inventory(id,[disk(0)])
  value.report.cpu.architecture='aarch64';c.store.set('inventory',value)
  assert.throws(()=>r.fleet.prepareStorageApproval(id),/x86_64/)
})

test('a changed report between preparation and confirmation is rejected',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const plan=r.fleet.prepareStorageApproval(id)
  c.store.set('inventory',{...inventory(id,[disk(0),disk(1),disk(2)]),report_sha256:'d'.repeat(64)})
  assert.throws(()=>r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation}),/已變更/)
  assert.equal(c.profile.inventoryOnly,true)
})

test('changing MAC, IP, BMC or System ID resets inventory, approval and ConfigDrive; other edits keep them',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const plan=r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation})
  const keep=await r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),displayName:'Renamed only',verifyCa:false})
  assert.equal(keep.identityChanged,false)
  await r.fleet.executeRegistrationEdit(id,{planId:keep.id,confirmation:keep.confirmation})
  assert.equal(c.profile.inventoryOnly,false);assert.ok(c.profile.storageApproval)
  const system=await r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),redfishSystemId:'/redfish/v1/Systems/other'})
  assert.equal(system.identityChanged,true)
  c.store.set('configDrive',{id:randomUUID(),sha256:'e'.repeat(64)})
  const change=await r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),mac:'02:aa:bb:cc:dd:ee',ip:'192.168.100.77',bmcAddress:'https://192.168.100.250'})
  assert.equal(change.identityChanged,true);assert.match(change.confirmation,/重新盤點/)
  await r.fleet.executeRegistrationEdit(id,{planId:change.id,confirmation:change.confirmation})
  assert.equal(c.profile.mac,'02:aa:bb:cc:dd:ee');assert.equal(c.profile.ip,'192.168.100.77');assert.equal(c.profile.bmcAddress,'https://192.168.100.250')
  assert.equal(c.profile.inventoryOnly,true);assert.deepEqual(c.profile.disks,[]);assert.equal(c.profile.storageApproval,undefined)
  assert.equal(c.store.get('inventory'),null);assert.equal(c.configDriveVersion().id,'unconfigured')
  const state=r.fleet.state(id)
  assert.equal(state.machine.mac,'02:aa:bb:cc:dd:ee');assert.equal(state.machine.managementIp,'192.168.100.77')
  assert.equal(state.storageApproval.required,true)
  assert.equal(r.store.get('registeredNodes')[0].profile.mac,'02:aa:bb:cc:dd:ee')
})

test('identity edits are refused after storage configuration, with an attached VIF, or on a duplicate identity',async t=>{
  let attached=false
  const r=rig(t,(action,payload)=>action==='registration-preview'&&attached?{ok:true,writesStarted:false,registration:{...payload.identity,networkAttached:true},snapshotDigest:'a'.repeat(64)}:undefined)
  const id=r.add(1),other=r.add(2),c=r.fleet.controllers.get(id)
  await assert.rejects(r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),mac:identity(2).mac}),/其他機器/)
  attached=true
  await assert.rejects(r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),ip:'192.168.100.88'}),/VIF/)
  attached=false
  c.store.set('storageReceipt',{mode:'direct'})
  await assert.rejects(r.fleet.prepareRegistrationEdit(id,{...r.fleet.registration(id),ip:'192.168.100.88'}),/回收入池/)
  assert.ok(r.fleet.controllers.get(other))
})

test('registration editor syncs a CLI-corrected MAC and BMC from live Ironic',async t=>{
  const r=rig(t,(action,payload)=>action==='registration-preview'?{ok:true,writesStarted:false,registration:{...payload.identity,mac:'02:99:88:77:66:55',bmcAddress:'https://192.168.100.244'},snapshotDigest:'a'.repeat(64)}:undefined)
  const id=r.add(),value=await r.fleet.readRegistration(id)
  assert.equal(value.mac,'02:99:88:77:66:55');assert.equal(value.bmcAddress,'https://192.168.100.244')
  assert.equal(r.fleet.controllers.get(id).profile.mac,identity().mac)
})

test('storage approval HTTP routes act only on the selected node',async t=>{
  const r=rig(t),id=r.add(),api=createApi(r.fleet,{port:5298})
  r.fleet.controllers.get(id).store.set('inventory',inventory(id,[disk(0),disk(1),disk(2)]))
  await new Promise(resolve=>api.listen(5298,'127.0.0.1',resolve))
  try{
    const base='http://127.0.0.1:5298/demo-api',boot=await(await fetch(base+'/bootstrap')).json()
    const post=(path,body={},node=id)=>fetch(base+'/storage-approval/'+path,{method:'POST',headers:{'content-type':'application/json','x-demo-csrf':boot.csrf,'x-demo-node':node},body:JSON.stringify(body)})
    assert.equal((await post('prepare',{},pilot.nodeUuid)).status,409)
    assert.equal((await post('prepare',{nodeUuid:id})).status,409)
    const plan=await(await post('prepare')).json()
    assert.equal(plan.disks.length,3)
    assert.equal((await post('execute',{planId:plan.id,confirmation:plan.confirmation},pilot.nodeUuid)).status,409)
    const response=await post('execute',{planId:plan.id,confirmation:plan.confirmation})
    assert.equal(response.status,200)
    assert.equal((await response.json()).storageApproval.approved,true)
  }finally{api.closeAllConnections();await new Promise(resolve=>api.close(resolve))}
})

test('an approved node starts without a deployable ConfigDrive and gets a node-bound template',async t=>{
  const r=rig(t),id=r.add(),c=r.fleet.controllers.get(id)
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const approval=r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id,{planId:approval.id,confirmation:approval.confirmation})
  assert.equal(c.configDriveVersion().id,'unconfigured')
  const done=randomUUID(),plan={id:randomUUID(),action:'erase',cycleNumber:1}
  c.store.plan(plan);c.store.begin({id:done,action:'erase',title:'erase',planId:plan.id,idem:randomUUID()});c.store.status(done,'completed')
  const drive=await c.readConfigDrive()
  assert.equal(drive.version.id,'unconfigured');assert.equal(JSON.parse(drive.text).meta_data.uuid,id)
})

import { retryIdle as _retryIdle } from '../server/domain.mjs'
test('retryIdle treats Ironic failure-state targets as settled, nothing else', () => {
  const base = { reservation: null, target_power_state: null, allocation_uuid: null, instance_uuid: null }
  assert.equal(_retryIdle({ node: { ...base, provision_state: 'clean failed', target_provision_state: 'manageable' } }), true)
  assert.equal(_retryIdle({ node: { ...base, provision_state: 'deploy failed', target_provision_state: 'active' } }), true)
  assert.equal(_retryIdle({ node: { ...base, provision_state: 'clean failed', target_provision_state: 'available' } }), false)
  assert.equal(_retryIdle({ node: { ...base, provision_state: 'manageable', target_provision_state: 'manageable' } }), false)
})

function runningJob(store){
  const p={id:randomUUID(),action:'inspect',cycleNumber:store.cycleNumber()};store.plan(p)
  const j=store.begin({id:randomUUID(),action:'inspect',title:'Synthetic inspect',planId:p.id,idem:randomUUID()})
  store.status(j.id,'running','');return j.id
}
test('another machine running a job does not block approval; this machine or administrative work does',async t=>{
  const r=rig(t),id=r.add(1),other=r.add(2),c=r.fleet.controllers.get(id),o=r.fleet.controllers.get(other)
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const busyJob=runningJob(o.store)
  assert.equal(r.fleet.state(id).storageApproval.eligible,true)
  const plan=r.fleet.prepareStorageApproval(id)
  r.fleet.executeStorageApproval(id,{planId:plan.id,confirmation:plan.confirmation})
  assert.equal(c.profile.inventoryOnly,false)
  r.fleet.revokeStorageApproval(id)
  assert.equal(c.profile.inventoryOnly,true)
  o.store.status(busyJob,'succeeded','')
  c.store.set('inventory',inventory(id,[disk(0),disk(1)]))
  const own=runningJob(c.store)
  assert.throws(()=>r.fleet.prepareStorageApproval(id),/執行中/)
  c.store.status(own,'succeeded','')
  r.fleet.store.set('registrationEditPending',randomUUID())
  assert.throws(()=>r.fleet.prepareStorageApproval(id),/行政工作/)
  r.fleet.store.set('registrationEditPending',null)
  assert.ok(r.fleet.prepareStorageApproval(id).id)
})
