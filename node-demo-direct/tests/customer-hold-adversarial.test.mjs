import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SshBridge } from '../server/bridge.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Store } from '../server/store.mjs'
import { createApi } from '../server/server.mjs'
import { CUSTOMER_HOLD_INCONSISTENT, CUSTOMER_HOLD_REASON, customerHoldFenced } from '../server/domain.mjs'
import { deferred } from './helpers/batch-rig.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const confirmation = (plan, fields={}) => ({
  planId:plan.id, idempotencyKey:randomUUID(), ...(plan.action==='hold_release' ? {releaseAcknowledged:true} :
    {confirmation:plan.confirmation,exclusiveWindow:true,...(plan.action==='hold_start'?{customerDowntime:true}:{})}),...fields,
})
async function until(predicate) {
  for (let attempt=0;attempt<300;attempt++) {
    if (predicate()) return
    await new Promise(resolve=>setTimeout(resolve,5))
  }
  assert.fail('synthetic hold job did not settle')
}

function fixture(t) {
  const folder=mkdtempSync(join(tmpdir(),'aidc-customer-hold-')),store=new Store(join(folder,'demo.sqlite'))
  const image={id:randomUUID(),name:'Synthetic OS'}
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic-node',inventoryOnly:false,registeredNode:true,disks:[],approvedImages:[image],
    bmcAddress:'https://192.168.255.250',redfishSystemId:'/redfish/v1/Systems/Synthetic',
    mac:'02:00:00:00:00:01',ip:'192.168.255.249'}
  const vif=randomUUID()
  const node={uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'active',power_state:'power on',
    automated_clean:true,disable_power_off:true,deploy_interface:'direct',boot_interface:'ipxe',maintenance:false,
    image_source:image.id,instanceInfoHash:sha('original'),target_raid_config:{logical_disks:[{raid_level:'1',size_gb:'MAX'}]}}
  const vifs=[{ID:vif}], calls=[]
  const payload=JSON.stringify({node_uuid:profile.nodeUuid,instance_info:{image_source:image.id,synthetic:'SYN_PRIVATE'},
    configdrive_sha256:sha('SYN_CONFIGDRIVE'),vif_id:vif,disable_power_off:true,deploy_interface:'direct',
    boot_interface:'ipxe',power_state:'power on',provision_state:'active',saved_at:new Date().toISOString(),
    target_raid_config:node.target_raid_config})
  const sealed={payload,sha256:sha(payload)}
  const snapshot=()=>({node:structuredClone(node),vifs:structuredClone(vifs),checkedAt:new Date().toISOString()})
  const control={capture:null,restore:null,resume:null}
  const bridge={
    async invoke(action,input) {
      calls.push({action,input})
      if (action==='snapshot') return {ok:true,snapshot:snapshot()}
      if (action==='hold_capture') return control.capture ? await control.capture.promise : {ok:true,backup:sealed}
      if (action==='hold_start') {
        assert.deepEqual({...store.customerHoldBackup(input.jobId)},sealed)
        assert.equal(store.get('customerHold')?.jobId,input.jobId)
        Object.assign(node,{provision_state:'available',power_state:'power off',automated_clean:false,disable_power_off:false,
          image_source:null,instanceInfoHash:sha('{}')})
      } else if (action==='hold_restore') {
        if (control.restore) return control.restore
        Object.assign(node,{provision_state:'active',power_state:input.powerOnAfter?'power on':'power off',
          disable_power_off:true,image_source:image.id,instanceInfoHash:sha('original'),target_provision_state:null})
      } else if (['burnin','burnin_finish'].includes(action)) {
        return {ok:true,result:{burnin:{report:{checkpoint:'completed'},finished:action==='burnin_finish'}}}
      } else assert.fail('unexpected synthetic operation '+action)
      return {ok:true,result:{customerHold:sealed.sha256,snapshot:snapshot()}}
    },
    async resume(id,_emit,options) {
      calls.push({action:'resume',input:{id,...options}})
      return control.resume ?? {ok:false,jobStatus:'unknown',reason:'SYN_UNKNOWN'}
    },
  }
  const ctl=new Controller({store,profile,bridge,hardwareEnabled:true,machine:{id:profile.nodeUuid,name:profile.nodeName,disks:[],gpus:[]},
    assets:[],evidence:[],burninImage:{name:'Synthetic burn-in',version:'1'},reportEndpoint:'http://synthetic.invalid',
    reportStore:{issue:()=>({token:'a'.repeat(64)}),read:()=>null,revokeRun:()=>{}}})
  ctl.customerHoldEnabled=true
  store.set('enrolled',true)
  const fleet=new Fleet({legacy:ctl,folder,hardwareEnabled:true,batchDeploy:true,batchPrepare:true,batchInspect:true,batchReady:true})
  fleet.pilotNode=false
  fleet.controllers.clear()
  fleet.controllers.set(profile.nodeUuid,ctl)
  t.after(()=>{ctl.shutdown();fleet.shutdown();store.close();rmSync(folder,{recursive:true,force:true})})
  // Exercise the legacy journal path for holds already persisted before W-18b.
  const prepare=action=>action.startsWith('hold_')?ctl.prepareCustomerHold(action):ctl.prepare(action)
  const submit=value=>store.getPlan(value.planId)?.action?.startsWith('hold_')?ctl.executeCustomerHold(value):ctl.execute(value)
  async function execute(plan,fields) {
    const {jobId}=await submit(confirmation(plan,fields))
    await until(()=>['completed','failed','unknown'].includes(store.getJob(jobId)?.status))
    return store.getJob(jobId)
  }
  return {ctl,store,profile,fleet,calls,node,vifs,control,sealed,prepare,execute,snapshot,folder,submit}
}

