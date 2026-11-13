import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { createLanGateway } from '../server/lan.mjs'

function call(port, path, { method = 'GET', host = 'bmaas.example', body } = {}) {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: host } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => ok({ status: res.statusCode, text: Buffer.concat(chunks).toString() }))
    })
    req.on('error', fail); req.end(body)
  })
}

async function setup(t, gatewayOptions = {}) {
  const dist = mkdtempSync(join(tmpdir(), 'gw-dist-'))
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>t</title>')
  const seen = []
  const api = createServer((req, res) => { seen.push({ path: req.url, method: req.method, peer: req.headers['x-demo-gateway-peer'] }); res.writeHead(201); res.end('{}') })
  await new Promise(ok => api.listen(0, '127.0.0.1', ok))
  const gateway = createLanGateway({ folder: dist, addresses: [], port: 0, apiPort: api.address().port, extraHosts: ['bmaas.example'], ...gatewayOptions })
  await new Promise(ok => gateway.listen(0, '127.0.0.1', ok))
  t.after(() => Promise.all([new Promise(ok => gateway.close(ok)), new Promise(ok => api.close(ok))]))
  return { port: gateway.address().port, seen }
}

test('reverse-proxy Host is accepted for the UI and API, other Hosts are refused', async t => {
  const { port, seen } = await setup(t)
  assert.equal((await call(port, '/')).status, 200)
  assert.equal((await call(port, '/demo-api/state')).status, 201)
  assert.equal(seen.at(-1).peer, '127.0.0.1')
  assert.equal((await call(port, '/', { host: 'evil.example' })).status, 403)
  assert.equal((await call(port, '/demo-api/state', { host: 'evil.example' })).status, 403)
})

test('IPA report POSTs reach the API under any Host; other methods do not bypass the Host check', async t => {
  const { port, seen } = await setup(t)
  const r = await call(port, '/ipa-reports/v1/n/r/erase', { method: 'POST', host: '192.168.1.249:8443', body: '{}' })
  assert.equal(r.status, 201)
  assert.deepEqual(seen.at(-1), { path: '/ipa-reports/v1/n/r/erase', method: 'POST', peer: '127.0.0.1' })
  assert.equal((await call(port, '/ipa-reports/v1/n/r/erase', { host: '192.168.1.249:8443' })).status, 403)
  assert.equal(seen.length, 1)
})

function callWith(port, path, headers, method = 'GET') {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: 'bmaas.example', ...headers } }, res => { res.resume(); res.on('end', () => ok(res.statusCode)) })
    req.on('error', fail); req.end(method === 'POST' ? '{}' : undefined)
  })
}

test('enrollment and KVM session are proxied to the API for a trusted HTTPS front end', async t => {
  // Smoke test only: this client is loopback, which the gateway already allows. The
  // non-loopback trust decision is not reachable here; header stripping is tested below.
  const trusted = await setup(t, { trustedProxies: ['127.0.0.1'] })
  assert.equal(await callWith(trusted.port, '/demo-api/onboarding/plan', { 'X-Forwarded-Proto': 'https' }, 'POST'), 201)
  assert.equal(await callWith(trusted.port, '/demo-api/kvm/session', { 'X-Forwarded-Proto': 'https' }, 'POST'), 201)
  assert.equal(trusted.seen.at(-1).path, '/demo-api/kvm/session')
})

test('forwarded headers from a peer outside trustedProxies never reach the API', async t => {
  const seenHeaders = []
  const dist = mkdtempSync(join(tmpdir(), 'gw-dist-'))
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>t</title>')
  const api = createServer((req, res) => { seenHeaders.push(req.headers); res.writeHead(200); res.end('{}') })
  await new Promise(ok => api.listen(0, '127.0.0.1', ok))
  const gateway = createLanGateway({ folder: dist, addresses: [], port: 0, apiPort: api.address().port, extraHosts: ['bmaas.example'], trustedProxies: ['192.0.2.1'] })
  await new Promise(ok => gateway.listen(0, '127.0.0.1', ok))
  t.after(() => Promise.all([new Promise(ok => gateway.close(ok)), new Promise(ok => api.close(ok))]))
  const port = gateway.address().port
  assert.equal(await callWith(port, '/demo-api/state', { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '10.9.9.9', 'X-Forwarded-Host': 'evil' }), 200)
  const h = seenHeaders.at(-1)
  assert.equal(h['x-forwarded-proto'], undefined)
  assert.equal(h['x-forwarded-for'], undefined)
  assert.equal(h['x-forwarded-host'], undefined)
  assert.equal(h['x-demo-gateway-peer'], '127.0.0.1')
})
