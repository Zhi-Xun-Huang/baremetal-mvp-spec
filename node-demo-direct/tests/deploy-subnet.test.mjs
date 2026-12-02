import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Store} from '../server/store.mjs'
import {DeploySubnet} from '../server/deploy-subnet.mjs'
import {createApi} from '../server/server.mjs'
import {configDriveDefaults} from '../server/configdrive.mjs'

const pools=[{start:'192.0.2.10',end:'192.0.2.20'}]
const subnetId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const trimmedPools=[{...pools[0],end:'192.0.2.18'}]
const systemIps={dhcp:'192.0.2.19',metadata:'192.0.2.20'}
const pinInput={subnetId,expectedPoolsDigest:'v1'}
const input={pools,expectedPoolsDigest:'v1',confirmed:true}
function fixture(t) {
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const profile={nodeUuid:'id',nodeName:'lab',subnet:'subnet',ip:'192.0.2.10',mac:'ab',bmcAddress:'192.0.2.5'}
  const calls=[]
  const result={ok:true,before:pools,after:pools,usage:{poolSize:11,used:0,free:11},errors:[],warnings:[]}
  const bridge={async invoke(action,payload){
    calls.push(action)
    assert.equal(payload.machines[0].deployIp,profile.ip)
    const network={gateway:'192.0.2.1',dns:['192.0.2.3'],netmask:'255.255.255.128'}
    return {ok:true,view:{poolsDigest:'v1',netmask:network.netmask,subnet:{gatewayIp:network.gateway,dnsNameservers:network.dns},ports:[]},
      result:{...result,beforeSettings:{gatewayIp:'192.0.2.2',dnsNameservers:[]},
        afterSettings:{gatewayIp:network.gateway,dnsNameservers:network.dns},...(action.endsWith('update')?{poolsDigest:'v2',verifiedNetwork:network}:{})}}
  }}
  const legacy={store,profile,bridge}
  const fleet={store,legacy,hardwareEnabled:true,controllers:new Map([['id',legacy]]),executingNodes:new Set(),
    administrativePending(){return this.claimed}}
  fleet.deploySubnet=new DeploySubnet(fleet)
  return {fleet,service:fleet.deploySubnet,calls,db:store.db}
}

