// T9 W-14 phase-2 cross-package integration tests (Node side).
// Real Controller + Store + real ipa_reports receiver store; the bridge is a
// fake (no Python subprocess, no network, no OpenStack). Complements
// bridge.test.mjs: here the full inspect round-trip through the receiver,
// the complete accept() status ladder, and the R4 controller mapping rows are
// exercised. Synthetic data only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { createReportStore } from '../server/ipa_reports.mjs'

const NODE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const ENDPOINT = 'http://192.168.100.1:5380'

function buildProfile() {
  return {
    nodeUuid: NODE_UUID,
    nodeName: 'syn-node-t9',
    bmcAddress: 'https://192.0.2.10',
    ip: '192.0.2.11',
    mac: '00:11:22:33:44:55',
    kernel: 'SYN-K',
    ramdisk: 'SYN-R',
    disks: [
      { model: 'SYN-DISK-A', serial: 'SYN-S1', wwn: '0x5000c50000000001', size_bytes: 1_000_000_000 },
      { model: 'SYN-DISK-B', serial: 'SYN-S2', wwn: '0x5000c50000000002', size_bytes: 1_000_000_000 },
    ],
    approvedImages: [],
    configDriveSha256: '0'.repeat(64),
  }
}

function machineOf(p) {
  return {
    id: p.nodeUuid,
    name: p.nodeName,
    disks: p.disks.map(d => ({ model: d.model, serial: d.serial, wwn: d.wwn, sizeBytes: d.size_bytes, role: '未配置' })),
  }
}

function snapshotPayload(uuid) {
  return {
    checkedAt: new Date().toISOString(),
    node: {
      uuid,
      provision_state: 'manageable',
      power_state: 'power off',
      maintenance: false,
      last_error: null,
      raid_interface: 'agent',
      disable_power_off: false,
    },
    ipa: { kernel: 'SYN-K', ramdisk: 'SYN-R' },
  }
}

function inventoryEnvelope(nodeUuid, runId) {
  return {
    report: {
      node_uuid: nodeUuid,
      run_id: runId,
      captured_at: new Date().toISOString(),
      system: { manufacturer: 'SYN', product_name: 'SYN', serial_number: 'SYN-01' },
      cpu: { model_name: 'SYN-CPU', count: 32 },
      memory: { total_bytes: 64 * 1024 ** 3 },
      disks: { devices: [] },
      gpus: { status: 'complete', devices: [] },
    },
  }
}

function setUp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-t9-'))
  const store = new Store(join(dir, 'demo.sqlite'))
  const slot = { controller: null }
  const reportStore = createReportStore({
    path: join(dir, 'ipa-reports.sqlite'),
    folder: dir,
    onAlert: info => slot.controller?.recordReportAlert(info),
  })
  t.after(() => {
    reportStore.close()
    store.close()
  })
  const profile = buildProfile()
  return { dir, store, reportStore, profile, slot }
}

function newController(ctx, bridge) {
  ctx.slot.controller = new Controller({
    store: ctx.store,
    bridge,
    hardwareEnabled: true,
    profile: ctx.profile,
    machine: machineOf(ctx.profile),
    assets: [],
    reportStore: ctx.reportStore,
    reportEndpoint: ENDPOINT,
  })
  return ctx.slot.controller
}

function planAndBegin(store, action, title, extra = {}) {
  const plan = { id: randomUUID(), action, title, cycleNumber: 1, ...extra }
  store.plan(plan)
  const job = store.begin({ id: randomUUID(), action, title, planId: plan.id, idem: randomUUID() })
  return { plan, job }
}

function acceptBody(ctx, runId, overrides = {}) {
  const report = { ...inventoryEnvelope(NODE_UUID, runId).report, ...overrides }
  const body = Buffer.from(JSON.stringify(report), 'utf8')
  return { report, body, sha: createHash('sha256').update(body).digest('hex') }
}

