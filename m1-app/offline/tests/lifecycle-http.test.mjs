import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { RecipeService } from '../recipes.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

test('guided lifecycle HTTP preserves roles, isolates legacy mutations and reloads without writes', async () => {
  const e = new Engine(), recipes = new RecipeService(e), data = e.dashboard()
  const draft = recipes.draft('operator', { name: 'Lifecycle HTTP recipe', description: '', choice: {
    image_id: 'sim-image-os', template_ids: data.templates.map(t => t.id),
    timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1',
  } }, 'lifecycle-http-recipe')
  const recipe = recipes.publish('approver', draft.id, { digest: draft.digest, revision: draft.revision })
  const server = createOfflineServer(e, { port: 5296 })
  await new Promise(resolve => server.listen(5296, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5296' + apiPrefix
  try {
    const { nonce } = await (await fetch(base + '/session')).json()
    const post = (path, input = {}, actor = 'operator', more = {}) => fetch(base + path, { method: 'POST', headers: {
      origin: 'http://127.0.0.1:5173', 'content-type': 'application/json', 'x-offline-nonce': nonce,
      'x-offline-actor': actor, 'idempotency-key': 'lifecycle-http-create', ...more,
    }, body: JSON.stringify(input) })
    const input = { title: 'Lifecycle HTTP', node_id: data.nodes[0].id, recipe_id: recipe.id }
    assert.equal((await post('/lifecycles', input, 'viewer')).status, 403)
    assert.equal((await post('/lifecycles', input, 'operator', { 'x-offline-nonce': 'invalid' })).status, 403)
    const result = await post('/lifecycles', input), view = await result.json()
    assert.equal(result.status, 200)
    assert.equal((await (await post('/lifecycles', input)).json()).id, view.id)
    assert.equal(e.all('job').length, 0)
    const path = '/lifecycles/' + view.id
    assert.equal((await post(path + '/run')).status, 409)
    assert.equal((await post(path + '/prepare')).status, 200)
    assert.equal((await post(path + '/approve')).status, 403)
    assert.equal((await post(path + '/approve', {}, 'approver')).status, 200)
    const audit = e.auditList().length
    assert.equal((await fetch(base + path)).status, 200)
    assert.equal((await fetch(base + '/lifecycles')).status, 200)
    assert.equal(e.all('job').length, 0)
    assert.equal(e.auditList().length, audit)
    assert.equal((await post('/nodes/' + input.node_id + '/observe')).status, 409)
    assert.equal((await post('/plans', { node_id: input.node_id })).status, 409)
    assert.equal((await post('/deployments', { title: 'Legacy', node_id: input.node_id, recipe_id: recipe.id, scenario: 'success' })).status, 409)
    assert.equal((await post(path + '/run', {}, 'approver')).status, 403)
    assert.equal((await post(path + '/run')).status, 200)
    const latest = await (await fetch(base + path)).json()
    assert.equal(latest.current_stage, 'inspect')
    assert.equal(latest.history[0].job.state, 'succeeded')
    assert.equal((await post(path + '/next-cycle', { expected_cycle: 1 })).status, 409)
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close()
  }
})