const actionCalls = r => r.calls.filter(c=>c.action!=='snapshot')
const start = async r => {
  const job=await r.execute(await r.prepare('hold_start'))
  assert.equal(job.status,'completed')
  return job
}
const savedBackup = (r,id)=>({...r.store.customerHoldBackup(id)})
function rewriteBackup(r,id,payload,digest) {
  r.store.db.prepare('UPDATE customer_hold_backups SET payload=?, sha256=? WHERE job_id=?').run(payload,digest,id)
}
const holdError={message:CUSTOMER_HOLD_REASON}

test('prior authorizations, retry plans and administrative writes are all fenced with the feature off',async t=>{
  const r=fixture(t),id=r.profile.nodeUuid
  const plans=[...customerHoldFenced].flatMap(action=>[null,randomUUID()].map(retryOf=>{
    const plan={id:randomUUID(),action,retryOf}
    r.store.plan(plan)
    return plan
  }))
  await r.ctl.refresh()
  const batch=r.fleet.batchPlan({members:[{nodeUuid:id}]},'synthetic','prepare').plan
  assert.ok(batch)
  const remove={id:randomUUID(),nodeUuid:id,selectedRemoval:true}
  r.store.set('oldRemovalPlan:'+remove.id,remove)
  await start(r)
  r.ctl.customerHoldEnabled=false
  const before=actionCalls(r)
  for (const plan of plans) await assert.rejects(r.fleet.forNode(id).execute(confirmation(plan)),holdError)
  for (const action of customerHoldFenced) await assert.rejects(r.ctl.prepare(action),holdError)
  assert.throws(()=>r.fleet.batchConfirm({planId:batch.id,digest:batch.digest,confirmation:batch.confirmation,
    exclusiveWindow:true,overwriteDisks:true,idempotencyKey:randomUUID()},'synthetic'))
  assert.equal(r.fleet.batchDatabase().plan(batch.id).consumed,false)
  for (const action of ['prepare','inspect','ready','deploy']) {
    const input={nodeUuids:[id],...(action==='deploy'?{imageId:r.profile.approvedImages[0].id}:{})}
    const [row]=r.fleet.batchPreflight(input,action).nodes
    assert.equal(row.eligible,false)
    assert.ok(row.reasons.some(x=>x.code==='CUSTOMER_HOLD'))
  }
  await assert.rejects(r.fleet.prepareNodeRemoval(id),holdError)
  await assert.rejects(r.fleet.removeOldRecord({planId:remove.id,confirmation:'unused'}),holdError)
  await assert.rejects(r.fleet.prepareRegistrationEdit(id,{}),holdError)
  await assert.rejects(r.fleet.executeRegistrationEdit(id,{}),holdError)
  assert.throws(()=>r.fleet.prepareStorageApproval(id),holdError)
  assert.throws(()=>r.fleet.revokeStorageApproval(id),holdError)
  for (const fn of ['activateConfigDrive','saveConfigDrive','deleteConfigDrive','startCycle']) {
    await assert.rejects(r.fleet.forNode(id)[fn]({}),holdError)
  }
  assert.deepEqual(actionCalls(r),before)
})

