import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { createApi } from '../server/server.mjs'
import { batchDigest } from '../server/batch-core.mjs'

function rig(t, { enabled=true, inventoryOnly=false }={}) {
  const folder=mkdtempSync(join(tmpdir(),'aidc-offline-removal-'))
  const store=new Store(join(folder,'demo.sqlite'))
  const rows=[1,2].map(index=>{
    const nodeUuid=randomUUID(), nodeName='synthetic-offline-'+index
    return {displayName:nodeName,profile:{nodeUuid,nodeName,network:'SYN-NET',subnet:'SYN-SUBNET',project:'SYN-PROJECT',
      mac:'02:00:00:00:00:0'+index,ip:'192.0.2.'+index,bmcAddress:'https://192.0.2.'+(10+index),
      redfishSystemId:'/redfish/v1/Systems/1',registeredNode:true,inventoryOnly,
      disks:inventoryOnly?[]:[{wwn:'eui.synthetic-shared',serial:'SYN',model:'SYN SSD',transport:'nvme',size_bytes:512000}],
      storageApproval:inventoryOnly?null:{reportSha256:'a'.repeat(64)}}}
  })
  store.set('registeredNodes',rows)
  const id=rows[0].profile.nodeUuid, second=rows[1].profile.nodeUuid
  const fixedIpPort={id:randomUUID(),ip:rows[0].profile.ip}
  const evidence={ node:{uuid:id,name:rows[0].profile.nodeName,provision_state:'active',power_state:'power on',
    fault:'power failure',maintenance:true,maintenance_reason:'Power state unavailable'},
    physicalPortId:randomUUID(),vifId:fixedIpPort.id,fixedIpPort,orphanPortIds:[] }
  const calls=[]
  const fake={unknown:false,deleted:false,present:true,noWriteRejection:false,finalReadConsoleChanged:false,console:false,
    recoveredAfterWrite:false,recoveredBeforeRetryWrite:false,online:false,renamed:false,partialEffects:null,
    leftoverPorts:[],deletedPorts:[],completedReceipt:null}
  const factory=()=>({ invoke:async(action,payload,emit)=>{
    calls.push({action,payload})
    if (action==='old-node-preview') return {ok:true,writesStarted:false,oldNode:{...payload.oldNode,reason:'OLD_NODE_ABSENT'}}
    if (action==='snapshot') return {ok:true,snapshot:{node:evidence.node,vifs:[],checkedAt:new Date().toISOString()}}
    if (action==='force-remove-preview') {
      if (fake.renamed) return {ok:false,writesStarted:false,reason:'NODE_IDENTITY_CHANGED'}
      const reason=fake.console ? 'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE'
        : fake.online ? 'OFFLINE_EVIDENCE_MISSING'
        : evidence.fixedIpPort.reservationDescription && payload?.retryPort?.id!==fixedIpPort.id ? 'IP_IN_USE_BY_PORT' : null
      return {ok:true,writesStarted:false,offlineRemoval:{available:!reason,reason,evidence:structuredClone(evidence)},
        snapshotDigest:reason ? null : batchDigest(evidence)}
    }
    const receipt={forced:true,releaseIp:payload.releaseIp,deleted:fake.deleted,
      reservedPort:payload.releaseIp?null:{id:fixedIpPort.id,ip:fixedIpPort.ip},
      leftoverPorts:fake.leftoverPorts,deletedPorts:payload.releaseIp?[fixedIpPort.id,...fake.deletedPorts]:fake.deletedPorts,
      nodePresent:fake.present && !fake.deleted,
      offlineEligible:fake.present && !fake.deleted ? !fake.online : null,partialEffects:fake.partialEffects,
      differences:fake.deleted?[]:[{code:'NODE_DELETE_NOT_CONFIRMED',id}]}
    if (action==='force-remove-reconcile') return {ok:true,writesStarted:false,result:receipt}
    assert.equal(action,'force_remove')
    emit({kind:'info',message:'SYNTHETIC RECORD ONLY'})
    if (fake.noWriteRejection) return {ok:false,jobStatus:'failed',writesStarted:false,reason:fake.noWriteRejection}
    if (payload.retryOf && fake.recoveredBeforeRetryWrite) {
      fake.online=true
      return {ok:false,jobStatus:'failed',writesStarted:false,reason:'LIVE_STATE_DRIFTED'}
    }
    if (fake.recoveredAfterWrite || fake.finalReadConsoleChanged) {
      fake.online=fake.recoveredAfterWrite
      fake.console=fake.finalReadConsoleChanged
      evidence.vifId=null
      evidence.fixedIpPort.reservationDescription='reserved: former synthetic-offline force-removed 2026-12-03 job '+payload.jobId
      fake.partialEffects={maintenanceSetByJob:true,maintenanceActive:true,vifDetached:true,
        fixedPort:{id:fixedIpPort.id,status:'reserved',description:evidence.fixedIpPort.reservationDescription},
        leftoverPorts:[randomUUID()]}
      return {ok:false,jobStatus:'unknown',writesStarted:true,
        reason:fake.online?'OFFLINE_EVIDENCE_MISSING':'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE'}
    }
    if (fake.unknown) throw new Error('synthetic lost response')
    fake.completedReceipt={...receipt,deleted:true,nodePresent:false,differences:[]}
    return {ok:true,jobStatus:'completed',writesStarted:true,result:fake.completedReceipt}
  }})
  const legacy=new Controller({store,bridge:factory(),hardwareEnabled:true})
  const fleet=new Fleet({legacy,folder,hardwareEnabled:true,bridgeFactory:factory,forceRemoveOffline:enabled})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  return {fleet,store,folder,legacy,controller:fleet.node(id),id,second,evidence,calls,fake}
}