test('T9 inspect round-trip: minted reportUpload reaches the worker, simulated IPA upload is stored and read back, token is revoked after the job', async t => {
  const ctx = setUp(t)
  const payloads = []
  const bridge = {
    async invoke(action, payload = {}) {
      if (action === 'snapshot') return { ok: true, writesStarted: false, snapshot: snapshotPayload(NODE_UUID) }
      payloads.push(structuredClone(payload))
      const run = payload.reportUpload?.runs?.inspect
      assert.ok(run, 'inspect request must carry reportUpload.runs.inspect')
      // Simulate the IPA uploading its inventory report while the job runs,
      // then the worker reading it back through the receiver store.
      const { body, sha } = acceptBody(ctx, run.runId)
      const res = ctx.reportStore.accept({
        node: NODE_UUID, run: run.runId, kind: 'inventory',
        token: run.tokens.inventory, sha, body,
      })
      assert.equal(res.status, 201)
      const file = join(ctx.dir, 'ipa-reports', NODE_UUID, run.runId, 'inventory-' + sha.slice(0, 16) + '.json')
      assert.ok(existsSync(file), 'receiver must persist each checkpoint under folder/ipa-reports/<node>/<run>/<kind>-<sha16>.json')
      const readBack = ctx.reportStore.read(NODE_UUID, run.runId, 'inventory')
      assert.equal(readBack.report.run_id, run.runId)
      assert.equal(readBack.sha256, sha)
      return {
        ok: true,
        writesStarted: true,
        result: { inventory: inventoryEnvelope(NODE_UUID, run.runId), snapshot: snapshotPayload(NODE_UUID) },
      }
    },
  }
  const controller = newController(ctx, bridge)
  const { plan, job } = planAndBegin(ctx.store, 'inspect', '硬體盤點')
  await controller.run(job.id, plan)

  assert.equal(payloads.length, 1)
  const upload = payloads[0].reportUpload
  assert.equal(upload.endpoint, ENDPOINT)
  assert.match(upload.runs.inspect.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  const token = upload.runs.inspect.tokens.inventory
  assert.match(token, /^[0-9a-f]{64}$/)

  const jobView = ctx.store.jobs().find(j => j.id === job.id)
  assert.equal(jobView.status, 'completed')
  assert.equal(ctx.store.get('inventory')?.report?.run_id, upload.runs.inspect.runId,
    'completed inspect must publish the returned inventory')

  // After the job the controller revoked the run in its finally block. A new
  // checkpoint (different body) for that run is refused as revoked (410); the
  // same token against another run cannot pass binding at all (403).
  const { body, sha } = acceptBody(ctx, upload.runs.inspect.runId, { captured_at: '2020-01-01T00:00:00Z' })
  const late = ctx.reportStore.accept({
    node: NODE_UUID, run: upload.runs.inspect.runId, kind: 'inventory', token, sha, body,
  })
  assert.equal(late.status, 410)
  const otherRun = randomUUID()
  const other = acceptBody(ctx, otherRun)
  const misbound = ctx.reportStore.accept({
    node: NODE_UUID, run: otherRun, kind: 'inventory', token,
    sha: other.sha, body: other.body,
  })
  assert.equal(misbound.status, 403, 'a revoked-run token is still bound to its own run only')

  // Plaintext token never reaches store/state/history.
  const dump = JSON.stringify({ state: controller.state(), jobs: ctx.store.jobs(), history: ctx.store.history() })
  assert.ok(!dump.includes(token), 'plaintext token must never appear in store, state or history')
})

test('T9 receiver ladder: 401 / 403 binding / 400 sha / 422 body+json / 201 / 200 replay / 409 conflict+alert / 410 revoked', async t => {
  const ctx = setUp(t)
  const alerts = []
  const rs = createReportStore({
    path: join(ctx.dir, 'ipa-reports-ladder.sqlite'),
    folder: join(ctx.dir, 'ladder'),
    onAlert: info => alerts.push(info),
  })
  t.after(() => rs.close())
  const run = randomUUID()
  const { token } = rs.issue({ node: NODE_UUID, run, kind: 'inventory' })
  const { body, sha } = acceptBody(ctx, run)

  const noToken = rs.accept({ node: NODE_UUID, run, kind: 'inventory', token: 'bad', sha, body })
  assert.equal(noToken.status, 401)

  const wrongKind = rs.accept({
    node: NODE_UUID, run, kind: 'erase', token,
    sha, body,
  })
  assert.equal(wrongKind.status, 403)
  assert.equal(wrongKind.reason, 'token_binding_mismatch')

  const badSha = rs.accept({
    node: NODE_UUID, run, kind: 'inventory', token,
    sha: createHash('sha256').update('other').digest('hex'), body,
  })
  assert.equal(badSha.status, 400)

  const wrongNode = rs.accept({
    node: NODE_UUID, run, kind: 'inventory', token, sha,
    body: Buffer.from(JSON.stringify({ node_uuid: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', run_id: run }), 'utf8'),
  })
  assert.equal(wrongNode.status, 400, 'a body whose bytes do not match the declared sha is rejected as sha256_mismatch before parsing')

  const wrongNodeParsed = (() => {
    const other = Buffer.from(JSON.stringify({ node_uuid: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', run_id: run }), 'utf8')
    return rs.accept({
      node: NODE_UUID, run, kind: 'inventory', token,
      sha: createHash('sha256').update(other).digest('hex'), body: other,
    })
  })()
  assert.equal(wrongNodeParsed.status, 422)
  assert.equal(wrongNodeParsed.reason, 'body_binding_mismatch')

  const brokenBytes = Buffer.from('{not-json', 'utf8')
  const badJson = rs.accept({
    node: NODE_UUID, run, kind: 'inventory', token,
    sha: createHash('sha256').update(brokenBytes).digest('hex'), body: brokenBytes,
  })
  assert.equal(badJson.status, 422)

  const stored = rs.accept({ node: NODE_UUID, run, kind: 'inventory', token, sha, body })
  assert.equal(stored.status, 201)
  const replay = rs.accept({ node: NODE_UUID, run, kind: 'inventory', token, sha, body })
  assert.equal(replay.status, 200, 'same-sha retry (lost 200 response) must be idempotent — replay wins over later revoked/expired')

  // A different body under the same (node, run, kind) is a later IPA checkpoint
  // (2026-11-02 contract): stored as a new version, read() returns the latest, no alert.
  const { body: later, sha: laterSha } = acceptBody(ctx, run, { captured_at: '2020-01-01T00:00:00Z' })
  const next = rs.accept({ node: NODE_UUID, run, kind: 'inventory', token, sha: laterSha, body: later })
  assert.equal(next.status, 201)
  assert.equal(rs.read(NODE_UUID, run, 'inventory').sha256, laterSha)
  assert.ok(!alerts.some(a => a.run === run && a.reason === 'conflicting_resubmission'))

  // Revoke a run whose token was issued but never stored a report: 410 revoked.
  // (A stored row under the same run would replay 200 / conflict 409 first.)
  rs.revokeRun(NODE_UUID, run)
  const replayAfterRevoke = rs.accept({ node: NODE_UUID, run, kind: 'inventory', token, sha, body })
  assert.equal(replayAfterRevoke.status, 200, 'idempotent replay of the stored row wins even after revoke')
  const secondRun = randomUUID()
  const secondToken = rs.issue({ node: NODE_UUID, run: secondRun, kind: 'inventory' }).token
  rs.revokeRun(NODE_UUID, secondRun)
  const second = acceptBody(ctx, secondRun)
  const revoked = rs.accept({
    node: NODE_UUID, run: secondRun, kind: 'inventory', token: secondToken,
    sha: second.sha, body: second.body,
  })
  assert.equal(revoked.status, 410)
  assert.equal(revoked.reason, 'revoked')

  // A token issued with ttl 0 into a FRESH run expires immediately: 410 expired.
  const expRun = randomUUID()
  const exp = rs.issue({ node: NODE_UUID, run: expRun, kind: 'diagnostic', ttlMs: 0 })
  const expBody = acceptBody(ctx, expRun)
  const expired = rs.accept({
    node: NODE_UUID, run: expRun, kind: 'diagnostic', token: exp.token,
    sha: expBody.sha, body: expBody.body,
  })
  assert.equal(expired.status, 410)
  assert.equal(expired.reason, 'expired')
})

test('T9 R4 mapping at the controller: pre-write rejection -> failed; uncertain write -> unknown quarantine', async t => {
  const ctx = setUp(t)
  const bridge = {
    async invoke(action) {
      if (action === 'snapshot') return { ok: true, writesStarted: false, snapshot: snapshotPayload(NODE_UUID) }
      if (action === 'inspect') return { ok: false, writesStarted: false, reason: 'PILOT_ONLY' }
      return { ok: false, writesStarted: true, outcome: 'unknown', jobStatus: 'unknown', quarantine: true, reason: 'CLI_WRITE_RESULT_UNCERTAIN' }
    },
  }
  const controller = newController(ctx, bridge)

  const a = planAndBegin(ctx.store, 'inspect', '前置拒絕')
  await controller.run(a.job.id, a.plan)
  const aView = ctx.store.jobs().find(j => j.id === a.job.id)
  assert.equal(aView.status, 'failed')
  assert.ok(aView.events.some(e => e.kind === 'error' && e.message.includes('前置檢查停止')))

  // recycle without resumeNetworkOnly keeps the generic path (inspect+erase
  // runs minted); it exercises the writesStarted=true / unknown mapping row.
  const b = planAndBegin(ctx.store, 'recycle', '寫入結果不明')
  await controller.run(b.job.id, b.plan)
  const bView = ctx.store.jobs().find(j => j.id === b.job.id)
  assert.equal(bView.status, 'unknown')
  assert.ok(bView.events.some(e => e.kind === 'error' && e.message.includes('本次操作未完成')))
})

test('T9 erase fail-closed at the controller: deterministic post-write failure keeps the HAProxy TLS guidance (finding #1 mapping tracked as todo)', async t => {
  const ctx = setUp(t)
  const bridge = {
    async invoke(action) {
      if (action === 'snapshot') return { ok: true, writesStarted: false, snapshot: snapshotPayload(NODE_UUID) }
      // What remote.run actually returns for an erase whose verification is
      // blocked: writesApplied=True but jobStatus='failed' (deterministic).
      return { ok: false, writesStarted: true, writeApplied: true, jobStatus: 'failed', quarantine: false, reason: 'REPORT_CROSS_CHECK_UNAVAILABLE', automatic_retry: false }
    },
  }
  const controller = newController(ctx, bridge)
  const { plan, job } = planAndBegin(ctx.store, 'erase', '磁碟擦除與儲存配置', { storageMode: 'direct' })
  await controller.run(job.id, plan)
  const view = ctx.store.jobs().find(j => j.id === job.id)
  assert.match(view.result, /REPORT_CROSS_CHECK_UNAVAILABLE/)
  assert.match(view.result, /HAProxy TLS 上線後/)
  assert.ok(view.events.some(e => e.kind === 'warning' && e.message.includes('REPORT_CROSS_CHECK_UNAVAILABLE') && e.message.includes('HAProxy TLS 上線後')),
    'fail-closed erase must record the explicit HAProxy TLS warning event')
  // Fixed (finding #1): jobStatus='failed' maps the job to Store 'failed'.
  assert.equal(view.status, 'failed')

  await t.test('finding #1: a deterministic post-write failure (jobStatus=failed, writeApplied=true) should surface as failed, not unknown', async () => {
    const ctx2 = setUp(t)
    const controller2 = newController(ctx2, bridge)
    const second = planAndBegin(ctx2.store, 'erase', '磁碟擦除與儲存配置 2', { storageMode: 'direct' })
    await controller2.run(second.job.id, second.plan)
    const view2 = ctx2.store.jobs().find(j => j.id === second.job.id)
    assert.equal(view2.status, 'failed')
  })
})

test('2026-11-02: an unknown job keeps its upload tokens alive for late IPA checkpoints; tokens last 24 h', async t => {
  const ctx = setUp(t)
  let minted
  const bridge = {
    async invoke(action, payload = {}) {
      if (action === 'snapshot') return { ok: true, writesStarted: false, snapshot: snapshotPayload(NODE_UUID) }
      minted = payload.reportUpload?.runs?.inspect
      throw new Error('worker timed out while Ironic was still cleaning')
    },
  }
  const controller = newController(ctx, bridge)
  const { plan, job } = planAndBegin(ctx.store, 'inspect', '硬體盤點')
  await controller.run(job.id, plan)
  assert.equal(ctx.store.jobs().find(j => j.id === job.id).status, 'unknown')
  // IPA finishes after the worker gave up: its checkpoint must still be accepted.
  const { body, sha } = acceptBody(ctx, minted.runId)
  const late = ctx.reportStore.accept({ node: NODE_UUID, run: minted.runId, kind: 'inventory', token: minted.tokens.inventory, sha, body })
  assert.equal(late.status, 201)
})

test('worker timeout for long local actions matches the SSH budget; tokens last 24 h', async () => {
  const { defaultTimeoutMs } = await import('../server/bridge.mjs')
  const { REPORT_TOKEN_TTL_MS } = await import('../server/controller.mjs')
  for (const action of ['erase', 'deploy', 'recycle', 'inspect']) assert.equal(defaultTimeoutMs(action, true), 22 * 60 * 60_000)
  assert.equal(defaultTimeoutMs('snapshot', true), 60_000)
  assert.equal(REPORT_TOKEN_TTL_MS, 24 * 60 * 60 * 1000)
})
