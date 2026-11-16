import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Controller } from '../server/controller.mjs'
import { Store } from '../server/store.mjs'
import { Fleet } from '../server/fleet.mjs'
import { CUSTOMER_HOLD_REASON, customerHoldFenced } from '../server/domain.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const confirm = (plan, extra={}) => ({planId:plan.id,idempotencyKey:randomUUID(),
  ...(plan.action==='hold_release'?{releaseAcknowledged:true}:{confirmation:plan.confirmation,exclusiveWindow:true}),...extra})
const report = {checkpoint:'completed'}
const verdict = {verdict:'pass',reasons:[],gpus:[],skipped:[]}

function rig(t, origin='active') {
  const folder=mkdtempSync(join(tmpdir(),'aidc-unified-')), store=new Store(join(folder,'test.sqlite'))
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic',registeredNode:true,disks:[],approvedImages:[{id:randomUUID(),name:'Synthetic OS'}]}
  const vif=randomUUID()
  const node={uuid:profile.nodeUuid,name:profile.nodeName,provision_state:origin,power_state:origin==='active'?'power on':'power off',
    automated_clean:origin!=='available',disable_power_off:origin==='active',boot_interface:'ipxe',deploy_interface:'direct',
    instanceInfoHash:hash(origin==='active'?'{"image":"synthetic"}':'{}'),last_error:null}
  const vifs=[{id:vif}]
  const snapshot=()=>({node:{...node},vifs:vifs.map(v=>({...v})),checkedAt:new Date().toISOString()})
  const payload=JSON.stringify({node_uuid:profile.nodeUuid,vif_id:vif,boot_interface:'ipxe',instance_info:{image:'synthetic'}})
  const backup={payload,sha256:hash(payload)}
  const calls=[], control={}
  const invoke=async(action,input)=>{
    calls.push({action,input})
    if(action==='snapshot')return {ok:true,snapshot:snapshot()}
    if(action==='hold_capture')return {ok:true,backup}
    assert.equal(input.origin,origin==='available'?undefined:origin)
    if(action==='burnin'){
      if(origin==='active')assert.deepEqual({...store.customerHoldBackup(input.jobId)},backup)
      Object.assign(node,{automated_clean:false,power_state:'power off',disable_power_off:false,instanceInfoHash:hash('{}'),
        provision_state:control.startFails||origin==='available'?'available':'active',deploy_interface:control.startFails||origin==='available'?'direct':'ramdisk'})
      if(control.startFails)return {ok:false,writesStarted:true,outcome:'failed',reason:'BURNIN_IMAGE_MISMATCH'}
      return {ok:true,result:{burnin:{report,verdict,finished:origin==='available'&&input.level!==0}}}
    }
    if(control.restoreFails){
      Object.assign(node,{provision_state:'adopt failed',target_provision_state:'active',deploy_interface:'direct',
        power_state:'power off',instanceInfoHash:hash(payload)})
      return {ok:false,cleanupDone:true,writesStarted:true,outcome:'failed',reason:'CUSTOMER_HOLD_ADOPT_FAILED'}
    }
    if(vifs.length===0)vifs.push({id:vif})
    Object.assign(node,{provision_state:origin,target_provision_state:null,deploy_interface:'direct',
      power_state:origin==='active'&&input.powerOnAfter?'power on':'power off'})
    return {ok:true,result:{burnin:{report,verdict,finished:true},snapshot:snapshot(),customerHold:backup.sha256}}
  }
  const ctl=new Controller({store,profile,hardwareEnabled:true,requireBurninInventory:true,bridge:{invoke},assets:[],evidence:[],
    machine:{id:profile.nodeUuid,name:profile.nodeName,disks:[],gpus:[]},burninImage:{name:'synthetic',version:'1'},
    reportEndpoint:'http://synthetic.invalid',reportStore:{issue:()=>({token:'f'.repeat(64)}),revokeRun(){},read(){}}})
  ctl.customerHoldEnabled=true
  ctl.burninFromManageable=true
  store.set('enrolled',true)
  store.set('inventory',{report:{captured_at:'2025-01-01T00:00:00Z',cpu:{},memory:{},system:{},gpus:{devices:[]}}})
  t.after(()=>{ctl.shutdown();store.close();rmSync(folder,{recursive:true,force:true})})
  async function execute(plan,extra){
    const {jobId}=await ctl.execute(confirm(plan,extra))
    for(let i=0;i<100;i++){
      const job=store.getJob(jobId)
      if(['completed','failed','unknown'].includes(job?.status))return job
      await new Promise(resolve=>setTimeout(resolve,5))
    }
    assert.fail('synthetic burn-in did not settle')
  }
  return {ctl,store,node,vifs,control,backup,calls,execute,profile,folder}
}

