import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { DeploymentCenter } from '../deployments.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

function complete(e) {
  const d=new DeploymentCenter(e)
  let v=d.create('operator',{title:'證據交付單',node_id:e.all('node')[0].id,image_id:'sim-image-os',template_ids:e.templates().map(t=>t.id),scenario:'success'},'evidence-http-create')
  for(let i=0;i<9;i++){d.prepare('operator',v.id);d.approve('approver',v.id);v=d.run('operator',v.id)}
  assert.equal(v.accepted,true)
  return v
}

test('evidence HTTP enforces session/roles, keeps workflow separate, and signs only exact latest complete report',async()=>{
  const e=new Engine(), deployment=complete(e), jobsBefore=e.all('job')
  const server=createOfflineServer(e,{port:5294})
  await new Promise(resolve=>server.listen(5294,'127.0.0.1',resolve))
  const base='http://127.0.0.1:5294'+apiPrefix
  try {
    const session=await(await fetch(base+'/session')).json()
    const headers={'content-type':'application/json',origin:'http://127.0.0.1:5173','x-offline-nonce':session.nonce,'x-offline-actor':'operator','idempotency-key':'evidence-http-observe'}
    const get=()=>fetch(base+'/delivery-evidence/'+deployment.id).then(r=>r.json())
    const post=(action,body,extra={})=>fetch(base+'/delivery-evidence/'+deployment.id+'/'+action,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)})
    let view=await get()
    assert.equal(view.status,'missing');assert.equal(view.workflow_accepted,true)
    const input={scenario:'raid_syncing',expected_binding_digest:view.binding_digest}
    assert.equal((await post('observe',input,{'x-offline-actor':'viewer'})).status,403)
    assert.equal((await post('observe',input,{'x-offline-nonce':'wrong'})).status,403)
    assert.equal((await post('observe',input,{origin:'https://untrusted.invalid'})).status,403)
    assert.equal((await post('observe',{...input,url:'https://invalid.example'})).status,422)
    assert.equal((await post('observe',{...input,expected_binding_digest:'sha256:'+'0'.repeat(64)})).status,409)
    const pending=await post('observe',input)
    assert.equal(pending.status,200);view=await pending.json()
    assert.notEqual(view.status,'accepted');assert.equal(view.can_signoff,false)
    const first=view.latest
    const sign={report_id:first.id,digest:first.digest,expected_binding_digest:view.binding_digest}
    assert.equal((await post('signoff',sign,{'x-offline-actor':'approver'})).status,409)
    const repeat=await post('observe',input)
    assert.equal(repeat.status,200)
    assert.equal(e.all('delivery_report').length,1)
    assert.equal((await post('observe',{...input,scenario:'complete'})).status,409)
    const fresh=await post('observe',{...input,scenario:'complete'},{'idempotency-key':'evidence-http-new-report'})
    assert.equal(fresh.status,200);view=await fresh.json()
    assert.equal(view.status,'ready_for_review');assert.equal(view.checks,undefined)
    const approval={report_id:view.latest.id,digest:view.latest.digest,expected_binding_digest:view.binding_digest}
    assert.equal((await post('signoff',approval)).status,403)
    assert.equal((await post('signoff',sign,{'x-offline-actor':'approver'})).status,409)
    assert.equal((await post('signoff',{...approval,digest:'sha256:'+'0'.repeat(64)},{'x-offline-actor':'approver'})).status,409)
    const signed=await post('signoff',approval,{'x-offline-actor':'approver'})
    assert.equal(signed.status,200);view=await signed.json()
    assert.equal(view.status,'accepted');assert.equal(view.reports.length,2)
    assert.equal(view.reports.find(r=>r.id===first.id).digest,first.digest)
    assert.equal((await post('signoff',approval,{'x-offline-actor':'approver'})).status,200)
    assert.equal(e.all('delivery_certificate').length,1)
    const count=e.all('delivery_report').length
    for(let i=0;i<3;i++)await get()
    assert.equal(e.all('delivery_report').length,count)
    assert.deepEqual(e.all('job'),jobsBefore)
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));e.close()}
})