const answer=plan=>({planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
const planFor=(r,options={})=>r.fleet.offlineRemoval(r.id,'plans',options)

test('default-off capability and endpoints never start a worker',async t=>{
  const r=rig(t,{enabled:false})
  assert.equal(r.fleet.state(r.id).capabilities.forceRemoveOffline,false)
  assert.equal(r.fleet.state(r.id).offlineRemoval.reason,'OFFLINE_REMOVAL_DISABLED')
  await assert.rejects(planFor(r),{code:'OFFLINE_REMOVAL_DISABLED'})
  assert.deepEqual(r.calls,[])
})

test('pilot has the fixed NOT_REMOVABLE reason and keeps its normal controller callback',async t=>{
  const r=rig(t)
  const pilotId=r.legacy.profile.nodeUuid
  assert.equal(r.fleet.state(pilotId).offlineRemoval.reason,'NOT_REMOVABLE')
  assert.equal(r.legacy.onNodeDeleted,undefined)
  await assert.rejects(r.fleet.offlineRemoval(pilotId,'plans',{}),{code:'NOT_REMOVABLE'})
  assert.equal((await r.fleet.offlineRemoval(pilotId,'eligibility',{})).available,false)
  await assert.rejects(r.fleet.offlineRemoval(pilotId,'execute',answer({id:randomUUID(),confirmation:'synthetic'})),{code:'NOT_REMOVABLE'})
  assert.deepEqual(r.calls,[])
})

test('ordinary refresh throttles the offline preview, plan and confirmation still read fresh',async t=>{
  const r=rig(t)
  await r.controller.refresh()
  await r.controller.refresh()
  assert.deepEqual(r.calls.map(call=>call.action),['snapshot','force-remove-preview','snapshot'])
  const plan=await planFor(r)
  r.fake.noWriteRejection='OFFLINE_WRITE_REJECTED'
  await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.deepEqual(r.calls.slice(3).map(call=>call.action),['force-remove-preview','force-remove-preview','force_remove'])
})

test('inventory-only eligible with an explicit confirm and an immutable IP choice',async t=>{
  const r=rig(t,{inventoryOnly:true})
  const view=await r.fleet.offlineRemoval(r.id,'eligibility',{})
  assert.equal(view.available,true)
  assert.deepEqual(r.fleet.state(r.id).offlineRemoval,view)
  const plan=await planFor(r)
  assert.equal(plan.releaseIp,false)
  assert.equal(plan.snapshot.node.provision_state,'active')
  assert.ok(plan.warnings.some(w=>w.includes('console')))
  const input=answer(plan)
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',{...input,releaseIp:true}),{code:'OFFLINE_REQUEST_INVALID'})
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',{...input,exclusiveWindow:false}),{code:'OFFLINE_CONFIRMATION_INVALID'})
  await assert.rejects(r.controller.execute(input),{code:'OFFLINE_REQUEST_INVALID'})
  assert.equal(r.controller.store.getPlan(plan.id).consumed,false)
  assert.equal(r.calls.some(x=>x.action==='force_remove'),false)
})

test('worker preview drift rejects confirmation without a job or write',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.evidence.node.provision_state='clean failed'
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',answer(plan)),{code:'LIVE_STATE_DRIFTED'})
  assert.deepEqual(r.controller.store.jobs(),[])
  assert.equal(r.controller.store.getPlan(plan.id).consumed,false)
  assert.ok(r.calls.every(x=>x.action==='force-remove-preview'))
})

test('running and unknown jobs block new force-removal plans',async t=>{
  const r=rig(t), s=r.controller.store
  const p={id:randomUUID(),action:'inspect'}
  s.plan(p)
  const j=s.begin({id:randomUUID(),action:p.action,title:'synthetic',planId:p.id,idem:randomUUID()})
  for (const status of ['running','unknown']) {
    s.status(j.id,status)
    await assert.rejects(planFor(r),{code:'JOB_IN_PROGRESS'})
  }
  assert.deepEqual(r.calls,[])
})

test('customer hold and batch participation block even after a plan was made',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.controller.store.set('burninOpen',{origin:'active'})
  await assert.rejects(planFor(r),{code:'OFFLINE_CUSTOMER_HOLD'})
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',answer(plan)),{code:'OFFLINE_CUSTOMER_HOLD'})
  r.controller.store.set('burninOpen',null)
  r.fleet.batchNodeReserved=id=>id===r.id
  await assert.rejects(planFor(r),{code:'BATCH_NODE_RESERVED'})
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',answer(plan)),{code:'BATCH_NODE_RESERVED'})
  assert.equal(r.controller.store.getPlan(plan.id).consumed,false)
  assert.ok(r.calls.every(x=>x.action==='force-remove-preview'))
})

