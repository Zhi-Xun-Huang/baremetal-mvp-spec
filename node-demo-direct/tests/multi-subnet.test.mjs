// T163: several IPv4 subnets on the one flat provisioning network. Synthetic only.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Store} from '../server/store.mjs'
import {DeploySubnet} from '../server/deploy-subnet.mjs'
import {Controller} from '../server/controller.mjs'
import {SshBridge} from '../server/bridge.mjs'
import {Fleet,enrollmentIdentity} from '../server/fleet.mjs'
import {pilot} from '../server/pilot-config.mjs'
import {createApi} from '../server/server.mjs'
import {configDriveDefaults} from '../server/configdrive.mjs'
import {renderBatchConfigDrives} from '../server/batch-configdrive.mjs'

const A='aaaaaaaa-0000-4000-8000-00000000000a'
const B='bbbbbbbb-0000-4000-8000-00000000000b'
const netA={gateway:'192.0.2.1',dns:['192.0.2.3'],netmask:'255.255.255.0'}
const netB={gateway:'198.51.100.1',dns:['198.51.100.53'],netmask:'255.255.255.128'}
const summary=(id,cidr,net,extra={})=>({id,name:'syn-'+id.slice(0,4),cidr,netmask:net.netmask,gatewayIp:net.gateway,
  dnsNameservers:net.dns,ipVersion:4,allocationPools:[],usage:{poolSize:0,used:0,free:0},machineCount:0,portCount:0,
  isPrimary:id===A,deletable:id!==A,deleteBlockReason:null,...extra})
const view=(selected=A)=>{
  const net=selected===A?netA:netB
  return {poolsDigest:'v1',netmask:net.netmask,primarySubnetId:A,
    subnets:[summary(A,'192.0.2.0/24',netA),summary(B,'198.51.100.0/25',netB)],
    subnet:{id:selected,name:'syn',cidr:'x',gatewayIp:net.gateway,dnsNameservers:net.dns,ipVersion:4,allocationPools:[],isPrimary:selected===A},
    usage:{poolSize:0,used:0,free:0},ports:[],machines:[]}
}

function fixture(t,{handler}={}) {
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const profile={nodeUuid:'pilot',nodeName:'lab',subnet:A,ip:'192.0.2.10',mac:'02:00:00:00:00:01',bmcAddress:'192.0.2.5'}
  const calls=[]
  const bridge={async invoke(action,payload){
    calls.push({action,payload})
    const custom=await handler?.(action,payload)
    if (custom!==undefined) return custom
    if (action==='deploy-subnet-read') return {ok:true,view:view(payload.subnetId??A)}
    if (action==='deploy-subnet-preview') return {ok:true,result:{ok:true,before:[],after:[],usage:{poolSize:1,used:0,free:1},errors:[],warnings:[]}}
    if (action==='deploy-subnet-update') return {ok:true,result:{ok:true,before:[],after:[],usage:{poolSize:1,used:0,free:1},errors:[],warnings:[],
      poolsDigest:'v2',verifiedNetwork:{gateway:'198.51.100.2',dns:['198.51.100.54'],netmask:'255.255.255.128'}}}
    if (action==='deploy-subnet-create-preview') return {ok:true,result:{ok:true,errors:[],warnings:[],usage:{poolSize:5,used:0,free:5},
      subnet:{name:payload.name,cidr:payload.cidr,gatewayIp:payload.gatewayIp??null,dnsNameservers:payload.dnsNameservers??[],ipVersion:4,allocationPools:payload.pools},netmask:'255.255.255.192'}}
    if (action==='deploy-subnet-create') return {ok:true,result:{ok:true,errors:[],warnings:[],usage:{poolSize:5,used:0,free:5},poolsDigest:'c1',
      subnet:{id:B.toUpperCase(),name:payload.name,cidr:payload.cidr,gatewayIp:'203.0.113.1',dnsNameservers:[],ipVersion:4,allocationPools:payload.pools,isPrimary:false},
      netmask:'255.255.255.192',verifiedNetwork:{gateway:'203.0.113.1',dns:[],netmask:'255.255.255.192'}}}
    if (action==='deploy-subnet-subnet-delete') return {ok:true,result:{ok:true,errors:[],warnings:[]}}
    if (action==='deploy-subnet-delete') return {ok:true,result:{ok:true,errors:[],warnings:[]}}
    throw new Error('unexpected '+action)
  }}
  const legacy={store,profile,bridge}
  const fleet={store,legacy,hardwareEnabled:true,controllers:new Map([['pilot',legacy]]),executingNodes:new Set(),
    administrativePending(){return this.claimed}}
  fleet.deploySubnet=new DeploySubnet(fleet)
  return {fleet,service:fleet.deploySubnet,calls,db:store.db,profile}
}