test('same enrolled identity is refused before reaching the enrollment transport',async t=>{
  const r=fixture(t)
  await start(r)
  const before=actionCalls(r)
  const {nodeName,mac,ip,bmcAddress,redfishSystemId}=r.profile
  assert.throws(()=>r.fleet.planEnrollment({nodeName,mac,ip,bmcAddress,redfishSystemId,displayName:'Synthetic',bootInterface:'ipxe',verifyCa:false}),
    /已在 Demo 使用/)
  assert.deepEqual(actionCalls(r),before)
})

for (const flag of [true,false]) {
  test('T69-F1 missing marker must retain the durable fence, feature=' + flag,async t=>{
    const r=fixture(t),started=await start(r)
    r.ctl.customerHoldEnabled=flag
    r.store.db.prepare("DELETE FROM kv WHERE key='customerHold'").run()
    assert.equal(r.store.getJob(started.id).status,'completed')
    assert.deepEqual(savedBackup(r,started.id),r.sealed)
    assert.equal(r.store.jobs().some(job=>['hold_restore','hold_release'].includes(job.action)),false)
    const stage=r.ctl.state().stages.find(s=>s.id==='prepare')
    assert.equal(stage.reason,CUSTOMER_HOLD_INCONSISTENT)
    const row=r.fleet.batchPreflight({nodeUuids:[r.profile.nodeUuid]},'prepare').nodes[0]
    const invoke=r.ctl.bridge.invoke.bind(r.ctl.bridge)
    r.ctl.bridge.invoke=async(action,input)=>{
      if (action!=='prepare') return invoke(action,input)
      r.calls.push({action,input})
      r.node.provision_state='manageable'
      return {ok:true,result:{snapshot:r.snapshot()}}
    }
    if (stage.enabled) {
      const plan=await r.prepare('prepare')
      await r.execute(plan,{overwriteDisks:true})
      await r.ctl.refreshPromise
    }
    const submitted=actionCalls(r).filter(c=>c.action==='prepare').length
    assert.deepEqual({single:stage.enabled,batch:row.eligible,submitted},{single:false,batch:false,submitted:0})
  })
}

test('T69-F3 malformed marker must fail closed while still serving a readable status',async t=>{
  const r=fixture(t)
  await start(r)
  for (const raw of ['{}','{','null','false','[]']) {
    r.store.db.prepare("UPDATE kv SET value=? WHERE key='customerHold'").run(raw)
    assert.throws(()=>r.ctl.assertCustomerHoldWritable(),holdError)
    const state=r.ctl.state()
    assert.equal(r.ctl.customerHoldView().active,true)
    for (const action of ['start','restore','release']) {
      assert.equal(r.ctl.customerHoldView()[action+'Enabled'],false)
      assert.equal(r.ctl.customerHoldView()[action+'Reason'],CUSTOMER_HOLD_INCONSISTENT)
      await assert.rejects(r.prepare('hold_'+action),{message:CUSTOMER_HOLD_INCONSISTENT})
    }
    assert.equal(state.power.enabled,false)
    assert.equal(state.burnin.enabled,false)
  }
})

