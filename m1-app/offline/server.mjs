import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { Engine } from './engine.mjs'
import { actors, requireRole, shape, DomainError } from './policy.mjs'
import { crashCases } from './crash-cases.mjs'
export const apiPrefix = '/offline-api/v1'
export function createOfflineServer(engine, { port = 5180, isReady = () => true, isolatedTest = false } = {}) {
  if (isolatedTest && port !== 5193) throw new DomainError('SCHEMA_INVALID')
  const nonce = randomBytes(32).toString('hex')
  const origins = new Set(['http://127.0.0.1:5173', 'http://127.0.0.1:4173', 'http://127.0.0.1:' + port])
  if (isolatedTest) origins.add('http://127.0.0.1:4183')
  const send = (response, status, data) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    response.end(JSON.stringify(data))
  }
  const server = createServer(async (request, response) => {
    let actor = 'viewer'
    try {
      if (!isReady()) throw new DomainError('SERVER_NOT_READY', 503)
      if (request.headers.host !== '127.0.0.1:' + port) throw new DomainError('LOOPBACK_HOST_REQUIRED', 403)
      const origin = request.headers.origin
      if (origin && !origins.has(origin)) throw new DomainError('ORIGIN_REFUSED', 403)
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new DomainError('ORIGIN_REFUSED', 403)
      const url = new URL(request.url, 'http://127.0.0.1:' + port)
      if (!url.pathname.startsWith(apiPrefix + '/')) throw new DomainError('NOT_FOUND', 404)
      const path = url.pathname.slice(apiPrefix.length)
      if (request.method === 'GET' && path === '/session') return send(response, 200, { mode: 'OFFLINE_SIMULATOR_ONLY', nonce, actors, auth: 'simulation-role-selector-not-SSO' })
      actor = request.headers['x-offline-actor'] ?? 'viewer'
      requireRole(actor, 'viewer', 'operator', 'approver')
      if (request.method === 'GET') {
        if (path === '/crash-lab/cases') return send(response, 200, crashCases)
        if (path === '/crash-lab/runs') return send(response, 200, engine.all('crash_run').slice(-50).reverse())
        if (path === '/dashboard') return send(response, 200, engine.dashboard())
        if (path === '/metrics') {
          const jobs = engine.all('job')
          return send(response, 200, { mode: 'simulation', counts: Object.fromEntries(['queued', 'running', 'reconciling', 'awaiting_operator', 'failed', 'succeeded', 'cancelled', 'blocked'].map(state => [state, jobs.filter(j => j.state === state).length])), alert_delivery: 'local-outbox-only' })
        }
        const node = /^\/nodes\/(sim-[a-zA-Z0-9-]+)\/eligibility$/.exec(path)
        if (node) return send(response, 200, engine.eligibility(node[1]))
        const job = /^\/jobs\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (job) return send(response, 200, engine.details(job[1]))
        throw new DomainError('NOT_FOUND', 404)
      }
      if (request.method !== 'POST') throw new DomainError('METHOD_NOT_ALLOWED', 405)
      if (!origin || !origins.has(origin)) throw new DomainError('ORIGIN_REFUSED', 403)
      const supplied = request.headers['x-offline-nonce']
      if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(nonce) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(nonce))) throw new DomainError('SESSION_REQUIRED', 403)
      if (request.headers['content-type'] !== 'application/json') throw new DomainError('JSON_REQUIRED', 415)
      let text = ''
      for await (const part of request) {
        text += part.toString('utf8')
        if (Buffer.byteLength(text) > 16_384) throw new DomainError('PAYLOAD_TOO_LARGE', 413)
      }
      let input
      try { input = JSON.parse(text) } catch { throw new DomainError('SCHEMA_INVALID', 422) }
      // Bounded JSON parser + strict per-route shapes. No URLs, commands, secrets or real adapters.
      let result
      if (path === '/nodes') result = engine.register(actor, input)
      else if (path === '/crash-lab/runs') result = engine.runCrashExperiment(actor, input)
      else if (/^\/nodes\/sim-[a-zA-Z0-9-]+\/observe$/.test(path)) { shape(input, []); result = engine.observe(actor, path.split('/')[2]) }
      else if (path === '/images') result = engine.addImage(actor, input)
      else if (path === '/template-drafts') result = engine.draft(actor, input)
      else if (path === '/plans') result = engine.plan(actor, input)
      else if (path === '/jobs') result = engine.submit(actor, input, request.headers['idempotency-key'])
      else {
        const match = /^\/(plans|template-drafts|templates|jobs)\/(sim-[a-zA-Z0-9-]+)\/(approve|edit|publish|retire|advance|stop-after-current-step|reconcile|recovery-plans)$/.exec(path)
        if (!match) throw new DomainError('NOT_FOUND', 404)
        const [, collection, key, action] = match
        if (collection === 'plans' && action === 'approve') result = engine.approve(actor, key, input)
        else if (collection === 'template-drafts' && action === 'edit') result = engine.editDraft(actor, key, input)
        else if (collection === 'template-drafts' && action === 'publish') result = engine.publish(actor, key, input)
        else if (collection === 'templates' && action === 'retire') { shape(input, []); result = engine.retire(actor, key) }
        else if (collection === 'jobs' && action === 'advance') { shape(input, []); result = engine.advance(actor, key) }
        else if (collection === 'jobs' && action === 'stop-after-current-step') { shape(input, []); result = engine.stop(actor, key) }
        else if (collection === 'jobs' && action === 'reconcile') { shape(input, []); result = engine.reconcile(actor, key) }
        else if (collection === 'jobs' && action === 'recovery-plans') result = engine.recoverPlan(actor, key, input)
        else throw new DomainError('NOT_FOUND', 404)
      }
      send(response, path === '/jobs' ? 202 : 200, result)
    } catch (error) {
      const expected = error instanceof DomainError
      // Never serialize stacks / payloads / paths. Rejection itself is auditable.
      try { engine.tx(() => engine.audit(actors[actor]?.id ?? 'unknown', 'request_rejected', 'offline-api', expected ? error.code : 'INTERNAL_ERROR')) } catch {}
      send(response, expected ? error.status : 500, { error: expected ? error.code : 'INTERNAL_ERROR', mode: 'simulation-only' })
    }
  })
  server.requestTimeout = 10_000; server.headersTimeout = 10_000
  return server
}
export const defaultDbPath = resolve(dirname(fileURLToPath(import.meta.url)), '../.offline-state/platform.sqlite')
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // No live-host configuration, arbitrary network target or adapter loading path.
  const isolatedTest = process.argv.includes('--isolated-test')
  const port = isolatedTest ? 5193 : 5180
  const dbPath = isolatedTest || process.argv.includes('--test-db') ? ':memory:' : defaultDbPath
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  let engine
  // Reserve the fixed singleton port BEFORE opening/recovering the shared DB.
  // A second invocation must not quarantine an existing process's running records.
  const facade = new Proxy({}, { get(_target, key) { const method = engine?.[key]; return typeof method === 'function' ? method.bind(engine) : method } })
  const server = createOfflineServer(facade, { port, isolatedTest, isReady: () => Boolean(engine) })
  server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? port + ' 已使用；不接管其他服務。' : '離線 API 啟動失敗。'); engine?.close(); process.exitCode = 1 })
  server.listen(port, '127.0.0.1', () => {
    try {
      engine = new Engine(dbPath)
      console.log('Offline API: http://127.0.0.1:' + port + '/offline-api/v1/session · SIMULATOR ONLY')
    } catch {
      console.error('離線資料庫初始化失敗；未派工。')
      server.close(); process.exitCode = 1
    }
  })
  let stopping = false
  const close = () => {
    if (stopping) return
    stopping = true
    server.close(() => { engine?.close(); process.exit(0) })
  }
  process.on('SIGINT', close); process.on('SIGTERM', close)
}
