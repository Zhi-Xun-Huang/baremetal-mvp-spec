import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { mkdirSync, openSync, writeFileSync, readFileSync, closeSync, unlinkSync, renameSync } from 'node:fs'
import { Store } from './store.mjs'
import { SshBridge } from './bridge.mjs'
import { Controller } from './controller.mjs'
import { Fleet } from './fleet.mjs'
import { appRoot, pilot } from './pilot-config.mjs'
import { createKvmRelay, refuseUpgrade } from './kvm-proxy.mjs'
import { onboardingPeerAllowed } from './lan.mjs'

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

export function createApi(controller, { port = 5280, origins = ['http://127.0.0.1:5273', 'http://127.0.0.1:4273', 'http://localhost:5273'],lanHosts=[], kvm = createKvmRelay() } = {}) {
  const csrf = randomBytes(32).toString('hex')
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1:5273', 'localhost:5273', '127.0.0.1:4273',...lanHosts.map(ip=>ip+':5273')])
  const allowedOrigins=[...origins,...lanHosts.map(ip=>'http://'+ip+':5273')]
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
      res.end(JSON.stringify(value))
    }
    if (!allowedHosts.has(req.headers.host) || (req.headers.origin && !allowedOrigins.includes(req.headers.origin))) return send(403, { error: '不允許的 Host／Origin' })
    const path = req.url?.split('?')[0]
    let target
    try {target=controller.forNode?controller.forNode(req.headers['x-demo-node']):controller}
    catch{return send(409,{error:'找不到指定節點，不會改用其他機器'})}
    if (req.method === 'GET' && path === '/demo-api/bootstrap') return send(200, { csrf, state: target.state() })
    if (req.method === 'GET' && path === '/demo-api/state') return send(200, target.state())
    if (req.method !== 'POST') return send(404, { error: '不存在的唯讀端點' })
    const supplied = req.headers['x-demo-csrf']
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(csrf) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(csrf))) return send(403, { error: '缺少本機操作憑證' })
    if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: '只接受 JSON' })
    const chunks = []; let size = 0, tooLarge = false
    try {
      const limit=path==='/demo-api/configdrive/save'?1024*1024:12_000
      for await (const chunk of req) { size += chunk.length; if (size > limit) { tooLarge = true; break } chunks.push(chunk) }
      if (tooLarge) return send(413, { error: '輸入超出界限' })
      let value
      try {value=JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')} catch {throw new Error('輸入必須是有效 JSON')}
      if (!value || Array.isArray(value) || typeof value !== 'object') return send(400, { error: '輸入必須是物件' })
      if (path === '/demo-api/kvm/session') {
        // Same rule as onboarding: BMC credentials never cross LAN HTTP.
        const gatewayPeer = req.headers['x-demo-gateway-peer']
        if (!onboardingPeerAllowed(req.socket.remoteAddress) || (gatewayPeer !== undefined && !onboardingPeerAllowed(String(gatewayPeer))) || !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) return send(403, { error: '請在 Demo 主機用 localhost 開啟 KVM，不能透過未加密 LAN HTTP 傳送 BMC 帳密' })
        if (Object.keys(value).some(k => !['username', 'password'].includes(k))) throw new Error('KVM 只接受 BMC 帳號與密碼')
        const { username, password } = value
        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || username.length > 128 || password.length > 128) throw new Error('請輸入 BMC 帳號與密碼（各 128 字元內）')
        return send(200, await kvm.createSession({ ...kvmTarget(controller, req.headers['x-demo-node']), username, password }))
      }
      if (path === '/demo-api/kvm/close') {
        if (Object.keys(value).some(k => k !== 'ticket') || typeof value.ticket !== 'string' || !/^[0-9a-f]{64}$/.test(value.ticket)) throw new Error('KVM 票證格式無效')
        void kvm.close(value.ticket)
        return send(200, { closed: true })
      }
      if (path?.startsWith('/demo-api/onboarding/')) {
        if(!controller.planEnrollment)throw new Error('入庫服務尚未啟用')
        // Existing LAN HTTP is acceptable for a trusted lab display, but never
        // for transmitting a BMC password. Do not trust forwarded host headers.
        if(!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host??''))return send(403,{error:'請在 Demo 主機用 localhost 入庫，不能透過未加密 LAN HTTP 傳送 BMC 帳密'})
        if(path==='/demo-api/onboarding/prepare')return send(200,controller.planEnrollment(value))
        if(path==='/demo-api/onboarding/execute')return send(200,await controller.executeEnrollment(value))
        if(path==='/demo-api/onboarding/resolve') {if(Object.keys(value).some(k=>k!=='operationId'))throw new Error('查詢欄位不符');return send(200,await controller.resolveEnrollment(value.operationId))}
        const selected=req.headers['x-demo-node']
        if(path==='/demo-api/onboarding/registration/read') {if(Object.keys(value).length)throw new Error('不接受任意目標');return send(200,await controller.readRegistration(selected))}
        if(path==='/demo-api/onboarding/registration/prepare')return send(200,await controller.prepareRegistrationEdit(selected,value))
        if(path==='/demo-api/onboarding/registration/execute')return send(200,await controller.executeRegistrationEdit(selected,value))
        if(path==='/demo-api/onboarding/registration/resolve') {if(Object.keys(value).length)throw new Error('不接受任意目標');return send(200,await controller.resolveRegistrationEdit(selected))}
        if(path==='/demo-api/onboarding/machine/prepare') {if(Object.keys(value).length)throw new Error('不接受任意目標');return send(200,await controller.prepareNodeRemoval(selected))}
        if(path==='/demo-api/onboarding/machine/execute') {
          const p=controller.store.get('oldRemovalPlan:'+value.planId)
          if(!p?.selectedRemoval||p.nodeUuid!==selected)throw new Error('刪除目標與選取機器不符')
          return send(200,await controller.removeOldRecord(value))
        }
        if(path==='/demo-api/onboarding/machine/resolve')return send(200,await controller.resolveOldRemoval(value))
        if(path==='/demo-api/onboarding/old/prepare') {if(Object.keys(value).length)throw new Error('不接受任意舊節點');return send(200,await controller.prepareOldRemoval())}
        if(path==='/demo-api/onboarding/old/execute')return send(200,await controller.removeOldRecord(value))
        if(path==='/demo-api/onboarding/old/resolve')return send(200,await controller.resolveOldRemoval(value))
      }
      if (path?.startsWith('/demo-api/storage-approval/')) {
        if(!controller.prepareStorageApproval)throw new Error('磁碟核定服務尚未啟用')
        const selected=req.headers['x-demo-node']
        if(path==='/demo-api/storage-approval/prepare') {if(Object.keys(value).length)throw new Error('不接受任意目標或磁碟');return send(200,controller.prepareStorageApproval(selected))}
        if(path==='/demo-api/storage-approval/execute')return send(200,controller.executeStorageApproval(selected,value))
        if(path==='/demo-api/storage-approval/revoke') {if(Object.keys(value).length)throw new Error('不接受任意目標');return send(200,controller.revokeStorageApproval(selected))}
      }
      if (path === '/demo-api/refresh') return send(200, await target.refresh())
      if(path==='/demo-api/configdrive/read') {
        if(Object.keys(value).length) throw new Error('不接受任意 ConfigDrive 路徑或目標')
        return send(200,await target.readConfigDrive())
      }
      if(path==='/demo-api/configdrive/save') return send(200,await target.saveConfigDrive(value))
      if (path === '/demo-api/images') {
        if (Object.keys(value).length) throw new Error('映像清單不接受任意篩選或命令')
        return send(200, await target.refreshImages())
      }
      if (path === '/demo-api/plans') {
        if (Object.keys(value).some(k => !['action', 'imageId', 'storageMode','storageTarget'].includes(k))) throw new Error('不接受任意目標或命令')
        return send(200, await target.prepare(value.action, value.imageId, value.storageMode,value.storageTarget))
      }
      if (path === '/demo-api/execute') {
        if (Object.keys(value).some(k => !['planId', 'confirmation', 'exclusiveWindow', 'overwriteDisks', 'idempotencyKey'].includes(k))) throw new Error('不接受任意目標或命令')
        return send(202, await target.execute(value))
      }
      if (path === '/demo-api/asset') return send(200, await target.saveAsset(value))
      if (path === '/demo-api/cycles') return send(200, await target.startCycle(value))
      if (path === '/demo-api/acceptance') return send(200, await target.accept(value))
      return send(404, { error: '不存在的操作' })
    } catch (error) { return send(409, { error: error.message || '操作停止；請核對原工作' }) }
  })
  // WebSocket upgrades: only the KVM stream. The browser cannot send x-demo-node,
  // so the node comes from the ticket's binding and is re-checked against profiles.
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    let url
    try { url = new URL(req.url, 'http://localhost') } catch {}
    if (!allowedHosts.has(req.headers.host) || (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) || !onboardingPeerAllowed(req.socket.remoteAddress)
      || (req.headers['x-demo-gateway-peer'] !== undefined && !onboardingPeerAllowed(String(req.headers['x-demo-gateway-peer'])))) return refuseUpgrade(socket, 403)
    if (req.method !== 'GET' || url?.pathname !== '/demo-api/kvm/stream') return refuseUpgrade(socket, 404)
    const node = url.searchParams.get('node') ?? req.headers['x-demo-node']
    void kvm.attachUpgrade(req, socket, head, { nodeUuid: node ?? undefined, check: b => {
      try { const t = kvmTarget(controller, b.nodeUuid); return t.bmcOrigin === b.bmcOrigin && t.verifyCa === b.verifyCa } catch { return false }
    } })
  })
  server.kvm = kvm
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
export async function startServer({ folder = resolve(appRoot, '.state'), port = 5280,
  hardwareEnabled = process.argv.includes('--enable-hardware'), bridge = new SshBridge(),lanHosts=[] } = {}) {
  const unlock = acquireLock(folder)
  const store = new Store(resolve(folder, 'demo.sqlite'))
  const controller = new Controller({ store, bridge, hardwareEnabled })
  const fleet = new Fleet({legacy:controller,folder,hardwareEnabled})
  const api = createApi(fleet, { port,lanHosts })
  try { await new Promise((ok, fail) => { api.once('error', fail); api.listen(port, '127.0.0.1', ok) }) }
  catch (error) { fleet.shutdown();fleet.closeChildren();store.close(); unlock(); throw error }
  console.log(`AIDC 單機 API：http://127.0.0.1:${port}（${hardwareEnabled ? '實機操作需逐次確認' : '唯讀模式'}）`)
  return { api, controller, store, fleet, async close() {
    await api.kvm.shutdown()
    fleet.shutdown()
    for(const c of fleet.controllers.values())for (const job of c.store.jobs()) if (['queued', 'running'].includes(job.status)) c.store.status(job.id, 'unknown', '服務停止；原操作可能仍在 Ironic 執行，不會重送')
    await new Promise(ok => api.close(ok));fleet.closeChildren(); store.close(); unlock()
  } }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const running = await startServer()
  let stopping = false
  const stop = async () => { if (stopping) return; stopping = true; await running.close(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}