test('successful removal archives the machine, WWN and receipt without deleting job history',async t=>{
  const r=rig(t), nodes={nodeUuids:[r.id,r.second]}
  assert.ok(r.fleet.batchPreflight(nodes,'erase').nodes[1].reasons.some(x=>x.code==='BATCH_DUPLICATE_DISK_WWN'))
  const plan=await planFor(r,{releaseIp:true})
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  await setImmediate()
  assert.equal(r.fleet.controllers.has(r.id),false)
  assert.ok(r.store.get('registeredNodes').find(row=>row.profile.nodeUuid===r.id).deletedAt)
  assert.ok(!r.fleet.state(r.second).assets.some(asset=>asset.machine.id===r.id))
  assert.ok(!r.fleet.batchPreflight(nodes,'erase').nodes[1].reasons.some(x=>x.code==='BATCH_DUPLICATE_DISK_WWN'))
  const archived=new Store(join(r.folder,'nodes',r.id,'demo.sqlite'),{recover:false})
  t.after(()=>archived.close())
  assert.equal(archived.getJob(jobId).status,'completed')
  assert.equal(archived.get('offlineRemovalReceipt:'+jobId).releaseIp,true)
  assert.ok(archived.jobs()[0].events.some(e=>e.message==='SYNTHETIC RECORD ONLY'))
  assert.deepEqual(r.calls.map(call=>call.action),['force-remove-preview','force-remove-preview','force_remove'])
})

test('HTTP reconcile returns the stored completed receipt after archiving without bridge or database writes',async t=>{
  const r=rig(t)
  r.fake.leftoverPorts=[randomUUID()]
  r.fake.deletedPorts=[randomUUID()]
  const plan=await planFor(r)
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.fleet.controllers.has(r.id),false)
  const path=join(r.folder,'nodes',r.id,'demo.sqlite')
  const original=readFileSync(path)
  const rootChanges=()=>r.store.db.prepare('SELECT total_changes() AS count').get().count
  const originalChanges=rootChanges(), calls=r.calls.length

  const csrf='synthetic-csrf'
  const api=createApi(r.fleet,{auth:{getSessionFromRequest:req=>
    req.headers.cookie==='synthetic-session' ? {username:'synthetic-operator',csrf} : null}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const url='http://127.0.0.1:'+api.address().port+'/demo-api/offline-removal/reconcile'
  const post=(headers={})=>fetch(url,{method:'POST',headers:{
    'content-type':'application/json','x-demo-node':r.id,'x-demo-csrf':csrf,cookie:'synthetic-session',...headers},
    body:JSON.stringify({jobId})})
  assert.equal((await post({cookie:''})).status,401)
  assert.equal((await post({'x-demo-csrf':'wrong'})).status,403)
  assert.equal((await post({'x-demo-node':r.second})).status,409)

  for(const enabled of [true,false]) {
    r.fleet.forceRemoveOffline=enabled
    const result=await post()
    assert.equal(result.status,200)
    assert.deepEqual(await result.json(),{jobId,status:'completed',receipt:r.fake.completedReceipt})
  }
  assert.equal(r.calls.length,calls)
  assert.deepEqual(readFileSync(path),original)
  assert.equal(rootChanges(),originalChanges)
})

test('archived reconciliation requires a local completed force-remove job with a verified receipt',async t=>{
  const r=rig(t), s=r.controller.store
  const cases=[
    {action:'prepare',status:'completed',receipt:{forced:true,deleted:true}},
    {action:'force_remove',status:'failed',receipt:{forced:true,deleted:true}},
    {action:'force_remove',status:'completed'},
    {action:'force_remove',status:'completed',receipt:{forced:true,deleted:false}},
    {action:'force_remove',status:'completed',receipt:{forced:1,deleted:true}},
  ]
  const invalidJobIds=cases.map(({action,status,receipt})=>{
    const planId=randomUUID()
    s.plan({id:planId,action})
    const {id}=s.begin({id:randomUUID(),action,title:action,planId,idem:randomUUID()})
    s.status(id,status)
    if(receipt) s.set('offlineRemovalReceipt:'+id,receipt)
    return id
  })
  const plan=await planFor(r)
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  const calls=r.calls.length
  const unavailable={code:'OFFLINE_RECONCILE_UNAVAILABLE',status:409}
  for (const id of [...invalidJobIds,randomUUID()])
    await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId:id}),unavailable)
  await assert.rejects(r.fleet.offlineRemoval(randomUUID(),'reconcile',{jobId}),unavailable)
  await assert.rejects(r.fleet.offlineRemoval(r.second,'reconcile',{jobId}),{code:'OFFLINE_RECONCILE_INVALID'})
  for (const input of [{jobId,nodeUuid:r.id},{jobId:'invalid'},{}])
    await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',input),{code:'OFFLINE_REQUEST_INVALID',status:400})
  r.fleet.hardwareEnabled=false
  await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId}),{code:'OFFLINE_REMOVAL_DISABLED'})
  r.fleet.hardwareEnabled=true
  r.fleet.shutdown()
  await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId}),{code:'OFFLINE_STATE_UNAVAILABLE'})
  assert.equal(r.calls.length,calls)
})

