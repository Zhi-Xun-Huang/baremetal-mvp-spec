import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { startServer } from '../server/server.mjs'
import {lanAddresses,createLanGateway} from '../server/lan.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const lan=process.argv.includes('--lan'),addresses=lan?lanAddresses():[]
if(lan && process.env.AIDC_DISABLE_AUTH==='1')throw new Error('LAN 模式（--lan）一律拒絕停用登入驗證（AIDC_DISABLE_AUTH=1）')
if(lan && !addresses.length)throw new Error('沒有可用的私人 LAN IPv4 位址，未開放服務。')
// Do not reuse or stop another application's listener.
await new Promise((ok, fail) => {
  const probe = createServer()
  probe.once('error', () => fail(new Error('5373 已被使用；不會接管既有服務。')))
  probe.listen(5373, lan?'0.0.0.0':'127.0.0.1', () => probe.close(ok))
})
if(lan) await new Promise((ok,fail)=>{
  const build=spawn(process.execPath,[resolve(root,'node_modules/vite/bin/vite.js'),'build'],{cwd:root,stdio:'inherit',windowsHide:true,shell:false})
  build.once('error',fail);build.once('exit',code=>code===0?ok():fail(new Error('LAN 畫面編譯失敗，未啟動服務。')))
})
const running = await startServer({lanHosts:addresses})
if(lan) {
  const gateway=createLanGateway({folder:resolve(root,'dist'),addresses})
  try {await new Promise((ok,fail)=>{gateway.once('error',fail);gateway.listen(5373,'0.0.0.0',ok)})}
  catch(error){await running.close();throw error}
  console.log('LAN Demo：'+addresses.map(ip=>'http://'+ip+':5373').join(' 、 '))
  console.log('請使用本機帳號登入平台（可透過 node scripts/add-user.mjs 建立帳號）。')
  console.log('僅供可信任 LAN 測試；HTTP 未加密，請勿開放 Internet。API 5380 仍只監聽本機。')
  let stopping=false
  // API first: its KVM shutdown ends the raw upgrade sockets that would otherwise keep gateway.close() waiting.
  const stop=async()=>{if(stopping)return;stopping=true;await running.close();gateway.closeAllConnections?.();await new Promise(ok=>gateway.close(ok))}
  process.on('SIGINT',()=>void stop());process.on('SIGTERM',()=>void stop())
} else {
const ui = spawn(process.execPath, [resolve(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5373', '--strictPort'],
  { cwd: root, stdio: 'inherit', windowsHide: true, shell: false })
let stopping = false
async function stop(code = 0) {
  if (stopping) return
  stopping = true
  ui.kill()
  await running.close()
  process.exitCode = code
}
ui.once('error', () => { console.error('無法啟動畫面服務。'); void stop(1) })
ui.once('exit', code => { void stop(code ?? 1) })
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
}
