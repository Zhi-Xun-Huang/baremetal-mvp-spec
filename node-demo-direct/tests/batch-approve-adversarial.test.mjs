import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { rig } from './helpers/batch-rig.mjs'

function fixture(t) {
  const r = rig(t, { nodes: 3 })
  const nodeUuids = r.ids.slice(1)
  const controllers = nodeUuids.map(id => r.fleet.controllers.get(id))
  for (const [index, c] of controllers.entries()) {
    c.store.set('inventory', {
      report_sha256: String(index + 1).repeat(64),
      report: { schema_version: 'aidc-hardware-inventory/v1', node_uuid: c.profile.nodeUuid, run_id: randomUUID(),
        captured_at: new Date().toISOString(), cpu: { architecture: 'x86_64' }, memory: {}, system: {},
        coverage: { disks: 'complete' }, disks: { status: 'complete', devices: [
          { wwn: 'eui.synthetic-' + index, serial: 'SYN-' + index, model: 'Synthetic SSD', transport: 'nvme',
            size_bytes: 1_000_000_000_000, status: 'complete', read_only: false, removable: false },
        ] } },
    })
  }
  r.store.set('registeredNodes', controllers.map(c => ({ profile: c.profile, displayName: c.baseMachine.name })))
  r.fleet.batchEnabled = true
  const input = { nodeUuids }
  const plan = () => r.fleet.batchApprovePlan(input, 'operator-a').plan
  const confirm = p => ({ planId: p.id, digest: p.digest, confirmation: p.confirmation, attestDisks: true })
  const execute = (p, extra, operator = 'operator-a') => r.fleet.batchApproveExecute({ ...confirm(p), ...extra }, operator)
  return { ...r, controllers, input, plan, confirm, execute }
}

function record(c, status) {
  const planId = randomUUID(), id = randomUUID()
  c.store.plan({ id: planId, action: 'inspect', cycleNumber: c.store.cycleNumber() })
  c.store.begin({ id, planId, action: 'inspect', title: 'Synthetic inspect', idem: randomUUID() })
  c.store.status(id, status)
}

const fails = (fn, code) => assert.throws(fn, error => error.code === code)

