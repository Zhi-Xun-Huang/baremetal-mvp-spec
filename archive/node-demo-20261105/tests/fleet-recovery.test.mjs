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

function rig(t,handler) {
  const folder=mkdtempSync(join(tmpdir(),'aidc-fleet-recovery-'))
  const store=new Store(join(folder,'demo.sqlite')),calls=[]
  const bridgeFactory=profile=>new SshBridge({profile,transport:async(action,payload)=>{
    calls.push({action,payload,node:profile.nodeUuid})
    const custom=await handler?.(action,payload,profile)
    if(custom)return custom
    if(action==='old-node-preview')return {ok:true,oldNode:{...payload.oldNode,eligible:true,exists:true,snapshotDigest:'a'.repeat(64)}}
    if(action==='remove-old-node')return {ok:true,deleted:true,writesStarted:true}
    return {ok:false,writesStarted:false,reason:'SYN_UNSUPPORTED'}
  }})
  const legacy=new Controller({store,bridge:bridgeFactory(pilot),hardwareEnabled:true})
  const fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  function add(index=1) {
    const id=randomUUID()
    fleet.commitNode({nodeUuid:id,identity:{displayName:'Synthetic '+index,nodeName:'synthetic-'+index,
      bmcAddress:'https://192.168.100.'+(200+index),redfishSystemId:'/redfish/v1/Systems/1',
      mac:'02:11:22:33:44:'+String(index).padStart(2,'0'),ip:'192.168.100.'+(30+index),verifyCa:true}})
    return id
  }
  return {fleet,store,folder,calls,add}
}
function job(store,{action='prepare',status='unknown'}={}) {
  const p={id:randomUUID(),action,cycleNumber:store.cycleNumber()}
  store.plan(p)
  const j=store.begin({id:randomUUID(),action,title:'Synthetic '+action,planId:p.id,idem:randomUUID()})
  store.status(j.id,status,'SYN_RETAINED_RESULT')
  store.event(j.id,'warning','Synthetic original operation evidence')
  return j.id
}

test('own unknown permits fresh administrative deletion proof, not deletion or clearing the original job',async t=>{
  const {fleet,calls,add}=rig(t),id=add(),c=fleet.controllers.get(id),source=job(c.store)
  const before=c.store.jobs()
  const plan=await fleet.prepareNodeRemoval(id)
  assert.equal(plan.nodeUuid,id)
  assert.equal(plan.oldNode.nodeUuid,id)
  assert.equal(calls.at(-1).action,'old-node-preview')
  assert.equal(calls.filter(x=>x.action==='remove-old-node').length,0)
  assert.deepEqual(c.store.jobs(),before)
  assert.equal(c.store.unresolved().id,source)
  await assert.rejects(fleet.removeOldRecord({planId:plan.id,confirmation:'wrong confirmation'}))
  assert.equal(calls.filter(x=>x.action==='remove-old-node').length,0)
  assert.equal(c.store.unresolved().id,source)
})

test('unknown-job deletion requires eligible live proof and does not dispatch on failed preview',async t=>{
  const {fleet,calls,add}=rig(t,(action,payload)=>action==='old-node-preview'
    ?{ok:true,oldNode:{...payload.oldNode,eligible:false,exists:true,reason:'SYN_NODE_BUSY'}}:undefined)
  const id=add(),c=fleet.controllers.get(id),source=job(c.store)
  await assert.rejects(fleet.prepareNodeRemoval(id),/SYN_NODE_BUSY/)
  assert.equal(calls.filter(x=>x.action==='old-node-preview').length,1)
  assert.equal(calls.filter(x=>x.action==='remove-old-node').length,0)
  assert.equal(c.store.unresolved().id,source)
})

