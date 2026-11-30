// W-14 C3 (3b): IPA uploads its canonical reports here. The receiver only stores
// reports; it never triggers an operation. Flows read them back via store.read().
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync, unlinkSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'

export const REPORT_KINDS = Object.freeze(['inventory', 'diagnostic', 'preflight', 'erase', 'os_raid', 'burnin'])
export const MAX_REPORT_BYTES = 512 * 1024
export const TOKEN_TTL_MS = 2 * 60 * 60 * 1000
// Keep the earliest checkpoints plus a rolling latest version per binding.
// read() uses the newest sequence, including completion after the cap is reached.
export const MAX_VERSIONS = 256
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SHA = /^[0-9a-f]{64}$/
const PREFIX = '/ipa-reports/v1/'

const sha256 = data => createHash('sha256').update(data).digest('hex')

export function createReportStore({ path, folder = dirname(path), now = () => Date.now(), validate = () => null, onAlert = () => {} }) {
  mkdirSync(folder, { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT OR IGNORE INTO meta VALUES('schema','1');
    CREATE TABLE IF NOT EXISTS report_tokens(token_hash TEXT PRIMARY KEY,node TEXT NOT NULL,run TEXT NOT NULL,kind TEXT NOT NULL,
      issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,UNIQUE(node,run,kind));
    CREATE TABLE IF NOT EXISTS reports(node TEXT NOT NULL,run TEXT NOT NULL,kind TEXT NOT NULL,sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,received_at INTEGER NOT NULL,file TEXT NOT NULL,PRIMARY KEY(node,run,kind));
    CREATE TABLE IF NOT EXISTS report_versions(seq INTEGER PRIMARY KEY AUTOINCREMENT,node TEXT NOT NULL,run TEXT NOT NULL,
      kind TEXT NOT NULL,sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,received_at INTEGER NOT NULL,file TEXT NOT NULL,
      UNIQUE(node,run,kind,sha256));
    INSERT OR IGNORE INTO report_versions(node,run,kind,sha256,bytes,received_at,file)
      SELECT node,run,kind,sha256,bytes,received_at,file FROM reports ORDER BY received_at;
    CREATE TABLE IF NOT EXISTS report_alerts(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,node TEXT NOT NULL,
      run TEXT NOT NULL,kind TEXT NOT NULL,reason TEXT NOT NULL);`)
  const reportDir = join(folder, 'ipa-reports')

  function checkBinding(node, run, kind) {
    if (!SEGMENT.test(node) || !SEGMENT.test(run)) throw new Error('node／run 格式不正確')
    if (!REPORT_KINDS.includes(kind)) throw new Error('不支援的報告種類：' + kind)
  }
  function alert(node, run, kind, reason) {
    db.prepare('INSERT INTO report_alerts(at,node,run,kind,reason) VALUES(?,?,?,?,?)').run(now(), node, run, kind, reason)
    try { onAlert({ node, run, kind, reason }) } catch {}
  }

  return {
    // One token per (node, run, kind). Only its hash is kept; the caller passes the
    // plaintext into clean_steps and must not log it.
    issue({ node, run, kind, ttlMs = TOKEN_TTL_MS }) {
      checkBinding(node, run, kind)
      const token = randomBytes(32).toString('hex'), at = now()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (db.prepare('SELECT 1 FROM report_tokens WHERE node=? AND run=? AND kind=?').get(node, run, kind)) throw new Error('此 node／run／kind 已發過 token，不重發')
        db.prepare('INSERT INTO report_tokens(token_hash,node,run,kind,issued_at,expires_at) VALUES(?,?,?,?,?,?)').run(sha256(token), node, run, kind, at, at + ttlMs)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
      return { token, expiresAt: new Date(at + ttlMs).toISOString() }
    },
    // Run finished or abandoned: later uploads for it get 410.
    revokeRun(node, run) { db.prepare('UPDATE report_tokens SET revoked=1 WHERE node=? AND run=?').run(node, run) },
    accept({ node, run, kind, token, sha, body }) {
      if (!token) return { status: 401, reason: 'missing_token' }
      const row = db.prepare('SELECT * FROM report_tokens WHERE token_hash=?').get(sha256(token))
      if (!row) return { status: 401, reason: 'unknown_token' }
      if (row.node !== node || row.run !== run || row.kind !== kind) { alert(node, run, kind, 'token_binding_mismatch'); return { status: 403, reason: 'token_binding_mismatch' } }
      if (!SHA.test(sha ?? '')) return { status: 400, reason: 'missing_sha256' }
      if (body.length > MAX_REPORT_BYTES) return { status: 413, reason: 'too_large' }
      if (sha256(body) !== sha) return { status: 400, reason: 'sha256_mismatch' }
      // A resend of any stored checkpoint stays idempotent even after expiry/revocation.
      if (db.prepare('SELECT 1 FROM report_versions WHERE node=? AND run=? AND kind=? AND sha256=?').get(node, run, kind, sha))
        return { status: 200, reason: 'duplicate', duplicate: true }
      if (row.revoked) return { status: 410, reason: 'revoked' }
      if (now() >= row.expires_at) return { status: 410, reason: 'expired' }
      let report
      try { report = JSON.parse(body.toString('utf8')) } catch { return { status: 422, reason: 'invalid_json' } }
      if (!report || typeof report !== 'object' || Array.isArray(report)) return { status: 422, reason: 'invalid_json' }
      if (report.node_uuid !== node || report.run_id !== run) { alert(node, run, kind, 'body_binding_mismatch'); return { status: 422, reason: 'body_binding_mismatch' } }
      const invalid = validate(kind, report)
      if (invalid) return { status: 422, reason: 'schema_invalid', detail: String(invalid).slice(0, 200) }
      const binding = [node, run, kind]
      const file = join(reportDir, node, run, kind + '-' + sha.slice(0, 16) + '.json')
      let replaced, count, written = false
      db.exec('BEGIN IMMEDIATE')
      try {
        if (db.prepare('SELECT 1 FROM report_versions WHERE node=? AND run=? AND kind=? AND sha256=?').get(...binding, sha)) {
          db.exec('COMMIT')
          return { status: 200, reason: 'duplicate', duplicate: true }
        }
        count = db.prepare('SELECT COUNT(*) AS n FROM report_versions WHERE node=? AND run=? AND kind=?').get(...binding).n
        if (count >= MAX_VERSIONS) {
          replaced = db.prepare('SELECT seq,file FROM report_versions WHERE node=? AND run=? AND kind=? ORDER BY seq DESC LIMIT 1').get(...binding)
        }
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file + '.tmp', body, { mode: 0o600 })
        renameSync(file + '.tmp', file)
        written = true
        if (replaced) db.prepare('DELETE FROM report_versions WHERE seq=?').run(replaced.seq)
        db.prepare('INSERT INTO report_versions(node,run,kind,sha256,bytes,received_at,file) VALUES(?,?,?,?,?,?,?)').run(...binding, sha, body.length, now(), file)
        if (replaced) db.prepare('INSERT INTO report_alerts(at,node,run,kind,reason) VALUES(?,?,?,?,?)').run(now(), ...binding, 'versions_rolled')
        db.exec('COMMIT')
      } catch (error) {
        try { unlinkSync(written ? file : file + '.tmp') } catch {}
        db.exec('ROLLBACK')
        throw error
      }
      if (replaced) {
        // A concurrent resend may already have reclaimed the displaced file.
        db.exec('BEGIN IMMEDIATE')
        try {
          if (!db.prepare('SELECT 1 FROM report_versions WHERE file=?').get(replaced.file)) {
            try { unlinkSync(replaced.file) } catch {}
          }
        } finally { db.exec('COMMIT') }
        try { onAlert({ node, run, kind, reason: 'versions_rolled' }) } catch {}
        return { status: 201, reason: 'stored_rolled', version: MAX_VERSIONS }
      }
      return { status: 201, reason: 'stored', version: count + 1 }
    },
    read(node, run, kind) {
      const row = db.prepare('SELECT * FROM report_versions WHERE node=? AND run=? AND kind=? ORDER BY seq DESC LIMIT 1').get(node, run, kind)
      if (!row) return null
      const body = readFileSync(row.file)
      if (sha256(body) !== row.sha256) throw new Error('報告檔案與接收時的 sha256 不符')
      return { report: JSON.parse(body.toString('utf8')), sha256: row.sha256, receivedAt: new Date(row.received_at).toISOString(),
        versions: db.prepare('SELECT COUNT(*) AS n FROM report_versions WHERE node=? AND run=? AND kind=?').get(node, run, kind).n }
    },
    alerts(limit = 50) { return db.prepare('SELECT * FROM report_alerts ORDER BY seq DESC LIMIT ?').all(limit) },
    close() { db.close() },
  }
}

const send = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(payload))
}

// Mounted at /ipa-reports/v1/ ahead of login/CSRF: the bearer token is the only credential.
export function handleReportUpload(req, res, store) {
  const path = new URL(req.url, 'http://receiver').pathname
  const parts = path.startsWith(PREFIX) ? path.slice(PREFIX.length).split('/') : []
  if (parts.length !== 3 || !SEGMENT.test(parts[0]) || !SEGMENT.test(parts[1]) || !REPORT_KINDS.includes(parts[2])) return send(res, 404, { error: 'not_found' })
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { error: 'method_not_allowed' }) }
  const [node, run, kind] = parts
  const auth = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')
  if (!auth) return send(res, 401, { error: 'missing_token' })
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_REPORT_BYTES) { req.resume(); return send(res, 413, { error: 'too_large' }) }
  const chunks = []; let size = 0, aborted = false
  req.on('data', chunk => {
    if (aborted) return
    size += chunk.length
    if (size > MAX_REPORT_BYTES) { aborted = true; send(res, 413, { error: 'too_large' }); req.resume(); return }
    chunks.push(chunk)
  })
  req.on('end', () => {
    if (aborted) return
    let result
    try { result = store.accept({ node, run, kind, token: auth[1], sha: String(req.headers['x-aidc-report-sha256'] ?? '').toLowerCase(), body: Buffer.concat(chunks) }) }
    catch { return send(res, 500, { error: 'store_failed' }) }
    send(res, result.status, result.status < 300 ? { ok: true, duplicate: result.duplicate === true } : { error: result.reason })
  })
  req.on('error', () => { aborted = true })
}