for(const origin of ['available','active','manageable']){
  test('W18b freezes '+origin+' and dispatches through the burn-in entry',async t=>{
    const {ctl,store,execute,calls}=rig(t,origin)
    const start=await ctl.prepare('burnin')
    assert.equal(start.origin,origin)
    assert.equal(ctl.state().burnin.startMode,origin)
    assert.equal(ctl.state().customerHold,undefined)
    assert.equal((await execute(start,origin==='active'?{customerDowntime:true}:{})).status,'completed')
    assert.equal(ctl.state().jobs[0]?.action,'burnin')
    if(origin==='available'){
      assert.equal(ctl.state().burnin.finishPending,false)
      return
    }
    assert.equal(ctl.state().burnin.origin,origin)
    assert.equal(ctl.state().burnin.releaseEnabled,false)
    assert.equal(store.customerHoldState().blocked,origin==='active')
    await assert.rejects(ctl.prepare('hold_release'))
    for(const action of customerHoldFenced){
      assert.equal(ctl.state().stages.find(stage=>stage.id===action).reason,CUSTOMER_HOLD_REASON)
      await assert.rejects(ctl.prepare(action),{message:CUSTOMER_HOLD_REASON})
    }
    const finish=await ctl.prepare('burnin_finish')
    assert.equal(finish.origin,origin)
    assert.equal((await execute(finish)).status,'completed')
    assert.deepEqual(calls.filter(call=>['hold_capture','burnin','burnin_finish'].includes(call.action)).map(call=>call.action),
      origin==='active'?['hold_capture','burnin','burnin_finish']:['burnin','burnin_finish'])
    assert.equal(store.customerHoldState().blocked,false)
    assert.equal(ctl.state().burnin.origin,null)
  })
}

test('active confirmation rejects missing downtime and unrelated fields before consuming the plan',async t=>{
  const {ctl,store,execute,calls}=rig(t)
  const start=await ctl.prepare('burnin')
  for(const fields of [{},{customerDowntime:'true'},{customerDowntime:true,overwriteDisks:false},{customerDowntime:true,powerOnAfter:false}]){
    await assert.rejects(ctl.execute(confirm(start,fields)),/跑測確認欄位/)
    assert.equal(store.getPlan(start.id).consumed,false)
  }
  await execute(start,{customerDowntime:true,forceOffFallback:true})
  assert.equal(calls.find(call=>call.action==='burnin').input.forceOffFallback,true)
  const finish=await ctl.prepare('burnin_finish')
  await assert.rejects(ctl.execute(confirm(finish,{customerDowntime:true})),/跑測確認欄位/)
  await execute(finish,{powerOnAfter:false})
  assert.equal(calls.find(call=>call.action==='burnin_finish').input.powerOnAfter,false)
})

for(const release of [false,true])test('failed adopt exposes recovery with the same generation (release='+release+')',async t=>{
  const {ctl,control,execute,calls,store,backup}=rig(t)
  const start=await execute(await ctl.prepare('burnin'),{customerDowntime:true})
  control.restoreFails=true
  const failed=await execute(await ctl.prepare('burnin_finish'))
  assert.equal(failed.status,'failed')
  const view=ctl.state().burnin
  assert.equal(view.restorePending,true)
  assert.equal(view.restoreReason,'CUSTOMER_HOLD_ADOPT_FAILED')
  assert.equal(view.releaseEnabled,true)
  assert.equal(view.finishEnabled,true)
  assert.equal(store.customerHoldState().blocked,true)
  control.restoreFails=false
  const result=await execute(await ctl.prepare(release?'hold_release':'burnin_finish'))
  assert.equal(result.status,'completed')
  assert.equal(store.customerHoldState().blocked,false)
  assert.deepEqual({...store.customerHoldBackup(start.id)},backup)
  const finishes=calls.filter(call=>call.action==='burnin_finish')
  if(release)assert.equal(finishes.length,1)
  else{
    assert.equal(finishes.length,2)
    assert.equal(finishes[1].input.restoreOnly,true)
    assert.equal(finishes[1].input.previousJobId,failed.id)
    assert.deepEqual(finishes[1].input.holdBackup,backup)
  }
})

