import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename, resolve } from 'node:path'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { BatchAssets } from '../batch-assets.mjs'
import { BatchCenter } from '../batches.mjs'
import { DeploymentCenter } from '../deployments.mjs'
function setup(e, { scenario = 'success', count = 2, global = 2 } = {}) {
  const assets = new BatchAssets(e), recipes = new RecipeService(e), b = new BatchCenter(e)
  for(const rack of ['A01','A02']) assets.register('operator',{customer:'客戶A',rack,count},'resilience-rack-'+rack)
  const rows=assets.list().items
  const d=recipes.draft('operator',{name:'標準批次配方',description:'',choice:{image_id:'sim-image-os',template_ids:e.templates().map(t=>t.id),timeout_profile_id:'sim-timeout-default-v1',acceptance_profile_id:'sim-acceptance-basic-v1'}},'resilience-recipe')
  const v=recipes.publish('approver',d.id,{digest:d.digest,revision:d.revision})
  const canary_ids=['A01','A02'].map(rack=>rows.filter(a=>a.rack===rack).sort((a,b)=>a.node_id.localeCompare(b.node_id))[0].node_id)
  const input={title:'批次韌性',customer:'客戶A',recipe_id:v.id,node_ids:rows.map(a=>a.node_id),canary_ids,limits:{global,per_rack:1,per_domain:1},scenario,...(scenario==='success'?{}:{fault_node_id:canary_ids.slice().sort()[0]})}
  const batch=b.create('operator',input,'resilience-create-key')
  b.approve('approver',batch.id,{digest:batch.digest})
  return {b,id:batch.id,rows,input,v}
}
const prepare=(b,id,key)=>b.prepare('operator',id,key).wave
const approve=(b,id,w)=>b.approveWave('approver',id,{wave_id:w.id,digest:w.digest})
const run=(b,id,w)=>b.run('operator',id,{wave_id:w.id,digest:w.digest})
function fixture(fn){const e=new Engine(':memory:',()=>1800000000000);try{fn(e)}finally{e.close()}}
test('batch wave approval is all-or-none when one node revision changes',()=>fixture(e=>{
  const {b,id}=setup(e),w=prepare(b,id,'resilience-wave-key')
  const node=e.must('node',w.entries[1].node_id);e.tx(()=>e.saveNode(node))
  assert.throws(()=>approve(b,id,w))
  assert.equal(e.all('approval').length,0);assert.equal(e.all('job').length,0)
}))
test('retired recipe retains batch pin but actual template content drift blocks dispatch',()=>fixture(e=>{
  const {b,id,v}=setup(e),w=prepare(b,id,'resilience-wave-key')
  new RecipeService(e).retire('approver',v.id)
  approve(b,id,w)
  const t=e.must('template','sim-template-configdrive-1');e.tx(()=>e.put('template',t.id,{...t,content:{...t.content,hostname:'sim-changed'}}))
  assert.throws(()=>run(b,id,w))
  assert.equal(e.all('job').length,0);assert.equal(e.all('approval').filter(a=>a.consumed_by).length,0)
}))
test('old wave run/review replay cannot advance a newer prepared wave',()=>fixture(e=>{
  const {b,id}=setup(e),w=prepare(b,id,'resilience-first-wave')
  approve(b,id,w);run(b,id,w)
  const next=prepare(b,id,'resilience-next-wave'),before=JSON.stringify([e.all('plan'),e.all('job'),e.all('approval')])
  try{run(b,id,w)}catch{}
  assert.equal(JSON.stringify([e.all('plan'),e.all('job'),e.all('approval')]),before)
  assert.equal(b.get(id).wave.id,next.id)
}))
test('unknown and global stop preserve fences and never permit per-node bypass',()=>fixture(e=>{
  const {b,id}=setup(e,{scenario:'submit-unknown',count:1})
  for(let i=0;i<3;i++){const w=prepare(b,id,'resilience-wave-'+i);approve(b,id,w);run(b,id,w)}
  const view=b.get(id),m=view.members.find(m=>m.deployment.phases[2].job?.fence==='quarantined')
  assert.ok(m);const old=structuredClone(m.deployment.phases[2].job),jobs=e.all('job').length
  b.stop('operator',id);b.get(id);b.list()
  assert.equal(e.must('job',old.id).fence,'quarantined');assert.equal(e.all('job').length,jobs)
  assert.throws(()=>b.prepare('operator',id,'resilience-no-retry'))
  assert.throws(()=>new DeploymentCenter(e).prepare('operator',m.deployment.id),/BATCH_ACTION_REQUIRED/)
  assert.equal(e.must('job',old.id).steps.map(s=>s.submission_count).join(),old.steps.map(s=>s.submission_count).join())
}))
test('isolated SQLite reopen keeps approved unsubmitted wave unchanged and does not dispatch',()=>{
  const directory=mkdtempSync(join(tmpdir(),'aidc-batch-reopen-')),file=join(directory,'test.sqlite')
  let e,now=1800000000000
  try{
    e=new Engine(file,()=>now);const {b,id}=setup(e),w=prepare(b,id,'resilience-reopen-wave');approve(b,id,w)
    const before=JSON.stringify([e.all('batch'),e.all('batch_wave'),e.all('deployment'),e.all('plan'),e.all('approval'),e.all('job')])
    e.close();e=null;now+=1000;e=new Engine(file,()=>now)
    const resumed=new BatchCenter(e);resumed.get(id);resumed.list()
    assert.equal(JSON.stringify([e.all('batch'),e.all('batch_wave'),e.all('deployment'),e.all('plan'),e.all('approval'),e.all('job')]),before)
    assert.equal(e.all('job').length,0)
    run(resumed,id,w);assert.equal(e.all('job').length,2)
  }finally{e?.close();assert.equal(dirname(resolve(directory)),resolve(tmpdir()));assert.ok(basename(directory).startsWith('aidc-batch-reopen-'));rmSync(directory,{recursive:true})}
})
test('prepare commit failure creates no partial wave/plans and leaves runtime read-only',()=>fixture(e=>{
  const {b,id}=setup(e)
  e.beforeCommit=()=>{throw new Error('fixed batch commit-cut')}
  assert.throws(()=>prepare(b,id,'resilience-commit-wave'),/STORAGE_UNAVAILABLE/)
  assert.equal(e.all('batch_wave').length,0);assert.equal(e.all('plan').length,0);assert.equal(e.all('job').length,0)
  assert.equal(b.get(id).runtime.blocked,true)
}))
test('unsubmitted expired wave can be explicitly superseded without losing evidence or running stale tokens',()=>fixture(e=>{
  const {b,id}=setup(e),old=prepare(b,id,'resilience-expiring-wave');approve(b,id,old)
  const approvals=structuredClone(e.all('approval'))
  e.now=()=>1800001000000
  assert.throws(()=>run(b,id,old));assert.equal(e.all('job').length,0)
  b.supersedeWave('operator',id,{wave_id:old.id,digest:old.digest})
  assert.deepEqual(e.all('approval'),approvals)
  const next=prepare(b,id,'resilience-replaced-wave');assert.notEqual(next.id,old.id)
  assert.equal(e.all('plan').length,4);assert.equal(e.all('batch_wave').find(w=>w.id===old.id).state,'superseded')
  approve(b,id,next);const before=JSON.stringify(e.all('job'))
  try{run(b,id,old)}catch{}
  assert.equal(JSON.stringify(e.all('job')),before)
  run(b,id,next);assert.equal(e.all('job').length,2)
}))
test('a wave with any already-submitted member can never be superseded or reset',()=>fixture(e=>{
  const {b,id}=setup(e),w=prepare(b,id,'resilience-started-wave');approve(b,id,w)
  new DeploymentCenter(e,{batchMode:true}).run('operator',w.entries[0].deployment_id)
  assert.throws(()=>b.supersedeWave('operator',id,{wave_id:w.id,digest:w.digest}))
  assert.equal(e.all('job').length,1)
  run(b,id,w);assert.equal(e.all('job').length,2)
  assert.ok(e.all('job').every(j=>j.steps.every(s=>s.submission_count===1)))
}))
test('canary acceptance drift after release prevents claiming remaining nodes',()=>fixture(e=>{
  const {b,id}=setup(e)
  for(let i=0;i<9;i++){const w=prepare(b,id,'resilience-canary-wave-'+i);approve(b,id,w);run(b,id,w)}
  b.release('approver',id,{digest:b.get(id).digest})
  const canary=b.get(id).members.find(m=>m.canary),node=e.must('node',canary.node_id)
  e.tx(()=>{node.workload_ready=false;e.saveNode(node)})
  const count=e.all('job').length
  assert.equal(b.get(id).can_prepare,false)
  assert.throws(()=>prepare(b,id,'resilience-no-canary-drift'))
  assert.equal(e.all('job').length,count)
}))
test('degraded notification rejects destructive wave prepare atomically',()=>fixture(e=>{
  const {b,id}=setup(e)
  for(let i=0;i<2;i++){const w=prepare(b,id,'resilience-notice-wave-'+i);approve(b,id,w);run(b,id,w)}
  new DeploymentCenter(e).notifications.setMode('operator',{mode:'reject'})
  const count=e.all('plan').length
  assert.throws(()=>prepare(b,id,'resilience-notice-erase'))
  assert.equal(e.all('plan').length,count)
}))
