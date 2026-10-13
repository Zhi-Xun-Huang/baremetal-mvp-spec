import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { Engine } from '../engine.mjs'
import { createOfflineServer, apiPrefix } from '../server.mjs'
test('HTTP crash lab guards role/schema/nonce and cannot unlock or change a workbench unknown job', async () => {
  const e = new Engine(), server = createOfflineServer(e, { port: 5194 })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(5194, '127.0.0.1', resolve) })
  try {
    const base = 'http://127.0.0.1:5194' + apiPrefix
    const session = await (await fetch(base + '/session')).json()
    const headers = { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173', 'x-offline-nonce': session.nonce, 'x-offline-actor': 'operator' }
    const post = (data, extra = {}) => fetch(base + '/crash-lab/runs', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(data) })
    const node = e.all('node')[0]
    const plan = e.plan('operator', { node_id: node.id, operation: 'node_manage', fault: 'unknown-submit', image_id: 'sim-image-os', template_ids: e.templates().map(t => t.id) })
    const approval = e.approve('approver', plan.id, { digest: plan.digest })
    const job = e.submit('operator', { plan_id: plan.id, approval_id: approval.id }, plan.id)
    e.advance('operator', job.id)
    const before = e.details(job.id), beforeNode = e.must('node', node.id), artifacts = e.all('artifact')
    assert.equal((await post({ case_id: 'C7' }, { 'x-offline-actor': 'viewer' })).status, 403)
    assert.equal((await post({ case_id: 'C7' }, { 'x-offline-actor': 'approver' })).status, 403)
    assert.equal((await post({ case_id: 'C7' }, { 'x-offline-nonce': 'bad' })).status, 403)
    for (const data of [{ case_id: '__proto__' }, { case_id: 'C7', node_id: node.id }, { case_id: 'C7', restore_path: 'not-a-path' }, { case_id: null }]) assert.equal((await post(data)).status, 422)
    const response = await post({ case_id: 'C7-empty' })
    assert.equal(response.status, 200)
    const run = await response.json()
    assert.equal(run.mode, 'ISOLATED_CRASH_LAB_ONLY')
    assert.equal(run.final.fence, 'quarantined'); assert.equal(run.external.calls, 1)
    assert.deepEqual(e.details(job.id), before)
    assert.deepEqual(e.must('node', node.id), beforeNode)
    assert.deepEqual(e.all('artifact'), artifacts)
    assert.equal(e.owner(node), job.id)
    const viewerHeaders = { 'x-offline-actor': 'viewer' }
    assert.equal((await (await fetch(base + '/crash-lab/cases', { headers: viewerHeaders })).json()).length, 14)
    assert.equal((await (await fetch(base + '/crash-lab/runs', { headers: viewerHeaders })).json())[0].id, run.id)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); e.close() }
})
test('crash report survives engine restart; old report never resumes its independent mock sender', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidc-crash-report-')), path = join(directory, 'test.sqlite')
  let e, time = 1_800_000_000_000
  try {
    e = new Engine(path, () => time)
    const report = e.runCrashExperiment('operator', { case_id: 'C7-late' })
    e.close(); e = null; time += 1000; e = new Engine(path, () => time)
    assert.deepEqual(e.must('crash_run', report.id), report)
    assert.equal(e.all('job').length, 0); assert.equal(e.all('artifact').length, 0)
    assert.throws(() => e.runCrashExperiment('viewer', { case_id: 'C1' }), /ACCESS_DENIED/)
  } finally {
    e?.close()
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith('aidc-crash-report-'))
    rmSync(directory, { recursive: true })
  }
})