test('read caches each subnet and secondary subnets get their own ConfigDrive defaults',async t=>{
  const {service,calls,profile}=fixture(t)
  const {mtu,...fallback}=configDriveDefaults()
  assert.deepEqual(service.defaultsFor(B),{...configDriveDefaults(),source:'environment'})
  const primary=await service.invoke('read')
  assert.equal(calls[0].payload.subnetId,undefined)
  assert.equal(calls[0].payload.machines[0].subnetId,profile.subnet)
  assert.deepEqual(primary.configDrive,{...fallback,source:'environment'},'the primary keeps the environment default')
  assert.deepEqual(service.defaultsFor(),{...configDriveDefaults(),source:'environment'})
  assert.deepEqual(service.defaults(),service.defaultsFor(A))
  assert.deepEqual(service.defaultsFor(B),{...configDriveDefaults(),...netB,source:'database'})
  const secondary=await service.invoke('read',{subnetId:B.toUpperCase()})
  assert.equal(calls[1].payload.subnetId,B)
  assert.deepEqual(secondary.configDrive,{...netB,source:'database'})
  assert.deepEqual(secondary.warnings,[],'observed values match the selected subnet: no drift')
  assert.equal(service.knownSubnet(B),true)
  assert.equal(service.knownSubnet(randomUUID()),false)
  await assert.rejects(service.invoke('read',{subnetId:'not-a-uuid'}))
  await assert.rejects(service.invoke('read',{other:1}))
  assert.equal(calls.length,2)
})

test('a malformed observed network is never cached as a ConfigDrive default',async t=>{
  const {service,fleet}=fixture(t,{handler:action=>action==='deploy-subnet-read'?
    {ok:true,view:{...view(),subnets:[summary(B,'198.51.100.0/25',{...netB,gateway:'bad'})]}}:undefined})
  await service.invoke('read')
  assert.equal(fleet.store.get('deploySubnetObserved:'+B),null)
  assert.equal(service.defaultsFor(B).source,'environment')
})

test('pool/settings writes target the selected subnet and a verified write beats the observed values',async t=>{
  const {service,fleet,calls,db}=fixture(t)
  await service.invoke('read')
  const input={subnetId:B,pools:[{start:'198.51.100.10',end:'198.51.100.20'}],expectedPoolsDigest:'v1',confirmed:true}
  assert.equal((await service.check({...input,subnetId:'bad'},'tester',true)).errors[0].code,'INVALID_REQUEST')
  assert.equal((await service.check({...input,name:123},'tester',true)).errors[0].code,'INVALID_REQUEST')
  const renamed=await service.check({...input,name:'rack-b-v2'},'tester',false)
  assert.equal(renamed.ok,true)
  assert.equal(calls.at(-1).payload.name,'rack-b-v2')
  const result=await service.check(input,'tester',true)
  assert.equal(result.ok,true)
  assert.equal(result.verifiedNetwork,undefined)
  assert.ok(calls.filter(c=>/preview|update/.test(c.action)).every(c=>c.payload.subnetId===B))
  assert.deepEqual(fleet.store.get('deploySubnetConfigDrive:'+B),{gateway:'198.51.100.2',dns:['198.51.100.54'],netmask:'255.255.255.128'})
  assert.equal(fleet.store.get(service.networkKey),null,'the primary subnet is untouched')
  assert.equal(service.defaultsFor(B).gateway,'198.51.100.2')
  await service.invoke('read')
  assert.equal(service.defaultsFor(B).gateway,'198.51.100.2','a later read does not override the verified write')
  const audit=db.prepare('SELECT subnet_id,result FROM deploy_subnet_audit ORDER BY id').all()
  assert.deepEqual(audit.map(r=>[r.subnet_id,r.result]),[['invalid','INVALID_REQUEST'],[B,'INVALID_REQUEST'],[B,'verified']])
  // Without subnetId the primary key is written, as before.
  await service.check({...input,subnetId:undefined},'tester',true)
  assert.equal(fleet.store.get(service.networkKey).gateway,'198.51.100.2')
})

