import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { readdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { createReportStore, handleReportUpload, MAX_REPORT_BYTES, MAX_VERSIONS } from '../server/ipa_reports.mjs'

const NODE = 'syn-node-0001', RUN = 'syn-run-0001'
const sha = b => createHash('sha256').update(b).digest('hex')
const body = (extra = {}) => Buffer.from(JSON.stringify({ node_uuid: NODE, run_id: RUN, disks: [], ...extra }))

function setup(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ipa-reports-'))
  let clock = 1_000_000
  const alerts = []
  const store = createReportStore({ path: join(dir, 'reports.sqlite'), now: () => clock, onAlert: a => alerts.push(a), ...opts })
  return { dir, store, alerts, advance: ms => { clock += ms }, done: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const upload = (store, token, b = body(), over = {}) => store.accept({ node: NODE, run: RUN, kind: 'erase', token, sha: sha(b), body: b, ...over })

test('stores a bound report once and reads it back with its hash', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    assert.match(token, /^[0-9a-f]{64}$/)
    assert.equal(upload(t.store, token).status, 201)
    const got = t.store.read(NODE, RUN, 'erase')
    assert.equal(got.report.node_uuid, NODE)
    assert.equal(got.sha256, sha(body()))
    assert.equal(t.store.read(NODE, RUN, 'inventory'), null)
  } finally { t.done() }
})

test('only the token hash is persisted', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    t.store.close()
    const raw = ['reports.sqlite', 'reports.sqlite-wal'].filter(f => existsSync(join(t.dir, f)))
      .map(f => readFileSync(join(t.dir, f)).toString('latin1')).join('')
    assert.ok(!raw.includes(token))
    assert.ok(raw.includes(sha(token)))
  } finally { rmSync(t.dir, { recursive: true, force: true }) }
})

test('checkpoints accumulate and read returns the latest; resends stay idempotent even after expiry', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    const first = body({ status: 'inspection' }), last = body({ status: 'completed' })
    assert.equal(upload(t.store, token, first).status, 201)
    assert.equal(upload(t.store, token, last).status, 201)
    const got = t.store.read(NODE, RUN, 'erase')
    assert.equal(got.report.status, 'completed')
    assert.equal(got.versions, 2)
    assert.equal(t.alerts.length, 0)
    t.advance(3 * 60 * 60 * 1000)
    const again = upload(t.store, token, first)
    assert.equal(again.status, 200); assert.equal(again.duplicate, true)
    assert.equal(upload(t.store, token, body({ status: 'late' })).status, 410)  // new checkpoint after expiry
    assert.equal(t.store.read(NODE, RUN, 'erase').report.status, 'completed')
  } finally { t.done() }
})

test('versions per binding are bounded', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    const db = new DatabaseSync(join(t.dir, 'reports.sqlite'), { readOnly: true })
    try {
      const rows = () => db.prepare('SELECT * FROM report_versions ORDER BY seq').all()
      const files = () => readdirSync(join(t.dir, 'ipa-reports', NODE, RUN))
      const rolled = { status: 201, reason: 'stored_rolled', version: MAX_VERSIONS }
      for (let i = 0; i < MAX_VERSIONS; i++) assert.equal(upload(t.store, token, body({ i })).status, 201)
      const original = rows()
      const first = original.slice(0, -1)
      let latest
      for (let i = 0; i < 30; i++) {
        latest = body({ i: MAX_VERSIONS + i, status: i === 29 ? 'completed' : 'deactivating' })
        assert.deepEqual(upload(t.store, token, latest), rolled)
      }
      const current = rows()
      assert.deepEqual(current.slice(0, -1), first)
      assert.ok(current.at(-1).seq > original.at(-1).seq)
      assert.equal(current.length, MAX_VERSIONS)
      assert.equal(files().length, MAX_VERSIONS)
      assert.deepEqual(t.store.read(NODE, RUN, 'erase').report, JSON.parse(latest))
      assert.equal(t.store.alerts().filter(a => a.reason === 'versions_rolled').length, 30)
      for (const i of [0, MAX_VERSIONS - 2]) assert.equal(upload(t.store, token, body({ i })).reason, 'duplicate')
      const displaced = body({ i: MAX_VERSIONS - 1 })
      assert.ok(!current.some(r => r.sha256 === sha(displaced)))
      assert.deepEqual(upload(t.store, token, displaced), rolled)
      assert.equal(t.store.read(NODE, RUN, 'erase').sha256, sha(displaced))
      assert.equal(files().length, MAX_VERSIONS)
      t.advance(3 * 60 * 60 * 1000)
      assert.deepEqual(upload(t.store, token), {status: 410, reason: 'expired'})
      t.store.revokeRun(NODE, RUN)
      assert.deepEqual(upload(t.store, token), {status: 410, reason: 'revoked'})
    } finally { db.close() }
  } finally { t.done() }
})