test('append-only backup loss does not release the fence',async t=>{
  const r=fixture(t),started=await start(r)
  r.store.db.prepare('DELETE FROM customer_hold_backups WHERE job_id=?').run(started.id)
  assert.equal(r.ctl.customerHoldView().active,true)
  assert.equal(r.ctl.customerHoldView().restoreEnabled,false)
  await assert.rejects(r.prepare('erase'),holdError)
  assert.equal(actionCalls(r).some(call=>call.action==='hold_restore'),false)
})

test('invalid backup returned by capture fails with no hardware write and an intact fence',async t=>{
  const r=fixture(t)
  r.control.capture=deferred()
  r.control.capture.resolve({ok:true,backup:{...r.sealed,payload:r.sealed.payload.slice(0,-1)}})
  const job=await r.execute(await r.prepare('hold_start'))
  assert.equal(job.status,'failed')
  assert.equal(r.store.get('customerHold').jobId,job.id)
  assert.equal(r.store.customerHoldBackup(job.id),null)
  assert.deepEqual(actionCalls(r).map(c=>c.action),['hold_capture'])
})

test('process restart before backup leaves the fence and unknown intent on disk',async t=>{
  const r=fixture(t)
  r.control.capture=deferred()
  const plan=await r.prepare('hold_start')
  const {jobId}=await r.submit(confirmation(plan))
  try {
    assert.equal(r.store.get('customerHold').jobId,jobId)
    assert.equal(r.store.customerHoldBackup(jobId),null)
    r.ctl.shutdown()
    const reopened=new Store(join(r.folder,'demo.sqlite'))
    try {
      assert.equal(reopened.getJob(jobId).status,'unknown')
      assert.equal(reopened.get('customerHold').jobId,jobId)
      assert.equal(reopened.customerHoldBackup(jobId),null)
    } finally { reopened.close() }
  } finally {
    r.control.capture.resolve({ok:true,backup:r.sealed})
  }
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(actionCalls(r).map(c=>c.action),['hold_capture'])
})

for (const phase of ['before-undeploy','after-undeploy']) {
  test('failure '+phase+' keeps backup and fence and refuses to reinterpret old work',async t=>{
    const r=fixture(t),invoke=r.ctl.bridge.invoke.bind(r.ctl.bridge)
    r.ctl.bridge.invoke=async(action,input)=>{
      if (action!=='hold_start') return invoke(action,input)
      if (phase==='after-undeploy') await invoke(action,input)
      else r.calls.push({action,input})
      return {ok:false,jobStatus:phase==='after-undeploy'?'unknown':'failed',reason:'SYN_INTERRUPTED'}
    }
    const p=await r.prepare('hold_start'),value=confirmation(p)
    const {jobId}=await r.submit(value)
    await until(()=>['failed','unknown'].includes(r.store.getJob(jobId)?.status))
    assert.equal(r.store.get('customerHold').jobId,jobId)
    assert.deepEqual(savedBackup(r,jobId),r.sealed)
    assert.deepEqual(await r.submit(value),{jobId})
    await assert.rejects(r.prepare('hold_start'))
    await assert.rejects(r.prepare('recycle'),holdError)
    if (phase==='after-undeploy') {
      await r.ctl.resumeJob(jobId)
      assert.equal(r.store.get('customerHold').jobId,jobId)
      assert.equal(r.store.getJob(jobId).status,'unknown')
      await assert.rejects(r.prepare('hold_release'))
    }
    assert.equal(actionCalls(r).filter(c=>c.action==='hold_start').length,1)
  })
}

