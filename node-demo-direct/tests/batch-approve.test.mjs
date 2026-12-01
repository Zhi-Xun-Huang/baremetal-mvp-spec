import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createApi } from '../server/server.mjs'
import { batchDigest } from '../server/batch-core.mjs'
import { rig } from './helpers/batch-rig.mjs'

function fixture(t) {
  const r = rig(t, { nodes: 3 })
  const nodeUuids = r.ids.slice(1)
  const rows = []
  for (const [index, nodeUuid] of nodeUuids.entries()) {
    const c = r.fleet.controllers.get(nodeUuid)
    rows.push({ profile: c.profile, displayName: c.baseMachine.name })
    const devices = ['sata', 'nvme'].map((transport, disk) => ({
      wwn: 'eui.000000000000000000000053594e0' + index + disk,
      model: 'Synthetic ' + transport, serial: 'SYN-' + index + '-' + disk,
      size_bytes: 960_000_000_000 + disk, transport, status: 'complete', read_only: false, removable: false,
    }))
    c.store.set('inventory', {
      report_sha256: String(index + 1).repeat(64),
      report: { schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid, run_id: randomUUID(),
        captured_at: new Date().toISOString(), cpu: { architecture: 'x86_64' }, memory: {}, system: {},
        coverage: { disks: 'complete' }, disks: { devices, status: 'complete' } },
    })
  }
  r.store.set('registeredNodes', rows)
  r.fleet.batchEnabled = true
  return { ...r, input: { nodeUuids } }
}

function confirm(plan) {
  return { planId: plan.id, digest: plan.digest, confirmation: plan.confirmation, attestDisks: true }
}

test('batch approval exposes every disk and freezes the single-node approvals for synchronous execution', t => {
  const { fleet, store, input, calls } = fixture(t)
  const preflight = fleet.batchApprovePreflight({ nodeUuids: input.nodeUuids.map(id => id.toUpperCase()) })
  assert.equal(preflight.eligible, true)
  for (const [index, row] of preflight.nodes.entries()) {
    const nodeUuid = input.nodeUuids[index]
    const inventory = fleet.controllers.get(nodeUuid).store.get('inventory')
    assert.deepEqual(row, { nodeUuid, eligible: true, reasons: [], disks: inventory.report.disks.devices.map(d => ({
      model: d.model, serial: d.serial, sizeBytes: d.size_bytes, transport: d.transport, wwn: d.wwn,
    })), reportSha256: inventory.report_sha256, capturedAt: inventory.report.captured_at })
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'storageApprovalPlan:%'").get().n, 0)
  const planned = fleet.batchApprovePlan(input, 'operator-a')
  const { members, confirmation, digest, ...rest } = planned.plan
  assert.equal(planned.eligible, true)
  assert.equal(rest.createdBy, 'operator-a')
  assert.equal(confirmation, 'APPROVE 2')
  assert.equal(Date.parse(rest.expiresAt) - Date.parse(rest.createdAt), 120_000)
  assert.equal(digest, batchDigest({ members, confirmation, ...rest }))
  const execute = t.mock.method(fleet, 'executeStorageApproval')
  const result = fleet.batchApproveExecute(confirm(planned.plan), 'operator-a')
  assert.deepEqual(result.results, input.nodeUuids.map(nodeUuid => ({ nodeUuid, status: 'approved' })))
  assert.equal(execute.mock.callCount(), 2)
  for (const [index, member] of members.entries()) {
    const { profile } = fleet.controllers.get(member.nodeUuid)
    assert.deepEqual(member.disks, preflight.nodes[index].disks)
    assert.equal(member.reportSha256, preflight.nodes[index].reportSha256)
    assert.equal(profile.storageApproval.planId, member.childPlanId)
    assert.equal(profile.inventoryOnly, false)
    assert.equal(fleet.state(member.nodeUuid).capabilities.batchApprove, true)
  }
  assert.equal(fleet.batchStore, undefined)
  assert.deepEqual(calls, [])
})

test('a rejected child leaves its peers eligible and rolls back all prepared child plans', t => {
  const { fleet, store, input, calls } = fixture(t)
  const prepare = fleet.prepareStorageApproval.bind(fleet)
  t.mock.method(fleet, 'prepareStorageApproval', id => {
    if (id === input.nodeUuids[1]) throw new Error('SYNTHETIC-PRIVATE-ERROR')
    return prepare(id)
  })
  const result = fleet.batchApprovePlan(input, 'operator-a')
  assert.equal(result.eligible, false)
  assert.equal(result.plan, null)
  assert.deepEqual(result.nodes.map(row => row.eligible), [true, false])
  assert.equal(result.nodes[1].reasons[0].code, 'BATCH_APPROVE_FAILED')
  assert.ok(!JSON.stringify(result).includes('SYNTHETIC-PRIVATE-ERROR'))
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'storageApprovalPlan:%'").get().n, 0)
  assert.deepEqual(calls, [])
})

test('batch approval routes use the batch flag, session operator and CSRF without opening sockets', async t => {
  const { fleet, input, calls } = fixture(t)
  const session = { username: 'operator-a', csrf: 'synthetic-csrf' }
  const server = createApi(fleet, { auth: { getSessionFromRequest: () => session } })
  const handler = server.listeners('request')[0]
  const request = async (suffix, body, csrf = session.csrf, method = 'POST') => {
    let response
    const req = { method, url: '/demo-api/batch/approve' + suffix,
      headers: { host: '127.0.0.1:5380', 'content-type': 'application/json', 'x-demo-csrf': csrf },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
    await handler(req, { writeHead(status) { response = { status } },
      end(value) { response.body = JSON.parse(value) } })
    return response
  }
  fleet.batchEnabled = false
  for (const path of ['', '/preflight', '/plans']) assert.equal((await request(path, input)).status, 404)
  fleet.batchEnabled = true
  assert.equal((await request('', input, 'bad')).status, 403)
  assert.equal((await request('/execute', input)).status, 404)
  assert.equal((await request('/preflight', input, undefined, 'GET')).status, 404)
  assert.equal((await request('/preflight', input)).body.eligible, true)
  const { status, body: { plan } } = await request('/plans', input)
  assert.equal(status, 200)
  assert.equal(plan.createdBy, session.username)
  session.username = 'operator-b'
  assert.equal((await request('', confirm(plan))).status, 403)
  session.username = 'operator-a'
  const approved = await request('', confirm(plan))
  assert.equal(approved.status, 200)
  assert.ok(approved.body.results.every(row => row.status === 'approved'))
  assert.deepEqual(await request('', confirm(plan)), approved)
  assert.deepEqual(calls, [])
})