test('rejects missing, unknown, mis-bound, expired and revoked tokens', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    assert.equal(upload(t.store, '').status, 401)
    assert.equal(upload(t.store, 'f'.repeat(64)).status, 401)
    assert.equal(upload(t.store, token, body(), { kind: 'inventory' }).status, 403)
    assert.equal(upload(t.store, token, body(), { node: 'syn-node-0002' }).status, 403)
    assert.equal(t.alerts.length, 2)
    t.advance(2 * 60 * 60 * 1000)
    assert.equal(upload(t.store, token).status, 410)
    const second = t.store.issue({ node: NODE, run: 'syn-run-0002', kind: 'erase' })
    t.store.revokeRun(NODE, 'syn-run-0002')
    const b = body({ run_id: 'syn-run-0002' })
    assert.equal(upload(t.store, second.token, b, { run: 'syn-run-0002' }).status, 410)
  } finally { t.done() }
})

test('rejects bad hash, oversize, invalid json, body binding mismatch and schema failures', () => {
  const t = setup({ validate: (kind, report) => report.disks ? null : 'disks missing' })
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    assert.equal(upload(t.store, token, body(), { sha: 'x' }).status, 400)
    assert.equal(upload(t.store, token, body(), { sha: sha(Buffer.from('other')) }).status, 400)
    const big = Buffer.alloc(MAX_REPORT_BYTES + 1, 32)
    assert.equal(upload(t.store, token, big).status, 413)
    const notJson = Buffer.from('{oops')
    assert.equal(upload(t.store, token, notJson).status, 422)
    const wrongRun = body({ run_id: 'syn-run-9999' })
    assert.equal(upload(t.store, token, wrongRun).status, 422)
    assert.equal(t.alerts.at(-1).reason, 'body_binding_mismatch')
    const noDisks = Buffer.from(JSON.stringify({ node_uuid: NODE, run_id: RUN }))
    assert.equal(upload(t.store, token, noDisks).status, 422)
    assert.equal(t.store.read(NODE, RUN, 'erase'), null)
    assert.equal(upload(t.store, token).status, 201)
  } finally { t.done() }
})

test('issue refuses a second token for the same binding and bad segments', () => {
  const t = setup()
  try {
    t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    assert.throws(() => t.store.issue({ node: NODE, run: RUN, kind: 'erase' }), /不重發/)
    assert.throws(() => t.store.issue({ node: '../x', run: RUN, kind: 'erase' }), /格式/)
    assert.throws(() => t.store.issue({ node: NODE, run: RUN, kind: 'shell' }), /不支援/)
  } finally { t.done() }
})

test('read refuses a report file altered after receipt', () => {
  const t = setup()
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    upload(t.store, token)
    const file = join(t.dir, 'ipa-reports', NODE, RUN, 'erase-' + sha(body()).slice(0, 16) + '.json')
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    writeFileSync(file, body({ disks: ['tampered'] }))
    assert.throws(() => t.store.read(NODE, RUN, 'erase'), /sha256/)
  } finally { t.done() }
})

function post(port, path, payload, headers = {}) {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, res => {
      let data = ''; res.on('data', c => { data += c }); res.on('end', () => ok({ status: res.statusCode, body: data ? JSON.parse(data) : null }))
    })
    req.on('error', fail); req.end(payload)
  })
}

test('HTTP handler routes, authenticates and caps the body', async () => {
  const t = setup()
  const server = createServer((req, res) => handleReportUpload(req, res, t.store))
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const port = server.address().port
  try {
    const { token } = t.store.issue({ node: NODE, run: RUN, kind: 'erase' })
    const b = body(), path = `/ipa-reports/v1/${NODE}/${RUN}/erase`
    const auth = { Authorization: 'Bearer ' + token, 'X-AIDC-Report-SHA256': sha(b) }
    assert.equal((await post(port, `/ipa-reports/v1/${NODE}/${RUN}/shell`, b, auth)).status, 404)
    assert.equal((await post(port, '/ipa-reports/v1/../../etc/erase', b, auth)).status, 404)
    assert.equal((await post(port, path, b, { 'X-AIDC-Report-SHA256': sha(b) })).status, 401)
    assert.equal((await post(port, path, Buffer.alloc(MAX_REPORT_BYTES + 10, 32), auth)).status, 413)
    const first = await post(port, path, b, auth)
    assert.equal(first.status, 201); assert.equal(first.body.ok, true)
    const retry = await post(port, path, b, auth)
    assert.equal(retry.status, 200); assert.equal(retry.body.duplicate, true)
    const res = await new Promise(ok => request({ host: '127.0.0.1', port, path, method: 'GET' }, ok).end())
    assert.equal(res.statusCode, 405); res.resume()
    assert.ok(!JSON.stringify(first.body).includes(token))
  } finally { server.close(); t.done() }
})
