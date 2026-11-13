import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { Engine } from './engine.mjs'
import { actors, requireRole, shape, DomainError } from './policy.mjs'
import { crashCases } from './crash-cases.mjs'
import { DeploymentCenter } from './deployments.mjs'
import { RecipeService } from './recipes.mjs'
import { BatchAssets } from './batch-assets.mjs'
import { BatchCenter } from './batches.mjs'
import { assertNotBatchNode } from './batch-policy.mjs'
import { EvidenceCenter } from './evidence.mjs'
import { LifecycleCenter } from './lifecycle.mjs'
import { assertNotLifecycleNode } from './lifecycle-policy.mjs'
export const apiPrefix = '/offline-api/v1'
export function createOfflineServer(engine, { port = 5180, isReady = () => true, isolatedTest = false } = {}) {
  if (isolatedTest && port !== 5193) throw new DomainError('SCHEMA_INVALID')
  const nonce = randomBytes(32).toString('hex')
  const deployments = new DeploymentCenter(engine)
  const lifecycles = new LifecycleCenter(engine)
  const evidence = new EvidenceCenter(engine)
  const recipes = new RecipeService(engine)
  const batchAssets = new BatchAssets(engine), batches = new BatchCenter(engine)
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
        if (path === '/lifecycles') return send(response, 200, lifecycles.list())
        const lifecycle = /^\/lifecycles\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (lifecycle) return send(response, 200, lifecycles.get(lifecycle[1]))
        if (path === '/delivery-evidence') return send(response, 200, evidence.list())
        const evidenceView = /^\/delivery-evidence\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (evidenceView) return send(response, 200, evidence.get(evidenceView[1]))
        if (path === '/batch-assets') return send(response, 200, batchAssets.list())
        if (path === '/batches') return send(response, 200, batches.list())
        const batch = /^\/batches\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (batch) return send(response, 200, batches.get(batch[1]))
        if (path === '/recipes') return send(response, 200, recipes.list())
        const recipeDraft = /^\/recipe-drafts\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (recipeDraft) return send(response, 200, recipes.draftView(recipeDraft[1]))
        const recipeVersion = /^\/recipes\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (recipeVersion) return send(response, 200, recipes.version(recipeVersion[1]))
        if (path === '/deployments') return send(response, 200, deployments.list())
        const deployment = /^\/deployments\/(sim-[a-zA-Z0-9-]+)$/.exec(path)
        if (deployment) return send(response, 200, deployments.get(deployment[1]))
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
      if (path === '/lifecycles') result = lifecycles.create(actor, input, request.headers['idempotency-key'])
      else if (/^\/lifecycles\/sim-[a-zA-Z0-9-]+\/(prepare|approve|run|next-cycle|refresh-inventory)$/.test(path)) {
        const [, , id, action] = path.split('/')
        if (action === 'next-cycle') result = lifecycles.nextCycle(actor, id, input)
        else { shape(input, []); result = action === 'refresh-inventory' ? lifecycles.refreshInventory(actor, id) : lifecycles[action](actor, id) }
      }
      else if (/^\/delivery-evidence\/sim-[a-zA-Z0-9-]+\/(observe|signoff)$/.test(path)) {
        const [, , id, action] = path.split('/')
        result = action === 'observe' ? evidence.observe(actor,id,input,request.headers['idempotency-key']) : evidence.signoff(actor,id,input)
      }
      else if (path === '/batch-assets') result = batchAssets.register(actor, input, request.headers['idempotency-key'])
      else if (path === '/batches') result = batches.create(actor, input, request.headers['idempotency-key'])
      else if (/^\/batches\/sim-[a-zA-Z0-9-]+\/(approve|release|prepare|approve-wave|run|stop|child-action|supersede-wave)$/.test(path)) {
        const [, , id, action] = path.split('/')
        if (action === 'approve') result = batches.approve(actor, id, input)
        else if (action === 'release') result = batches.release(actor, id, input)
        else if (action === 'approve-wave') result = batches.approveWave(actor, id, input)
        else if (action === 'run') result = batches.run(actor, id, input)
        else if (action === 'child-action') result = batches.childAction(actor, id, input)
        else if (action === 'supersede-wave') result = batches.supersedeWave(actor, id, input)
        else { shape(input, []); result = action === 'prepare' ? batches.prepare(actor, id, request.headers['idempotency-key']) : batches.stop(actor, id) }
      }
      else if (path === '/recipe-drafts') result = recipes.draft(actor, input, request.headers['idempotency-key'])
      else if (/^\/recipe-drafts\/sim-[a-zA-Z0-9-]+\/(edit|publish)$/.test(path)) {
        const [, , id, action] = path.split('/')
        result = action === 'edit' ? recipes.edit(actor, id, input) : recipes.publish(actor, id, input)
      }
      else if (/^\/recipes\/sim-[a-zA-Z0-9-]+\/retire$/.test(path)) { shape(input, []); result = recipes.retire(actor, path.split('/')[2]) }
      else if (path === '/deployments') result = deployments.create(actor, input, request.headers['idempotency-key'])
      else if (path === '/notification-sink') result = deployments.notifications.setMode(actor, input)
      else if (/^\/deployments\/sim-[a-zA-Z0-9-]+\/(prepare|approve|run|stop|retry-acceptance|prepare-recovery|approve-recovery|run-recovery|send-alert|reconcile-alert|ack-alert)$/.test(path)) {
        const [, , key, action] = path.split('/')
        if (['send-alert', 'reconcile-alert', 'ack-alert'].includes(action)) result = deployments.alertAction(actor, key, action, input)
        else if (action === 'prepare-recovery') result = deployments.prepareRecovery(actor, key, input)
        else {
          shape(input, [])
          if (action === 'approve-recovery') result = deployments.approveRecovery(actor, key)
          else if (action === 'run-recovery') result = deployments.runRecovery(actor, key)
          else if (action === 'prepare') result = deployments.prepare(actor, key)
          else if (action === 'approve') result = deployments.approve(actor, key)
          else if (action === 'run') result = deployments.run(actor, key)
          else if (action === 'stop') result = deployments.stop(actor, key)
          else result = deployments.prepare(actor, key, true)
        }
      }
      else if (path === '/nodes') result = engine.register(actor, input)
      else if (path === '/crash-lab/runs') result = engine.runCrashExperiment(actor, input)
      else if (/^\/nodes\/sim-[a-zA-Z0-9-]+\/observe$/.test(path)) { shape(input, []); assertNotBatchNode(engine, path.split('/')[2]); assertNotLifecycleNode(engine, path.split('/')[2]); result = engine.observe(actor, path.split('/')[2]) }
      else if (path === '/images') result = engine.addImage(actor, input)
      else if (path === '/template-drafts') result = engine.draft(actor, input)
      else if (path === '/plans') { assertNotBatchNode(engine, input?.node_id); assertNotLifecycleNode(engine, input?.node_id); result = engine.plan(actor, input) }
      else if (path === '/jobs') {
        if (typeof input?.plan_id !== 'string') throw new DomainError('SCHEMA_INVALID')
        assertNotBatchNode(engine, engine.must('plan', input.plan_id).node_id)
        assertNotLifecycleNode(engine, engine.must('plan', input.plan_id).node_id)
        result = engine.submit(actor, input, request.headers['idempotency-key'])
      }
      else {
        const match = /^\/(plans|template-drafts|templates|jobs)\/(sim-[a-zA-Z0-9-]+)\/(approve|edit|publish|retire|advance|stop-after-current-step|reconcile|recovery-plans)$/.exec(path)
        if (!match) throw new DomainError('NOT_FOUND', 404)
        const [, collection, key, action] = match
        if (collection === 'plans') assertNotBatchNode(engine, engine.must('plan', key).node_id)
        if (collection === 'jobs') assertNotBatchNode(engine, engine.must('job', key).node_id)
        if (collection === 'plans') assertNotLifecycleNode(engine, engine.must('plan', key).node_id)
        if (collection === 'jobs') assertNotLifecycleNode(engine, engine.must('job', key).node_id)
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
