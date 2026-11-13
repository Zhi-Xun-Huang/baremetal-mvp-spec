import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

test('AX HTTP catalog and guarded frozen plan inputs do not admit arbitrary reports or wrong operations', async () => {
  const engine = new Engine(), server = createOfflineServer(engine, { port: 5196 })
  await new Promise(resolve => server.listen(5196, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5196' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json()
    const dashboard = await (await fetch(base + '/dashboard')).json()
    assert.equal(dashboard.acceptance_checks.length, 12)
    assert.equal(dashboard.acceptance_scenarios.length, 24)
    assert.equal(dashboard.faults.length, 31)
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
    const input = { node_id: dashboard.nodes[0].id, operation: 'acceptance_check', fault: 'ax-01-fail', image_id: 'sim-image-os', template_ids: dashboard.templates.map(t => t.id) }
    const post = (data, extra = {}) => fetch(base + '/plans', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    assert.equal((await post(input, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post(input, { 'x-offline-nonce': 'invalid' })).status, 403)
    assert.equal((await post({ ...input, operation: 'node_manage' })).status, 422)
    const before = engine.all('plan').length
    assert.equal((await post({ ...input, fault: 'ax-13-fail' })).status, 422)
    assert.equal((await post({ ...input, report: { result: 'pass' } })).status, 422)
    const reportWrite = await fetch(base + '/nodes/' + input.node_id + '/acceptance-reports', { method: 'POST', headers, body: JSON.stringify({ result: 'pass' }) })
    assert.equal(reportWrite.status, 404)
    assert.equal(engine.all('artifact').length, 0)
    assert.equal(engine.all('plan').length, before)
    const response = await post(input), plan = await response.json()
    assert.equal(response.status, 200); assert.equal(plan.fault, 'ax-01-fail')
    assert.equal(plan.state, 'blocked'); assert.ok(plan.reasons.includes('OS_OBSERVATION_UNKNOWN'))
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); engine.close()
  }
})