test('subnet create: preview has no audit, write needs confirmation and stores verified readback',async t=>{
  const {service,fleet,calls,db}=fixture(t)
  const body={name:'rack-b',cidr:'203.0.113.0/26',pools:[{start:'203.0.113.10',end:'203.0.113.14'}],gatewayIp:'203.0.113.1',dnsNameservers:[]}
  const preview=await service.createSubnet(body,'tester',false)
  assert.equal(preview.ok,true)
  assert.equal(preview.netmask,'255.255.255.192')
  assert.equal(db.prepare('SELECT count(*) n FROM deploy_subnet_audit').get().n,0)
  assert.equal((await service.createSubnet({...body,extra:1},'tester',false)).errors[0].code,'INVALID_REQUEST')
  assert.equal((await service.createSubnet(body,'tester',true)).errors[0].code,'INVALID_REQUEST')
  assert.equal(calls.some(c=>c.action==='deploy-subnet-create'),false)
  const created=await service.createSubnet({...body,confirmed:true},'tester',true)
  assert.equal(created.ok,true)
  assert.equal(created.verifiedNetwork,undefined,'readback stays private')
  const create=calls.find(c=>c.action==='deploy-subnet-create')
  assert.equal(create.payload.confirmed,true)
  assert.equal(create.payload.name,'rack-b')
  assert.ok(Array.isArray(create.payload.machines))
  assert.deepEqual(fleet.store.get('deploySubnetConfigDrive:'+B),{gateway:'203.0.113.1',dns:[],netmask:'255.255.255.192'})
  assert.equal(service.knownSubnet(B),true)
  const audit=db.prepare('SELECT * FROM deploy_subnet_audit ORDER BY id').all()
  assert.deepEqual(audit.map(r=>[r.subnet_id,r.result]),[['create_failed','INVALID_REQUEST'],[B,'verified']])
  assert.equal(JSON.parse(audit[1].after_settings).cidr,'203.0.113.0/26')
  assert.equal(fleet.claimed,false)
})

test('a secondary subnet accepts and forwards acknowledgement when no existing IP is excluded',async t=>{
  const {service,calls}=fixture(t)
  const body={name:'rack-b',cidr:'203.0.113.0/26',pools:[{start:'203.0.113.10',end:'203.0.113.14'}],
    confirmed:true,acknowledgeOutsideRange:true}
  const result=await service.createSubnet(body,'tester',true)
  assert.equal(result.ok,true)
  assert.equal(calls.find(call=>call.action==='deploy-subnet-create').payload.acknowledgeOutsideRange,true)
})

