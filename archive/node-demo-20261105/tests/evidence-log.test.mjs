import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'

// Synthetic SQLite store and in-memory bridge only; no host connection.
function rig(t,evidence=[]) {
  const store=new Store(join(mkdtempSync(join(tmpdir(),'aidc-evidence-log-')),'test.sqlite'))
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic-node',inventoryOnly:false,registeredNode:true,disks:[]}
  const ctl=new Controller({store,profile,machine:{id:profile.nodeUuid,name:profile.nodeName,disks:[],gpus:[]},assets:[],evidence,bridge:{invoke:async()=>({ok:false})}})
  t.after(()=>{ctl.shutdown();store.close()})
  return {store,ctl}
}
function job(store,action,status,result='SYN_RESULT') {
  const id=randomUUID(),planId=randomUUID()
  store.plan({id:planId,action,cycleNumber:store.cycleNumber()})
  store.begin({id,action,title:'SYN '+action,planId,idem:randomUUID()})
  if(status!=='queued') store.status(id,status,result)
  return id
}
const inventory=at=>({report:{captured_at:at,gpus:{status:'complete',devices:[]},disks:{devices:[{},{},{}]},
  cpu:{model_name:'SYN CPU',count:2},memory:{total_bytes:1024**3},system:{manufacturer:'SYN',product_name:'SYN',serial_number:'SYN'}}})

test('evidence keeps every terminal job, newest first, and omits in-flight work',t=>{
  const {store,ctl}=rig(t)
  const failed=job(store,'inspect','failed','SYN_FAIL')
  const done=job(store,'erase','completed')
  job(store,'deploy','queued')
  const ev=ctl.state().evidence
  assert.deepEqual(ev.map(e=>e.id),['job-'+done,'job-'+failed])
  assert.equal(ev[0].status,'completed');assert.equal(ev[1].status,'failed');assert.equal(ev[1].summary,'SYN_FAIL')
  assert.equal(ev[0].kind,'job');assert.equal(ev[0].cycleNumber,1)
})

test('re-inventory and new cycles do not erase earlier inventory/acceptance records',t=>{
  const {store,ctl}=rig(t)
  store.set('inventory',inventory('2026-01-01T00:00:00Z'))
  store.set('acceptance',{at:'2026-01-02T00:00:00Z',notes:'SYN accepted'})
  job(store,'recycle','completed')
  ctl.startCycle({expectedCycleNumber:1,confirmed:true})
  store.set('inventory',inventory('2026-01-03T00:00:00Z'))
  const ev=ctl.state().evidence
  const ids=ev.map(e=>e.id)
  for(const id of ['inventory-2026-01-03T00:00:00Z','inventory-2026-01-01T00:00:00Z','acceptance-2026-01-02T00:00:00Z']) assert.ok(ids.includes(id),id)
  assert.equal(ev.find(e=>e.id==='inventory-2026-01-01T00:00:00Z').cycleNumber,1)
  assert.equal(ev.find(e=>e.id==='inventory-2026-01-03T00:00:00Z').cycleNumber,2)
  assert.match(ev.find(e=>e.id==='inventory-2026-01-03T00:00:00Z').summary,/3 顆磁碟/)
})

test('within one cycle, re-inventory, cleared inventory and re-acceptance keep earlier entries once',t=>{
  const {store,ctl}=rig(t)
  store.set('inventory',inventory('2026-02-01T00:00:00Z'))
  store.set('inventory',inventory('2026-02-02T00:00:00Z'))
  store.set('inventory',inventory('2026-02-02T00:00:00Z'))
  store.set('inventory',null)
  store.set('acceptance',{at:'2026-02-03T00:00:00Z',notes:'SYN first'})
  store.set('acceptance',{at:'2026-02-04T00:00:00Z',notes:'SYN second'})
  const ids=ctl.state().evidence.map(e=>e.id)
  assert.deepEqual(ids,['acceptance-2026-02-04T00:00:00Z','acceptance-2026-02-03T00:00:00Z','inventory-2026-02-02T00:00:00Z','inventory-2026-02-01T00:00:00Z'])
})

test('pre-archive data (cycle archive and current keys only) is still shown without duplicates',t=>{
  const {store,ctl}=rig(t)
  const raw=(k,v)=>store.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,JSON.stringify(v))
  raw('cycleArchives',[{number:1,inventory:inventory('2026-03-01T00:00:00Z'),acceptance:null}])
  raw('inventory',inventory('2026-03-02T00:00:00Z'))
  store.recordEvidence('inventory',inventory('2026-03-02T00:00:00Z'))
  const ids=ctl.state().evidence.map(e=>e.id)
  assert.deepEqual(ids,['inventory-2026-03-02T00:00:00Z','inventory-2026-03-01T00:00:00Z'])
})

test('static imported evidence is labelled and sorted with live records, not pinned on top',t=>{
  const {store,ctl}=rig(t,[{id:'SYN-OLD',title:'SYN import',status:'verified',observedAt:'2000-01-01T00:00:00Z',summary:'SYN',source:'SYN report'}])
  const id=job(store,'inspect','unknown','SYN_UNKNOWN')
  const ev=ctl.state().evidence
  assert.deepEqual(ev.map(e=>e.id),['job-'+id,'SYN-OLD'])
  assert.equal(ev[1].kind,'historical');assert.match(ev[1].source,/歷史匯入/)
  assert.equal(ev[0].status,'unknown')
})