test('active boot failure keeps the fence and explicit finish may restore even with the start flag off',async t=>{
  const {ctl,control,execute,store}=rig(t)
  control.startFails=true
  assert.equal((await execute(await ctl.prepare('burnin'),{customerDowntime:true})).status,'failed')
  ctl.customerHoldEnabled=false
  assert.equal(ctl.state().burnin.finishEnabled,true)
  assert.equal(store.customerHoldState().blocked,true)
  assert.equal((await execute(await ctl.prepare('burnin_finish'))).status,'completed')
  assert.equal(store.customerHoldState().blocked,false)
})

test('flags, absent inventory and unusable node states produce explicit reasons',async t=>{
  const {ctl,node,store}=rig(t)
  await ctl.refresh()
  ctl.customerHoldEnabled=false
  assert.equal(ctl.state().burnin.reason,'已部署的機器暫不開放跑測')
  ctl.customerHoldEnabled=true
  store.set('inventory',null)
  assert.equal(ctl.state().burnin.reason,'請先完成硬體盤點')
  Object.assign(node,{provision_state:'manageable',power_state:'power off',instanceInfoHash:hash('{}')})
  await ctl.refresh()
  assert.equal(ctl.state().burnin.reason,'請先完成硬體盤點')
  ctl.burninFromManageable=false
  assert.match(ctl.state().burnin.reason,/manageable 狀態的機器暫不開放跑測/)
  node.provision_state='available'
  await ctl.refresh()
  assert.equal(ctl.state().burnin.reason,'請先完成硬體盤點')
  for(const state of ['enroll','deploying','cleaning','deploy failed','clean failed','adopt failed','error']){
    node.provision_state=state
    await ctl.refresh()
    assert.equal(ctl.state().burnin.startMode,null)
    assert.ok(ctl.state().burnin.reason.includes(state))
  }
  await assert.rejects(ctl.prepare('hold_start'),/跑測入口/)
  await assert.rejects(ctl.prepare('hold_restore'),/跑測入口/)
  await assert.rejects(ctl.prepare('hold_release'))
})

for(const origin of ['available','active','manageable'])test('all batch adapters and single writes are fenced during '+origin+' burn-in',async t=>{
  const {ctl,execute,profile,folder}=rig(t,origin)
  const fleet=new Fleet({legacy:ctl,folder,hardwareEnabled:true,batchDeploy:true,batchPrepare:true,batchInspect:true,batchReady:true})
  fleet.pilotNode=false
  fleet.controllers.clear()
  fleet.controllers.set(profile.nodeUuid,ctl)
  t.after(()=>fleet.shutdown())
  const plan=await ctl.prepare('burnin',undefined,undefined,undefined,0)
  await execute(plan,origin==='active'?{customerDowntime:true}:{})
  for(const action of ['deploy','inspect','ready','prepare']){
    const input={nodeUuids:[profile.nodeUuid],...(action==='deploy'?{imageId:profile.approvedImages[0].id}:{})}
    const result=fleet.batchPreflight(input,action)
    assert.equal(result.nodes[0].eligible,false)
    for(const code of origin==='active'?['CUSTOMER_HOLD','BURNIN_OPEN']:['BURNIN_OPEN']){
      assert.deepEqual(result.nodes[0].reasons.find(reason=>reason.code===code),{code,message:CUSTOMER_HOLD_REASON})
    }
  }
  for(const action of customerHoldFenced) await assert.rejects(ctl.prepare(action),{message:CUSTOMER_HOLD_REASON})
})

test('detached VIF on available node after active burn-in interruption allows finishEnabled and completes',async t=>{
  const {ctl,store,control,node,vifs,execute}=rig(t,'active')
  control.startFails=true
  const failed=await execute(await ctl.prepare('burnin'),{customerDowntime:true})
  assert.equal(failed.status,'failed')
  vifs.length=0
  Object.assign(node,{provision_state:'available',power_state:'power off',deploy_interface:'direct',automated_clean:false})
  await ctl.refresh()
  const hold=store.customerHoldState()
  assert.equal(ctl.customerHoldView(hold,true).restoreEnabled,true)
  assert.equal(ctl.customerHoldView(hold,false).restoreEnabled,false)
  assert.equal(ctl.state().burnin.finishEnabled,true)
  assert.equal((await execute(await ctl.prepare('burnin_finish'))).status,'completed')
  assert.equal(store.customerHoldState().blocked,false)
})
