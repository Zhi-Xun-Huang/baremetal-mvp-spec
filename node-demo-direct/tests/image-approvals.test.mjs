import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { BatchStore } from '../server/batch-store.mjs'
import { ImageApprovals } from '../server/image-approvals.mjs'
import { createApi } from '../server/server.mjs'

function fixture(t, disk=false) {
  const folder=disk?mkdtempSync(join(tmpdir(),'syn-approvals-')):null
  const store=new Store(folder?join(folder,'fleet.sqlite'):':memory:')
  t.after(()=>{store.close();if(folder) rmSync(folder,{recursive:true})})
  const image={id:randomUUID(),name:'Synthetic Rocky',status:'active',diskFormat:'qcow2',containerFormat:'bare',
    sizeBytes:4096,hashAlgo:'sha512',sha512:'c'.repeat(128),osDistro:'rocky',architecture:null,wholeDiskCompatible:true,
    visibility:'private',rootfsUuid:randomUUID(),createdAt:new Date().toISOString()}
  const reads=[]
  const legacy={store,profile:{approvedImages:[],kernel:randomUUID()},bridge:{async invoke(action,query){
    assert.equal(action,'glance-candidates');reads.push(query);return {ok:true,images:[structuredClone(image)]}
  }}}
  const fleet={store,legacy,controllers:new Map(),batchEnabled:false}
  const service=fleet.imageApprovals=new ImageApprovals(fleet)
  const request={imageId:image.id,distro:'rocky',variant:'driver-ready',raid1:true}
  return {fleet,service,request,image,reads,store,legacy,approve:async()=>{
    await service.list('session');return service.approve(request,'operator','session')
  }}
}

test('Glance eligibility enforces whole OS, live status, digest, architecture and registered boot media',t=>{
  const {image,service,legacy}=fixture(t)
  assert.equal(service.view(image).eligible,true)
  assert.deepEqual(service.view(image).warnings.map(x=>x.code),['ARCH_UNMARKED'])
  for (const [patch,code] of [[{status:'queued'},'INACTIVE'],[{diskFormat:'aki'},'NON_OS'],[{diskFormat:'ari'},'NON_OS'],
    [{diskFormat:'iso'},'FORMAT'],[{containerFormat:'ova'},'CONTAINER'],[{sha512:'abc'},'HASH'],[{hashAlgo:'sha256'},'HASH'],
    [{architecture:'aarch64'},'ARCH'],[{nonOs:true},'NON_OS'],[{id:legacy.profile.kernel},'NON_OS'],
    [{wholeDiskCompatible:false},'DEPLOY_METADATA'],[{osDistro:null},'DEPLOY_METADATA']]) {
    const view=service.view({...image,...patch})
    assert.equal(view.eligible,false)
    assert.ok(view.reasons.some(r=>r.code===code))
  }
})

test('approval binds list and fresh exact image, independently of other operators',async t=>{
  const {image,service,request,reads}=fixture(t)
  await service.list('session')
  await assert.rejects(service.approve(request,'other','another'),/重新整理/)
  image.sha512='d'.repeat(128)
  await assert.rejects(service.approve(request,'operator','session'),/已變更/)
  assert.deepEqual(reads,[{},{imageId:image.id}])
  assert.equal(service.row(image.id),undefined)
  await service.list('session')
  image.id=randomUUID()
  await assert.rejects(service.approve(request,'operator','session'),/Glance/)
})

