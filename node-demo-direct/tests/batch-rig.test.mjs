import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rig, deferred, execution, settled } from './helpers/batch-rig.mjs'

test('rig builds N distinct nodes and keeps a monotonic call sequence', async t => {
  const { fleet, calls, gates, ids, success } = rig(t, { nodes: 4 })
  assert.equal(ids.length, 4)
  assert.equal(new Set(ids).size, 4)
  assert.equal(new Set(ids.map(id => fleet.controllers.get(id).profile.ip)).size, 4)
  assert.equal(new Set(ids.map(id => fleet.controllers.get(id).profile.mac)).size, 4)
  for (const id of ids) gates.set(id, deferred())
  const plans = await Promise.all(ids.map(id => fleet.forNode(id).prepare('prepare')))
  await Promise.all(ids.map((id, i) => fleet.forNode(id).execute(execution(plans[i]))))
  const prepares = calls.filter(c => c.action === 'prepare')
  assert.equal(prepares.length, 4)
  const seqs = calls.map(c => c.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
  assert.equal(new Set(seqs).size, seqs.length)
  for (const id of ids) { gates.get(id).resolve(success(id)); await settled(fleet.controllers.get(id)) }
  for (const id of ids) assert.equal(fleet.state(id).jobs[0].status, 'completed')
})

test('rig rejects an invalid node count', t => {
  assert.throws(() => rig(t, { nodes: 0 }), /positive integer/)
})
