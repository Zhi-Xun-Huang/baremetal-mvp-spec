import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
const epoch = 1_800_000_000_000
const input = (e, operation) => ({ node_id: e.all('node')[0].id, operation, fault: 'success', image_id: 'sim-image-os', template_ids: e.templates().slice(0, 4).map(t => t.id) })
function submit(e, operation, fault = 'success') {
  const plan = e.plan('operator', { ...input(e, operation), fault })
  assert.equal(plan.state, 'frozen', JSON.stringify(plan.reasons))
  const approval = e.approve('approver', plan.id, { digest: plan.digest })
  return e.submit('operator', { plan_id: plan.id, approval_id: approval.id }, plan.id)
}
test('offline stale observations and out-of-sequence provision state do not block a new plan/job', () => {
  let time = epoch
  const e = new Engine(':memory:', () => time)
  try {
    const node = e.all('node')[0]
    node.provision = 'active'; node.power = 'on'; e.put('node', node.id, node)
    time += 60 * 60000
    const eligibility = e.eligibility(node.id)
    assert.ok(eligibility.every(item => !item.reasons.includes('STATE_NOT_ALLOWED') && !item.reasons.includes('OBSERVATION_STALE')))
    assert.equal(eligibility.find(item => item.operation === 'node_manage').allowed, true)
    assert.equal(eligibility.find(item => item.operation === 'power_on').allowed, true)
    let job = submit(e, 'node_manage')
    job = e.advance('operator', job.id); job = e.advance('operator', job.id)
    assert.equal(job.state, 'succeeded')
    assert.equal(e.must('node', node.id).provision, 'manageable')
  } finally { e.close() }
})
test('offline graceful shutdown may simulate an already-off target without STATE_NOT_ALLOWED', () => {
  const e = new Engine(':memory:', () => epoch)
  try {
    let job = submit(e, 'power_off_graceful')
    job = e.advance('operator', job.id); job = e.advance('operator', job.id)
    assert.equal(job.state, 'succeeded')
    assert.equal(e.all('node')[0].power, 'off')
  } finally { e.close() }
})
test('sandbox relaxation does not bypass input evidence, approval expiry, fences or unknown-job guards', () => {
  let time = epoch
  const e = new Engine(':memory:', () => time)
  try {
    assert.ok(e.plan('operator', input(e, 'raid_build')).reasons.includes('ERASE_EVIDENCE_INCOMPLETE'))
    const expired = e.plan('operator', input(e, 'node_manage'))
    time += 16 * 60000
    assert.throws(() => e.approve('approver', expired.id, { digest: expired.digest }), /APPROVAL_EXPIRED/)
    const job = submit(e, 'node_manage', 'unknown-submit')
    e.advance('operator', job.id)
    assert.equal(e.owner(e.all('node')[0]), job.id)
    assert.throws(() => e.plan('operator', input(e, 'power_on')), /NODE_BUSY/)
    assert.throws(() => e.advance('operator', job.id), /STATE_NOT_ALLOWED/)
    assert.equal(e.must('job', job.id).steps[0].submission_count, 1)
  } finally { e.close() }
})