test('unknown result stays fenced until dedicated readback confirms deletion',async t=>{
  const r=rig(t), plan=await planFor(r), input=answer(plan)
  r.fake.unknown=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',input)
  await setImmediate()
  assert.equal(r.controller.store.getJob(jobId).status,'unknown')
  assert.deepEqual(await r.fleet.offlineRemoval(r.id,'execute',input),{jobId})
  await assert.rejects(planFor(r),{code:'JOB_IN_PROGRESS'})
  await r.controller.resumeJob(jobId)
  const pending=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})
  assert.deepEqual(pending,{jobId,status:'unknown',differences:[{code:'NODE_DELETE_NOT_CONFIRMED',id:r.id}],
    retryAllowed:true,resolutionAllowed:false})
  assert.equal(r.controller.store.getJob(jobId).status,'unknown')
  r.fake.deleted=true
  const done=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})
  assert.equal(done.status,'completed')
  assert.deepEqual(done.receipt.reservedPort,r.evidence.fixedIpPort)
  assert.equal(r.fleet.controllers.has(r.id),false)
  assert.deepEqual(r.calls.map(call=>call.action),
    ['force-remove-preview','force-remove-preview','force_remove','force-remove-reconcile','force-remove-reconcile'])
})

test('console change requires readback, a new digest and distinct confirmation for explicit retry',async t=>{
  const r=rig(t), plan=await planFor(r)
  const profileHash=r.controller.profileHash
  r.fake.finalReadConsoleChanged=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.controller.store.getJob(jobId).result,'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE')
  await assert.rejects(planFor(r,{retryOf:jobId}),{code:'OFFLINE_RETRY_REQUIRES_READBACK'})
  await assert.rejects(r.fleet.prepareRegistrationEdit(r.id,{}),{code:'OFFLINE_REMOVAL_UNRESOLVED'})
  await assert.rejects(r.fleet.executeRegistrationEdit(r.id,{}),{code:'OFFLINE_REMOVAL_UNRESOLVED'})
  const profile={...r.controller.profile,ramdisk:randomUUID()}
  r.controller.profile=profile
  r.controller.profileHash=batchDigest(profile)
  assert.notEqual(r.controller.profileHash,profileHash)
  r.fake.console=false
  r.fake.finalReadConsoleChanged=false
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).retryAllowed,true)
  assert.equal(r.fleet.state(r.id).jobs[0].offlineRemovalRetryAllowed,true)
  r.controller.profile={...profile,ip:'192.0.2.99'}
  assert.equal(r.fleet.state(r.id).jobs[0].offlineRemovalRetryAllowed,false)
  await assert.rejects(planFor(r,{retryOf:jobId}),{code:'OFFLINE_RETRY_REQUIRES_READBACK'})
  await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId}),{code:'OFFLINE_RECONCILE_INVALID'})
  r.controller.profile=profile
  await assert.rejects(planFor(r),{code:'JOB_IN_PROGRESS'})
  const retry=await planFor(r,{retryOf:jobId})
  assert.equal(retry.retryOf,jobId)
  assert.notEqual(retry.confirmation,plan.confirmation)
  assert.notEqual(retry.snapshotDigest,plan.snapshotDigest)
  assert.equal(r.controller.store.getJob(jobId).retried_by,null)
  await assert.rejects(r.fleet.offlineRemoval(r.id,'execute',{...answer(retry),confirmation:plan.confirmation}),
    {code:'OFFLINE_CONFIRMATION_INVALID'})
  const next=await r.fleet.offlineRemoval(r.id,'execute',answer(retry))
  await setImmediate()
  assert.equal(r.fleet.controllers.has(r.id),false)
  const archived=new Store(join(r.folder,'nodes',r.id,'demo.sqlite'),{recover:false})
  t.after(()=>archived.close())
  assert.equal(archived.getJob(jobId).retried_by,next.jobId)
  assert.equal(archived.getJob(next.jobId).status,'completed')
  const writes=r.calls.filter(call=>call.action==='force_remove')
  assert.equal(writes.length,2)
  assert.equal(writes[1].payload.retryPort.id,r.evidence.fixedIpPort.id)
  assert.equal(writes[1].payload.retryPort.jobId,jobId)
})

