import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthStore, verifyPassword } from '../server/auth.mjs'
import { createApi } from '../server/server.mjs'
import { createReportStore } from '../server/ipa_reports.mjs'
import { runAddUser } from '../scripts/add-user.mjs'

function reqHttp(port, method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers,
        },
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

test('add-user CLI creates scrypt hashed user in users.json and never stores plaintext password', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-auth-cli-'))
  const usersFile = join(dir, 'users.json')
  const secretPass = 'Sup3rS3cret!Pass99'
  const created = runAddUser(['node', 'scripts/add-user.mjs', 'operator_1', secretPass, '--users-file', usersFile])
  assert.equal(created.username, 'operator_1')

  const rawText = readFileSync(usersFile, 'utf8')
  assert.ok(!rawText.includes(secretPass), 'users.json must never contain plaintext password')
  const parsed = JSON.parse(rawText)
  assert.equal(parsed.users.operator_1.algorithm, 'scrypt')
  assert.equal(verifyPassword(secretPass, parsed.users.operator_1), true)
  assert.equal(verifyPassword('wrong-password', parsed.users.operator_1), false)
})

test('Auth gate enforces 401 on /demo-api/*, issues HttpOnly SameSite=Strict cookie, enforces CSRF, and rate-limits failed logins', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-auth-api-'))
  const usersFile = join(dir, 'users.json')
  let clock = 1_700_000_000_000
  const auth = new AuthStore({
    usersFile,
    rateLimitMax: 3,
    rateLimitWindowMs: 60_000,
    now: () => clock,
  })
  auth.upsertUser('admin', 'CorrectHorseBattery9!')

  const fakeController = {
    state: () => ({ synthetic: true, machine: { id: 'node-1' } }),
    refresh: async () => ({ refreshed: true }),
  }
  const server = createApi(fakeController, { port: 0, auth })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => new Promise(ok => server.close(ok)))
  const { port } = server.address()

  // 1. Unauthenticated /demo-api/* requests return 401
  const unauthBoot = await reqHttp(port, 'GET', '/demo-api/bootstrap')
  assert.equal(unauthBoot.status, 401)
  const unauthState = await reqHttp(port, 'GET', '/demo-api/state')
  assert.equal(unauthState.status, 401)
  const unauthPost = await reqHttp(
    port,
    'POST',
    '/demo-api/refresh',
    { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5373' },
    '{}'
  )
  assert.equal(unauthPost.status, 401)

  // 2. Wrong password attempts trigger rate limit (429 after 3 failures)
  for (let i = 0; i < 3; i++) {
    const bad = await reqHttp(
      port,
      'POST',
      '/demo-api/auth/login',
      { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5373' },
      JSON.stringify({ username: 'admin', password: 'WrongPassword123!' })
    )
    assert.equal(bad.status, 401)
    assert.ok(!bad.text.includes('WrongPassword123!'))
    assert.ok(!bad.text.includes('CorrectHorseBattery9!'))
  }
  const limited = await reqHttp(
    port,
    'POST',
    '/demo-api/auth/login',
    { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5373' },
    JSON.stringify({ username: 'admin', password: 'CorrectHorseBattery9!' })
  )
  assert.equal(limited.status, 429)

  // Advance clock past rate-limit window
  clock += 61_000

  // 3. Valid login succeeds and sets HttpOnly; SameSite=Strict cookie
  const login = await reqHttp(
    port,
    'POST',
    '/demo-api/auth/login',
    { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5373' },
    JSON.stringify({ username: 'admin', password: 'CorrectHorseBattery9!' })
  )
  assert.equal(login.status, 200)
  assert.equal(login.json.authenticated, true)
  assert.equal(login.json.username, 'admin')
  const setCookie = login.headers['set-cookie']?.[0] || ''
  assert.match(setCookie, /aidc_session=[0-9a-f]{64}/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  const cookiePair = setCookie.split(';')[0]

  // 4. Authenticated bootstrap & state succeed, and POST still requires matching CSRF
  const boot = await reqHttp(port, 'GET', '/demo-api/bootstrap', { Cookie: cookiePair })
  assert.equal(boot.status, 200)
  assert.equal(boot.json.csrf, login.json.csrf)

  const noCsrfRefresh = await reqHttp(
    port,
    'POST',
    '/demo-api/refresh',
    { Cookie: cookiePair, 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5373' },
    '{}'
  )
  assert.equal(noCsrfRefresh.status, 403)

  const okRefresh = await reqHttp(
    port,
    'POST',
    '/demo-api/refresh',
    {
      Cookie: cookiePair,
      'x-demo-csrf': boot.json.csrf,
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5373',
    },
    '{}'
  )
  assert.equal(okRefresh.status, 200)
  assert.equal(okRefresh.json.refreshed, true)
})

test('trustedProxies honors X-Forwarded-* only from trusted peers and /ipa-reports/v1/* bypasses session login', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aidc-proxy-ipa-'))
  const auth = new AuthStore({ usersFile: join(dir, 'users.json'), rateLimitMax: 2 })
  auth.upsertUser('operator', 'OperatorPass123!')

  const reportStore = createReportStore({ path: join(dir, 'reports.sqlite'), folder: dir })
  t.after(() => reportStore.close())

  const fakeController = { state: () => ({ ok: true }) }

  // Server 1: NO trustedProxies -> forged X-Forwarded-Host / X-Forwarded-For are ignored
  const untrustedServer = createApi(fakeController, {
    port: 0,
    auth,
    reportStore,
    hosts: ['portal.aidc.internal'],
    trustedProxies: [],
  })
  await new Promise(ok => untrustedServer.listen(0, '127.0.0.1', ok))
  t.after(() => new Promise(ok => untrustedServer.close(ok)))
  const p1 = untrustedServer.address().port

  // Forged X-Forwarded-Host is ignored, so Host: evil.example is rejected even if X-Forwarded-Host is valid
  const forgedHost = await reqHttp(p1, 'GET', '/demo-api/bootstrap', {
    Host: 'evil.example',
    'X-Forwarded-Host': 'portal.aidc.internal',
  })
  assert.equal(forgedHost.status, 403)

  // /ipa-reports/v1/* works without session login or CSRF when given a valid Bearer report_token
  const node = '11111111-2222-3333-4444-555555555555'
  const run = 'run-20261030-01'
  const issued = reportStore.issue({ node, run, kind: 'inventory' })
  const reportBody = Buffer.from(JSON.stringify({ node_uuid: node, run_id: run, captured_at: '2026-10-30T00:00:00Z' }), 'utf8')
  const sha = createHash('sha256').update(reportBody).digest('hex')

  const uploadRes = await reqHttp(
    p1,
    'POST',
    `/ipa-reports/v1/${node}/${run}/inventory`,
    {
      Authorization: `Bearer ${issued.token}`,
      'X-AIDC-Report-SHA256': sha,
      'Content-Type': 'application/json',
    },
    reportBody
  )
  assert.equal(uploadRes.status, 201)
  assert.equal(uploadRes.json.ok, true)

  // Server 2: WITH 127.0.0.1 in trustedProxies -> honors X-Forwarded-Host and X-Forwarded-Proto=https (sets Secure cookie)
  const trustedServer = createApi(fakeController, {
    port: 0,
    auth,
    hosts: ['portal.aidc.internal'],
    origins: ['https://portal.aidc.internal'],
    trustedProxies: ['127.0.0.1'],
  })
  await new Promise(ok => trustedServer.listen(0, '127.0.0.1', ok))
  t.after(() => new Promise(ok => trustedServer.close(ok)))
  const p2 = trustedServer.address().port

  const proxyLogin = await reqHttp(
    p2,
    'POST',
    '/demo-api/auth/login',
    {
      Host: '127.0.0.1:' + p2,
      'X-Forwarded-Host': 'portal.aidc.internal',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '203.0.113.50',
      Origin: 'https://portal.aidc.internal',
      'Content-Type': 'application/json',
    },
    JSON.stringify({ username: 'operator', password: 'OperatorPass123!' })
  )
  assert.equal(proxyLogin.status, 200)
  assert.match(proxyLogin.headers['set-cookie']?.[0] || '', /Secure/)
})
