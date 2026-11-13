import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rig, deferred, execution, settled } from './helpers/batch-rig.mjs'


test('two nodes run at once; jobs, events and results remain bound to each UUID',async t=>{
  const {fleet,calls,gates,ids,success}=rig(t)
  for(const id of ids)gates.set(id,deferred())
  const plans=await Promise.all(ids.map(id=>fleet.forNode(id).prepare('prepare')))
  const results=await Promise.all(ids.map((id,i)=>fleet.forNode(id).execute(execution(plans[i]))))
  assert.equal(calls.filter(c=>c.action==='prepare').length,2)
  for(let i=0;i<ids.length;i++) {
    const state=fleet.state(ids[i]);assert.equal(state.jobs[0].status,'running')
    assert.equal(state.jobs[0].id,results[i].jobId)
    assert.notEqual(results[0].jobId,results[1].jobId)
    const events=fleet.controllers.get(ids[i]).store.db.prepare('SELECT message FROM events').all()
    assert.ok(events.some(e=>e.message==='synthetic-event-'+ids[i]))
    assert.ok(!events.some(e=>e.message==='synthetic-event-'+ids[1-i]))
  }
  gates.get(ids[0]).resolve(success(ids[0]));await settled(fleet.controllers.get(ids[0]))
  assert.equal(fleet.state(ids[0]).jobs[0].status,'completed')
  assert.equal(fleet.state(ids[1]).jobs[0].status,'running')
  gates.get(ids[1]).resolve(success(ids[1]));await settled(fleet.controllers.get(ids[1]))
  assert.equal(fleet.state(ids[1]).jobs[0].status,'completed')
})

test('same-node admission closes the awaited-read race without blocking other nodes',async t=>{
  const {fleet,gates,snapshotGates,ids,success,calls}=rig(t),[a,b]=ids
  gates.set(a,deferred());gates.set(b,deferred())
  const pa=await fleet.forNode(a).prepare('prepare'),pb=await fleet.forNode(b).prepare('prepare')
  const block=deferred();snapshotGates.set(a,block)
  const first=fleet.forNode(a).execute(execution(pa))
  assert.equal(fleet.executingNodes.has(a),true)
  await assert.rejects(fleet.forNode(a).execute(execution(pa)),/這台機器/)
  await assert.rejects(fleet.forNode(a).prepare('prepare'),/這台機器/)
  await assert.rejects(fleet.forNode(a).startCycle({expectedCycleNumber:1,confirmed:true}),/這台機器/)
  assert.equal(fleet.state(a).stages.every(s=>!s.enabled),true)
  await fleet.forNode(b).execute(execution(pb))
  assert.equal(calls.filter(c=>c.action==='prepare').length,1)
  block.resolve();snapshotGates.delete(a);await first
  await assert.rejects(fleet.forNode(a).prepare('prepare'),/已有工作執行中/)
  assert.equal(calls.filter(c=>c.action==='prepare'&&c.nodeUuid===a).length,1)
  gates.get(a).resolve(success(a));gates.get(b).resolve(success(b))
  await Promise.all(ids.map(id=>settled(fleet.controllers.get(id))))
})

test('unknown result quarantines only its own node and permits another node to prepare and run',async t=>{
  const {fleet,gates,ids,success}=rig(t),[a,b]=ids
  gates.set(a,deferred());gates.set(b,deferred())
  const p=await fleet.forNode(a).prepare('prepare');await fleet.forNode(a).execute(execution(p))
  gates.get(a).resolve({ok:false,writesStarted:true,reason:'SYNTHETIC_UNCERTAIN'})
  await settled(fleet.controllers.get(a))
  assert.equal(fleet.state(a).quarantine,true)
  await fleet.forNode(b).refresh()
  assert.equal(fleet.state(b).quarantine,false)
  assert.equal(fleet.state(b).stages.find(s=>s.id==='prepare').enabled,true)
  const other=await fleet.forNode(b).prepare('prepare');await fleet.forNode(b).execute(execution(other))
  assert.equal(fleet.state(b).jobs[0].status,'running')
  assert.equal(fleet.state(a).jobs[0].result,'SYNTHETIC_UNCERTAIN')
  gates.get(b).resolve(success(b));await settled(fleet.controllers.get(b))
  assert.equal(fleet.state(b).jobs[0].status,'completed')
  assert.equal(fleet.state(a).jobs[0].status,'unknown')
})

test('shared administration remains exclusive during admission and persisted lifecycle execution',async t=>{
  const {fleet,gates,snapshotGates,ids,success}=rig(t),[a,b]=ids
  gates.set(a,deferred())
  const p=await fleet.forNode(a).prepare('prepare'),block=deferred();snapshotGates.set(a,block)
  const executionPromise=fleet.forNode(a).execute(execution(p))
  const assertAdministrativeBlocked=()=>{
    assert.throws(()=>fleet.idle(),/仍有執行中/)
    assert.throws(()=>fleet.editIdle(b),/請先等待/)
    assert.throws(()=>fleet.removalIdle(b),/未結束工作/)
  }
  assertAdministrativeBlocked()
  block.resolve();snapshotGates.delete(a);await executionPromise
  assert.equal(fleet.executingNodes.size,0);assertAdministrativeBlocked()
  gates.get(a).resolve(success(a));await settled(fleet.controllers.get(a))
  assert.doesNotThrow(()=>fleet.idle())
  fleet.claimed=true
  await assert.rejects(fleet.forNode(b).prepare('prepare'),/行政工作/)
  assert.equal(fleet.state(b).stages.filter(s=>!s.local).every(s=>!s.enabled),true)
  fleet.claimed=false
})

test('rejected admission releases only its own claim',async t=>{
  const {fleet,gates,snapshotGates,ids,success}=rig(t),[a,b]=ids
  gates.set(b,deferred())
  const p=await fleet.forNode(b).prepare('prepare'),block=deferred();snapshotGates.set(b,block)
  const running=fleet.forNode(b).execute(execution(p))
  await assert.rejects(fleet.forNode(a).execute({planId:randomUUID(),idempotencyKey:randomUUID()}))
  assert.equal(fleet.executingNodes.has(a),false);assert.equal(fleet.executingNodes.has(b),true)
  block.resolve();snapshotGates.delete(b);await running
  gates.get(b).resolve(success(b));await settled(fleet.controllers.get(b))
  assert.equal(fleet.executingNodes.size,0)
})
