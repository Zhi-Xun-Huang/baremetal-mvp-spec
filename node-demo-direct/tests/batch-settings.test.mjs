import test from 'node:test'
import assert from 'node:assert/strict'
import { batchEnabledFromEnv, warnObsoleteFlags } from '../server/batch-settings.mjs'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'

const oldNames = ['DEPLOY','DISPATCH','INSPECT','READY','PREPARE','ERASE','IP','RECYCLE','ACCEPT','CYCLE','READY_WITH_IP','AUTO_DEPLOY']
  .map(name => 'AIDC_BATCH_' + name).concat(['AIDC_CUSTOMER_HOLD','AIDC_BURNIN_FROM_MANAGEABLE'])
const legacy = Object.fromEntries(oldNames.map(name => [name,'1']))

test('only the literal master value 1 enables every supported batch capability', () => {
  for (const value of [undefined,'','0','true','01','1']) {
    const env = value === undefined ? legacy : {...legacy, AIDC_BATCH:value}
    const expected = value === '1'
    const enabled = batchEnabledFromEnv(env)
    assert.equal(enabled,expected)
    const caps = Fleet.prototype.batchCapabilities.call({batchEnabled:enabled})
    const actions = ['Deploy','Dispatch','Inspect','Ready','Prepare','Erase','Ip','Recycle','Accept','Cycle','Approve','AutoDeploy']
    assert.deepEqual(caps,{...Object.fromEntries(actions.map(action=>['batch'+action,expected])),batchReadyWithIp:false})
  }
})

test('startup emits exactly one obsolete-name notice and never includes values', () => {
  const warnings=[]
  warnObsoleteFlags({AIDC_BATCH:'1'},msg=>warnings.push(msg))
  assert.deepEqual(warnings,[])
  warnObsoleteFlags(Object.fromEntries(oldNames.map(name=>[name,'synthetic-value'])),msg=>warnings.push(msg))
  assert.deepEqual(warnings,['已改用 AIDC_BATCH，以下舊變數不再生效：'+oldNames.join('、')])
})

test('master switch covers all batch routes and retired ready-ip endpoints always return 404',async t=>{
  const id='00000000-0000-4000-8000-000000000001'
  const api=createApi({batchEnabled:false},{port:0,auth:{getSessionFromRequest:()=>({username:'synthetic',csrf:'csrf'})}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const base='http://127.0.0.1:'+api.address().port+'/demo-api/'
  const post={method:'POST',headers:{'Content-Type':'application/json','X-Demo-CSRF':'csrf'},body:'{}'}
  const reads=['batch-deploy/batches','batch-deploy/templates','batch-deploy/batches/'+id,'batch/auto-deploy/'+id]
  const writes=['batch-deploy/preflight','batch-deploy/plans','batch-deploy/execute','batch-deploy/templates',
    ...['inspect','ready','prepare','erase','ip','recycle','auto-deploy'].flatMap(action=>
      ['preflight','plans'].map(endpoint=>'batch/'+action+'/'+endpoint)),
    ...['cancel','reconcile','close'].map(action=>'batch-deploy/batches/'+id+'/'+action),
    'batch/accept','batch/accept/preflight','batch/cycle','batch/cycle/preflight','batch/auto-deploy/execute']
  for(const path of reads) assert.equal((await fetch(base+path)).status,404,path)
  for(const path of writes) assert.equal((await fetch(base+path,post)).status,404,path)
  const retired=createApi({batchEnabled:true},{port:0,auth:{getSessionFromRequest:()=>({username:'synthetic',csrf:'csrf'})}})
  await new Promise(resolve=>retired.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>retired.close(resolve)))
  const url='http://127.0.0.1:'+retired.address().port+'/demo-api/batch/ready-ip/'
  for(const path of ['preflight','plans','execute',id+'/cancel']) assert.equal((await fetch(url+path,post)).status,404,path)
  assert.equal((await fetch(url+id)).status,404)
})
