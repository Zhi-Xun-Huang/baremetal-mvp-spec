// Bounded public-resource diagnostic only. No credentials/cookies/login/API
// mutations. TLS verification is bypassed ONLY in this fixed public probe to
// read the self-signed device's headers, never in browser or control traffic.
// The WebSocket check sends an unauthenticated upgrade and closes immediately;
// it only distinguishes "endpoint exists, auth required" from "not found".
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
const allowed = new Set(['192.168.1.244'])
const host = process.argv[2]
if (!allowed.has(host)) throw new Error('BMC host not in the fixed probe allowlist')
function get(path, limit = 6 * 1024 ** 2) {
  if (!/^\/[A-Za-z0-9_.\/-]*$/.test(path)) throw new Error('Unexpected probe resource')
  return new Promise((ok, fail) => {
    const req = https.get({ hostname: host, path, port: 443, rejectUnauthorized: false, headers: { 'User-Agent': 'AIDC-public-embedding-diagnostic', Accept: '*/*' } }, res => {
      const chunks = []; let size = 0
      res.on('data', b => { size += b.length; if (size > limit) { req.destroy(new Error('Resource too large')); return } chunks.push(b) })
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    }); req.setTimeout(15000, () => req.destroy(new Error('Probe timeout'))); req.on('error', fail)
  })
}
function upgrade(path) {
  return new Promise(ok => {
    const req = https.request({ hostname: host, path, port: 443, rejectUnauthorized: false, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'User-Agent': 'AIDC-public-embedding-diagnostic' } })
    req.on('upgrade', (res, socket) => { socket.destroy(); ok({ status: res.statusCode, upgraded: true }) })
    req.on('response', res => { res.resume(); ok({ status: res.statusCode, upgraded: false, wwwAuthenticate: res.headers['www-authenticate'] ?? null }) })
    req.setTimeout(10000, () => { req.destroy(); ok({ error: 'timeout' }) }); req.on('error', e => ok({ error: e.code ?? e.message }))
    req.end()
  })
}
const pick = (h, keys) => Object.fromEntries(keys.filter(k => h[k]).map(k => [k, h[k]]))
const root = await get('/')
const scripts = [...root.body.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map(m => m[1].startsWith('/') ? m[1] : '/' + m[1]).filter(p => /^\/[A-Za-z0-9_.\/-]+\.js$/.test(p)).slice(0, 8)
const bundles = []
for (const path of scripts) {
  try {
    const r = await get(path)
    bundles.push({ path, status: r.status, bytes: Buffer.byteLength(r.body),
      features: { novnc: /novnc|noVNC|RFB\(/.test(r.body), websocket: /WebSocket|websockify/.test(r.body), openbmcWebui: /webui-vue|OpenBMC|openbmc/i.test(r.body) },
      endpointHints: [...new Set([...r.body.matchAll(/["'`](\/[A-Za-z0-9_./-]*(?:kvm|vnc|websockify|vm\/0|console)[A-Za-z0-9_./-]*)["'`]/gi)].map(m => m[1]))].slice(0, 20) })
  } catch (error) { bundles.push({ path, error: error.message }) }
}
let serviceRoot = null
try {
  const r = await get('/redfish/v1', 256 * 1024), j = JSON.parse(r.body)
  serviceRoot = { status: r.status, vendor: j.Vendor ?? null, product: j.Product ?? null, redfishVersion: j.RedfishVersion ?? null, name: j.Name ?? null,
    sessions: j.Links?.Sessions?.['@odata.id'] ?? null, sessionService: j.SessionService?.['@odata.id'] ?? null, oem: Object.keys(j.Oem ?? {}) }
} catch (error) { serviceRoot = { error: error.message } }
const websockets = {}
for (const path of ['/kvm/0', '/vm/0/0', '/console0']) websockets[path] = await upgrade(path)
const title = root.body.match(/<title>([^<]{0,120})<\/title>/i)?.[1] ?? null
const result = { at: new Date().toISOString(), host, status: root.status, title,
  headers: pick(root.headers, ['server', 'content-security-policy', 'x-frame-options', 'strict-transport-security', 'content-type']),
  setCookieAttributes: (root.headers['set-cookie'] ?? []).map(c => c.split(';').slice(1).map(a => a.trim())),
  scripts, bundles, serviceRoot, websockets, authenticated: false, hardwareActionsExecuted: false }
await mkdir('private', { recursive: true })
await writeFile(`private/kvm-endpoint-probe-${host}-${Date.now()}.json`, JSON.stringify(result, null, 2), { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify(result, null, 2))
