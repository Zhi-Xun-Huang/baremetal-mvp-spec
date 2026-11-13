import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { BatchAssets } from '../batch-assets.mjs'
import { DomainError } from '../policy.mjs'
const input={customer:'Customer A',rack:'A01',count:3}
function fixture(fn){const e=new Engine(),a=new BatchAssets(e);try{fn(e,a)}finally{e.close()}}
test('rack registration is explicit, independently domained and replay does not add nodes/jobs',()=>fixture((e,a)=>{
  assert.equal(a.list().items.length,0);const first=a.register('operator',input,'asset-create-key')
  assert.equal(first.items.length,3);assert.equal(new Set(first.items.map(x=>x.domain_id)).size,3)
  assert.equal(a.register('operator',input,'asset-create-key').items.length,3);assert.equal(e.all('node').length,4);assert.equal(e.all('job').length,0)
}))
test('asset admission conflicts and duplicate customer-rack reject without partial additions',()=>fixture((e,a)=>{
  a.register('operator',input,'asset-create-key')
  assert.throws(()=>a.register('operator',{...input,count:2},'asset-create-key'),/IDEMPOTENCY_CONFLICT/)
  assert.throws(()=>a.register('operator',input,'asset-second-key'),/BATCH_ASSET_EXISTS/)
  assert.equal(a.list().items.length,3)
}))
test('asset roles and primitive bounded schema reject before hashing',()=>fixture((e,a)=>{
  for(const actor of ['viewer','approver'])assert.throws(()=>a.register(actor,input,'asset-create-key'),/ACCESS_DENIED/)
  for(const x of [{...input,count:0},{...input,count:9},{...input,count:1.2},{...input,count:'2'},{...input,customer:[]},{...input,rack:'<rack>'},{...input,customer:'  '},{...input,extra:true}])assert.throws(()=>a.register('operator',x,'asset-create-key'))
  let deep='rack';for(let i=0;i<1500;i++)deep=[deep]
  assert.throws(()=>a.register('operator',{...input,rack:deep},'asset-create-key'),/SCHEMA_INVALID/)
  assert.equal(e.runtimeStatus().blocked,false);assert.equal(a.list().items.length,0)
}))
test('asset rows bind node identity and all location fields to digest',()=>fixture((e,a)=>{
  const row=a.register('operator',input,'asset-create-key').items[0]
  e.put('batch_asset',row.node_id,{...row,rack:'OTHER'})
  assert.throws(()=>a.list(),/BATCH_ASSET_CHANGED/)
}))
test('actual node domain drift fails closed even when asset digest is unchanged',()=>fixture((e,a)=>{
  const row=a.register('operator',input,'asset-create-key').items[0],node=e.must('node',row.node_id)
  e.put('node',node.id,{...node,domain_id:'sim-other-domain'})
  assert.throws(()=>a.list(),/BATCH_ASSET_CHANGED/)
}))
test('ghost primary key and duplicate mapped row are rejected',()=>fixture((e,a)=>{
  const row=a.register('operator',input,'asset-create-key').items[0]
  e.put('batch_asset','sim-wrong-primary',row)
  assert.throws(()=>a.list(),/BATCH_ASSET_CHANGED/)
}))
test('failure on a later registration rolls back every node/asset/admission in that rack',()=>fixture((e,a)=>{
  const original=e.register.bind(e);let count=0;e.register=(...args)=>{if(++count===2)throw new DomainError('FIXTURE_REJECT',409);return original(...args)}
  assert.throws(()=>a.register('operator',input,'asset-create-key'),/FIXTURE_REJECT/)
  assert.equal(e.all('node').length,1);assert.equal(e.all('batch_asset').length,0);assert.equal(e.all('batch_asset_admission').length,0)
}))
test('storage latch keeps registered assets readable but refuses further writes',()=>fixture((e,a)=>{
  a.register('operator',input,'asset-create-key');e.beforeCommit=()=>{throw new Error('fixed asset commit-cut')}
  assert.throws(()=>a.register('operator',{...input,rack:'A02'},'asset-second-key'),/STORAGE_UNAVAILABLE/)
  assert.equal(a.list().items.length,3);assert.equal(a.list().runtime.blocked,true)
}))
