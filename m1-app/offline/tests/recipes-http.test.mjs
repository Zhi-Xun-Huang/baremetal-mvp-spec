import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'
test('recipe HTTP enforces role/nonce/origin/shape, exact publish revision and pinned deployment input', async () => {
  const e = new Engine(), server = createOfflineServer(e, { port: 5199 })
  await new Promise(resolve => server.listen(5199, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5199' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json()
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator', 'idempotency-key': 'http-recipe-key' }
    const post = (path, data, extra = {}) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    const input = { name: '標準節點', description: '', choice: choice(e) }
    assert.equal((await post('/recipe-drafts', input, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post('/recipe-drafts', input, { 'x-offline-nonce': 'wrong' })).status, 403)
    assert.equal((await post('/recipe-drafts', input, { origin: 'https://other.invalid' })).status, 403)
    assert.equal((await post('/recipe-drafts', { ...input, url: 'https://other.invalid' })).status, 422)
    assert.equal((await post('/recipe-drafts', { ...input, choice: { ...input.choice, image_id: {} } })).status, 422)
    let deep = 'sim-image-os'
    for (let i = 0; i < 1500; i++) deep = [deep]
    assert.equal((await post('/recipe-drafts', { ...input, choice: { ...input.choice, image_id: deep } })).status, 422)
    assert.equal(e.runtimeStatus().blocked, false)
    const created = await post('/recipe-drafts', input), draft = await created.json()
    assert.equal(created.status, 200)
    const path = '/recipe-drafts/' + draft.id
    assert.equal((await post(path + '/publish', { digest: draft.digest, revision: draft.revision })).status, 403)
    const review = { 'x-offline-actor': 'approver' }
    assert.equal((await post(path + '/publish', { digest: 'wrong', revision: draft.revision }, review)).status, 409)
    const result = await post(path + '/publish', { digest: draft.digest, revision: draft.revision }, review), version = await result.json()
    assert.equal(result.status, 200); assert.equal(version.version, 1)
    assert.equal((await (await post(path + '/publish', { digest: draft.digest, revision: draft.revision }, review)).json()).id, version.id)
    const orderInput = { title: '配方單', node_id: e.all('node')[0].id, scenario: 'success', recipe_id: version.id }
    assert.equal((await post('/deployments', { ...orderInput, image_id: 'sim-image-os' })).status, 422)
    const order = await (await post('/deployments', orderInput)).json()
    assert.equal(order.recipe.id, version.id); assert.equal(e.all('job').length, 0)
    assert.equal((await post('/recipes/' + version.id + '/retire', {})).status, 403)
    assert.equal((await post('/recipes/' + version.id + '/retire', {}, review)).status, 200)
    assert.equal((await fetch(base + '/recipes/' + version.id)).status, 200)
    const list = await (await fetch(base + '/recipes')).json()
    assert.equal(list.versions.find(v => v.id === version.id).usable, false)
    assert.equal((await fetch(base + '/deployments/' + order.id)).status, 200)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close() }
})
const choice = e => ({ image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' })
