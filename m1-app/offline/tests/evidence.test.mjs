import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,dirname,basename} from 'node:path'
import {Engine,digest} from '../engine.mjs'
import {DeploymentCenter} from '../deployments.mjs'
import {EvidenceCenter} from '../evidence.mjs'

function complete(e,name='sim-evidence-test-node') {
  const node=e.register('operator',{name}), d=new DeploymentCenter(e)
  let v=d.create('operator',{title:'交付證據測試',node_id:node.id,image_id:'sim-image-os',template_ids:e.templates().map(t=>t.id),scenario:'success'},'evidence-create-'+name)
  for(let i=0;i<9;i++){d.prepare('operator',v.id);d.approve('approver',v.id);v=d.run('operator',v.id)}
  assert.equal(v.accepted,true)
  return v
}
const observe=(c,id,scenario='complete',key='evidence-test-observe')=>c.observe('operator',id,{scenario,expected_binding_digest:c.get(id).binding_digest},key)
const sign=(c,v)=>c.signoff('approver',v.deployment_id,{report_id:v.latest.id,digest:v.latest.digest,expected_binding_digest:v.binding_digest})
for(const scenario of ['raid_syncing','gpu_detected_only','stale_inventory','partial_erase','unknown_operation'])test(scenario+' cannot be signed as completed delivery',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), v=observe(c,order.id,scenario)
    assert.ok(['blocked','pending'].includes(v.status));assert.equal(v.can_signoff,false)
    assert.throws(()=>sign(c,v),/EVIDENCE_NOT_READY/)
    assert.equal(e.all('delivery_certificate').length,0)
  }finally{e.close()}
})

test('idempotency includes the deployment path and actor, with independent evidence records',()=>{
  const e=new Engine()
  try {
    const a=complete(e,'sim-evidence-a'), b=complete(e,'sim-evidence-b'), c=new EvidenceCenter(e)
    const v=observe(c,a.id)
    assert.equal(observe(c,a.id).latest.id,v.latest.id)
    assert.throws(()=>observe(c,b.id),/IDEMPOTENCY_CONFLICT/)
    assert.throws(()=>observe(c,a.id,'partial_erase'),/IDEMPOTENCY_CONFLICT/)
    assert.equal(e.all('delivery_report').length,1)
    assert.equal(e.all('delivery_request').length,1)
    assert.equal(c.get(b.id).status,'missing')
    assert.throws(()=>c.signoff('approver',b.id,{report_id:v.latest.id,digest:v.latest.digest,expected_binding_digest:c.get(b.id).binding_digest}),/EVIDENCE_REPORT_CHANGED/)
  }finally{e.close()}
})

test('an old observation key identifies its original report while returning the current view',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), first=observe(c,order.id)
    const newer=observe(c,order.id,'complete','evidence-another-key')
    const replay=observe(c,order.id)
    assert.equal(replay.request_report_id,first.latest.id)
    assert.equal(replay.latest.id,newer.latest.id)
    assert.equal(e.all('delivery_report').length,2)
  }finally{e.close()}
})

test('corrupt evidence admission blocks the entire local ledger until offline inspection, never silent repair',()=>{
  const e=new Engine()
  try {
    const a=complete(e,'sim-evidence-global-a'), b=complete(e,'sim-evidence-global-b'), c=new EvidenceCenter(e)
    sign(c,observe(c,a.id))
    observe(c,b.id,'complete','evidence-b-key')
    const admission=e.all('delivery_request').find(q=>q.deployment_id===b.id)
    admission.hash='sha256:'+'0'.repeat(64);e.put('delivery_request',admission.id,admission)
    assert.equal(c.get(a.id).status,'blocked')
    assert.equal(c.get(a.id).blocked_reason,'EVIDENCE_REPORT_CHANGED')
    assert.equal(c.get(a.id).certificates.length,1)
    assert.throws(()=>observe(c,a.id,'complete','evidence-new-a-key'),/EVIDENCE_REPORT_CHANGED/)
    assert.throws(()=>observe(c,b.id,'complete','evidence-b-key'),/EVIDENCE_REPORT_CHANGED/)
  }finally{e.close()}
})

test('strict input shape and role matrix reject before any evidence record is written',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), binding=c.get(order.id).binding_digest
    for(const actor of ['viewer','approver']) assert.throws(()=>c.observe(actor,order.id,{scenario:'complete',expected_binding_digest:binding},'evidence-role-test'),/ACCESS_DENIED/)
    for(const input of [null,[],{scenario:'not-supported',expected_binding_digest:binding},{scenario:'complete',expected_binding_digest:binding,url:'https://invalid.example'}]) assert.throws(()=>c.observe('operator',order.id,input,'evidence-shape-test'),/SCHEMA_INVALID/)
    assert.equal(e.all('delivery_report').length,0);assert.equal(e.runtimeStatus().blocked,false)
    const v=observe(c,order.id)
    for(const actor of ['viewer','operator']) assert.throws(()=>c.signoff(actor,order.id,{report_id:v.latest.id,digest:v.latest.digest,expected_binding_digest:binding}),/ACCESS_DENIED/)
  }finally{e.close()}
})

