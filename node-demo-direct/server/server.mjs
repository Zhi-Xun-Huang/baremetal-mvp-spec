import { ImageApprovalError } from './image-approvals.mjs'
import { batchEnabledFromEnv, warnObsoleteFlags } from './batch-settings.mjs'
import http from 'node:http'
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { mkdirSync, openSync, writeFileSync, readFileSync, closeSync, unlinkSync, renameSync, existsSync, fstatSync, readSync, createReadStream, lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Store } from './store.mjs'
import { SshBridge, createBridge } from './bridge.mjs'
import { Controller } from './controller.mjs'
import { Fleet } from './fleet.mjs'
import { appRoot, pilot } from './pilot-config.mjs'
import { createKvmRelay, refuseUpgrade } from './kvm-proxy.mjs'
import { onboardingPeerAllowed } from './lan.mjs'
import { AuthStore, formatSessionCookie } from './auth.mjs'
import { createReportStore, handleReportUpload } from './ipa_reports.mjs'
import { validateBurninReport } from './burnin_schema.mjs'
import { offlineRemovalError, offlineRemovalReasons } from './domain.mjs'


// AIDC_BURNIN_IMAGE_CONFIG points to JSON containing name, version, kernelImageId,
// kernelSha512, initrdImageId, initrdSha512, squashfsPath, squashfsSha256.
// Example values are deployment-owned; never put credentials in this JSON.
const isJsonContentType = value => /^application\/json\s*(;|$)/.test(value ?? '')

export function loadBurninImage(path=process.env.AIDC_BURNIN_IMAGE_CONFIG) {
  if(!path)return null
  const value=JSON.parse(readFileSync(path,'utf8'))
  for(const k of ['name','version','kernelImageId','initrdImageId','squashfsPath'])if(typeof value[k]!=='string'||!value[k])throw new Error('跑測映像設定缺少必要欄位')
  for(const k of ['kernelSha512','initrdSha512'])if(!/^[0-9a-f]{128}$/.test(value[k]))throw new Error('跑測映像 SHA512 格式錯誤')
  if(!/^[0-9a-f]{64}$/.test(value.squashfsSha256))throw new Error('squashfs SHA256 格式錯誤')
  // Optional: where nodes fetch the squashfs. The initramfs only has busybox wget (no TLS), so plain
  // http is expected, e.g. the Ironic conductor's http_url. Omitted → the Demo's own /burnin-images/ path.
  if(value.squashfsUrl!==undefined){
    let u;try{u=new URL(value.squashfsUrl)}catch{throw new Error('squashfsUrl 格式錯誤')}
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||/\s/.test(value.squashfsUrl)
      ||!u.pathname.endsWith('/'+value.squashfsSha256+'.squashfs'))throw new Error('squashfsUrl 必須是 http(s) 並以 /<squashfsSha256>.squashfs 結尾')
  }
  if(value.bootDebug!==undefined&&typeof value.bootDebug!=='boolean')throw new Error('bootDebug 必須是 true／false')
  const keys=['name','version','kernelImageId','kernelSha512','initrdImageId','initrdSha512','squashfsPath','squashfsSha256',
    ...(value.squashfsUrl!==undefined?['squashfsUrl']:[]),...(value.bootDebug!==undefined?['bootDebug']:[])]
  return Object.freeze(Object.fromEntries(keys.map(k=>[k,value[k]])))
}
const squashfsHandlers=new WeakMap()
export function createSquashfsHandler(image) {
  if(image&&squashfsHandlers.has(image))return squashfsHandlers.get(image)
  const handler=buildSquashfsHandler(image)
  if(image)squashfsHandlers.set(image,handler)
  return handler
}
function buildSquashfsHandler(image) {
  // The image is ~2 GB: hash it asynchronously (never on the event loop), once per file identity.
  const verifications=new Map()
  const statStamp=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':')
  const verify=stamp=>{
    if(!verifications.has(stamp)){
      verifications.clear()
      verifications.set(stamp,new Promise(resolve=>{
        const hash=createHash('sha256'),input=createReadStream(image.squashfsPath)
        input.on('data',chunk=>hash.update(chunk));input.on('error',()=>resolve(false))
        input.on('end',()=>{
          let same=false
          try{same=statStamp(lstatSync(image.squashfsPath))===stamp}catch{}
          resolve(same&&hash.digest('hex')===image.squashfsSha256)
        })
      }))
    }
    return verifications.get(stamp)
  }
  if(image){try{const st=lstatSync(image.squashfsPath);if(st.isFile())verify(statStamp(st))}catch{}}
  return async (req,res)=>{
    if(!image||!['GET','HEAD'].includes(req.method)||req.url!=='/burnin-images/'+image.squashfsSha256+'.squashfs'){res.writeHead(404);res.end();return}
    let fd
    try {
      if(lstatSync(image.squashfsPath).isSymbolicLink())throw new Error('invalid')
      fd=openSync(image.squashfsPath,'r');const stat=fstatSync(fd);if(!stat.isFile()||stat.size===0)throw new Error('invalid')
      if(!(await verify(statStamp(stat))))throw new Error('mismatch')
      let start=0,end=stat.size-1,status=200
      if(req.headers.range){const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
        if(!match||(!match[1]&&!match[2]))throw new RangeError()
        start=match[1]?Number(match[1]):Math.max(0,stat.size-Number(match[2]));end=match[1]&&match[2]?Math.min(Number(match[2]),end):end
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=stat.size)throw new RangeError()
        status=206}
      res.writeHead(status,{'Content-Type':'application/octet-stream','Accept-Ranges':'bytes','Content-Length':end-start+1,'X-Content-Type-Options':'nosniff',...(status===206?{'Content-Range':'bytes '+start+'-'+end+'/'+stat.size}:{})})
      if(req.method==='HEAD'){closeSync(fd);res.end();return}
      const stream=createReadStream(image.squashfsPath,{fd,start,end,autoClose:true});fd=undefined
      stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res)
    }catch(error){if(fd!==undefined)closeSync(fd);res.writeHead(error instanceof RangeError?416:404);res.end()}
  }
}
function normalizeIp(address = '') {
  const s = String(address).trim()
  return s.startsWith('::ffff:') ? s.slice(7) : s
}

export function resolveRequestContext(req, trustedProxies = []) {
  const trustedSet = new Set((trustedProxies || []).map(normalizeIp).filter(Boolean))
  const peerIp = normalizeIp(req.socket?.remoteAddress || '')
  const isTrustedProxy = trustedSet.has(peerIp)

  let clientIp = peerIp
  let effectiveHost = req.headers.host ?? ''
  let effectiveProto = 'http'

  if (isTrustedProxy) {
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim()) {
      const chain = xff.split(',').map(part => normalizeIp(part)).filter(Boolean)
      if (chain.length > 0) {
        // Walk backwards through trusted proxies to pick the right-most untrusted client IP.
        clientIp = chain[0]
        for (let i = chain.length - 1; i >= 0; i--) {
          if (!trustedSet.has(chain[i])) {
            clientIp = chain[i]
            break
          }
        }
      }
    }
    const xfh = req.headers['x-forwarded-host']
    if (typeof xfh === 'string' && xfh.trim()) {
      effectiveHost = xfh.split(',')[0].trim()
    }
    const xfp = req.headers['x-forwarded-proto']
    if (typeof xfp === 'string' && xfp.trim()) {
      const proto = xfp.split(',')[0].trim().toLowerCase()
      if (proto === 'https' || proto === 'http') effectiveProto = proto
    }
  }

  return { peerIp, clientIp, effectiveHost, effectiveProto, isTrustedProxy }
}