test('approval survives service recreation, builtin wins, revoke is durable, and reapproval checks rootfs',async t=>{
  const {image,service,request,approve,legacy,fleet}=fixture(t)
  const row=await approve()
  assert.equal(row.raidImageReady,true)
  assert.equal(row.approvedBy,'operator')
  const next=new ImageApprovals(fleet)
  assert.equal(next.effective(legacy.profile)[0].sha512,image.sha512)
  legacy.profile.approvedImages=[{id:image.id,sha512:'e'.repeat(128)}]
  assert.equal(next.effective(legacy.profile)[0].sha512,'e'.repeat(128))
  assert.equal(next.view(image).approval,'builtin')
  assert.throws(()=>next.revoke(image.id),/內建/)
  legacy.profile.approvedImages=[]
  assert.equal(service.view(image).approval,'approved')
  service.revoke(image.id)
  assert.equal(next.view(image).approval,'revoked')
  assert.deepEqual(next.effective(legacy.profile),[])
  image.rootfsUuid='invalid'
  await next.list('two')
  const direct=await next.approve(request,'operator','two')
  assert.equal(direct.raidImageReady,false)
  assert.equal(direct.raidImageReason,'映像未提供 rootfs_uuid，只能單碟部署')
})

test('an unresolved single deployment prevents revocation until its job completes',async t=>{
  const {store,approve,service,image}=fixture(t)
  await approve()
  const plan={id:randomUUID(),action:'deploy',image},id=randomUUID()
  store.plan(plan);store.begin({id,action:'deploy',title:'synthetic',planId:plan.id,idem:randomUUID()})
  for(const state of ['queued','running','unknown']){
    store.status(id,state);assert.throws(()=>service.revoke(image.id),/部署工作/)
  }
  store.status(id,'completed')
  assert.ok(service.revoke(image.id).revokedAt)
})

test('fleet image routes enforce session and CSRF with batch disabled, and mask bridge failures',async t=>{
  const {fleet,request,legacy}=fixture(t)
  const api=createApi(fleet,{port:0,auth:{getSessionFromRequest:r=>r.headers.cookie?{username:'operator',csrf:'csrf'}:null}})
  await new Promise(resolve=>api.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>api.close(resolve)))
  const url='http://127.0.0.1:'+api.address().port+'/demo-api/images/'
  const post=(path,value,csrf)=>fetch(url+path,{method:'POST',headers:{Cookie:'ok','Content-Type':'application/json','X-Demo-CSRF':csrf},body:JSON.stringify(value)})
  assert.equal((await fetch(url+'glance')).status,401)
  assert.equal((await fetch(url+'glance',{headers:{Cookie:'ok'}})).status,200)
  assert.equal((await post('approve',request,'wrong')).status,403)
  assert.equal((await post('approve',request,'csrf')).status,200)
  assert.equal((await post(request.imageId+'/revoke',{},'wrong')).status,403)
  assert.equal((await post(request.imageId+'/revoke',{},'csrf')).status,200)
  legacy.bridge.invoke=async()=>{throw new Error('PRIVATE_TEST')}
  const reply=await fetch(url+'glance',{headers:{Cookie:'ok'}})
  assert.equal(reply.status,502);assert.doesNotMatch(await reply.text(),/PRIVATE_TEST/)
})


test('standalone deploy batch keeps its image until confirmation and reconciliation are resolved',async t=>{
  const {store,approve,service,image}=fixture(t,true)
  await approve()
  const batches=new BatchStore(store), planId=randomUUID(), id=randomUUID(), at=new Date().toISOString()
  batches.save({id:planId,digest:'a',createdBy:'operator',createdAt:at,expiresAt:at,image:{id:image.id}})
  batches.close()
  store.db.prepare('INSERT INTO batch_runs(id,plan_id,operator,confirmed_at,idem,request_digest,status) VALUES(?,?,?,?,?,?,?)')
    .run(id,planId,'operator',at,randomUUID(),'synthetic','confirmed')
  for(const status of ['confirmed','dispatching','paused_restart','needs_reconciliation']){
    store.db.prepare('UPDATE batch_runs SET status=? WHERE id=?').run(status,id)
    assert.throws(()=>service.revoke(image.id),/批次部署/)
  }
  store.db.prepare("UPDATE batch_runs SET status='completed' WHERE id=?").run(id)
  assert.ok(service.revoke(image.id).revokedAt)
})