test('certificate and relocated report tampering blocks delivery instead of hiding damaged history',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), signed=sign(c,observe(c,order.id))
    const cert=e.get('delivery_certificate',signed.certificates[0].id)
    cert.created_by='sim-tampered';e.put('delivery_certificate',cert.id,cert)
    assert.equal(c.get(order.id).blocked_reason,'EVIDENCE_REPORT_CHANGED')
    assert.throws(()=>sign(c,signed),/EVIDENCE_REPORT_CHANGED/)
    e.put('delivery_certificate',cert.id,signed.certificates[0])
    const report=e.get('delivery_report',signed.latest.id)
    report.deployment_id='sim-another-work-order';e.put('delivery_report',report.id,report)
    const hidden=c.get(order.id)
    assert.equal(hidden.status,'blocked');assert.equal(hidden.blocked_reason,'EVIDENCE_REPORT_CHANGED')
    assert.equal(hidden.can_observe,false)
  }finally{e.close()}
})

test('a null ledger payload is reported as damaged history, without a generic storage exception',()=>{
  for(const kind of ['delivery_report','delivery_certificate','delivery_request']){
    const e=new Engine()
    try {
      const order=complete(e), c=new EvidenceCenter(e)
      e.put(kind,'sim-corrupt-null',null)
      assert.equal(c.get(order.id).blocked_reason,'EVIDENCE_REPORT_CHANGED')
      assert.equal(e.runtimeStatus().blocked,false)
      assert.throws(()=>observe(c,order.id),/EVIDENCE_REPORT_CHANGED/)
      assert.equal(e.runtimeStatus().blocked,false)
    }finally{e.close()}
  }
})

test('future observations with a valid payload digest are not usable as current proof',()=>{
  const now=Date.parse('2026-10-20T00:00:00Z'), e=new Engine(':memory:',()=>now)
  try {
    const order=complete(e), c=new EvidenceCenter(e), v=observe(c,order.id)
    const r=e.get('delivery_report',v.latest.id)
    r.checks[0].observed_at=new Date(now+61_000).toISOString()
    const {digest:ignored,...body}=r;r.digest=digest(body);e.put('delivery_report',r.id,r)
    assert.equal(c.get(order.id).effective_checks[0].result,'stale')
    assert.throws(()=>sign(c,c.get(order.id)),/EVIDENCE_NOT_READY/)
  }finally{e.close()}
})

test('a current node fence revokes delivery readiness and blocks both collection and signature replay',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), signed=sign(c,observe(c,order.id))
    const node=e.get('node',order.node_id)
    e.db.prepare('INSERT INTO fences VALUES(?,?)').run(e.resources(node)[0],'sim-held-evidence-job')
    const v=c.get(order.id)
    assert.equal(v.blocked_reason,'NODE_BUSY');assert.equal(v.can_observe,false)
    assert.throws(()=>observe(c,order.id,'complete','evidence-fenced-new'),/NODE_BUSY/)
    assert.throws(()=>sign(c,signed),/EVIDENCE_NOT_READY/)
    assert.deepEqual(v.certificates,signed.certificates)
  }finally{e.close()}
})

test('matching AX checks without independent synthetic probe receipts do not pass load or reboot',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), v=observe(c,order.id), r=e.get('delivery_report',v.latest.id)
    r.probe_evidence=[]
    const {digest:ignored,...body}=r;r.digest=digest(body);e.put('delivery_report',r.id,r)
    const projected=c.get(order.id)
    for(const id of ['gpu_load','reboot']) assert.equal(projected.effective_checks.find(ch=>ch.id===id).reason,'PROBE_RECEIPT_MISSING')
    assert.equal(projected.effective_checks.find(ch=>ch.id==='gpu_driver').result,'pass')
    assert.throws(()=>sign(c,projected),/EVIDENCE_NOT_READY/)
  }finally{e.close()}
})

test('observe commit failure preserves workflow and rolls back report/request/audit',()=>{
  const e=new Engine()
  try {
    const order=complete(e), c=new EvidenceCenter(e), jobs=e.all('job'), audit=e.auditList()
    e.beforeCommit=()=>{throw Error('synthetic failure')}
    assert.throws(()=>observe(c,order.id),/STORAGE_UNAVAILABLE/)
    assert.equal(e.all('delivery_report').length,0);assert.equal(e.all('delivery_request').length,0)
    assert.deepEqual(e.all('job'),jobs);assert.deepEqual(e.auditList(),audit)
  }finally{e.close()}
})

test('SQLite restart retains reports and signatures exactly without creating jobs or replaying a collector',()=>{
  const folder=mkdtempSync(join(tmpdir(),'aidc-evidence-')), path=join(folder,'state.sqlite')
  let e
  try {
    e=new Engine(path);const order=complete(e), c=new EvidenceCenter(e), signed=sign(c,observe(c,order.id)), jobs=e.all('job')
    const records=e.all('delivery_report'),certs=e.all('delivery_certificate'),requests=e.all('delivery_request')
    e.close();e=new Engine(path)
    const reopened=new EvidenceCenter(e).get(order.id)
    assert.equal(reopened.status,'accepted');assert.deepEqual(reopened.latest,signed.latest)
    assert.deepEqual(e.all('delivery_report'),records);assert.deepEqual(e.all('delivery_certificate'),certs)
    assert.deepEqual(e.all('delivery_request'),requests);assert.deepEqual(e.all('job'),jobs)
  }finally{
    e?.close()
    assert.equal(dirname(resolve(folder)),resolve(tmpdir()));assert.ok(basename(folder).startsWith('aidc-evidence-'))
    rmSync(folder,{recursive:true,force:true})
  }
})