// KVM target for the selected node: its registered bmcAddress, else the legacy
// bmcUrl origin. verifyCa defaults to strict verification when not recorded.
export function kvmTarget(controller, node) {
  const id = node ?? pilot.nodeUuid, c = controller.controllers ? controller.controllers.get(id) : controller
  const p = c?.profile
  if (!p) throw new Error('找不到指定節點，不會改用其他機器')
  let origin
  try { origin = new URL(p.bmcAddress || p.bmcUrl).origin } catch {}
  if (!origin?.startsWith('https://')) throw new Error('此節點沒有登錄 BMC HTTPS 位址')
  return { nodeUuid: controller.controllers ? id : (p.nodeUuid ?? id), bmcOrigin: origin, verifyCa: p.verifyCa !== false }
}

function sendBatchTemplateError(send, error) {
  if ([400, 404, 409].includes(error.status) && typeof error.code === 'string' && error.code.startsWith('BATCH_TEMPLATE_'))
    return send(error.status, { code: error.code, error: error.message })
  return send(500, { code: 'BATCH_TEMPLATE_UNAVAILABLE', error: '無法處理 ConfigDrive 範本，請重新讀取清單。' })
}

const openstackEndpointPath = '/demo-api/openstack-endpoint'

function openstackEndpointHandler(fleet) {
  const plans = new Map()
  const db = fleet.store?.db
  const issue = (code, message) => ({ ok: false, errors: [{code, message}], warnings: [],
    before: null, after: null, catalog: [], plan: null })
  const unavailable = () => issue('ENDPOINT_CONFIG_UNREADABLE', '無法讀取 OpenStack 連線設定')
  const changed = () => issue('ENDPOINT_PLAN_CHANGED', '連線基準或確認內容已變更，請重新預覽')
  const disabled = () => issue('ENDPOINT_WRITES_DISABLED', '請先啟用操作服務')
  const uncertain = () => issue('ENDPOINT_WRITE_UNCERTAIN', '寫入結果需核對，請重新讀取目前位址')
  const invoke = async (bridge, action, body) => {
    const reply = await bridge.invoke('openstack-endpoint-' + action, body)
    if (!reply?.ok || (action === 'read' ? !reply.view && !reply.result : typeof reply.result?.ok !== 'boolean'))
      throw new Error('Endpoint worker response unavailable')
    return action === 'read' ? reply.view ?? reply.result : reply.result
  }

  return async (action, body, operator) => {
    const bridge = fleet.legacy?.bridge
    if (!bridge || bridge instanceof SshBridge || !db) return unavailable()
    if (action === 'read') {
      try {
        const view = await invoke(bridge, action, {})
        if (view.ok === false) return view
        if (view.previous) {
          const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='openstack_endpoint_audit'").get()
          const audit = exists && db.prepare("SELECT who FROM openstack_endpoint_audit WHERE at=? AND after_url=? AND result='verified' ORDER BY rowid DESC LIMIT 1")
            .get(view.previous.changedAt, view.authUrl)
          view.previous = {...view.previous, operator: audit?.who ?? null}
        }
        if (!fleet.hardwareEnabled && view.canEdit) return {...view, canEdit:false, reason:disabled().errors[0].message}
        return view
      } catch { return unavailable() }
    }

    const now = Date.now()
    for (const [id, plan] of plans) if (plan.deadline <= now) plans.delete(id)
    if (action === 'preview') {
      if (Object.keys(body).length !== 1 || typeof body.host !== 'string')
        return issue('ENDPOINT_HOST_INVALID', '請只輸入 IPv4 位址或內部主機名稱')
      try {
        const result = await invoke(bridge, action, { host: body.host })
        if (!result.ok) return result
        const host = new URL(result.after.authUrl).hostname
        const deadline = Date.now() + 120_000
        const fields = {id:randomBytes(16).toString('hex'), confirmation:'ENDPOINT ' + host,
          expiresAt:new Date(deadline).toISOString()}
        const digest = createHash('sha256').update(JSON.stringify({...fields, operator, before:result.before, after:result.after})).digest('hex')
        const plan = {...fields, digest}
        plans.set(plan.id, {plan, operator, host, deadline, before:result.before, after:result.after})
        return {...result, plan}
      } catch { return unavailable() }
    }

    let saved
    if (action === 'apply') {
      if (Object.keys(body).length !== 3 || !['planId','digest','confirmation'].every(key=>typeof body[key]==='string')) return changed()
      saved = plans.get(body.planId)
      if (!saved) return issue('ENDPOINT_PLAN_EXPIRED', '計畫已過期，請重新預覽')
      if (saved.operator !== operator || saved.plan.digest !== body.digest || saved.plan.confirmation !== body.confirmation) return changed()
    } else if (Object.keys(body).length !== 1 || typeof body.confirmation !== 'string') return changed()
    try {
      fleet.idle()
      if (fleet.deploySubnet?.blocked()) throw new Error('Network work pending')
    } catch {
      return issue('ENDPOINT_BUSY', '仍有執行中或結果未知的工作，請先核對')
    }
    if (!fleet.hardwareEnabled) return disabled()

    fleet.claimed = true
    let auditId, result
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS openstack_endpoint_audit (
        who TEXT NOT NULL, at TEXT NOT NULL, before_url TEXT, after_url TEXT, result TEXT NOT NULL)`)
      auditId = db.prepare("INSERT INTO openstack_endpoint_audit(who,at,before_url,after_url,result) VALUES(?,?,?,?,'pending')")
        .run(operator, new Date().toISOString(), saved?.before.authUrl ?? null, saved?.after.authUrl ?? null).lastInsertRowid
      if (saved) plans.delete(saved.plan.id)
      const request = saved ? {host:saved.host, expectedAuthUrl:saved.before.authUrl, expiresAtMs:saved.deadline}
        : {confirmation:body.confirmation}
      result = await invoke(bridge, action, request)
    } catch {
      result = auditId === undefined ? unavailable() : uncertain()
    } finally {
      try {
        if (auditId !== undefined)
          db.prepare('UPDATE openstack_endpoint_audit SET at=COALESCE(?,at),before_url=COALESCE(?,before_url),after_url=COALESCE(?,after_url),result=? WHERE rowid=?')
            .run(result.changedAt ?? null, result.before?.authUrl ?? null, result.after?.authUrl ?? null,
              result.ok ? 'verified' : result.errors[0]?.code ?? 'ENDPOINT_WRITE_UNCERTAIN', auditId)
      } catch { result = uncertain() }
      fleet.claimed = false
    }
    return result
  }
}

export function createApi(controller, {
  port = 5380,
  origins = ['http://127.0.0.1:5373', 'http://127.0.0.1:4273', 'http://localhost:5373'],
  hosts = [],
  lanHosts = [],
  trustedProxies = [],
  auth = null,
  batchEnabled,
  reportStore = null,
  burninImage = controller?.burninImage ?? controller?.legacy?.burninImage ?? null,
  kvm = createKvmRelay(),
} = {}) {
  const csrf = randomBytes(32).toString('hex')
  const allowedHosts = new Set([
    ...(port ? [`127.0.0.1:${port}`, `localhost:${port}`] : []),
    '127.0.0.1:5373',
    'localhost:5373',
    '127.0.0.1:4273',
    ...lanHosts.map(ip => ip + ':5373'),
    ...hosts,
  ])
  const allowedOrigins = [...origins, ...lanHosts.map(ip => 'http://' + ip + ':5373')]
  const authStore = auth === true ? new AuthStore() : (auth || null)
  const activeReportStore = reportStore || controller?.reportStore || controller?.legacy?.reportStore || null
  const serveSquashfs=createSquashfsHandler(burninImage)
  const endpoint = openstackEndpointHandler(controller)

  const server = http.createServer(async (req, res) => {
    const actualPort = server.address()?.port
    if (actualPort) {
      allowedHosts.add(`127.0.0.1:${actualPort}`)
      allowedHosts.add(`localhost:${actualPort}`)
    }
    const send = (status, value, extraHeaders = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...extraHeaders,
      })
      res.end(JSON.stringify(value))
    }

    const path = req.url?.split('?')[0]
    const endpointRoute = [openstackEndpointPath, openstackEndpointPath+'/preview', openstackEndpointPath+'/restore'].includes(path)
    if(path?.startsWith('/burnin-images/'))return serveSquashfs(req,res)

    // /ipa-reports/v1/* is mounted ahead of Host/Origin/Login/CSRF:
    // IPA authenticates exclusively via its per-(node, run, kind) Bearer report_token.
    if (path?.startsWith('/ipa-reports/v1/')) {
      if (!activeReportStore) return send(404, { error: 'not_found' })
      return handleReportUpload(req, res, activeReportStore)
    }

    const ctx = resolveRequestContext(req, trustedProxies)
    if (!allowedHosts.has(ctx.effectiveHost) || (req.headers.origin && !allowedOrigins.includes(req.headers.origin))) {
      return send(403, { error: '不允許的 Host／Origin' })
    }

    // Authentication endpoints when authStore is enabled
    if (authStore && (path === '/demo-api/auth/login' || path === '/demo-api/login')) {
      if (req.method !== 'POST') return send(405, { error: '只允許 POST 登入' })
      if (!isJsonContentType(req.headers['content-type'])) return send(415, { error: '只接受 JSON' })
      const chunks = []; let size = 0, tooLarge = false
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) { tooLarge = true; break }
        chunks.push(chunk)
      }
      if (tooLarge) return send(413, { error: '輸入超出界限' })
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return send(400, { error: '輸入必須是有效 JSON' }) }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: '輸入必須是物件' })
      const loginRes = authStore.authenticate(body.username, body.password, ctx.clientIp)
      if (!loginRes.ok) {
        return send(loginRes.status, { error: loginRes.error })
      }
      const cookie = formatSessionCookie(loginRes.token, {
        maxAgeSeconds: loginRes.maxAgeSeconds,
        secure: ctx.effectiveProto === 'https',
      })
      return send(200, { authenticated: true, username: loginRes.username, csrf: loginRes.csrf }, { 'Set-Cookie': cookie })
    }

    if (authStore && (path === '/demo-api/auth/logout' || path === '/demo-api/logout')) {
      if (req.method !== 'POST') return send(405, { error: '只允許 POST 登出' })
      authStore.revokeRequestSession(req)
      const clearCookie = formatSessionCookie('', { maxAgeSeconds: 0, secure: ctx.effectiveProto === 'https' })
      return send(200, { authenticated: false }, { 'Set-Cookie': clearCookie })
    }

    // Session authentication gate for all /demo-api/* endpoints when authStore is configured
    let activeCsrf = csrf
    let sessionUser = null
    if (authStore) {
      const session = authStore.getSessionFromRequest(req)
      if (!session) {
        return send(401, { error: '請先登入平台', authenticated: false })
      }
      activeCsrf = session.csrf
      sessionUser = session.username
    }

    if (endpointRoute) {
      if (!authStore) return send(401, {error:'請先登入平台'})
      const supplied = req.headers['x-demo-csrf']
      if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(activeCsrf)
          || !timingSafeEqual(Buffer.from(supplied), Buffer.from(activeCsrf))) return send(403, {error:'缺少本機操作憑證'})
      if (req.method === 'GET' && path === openstackEndpointPath) {
        const result = await endpoint('read', {}, sessionUser)
        return send(result.ok === false ? 409 : 200, result)
      }
      if (req.method !== 'POST') return send(405, {error:'端點不支援此方法'})
    }

    if (req.method === 'GET' && path === '/demo-api/auth/session') {
      return send(200, { authenticated: true, username: sessionUser, csrf: activeCsrf })
    }

    const isBatchPreflight = path === '/demo-api/batch-deploy/preflight'
    const isBatchPlan = path === '/demo-api/batch-deploy/plans'
    const isInspectPreflight = path === '/demo-api/batch/inspect/preflight'
    const isInspectPlan = path === '/demo-api/batch/inspect/plans'
    const isInspect = isInspectPreflight || isInspectPlan
    const isReadyPreflight = path === '/demo-api/batch/ready/preflight'
    const isReadyPlan = path === '/demo-api/batch/ready/plans'
    const isReady = isReadyPreflight || isReadyPlan
    const isPreparePreflight = path === '/demo-api/batch/prepare/preflight'
    const isPreparePlan = path === '/demo-api/batch/prepare/plans'
    const isPrepare = isPreparePreflight || isPreparePlan
    const isErasePreflight = path === '/demo-api/batch/erase/preflight'
    const isErasePlan = path === '/demo-api/batch/erase/plans'
    const isErase = isErasePreflight || isErasePlan
    const isIpPreflight = path === '/demo-api/batch/ip/preflight'
    const isIpPlan = path === '/demo-api/batch/ip/plans'
    const isIp = isIpPreflight || isIpPlan
    const isRecyclePreflight = path === '/demo-api/batch/recycle/preflight'
    const isRecyclePlan = path === '/demo-api/batch/recycle/plans'
    const isRecycle = isRecyclePreflight || isRecyclePlan
    const isAcceptCheck = path === '/demo-api/batch/accept/preflight'
    const isCycleCheck = path === '/demo-api/batch/cycle/preflight'
    const isBatchAccept = isAcceptCheck || path === '/demo-api/batch/accept'
    const isBatchCycle = isCycleCheck || path === '/demo-api/batch/cycle'
    const isBatchLocal = isBatchAccept || isBatchCycle
    const approvalMethod = ({
      '/demo-api/batch/approve/preflight': 'batchApprovePreflight',
      '/demo-api/batch/approve/plans': 'batchApprovePlan',
      '/demo-api/batch/approve': 'batchApproveExecute',
    })[path]
    const autoRoute = /^\/demo-api\/batch\/auto-deploy\/(preflight|plans|execute|[0-9a-fA-F-]{36})(\/cancel)?$/.exec(path ?? '')
    const isPreflight = isBatchPreflight || isInspectPreflight || isReadyPreflight || isPreparePreflight || isErasePreflight || isIpPreflight || isRecyclePreflight
    const isPlan = isBatchPlan || isInspectPlan || isReadyPlan || isPreparePlan || isErasePlan || isIpPlan || isRecyclePlan
    const isBatchConfirm = path === '/demo-api/batch-deploy/execute'
    const batchQuery = /^\/demo-api\/batch-deploy\/batches\/([0-9a-f-]{36})$/.exec(path ?? '')
    const batchCancel = /^\/demo-api\/batch-deploy\/batches\/([0-9a-f-]{36})\/cancel$/.exec(path ?? '')
    const batchRecovery = /^\/demo-api\/batch-deploy\/batches\/([0-9a-f-]{36})\/(reconcile|close)$/.exec(path ?? '')
    const isBatchList = path === '/demo-api/batch-deploy/batches'
    const templateRoute = /^\/demo-api\/batch-deploy\/templates(?:\/([0-9a-f-]{36})(?:\/(rename|update|delete))?)?$/.exec(path ?? '')
    const isBatch = isPreflight || isPlan || isBatchConfirm || isBatchList || isBatchLocal || Boolean(approvalMethod || templateRoute || autoRoute || batchQuery || batchCancel || batchRecovery)
    if (isBatch && !(batchEnabled ?? controller.batchEnabled ?? batchEnabledFromEnv())) return send(404, { error: '批次服務未啟用' })
    if (templateRoute && typeof controller.batchConfigDriveTemplates !== 'function')
      return send(404, { error: '批次 ConfigDrive 範本服務未啟用。' })
    if (autoRoute && typeof controller.batchAutoDeploy !== 'function')
      return send(404, { error: '全自動批次部署尚未啟用' })
    if (path?.startsWith('/demo-api/batch/') && !isInspect && !isReady && !isPrepare && !isErase && !isIp && !isRecycle && !isBatchLocal && !approvalMethod && !autoRoute) return send(404, { error: '不存在的批次動作' })
    const imageRevoke=/^\/demo-api\/images\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/revoke$/.exec(path)
    const imageRoute=path==='/demo-api/images/glance'||path==='/demo-api/images/approve'||Boolean(imageRevoke)
    const subnetPath='/demo-api/network/deploy-subnet'
    const deletePort=/^\/demo-api\/network\/deploy-subnet\/ports\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/delete$/i.exec(path)
    const deleteSubnet=/^\/demo-api\/network\/deploy-subnet\/subnets\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/delete$/i.exec(path)
    const pinSubnet=path===subnetPath+'/pins' || path===subnetPath+'/pins/preview'
    const subnetRoute=!!deletePort || !!deleteSubnet || pinSubnet ||
      [subnetPath,subnetPath+'/pools',subnetPath+'/pools/preview',subnetPath+'/subnets',subnetPath+'/subnets/preview'].includes(path)
    if (subnetRoute && !controller.deploySubnet) return send(404,{error:'部署子網服務無法使用'})
    if (req.method==='GET' && path===subnetPath) {
      let query
      try { query=new URL(req.url,'http://localhost').searchParams } catch { return send(400,{error:'查詢參數無效'}) }
      const subnetId=query.get('subnetId')
      if ([...query.keys()].some(k=>k!=='subnetId') || query.getAll('subnetId').length>1 ||
          (subnetId!==null && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(subnetId)))
        return send(400,{error:'子網識別碼格式不符'})
      try { return send(200,await controller.deploySubnet.invoke('read',{...(subnetId?{subnetId}:{})})) }
      catch { return send(502,{error:'無法讀取部署子網'}) }
    }
    const imageError=error=>send(error instanceof ImageApprovalError?error.status:500,
      {error:error instanceof ImageApprovalError?error.message:'映像核准服務無法完成操作'})
    if (imageRoute && !controller.imageApprovals) return send(404,{error:'映像核准服務無法使用'})
    if (req.method==='GET' && path==='/demo-api/images/glance') {
      try { return send(200,await controller.imageApprovals.list(activeCsrf)) } catch(error) { return imageError(error) }
    }
    const offlineRoute = /^\/demo-api\/offline-removal\/(eligibility|plans|execute|reconcile|resolve)$/.exec(path ?? '')
    let target
    if (!isBatch && !imageRoute && !subnetRoute && !endpointRoute && !offlineRoute) {
      try { target = controller.forNode ? controller.forNode(req.headers['x-demo-node']) : controller }
      catch { return send(409, { error: '找不到指定節點，不會改用其他機器' }) }
    }
    if (req.method === 'GET' && isBatchList) {
      // An unexpected read error must not reject this handler or reach the operator verbatim.
      try { return send(200, controller.batchList?.() ?? { batches: [], defaultTemplate: '' }) }
      catch { return send(500, { error: '無法取得批次狀態' }) }
    }
    if (req.method === 'GET' && templateRoute && !templateRoute[2]) {
      try {
        const templates = controller.batchConfigDriveTemplates(), id = templateRoute[1]
        return send(200, id ? templates.read(id) : templates.list())
      } catch (error) {
        return sendBatchTemplateError(send, error)
      }
    }
    if (req.method === 'GET' && batchQuery) {
      try {
        const batch = controller.batchGet?.(batchQuery[1])
        return batch ? send(200, batch) : send(404, { error: '找不到指定批次' })
      } catch { return send(404, { error: '找不到指定批次' }) }
    }
    if (req.method === 'GET' && autoRoute && !autoRoute[2] && autoRoute[1].length === 36) {
      try { return send(200, controller.batchAutoDeploy().get(autoRoute[1])) }
      catch { return send(404, { error: '找不到指定全自動批次' }) }
    }
    if (req.method === 'GET' && path === '/demo-api/bootstrap') return send(200, { csrf: activeCsrf, ...(sessionUser ? { username: sessionUser } : {}), state: target.state() })
    if (req.method === 'GET' && path === '/demo-api/state') return send(200, target.state())
    // The public gateway forwards only /demo-api/*; /api/ is kept for older links.
    if(req.method==='GET' && /^\/(?:demo-)?api\/burnin\/[0-9a-f-]{36}\/report$/.test(path??'')){
      // Fleet's public action facade deliberately has no raw report method.
      // A plain download link carries no X-Demo-Node header, so the report may belong to
      // another node than the default one. Job IDs are UUIDs: look in the named node
      // first, then in every node, and serve the first match.
      const jobId=path.split('/').at(-2)
      const named=controller.controllers?.get(req.headers['x-demo-node']??controller.defaultNode?.())??target
      const owners=[named,...(controller.controllers?.values?.()??[]),controller.legacy].filter((c,i,a)=>c&&a.indexOf(c)===i)
      let r=null
      for(const owner of owners){ try{ r=owner.burninReport?.(jobId)??null }catch{ r=null } if(r)break }
      return r?send(200,r,{'Content-Disposition':'attachment; filename=burnin-report.json'}):send(404,{error:'not_found'})
    }
    if (req.method !== 'POST') return send(404, { error: '不存在的唯讀端點' })
    const supplied = req.headers['x-demo-csrf']
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(activeCsrf) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(activeCsrf))) return send(403, { error: '缺少本機操作憑證' })
    if (!isJsonContentType(req.headers['content-type'])) return send(415, { error: '只接受 JSON' })
    const chunks = []; let size = 0, tooLarge = false
    try {
      const limit = templateRoute ? 2 * 1024 * 1024 :
        path === '/demo-api/configdrive/save' || isPlan || autoRoute ? 1024 * 1024 : 12_000
      for await (const chunk of req) { size += chunk.length; if (size > limit) { tooLarge = true; break } chunks.push(chunk) }
      if (tooLarge) return send(413, { error: '輸入超出界限' })
      let value
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
      catch { if (offlineRoute || imageRoute || isPlan || isInspect || isReady || isPrepare || isErase || isIp || isRecycle || isBatchLocal || approvalMethod || autoRoute || isBatchConfirm || batchCancel || batchRecovery || templateRoute) return send(400, { error: '輸入必須是有效 JSON' }); throw new Error('輸入必須是有效 JSON') }
      if (!value || Array.isArray(value) || typeof value !== 'object') return send(400, { error: '輸入必須是物件' })
      if (offlineRoute) {
        if (typeof controller.offlineRemoval !== 'function') throw offlineRemovalError('OFFLINE_REMOVAL_DISABLED')
        const operation=offlineRoute[1]
        const result=await controller.offlineRemoval(req.headers['x-demo-node'] ?? controller.defaultNode(),operation,value)
        return send(operation==='execute'?202:200,result)
      }
      if (endpointRoute) {
        const action = path === openstackEndpointPath ? 'apply' : path.split('/').at(-1)
        const result = await endpoint(action, value, sessionUser)
        return send(action === 'preview' || result.ok ? 200 : 409, result)
      }
      if (subnetRoute) {
        if (deletePort) {
          const result=await controller.deploySubnet.deletePort(deletePort[1],value,sessionUser??'local')
          return send(result.ok?200:409,result)
        }
        if (deleteSubnet) {
          const result=await controller.deploySubnet.deleteSubnet(deleteSubnet[1],value,sessionUser??'local')
          return send(result.ok?200:409,result)
        }
        if (path===subnetPath) return send(405,{error:'此端點只支援讀取'})
        if (path===subnetPath+'/subnets' || path===subnetPath+'/subnets/preview') {
          const write=path===subnetPath+'/subnets'
          const result=await controller.deploySubnet.createSubnet(value,sessionUser??'local',write)
          return send(!write?200:result.ok?201:409,result)
        }
        const write=path===subnetPath+'/pools' || path===subnetPath+'/pins'
        const result=await controller.deploySubnet.check(value,sessionUser??'local',write,pinSubnet)
        return send(write && !result.ok?409:200,result)
      }
      if (path==='/demo-api/images/approve') return send(200,await controller.imageApprovals.approve(value,sessionUser??'local',activeCsrf))
      if (imageRevoke) {
        if (Object.keys(value).length) return send(400,{error:'撤銷請求須為空物件'})
        return send(200,controller.imageApprovals.revoke(imageRevoke[1]))
      }
      if (templateRoute) {
        const [, id, operation] = templateRoute
        if (id && !operation) return send(404, { error: '不存在的範本操作。' })
        return send(id ? 200 : 201, controller.batchConfigDriveTemplates().mutate(operation ?? 'create', id, value))
      }
      if (approvalMethod) {
        if (typeof controller[approvalMethod] !== 'function') return send(404, { error: '批次磁碟核定尚未啟用' })
        return send(200, controller[approvalMethod](value, sessionUser ?? 'local'))
      }
      if (isBatchLocal) {
        const method = isAcceptCheck || isCycleCheck ? 'batchLocalPreflight' : 'batchLocalExecute'
        if (typeof controller[method] !== 'function') return send(404, { error: '本機批次服務未啟用' })
        return send(200, await controller[method](value, isBatchAccept ? 'accept' : 'cycle'))
      }
      if (autoRoute) {
        const [, operation, cancel] = autoRoute
        const chain = controller.batchAutoDeploy(), operator = sessionUser ?? 'local'
        if (cancel && operation.length === 36) return send(200, chain.cancel(operation, value))
        if (!cancel && operation === 'preflight') return send(200, await chain.preflight(value))
        if (!cancel && operation === 'plans') return send(200, await chain.plan(value, operator))
        if (!cancel && operation === 'execute') return send(202, await chain.confirm(value, operator))
        return send(404, { error: '不存在的操作' })
      }
      if (isPreflight) {
        if (typeof controller.batchPreflight !== 'function') return send(404, { error: '批次預檢服務未啟用' })
        if (isIpPreflight) {
          await controller.batchRefresh?.(Array.isArray(value.members) ? value.members.map(member => member?.nodeUuid) : value.nodeUuids)
          return send(200, await controller.batchPreflight(value, 'ip'))
        }
        await controller.batchRefresh?.(value.nodeUuids,isBatchPreflight ? value.imageId : undefined)
        if (isRecyclePreflight) return send(200, controller.batchPreflight(value, 'recycle'))
        return send(200, isInspectPreflight ? controller.batchPreflight(value, 'inspect') : isReadyPreflight ? controller.batchPreflight(value, 'ready') : isPreparePreflight ? controller.batchPreflight(value, 'prepare') : isErasePreflight ? controller.batchPreflight(value, 'erase') : controller.batchPreflight(value))
      }
      if (batchCancel) {
        if (typeof controller.batchCancel !== 'function') return send(404, { error: '批次服務未啟用' })
        return send(200, controller.batchCancel(batchCancel[1], value))
      }
      if (batchRecovery) {
        const method = batchRecovery[2] === 'reconcile' ? 'batchReconcile' : 'batchClose'
        if (typeof controller[method] !== 'function') return send(404, { error: '批次核對服務未啟用' })
        const result = await controller[method](batchRecovery[1], value)
        return send(200, ['batch_erase', 'batch_ip'].includes(result?.action) ? (controller.batchStatusView?.(result) ?? result) : result)
      }
      if (isPlan || isBatchConfirm) {
        const method = isPlan ? 'batchPlan' : 'batchConfirm'
        if (typeof controller[method] !== 'function') return send(404, { error: '批次計畫服務未啟用' })
        if (isPlan) await controller.batchRefresh?.(Array.isArray(value.members) ? value.members.map(member => member?.nodeUuid) : [],isBatchPlan ? value.imageId : undefined)
        else await controller.batchBeforeConfirm?.(value)
        return send(isPlan ? 200 : 202, await controller[method](value, sessionUser ?? 'local', isPlan ? {
          ...(isRecyclePlan ? { action: 'recycle' } : isInspectPlan ? { action: 'inspect' } : isReadyPlan ? { action: 'ready' } : isPreparePlan ? { action: 'prepare' } : isErasePlan ? { action: 'erase' } : isIpPlan ? { action: 'ip' } : {}),
        } : undefined))
      }
      if (['/demo-api/kvm/session','/demo-api/kvm/resume','/demo-api/kvm/status','/demo-api/kvm/logout'].includes(path)) {
        // A resume ticket grants the same access as entering credentials.
        const gatewayPeer = req.headers['x-demo-gateway-peer']
        const isHttpsProxy = ctx.isTrustedProxy && ctx.effectiveProto === 'https'
        if (!isHttpsProxy && (!onboardingPeerAllowed(req.socket.remoteAddress) || (gatewayPeer !== undefined && !onboardingPeerAllowed(String(gatewayPeer))) || !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? ''))) {
          return send(403, { error: '請在 Demo 主機用 localhost 開啟 KVM，不能透過未加密 LAN HTTP 傳送 BMC 帳密' })
        }
        const binding = { ...kvmTarget(controller, req.headers['x-demo-node']), operator: sessionUser }
        if (path !== '/demo-api/kvm/session') {
          if (Object.keys(value).length) return send(400, { error: 'KVM 工作階段請求格式無效' })
          if (path === '/demo-api/kvm/status') return send(200, kvm.sessionStatus(binding))
          if (path === '/demo-api/kvm/logout') {
            await kvm.logout(binding)
            return send(200, { loggedOut: true })
          }
          try { return send(200, await kvm.resumeSession(binding)) }
          catch (error) {
            if (error?.code === 'KVM_LOGIN_REQUIRED') return send(409, { code: error.code, error: error.message })
            throw error
          }
        }
        if (Object.keys(value).some(k => !['username', 'password'].includes(k))) throw new Error('KVM 只接受 BMC 帳號與密碼')
        const { username, password } = value
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || username.length > 128 || password.length > 128) throw new Error('請輸入 BMC 帳號與密碼（各 128 字元內）')
        return send(200, await kvm.createSession({ ...binding, username, password }))
      }
      if (path === '/demo-api/kvm/close') {
        if (Object.keys(value).some(k => k !== 'ticket') || typeof value.ticket !== 'string' || !/^[0-9a-f]{64}$/.test(value.ticket)) throw new Error('KVM 票證格式無效')
        void kvm.close(value.ticket, sessionUser)
        return send(200, { closed: true })
      }
      if (path?.startsWith('/demo-api/onboarding/')) {
        if (!controller.planEnrollment) throw new Error('入庫服務尚未啟用')
        // Existing LAN HTTP is acceptable for a trusted lab display, but never
        // for transmitting a BMC password unless behind a trusted HTTPS reverse proxy.
        const isHttpsProxy = ctx.isTrustedProxy && ctx.effectiveProto === 'https'
        if (!isHttpsProxy && !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) {
          return send(403, { error: '請在 Demo 主機用 localhost 入庫，不能透過未加密 LAN HTTP 傳送 BMC 帳密' })
        }
        if (path === '/demo-api/onboarding/prepare') return send(200, controller.planEnrollment(value))
        if (path === '/demo-api/onboarding/execute') return send(200, await controller.executeEnrollment(value))
        if (path === '/demo-api/onboarding/resolve') { if (Object.keys(value).some(k => k !== 'operationId')) throw new Error('查詢欄位不符'); return send(200, await controller.resolveEnrollment(value.operationId)) }
        const selected = req.headers['x-demo-node']
        if (path === '/demo-api/onboarding/registration/read') { if (Object.keys(value).length) throw new Error('不接受任意目標'); return send(200, await controller.readRegistration(selected)) }
        if (path === '/demo-api/onboarding/registration/prepare') return send(200, await controller.prepareRegistrationEdit(selected, value))
        if (path === '/demo-api/onboarding/registration/execute') return send(200, await controller.executeRegistrationEdit(selected, value))
        if (path === '/demo-api/onboarding/registration/resolve') { if (Object.keys(value).length) throw new Error('不接受任意目標'); return send(200, await controller.resolveRegistrationEdit(selected)) }
        if (path === '/demo-api/onboarding/machine/prepare') { if (Object.keys(value).length) throw new Error('不接受任意目標'); return send(200, await controller.prepareNodeRemoval(selected)) }
        if (path === '/demo-api/onboarding/machine/execute') {
          const p = controller.store.get('oldRemovalPlan:' + value.planId)
          if (!p?.selectedRemoval || p.nodeUuid !== selected) throw new Error('刪除目標與選取機器不符')
          return send(200, await controller.removeOldRecord(value))
        }
        if (path === '/demo-api/onboarding/machine/resolve') return send(200, await controller.resolveOldRemoval(value))
        if (path === '/demo-api/onboarding/old/prepare') { if (Object.keys(value).length) throw new Error('不接受任意舊節點'); return send(200, await controller.prepareOldRemoval()) }
        if (path === '/demo-api/onboarding/old/execute') return send(200, await controller.removeOldRecord(value))
        if (path === '/demo-api/onboarding/old/resolve') return send(200, await controller.resolveOldRemoval(value))
      }
      if (path?.startsWith('/demo-api/storage-approval/')) {
        if (!controller.prepareStorageApproval) throw new Error('磁碟核定服務尚未啟用')
        const selected = req.headers['x-demo-node']
        if (path === '/demo-api/storage-approval/prepare') { if (Object.keys(value).length) throw new Error('不接受任意目標或磁碟'); return send(200, controller.prepareStorageApproval(selected)) }
        if (path === '/demo-api/storage-approval/execute') return send(200, controller.executeStorageApproval(selected, value))
        if (path === '/demo-api/storage-approval/revoke') { if (Object.keys(value).length) throw new Error('不接受任意目標'); return send(200, controller.revokeStorageApproval(selected)) }
      }
      if (path === '/demo-api/refresh') return send(200, await target.refresh())
      if (path === '/demo-api/configdrive/read') {
        if (Object.keys(value).some(k => k !== 'versionId') || (value.versionId !== undefined && typeof value.versionId !== 'string')) throw new Error('不接受任意 ConfigDrive 路徑或目標')
        return send(200, await target.readConfigDrive(value))
      }
      if (path === '/demo-api/configdrive/activate') return send(200, await target.activateConfigDrive(value))
      if (path === '/demo-api/configdrive/rename') return send(200, await target.renameConfigDrive(value))
      if (path === '/demo-api/configdrive/delete') return send(200, await target.deleteConfigDrive(value))
      if (path === '/demo-api/configdrive/save') return send(200, await target.saveConfigDrive(value))
      if (path === '/demo-api/images') {
        if (Object.keys(value).length) throw new Error('映像清單不接受任意篩選或命令')
        return send(200, await target.refreshImages())
      }
      if (path === '/demo-api/plans') {
        if (['hold_start','hold_restore'].includes(value.action)) return send(404, { error: '請從跑測入口操作' })
        if (Object.keys(value).some(k => !['action', 'imageId', 'storageMode', 'storageTarget','level'].includes(k))) throw new Error('不接受任意目標或命令')
        return send(200, await target.prepare(value.action, value.imageId, value.storageMode, value.storageTarget,value.level))
      }
      if (path === '/demo-api/execute') {
        const action = typeof value.planId !== 'string' ? undefined
          : target.planAction ? target.planAction(value.planId) : target.store?.getPlan?.(value.planId)?.action
        if (['hold_start','hold_restore'].includes(action)) return send(404, { error: '請從跑測入口操作' })
        if (Object.keys(value).some(k => !['planId', 'confirmation', 'exclusiveWindow', 'overwriteDisks', 'idempotencyKey', 'forceOffFallback',
          ...(action==='hold_release'?['releaseAcknowledged']:['burnin','burnin_finish'].includes(action)?['customerDowntime','powerOnAfter']:[])].includes(k))) throw new Error('不接受任意目標或命令')
        return send(202, await target.execute(value))
      }
      if (path === '/demo-api/power') {
        if (typeof target.power !== 'function') throw new Error('目前沒有可操作電源的機器')
        return send(202, await target.power(value))
      }
      if (path === '/demo-api/asset') return send(200, await target.saveAsset(value))
      if (path === '/demo-api/cycles') return send(200, await target.startCycle(value))
      if (path === '/demo-api/acceptance') return send(200, await target.accept(value))
      return send(404, { error: '不存在的操作' })
    } catch (error) {
      if (imageRoute) return imageError(error)
      if (endpointRoute) return send(400,{error:'OpenStack 連線設定請求無法完成'})
      if (subnetRoute) return send(400,{error:'部署子網請求無法完成'})
      if (templateRoute) return sendBatchTemplateError(send, error)
      if (offlineRoute) {
        const known=Object.hasOwn(offlineRemovalReasons,error.code)
        return send(known ? error.status : 409,{code:known ? error.code : 'OFFLINE_STATE_UNAVAILABLE',
          error:known ? error.message : offlineRemovalReasons.OFFLINE_STATE_UNAVAILABLE})
      }
      if (error.code==='OFFLINE_REMOVAL_UNRESOLVED') return send(409,{code:error.code,error:error.message})
      const publicBatchError = error.status >= 400 && error.status < 500
      if (autoRoute) return send(publicBatchError ? error.status : 500, {
        code: publicBatchError ? error.code : 'BATCH_PLAN_STOPPED',
        error: publicBatchError ? error.message : '組合批次未完成，請核對後重新準備',
      })
      if (isBatchLocal || approvalMethod) return send(publicBatchError ? error.status : 500, {
        code: publicBatchError ? error.code : 'BATCH_LOCAL_FAILED',
        error: publicBatchError ? error.message : '本機批次操作未完成，請更新狀態後核對',
      })
      if (isPlan || isBatchConfirm || batchCancel || batchRecovery) return send(error.status ?? 409, {
        code: error.code && publicBatchError ? error.code : 'BATCH_PLAN_STOPPED',
        error: publicBatchError ? error.message : '批次計畫未完成，請核對後重新準備',
      })
      if (isPreflight) return send(error.status ?? 409, { error: publicBatchError ? error.message : '批次預檢未完成，請核對選擇的機器與映像' })
      if (error.code === 'BATCH_NODE_RESERVED') return send(409, { code: error.code, error: '批次仍保留這台機器，請等待批次結束或完成核對。' })
      return send(409, { error: error.message || '操作停止；請核對原工作' })
    }
  })
  // WebSocket upgrades: only the KVM stream. The browser cannot send x-demo-node,
  // so the node comes from the ticket's binding and is re-checked against profiles.
  const checkKvmProfile = b => {
    try { const target = kvmTarget(controller, b.nodeUuid); return target.bmcOrigin === b.bmcOrigin && target.verifyCa === b.verifyCa }
    catch { return false }
  }
  kvm.bindProfiles?.(checkKvmProfile)
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    let url
    try { url = new URL(req.url, 'http://localhost') } catch {}
    const ctx = resolveRequestContext(req, trustedProxies)
    const isHttpsProxy = ctx.isTrustedProxy && ctx.effectiveProto === 'https'
    const login = authStore?.getSessionFromRequest(req)
    if (authStore && !login) return refuseUpgrade(socket, 401)
    if (!allowedHosts.has(ctx.effectiveHost) || (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) || (!isHttpsProxy && (!onboardingPeerAllowed(req.socket.remoteAddress)
      || (req.headers['x-demo-gateway-peer'] !== undefined && !onboardingPeerAllowed(String(req.headers['x-demo-gateway-peer'])))))) return refuseUpgrade(socket, 403)
    if (req.method !== 'GET' || url?.pathname !== '/demo-api/kvm/stream') return refuseUpgrade(socket, 404)
    const node = url.searchParams.get('node') ?? req.headers['x-demo-node']
    void kvm.attachUpgrade(req, socket, head, { nodeUuid: node ?? undefined, operator: login?.username ?? null, check: checkKvmProfile })
  })
  server.kvm = kvm
  server.auth = authStore
  server.reportStore = activeReportStore
  return server
}

function acquireLock(folder) {
  mkdirSync(folder, { recursive: true })
  const path = resolve(folder, 'server.lock')
  let fd
  try { fd = openSync(path, 'wx', 0o600) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    const old = JSON.parse(readFileSync(path, 'utf8'))
    if (!Number.isInteger(old.pid)) throw new Error('既有鎖格式不明，請人工核對，不自動刪除')
    let alive = true
    try { process.kill(old.pid, 0) } catch (e) { if (e.code === 'ESRCH') alive = false }
    if (alive) throw new Error('本 Demo 已有服務持有鎖；不接管或停止既有程序')
    renameSync(path, path + '.interrupted-' + Date.now())
    fd = openSync(path, 'wx', 0o600)
  }
  writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
  return () => { closeSync(fd); unlinkSync(path) }
}

function envList(name) {
  const val = process.env[name]
  return val ? val.split(',').map(s => s.trim()).filter(Boolean) : []
}

export function findEngineResumableJobIds(engineDbPath) {
  if (!engineDbPath || !existsSync(engineDbPath)) return new Set()
  const db = new DatabaseSync(engineDbPath)
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_steps'").get()
    if (!hasTable) return new Set()
    const rows = db.prepare("SELECT DISTINCT job_id FROM job_steps WHERE phase IN ('submit','await') AND outcome IS NULL").all()
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_runs'").get()) {
      rows.push(...db.prepare("SELECT job_id FROM job_runs WHERE action IN ('hold_start','hold_restore','burnin','burnin_finish')").all())
    }
    return new Set(rows.map(r => String(r.job_id)))
  } catch {
    return new Set()
  } finally {
    db.close()
  }
}

export async function resumeSubmittedJobsOnStartup(fleetOrController, engineDbPath) {
  const resumable = findEngineResumableJobIds(engineDbPath)
  const controllers = fleetOrController?.controllers
    ? [...fleetOrController.controllers.values()]
    : [fleetOrController]
  const tasks = []
  for (const ctl of controllers) {
    if (!ctl?.store || typeof ctl.resumeJob !== 'function') continue
    const pending = ctl.store.unresolved()
    if (pending?.status === 'unknown') {
      if (resumable.has(pending.id) || pending.action === 'hold_release') tasks.push(ctl.resumeJob(pending.id))
      else if (engineDbPath && ctl.store.get('burninConfirmation:'+pending.id)) {
        tasks.push(ctl.resumeJob(pending.id,{beforeWorker:true}))
      }
    }
  }
  await Promise.all(tasks)
  return [...resumable]
}

export async function startServer({
  folder = resolve(appRoot, '.state'),
  port = Number(process.env.AIDC_PORT) || 5380,
  listenHost = process.env.AIDC_LISTEN_HOST || '127.0.0.1',
  reportListen = process.env.AIDC_REPORT_LISTEN || '',
  reportPort = Number(process.env.AIDC_REPORT_PORT) || 0,
  reportEndpoint = process.env.AIDC_REPORT_ENDPOINT || '',
  crossCheckConductor = process.env.AIDC_CROSS_CHECK_CONDUCTOR !== undefined
    ? !['0', 'false', 'no'].includes(String(process.env.AIDC_CROSS_CHECK_CONDUCTOR).trim().toLowerCase())
    : true,
  engineDbPath = resolve(folder, 'jobengine.sqlite'),
  runsDir = resolve(folder, 'runs'),
  hardwareEnabled = process.argv.includes('--enable-hardware') || process.env.AIDC_ENABLE_HARDWARE === '1',
  bridge = createBridge({
    mode: process.env.AIDC_BRIDGE_MODE || 'local',
    dbPath: engineDbPath,
    runsDir,
    reportDbPath: resolve(folder, 'ipa-reports.sqlite'),
    crossCheckConductor,
  }),
  lanHosts = [],
  trustedProxies = envList('AIDC_TRUSTED_PROXIES'),
  hosts = envList('AIDC_ALLOWED_HOSTS'),
  origins,
  auth,
  reportStore,
  burninImage = loadBurninImage(),
  batchBurninPolicy = {},
  forceRemoveOffline = process.env.AIDC_ENABLE_FORCE_REMOVE_OFFLINE === '1',
} = {}) {
  warnObsoleteFlags()
  const isLanMode = lanHosts.length > 0 || process.argv.includes('--lan') || listenHost === '0.0.0.0'
  if (auth === undefined && process.env.AIDC_DISABLE_AUTH === '1') {
    if (isLanMode) {
      throw new Error('LAN 模式（--lan）一律拒絕停用登入驗證（AIDC_DISABLE_AUTH=1）')
    }
    if (process.env.AIDC_DEV_INSECURE !== '1') {
      throw new Error('拒絕啟動：AIDC_DISABLE_AUTH=1 必須同時設定 AIDC_DEV_INSECURE=1 才允許於本機開發環境生效')
    }
    console.warn('警告：已啟用 AIDC_DISABLE_AUTH=1 + AIDC_DEV_INSECURE=1，本機 API 登入驗證已停用（僅限本機開發測試）')
  }
  const effectiveCrossCheck = bridge?.crossCheckConductor === false ? false : Boolean(crossCheckConductor)
  if (!effectiveCrossCheck) {
    console.warn('警告：已關閉擦除報告交叉比對（crossCheckConductor=false / AIDC_CROSS_CHECK_CONDUCTOR=0）；每個 erase 工作將記錄操作者設定警告事件')
  }
  const unlock = acquireLock(folder)
  const store = new Store(resolve(folder, 'demo.sqlite'))
  let fleet = null
  const dispatchReportAlert = alertInfo => {
    if (!fleet) return
    const targetCtl = fleet.controllers?.get(alertInfo.node)
    if (targetCtl) targetCtl.recordReportAlert(alertInfo)
  }
  const activeReportStore = reportStore !== undefined
    ? reportStore
    : createReportStore({ path: resolve(folder, 'ipa-reports.sqlite'), folder, validate: (kind, report) => kind === 'burnin' ? validateBurninReport(report) : null, onAlert: dispatchReportAlert })
  const activeAuth = auth !== undefined
    ? auth
    : (process.env.AIDC_DISABLE_AUTH === '1' && process.env.AIDC_DEV_INSECURE === '1' ? null : new AuthStore({ folder, usersFile: resolve(folder, 'users.json') }))
  const effectiveReportEndpoint = reportEndpoint || `http://${reportListen || listenHost}:${reportPort || port}`
  Controller.burninImage=burninImage
  const controller = new Controller({
    store,
    bridge,
    hardwareEnabled,
    reportStore: activeReportStore,
    reportEndpoint: effectiveReportEndpoint,
    burninImage,
    requireBurninInventory: true,
    crossCheckConductor: effectiveCrossCheck,
  })
  fleet = new Fleet({ legacy: controller, folder, hardwareEnabled, batchBurninPolicy, forceRemoveOffline })
  const api = createApi(fleet, {
    port,
    lanHosts,
    trustedProxies,
    hosts,
    ...(origins ? { origins } : {}),
    auth: activeAuth,
    reportStore: activeReportStore,
  })
  const serveSquashfs=createSquashfsHandler(burninImage)
  let reportServer = null
  if (reportListen && (reportListen !== listenHost || (reportPort && reportPort !== port))) {
    reportServer = http.createServer((req, res) => {
      const p = req.url?.split('?')[0]
      if(p?.startsWith('/burnin-images/'))return serveSquashfs(req,res)
      if (!p?.startsWith('/ipa-reports/v1/')) {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      return handleReportUpload(req, res, activeReportStore)
    })
  }
  try {
    await new Promise((ok, fail) => { api.once('error', fail); api.listen(port, listenHost, ok) })
    if (reportServer) {
      await new Promise((ok, fail) => { reportServer.once('error', fail); reportServer.listen(reportPort || port, reportListen, ok) })
    }
  } catch (error) {
    if (reportServer) try { reportServer.close() } catch {}
    fleet.shutdown(); fleet.closeChildren(); activeReportStore?.close?.(); store.close(); unlock(); throw error
  }
  // R5: Resume any jobs in Store('unknown') whose JobEngine step is already in ('submit', 'await') without a receipt
  const resumePromise = resumeSubmittedJobsOnStartup(fleet, engineDbPath)
  console.log(`AIDC 單機 API：http://${listenHost}:${port}（${hardwareEnabled ? '實機操作需逐次確認' : '唯讀模式'}）`)
  return { api, reportServer, controller, store, fleet, auth: activeAuth, reportStore: activeReportStore, resumePromise, crossCheckConductor, reportListen, async close() {
    await api.kvm.shutdown()
    if (reportServer) await new Promise(ok => reportServer.close(ok))
    fleet.shutdown()
    for (const c of fleet.controllers.values()) for (const job of c.store.jobs()) if (['queued', 'running'].includes(job.status)) c.store.status(job.id, 'unknown', '服務停止；原操作可能仍在 Ironic 執行，不會重送')
    await new Promise(ok => api.close(ok)); fleet.closeChildren(); activeReportStore?.close?.(); store.close(); unlock()
  } }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const running = await startServer()
  let stopping = false
  const stop = async () => { if (stopping) return; stopping = true; await running.close(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
