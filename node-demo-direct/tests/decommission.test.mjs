import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../server/store.mjs'
import { stagesFor, preparePlan } from '../server/domain.mjs'

// Synthetic only: stage 9 (pre-removal tidy-up) gating and its effect on the lifecycle.
const done = ['prepare','inspect','erase','ready','deploy','recycle'].map(action => ({ id: randomUUID(), action, status: 'completed' }))
const snap = (node = {}) => ({ node: { provision_state: 'available', power_state: 'power off', maintenance: false, reservation: null,
  target_provision_state: null, target_power_state: null, allocation_uuid: null, instance_uuid: null, ...node }, vifs: [] })
const stage = (args) => stagesFor({ enrolled: true, accepted: { at: 'x' }, hardwareEnabled: true, inventory: null, quarantine: null, jobs: done, snapshot: snap(), ...args }).find(s => s.id === 'decommission')

test('stage 9 opens only after recycle, on an idle powered-off available/manageable node', () => {
  assert.equal(stage({}).enabled, true)
  assert.equal(stage({}).destructive, true)
  assert.equal(stage({ snapshot: snap({ provision_state: 'manageable' }) }).enabled, true)
  assert.match(stage({ jobs: done.filter(j => j.action !== 'recycle') }).reason, /第 8 步/)
  // A new machine still in inventory mode may leave without a lifecycle, even as a bare enrollment record.
  const fresh = { jobs: [], inventoryOnly: true }
  assert.equal(stage({ ...fresh, snapshot: snap({ provision_state: 'manageable' }) }).enabled, true)
  assert.equal(stage({ ...fresh, snapshot: snap({ provision_state: 'enroll', power_state: null }) }).enabled, true)
  assert.equal(stage({ jobs: [], snapshot: snap({ provision_state: 'enroll', power_state: null }) }).enabled, false)
  // A retry after an unknown delete may run without a live snapshot (the node may be gone).
  assert.equal(stage({ jobs: [{ id: 'U', action: 'decommission', status: 'unknown' }, ...done], snapshot: null }).enabled, true)
  assert.equal(stage({ snapshot: null }).enabled, false)
  for (const node of [{ power_state: 'power on' }, { provision_state: 'active' }, { maintenance: true }, { target_power_state: 'power off' }])
    assert.equal(stage({ snapshot: snap(node) }).enabled, false, JSON.stringify(node))
  assert.match(stage({ removable: false }).reason, /固定控制節點/)
  const completed = stage({ jobs: [{ id: randomUUID(), action: 'decommission', status: 'completed' }, ...done] })
  assert.equal(completed.status, 'completed'); assert.equal(completed.enabled, false)
  const failed = stage({ jobs: [{ id: 'F', action: 'decommission', status: 'failed' }, ...done] })
  assert.equal(failed.retryOf, 'F'); assert.equal(failed.enabled, true)
})

test('stage 9 plan names the network deletion and never offers a forced power off', () => {
  const state = { machine: { name: 'SYN-NODE', deploymentIp: '192.0.2.30' }, capabilities: {}, stages: [stage({})] }
  const plan = preparePlan('decommission', state, snap(), [], 'direct')
  assert.equal(plan.shutdownMayBeNeeded, false)
  assert.ok(plan.effects.some(e => e.includes('192.0.2.30') && e.includes('Neutron port')))
  assert.ok(plan.effects.some(e => e.includes('刪除 Ironic 節點紀錄')))
  assert.equal(plan.destructive, true)
})

test('a completed stage 9 stops the next lifecycle cycle', t => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'aidc-decom-')), 'test.sqlite'))
  t.after(() => store.close())
  const job = (action) => {
    const plan = { id: randomUUID(), action, cycleNumber: 1 }
    store.plan(plan)
    const { id } = store.begin({ id: randomUUID(), action, title: action, planId: plan.id, idem: randomUUID() })
    store.status(id, 'completed')
  }
  job('recycle')
  assert.deepEqual([store.cycleCompletion().canStartNext, store.cycleCompletion().decommissioned], [true, false])
  job('decommission')
  assert.deepEqual([store.cycleCompletion().canStartNext, store.cycleCompletion().decommissioned], [false, true])
  assert.throws(() => store.startCycle(1), /退役與回收入池/)
})