test('confirmed deletion archives roster while retaining unknown job, evidence and SQLite history',async t=>{
  const {fleet,store,folder,calls,add}=rig(t),id=add(),c=fleet.controllers.get(id),source=job(c.store)
  const before=c.store.jobs(),dbPath=join(folder,'nodes',id,'demo.sqlite')
  const p=await fleet.prepareNodeRemoval(id)
  assert.equal((await fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation})).deleted,true)
  assert.equal(calls.filter(x=>x.action==='remove-old-node').length,1)
  assert.equal(fleet.controllers.has(id),false)
  assert.ok(store.get('registeredNodes').find(x=>x.profile.nodeUuid===id).deletedAt)
  assert.ok(existsSync(dbPath))
  const retained=new Store(dbPath,{recover:false})
  try {
    assert.deepEqual(retained.jobs(),before)
    assert.equal(retained.getJob(source).status,'unknown')
  }finally{retained.close()}
})

test('another node unknown hardware result remains isolated and cannot be cleared by selected deletion',async t=>{
  const {fleet,calls,add}=rig(t),selected=add(1),other=add(2),c=fleet.controllers.get(other),source=job(c.store)
  await assert.rejects(fleet.prepareNodeRemoval(selected))
  assert.equal(calls.length,0)
  assert.equal(c.store.unresolved().id,source)
  assert.equal(c.store.getJob(source).status,'unknown')
})

test('running own work cannot be bypassed by administrative deletion',async t=>{
  const {fleet,calls,add}=rig(t),id=add(),c=fleet.controllers.get(id),source=job(c.store,{status:'running'})
  await assert.rejects(fleet.prepareNodeRemoval(id))
  assert.equal(calls.length,0)
  assert.equal(c.store.unresolved().id,source)
})

test('completed pilot may roll local cycle despite another node unknown, without hardware or history loss',async t=>{
  const {fleet,store,calls,add}=rig(t),other=add(),c=fleet.controllers.get(other),unknown=job(c.store)
  const recycled=job(store,{action:'recycle',status:'completed'}),oldJobs=store.jobs()
  assert.equal(fleet.state(pilot.nodeUuid).cycle.canStartNext,true)
  const next=await fleet.forNode(pilot.nodeUuid).startCycle({expectedCycleNumber:1,confirmed:true})
  assert.equal(next.cycle.number,2)
  assert.equal(calls.length,0)
  assert.deepEqual(store.jobs(),oldJobs)
  assert.equal(store.get('cycleArchives')[0].recycleJobId,recycled)
  assert.equal(c.store.unresolved().id,unknown)
  assert.equal(c.store.cycleNumber(),1)
  await assert.rejects(fleet.forNode(other).startCycle({expectedCycleNumber:1,confirmed:true}))
  assert.equal(c.store.unresolved().id,unknown)
})

test('a missing enrollment record is rechecked at execution and a reappearing UUID is not archived',async t=>{
  let previews=0
  const {fleet,store,calls,add}=rig(t,(action,payload)=>{
    if(action==='old-node-preview'){
      previews++
      return {ok:true,oldNode:{...payload.oldNode,...(previews===1?{reason:'OLD_NODE_ABSENT',eligible:false}:{eligible:true,snapshotDigest:'a'.repeat(64)})}}
    }
  })
  const id=add(),p=await fleet.prepareNodeRemoval(id)
  assert.equal(p.alreadyAbsent,true)
  const result=await fleet.removeOldRecord({planId:p.id,confirmation:p.confirmation})
  assert.equal(result.deleted,false);assert.equal(result.canPrepareAgain,true)
  assert.equal(previews,2);assert.equal(fleet.controllers.has(id),true)
  assert.equal(store.get('oldRemovalPending'),null)
  assert.equal(calls.filter(c=>c.action==='remove-old-node').length,0)
})

test('an administrative lock cannot silently return unchanged state as a successful new cycle',async t=>{
  const {fleet,store}=rig(t);job(store,{action:'recycle',status:'completed'});fleet.claimed=true
  await assert.rejects(fleet.forNode(pilot.nodeUuid).startCycle({expectedCycleNumber:1,confirmed:true}),/沒有儲存或開始新一輪/)
  assert.equal(store.cycleNumber(),1);assert.equal(store.get('cycleArchives',[]).length,0)
  fleet.claimed=false
})
