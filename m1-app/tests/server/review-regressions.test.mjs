import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../../offline/engine.mjs'
import { createOfflineServer, apiPrefix } from '../../offline/server.mjs'
const refs = e => ({ image_id: 'sim-image-os', template_ids: e.templates().slice(0, 4).map(t => t.id) })
const node = e => e.all('node')[0]
function plan(e, operation, fault = 'success') { return e.plan('operator', { ...refs(e), node_id: node(e).id, operation, fault }) }
function submit(e, p) {
  const a = e.approve('approver', p.id, { digest: p.digest })
  return e.submit('operator', { plan_id: p.id, approval_id: a.id }, 'regression-' + p.id)
}
function run(e, op, fault = 'success') {
  let j = submit(e, plan(e, op, fault))
  for (let i = 0; i < 40 && ['queued', 'running'].includes(j.state); i++) j = e.advance('operator', j.id)
  return j
}
test('offline observation TTL does not block; observe never refreshes inventory or releases fence', () => {
  let time = Date.now()
  const e = new Engine(':memory:', () => time)
  try {
    time += 16 * 60_000
    assert.equal(plan(e, 'node_manage').state, 'frozen')
    e.observe('operator', node(e).id)
    run(e, 'node_manage'); run(e, 'inventory_inspect')
    const before = node(e).inventory.collected_at
    time += 16 * 60_000; e.observe('operator', node(e).id)
    assert.equal(node(e).inventory.collected_at, before)
    assert.ok(plan(e, 'native_erase').reasons.includes('INVENTORY_STALE'))
    run(e, 'inventory_inspect')
    const unknown = run(e, 'native_erase', 'unknown-submit')
    e.observe('operator', node(e).id)
    assert.equal(e.owner(node(e)), unknown.id)
  } finally { e.close() }
})
test('F3 stopping on the final submitted step preserves truthful completed result', () => {
  const e = new Engine()
  try {
    const j = submit(e, plan(e, 'node_manage'))
    e.advance('operator', j.id); e.stop('operator', j.id)
    const finished = e.advance('operator', j.id)
    assert.equal(finished.state, 'succeeded'); assert.equal(finished.outcome, 'succeeded')
    assert.equal(finished.steps[0].status, 'succeeded')
    assert.equal(finished.stop_after_current_step, true)
  } finally { e.close() }
})
test('F4 deadline unknown does not invent a newer observation/node revision', () => {
  let time = Date.now()
  const e = new Engine(':memory:', () => time)
  try {
    const j = submit(e, plan(e, 'node_manage')); e.advance('operator', j.id)
    const before = node(e); time += 6 * 60_000
    e.advance('operator', j.id)
    assert.equal(node(e).observed_at, before.observed_at); assert.equal(node(e).revision, before.revision)
  } finally { e.close() }
})
test('F6 deployment/acceptance consume immutable configdrive and image refs', () => {
  const e = new Engine()
  try {
    for (const op of ['node_manage', 'inventory_inspect', 'native_erase', 'inventory_inspect', 'raid_build', 'node_provide', 'vif_bind', 'os_deploy']) run(e, op)
    assert.equal(node(e).recipe.hostname, 'sim-host')
    const draft = e.draft('operator', { kind: 'configdrive', content: { hostname: 'sim-new-host', network_profile: 'sim-isolated' } })
    const custom = e.publish('approver', draft.id, { digest: draft.digest })
    const input = refs(e); input.template_ids[1] = custom.id
    const p = e.plan('operator', { ...input, node_id: node(e).id, operation: 'acceptance_check', fault: 'success' })
    let j = submit(e, p)
    for (let i = 0; i < 4 && ['queued', 'running'].includes(j.state); i++) j = e.advance('operator', j.id)
    assert.equal(j.state, 'failed')
    assert.equal(node(e).checks.find(c => c.check_id === 'AX-05').result, 'fail')
  } finally { e.close() }
})
test('F7 known failed inspection can manage with independent approval and keeps original failure', () => {
  const e = new Engine()
  try {
    run(e, 'node_manage')
    const failed = run(e, 'inventory_inspect', 'inspect-failed')
    assert.equal(failed.fence, 'released')
    const recovered = run(e, 'failure_manage')
    assert.equal(recovered.state, 'succeeded'); assert.equal(recovered.original_job_id, failed.id)
    assert.equal(e.must('job', failed.id).state, 'failed')
    assert.equal(node(e).provision, 'manageable')
  } finally { e.close() }
})
test('single-stage power/maintenance/reinstall/release effects stay distinct', () => {
  const e = new Engine()
  try {
    for (const op of ['node_manage', 'inventory_inspect', 'native_erase', 'inventory_inspect', 'raid_build', 'node_provide', 'vif_bind', 'os_deploy', 'acceptance_check']) run(e, op)
    run(e, 'maintenance_set'); assert.equal(node(e).maintenance, true)
    run(e, 'maintenance_clear'); assert.equal(node(e).maintenance, false)
    run(e, 'reboot_graceful'); assert.equal(node(e).workload_ready, true)
    run(e, 'power_off_graceful'); assert.equal(node(e).power, 'off'); assert.equal(node(e).workload_ready, false)
    run(e, 'power_on'); assert.equal(node(e).power, 'on'); assert.equal(node(e).workload_ready, false)
    run(e, 'power_force'); assert.equal(node(e).power, 'off')
    run(e, 'power_on')
    const generation = node(e).generation
    run(e, 'os_reinstall'); assert.equal(node(e).generation, generation + 1); assert.equal(node(e).erase_proof, null)
    run(e, 'deployment_release'); assert.equal(node(e).provision, 'available'); assert.equal(node(e).vif, false)
    assert.equal(node(e).erase_proof, null)
  } finally { e.close() }
})
test('F2/F8 HTTP routes enforce nonce/verbs/site, preserve 202 idempotency and return metrics', async () => {
  const e = new Engine(), server = createOfflineServer(e, { port: 5190 })
  await new Promise(resolve => server.listen(5190, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:5190' + apiPrefix
  try {
    const session = await (await fetch(base + '/session')).json()
    const headers = { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
    const post = (path, data, extra = {}) => fetch(base + path, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    assert.equal((await post('/nodes', { name: 'sim-bad-nonce' }, { 'x-offline-nonce': 'é'.repeat(64) })).status, 403)
    assert.equal((await post('/nodes', { name: 'sim-bad-site' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await fetch(base + '/dashboard', { method: 'DELETE' })).status, 405)
    const p = await (await post('/plans', { ...refs(e), node_id: node(e).id, operation: 'node_manage', fault: 'success' })).json()
    const a = await (await post('/plans/' + p.id + '/approve', { digest: p.digest }, { 'x-offline-actor': 'approver' })).json()
    const response = await post('/jobs', { plan_id: p.id, approval_id: a.id }, { 'idempotency-key': 'http-idem-123' })
    assert.equal(response.status, 202)
    const j = await response.json()
    const replay = await (await post('/jobs', { plan_id: p.id, approval_id: a.id }, { 'idempotency-key': 'http-idem-123' })).json()
    assert.equal(replay.id, j.id)
    assert.equal((await post('/jobs/' + j.id + '/advance', {})).status, 200)
    assert.equal((await post('/jobs/' + j.id + '/stop-after-current-step', {})).status, 200)
    assert.equal((await post('/jobs/' + j.id + '/advance', {})).status, 200)
    const metrics = await (await fetch(base + '/metrics')).json()
    assert.equal(metrics.counts.succeeded, 1)
    assert.equal(metrics.alert_delivery, 'local-outbox-only')
    assert.ok(!JSON.stringify(metrics).includes(j.id))
    assert.equal((await post('/nodes/' + node(e).id + '/observe', {})).status, 200)
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close()
  }
})