test('a missing node with inconclusive port state does not authorize retry',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.fake.unknown=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).retryAllowed,true)
  r.fake.present=false
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).retryAllowed,false)
  await assert.rejects(planFor(r,{retryOf:jobId}),{code:'OFFLINE_RETRY_REQUIRES_READBACK'})
  assert.equal(r.controller.store.getJob(jobId).status,'unknown')
})

test('disabled feature and a later administrative fence leave read-only reconciliation available',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.fake.unknown=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  r.fleet.forceRemoveOffline=false
  r.controller.forceRemoveOffline=false
  r.fleet.batchNodeReserved=()=>true
  r.store.set('oldRemovalPending',randomUUID())
  const pending=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})
  assert.equal(pending.retryAllowed,false)
  await assert.rejects(planFor(r,{retryOf:jobId}),{code:'OFFLINE_REMOVAL_DISABLED'})
  r.fake.deleted=true
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).status,'completed')
  assert.equal(r.fleet.controllers.has(r.id),false)
  assert.equal(r.calls.filter(call=>call.action==='force_remove').length,1)
})

test('definitive first-write refusal is failed, releases the fence and allows a new plan',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.fake.noWriteRejection='OFFLINE_WRITE_REJECTED'
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.controller.store.getJob(jobId).status,'failed')
  assert.equal(r.controller.store.unresolved(),null)
  assert.equal(r.fleet.state(r.id).jobs[0].result,'OFFLINE_WRITE_REJECTED')
  assert.notEqual((await planFor(r)).id,plan.id)
})

test('read failure before writes has a retryable failed reason, not an unknown result',async t=>{
  const r=rig(t), plan=await planFor(r)
  r.fake.noWriteRejection='CLI_READ_FAILED'
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.controller.store.getJob(jobId).status,'failed')
  assert.equal(r.controller.store.getJob(jobId).result,'OFFLINE_FAILED_NO_WRITE')
  assert.equal(r.controller.store.unresolved(),null)
})

test('eligibility surfaces the worker reason when the Ironic node was renamed',async t=>{
  const r=rig(t)
  r.fake.renamed=true
  assert.equal((await r.fleet.offlineRemoval(r.id,'eligibility',{})).reason,'NODE_IDENTITY_CHANGED')
  await assert.rejects(planFor(r),{code:'NODE_IDENTITY_CHANGED'})
})

async function recoverOnline(t) {
  const r=rig(t,{inventoryOnly:true}),plan=await planFor(r)
  r.fake.recoveredAfterWrite=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.controller.store.getJob(jobId).result,'OFFLINE_EVIDENCE_MISSING')
  return {...r,jobId}
}

async function planRetryAfterPartialEffects(t) {
  const r=rig(t,{inventoryOnly:true}),plan=await planFor(r)
  r.fake.finalReadConsoleChanged=true
  const {jobId:sourceId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  assert.equal(r.controller.store.getJob(sourceId).status,'unknown')
  assert.ok(r.fake.partialEffects.vifDetached)
  r.fake.console=false
  r.fake.finalReadConsoleChanged=false
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:sourceId})).retryAllowed,true)
  const retry=await planFor(r,{retryOf:sourceId})
  return {...r,sourceId,retry}
}