test('batch reconciliation and cancellation of a prior confirmed batch do not lift an active hold',async t=>{
  const r=fixture(t)
  await r.ctl.refresh()
  const plan=r.fleet.batchPlan({members:[{nodeUuid:r.profile.nodeUuid}]},'synthetic','prepare').plan
  const {batchId}=r.fleet.batchConfirm({planId:plan.id,digest:plan.digest,confirmation:plan.confirmation,
    exclusiveWindow:true,overwriteDisks:true,idempotencyKey:randomUUID()},'synthetic',{deploy:true,prepare:true,dispatch:false})
  await assert.rejects(r.prepare('hold_start'),/批次/)
  assert.equal(r.fleet.batchCancel(batchId).status,'cancelled')
  const started=await start(r), before=actionCalls(r)
  assert.throws(()=>r.fleet.batchReconcile(batchId))
  assert.throws(()=>r.fleet.batchClose(batchId,{acknowledgeUnknown:true,confirmation:'CLOSE 1'}))
  assert.equal(r.fleet.batchCancel(batchId).status,'cancelled')
  assert.equal(r.store.get('customerHold').jobId,started.id)
  assert.deepEqual(actionCalls(r),before)
})

for (const kind of ['truncate','foreign','same-node-after-plan']) {
  test('backup substitution must be rejected: '+kind,async t=>{
    const r=fixture(t),started=await start(r)
    const plan=kind==='same-node-after-plan'?await r.prepare('hold_restore'):null
    const data=JSON.parse(r.sealed.payload)
    if (kind==='foreign') data.node_uuid=randomUUID()
    else data.instance_info={...data.instance_info,image_source:randomUUID()}
    const payload=kind==='truncate'?r.sealed.payload.slice(0,-3):JSON.stringify(data)
    rewriteBackup(r,started.id,payload,kind==='truncate'?r.sealed.sha256:sha(payload))
    if (plan) await assert.rejects(r.submit(confirmation(plan)))
    else await assert.rejects(r.prepare('hold_restore'))
    assert.equal(actionCalls(r).some(call=>call.action==='hold_restore'),false)
    assert.equal(r.store.get('customerHold').jobId,started.id)
  })
}

test('T69-F2 a valid backup from a prior hold on the same node must not authorize a new restore',async t=>{
  const r=fixture(t),first=await start(r)
  const old=savedBackup(r,first.id)
  assert.equal((await r.execute(await r.prepare('hold_restore'))).status,'completed')
  const newData=JSON.parse(r.sealed.payload)
  newData.instance_info.image_source=randomUUID()
  r.node.image_source=newData.instance_info.image_source
  r.node.instanceInfoHash=sha(JSON.stringify(newData.instance_info))
  r.sealed.payload=JSON.stringify(newData)
  r.sealed.sha256=sha(r.sealed.payload)
  const second=await start(r)
  assert.notEqual(savedBackup(r,second.id).sha256,old.sha256)
  rewriteBackup(r,second.id,old.payload,old.sha256)
  const before=actionCalls(r).length
  if (r.ctl.customerHoldView().restoreEnabled) {
    const plan=await r.prepare('hold_restore')
    await r.execute(plan)
  }
  assert.deepEqual(actionCalls(r).slice(before).map(call=>[call.action,call.input.holdBackup?.sha256]),[])
})

test('T70 binding cannot be overwritten and unbound legacy active backups do not release the fence',async t=>{
  const r=fixture(t),started=await start(r)
  assert.equal(r.store.customerHoldBinding(started.id).sha256,r.sealed.sha256)
  assert.throws(()=>r.store.db.prepare('UPDATE customer_hold_backup_bindings SET sha256=? WHERE job_id=?')
    .run('f'.repeat(64),started.id),/immutable/)
  assert.throws(()=>r.store.db.prepare('INSERT OR REPLACE INTO customer_hold_backup_bindings VALUES (?,?)')
    .run(started.id,'f'.repeat(64)),/immutable/)
  assert.throws(()=>r.store.db.prepare('DELETE FROM customer_hold_backup_bindings WHERE job_id=?')
    .run(started.id),/immutable/)
  // Model opening a T67 active hold without synthesizing a trusted binding.
  r.store.db.exec('DROP TRIGGER customer_hold_binding_no_delete')
  r.store.db.prepare('DELETE FROM customer_hold_backup_bindings WHERE job_id=?').run(started.id)
  const view=r.ctl.customerHoldView()
  assert.equal(view.active,true)
  assert.equal(view.restoreEnabled,false)
  assert.equal(view.restoreReason,CUSTOMER_HOLD_INCONSISTENT)
  assert.equal(view.releaseEnabled,false)
})

