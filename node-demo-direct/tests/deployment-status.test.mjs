import {test} from 'node:test'
import assert from 'node:assert/strict'
import {stagesFor} from '../server/domain.mjs'

function deployed(accepted) {
  return stagesFor({enrolled:true,hardwareEnabled:true,accepted,
    snapshot:{node:{provision_state:'active'}},
    jobs:['prepare','inspect','erase','ready','deploy'].map(action=>({action,status:'completed'})),
    inventory:{report:{captured_at:new Date().toISOString()}},quarantine:false})
}

test('completed Ironic deployment remains boot-pending until separate manual acceptance',()=>{
  const stages=deployed(undefined),deploy=stages.find(stage=>stage.id==='deploy'),accept=stages.find(stage=>stage.id==='accept')
  assert.equal(deploy.status,'completed')
  assert.equal(deploy.enabled,false)
  assert.match(deploy.reason,/Ironic 部署流程已完成/)
  assert.match(deploy.reason,/仍待人工驗收/)
  assert.equal(accept.status,'ready')
  assert.equal(accept.enabled,true)
})

test('manual acceptance is represented separately without reopening deployment',()=>{
  const stages=deployed({source:'operator-attestation'}),deploy=stages.find(stage=>stage.id==='deploy'),accept=stages.find(stage=>stage.id==='accept')
  assert.equal(deploy.status,'completed')
  assert.equal(deploy.enabled,false)
  assert.match(deploy.reason,/人工開機與交付驗收已完成/)
  assert.equal(accept.status,'completed')
  assert.equal(accept.enabled,false)
})
