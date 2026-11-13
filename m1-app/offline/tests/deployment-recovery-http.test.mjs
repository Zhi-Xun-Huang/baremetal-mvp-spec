import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { DeploymentCenter } from '../deployments.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'
test('recovery HTTP has scoped inputs, roles, nonce/origin checks, and no implicit acceptance', async () => {
  const e = new Engine(), d = new DeploymentCenter(e), server = createOfflineServer(e, { port: 5198 })
  await new Promise(resolve => server.listen(5198, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5198' + apiPrefix
  try {
    const bad = d.create('operator', { title: 'HTTP recovery', node_id: e.all('node')[0].id, image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id), scenario: 'boot-failed' }, 'http-recovery-key')
    for (let i = 0; i < 8; i++) { d.prepare('operator', bad.id); d.approve('approver', bad.id); d.run('operator', bad.id) }
    const session = await (await fetch(base + '/session')).json()
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
    const post = (action, data = {}, extra = {}) => fetch(base + '/deployments/' + bad.id + '/' + action, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    assert.equal((await post('prepare-recovery', { fault: 'success' }, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post('prepare-recovery', { fault: 'success' }, { 'x-offline-nonce': 'wrong' })).status, 403)
    assert.equal((await post('prepare-recovery', { fault: 'success' }, { origin: 'https://outside.invalid' })).status, 403)
    assert.equal((await post('prepare-recovery', { fault: 'boot-failed' })).status, 422)
    assert.equal((await post('prepare-recovery', { fault: 'success', original_job_id: 'sim-other' })).status, 422)
    assert.equal((await post('prepare-recovery', { fault: 'success' })).status, 200)
    assert.equal((await post('run-recovery')).status, 409)
    assert.equal((await post('approve-recovery')).status, 403)
    assert.equal((await post('approve-recovery', { approval: 'auto' }, { 'x-offline-actor': 'approver' })).status, 422)
    assert.equal((await post('approve-recovery', {}, { 'x-offline-actor': 'approver' })).status, 200)
    assert.equal(e.all('job').length, 8)
    const ran = await post('run-recovery'), view = await ran.json()
    assert.equal(ran.status, 200); assert.equal(view.completed_count, 8); assert.equal(view.accepted, false)
    assert.equal(view.phases[7].job.state, 'failed'); assert.equal(view.phases[7].state, 'recovered')
    assert.equal(view.phases[8].plan, null); assert.equal(e.all('job').length, 9)
    assert.equal((await post('run-recovery')).status, 409)
    await fetch(base + '/deployments/' + bad.id); await fetch(base + '/deployments')
    assert.equal(e.all('job').length, 9)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close() }
})