test('subnet create is fenced by running work and records uncertain transport without replay',async t=>{
  const {service,fleet,calls,db}=fixture(t)
  const body={name:'rack-b',cidr:'203.0.113.0/26',pools:[{start:'203.0.113.10',end:'203.0.113.14'}],confirmed:true}
  fleet.claimed=true
  assert.equal((await service.createSubnet(body,'tester',true)).errors.at(-1).code,'NETWORK_WORK_IN_PROGRESS')
  fleet.claimed=false
  fleet.hardwareEnabled=false
  assert.equal((await service.createSubnet(body,'tester',true)).errors.at(-1).code,'WRITES_DISABLED')
  fleet.hardwareEnabled=true
  assert.equal(calls.some(c=>c.action==='deploy-subnet-create'),false)
  const original=fleet.legacy.bridge.invoke
  let writes=0
  fleet.legacy.bridge.invoke=async(action,payload)=>{
    if (action==='deploy-subnet-create') { writes++; assert.equal(fleet.administrativePending(),true); throw Error('transport detail') }
    return original(action,payload)
  }
  const result=await service.createSubnet(body,'tester',true)
  assert.equal(result.errors.at(-1).code,'SYSTEM_PORT_PIN_UNCERTAIN')
  assert.equal(writes,1)
  assert.equal(fleet.claimed,false)
  assert.deepEqual({...db.prepare('SELECT subnet_id,result FROM deploy_subnet_audit ORDER BY id DESC').get()},{subnet_id:'create_failed',result:'SYSTEM_PORT_PIN_UNCERTAIN'})
  // A malformed verified readback is also uncertain and never stored.
  fleet.legacy.bridge.invoke=async(action,payload)=>{
    const reply=await original(action,payload)
    if (action==='deploy-subnet-create') reply.result.verifiedNetwork={gateway:'nope',dns:[],netmask:'255.255.255.192'}
    return reply
  }
  assert.equal((await service.createSubnet(body,'tester',true)).errors.at(-1).code,'SYSTEM_PORT_PIN_UNCERTAIN')
  assert.equal(fleet.store.get('deploySubnetConfigDrive:'+B),null)
})

test('subnet delete protects the primary and used subnets, then clears cached defaults',async t=>{
  const {service,fleet,calls,db}=fixture(t)
  await service.invoke('read')
  const body={expectedCidr:' 198.51.100.0/25 ',confirmed:true}
  assert.equal((await service.deleteSubnet(A,body,'tester')).errors[0].code,'PRIMARY_SUBNET_PROTECTED')
  for (const bad of [{expectedCidr:'',confirmed:true},{expectedCidr:'x',confirmed:false},{expectedCidr:'x',confirmed:true,more:1}])
    assert.equal((await service.deleteSubnet(B,bad,'tester')).errors[0].code,'INVALID_REQUEST')
  assert.equal((await service.deleteSubnet('bad',body,'tester')).errors[0].code,'INVALID_REQUEST')
  const user={profile:{nodeUuid:'n2',subnet:B},store:{unresolved:()=>null}}
  fleet.controllers.set('n2',user)
  assert.equal((await service.deleteSubnet(B,body,'tester')).errors[0].code,'SUBNET_IN_USE')
  fleet.controllers.delete('n2')
  fleet.claimed=true
  assert.equal((await service.deleteSubnet(B,body,'tester')).errors[0].code,'NETWORK_WORK_IN_PROGRESS')
  fleet.claimed=false
  assert.equal(calls.some(c=>c.action==='deploy-subnet-subnet-delete'),false)
  const result=await service.deleteSubnet(B.toUpperCase(),body,'tester')
  assert.equal(result.ok,true)
  assert.deepEqual(calls.find(c=>c.action==='deploy-subnet-subnet-delete').payload,
    {...calls.at(-1).payload,subnetId:B,expectedCidr:'198.51.100.0/25',confirmed:true})
  assert.equal(fleet.store.get('deploySubnetObserved:'+B),null)
  assert.equal(service.knownSubnet(B),false)
  assert.equal(db.prepare('SELECT result FROM deploy_subnet_audit ORDER BY id DESC').get().result,'verified')
  fleet.legacy.bridge.invoke=async()=>{throw Error('lost')}
  assert.equal((await service.deleteSubnet(B,body,'tester')).errors[0].code,'SUBNET_DELETE_UNCERTAIN')
})

test('port delete forwards an optional validated subnetId',async t=>{
  const {service,calls,db}=fixture(t)
  const portId=randomUUID()
  assert.equal((await service.deletePort(portId,{expectedIp:'198.51.100.9',subnetId:'x',confirmed:true},'tester')).errors[0].code,'INVALID_REQUEST')
  assert.equal((await service.deletePort(portId,{expectedIp:'198.51.100.9',subnetId:B,confirmed:true},'tester')).ok,true)
  assert.equal(calls.at(-1).payload.subnetId,B)
  assert.equal((await service.deletePort(portId,{expectedIp:'192.0.2.9',confirmed:true},'tester')).ok,true)
  assert.equal(calls.at(-1).payload.subnetId,undefined)
  assert.deepEqual(db.prepare('SELECT subnet_id FROM deploy_subnet_audit ORDER BY id').all().map(r=>r.subnet_id),['invalid',B,A])
})

