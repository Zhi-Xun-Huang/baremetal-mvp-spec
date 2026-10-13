import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'
test('HTTP loopback/nonce/origin/role/schema guard; API persists local-only mutations', async () => {
  const engine = new Engine(), server = createOfflineServer(engine, { port: 5189 })
  await new Promise(resolve => server.listen(5189, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5189' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json()
    assert.equal(session.mode, 'OFFLINE_SIMULATOR_ONLY')
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
    const post = (data, extra = {}) => fetch(base + '/nodes', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    assert.equal((await post({ name: 'sim-new-http' })).status, 200)
    assert.equal((await post({ name: 'sim-refused' }, { origin: 'https://untrusted.invalid' })).status, 403)
    assert.equal((await post({ name: 'sim-refused' }, { 'x-offline-nonce': 'no' })).status, 403)
    assert.equal((await post({ name: 'sim-refused' }, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post({ name: 'sim-refused', endpoint: 'https://real.invalid' })).status, 422)
    const rebound = await new Promise((resolveStatus, reject) => {
      const req = httpRequest(base + '/session', { headers: { host: 'rebound.invalid:5189' } }, res => { res.resume(); resolveStatus(res.statusCode) })
      req.on('error', reject); req.end()
    })
    assert.equal(rebound, 403)
    const dashboard = await (await fetch(base + '/dashboard')).json()
    assert.equal(dashboard.nodes.length, 2)
    assert.ok(dashboard.audit.some(a => a.action === 'request_rejected'))
    const response = await post({ name: 'sim-' + 'a'.repeat(20000) })
    assert.equal(response.status, 413)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    engine.close()
  }
})
