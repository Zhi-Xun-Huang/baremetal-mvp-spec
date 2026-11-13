import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { appRoot, pilot } from './pilot-config.mjs'
const onboarding = new Set(['enroll-node','resolve-enrollment','old-node-preview','remove-old-node','registration-preview','registration-edit'])
const permitted = new Set(['snapshot', 'catalog', 'configdrive-read', 'deployment-proof', 'recycle-evidence', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'recycle',...onboarding])
export class SshBridge {
  constructor({ transport, profile = pilot } = {}) { this.transport = transport; this.profile = profile; this.children = new Set() }
  close() { for (const child of this.children) child.kill() }
  async invoke(action, payload = {}, onEvent = () => {}) {
    if (!permitted.has(action)) throw new Error('不支援的固定操作')
    if (this.transport) return this.transport(action, payload, onEvent)
    const source = await readFile(resolve(appRoot, onboarding.has(action)?'server/onboarding_remote.py':'server/remote.py'), 'utf8')
    const request = { action, ...payload, profile: action==='old-node-preview'||action==='remove-old-node'?{...this.profile,oldNode:payload.oldNode}:this.profile }
    const program = `REQUEST = __import__('json').loads(${JSON.stringify(JSON.stringify(request))})\n${source}`
    return new Promise((resolveResult, reject) => {
      const child = spawn('ssh', ['-F', this.profile.sshConfig, this.profile.sshHost, '/root/kolla/bin/python3 -'],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false })
      this.children.add(child)
      child.once('close', () => this.children.delete(child))
      const timer = setTimeout(() => { child.kill(); reject(new Error('控制連線逾時；結果未知，不會重送')) }, onboarding.has(action)?120_000:['snapshot', 'catalog', 'configdrive-read','deployment-proof','recycle-evidence'].includes(action) ? 60_000 : 22 * 60 * 60_000)
      let buffer = '', bytes = 0, result = null, done = false
      const stop = error => { if (!done) { done = true; clearTimeout(timer); child.kill(); reject(error) } }
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 12 * 1024 ** 2) return stop(new Error('回應超出界限；結果待核對'))
        buffer += chunk.toString('utf8')
        let end
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
          try {
            if (line.startsWith('AIDC_DEMO_EVENT ')) onEvent(JSON.parse(line.slice(16)))
            else if (line.startsWith('AIDC_DEMO_RESULT ')) { if (result) return stop(new Error('重複結果，停止')); result = JSON.parse(line.slice(17)) }
          } catch { return stop(new Error('控制回應格式不符；結果待核對')) }
        }
      })
      // Never forward raw SSH/OpenStack stderr or credential-bearing output.
      child.stderr.on('data', () => {})
      child.on('error', () => stop(new Error('無法啟動控制連線；不會自動重試')))
      child.on('close', code => {
        if (done) return
        done = true; clearTimeout(timer)
        if (code !== 0 || !result) reject(new Error('控制連線失敗或結果未知；請保留原工作，不要重送'))
        else resolveResult(result)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(program)
    })
  }
}