test('HTTP routes for subnet read, create and delete keep session, Origin and CSRF',async t=>{
  const {fleet,calls}=fixture(t)
  const api=createApi(fleet,{port:0,batchEnabled:false,auth:{getSessionFromRequest:r=>r.headers.cookie?{username:'tester',csrf:'token'}:null}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const url='http://127.0.0.1:'+api.address().port+'/demo-api/network/deploy-subnet'
  const get=query=>fetch(url+query,{headers:{Cookie:'ok'}})
  const post=(suffix,body,headers={})=>fetch(url+suffix,{method:'POST',
    headers:{Cookie:'ok','content-type':'application/json','x-demo-csrf':'token',...headers},body:JSON.stringify(body)})
  assert.equal((await get('?subnetId='+B)).status,200)
  assert.equal(calls.at(-1).payload.subnetId,B)
  for (const bad of ['?subnetId=nope','?subnetId='+B+'&subnetId='+A,'?other=1'])
    assert.equal((await get(bad)).status,400,bad)
  assert.equal((await fetch(url+'?subnetId='+B)).status,401)
  const body={name:'rack-b',cidr:'203.0.113.0/26',pools:[{start:'203.0.113.10',end:'203.0.113.14'}]}
  assert.equal((await post('/subnets/preview',body,{'x-demo-csrf':'wrong'})).status,403)
  assert.equal((await post('/subnets/preview',body,{Origin:'https://elsewhere.invalid'})).status,403)
  assert.equal((await post('/subnets/preview',body)).status,200)
  assert.equal((await post('/subnets',body)).status,409,'missing confirmation')
  const created=await post('/subnets',{...body,confirmed:true})
  assert.equal(created.status,201)
  assert.equal((await created.json()).verifiedNetwork,undefined)
  assert.equal((await post('/subnets/'+A+'/delete',{expectedCidr:'192.0.2.0/24',confirmed:true})).status,409)
  assert.equal((await post('/subnets/'+B+'/delete',{expectedCidr:'203.0.113.0/26',confirmed:true})).status,200)
  assert.equal((await post('/subnets/not-a-uuid/delete',{expectedCidr:'x',confirmed:true})).status,404)
  const audit=fleet.store.db.prepare('SELECT who FROM deploy_subnet_audit').all()
  assert.ok(audit.length>=3 && audit.every(r=>r.who==='tester'))
})

test('mixed-subnet batch ConfigDrives render each node with its own subnet network',()=>{
  const nodes=[
    {nodeUuid:randomUUID(),nodeName:'a',ip:'10.0.0.10',mac:'02:00:00:00:00:0a'},
    {nodeUuid:randomUUID(),nodeName:'b',ip:'10.0.1.10',mac:'02:00:00:00:00:0b',networkDefaults:{...netB,mtu:9000,source:'database'}},
  ]
  const rendered=renderBatchConfigDrives({templateUserData:'#cloud-config\n',nodes,defaults:netA})
  assert.equal(rendered.ok,true,rendered.errors.join())
  const [a,b]=rendered.items.map(item=>JSON.parse(item.text).network_data)
  assert.equal(a.networks[0].netmask,netA.netmask)
  assert.equal(a.networks[0].routes[0].gateway,netA.gateway)
  assert.deepEqual(a.services,[{type:'dns',address:netA.dns[0]}])
  assert.equal(a.links[0].mtu,configDriveDefaults().mtu)
  assert.equal(b.networks[0].netmask,netB.netmask)
  assert.equal(b.networks[0].routes[0].gateway,netB.gateway)
  assert.deepEqual(b.services,[{type:'dns',address:netB.dns[0]}])
  assert.equal(b.links[0].mtu,9000)
  const noGateway=renderBatchConfigDrives({templateUserData:'#cloud-config\n',defaults:netA,
    nodes:[{...nodes[1],networkDefaults:{...netB,gateway:null}}]})
  assert.deepEqual(JSON.parse(noGateway.items[0].text).network_data.networks[0].routes,[])
})

// ---- Fleet enrollment and registration edit with a chosen subnet ----
const identity=(index=1,extra={})=>({displayName:'Subnet '+index,nodeName:'subnet-node-'+index,bmcAddress:'https://192.168.110.'+(100+index),
  redfishSystemId:'/redfish/v1/Systems/1',mac:'02:11:22:33:55:'+String(index).padStart(2,'0'),ip:'192.168.110.'+(20+index),verifyCa:true,bootInterface:'ipxe',...extra})
function fleetRig(t) {
  const folder=mkdtempSync(join(tmpdir(),'aidc-multi-subnet-')),store=new Store(join(folder,'demo.sqlite')),calls=[]
  const S=pilot.subnet
  const factory=profile=>new SshBridge({profile,transport:async(action,payload)=>{
    calls.push({action,payload,node:profile.nodeUuid})
    if(action==='snapshot')return {ok:true,writesStarted:false,snapshot:{node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'enroll',power_state:'power off',maintenance:false,last_error:null},vifs:[],checkedAt:new Date().toISOString()}}
    if(action==='registration-preview')return {ok:true,writesStarted:false,registration:{...payload.identity},snapshotDigest:'a'.repeat(64)}
    if(action==='registration-edit')return {ok:true,registered:true,writesStarted:true,nodeUuid:payload.identity.nodeUuid}
    if(action==='enroll-node')return {ok:true,registered:true,writesStarted:true,nodeUuid:payload.identity.nodeUuid,nodeName:payload.identity.nodeName,mac:payload.identity.mac}
    if(action==='deploy-subnet-read')return {ok:true,view:{...view(),primarySubnetId:S,
      subnets:[summary(S,'192.168.110.0/24',netA),summary(B,'198.51.100.0/25',netB)],subnet:{...view().subnet,id:S}}}
    throw new Error('Unsupported synthetic action: '+action)
  }})
  const legacy=new Controller({store,bridge:factory(pilot),hardwareEnabled:true}),fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory:factory})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  return {fleet,calls}
}

