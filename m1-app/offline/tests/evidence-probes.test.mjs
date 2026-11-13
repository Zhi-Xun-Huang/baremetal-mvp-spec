import {test} from 'node:test'
import assert from 'node:assert/strict'
import {collectSyntheticDeliveryProbes} from '../evidence-probes.mjs'
const workflow={node:{generation:2,power:'on',write_completed:true,checks:[{check_id:'AX-09',result:'pass',deployment_generation:2},{check_id:'AX-03',result:'pass',deployment_generation:2}]}}
test('synthetic collector emits separate load and reboot receipts with explicit methods and source',()=>{
  const probes=collectSyntheticDeliveryProbes(workflow,'complete','2026-10-20T00:00:00Z')
  assert.deepEqual(probes.map(p=>p.id),['gpu_load','reboot'])
  assert.ok(probes.every(p=>p.result==='pass' && p.source==='simulator' && p.method.startsWith('synthetic-')))
  assert.equal(collectSyntheticDeliveryProbes(workflow,'gpu_detected_only',probes[0].observed_at)[0].result,'unknown')
})
test('missing, failed or previous-generation prerequisite checks cannot produce passed probe receipts',()=>{
  for(const checks of [[],workflow.node.checks.map(c=>({...c,result:'fail'})),workflow.node.checks.map(c=>({...c,deployment_generation:1}))]){
    assert.ok(collectSyntheticDeliveryProbes({node:{...workflow.node,checks}},'complete','2026-10-20T00:00:00Z').every(p=>p.result==='unknown'))
  }
  assert.equal(collectSyntheticDeliveryProbes({node:{...workflow.node,power:'off'}},'complete','2026-10-20T00:00:00Z')[1].result,'unknown')
})