test('subnet routes reuse session, Origin and CSRF, independent of batch flag',async t=>{
  const {fleet,calls,db}=fixture(t)
  const api=createApi(fleet,{port:0,batchEnabled:false,auth:{getSessionFromRequest:r=>r.headers.cookie?{username:'tester',csrf:'token'}:null}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const url='http://127.0.0.1:'+api.address().port+'/demo-api/network/deploy-subnet'
  const post=(suffix,headers={})=>fetch(url+suffix,{method:'POST',headers:{Cookie:'ok','content-type':'application/json','x-demo-csrf':'token',...headers},body:JSON.stringify(input)})
  assert.equal((await fetch(url)).status,401)
  assert.equal((await fetch(url,{headers:{Cookie:'ok'}})).status,200)
  assert.equal((await post('/pools',{'x-demo-csrf':'wrong'})).status,403)
  assert.equal((await post('/pools',{Origin:'https://elsewhere.invalid'})).status,403)
  const portId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const deletion=url+'/ports/'+portId+'/delete'
  const del=headers=>fetch(deletion,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({expectedIp:'192.0.2.22',confirmed:true})})
  assert.equal((await del({})).status,401)
  assert.equal((await del({Cookie:'ok'})).status,403)
  assert.equal((await post('/pools/preview')).status,200)
  assert.deepEqual(calls,['deploy-subnet-read','deploy-subnet-preview'])
  assert.equal((await (await post('/pools')).json()).poolsDigest,'v2')
  const audit=db.prepare('SELECT * FROM deploy_subnet_audit').all()
  assert.equal(audit.length,1)
  assert.equal(audit[0].who,'tester')
  assert.ok(Date.parse(audit[0].at))
  assert.deepEqual(JSON.parse(audit[0].before_pools),pools)
  assert.deepEqual(JSON.parse(audit[0].after_pools),pools)
  assert.equal(audit[0].result,'verified')
  assert.equal((await del({Cookie:'ok','x-demo-csrf':'token'})).status,200)
  const deletionAudit=db.prepare('SELECT * FROM deploy_subnet_audit WHERE port_id=?').get(portId)
  assert.equal(deletionAudit.expected_ip,'192.0.2.22')
  assert.equal(deletionAudit.who,'tester')
  assert.equal(deletionAudit.result,'verified')
})

test('pin routes retain session, Origin, CSRF and confirmation, and audit the trimmed pool and system IPs',async t=>{
  const {fleet,db}=fixture(t)
  const calls=[]
  fleet.legacy.bridge.invoke=async(action,payload)=>{
    calls.push({action,payload})
    return {ok:true,result:{ok:true,before:pools,after:trimmedPools,afterOperatorPools:pools,
      systemIps,errors:[],warnings:[],poolsDigest:'v2',verifiedNetwork:{gateway:null,dns:[],netmask:'255.255.255.0'}}}
  }
  const api=createApi(fleet,{port:0,auth:{getSessionFromRequest:r=>r.headers.cookie?{username:'tester',csrf:'token'}:null}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const url='http://127.0.0.1:'+api.address().port+'/demo-api/network/deploy-subnet/pins'
  const post=(suffix,body=pinInput,headers={})=>fetch(url+suffix,{method:'POST',
    headers:{Cookie:'ok','content-type':'application/json','x-demo-csrf':'token',...headers},body:JSON.stringify(body)})
  assert.equal((await post('/preview',pinInput,{Cookie:''})).status,401)
  assert.equal((await post('',pinInput,{'x-demo-csrf':'wrong'})).status,403)
  assert.equal((await post('/preview',pinInput,{Origin:'https://elsewhere.invalid'})).status,403)
  const preview=await (await post('/preview')).json()
  assert.deepEqual(preview.after,trimmedPools)
  assert.deepEqual(preview.afterOperatorPools,pools)
  assert.deepEqual(preview.systemIps,systemIps)
  assert.equal(db.prepare('SELECT count(*) n FROM deploy_subnet_audit').get().n,0)
  assert.equal((await post('')).status,409)
  assert.equal((await post('',{...pinInput,pools,confirmed:true})).status,409)
  assert.equal((await post('',{...pinInput,confirmed:true})).status,200)
  assert.deepEqual(calls.map(x=>x.action),['deploy-subnet-pin-preview','deploy-subnet-pin-preview','deploy-subnet-pin'])
  assert.equal(calls.at(-1).payload.subnetId,subnetId)
  assert.equal(calls.at(-1).payload.confirmed,true)
  const audit=db.prepare('SELECT * FROM deploy_subnet_audit ORDER BY id DESC LIMIT 1').get()
  assert.equal(audit.result,'verified')
  assert.equal(audit.subnet_id,subnetId)
  assert.deepEqual(JSON.parse(audit.after_pools),trimmedPools)
  assert.deepEqual(JSON.parse(audit.after_settings).systemIps,systemIps)
})

test('pin rejection retains the planned system IPs and HTTP status in audit without replay',async t=>{
  const {service,fleet,db}=fixture(t)
  const calls=[]
  fleet.legacy.bridge.invoke=async action=>{
    calls.push(action)
    if (action.endsWith('preview')) return {ok:true,result:{ok:true,before:pools,after:trimmedPools,systemIps,errors:[],warnings:[]}}
    return {ok:true,result:{ok:false,errors:[{code:'SYSTEM_PORT_PIN_REJECTED',message:'HTTP 403'}],warnings:[]}}
  }
  const result=await service.check({...pinInput,confirmed:true},'tester',true,true)
  assert.equal(result.errors[0].code,'SYSTEM_PORT_PIN_REJECTED')
  assert.deepEqual(calls,['deploy-subnet-pin-preview','deploy-subnet-pin'])
  const audit=db.prepare('SELECT result,after_settings FROM deploy_subnet_audit').get()
  assert.equal(audit.result,'SYSTEM_PORT_PIN_REJECTED:403')
  assert.deepEqual(JSON.parse(audit.after_settings).systemIps,systemIps)
})

test('subnet update requires outside-range acknowledgement and records the retained IPs',async t=>{
  const {fleet,service,calls,db}=fixture(t)
  const invoke=fleet.legacy.bridge.invoke
  const ips=['192.0.2.10']
  const warning={code:'USED_IP_OUTSIDE_RANGE',message:'既有位址會留在分配範圍外',ips,
    machines:[{ip:ips[0],nodeName:'lab'}]}
  fleet.legacy.bridge.invoke=async (action,payload)=>{
    if (action==='deploy-subnet-update') assert.equal(payload.acknowledgeOutsideRange,true)
    const reply=await invoke(action,payload)
    Object.assign(reply.result,{requiresOutsideAck:true,warnings:[warning]})
    return reply
  }
  const preview=await service.check(input,'tester',false)
  assert.equal(preview.ok,true)
  assert.equal(preview.requiresOutsideAck,true)
  assert.deepEqual(preview.warnings,[warning])
  for (const ack of [undefined,false,'true']) {
    const result=await service.check({...input,acknowledgeOutsideRange:ack},'tester',true)
    assert.equal(result.errors[0].code,'OUTSIDE_RANGE_ACK_REQUIRED')
  }
  assert.ok(!calls.includes('deploy-subnet-update'))
  const result=await service.check({...input,acknowledgeOutsideRange:true},'tester',true)
  assert.equal(result.ok,true)
  assert.equal(calls.filter(action=>action==='deploy-subnet-update').length,1)
  const audit=db.prepare('SELECT result,after_settings FROM deploy_subnet_audit ORDER BY id DESC LIMIT 1').get()
  assert.equal(audit.result,'verified')
  assert.deepEqual(JSON.parse(audit.after_settings).outsideRangeIps,ips)
})

test('unfinished batch, auto chain and unverified node each block the SDK write',async t=>{
  const {service,db,calls,fleet}=fixture(t)
  db.exec('CREATE TABLE batch_runs(status TEXT); CREATE TABLE batch_auto_chains(phase TEXT)')
  for (const [table,status] of [['batch_runs','confirmed'],['batch_runs','needs_reconciliation'],['batch_auto_chains','running']]) {
    db.prepare('INSERT INTO '+table+' VALUES(?)').run(status)
    assert.equal((await service.check(input,'tester',true)).errors[0].code,'NETWORK_WORK_IN_PROGRESS')
    db.exec('DELETE FROM '+table)
  }
  fleet.legacy.store.unresolved=()=>({status:'unknown'})
  assert.equal((await service.check(input,'tester',true)).ok,false)
  assert.equal((await service.deletePort('port',{expectedIp:'192.0.2.22',confirmed:true},'tester')).errors[0].code,'NETWORK_WORK_IN_PROGRESS')
  assert.ok(calls.every(action=>action==='deploy-subnet-preview'))
})

test('ConfigDrive follows verified readback only and reports environment drift',async t=>{
  const {service,fleet}=fixture(t)
  const {mtu,...fallback}=configDriveDefaults()
  const before=await service.invoke('read')
  assert.deepEqual(before.configDrive,{...fallback,source:'environment'})
  assert.ok(before.warnings.length)
  const changed=await service.check({...input,gatewayIp:'192.0.2.1'},'tester',true)
  assert.equal(changed.ok,true)
  assert.equal(changed.before.gatewayIp,'192.0.2.2')
  assert.deepEqual(changed.after.dnsNameservers,['192.0.2.3'])
  const audit=fleet.store.db.prepare('SELECT before_settings,after_settings FROM deploy_subnet_audit').get()
  assert.equal(JSON.parse(audit.before_settings).gatewayIp,'192.0.2.2')
  assert.deepEqual(JSON.parse(audit.after_settings).dnsNameservers,['192.0.2.3'])
  const after=await service.invoke('read')
  assert.deepEqual(after.configDrive,{gateway:'192.0.2.1',netmask:'255.255.255.128',dns:['192.0.2.3'],source:'database'})
  assert.deepEqual(after.warnings,[])
  const invoke=fleet.legacy.bridge.invoke
  fleet.legacy.bridge.invoke=(action,payload)=>action.endsWith('update')?
    {ok:true,result:{ok:false,before:pools,after:pools,errors:[{code:'SYSTEM_PORT_PIN_UNCERTAIN',message:'需核對'}]}}:invoke(action,payload)
  assert.equal((await service.check({...input,gatewayIp:'192.0.2.6'},'tester',true)).ok,false)
  assert.deepEqual((await service.invoke('read')).configDrive,after.configDrive)
})

test('confirmation is required, transport uncertainty is audited and never replayed',async t=>{
  const {service,fleet,db}=fixture(t)
  assert.equal((await service.check({...input,confirmed:false},'tester',true)).ok,false)
  const original=fleet.legacy.bridge.invoke
  let writes=0
  fleet.legacy.bridge.invoke=(action,payload)=>{
    if (action.endsWith('update')) {
      assert.equal(fleet.administrativePending(),true)
      writes++
      throw Error('sensitive transport details')
    }
    return original(action,payload)
  }
  const result=await service.check(input,'tester',true)
  assert.equal(result.errors[0].code,'SYSTEM_PORT_PIN_UNCERTAIN')
  assert.equal(writes,1)
  assert.equal(fleet.claimed,false)
  assert.equal(db.prepare('SELECT result FROM deploy_subnet_audit ORDER BY id DESC').get().result,'SYSTEM_PORT_PIN_UNCERTAIN')
})

test('a malformed read-back gateway or DNS is never stored as the ConfigDrive default',async t=>{
  // Review T140: the stored gateway/DNS feed every later ConfigDrive, so check their shape too.
  for(const bad of [{gateway:'not-an-ip'},{gateway:'192.0.2.300'},{dns:['bad']},{dns:['192.0.2.3','192.0.2.4','192.0.2.5','192.0.2.6']}]){
    const {service,fleet}=fixture(t)
    const original=fleet.legacy.bridge.invoke
    fleet.legacy.bridge.invoke=async(action,payload)=>{
      const reply=await original(action,payload)
      if(action.endsWith('update'))reply.result.verifiedNetwork={...reply.result.verifiedNetwork,...bad}
      return reply
    }
    const result=await service.check(input,'tester',true)
    assert.equal(result.ok,false,JSON.stringify(bad))
    assert.equal(result.errors.at(-1).code,'SYSTEM_PORT_PIN_UNCERTAIN')
    assert.equal(fleet.store.get(service.networkKey),null)
  }
  const {service,fleet}=fixture(t)
  assert.equal((await service.check(input,'tester',true)).ok,true)
  assert.equal(fleet.store.get(service.networkKey).gateway,'192.0.2.1')
})
