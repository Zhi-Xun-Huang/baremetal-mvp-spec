import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { BatchAssets } from '../batch-assets.mjs'
import { BatchCenter } from '../batches.mjs'
import { DeploymentCenter } from '../deployments.mjs'
const token=w=>({wave_id:w.id,digest:w.digest})
function fixture(fn){const e=new Engine(':memory:',()=>1800000000000),a=new BatchAssets(e),r=new RecipeService(e),b=new BatchCenter(e);try{
  for(const rack of ['A01','A02'])a.register('operator',{customer:'Customer A',rack,count:2},'batch-rack-'+rack)
  const rows=a.list().items,draft=r.draft('operator',{name:'Batch recipe',description:'',choice:{image_id:'sim-image-os',template_ids:e.templates().map(t=>t.id),timeout_profile_id:'sim-timeout-default-v1',acceptance_profile_id:'sim-acceptance-basic-v1'}},'batch-recipe-key')
  const version=r.publish('approver',draft.id,{digest:draft.digest,revision:draft.revision})
  const input={title:'Two racks',customer:'Customer A',recipe_id:version.id,node_ids:rows.map(x=>x.node_id),canary_ids:['A01','A02'].map(rack=>rows.find(x=>x.rack===rack).node_id),limits:{global:2,per_rack:1,per_domain:1},scenario:'success'}
  fn({e,a,r,b,rows,input,version})
}finally{e.close()}}
function wave(b,id,key){const w=b.prepare('operator',id,key).wave;b.approveWave('approver',id,token(w));return b.run('operator',id,token(w))}
test('two racks deliver canaries first, then all remaining nodes using one pinned recipe',()=>fixture(({e,b,input,version})=>{
  const batch=b.create('operator',input,'batch-create-key');assert.equal(e.all('job').length,0)
  b.approve('approver',batch.id,{digest:batch.digest});assert.equal(e.all('approval').length,0)
  for(let i=0;i<9;i++){const v=wave(b,batch.id,'batch-canary-'+i);assert.ok(v.wave.entries.every(x=>input.canary_ids.includes(x.node_id)))}
  const pending=b.get(batch.id);assert.equal(pending.can_release,true);assert.ok(pending.members.filter(m=>!m.canary).every(m=>m.deployment.completed_count===0))
  b.release('approver',batch.id,{digest:batch.digest})
  for(let i=0;i<9;i++)wave(b,batch.id,'batch-rest-'+i)
  assert.equal(b.get(batch.id).state,'delivered');assert.ok(b.get(batch.id).members.every(m=>m.deployment.accepted&&m.deployment.recipe.id===version.id));assert.equal(e.all('job').length,36)
}))
test('batch validates role, exactly one selected canary per rack, customer and fixed limits',()=>fixture(({b,input})=>{
  assert.throws(()=>b.create('viewer',input,'batch-create-key'),/ACCESS_DENIED/)
  for(const patch of [{node_ids:[...input.node_ids,input.node_ids[0]]},{canary_ids:[input.canary_ids[0]]},{customer:'OTHER'},{limits:{global:9,per_rack:1,per_domain:1}},{recipe_id:{}},{scenario:'success',fault_node_id:input.node_ids[0]}])assert.throws(()=>b.create('operator',{...input,...patch},'batch-create-key'))
}))
test('retirement blocks only fresh admission; replay and existing batch continue pinning v1',()=>fixture(({e,r,b,input,version})=>{
  const batch=b.create('operator',input,'batch-create-key');r.retire('approver',version.id)
  assert.equal(b.create('operator',input,'batch-create-key').id,batch.id)
  assert.throws(()=>b.create('operator',input,'batch-new-key'),/RECIPE_NOT_PUBLISHED/)
  b.approve('approver',batch.id,{digest:batch.digest});wave(b,batch.id,'batch-pinned-wave');assert.equal(b.get(batch.id).recipe.version,1);assert.equal(e.all('job').length,2)
}))
test('busy later member rolls back all newly created child orders and admission',()=>fixture(({e,b,input})=>{
  const busy=input.node_ids.at(-1);new DeploymentCenter(e).create('operator',{title:'Existing',node_id:busy,recipe_id:input.recipe_id,scenario:'success'},'existing-order-key')
  assert.throws(()=>b.create('operator',input,'batch-create-key'),/DEPLOYMENT_EXISTS/)
  assert.equal(e.all('deployment').length,1);assert.equal(e.all('batch').length,0);assert.equal(e.all('batch_member').length,0);assert.equal(e.all('batch_admission').length,0)
}))
test('scope/wave digest tampering fails closed with no approval or job',()=>fixture(({e,b,input})=>{
  const batch=b.create('operator',input,'batch-create-key');b.approve('approver',batch.id,{digest:batch.digest})
  const w=b.prepare('operator',batch.id,'batch-prepare-key').wave
  e.put('batch_wave',w.id,{...w,entries:w.entries.map((x,i)=>i?x:{...x,node_id:'sim-foreign-node'})})
  assert.throws(()=>b.get(batch.id),/WAVE_DIGEST_MISMATCH/);assert.equal(e.all('job').length,0);assert.equal(e.all('approval').length,0)
}))
test('wave width of one does not starve either rack or skip stages',()=>fixture(({e,b,input})=>{
  const batch=b.create('operator',{...input,limits:{global:1,per_rack:1,per_domain:1}},'batch-create-key');b.approve('approver',batch.id,{digest:batch.digest})
  for(let i=0;i<18;i++){const v=wave(b,batch.id,'batch-width-'+i);assert.equal(v.wave.entries.length,1)}
  assert.equal(b.get(batch.id).can_release,true);assert.equal(e.all('job').length,18)
}))
test('fault assignment may target remaining non-canary, never infects normal peers',()=>fixture(({b,input})=>{
  const target=input.node_ids.find(n=>!input.canary_ids.includes(n))
  const batch=b.create('operator',{...input,scenario:'boot-failed',fault_node_id:target},'batch-create-key')
  assert.equal(batch.members.find(m=>m.node_id===target).deployment.scenario,'boot-failed')
  assert.ok(batch.members.filter(m=>m.node_id!==target).every(m=>m.deployment.scenario==='success'))
}))
test('prepare idempotency is batch scoped and old keys never generate another phase',()=>fixture(({e,b,input})=>{
  const batch=b.create('operator',input,'batch-create-key');b.approve('approver',batch.id,{digest:batch.digest})
  wave(b,batch.id,'batch-prepare-key');const count=e.all('plan').length
  b.prepare('operator',batch.id,'batch-prepare-key');assert.equal(e.all('plan').length,count)
  assert.throws(()=>b.create('operator',{...input,title:'Changed'},'batch-create-key'),/IDEMPOTENCY_CONFLICT/)
}))