test('enrollment identity accepts an optional lowercase subnet UUID',()=>{
  assert.equal(enrollmentIdentity(identity()).subnetId,undefined)
  assert.equal(enrollmentIdentity(identity(1,{subnetId:''})).subnetId,undefined)
  assert.equal(enrollmentIdentity(identity(1,{subnetId:null})).subnetId,undefined)
  assert.equal(enrollmentIdentity(identity(1,{subnetId:B.toUpperCase()})).subnetId,B)
  for (const bad of ['nope',42,{}]) assert.throws(()=>enrollmentIdentity(identity(1,{subnetId:bad})),/部署子網/)
})

test('enrollment on a secondary subnet stores it on the profile but never sends it to Ironic',async t=>{
  const {fleet,calls}=fleetRig(t)
  assert.throws(()=>fleet.planEnrollment(identity(1,{subnetId:B,ip:'198.51.100.21'})),/已知子網/,'an unread subnet is refused')
  await fleet.deploySubnet.invoke('read')
  assert.throws(()=>fleet.planEnrollment(identity(1,{subnetId:B})),/CIDR/,'IP outside selected subnet CIDR is refused')
  const plan=fleet.planEnrollment(identity(1,{subnetId:B,ip:'198.51.100.21'}))
  assert.ok(plan.summary.some(line=>line.includes(B) && line.includes('次要子網')))
  const op=await fleet.executeEnrollment({planId:plan.id,confirmation:plan.confirmation,
    input:{...identity(1,{subnetId:B,ip:'198.51.100.21'}),bmcUsername:'synthetic',bmcPassword:'synthetic'}})
  assert.equal(op.status,'registered')
  const enroll=calls.find(c=>c.action==='enroll-node')
  assert.equal('subnetId' in enroll.payload.identity,false)
  const c=fleet.controllers.get(op.nodeId)
  assert.equal(c.profile.subnet,B)
  assert.equal(fleet.store.get('registeredNodes').find(r=>r.profile.nodeUuid===op.nodeId).profile.subnet,B)
  assert.equal(c.state().machine.subnetId,B)
  assert.deepEqual(c.configDriveNetwork(),{...configDriveDefaults(),...netB,source:'database'})
  assert.equal(fleet.registration(op.nodeId).subnetId,B)
  // Default enrollment keeps the platform subnet.
  const plain=fleet.planEnrollment(identity(2))
  assert.equal(plain.summary.some(line=>line.includes('部署子網')),false)
  const second=await fleet.executeEnrollment({planId:plain.id,confirmation:plain.confirmation,
    input:{...identity(2),bmcUsername:'synthetic',bmcPassword:'synthetic'}})
  assert.equal(fleet.controllers.get(second.nodeId).profile.subnet,pilot.subnet)
  assert.equal(fleet.controllers.get(second.nodeId).configDriveNetwork().source,fleet.deploySubnet.defaults().source)
})

