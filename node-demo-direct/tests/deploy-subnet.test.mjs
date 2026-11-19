import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Store} from '../server/store.mjs'
import {DeploySubnet} from '../server/deploy-subnet.mjs'
import {createApi} from '../server/server.mjs'

const pools=[{start:'192.0.2.10',end:'192.0.2.20'}]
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
    return {ok:true,view:{poolsDigest:'v1'},result:{...result,...(action.endsWith('update')?{poolsDigest:'v2'}:{})}}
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
  assert.ok(calls.every(action=>action==='deploy-subnet-preview'))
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
  assert.equal(result.errors[0].code,'SUBNET_RESULT_UNCERTAIN')
  assert.equal(writes,1)
  assert.equal(fleet.claimed,false)
  assert.equal(db.prepare('SELECT result FROM deploy_subnet_audit ORDER BY id DESC').get().result,'SUBNET_RESULT_UNCERTAIN')
})
