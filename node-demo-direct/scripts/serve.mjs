// Production entry behind a reverse proxy: serves a prebuilt dist/ (no Vite) and
// keeps the API on loopback. All settings come from the environment (deploy/env.example).
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { startServer } from '../server/server.mjs'
import { createLanGateway, lanAddresses } from '../server/lan.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const list = name => (process.env[name] || '').split(',').map(s => s.trim()).filter(Boolean)
const dist = resolve(root, 'dist')
if (!existsSync(resolve(dist, 'index.html'))) throw new Error('dist/ 不存在；請先在建置機執行 vite build 再部署。')
if (process.env.AIDC_DISABLE_AUTH === '1') throw new Error('正式部署一律拒絕停用登入驗證（AIDC_DISABLE_AUTH=1）')

const gatewayPort = Number(process.env.AIDC_GATEWAY_PORT) || 80
const apiPort = Number(process.env.AIDC_PORT) || 5380
const publicHosts = list('AIDC_PUBLIC_HOSTS')
const addresses = lanAddresses()
const origins = [
  ...publicHosts.flatMap(h => ['http://' + h, 'https://' + h]),
  ...addresses.map(ip => 'http://' + ip + (gatewayPort === 80 ? '' : ':' + gatewayPort)),
  ...list('AIDC_ALLOWED_ORIGINS'),
]
const hosts = [...publicHosts, ...addresses.map(ip => gatewayPort === 80 ? ip : ip + ':' + gatewayPort), ...list('AIDC_ALLOWED_HOSTS')]

const running = await startServer({ port: apiPort, listenHost: '127.0.0.1', hosts, origins })
const gateway = createLanGateway({ folder: dist, addresses, port: gatewayPort, apiPort, extraHosts: hosts, trustedProxies: list('AIDC_GATEWAY_TRUSTED_PROXIES') })
try {
  await new Promise((ok, fail) => { gateway.once('error', fail); gateway.listen(gatewayPort, '0.0.0.0', ok) })
} catch (error) { await running.close(); throw error }
console.log('AIDC Demo gateway :' + gatewayPort + '；公開 Host：' + (publicHosts.join('、') || '（無）') + '；API 只聽 127.0.0.1:' + apiPort)

let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  await running.close()
  gateway.closeAllConnections?.()
  await new Promise(ok => gateway.close(ok))
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