test('drift before retry writes restores the original fence until partial effects are resolved',async t=>{
  const r=await planRetryAfterPartialEffects(t),s=r.controller.store
  r.fake.recoveredBeforeRetryWrite=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(r.retry))
  assert.equal(s.getJob(jobId).status,'failed')
  assert.equal(s.getJob(jobId).result,'LIVE_STATE_DRIFTED')
  assert.equal(s.getJob(jobId).retry_of,r.sourceId)
  assert.equal(s.getJob(r.sourceId).retried_by,null)
  assert.equal(s.unresolved().id,r.sourceId)
  assert.ok(s.jobs().find(job=>job.id===jobId).events.some(event=>event.message==='原工作 '+r.sourceId+' 恢復為待核對。'))
  assert.equal(r.fleet.state(r.id).jobs.find(job=>job.id===r.sourceId).offlineRemovalRetryAllowed,false)
  // Even when the administrator restores the machine to a state that permits stage 9,
  // the original unknown job must still block it until readback and acknowledgment.
  Object.assign(r.evidence.node,{provision_state:'manageable',power_state:'power off',maintenance:false,
    reservation:null,target_provision_state:null,target_power_state:null,allocation_uuid:null,instance_uuid:null})
  r.fake.partialEffects.maintenanceActive=false
  await assert.rejects(r.fleet.forNode(r.id).prepare('decommission'),/上次未完成/)
  const before=r.calls.length
  const review=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.sourceId})
  assert.equal(review.resolutionAllowed,true)
  const done=await r.fleet.offlineRemoval(r.id,'resolve',{jobId:r.sourceId,confirmation:review.resolutionConfirmation})
  assert.equal(done.resolution,'operator_closed_partial')
  assert.deepEqual(r.calls.slice(before).map(call=>call.action),['force-remove-reconcile','force-remove-reconcile'])
  assert.equal(s.unresolved(),null)
  assert.equal((await r.fleet.forNode(r.id).prepare('decommission')).action,'decommission')
})

test('retry first-write refusal restores the original job and it can be retried again after readback',async t=>{
  const r=await planRetryAfterPartialEffects(t),s=r.controller.store
  r.fake.noWriteRejection='OFFLINE_WRITE_REJECTED'
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(r.retry))
  assert.equal(s.getJob(jobId).status,'failed')
  assert.equal(s.getJob(jobId).result,'OFFLINE_WRITE_REJECTED')
  assert.equal(s.getJob(r.sourceId).retried_by,null)
  assert.equal(s.unresolved().id,r.sourceId)
  await assert.rejects(planFor(r,{retryOf:r.sourceId}),{code:'OFFLINE_RETRY_REQUIRES_READBACK'})
  await assert.rejects(planFor(r,{retryOf:jobId}),{code:'JOB_IN_PROGRESS'})
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.sourceId})).retryAllowed,true)
  assert.equal(r.fleet.state(r.id).jobs.find(job=>job.id===r.sourceId).offlineRemovalRetryAllowed,true)
  assert.equal(r.fleet.state(r.id).jobs.find(job=>job.id===jobId).offlineRemovalRetryAllowed,false)
  const next=await planFor(r,{retryOf:r.sourceId})
  r.fake.noWriteRejection=false
  const {jobId:completed}=await r.fleet.offlineRemoval(r.id,'execute',answer(next))
  assert.equal(r.fleet.controllers.has(r.id),false)
  const archived=new Store(join(r.folder,'nodes',r.id,'demo.sqlite'),{recover:false})
  t.after(()=>archived.close())
  assert.equal(archived.getJob(r.sourceId).retried_by,completed)
  assert.equal(archived.getJob(jobId).retry_of,r.sourceId)
  assert.equal(archived.getJob(completed).status,'completed')
})

test('retry with a possible write keeps the fence on the replacement unknown job',async t=>{
  const r=await planRetryAfterPartialEffects(t),s=r.controller.store
  r.fake.finalReadConsoleChanged=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(r.retry))
  assert.equal(s.getJob(jobId).status,'unknown')
  assert.equal(s.getJob(r.sourceId).retried_by,jobId)
  assert.equal(s.unresolved().id,jobId)
  await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.sourceId}),{code:'OFFLINE_RECONCILE_INVALID'})
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).status,'unknown')
})