test('registration edit moves an idle node to another subnet and resets inventory and ConfigDrive',async t=>{
  const {fleet,calls}=fleetRig(t)
  await fleet.deploySubnet.invoke('read')
  const id=randomUUID();fleet.commitNode({nodeUuid:id,identity:identity(3)})
  const c=fleet.controllers.get(id)
  assert.equal(c.profile.subnet,pilot.subnet)
  c.store.set('inventory',{report:{run_id:randomUUID()}})
  c.store.set('configDrive',{id:'synthetic',text:'{}'})
  const current=await fleet.readRegistration(id)
  assert.equal(current.subnetId,pilot.subnet)
  const same=await fleet.prepareRegistrationEdit(id,{...current,displayName:'renamed'})
  assert.equal(same.identityChanged,false)
  await assert.rejects(fleet.prepareRegistrationEdit(id,{...current,subnetId:randomUUID()}),/已知子網/)
  await assert.rejects(fleet.prepareRegistrationEdit(id,{...current,subnetId:B}),/CIDR/)
  const p=await fleet.prepareRegistrationEdit(id,{...current,subnetId:B,ip:'198.51.100.23'})
  assert.equal(p.identityChanged,true)
  assert.match(p.confirmation,/重新盤點/)
  assert.deepEqual((await fleet.executeRegistrationEdit(id,{planId:p.id,confirmation:p.confirmation})),{saved:true,nodeId:id})
  assert.ok(calls.filter(x=>x.action.startsWith('registration-')).every(x=>!('subnetId' in x.payload.identity)))
  const moved=fleet.controllers.get(id)
  assert.equal(moved.profile.subnet,B)
  assert.equal(moved.profile.inventoryOnly,true)
  assert.equal(moved.store.get('inventory'),null)
  assert.equal(moved.store.get('configDrive'),null)
  assert.equal(moved.configDriveNetwork().gateway,netB.gateway)
  assert.equal(fleet.registration(id).subnetId,B)
})

test('registration edit refuses a subnet move for the pilot or a deployed node',async t=>{
  const {fleet}=fleetRig(t)
  await fleet.deploySubnet.invoke('read')
  await assert.rejects(fleet.prepareRegistrationEdit(pilot.nodeUuid,{...fleet.registration(pilot.nodeUuid),subnetId:B}),/MAC 與 OS IP/)
  const id=randomUUID();fleet.commitNode({nodeUuid:id,identity:identity(4)})
  const c=fleet.controllers.get(id)
  const original=c.bridge.invoke.bind(c.bridge)
  c.bridge.invoke=async(action,payload)=>{
    const r=await original(action,payload)
    return action==='registration-preview'?{...r,registration:{...r.registration,state:'active',networkAttached:false}}:r
  }
  await assert.rejects(fleet.prepareRegistrationEdit(id,{...fleet.registration(id),subnetId:B,ip:'198.51.100.24'}),/部署子網/)
  c.bridge.invoke=async(action,payload)=>{
    const r=await original(action,payload)
    return action==='registration-preview'?{...r,registration:{...r.registration,networkAttached:true}}:r
  }
  await assert.rejects(fleet.prepareRegistrationEdit(id,{...fleet.registration(id),subnetId:B,ip:'198.51.100.24'}),/VIF/)
})
