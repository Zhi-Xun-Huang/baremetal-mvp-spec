import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine, digest } from '../engine.mjs'
import { DeploymentCenter } from '../deployments.mjs'
import { EvidenceCenter } from '../evidence.mjs'

function fixture(run, scenario='success') {
  let now=Date.parse('2026-10-20T00:00:00Z')
  const e=new Engine(':memory:',()=>now), d=new DeploymentCenter(e), c=new EvidenceCenter(e)
  let order=d.create('operator',{ title:'證據不變量測試',node_id:e.all('node')[0].id,image_id:'sim-image-os',template_ids:e.templates().map(t=>t.id),scenario },'evidence-invariant-create')
  for(let i=0;i<9;i++){d.prepare('operator',order.id);d.approve('approver',order.id);order=d.run('operator',order.id)}
  const observe=(scenario='complete',key='evidence-invariant-observe')=>c.observe('operator',order.id,{scenario,expected_binding_digest:c.get(order.id).binding_digest},key)
  const sign=v=>c.signoff('approver',order.id,{report_id:v.latest.id,digest:v.latest.digest,expected_binding_digest:v.binding_digest})
  try { run({e,d,c,order,observe,sign,advance:ms=>{now+=ms}}) } finally {e.close()}
}

test('new report invalidates certificate without rewriting signed history or resubmitting jobs',()=>fixture(({e,c,order,observe,sign})=>{
  const signed=sign(observe()), old=structuredClone(signed.certificates), first=structuredClone(signed.latest), jobs=e.all('job')
  assert.equal(signed.status,'accepted')
  const v=observe('complete','evidence-invariant-second')
  assert.equal(v.status,'ready_for_review');assert.deepEqual(v.certificates,old)
  assert.deepEqual(v.reports.find(r=>r.id===first.id),first)
  assert.throws(()=>sign(signed),/EVIDENCE_REPORT_CHANGED/)
  assert.equal(c.get(order.id).status,'ready_for_review');assert.deepEqual(e.all('job'),jobs)
}))

test('expiry is a separate projection; original report/hash and certificate remain immutable',()=>fixture(({e,c,order,observe,sign,advance})=>{
  const signed=sign(observe()), first=structuredClone(signed.latest)
  advance(31*60_000)
  const v=c.get(order.id)
  assert.equal(v.status,'blocked');assert.equal(v.can_signoff,false)
  assert.ok(v.effective_checks.every(ch=>ch.result==='stale'))
  assert.deepEqual(v.latest,first);assert.deepEqual(e.get('delivery_report',first.id),first)
  assert.deepEqual(v.certificates,signed.certificates)
  assert.throws(()=>sign(signed),/EVIDENCE_NOT_READY/)
}))

test('GPU load and reboot have distinct synthetic probe receipts, not renamed AX results',()=>fixture(({observe})=>{
  const v=observe()
  assert.deepEqual(v.latest.probe_evidence.map(p=>p.id),['gpu_load','reboot'])
  for(const p of v.latest.probe_evidence){assert.equal(p.source,'simulator');assert.equal(p.result,'pass');assert.match(p.method,/synthetic-/)}
  const gpuOnly=observe('gpu_detected_only','evidence-invariant-gpu-only')
  assert.equal(gpuOnly.latest.probe_evidence.find(p=>p.id==='gpu_load').result,'unknown')
  assert.equal(gpuOnly.effective_checks.find(ch=>ch.id==='gpu_load').result,'unknown')
  assert.equal(gpuOnly.status,'blocked')
}))

test('generation change and node fence invalidate current evidence and prevent collecting while busy',()=>fixture(({e,c,order,observe,sign})=>{
  const signed=sign(observe()), node=e.get('node',order.node_id)
  node.generation++;e.put('node',node.id,node)
  let v=c.get(order.id)
  assert.equal(v.status,'blocked');assert.notEqual(v.binding_digest,signed.binding_digest)
  assert.deepEqual(v.certificates,signed.certificates)
  assert.throws(()=>sign(signed),/EVIDENCE_BINDING_CHANGED/)
  e.db.prepare('INSERT INTO fences VALUES(?,?)').run(e.resources(node)[0],'sim-fenced-job')
  v=c.get(order.id);assert.equal(v.can_observe,false);assert.equal(v.can_signoff,false)
}))

test('runtime latch invalidates certificate and a repeated signature cannot revive it',()=>fixture(({e,c,order,observe,sign})=>{
  const signed=sign(observe())
  e.runtime.storage_unavailable=true
  const v=c.get(order.id)
  assert.equal(v.status,'blocked');assert.equal(v.can_observe,false);assert.equal(v.can_signoff,false)
  assert.deepEqual(v.certificates,signed.certificates)
  assert.throws(()=>sign(signed),/STORAGE_UNAVAILABLE/)
}))

test('all eight check results cannot override a failed original acceptance',()=>fixture(({observe,sign})=>{
  const v=observe()
  assert.equal(v.workflow_accepted,false);assert.equal(v.status,'blocked')
  assert.equal(v.can_signoff,false);assert.throws(()=>sign(v),/EVIDENCE_NOT_READY/)
},'ax-fail'))

test('reads do not mutate business records or audit and hashes cover synthetic probe receipts',()=>fixture(({e,c,order,observe,sign})=>{
  const signed=sign(observe())
  const snapshot=()=>({rows:e.db.prepare("SELECT kind,id,body FROM records WHERE kind <> 'meta' ORDER BY kind,id").all(),audit:e.auditList(),fences:e.db.prepare('SELECT * FROM fences').all()})
  const before=snapshot()
  for(let i=0;i<3;i++){c.get(order.id);c.list()}
  assert.deepEqual(snapshot(),before)
  const record=e.get('delivery_report',signed.latest.id)
  const {digest:hash,...body}=record
  assert.equal(digest(body),hash)
  record.probe_evidence[0].method='tampered'
  e.put('delivery_report',record.id,record)
  const changed=c.get(order.id)
  assert.equal(changed.status,'blocked');assert.equal(changed.blocked_reason,'EVIDENCE_REPORT_CHANGED')
  assert.throws(()=>sign(signed),/EVIDENCE_REPORT_CHANGED/)
}))

test('failed certificate commit rolls back only the new certificate and retains the original report',()=>fixture(({e,c,order,observe,sign})=>{
  const v=observe(), reports=e.all('delivery_report')
  e.beforeCommit=()=>{throw new Error('synthetic commit failure')}
  assert.throws(()=>sign(v),/STORAGE_UNAVAILABLE/)
  assert.deepEqual(e.all('delivery_report'),reports)
  assert.equal(e.all('delivery_certificate').length,0)
  assert.equal(c.get(order.id).status,'blocked')
}))
