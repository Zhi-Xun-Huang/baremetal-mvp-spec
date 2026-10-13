import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../../offline/engine.mjs'
const refs = e => ({ image_id: 'sim-image-os', template_ids: e.templates().slice(0, 4).map(t => t.id) })
test('prototype names cannot become a template kind or operation', () => {
  const e = new Engine()
  try {
    for (const kind of ['__proto__', 'constructor', 'toString']) {
      assert.throws(() => e.draft('operator', { kind, content: {} }), /SCHEMA_INVALID/)
    }
    const node = e.all('node')[0]
    assert.throws(() => e.plan('operator', { ...refs(e), node_id: node.id, operation: 'toString', fault: 'success' }), /SCHEMA_INVALID/)
  } finally { e.close() }
})
test('direct plan cannot create arbitrary cross-node recovery relations', () => {
  const e = new Engine()
  try {
    const first = e.all('node')[0]
    const plan = e.plan('operator', { ...refs(e), node_id: first.id, operation: 'node_manage', fault: 'success' })
    const approval = e.approve('approver', plan.id, { digest: plan.digest })
    let job = e.submit('operator', { plan_id: plan.id, approval_id: approval.id }, 'first-job-123')
    job = e.advance('operator', job.id); job = e.advance('operator', job.id)
    const other = e.register('operator', { name: 'sim-other-recovery' })
    assert.throws(() => e.plan('operator', { ...refs(e), node_id: other.id, operation: 'power_on', fault: 'success', original_job_id: job.id }), /RECOVERY_EVIDENCE_REQUIRED/)
    assert.deepEqual(e.must('job', job.id).recovery_job_ids, [])
  } finally { e.close() }
})
test('frozen refs never accept four different but unsupported kinds', () => {
  const e = new Engine()
  try {
    e.put('template', 'sim-unsupported-kind', { id: 'sim-unsupported-kind', kind: 'unknown', state: 'published', digest: 'sim-digest' })
    const input = refs(e); input.template_ids[0] = 'sim-unsupported-kind'
    assert.throws(() => e.plan('operator', { ...input, node_id: e.all('node')[0].id, operation: 'node_manage', fault: 'success' }), /UNPUBLISHED_INPUT/)
  } finally { e.close() }
})
test('all-or-none shared-domain acquisition leaves no partial fence on conflict', () => {
  const e = new Engine()
  try {
    const first = e.all('node')[0], other = e.register('operator', { name: 'sim-shared-domain' })
    other.domain_id = first.domain_id; e.put('node', other.id, other)
    const make = node => e.plan('operator', { ...refs(e), node_id: node.id, operation: 'node_manage', fault: 'success' })
    const p1 = make(first), p2 = make(other)
    const a1 = e.approve('approver', p1.id, { digest: p1.digest }), a2 = e.approve('approver', p2.id, { digest: p2.digest })
    const j1 = e.submit('operator', { plan_id: p1.id, approval_id: a1.id }, 'shared-first-123')
    assert.throws(() => e.submit('operator', { plan_id: p2.id, approval_id: a2.id }, 'shared-second-123'), /NODE_BUSY/)
    assert.equal(e.db.prepare('SELECT COUNT(*) AS count FROM fences').get().count, 2)
    assert.equal(e.must('approval', a2.id).consumed_by, null)
    assert.equal(e.owner(first), j1.id)
  } finally { e.close() }
})