for (const [code, block] of [
  ['INVENTORY_STALE', (t, r, c) => {
    const inventory = c.store.get('inventory')
    inventory.report.captured_at = new Date(Date.now() - 31 * 60_000).toISOString()
    c.store.set('inventory', inventory)
  }],
  ['APPROVAL_DISKS_INVALID', (t, r, c) => {
    const inventory = c.store.get('inventory')
    inventory.report.disks.devices[0].removable = true
    c.store.set('inventory', inventory)
  }],
  ['BATCH_NODE_RESERVED', (t, r, c) => t.mock.method(r.fleet, 'batchNodeReserved', id => id === c.profile.nodeUuid)],
  ['ADMINISTRATIVE_PENDING', (t, r) => t.mock.method(r.fleet, 'administrativePending', () => true)],
  ['APPROVAL_ALREADY_APPROVED', (t, r, c) => { c.profile.inventoryOnly = false }],
  ['APPROVAL_PILOT_FIXED', (t, r) => { r.input.nodeUuids[0] = r.fleet.legacy.profile.nodeUuid }],
  ['CUSTOMER_HOLD', (t, r, c) => t.mock.method(c.store, 'customerHoldState', () => ({ blocked: true }))],
  ['JOB_IN_PROGRESS', (t, r, c) => record(c, 'running')],
  ['JOB_UNKNOWN', (t, r, c) => record(c, 'unknown')],
]) {
  test('preflight and planning reject ' + code, t => {
    const r = fixture(t), [first] = r.controllers
    block(t, r, first)
    const preflight = r.fleet.batchApprovePreflight(r.input)
    assert.equal(preflight.eligible, false)
    assert.deepEqual(preflight.nodes[0].reasons.map(reason => reason.code), [code])
    assert.deepEqual(r.fleet.batchApprovePlan(r.input, 'operator-a'), { ...preflight, plan: null })
    assert.equal(r.store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'storageApprovalPlan:%'").get().n, 0)
    assert.deepEqual(r.calls, [])
  })
}

test('preflight validates exact keys, UUIDs, limit and case-insensitive uniqueness', t => {
  const r = fixture(t), [id] = r.input.nodeUuids
  for (const value of [null, {}, { nodeUuids: [] }, { nodeUuids: ['invalid'] },
      { nodeUuids: [id, id.toUpperCase()] }, { nodeUuids: Array.from({ length: 9 }, () => randomUUID()) },
      { nodeUuids: [id], disks: [] }]) {
    fails(() => r.fleet.batchApprovePreflight(value), 'BATCH_INPUT_INVALID')
    fails(() => r.fleet.batchApprovePlan(value, 'operator-a'), 'BATCH_INPUT_INVALID')
  }
})

for (const [code, change] of [
  ['APPROVAL_REPORT_CHANGED', (t, r, c) => {
    const inventory = c.store.get('inventory')
    inventory.report_sha256 = 'a'.repeat(64)
    c.store.set('inventory', inventory)
  }],
  ['BATCH_NODE_RESERVED', (t, r, c) => t.mock.method(r.fleet, 'batchNodeReserved', id => id === c.profile.nodeUuid)],
  ['JOB_IN_PROGRESS', (t, r, c) => record(c, 'running')],
  ['APPROVAL_CHILD_CHANGED', (t, r, c, p) => {
    const key = 'storageApprovalPlan:' + p.members[0].childPlanId
    const child = r.store.get(key)
    child.disks[0].wwn = 'eui.unapproved'
    r.store.set(key, child)
  }],
]) {
  test('confirmation isolates ' + code + ' and replays the original partial result', t => {
    const r = fixture(t), [first, second] = r.controllers, p = r.plan()
    change(t, r, first, p)
    const execute = t.mock.method(r.fleet, 'executeStorageApproval')
    const result = r.execute(p)
    assert.deepEqual(result.results.map(({ nodeUuid, status, code }) => [nodeUuid, status, code]), [
      [first.profile.nodeUuid, 'failed', code], [second.profile.nodeUuid, 'approved', undefined],
    ])
    assert.equal(first.profile.inventoryOnly, true)
    assert.equal(second.profile.inventoryOnly, false)
    const calls = execute.mock.callCount()
    t.mock.method(Date, 'now', () => Date.parse(p.expiresAt) + 1)
    assert.deepEqual(r.execute(p), result)
    fails(() => r.execute(p, {}, 'operator-b'), 'BATCH_OPERATOR_MISMATCH')
    assert.equal(execute.mock.callCount(), calls)
    assert.deepEqual(r.calls, [])
  })
}

test('invalid confirmations and expired plans never consume or execute the child plans', t => {
  const r = fixture(t), p = r.plan(), execute = t.mock.method(r.fleet, 'executeStorageApproval')
  fails(() => r.execute(p, {}, 'operator-b'), 'BATCH_OPERATOR_MISMATCH')
  fails(() => r.execute(p, { digest: '0'.repeat(64) }), 'BATCH_DIGEST_MISMATCH')
  fails(() => r.execute(p, { confirmation: 'APPROVE 1' }), 'BATCH_CONSENT_REQUIRED')
  fails(() => r.execute(p, { members: [] }), 'BATCH_CONFIRMATION_INVALID')
  for (const attestDisks of [1, 'true', false, null, undefined]) {
    fails(() => r.execute(p, { attestDisks }), 'BATCH_CONSENT_REQUIRED')
  }
  const key = 'batchApprovalPlan:' + p.id, original = r.store.get(key)
  const tampered = structuredClone(original)
  tampered.plan.members.reverse()
  r.store.set(key, tampered)
  fails(() => r.execute(p), 'BATCH_DIGEST_MISMATCH')
  r.store.set(key, original)
  t.mock.method(Date, 'now', () => Date.parse(p.expiresAt))
  fails(() => r.execute(p), 'BATCH_PLAN_EXPIRED')
  assert.equal(r.store.get(key).consumed, false)
  for (const { childPlanId } of p.members) assert.equal(r.store.get('storageApprovalPlan:' + childPlanId).used, undefined)
  assert.equal(execute.mock.callCount(), 0)
})

test('an interrupted confirmation never executes a second time', t => {
  const r = fixture(t), p = r.plan(), execute = t.mock.method(r.fleet, 'executeStorageApproval')
  const key = 'batchApprovalPlan:' + p.id
  r.store.set(key, { ...r.store.get(key), consumed: true })
  fails(() => r.execute(p), 'BATCH_APPROVE_RESULT_UNCERTAIN')
  assert.equal(execute.mock.callCount(), 0)
})