test('failure to restore the source rolls back the retry failure and its event',async t=>{
  const r=await planRetryAfterPartialEffects(t),s=r.controller.store
  const {id}=s.begin({id:randomUUID(),action:'force_remove',title:r.retry.title,
    planId:r.retry.id,idem:randomUUID(),retryOf:r.sourceId})
  s.status(id,'running')
  s.db.exec(`CREATE TEMP TRIGGER fail_fence_restore BEFORE UPDATE OF retried_by ON jobs
    WHEN OLD.retried_by IS NOT NULL AND NEW.retried_by IS NULL
    BEGIN SELECT RAISE(ABORT,'synthetic restore failure'); END`)
  assert.throws(()=>s.failOfflineRemovalWithoutWrite(id,'LIVE_STATE_DRIFTED','synthetic failure'),/synthetic restore failure/)
  assert.equal(s.getJob(id).status,'running')
  assert.equal(s.getJob(r.sourceId).retried_by,id)
  assert.equal(s.unresolved().id,id)
  assert.deepEqual(s.jobs().find(job=>job.id===id).events,[])
})

test('operator closes partial offline removal with only reads and resumes normal stage 9',async t=>{
  const r=await recoverOnline(t)
  r.controller.forceRemoveOffline=false
  await assert.rejects(r.fleet.forNode(r.id).prepare('decommission'))
  const before=r.calls.length
  const review=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.jobId})
  assert.equal(review.resolutionAllowed,true)
  assert.equal(review.retryAllowed,false)
  assert.deepEqual(review.partialEffects,r.fake.partialEffects)
  assert.match(review.resolutionConfirmation,new RegExp(r.jobId))
  const done=await r.fleet.offlineRemoval(r.id,'resolve',{jobId:r.jobId,confirmation:review.resolutionConfirmation})
  assert.deepEqual(done,{jobId:r.jobId,status:'failed',resolution:'operator_closed_partial',partialEffects:r.fake.partialEffects})
  assert.deepEqual(r.calls.slice(before).map(call=>call.action),['force-remove-reconcile','force-remove-reconcile'])
  assert.equal(r.controller.store.unresolved(),null)
  assert.equal(r.fleet.state(r.id).jobs[0].resolution,'operator_closed_partial')
  assert.equal(r.fleet.state(r.id).jobs[0].offlineRemovalRetryAllowed,false)
  assert.match(r.controller.store.jobs()[0].events.at(-1).message,/解除 maintenance.*保留 port.*第 8／9 步/)
  // The fixture models the administrator handling maintenance before ordinary stage 9.
  Object.assign(r.evidence.node,{provision_state:'manageable',power_state:'power off',maintenance:false,
    reservation:null,target_provision_state:null,target_power_state:null,allocation_uuid:null,instance_uuid:null})
  assert.equal((await r.fleet.forNode(r.id).prepare('decommission')).action,'decommission')
})

test('operator resolution rejects wrong text, expired evidence and changed effects',async t=>{
  const r=await recoverOnline(t)
  t.mock.timers.enable({apis:['Date']})
  const review=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.jobId})
  const count=r.calls.length
  await assert.rejects(r.fleet.offlineRemoval(r.id,'resolve',{jobId:r.jobId,confirmation:'wrong'}),
    {code:'OFFLINE_RESOLUTION_CONFIRMATION_INVALID'})
  const input={jobId:r.jobId,confirmation:review.resolutionConfirmation}
  t.mock.timers.tick(120_000)
  await assert.rejects(r.fleet.offlineRemoval(r.id,'resolve',input),{code:'OFFLINE_RESOLUTION_REQUIRES_READBACK'})
  assert.equal(r.calls.length,count)
  await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.jobId})
  r.fake.partialEffects.maintenanceActive=false
  await assert.rejects(r.fleet.offlineRemoval(r.id,'resolve',input),{code:'OFFLINE_RESOLUTION_REQUIRES_READBACK'})
  assert.equal(r.controller.store.getJob(r.jobId).status,'unknown')
  assert.deepEqual(r.calls.slice(count).map(call=>call.action),['force-remove-reconcile','force-remove-reconcile'])
})

test('operator resolution never closes a node that disappeared after the first readback',async t=>{
  const r=await recoverOnline(t)
  const review=await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.jobId})
  r.fake.deleted=true
  await assert.rejects(r.fleet.offlineRemoval(r.id,'resolve',{jobId:r.jobId,confirmation:review.resolutionConfirmation}),
    {code:'OFFLINE_RESOLUTION_REQUIRES_READBACK'})
  assert.equal(r.controller.store.getJob(r.jobId).status,'unknown')
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId:r.jobId})).status,'completed')
})

