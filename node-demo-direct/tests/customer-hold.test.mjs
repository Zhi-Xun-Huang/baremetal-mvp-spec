import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Store } from '../server/store.mjs'
import { createApi, resumeSubmittedJobsOnStartup } from '../server/server.mjs'
import { CUSTOMER_HOLD_REASON, customerHoldFenced } from '../server/domain.mjs'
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
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic-node',inventoryOnly:false,registeredNode:true,disks:[],approvedImages:[image]}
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

test('fence starts before capture and checked backup exists before Ironic writes; accepted survives restore',async t=>{
  const r=fixture(t), {ctl,store,control}=r
  const acceptance={at:new Date().toISOString(),notes:'Synthetic acceptance'}
  store.set('acceptance',acceptance)
  control.capture=deferred()
  const p=await r.prepare('hold_start')
  assert.equal(p.savedSummary.imageName,'Synthetic OS')
  assert.deepEqual(p.savedSummary.raidTarget,[{raidLevel:'1',sizeGb:'MAX'}])
  assert.equal(ctl.customerHoldView().startEnabled,true)
  const request=confirmation(p,{forceOffFallback:true})
  const {jobId}=await r.submit(request)
  assert.equal(store.get('customerHold').jobId,jobId)
  assert.equal(store.customerHoldBackup(jobId),null)
  assert.equal(r.calls.some(c=>c.action==='hold_start'),false)
  control.capture.resolve({ok:true,backup:r.sealed})
  await until(()=>store.getJob(jobId).status==='completed')
  assert.equal(r.calls.find(c=>c.action==='hold_start').input.forceOffFallback,true)
  assert.deepEqual(await r.submit(request),{jobId})
  assert.equal(r.calls.filter(c=>c.action==='hold_start').length,1)
  assert.equal(ctl.customerHoldView().restoreEnabled,true)
  assert.doesNotMatch(JSON.stringify(ctl.state()),/SYN_PRIVATE|SYN_CONFIGDRIVE/)
  const restored=await r.execute(await r.prepare('hold_restore'))
  assert.equal(restored.status,'completed')
  assert.equal(r.calls.find(c=>c.action==='hold_restore').input.powerOnAfter,true)
  assert.equal(ctl.customerHoldView().active,false)
  assert.deepEqual({...store.customerHoldBackup(jobId)},r.sealed)
  assert.deepEqual(store.get('acceptance'),acceptance)
})

test('failed backup readback keeps fence and causes no Ironic mutation',async t=>{
  const r=fixture(t)
  t.mock.method(r.store,'saveCustomerHoldBackup',()=>{throw new Error('SYN_SAVE_FAILED')})
  const job=await r.execute(await r.prepare('hold_start'))
  assert.equal(job.status,'failed')
  assert.equal(r.ctl.customerHoldView().active,true)
  assert.equal(r.ctl.customerHoldView().restoreEnabled,false)
  assert.equal(r.calls.some(c=>c.action==='hold_start'),false)
})