test('T70 closure evidence for another generation does not close this hold',async t=>{
  const r=fixture(t),first=await start(r)
  assert.equal((await r.execute(await r.prepare('hold_restore'))).status,'completed')
  const second=await start(r)
  const release=await r.prepare('hold_release'),id=randomUUID()
  r.store.begin({id,action:'hold_release',title:release.title,planId:release.id,idem:randomUUID()})
  r.store.status(id,'completed')
  r.store.db.prepare("UPDATE plans SET value=json_set(value,'$.holdId',?) WHERE id=?").run(first.id,release.id)
  r.store.set('customerHold',null)
  assert.notEqual(first.id,second.id)
  const state=r.ctl.state()
  assert.equal(r.ctl.customerHoldView().active,true)
  assert.equal(r.ctl.customerHoldView().releaseReason,CUSTOMER_HOLD_INCONSISTENT)
  const before=actionCalls(r)
  await assert.rejects(r.prepare('erase'))
  await assert.rejects(r.fleet.prepareNodeRemoval(r.profile.nodeUuid))
  assert.deepEqual(actionCalls(r),before)
})

for (const state of ['active','deploy failed','clean failed','enroll']) {
  test('failed restore never admits a retry from '+state,async t=>{
    const r=fixture(t)
    await start(r)
    r.control.restore={ok:false,jobStatus:'failed',reason:'SYN_FAILED'}
    assert.equal((await r.execute(await r.prepare('hold_restore'))).status,'failed')
    r.node.provision_state=state
    await assert.rejects(r.prepare('hold_restore'))
    assert.equal(actionCalls(r).filter(call=>call.action==='hold_restore').length,1)
    assert.equal(r.ctl.customerHoldView().active,true)
  })
}

test('open or running burn-in defeats stale release and restore plans, and ramdisk blocks restore after finish',async t=>{
  const r=fixture(t)
  await start(r)
  const release=await r.prepare('hold_release'),restore=await r.prepare('hold_restore')
  // Model an already-persisted legacy tool session while checking its stale plans.
  await assert.rejects(r.ctl.prepare('burnin'),holdError)
  r.store.set('burninOpen',{jobId:randomUUID(),runId:randomUUID(),level:0})
  for (const plan of [release,restore]) await assert.rejects(r.submit(confirmation(plan)))
  await assert.rejects(r.prepare('hold_start'))
  await assert.rejects(r.prepare('hold_restore'),/收尾/)
  await assert.rejects(r.prepare('hold_release'),/收尾/)
  r.store.set('burninOpen',null)
  r.node.deploy_interface='ramdisk'
  await assert.rejects(r.prepare('hold_restore'))
  assert.equal(actionCalls(r).some(c=>c.action==='hold_restore'),false)
})