test('HTTP registration fencing and partial resolution use the selected node and CSRF',async t=>{
  const r=await recoverOnline(t)
  r.controller.forceRemoveOffline=false
  const api=createApi(r.fleet)
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const origin='http://127.0.0.1:'+api.address().port
  const bootstrap=await (await fetch(origin+'/demo-api/bootstrap',{headers:{'x-demo-node':r.id}})).json()
  const post=(path,value,csrf=bootstrap.csrf,node=r.id)=>fetch(origin+'/demo-api/'+path,{
    method:'POST',headers:{'content-type':'application/json','x-demo-node':node,'x-demo-csrf':csrf},
    body:JSON.stringify(value)})
  const edit=await post('onboarding/registration/prepare',{})
  assert.equal(edit.status,409)
  assert.equal((await edit.json()).code,'OFFLINE_REMOVAL_UNRESOLVED')
  const read=await post('offline-removal/reconcile',{jobId:r.jobId})
  assert.equal(read.status,200)
  const review=await read.json()
  const input={jobId:r.jobId,confirmation:review.resolutionConfirmation}
  assert.equal((await post('offline-removal/resolve',input,'wrong')).status,403)
  assert.equal((await post('offline-removal/resolve',input,bootstrap.csrf,r.second)).status,409)
  const done=await post('offline-removal/resolve',input)
  assert.equal(done.status,200)
  assert.equal((await done.json()).resolution,'operator_closed_partial')
  assert.equal(r.calls.filter(call=>call.action==='force_remove').length,1)
})

test('a pre-T205c plan can bind legacy evidence while its original profile still matches',async t=>{
  const r=rig(t)
  const plan=await planFor(r)
  const frozen=r.controller.store.getPlan(plan.id)
  delete frozen.offlineIdentity
  frozen.profileHash=r.controller.profileHash
  r.controller.store.db.prepare('UPDATE plans SET value=? WHERE id=?').run(JSON.stringify(frozen),plan.id)
  r.fake.unknown=true
  const {jobId}=await r.fleet.offlineRemoval(r.id,'execute',answer(plan))
  const originalHash=r.controller.profileHash
  r.controller.profileHash='new baseline hash'
  await assert.rejects(r.fleet.offlineRemoval(r.id,'reconcile',{jobId}),{code:'OFFLINE_RECONCILE_INVALID'})
  r.controller.profileHash=originalHash
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).retryAllowed,true)
  r.controller.profileHash='new baseline hash'
  assert.equal((await r.fleet.offlineRemoval(r.id,'reconcile',{jobId})).retryAllowed,true)
})

test('already-absent administrative path still only reads Ironic and archives the Demo card',async t=>{
  const r=rig(t)
  const plan=await r.fleet.prepareNodeRemoval(r.id)
  assert.equal(plan.alreadyAbsent,true)
  assert.equal((await r.fleet.removeOldRecord({planId:plan.id,confirmation:plan.confirmation})).deleted,true)
  assert.ok(!r.fleet.controllers.has(r.id))
  assert.deepEqual(r.calls.map(call=>call.action),['old-node-preview','old-node-preview'])
})

test('HTTP preview requires CSRF and only uses the selected node',async t=>{
  const r=rig(t)
  const api=createApi(r.fleet)
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const origin='http://127.0.0.1:'+api.address().port
  const bootstrap=await (await fetch(origin+'/demo-api/bootstrap',{headers:{'x-demo-node':r.id}})).json()
  const path=origin+'/demo-api/offline-removal/plans'
  const headers={'content-type':'application/json','x-demo-node':r.id}
  assert.equal((await fetch(path,{method:'POST',headers,body:'{}'})).status,403)
  headers['x-demo-csrf']=bootstrap.csrf
  assert.equal((await fetch(path,{method:'POST',headers,body:'{' })).status,400)
  assert.equal((await fetch(path,{method:'POST',headers,body:JSON.stringify({nodeUuid:r.second})})).status,400)
  const response=await fetch(path,{method:'POST',headers,body:'{}'})
  assert.equal(response.status,200)
  const plan=await response.json()
  assert.equal(plan.nodeUuid,r.id)
  const input=answer(plan)
  const run=async(value=input, node=r.id)=>fetch(origin+'/demo-api/offline-removal/execute',{
    method:'POST',headers:{...headers,'x-demo-node':node},body:JSON.stringify(value)})
  const execution=await run()
  assert.equal(execution.status,202)
  const job=await execution.json()
  await setImmediate()
  assert.equal(r.fleet.controllers.has(r.id),false)
  const replay=await run()
  assert.equal(replay.status,202)
  assert.deepEqual(await replay.json(),job)
  assert.equal((await run({...input,confirmation:'wrong'})).status,409)
  assert.equal((await run(input,r.second)).status,409)
  assert.equal(r.calls.filter(call=>call.action==='force_remove').length,1)
})
