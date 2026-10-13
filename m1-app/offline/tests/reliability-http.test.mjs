import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'

test('HTTP runtime faults return classified 503 and keep dashboard/details readable without rejected-audit writes', async () => {
  for (const fault of ['CLOCK_UNCERTAIN', 'STORAGE_UNAVAILABLE']) {
    let time = 1_800_000_000_000, armed = false
    const e = new Engine(':memory:', () => time, { beforeCommit() { if (armed) throw new Error('synthetic storage unavailable') } })
    const port = fault === 'CLOCK_UNCERTAIN' ? 5191 : 5192
    const server = createOfflineServer(e, { port })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
    try {
      const base = 'http://127.0.0.1:' + port + apiPrefix
      const session = await (await fetch(base + '/session')).json()
      const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
      const node = e.all('node')[0]
      const plan = e.plan('operator', { node_id: node.id, operation: 'node_manage', fault: 'success', image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id) })
      const approval = e.approve('approver', plan.id, { digest: plan.digest })
      const job = e.submit('operator', { plan_id: plan.id, approval_id: approval.id }, plan.id)
      const before = e.auditList()
      if (fault === 'CLOCK_UNCERTAIN') time--
      else armed = true
      const response = await fetch(base + '/nodes/' + node.id + '/observe', { method: 'POST', headers, body: '{}' })
      assert.equal(response.status, 503)
      assert.equal((await response.json()).error, fault)
      assert.deepEqual(e.auditList(), before)
      const dash = await fetch(base + '/dashboard')
      assert.equal(dash.status, 200)
      const data = await dash.json()
      assert.equal(data.runtime.reason, fault)
      assert.equal(data.runtime.blocked, true)
      assert.equal(data.nodes[0].revision, node.revision)
      const detail = await fetch(base + '/jobs/' + job.id)
      assert.equal(detail.status, 200)
      assert.equal((await detail.json()).job.id, job.id)
      const eligibility = await (await fetch(base + '/nodes/' + node.id + '/eligibility')).json()
      assert.ok(eligibility.every(item => !item.allowed && item.reasons.includes(fault)))
      time += 10000; armed = false
      const retry = await fetch(base + '/nodes/' + node.id + '/observe', { method: 'POST', headers, body: '{}' })
      assert.equal(retry.status, 503)
      assert.equal((await retry.json()).error, fault)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      e.close()
    }
  }
})
