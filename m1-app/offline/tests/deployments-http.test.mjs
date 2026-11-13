import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

test('deployment HTTP guards and explicit phase actions never auto-dispatch from GET or duplicate create', async () => {
  const e = new Engine(), server = createOfflineServer(e, { port: 5197 })
  await new Promise(resolve => server.listen(5197, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5197' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json(), data = e.dashboard()
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator', 'idempotency-key': 'http-deployment-key' }
    const input = { title: 'HTTP deployment', node_id: data.nodes[0].id, image_id: 'sim-image-os', template_ids: data.templates.map(t => t.id), scenario: 'success' }
    const post = (path, value = {}, extra = {}) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(value) })
    assert.equal((await post('/deployments', input, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post('/deployments', input, { 'x-offline-nonce': 'wrong' })).status, 403)
    assert.equal((await post('/deployments', input, { origin: 'https://external.invalid' })).status, 403)
    assert.equal((await post('/deployments', input, { 'content-type': 'text/plain' })).status, 415)
    assert.equal((await post('/deployments', { ...input, endpoint: 'https://external.invalid' })).status, 422)
    assert.equal(e.all('deployment').length, 0)
    const first = await post('/deployments', input), order = await first.json()
    assert.equal(first.status, 200); assert.equal((await (await post('/deployments', input)).json()).id, order.id)
    assert.equal(e.all('job').length, 0); assert.equal(e.all('deployment').length, 1)
    const path = '/deployments/' + order.id
    assert.equal((await post(path + '/run')).status, 409)
    assert.equal((await post(path + '/prepare', { phase: 8 })).status, 422)
    assert.equal((await post(path + '/prepare')).status, 200)
    assert.equal((await post(path + '/approve')).status, 403)
    assert.equal((await post(path + '/approve', {}, { 'x-offline-actor': 'approver' })).status, 200)
    for (let i = 0; i < 3; i++) assert.equal((await fetch(base + path)).status, 200)
    assert.equal(e.all('job').length, 0)
    const result = await post(path + '/run'), view = await result.json()
    assert.equal(result.status, 200); assert.equal(view.completed_count, 1)
    assert.equal(e.all('job').length, 1); assert.equal(view.phases[1].plan, null)
    assert.equal((await post(path + '/run')).status, 409); assert.equal(e.all('job').length, 1)
    assert.equal((await post('/notification-sink', { mode: 'healthy', endpoint: 'http://external.invalid' })).status, 422)
    assert.equal((await post(path + '/send-alert', { alert_id: 'sim-other-alert' })).status, 404)
    assert.equal((await fetch(base + '/deployments')).status, 200)
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close()
  }
})