test('durable legacy fence blocks each normal write and all four batch adapters',async t=>{
  const r=fixture(t), {ctl,fleet,store}=r, id=r.profile.nodeUuid
  await r.execute(await r.prepare('hold_start'))
  for (const action of customerHoldFenced) {
    const stage=ctl.state().stages.find(s=>s.id===action)
    assert.equal(stage.enabled,false)
    assert.equal(stage.reason,CUSTOMER_HOLD_REASON)
    await assert.rejects(ctl.prepare(action),{message:CUSTOMER_HOLD_REASON})
    const planId=randomUUID()
    store.plan({id:planId,action})
    await assert.rejects(ctl.execute({planId}),{message:CUSTOMER_HOLD_REASON})
  }
  assert.throws(()=>ctl.activateConfigDrive({}),{message:CUSTOMER_HOLD_REASON})
  assert.throws(()=>ctl.saveConfigDrive({}),{message:CUSTOMER_HOLD_REASON})
  assert.throws(()=>ctl.deleteConfigDrive({}),{message:CUSTOMER_HOLD_REASON})
  assert.throws(()=>fleet.prepareStorageApproval(id),{message:CUSTOMER_HOLD_REASON})
  assert.throws(()=>fleet.revokeStorageApproval(id),{message:CUSTOMER_HOLD_REASON})
  await assert.rejects(fleet.prepareRegistrationEdit(id,{}),{message:CUSTOMER_HOLD_REASON})
  await assert.rejects(fleet.executeRegistrationEdit(id,{}),{message:CUSTOMER_HOLD_REASON})
  await assert.rejects(fleet.prepareNodeRemoval(id),{message:CUSTOMER_HOLD_REASON})
  for (const action of ['deploy','inspect','ready','prepare']) {
    const input={nodeUuids:[id],...(action==='deploy'?{imageId:r.profile.approvedImages[0].id}:{})}
    const result=fleet.batchPreflight(input,action)
    assert.equal(result.nodes[0].eligible,false)
    assert.deepEqual(result.nodes[0].reasons.find(reason=>reason.code==='CUSTOMER_HOLD'),{code:'CUSTOMER_HOLD',message:CUSTOMER_HOLD_REASON})
  }
  assert.ok(ctl.state().power.targets.includes('on'))
  assert.equal(ctl.state().burnin.enabled,false)
  await assert.rejects(ctl.prepare('burnin'),{message:CUSTOMER_HOLD_REASON})
  assert.equal(ctl.customerHoldView().restoreEnabled,true)
  assert.equal(ctl.customerHoldView().active,true)
})

test('customer hold prevents ConfigDrive replacement and pruning',async t=>{
  const r=fixture(t), {ctl,store,profile}=r
  const text=JSON.stringify({meta_data:{uuid:profile.nodeUuid},user_data:'#cloud-config\n'})
  const manual=ctl.saveConfigDrive({text,expectedVersionId:ctl.configDriveVersion().id}).configDrive
  const batch=ctl.saveConfigDrive({text,expectedVersionId:manual.id,label:'batch:old'}).configDrive
  await r.execute(await r.prepare('hold_start'))
  assert.throws(()=>ctl.activateConfigDrive({versionId:manual.id,expectedVersionId:batch.id}),{message:CUSTOMER_HOLD_REASON})
  assert.throws(()=>ctl.saveConfigDrive({text,expectedVersionId:batch.id}),{message:CUSTOMER_HOLD_REASON})
  assert.equal(ctl.configDriveVersion().id,batch.id)
  assert.deepEqual(ctl.configDriveVersions(),batch.versions)
  assert.ok(existsSync(join(store.folder,'configdrives',batch.id+'.json')))
})

for (const state of ['manageable','adopt failed']) {
  test('failed restore keeps fence and explicit retry reuses the same backup in '+state,async t=>{
    const r=fixture(t)
    const start=await r.execute(await r.prepare('hold_start'))
    r.control.restore={ok:false,jobStatus:'failed',reason:'CUSTOMER_HOLD_ADOPT_FAILED'}
    const failed=await r.execute(await r.prepare('hold_restore'))
    Object.assign(r.node,{provision_state:state,target_provision_state:state==='adopt failed'?'active':null})
    await r.ctl.refresh()
    assert.equal(failed.status,'failed')
    assert.equal(r.ctl.customerHoldView().active,true)
    assert.equal(r.ctl.customerHoldView().restoreEnabled,true)
    const retry=await r.prepare('hold_restore')
    assert.equal(retry.retryOf,failed.id)
    r.control.restore=null
    assert.equal((await r.execute(retry,{powerOnAfter:false})).status,'completed')
    assert.equal(r.ctl.state().machine.powerState,'power off')
    assert.equal(r.ctl.customerHoldView().active,false)
    assert.deepEqual({...r.store.customerHoldBackup(start.id)},r.sealed)
  })
}

