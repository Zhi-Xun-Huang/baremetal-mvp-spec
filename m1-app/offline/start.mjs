// One terminal owns both local services; no background service or visible helper window.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { createConnection } from 'node:net'
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function unused(port) {
  return new Promise((resolveReady, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => { socket.destroy(); reject(new Error(port + ' 已被使用，請保留既有服務，或自行停止自己開啟的 preview。')) })
    socket.once('error', error => { socket.destroy(); error.code === 'ECONNREFUSED' ? resolveReady() : reject(error) })
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('無法確認本機 port ' + port)) })
  })
}
await Promise.all([unused(5173), unused(5180)])
const children = [
  spawn(process.execPath, ['offline/server.mjs'], { cwd: appRoot, stdio: 'inherit', windowsHide: true }),
  spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { cwd: appRoot, stdio: 'inherit', windowsHide: true }),
]
let closing = false
function stop(code = 0) {
  if (closing) return
  closing = true; process.exitCode = code
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM')
}
for (const child of children) {
  child.on('error', () => stop(1))
  child.on('exit', code => { if (!closing) stop(code ?? 1) })
}
process.on('SIGINT', () => stop()); process.on('SIGTERM', () => stop())
