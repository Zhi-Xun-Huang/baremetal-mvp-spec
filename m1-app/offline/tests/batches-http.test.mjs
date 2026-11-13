import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { BatchAssets } from '../batch-assets.mjs'
import { BatchCenter } from '../batches.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

async function fixture(fn) {
  const e = new Engine(), server = createOfflineServer(e, { port: 5205 })
  await new Promise(resolve => server.listen(5205, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5205' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json()
    const headers = { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator', 'idempotency-key': 'batch-http-default-key' }
    const post = (path, body, extra = {}) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })
    const get = async path => (await fetch(base + path)).json()
    const a = new BatchAssets(e), b = new BatchCenter(e), r = new RecipeService(e)
    a.register('operator', { customer: '客戶A', rack: 'A01', count: 2 }, 'batch-http-rack-01')
    a.register('operator', { customer: '客戶A', rack: 'A02', count: 2 }, 'batch-http-rack-02')
    const assets = a.list().items
    const draft = r.draft('operator', { name: 'HTTP配方', description: '', choice: { image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' } }, 'batch-http-recipe-key')
    const v = r.publish('approver', draft.id, { digest: draft.digest, revision: draft.revision })
    const input = { title: '兩櫃部署', customer: '客戶A', recipe_id: v.id, node_ids: assets.map(x => x.node_id), canary_ids: ['A01', 'A02'].map(rack => assets.find(x => x.rack === rack).node_id), limits: { global: 2, per_rack: 1, per_domain: 1 }, scenario: 'success' }
    await fn({ e, b, post, get, input, v, assets })
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close() }
}
test('batch HTTP preserves auth/shape, typed deep input rejection, atomic creation and GET no dispatch', async () => fixture(async ({ e, post, get, input }) => {
  assert.equal((await post('/batches', input, { 'x-offline-actor': 'viewer' })).status, 403)
  assert.equal((await post('/batches', input, { 'x-offline-nonce': 'bad' })).status, 403)
  assert.equal((await post('/batches', input, { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await post('/batches', { ...input, command: 'forbidden' })).status, 422)
  let deep = 'sim-node-deep'; for (let i = 0; i < 1200; i++) deep = [deep]
  assert.equal((await post('/batches', { ...input, node_ids: [deep] })).status, 422)
  assert.equal(e.runtimeStatus().blocked, false)
  assert.equal(e.all('deployment').length, 0)
  const response = await post('/batches', input), batch = await response.json()
  assert.equal(response.status, 200); assert.equal(batch.members.length, 4)
  assert.equal(e.all('job').length, 0)
  assert.equal((await (await post('/batches', input)).json()).id, batch.id)
  const before = JSON.stringify([e.all('batch'), e.all('deployment'), e.all('plan'), e.all('job')])
  await get('/batches'); await get('/batch-assets'); await get('/batches/' + batch.id)
  assert.equal(JSON.stringify([e.all('batch'), e.all('deployment'), e.all('plan'), e.all('job')]), before)
  assert.equal((await post('/batches/' + batch.id + '/approve', { digest: batch.digest })).status, 403)
  assert.equal((await post('/batches/' + batch.id + '/approve', { digest: batch.digest }, { 'x-offline-actor': 'approver' })).status, 200)
  assert.equal(e.all('approval').length, 0); assert.equal(e.all('job').length, 0)
  assert.equal((await post('/batches/' + batch.id + '/release', { digest: batch.digest }, { 'x-offline-actor': 'approver' })).ok, false)
}))
test('batch HTTP cannot bypass canary/wave gate through single-node or advanced mutation endpoints', async () => fixture(async ({ e, post, input }) => {
  const batch = await (await post('/batches', input)).json()
  const child = batch.members.find(m => !m.canary).deployment
  const blocked = async response => { assert.equal(response.status, 409); assert.equal((await response.json()).error, 'BATCH_ACTION_REQUIRED') }
  await blocked(await post('/deployments/' + child.id + '/prepare', {}))
  await blocked(await post('/nodes/' + child.node_id + '/observe', {}))
  await blocked(await post('/plans', { node_id: child.node_id, operation: 'node_manage', fault: 'success', ...e.must('deployment', child.id).input }))
  const own = await (await fetch('http://127.0.0.1:5205' + apiPrefix + '/deployments/' + child.id)).json()
  assert.equal(own.batch_id, batch.id); assert.equal(own.can_prepare, false)
  assert.equal(e.all('plan').length, 0)
  await post('/batches/' + batch.id + '/approve', { digest: batch.digest }, { 'x-offline-actor': 'approver' })
  const prepared = await (await post('/batches/' + batch.id + '/prepare', {}, { 'idempotency-key': 'http-wave-prepare-key' })).json()
  assert.ok(prepared.wave)
  assert.ok(prepared.wave.entries.every(entry => input.canary_ids.includes(entry.node_id)))
  const entry = prepared.wave.entries[0]
  await blocked(await post('/plans/' + entry.plan_id + '/approve', { digest: entry.plan_digest }, { 'x-offline-actor': 'approver' }))
  await blocked(await post('/jobs', { plan_id: entry.plan_id, approval_id: 'sim-approval-forbidden' }))
  assert.equal((await post('/batches/' + batch.id + '/approve-wave', { wave_id: prepared.wave.id, digest: 'wrong' }, { 'x-offline-actor': 'approver' })).ok, false)
  assert.equal(e.all('approval').length, 0)
  assert.equal((await post('/batches/' + batch.id + '/approve-wave', { wave_id: prepared.wave.id, digest: prepared.wave.digest }, { 'x-offline-actor': 'approver' })).status, 200)
  const token = { wave_id: prepared.wave.id, digest: prepared.wave.digest }
  assert.equal((await post('/batches/' + batch.id + '/run', token)).status, 200)
  const jobs = e.all('job').length
  await post('/batches/' + batch.id + '/run', token)
  assert.equal(e.all('job').length, jobs)
  const job = e.all('job')[0]
  await blocked(await post('/jobs/' + job.id + '/advance', {}))
  await blocked(await post('/jobs/' + job.id + '/recovery-plans', {}))
}))