test('backup tampering and VIF drift invalidate restore before Ironic writes',async t=>{
  const r=fixture(t)
  const start=await r.execute(await r.prepare('hold_start'))
  const p=await r.prepare('hold_restore')
  r.vifs[0]={ID:randomUUID()}
  await assert.rejects(r.submit(confirmation(p)),/VIF/)
  r.vifs[0]={ID:JSON.parse(r.sealed.payload).vif_id}
  r.store.db.prepare("UPDATE customer_hold_backups SET payload=payload || ' ' WHERE job_id=?").run(start.id)
  await assert.rejects(r.prepare('hold_restore'),/保存的部署資料/)
  assert.equal(r.calls.some(c=>c.action==='hold_restore'),false)
})

for (const [label,change] of [
  ['not active', r=>{r.node.provision_state='available'}],
  ['maintenance', r=>{r.node.maintenance=true}],
  ['target power', r=>{r.node.target_power_state='power off'}],
  ['target provision', r=>{r.node.target_provision_state='deleted'}],
  ['multiple VIFs', r=>{r.vifs.push({ID:randomUUID()})}],
  ['unfinished burn-in', r=>{r.store.set('burninOpen',{jobId:randomUUID()})}],
  ['batch reservation', r=>{r.fleet.batchNodeReserved=()=>true}],
  ['existing hold', r=>{r.store.set('customerHold',{jobId:randomUUID()})}],
  ['hardware disabled', r=>{r.ctl.hardwareEnabled=false}],
  ['non-resumable bridge', r=>{r.ctl.bridge.customerHoldResumable=false}],
  ['stale state', r=>{
    const original=r.ctl.bridge.invoke.bind(r.ctl.bridge)
    r.ctl.bridge.invoke=async(action,input)=>{
      const result=await original(action,input)
      if(action==='snapshot')result.snapshot.checkedAt=new Date(Date.now()-60_001).toISOString()
      return result
    }
  }],
]) test('hold_start declines '+label,async t=>{
  const r=fixture(t);change(r)
  await assert.rejects(r.prepare('hold_start'))
  assert.equal(r.ctl.customerHoldView().startEnabled,false)
  assert.equal(r.calls.some(c=>c.action==='hold_start'),false)
})

test('release requires acknowledgment and only clears the local fence',async t=>{
  const r=fixture(t), start=await r.execute(await r.prepare('hold_start'))
  const plan=await r.prepare('hold_release')
  assert.equal(plan.confirmation,'')
  await assert.rejects(r.submit(confirmation(plan,{releaseAcknowledged:false})),/確認欄位/)
  await assert.rejects(r.submit(confirmation(plan,{confirmation:'extra'})),/確認欄位/)
  const count=r.calls.length
  assert.equal((await r.execute(plan)).status,'completed')
  assert.equal(r.calls.length,count)
  assert.equal(r.ctl.customerHoldView().active,false)
  assert.equal(r.ctl.state().stages.find(s=>s.id==='prepare').enabled,true)
  assert.deepEqual({...r.store.customerHoldBackup(start.id)},r.sealed)
})

test('strict consent rejects missing, mistyped or extra fields without using plans',async t=>{
  const r=fixture(t)
  const verify=async (action,invalid)=>{
    const p=await r.prepare(action)
    for (const fields of invalid) {
      const value=confirmation(p,fields)
      for (const key of Object.keys(value)) if (value[key]===undefined) delete value[key]
      await assert.rejects(r.submit(value),/確認欄位/)
      assert.equal(r.store.getPlan(p.id).consumed,false)
    }
  }
  await verify('hold_start',[{exclusiveWindow:undefined},{customerDowntime:undefined},{customerDowntime:'true'},
    {forceOffFallback:null},{powerOnAfter:true},{overwriteDisks:true},{unlisted:true}])
  await r.execute(await r.prepare('hold_start'))
  await verify('hold_restore',[{exclusiveWindow:false},{powerOnAfter:null},{forceOffFallback:true},{customerDowntime:true}])
  await verify('hold_release',[{releaseAcknowledged:undefined},{releaseAcknowledged:'true'},{exclusiveWindow:true}])
})

