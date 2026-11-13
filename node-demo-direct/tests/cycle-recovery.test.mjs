import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'

// Isolated synthetic SQLite stores and in-memory transports; never connect to a host.
function rig(t) {
  const store=new Store(join(mkdtempSync(join(tmpdir(),'aidc-cycle-recovery-')),'test.sqlite'))
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic-node',inventoryOnly:true,registeredNode:true,disks:[]}
  const snapshot={node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'enroll',power_state:'power off'},vifs:[],checkedAt:new Date().toISOString()}
  let response={ok:true,snapshot}
  const calls=[]
  const ctl=new Controller({store,profile,hardwareEnabled:true,machine:{id:profile.nodeUuid,name:profile.nodeName,disks:[],gpus:[]},assets:[],evidence:[],bridge:{invoke:async action=>{calls.push(action);return structuredClone(response)}}})
  store.set('enrolled',true)
  t.after(()=>{ctl.shutdown();store.close()})
  return {store,ctl,snapshot,calls,setResponse:r=>{response=r}}
}
function job(store,action,status) {
  const id=randomUUID(),planId=randomUUID()
  store.plan({id:planId,action,cycleNumber:store.cycleNumber()})
  store.begin({id,action,title:'synthetic',planId,idem:randomUUID()})
  store.status(id,status,'SYNTHETIC_RESULT')
  return id
}
test('cycle completion uses same DB proof as startCycle even outside 100 displayed jobs',t=>{
  const {store,ctl}=rig(t)
  const recycle=job(store,'recycle','completed')
  for(let i=0;i<101;i++) job(store,'enroll','completed')
  assert.equal(store.jobs().some(j=>j.id===recycle),false)
  assert.equal(ctl.state().cycle.canStartNext,true)
  const next=ctl.startCycle({expectedCycleNumber:1,confirmed:true})
  assert.equal(next.cycle.number,2)
  assert.equal(next.cycle.canStartNext,false)
  assert.equal(next.cycle.history[0].recycleJobId,recycle)
  assert.equal(store.getJob(recycle).status,'completed')
})
test('latest failed recycle and unknown jobs cannot be erased by starting a cycle',t=>{
  const {store,ctl}=rig(t)
  job(store,'recycle','completed')
  job(store,'recycle','failed')
  assert.equal(ctl.state().cycle.canStartNext,false)
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/先完成/)
  job(store,'prepare','unknown')
  assert.throws(()=>ctl.startCycle({expectedCycleNumber:1,confirmed:true}),/結果未知/)
})
test('new-node prepare retry needs a fresh idle snapshot and preserves the source result',async t=>{
  const {store,ctl,snapshot}=rig(t)
  const id=job(store,'prepare','unknown')
  const stage=()=>ctl.state().stages.find(s=>s.id==='prepare')
  assert.equal(stage().enabled,false)
  for(const state of ['enroll','manage failed']) {
    snapshot.node.provision_state=state
    snapshot.node.clean_step={};snapshot.node.deploy_step={};snapshot.node.service_step={}
    await ctl.refresh()
    assert.equal(stage().enabled,true)
    assert.equal(stage().retryOf,id)
  }
  assert.equal(store.getJob(id).status,'unknown')
  assert.equal(store.getJob(id).result,'SYNTHETIC_RESULT')
  ctl.checkedAt=new Date(Date.now()-61000).toISOString()
  assert.equal(stage().enabled,false)
})
test('new-node retry cannot bypass another unknown action or active storage ownership',async t=>{
  const {store,ctl,snapshot}=rig(t)
  job(store,'prepare','failed')
  for(const key of ['reservation','target_power_state','target_provision_state','allocation_uuid','allocation_id','instance_uuid','instance_id','clean_step','deploy_step','service_step','maintenance']) {
    snapshot.node[key]='synthetic-busy'
    await ctl.refresh()
    assert.equal(ctl.state().stages.find(s=>s.id==='prepare').enabled,false,key)
    delete snapshot.node[key]
  }
  for(const key of ['clean_step','deploy_step','service_step']) {
    snapshot.node[key]={step:'synthetic-active-step'}
    await ctl.refresh()
    assert.equal(ctl.state().stages.find(s=>s.id==='prepare').enabled,false,key)
    delete snapshot.node[key]
  }
  job(store,'inspect','unknown')
  await ctl.refresh()
  assert.equal(ctl.state().stages.find(s=>s.id==='prepare').enabled,false)
})

test('new-node maintenance repair only prepares a new confirmed retry and retains the unknown source',async t=>{
  const {store,ctl,snapshot,calls}=rig(t)
  const id=job(store,'prepare','unknown')
  snapshot.node.maintenance=true
  for(const provisionState of ['enroll','manage failed']) {
    snapshot.node.provision_state=provisionState
    const plan=await ctl.prepare('prepare')
    assert.equal(plan.retryOf,id)
    assert.equal(plan.nodeUuid,ctl.profile.nodeUuid)
    assert.ok(plan.effects.some(effect=>effect.includes('只在本次執行確認後才補齊已核准 IPA') && effect.includes('maintenance') && effect.includes('不會自動重送')))
    assert.equal(store.getJob(id).status,'unknown')
    assert.equal(store.getJob(id).result,'SYNTHETIC_RESULT')
    assert.equal(store.getJob(id).retriedBy,undefined)
    assert.equal(snapshot.node.maintenance,true)
  }
  assert.deepEqual(calls,['snapshot','snapshot'])
  assert.equal(store.jobs().length,1)
  for(const key of ['reservation','target_power_state','target_provision_state','allocation_uuid','allocation_id','instance_uuid','instance_id','clean_step','deploy_step','service_step']) {
    snapshot.node[key]='synthetic-busy'
    await assert.rejects(ctl.prepare('prepare'),/閒置|狀態|步驟/)
    delete snapshot.node[key]
  }
  assert.ok(calls.every(action=>action==='snapshot'))
  assert.equal(store.getJob(id).status,'unknown')
})
test('failed snapshots expose fixed reason codes without trusting stale state or provider secrets',async t=>{
  const {store,ctl,setResponse}=rig(t)
  job(store,'prepare','unknown')
  await ctl.refresh()
  setResponse({ok:false,reason:'NEW_NODE_REDFISH_IDENTITY_CHANGED'})
  let state=await ctl.refresh()
  assert.match(state.connection.error,/NEW_NODE_REDFISH_IDENTITY_CHANGED/)
  assert.equal(state.machine.provisionState,'enroll')
  assert.equal(state.connection.historical,true)
  assert.equal(state.stages.find(s=>s.id==='prepare').enabled,false)
  setResponse({ok:false,reason:'https://user:secret@example.invalid/provider-error'})
  state=await ctl.refresh()
  assert.doesNotMatch(state.connection.error,/secret|example/)
})