test('expired, mixed-action, malformed and cross-idempotency confirmations leave plans unused',async t=>{
  const r=fixture(t)
  const expired=await r.prepare('hold_start')
  r.store.db.prepare("UPDATE plans SET value=json_set(value,'$.expiresAt',?) WHERE id=?").run('2000-01-01T00:00:00Z',expired.id)
  await assert.rejects(r.submit(confirmation(expired)),/過期/)
  const fresh=await r.prepare('hold_start'),value=confirmation(fresh)
  for (const fields of [{exclusiveWindow:'true'},{customerDowntime:'true'},{customerDowntime:undefined},{forceOffFallback:'true'},{action:'hold_release'}]) {
    await assert.rejects(r.submit({...value,...fields}),/確認欄位/)
  }
  assert.equal(actionCalls(r).length,0)
  const {jobId}=await r.submit(value)
  await until(()=>r.store.getJob(jobId)?.status==='completed')
  assert.deepEqual(await r.submit(value),{jobId})
  const restore=await r.prepare('hold_restore'),release=await r.prepare('hold_release')
  await assert.rejects(r.submit({...confirmation(restore),idempotencyKey:value.idempotencyKey}),/不可換計畫/)
  await assert.rejects(r.submit({...confirmation(restore),planId:release.id}),/確認欄位/)
  await assert.rejects(r.submit({...confirmation(release),planId:restore.id}),/確認欄位/)
  await assert.rejects(r.submit(confirmation(restore,{powerOnAfter:'true'})),/確認欄位/)
  await assert.rejects(r.submit(confirmation(release,{releaseAcknowledged:'true'})),/確認欄位/)
  assert.equal(r.store.getPlan(restore.id).consumed,false)
  assert.equal(r.store.getPlan(release.id).consumed,false)
  assert.equal(actionCalls(r).filter(c=>c.action==='hold_start').length,1)
})

test('replaying release cannot unlock the next hold generation',async t=>{
  const r=fixture(t),first=await start(r)
  const release=await r.prepare('hold_release'),value=confirmation(release)
  const before=actionCalls(r)
  const result=await r.submit(value)
  assert.equal(r.store.getJob(result.jobId).status,'completed')
  assert.equal(r.ctl.customerHoldView().active,false)
  assert.deepEqual(actionCalls(r),before)
  Object.assign(r.node,{provision_state:'active',power_state:'power on',image_source:r.profile.approvedImages[0].id,
    automated_clean:true,disable_power_off:true,instanceInfoHash:sha('original')})
  const second=await start(r)
  assert.notEqual(second.id,first.id)
  assert.deepEqual(await r.submit(value),result)
  assert.equal(r.store.get('customerHold').jobId,second.id)
  await assert.rejects(r.submit({...value,idempotencyKey:randomUUID()}),/過期|使用/)
  assert.equal(r.ctl.customerHoldView().active,true)
})

test('HTTP feature off, preexisting hold, and SSH mode cannot reach hold writes',async t=>{
  const r=fixture(t),server=createApi(r.fleet,{port:0,kvm:{},auth:{getSessionFromRequest:()=>({username:'synthetic',csrf:'test'})}})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const base='http://127.0.0.1:'+server.address().port+'/demo-api/'
  const post=(route,body)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-CSRF':'test'},body:JSON.stringify(body)})
  const get=async()=> (await fetch(base+'state')).json()
  r.ctl.customerHoldEnabled=false
  assert.equal((await get()).customerHold,undefined)
  assert.equal((await post('plans',{action:'hold_start'})).status,404)
  r.ctl.customerHoldEnabled=true
  const bridge=r.ctl.bridge
  r.ctl.bridge=new SshBridge({profile:r.profile,transport:bridge.invoke.bind(bridge)})
  assert.equal((await post('plans',{action:'hold_start'})).status,404)
  assert.match(r.ctl.customerHoldView().startReason,/本機 worker/)
  r.ctl.bridge=bridge
  await start(r)
  const restore=await r.prepare('hold_restore')
  r.ctl.bridge=new SshBridge({profile:r.profile,transport:bridge.invoke.bind(bridge)})
  assert.equal((await post('execute',confirmation(restore))).status,404)
  r.ctl.customerHoldEnabled=false
  assert.equal((await get()).capabilities.burninFromActive,false)
  assert.equal((await post('execute',confirmation(restore))).status,404)
  const refused=await post('plans',{action:'prepare'})
  assert.equal(refused.status,409)
  assert.equal((await refused.json()).error,CUSTOMER_HOLD_REASON)
  assert.equal(actionCalls(r).some(c=>c.action==='hold_restore'),false)
})