test('unknown restore stays quarantined and resume only uses the verified durable backup',async t=>{
  const r=fixture(t), start=await r.execute(await r.prepare('hold_start'))
  r.control.restore={ok:false,jobStatus:'unknown',reason:'SYN_UNKNOWN'}
  const job=await r.execute(await r.prepare('hold_restore'))
  assert.equal(job.status,'unknown')
  assert.equal(r.ctl.state().quarantine,true)
  assert.equal(r.ctl.customerHoldView().restoreEnabled,false)
  assert.equal(r.ctl.customerHoldView().releaseEnabled,false)
  await r.ctl.resumeJob(job.id)
  assert.deepEqual(r.calls.find(c=>c.action==='resume').input,{id:job.id,holdBackup:r.sealed})
  assert.equal(r.ctl.customerHoldView().active,true)
  assert.deepEqual({...r.store.customerHoldBackup(start.id)},r.sealed)
})

test('startup can finish an already-confirmed local release without a worker ledger',async t=>{
  const r=fixture(t)
  await r.execute(await r.prepare('hold_start'))
  const p=await r.prepare('hold_release'), id=randomUUID()
  r.store.begin({id,action:'hold_release',title:p.title,planId:p.id,idem:randomUUID()})
  r.store.status(id,'unknown')
  const before=r.calls.length
  await resumeSubmittedJobsOnStartup(r.fleet)
  assert.equal(r.store.getJob(id).status,'completed')
  assert.equal(r.ctl.customerHoldView().active,false)
  assert.equal(r.calls.length,before)
})

test('startup resumes hold between submitted steps and clears fence only after final verified readback',async t=>{
  const r=fixture(t),start=await r.execute(await r.prepare('hold_start'))
  r.control.restore={ok:false,jobStatus:'unknown',reason:'SYN_INTERRUPTED'}
  const job=await r.execute(await r.prepare('hold_restore'))
  const enginePath=join(r.folder,'engine.sqlite'),db=new DatabaseSync(enginePath)
  db.exec('CREATE TABLE job_steps(job_id TEXT,phase TEXT,outcome TEXT); CREATE TABLE job_runs(job_id TEXT,action TEXT)')
  db.prepare('INSERT INTO job_steps VALUES(?,?,?)').run(job.id,'receipt','done')
  db.prepare('INSERT INTO job_runs VALUES(?,?)').run(job.id,'hold_restore')
  db.close()
  Object.assign(r.node,{provision_state:'active',power_state:'power on',disable_power_off:true})
  r.control.resume={ok:true,result:{customerHold:r.sealed.sha256,snapshot:r.snapshot()}}
  assert.deepEqual(await resumeSubmittedJobsOnStartup(r.fleet,enginePath),[job.id])
  assert.equal(r.store.getJob(job.id).status,'completed')
  assert.equal(r.ctl.customerHoldView().active,false)
  assert.deepEqual({...r.store.customerHoldBackup(start.id)},r.sealed)
  assert.equal(r.calls.filter(c=>c.action==='hold_restore').length,1)
  assert.equal(r.calls.filter(c=>c.action==='resume').length,1)
})

test('HTTP hold routes hide when disabled and the persisted fence still blocks writes',async t=>{
  const r=fixture(t)
  const server=createApi(r.fleet,{port:0,kvm:{},auth:{getSessionFromRequest:()=>({username:'synthetic',csrf:'test'})}})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const base='http://127.0.0.1:'+server.address().port+'/demo-api/'
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Demo-CSRF':'test'},body:JSON.stringify(body)})
  const state=async()=> (await fetch(base+'state')).json()
  assert.equal((await state()).capabilities.burninFromActive,true)
  const result=await post('plans',{action:'hold_start'})
  assert.equal(result.status,404)
  assert.equal((await post('plans',{action:'hold_restore'})).status,404)
  await r.execute(await r.prepare('hold_start'))
  const p=await r.prepare('hold_release')
  r.ctl.customerHoldEnabled=false
  assert.equal((await state()).customerHold,undefined)
  assert.equal((await state()).capabilities.burninFromActive,false)
  assert.equal((await post('plans',{action:'hold_start'})).status,404)
  assert.equal((await post('execute',confirmation(p))).status,409)
  assert.equal((await post('plans',{action:'prepare'})).status,409)
  assert.equal((await state()).stages.find(s=>s.id==='prepare').reason,CUSTOMER_HOLD_REASON)
})
