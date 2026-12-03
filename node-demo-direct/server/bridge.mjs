import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { appRoot, pilot } from './pilot-config.mjs'

const onboarding = new Set(['enroll-node', 'resolve-enrollment', 'old-node-preview', 'remove-old-node', 'registration-preview', 'registration-edit',
  'ip-preview', 'set_ip', 'ip-receipt'])
const permitted = new Set(['snapshot', 'catalog', 'glance-candidates', 'configdrive-read', 'deployment-proof', 'recycle-evidence', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'recycle', 'power', 'decommission', 'resume-job', 'burnin', 'burnin_finish', 'hold_capture', 'hold_start', 'hold_restore', ...onboarding])
function workerProfile(bridge, action) {
  if (bridge.imageApprovals && ['catalog','deploy'].includes(action)) {
    return {...bridge.profile, approvedImages:bridge.imageApprovals.effective(bridge.profile)}
  }
  return bridge.profile
}

const MAX_STDOUT_BYTES = 12 * 1024 ** 2
const subnetActions = ['deploy-subnet-read', 'deploy-subnet-preview', 'deploy-subnet-update', 'deploy-subnet-delete',
  'deploy-subnet-create-preview', 'deploy-subnet-create', 'deploy-subnet-subnet-delete',
  'deploy-subnet-pin-preview', 'deploy-subnet-pin']
for (const action of subnetActions) permitted.add(action)
const endpointActions = ['read', 'preview', 'apply', 'restore'].map(action => 'openstack-endpoint-' + action)
for (const action of endpointActions) permitted.add(action)
const offlineRemovalActions = ['force-remove-preview','force_remove','force-remove-reconcile']
for (const action of offlineRemovalActions) permitted.add(action)

export function defaultTimeoutMs(action, isLocal = false) {
  if (subnetActions.includes(action)) return 60_000
  if (endpointActions.includes(action)) return 120_000
  if (onboarding.has(action)) return 120_000
  if (offlineRemovalActions.includes(action)) return 120_000
  if (action === 'power') return 15 * 60_000  // soft power off waits up to 300 s plus readback
  if (['snapshot', 'catalog', 'glance-candidates', 'configdrive-read', 'deployment-proof', 'recycle-evidence', 'resume-job', 'hold_capture'].includes(action)) return 60_000
  // Long Ironic steps (erase waits up to 16 h) must outlive the worker timeout, local or SSH.
  // A 15-minute local cap killed a running erase on 2026-11-02 and left the job unknown.
  return 22 * 60 * 60_000
}

function attachStreamParser(child, { onEvent, timeoutMs, childrenSet, resolveResult, reject }) {
  childrenSet.add(child)
  child.once('close', () => childrenSet.delete(child))
  const timer = setTimeout(() => {
    child.kill()
    reject(new Error('控制連線逾時；結果未知，不會重送'))
  }, timeoutMs)
  let buffer = '', bytes = 0, result = null, done = false
  const stop = error => {
    if (!done) {
      done = true
      clearTimeout(timer)
      child.kill()
      reject(error)
    }
  }
  child.stdout.on('data', chunk => {
    bytes += chunk.length
    if (bytes > MAX_STDOUT_BYTES) return stop(new Error('回應超出界限；結果待核對'))
    buffer += chunk.toString('utf8')
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '')
      buffer = buffer.slice(end + 1)
      try {
        if (line.startsWith('AIDC_DEMO_EVENT ')) onEvent(JSON.parse(line.slice(16)))
        else if (line.startsWith('AIDC_DEMO_RESULT ')) {
          if (result) return stop(new Error('重複結果，停止'))
          result = JSON.parse(line.slice(17))
        }
      } catch {
        return stop(new Error('控制回應格式不符；結果待核對'))
      }
    }
  })
  // Never forward raw SSH/OpenStack/Worker stderr or credential-bearing output.
  child.stderr.on('data', () => {})
  child.on('error', () => stop(new Error('無法啟動控制連線；不會自動重試')))
  child.on('close', code => {
    if (done) return
    done = true
    clearTimeout(timer)
    if (code !== 0 || !result) reject(new Error('控制連線失敗或結果未知；請保留原工作，不要重送'))
    else resolveResult(result)
  })
  child.stdin.on('error', () => {})
}

export class SshBridge {
  constructor({ transport, profile = pilot } = {}) {
    this.transport = transport
    this.customerHoldResumable = false
    this.profile = profile
    this.children = new Set()
  }
  close() {
    for (const child of this.children) child.kill()
  }
  async invoke(action, payload = {}, onEvent = () => {}) {
    if (!permitted.has(action) || action === 'resume-job' || endpointActions.includes(action)) throw new Error('不支援的固定操作')
    if (this.transport) return this.transport(action, payload, onEvent)
    const source = await readFile(resolve(appRoot, onboarding.has(action) ? 'server/onboarding_remote.py' : 'server/remote.py'), 'utf8')
    const request = { action, ...payload, profile: action === 'old-node-preview' || action === 'remove-old-node' ? { ...this.profile, oldNode: payload.oldNode } : workerProfile(this, action) }
    const program = `REQUEST = __import__('json').loads(${JSON.stringify(JSON.stringify(request))})\n${source}`
    return new Promise((resolveResult, reject) => {
      const child = spawn('ssh', ['-F', this.profile.sshConfig, this.profile.sshHost, '/root/kolla/bin/python3 -'],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false })
      attachStreamParser(child, {
        onEvent,
        timeoutMs: defaultTimeoutMs(action, false),
        childrenSet: this.children,
        resolveResult,
        reject,
      })
      child.stdin.end(program)
    })
  }
  async resume(jobId, onEvent = () => {}) {
    if (this.transport) return this.transport('resume-job', { jobId }, onEvent)
    throw new Error('SSH 模式不支援 resume-job')
  }
}

export class LocalWorkerBridge {
  constructor({
    transport,
    profile = pilot,
    pythonBin = process.env.AIDC_PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'),
    workerPath = resolve(appRoot, 'server/worker.py'),
    dbPath = process.env.AIDC_JOBENGINE_DB,
    runsDir = process.env.AIDC_RUNS_DIR,
    reportDbPath = process.env.AIDC_REPORT_DB,
    crossCheckConductor = process.env.AIDC_CROSS_CHECK_CONDUCTOR !== undefined
      ? process.env.AIDC_CROSS_CHECK_CONDUCTOR !== '0' && process.env.AIDC_CROSS_CHECK_CONDUCTOR !== 'false'
      : true,
    credentialsConfig = process.env.AIDC_OS_CREDENTIALS_CONFIG,
    timeoutMs,
    env = {},
  } = {}) {
    this.transport = transport
    this.customerHoldResumable = true
    this.profile = profile
    this.pythonBin = pythonBin
    this.workerPath = workerPath
    this.dbPath = dbPath
    this.runsDir = runsDir
    this.reportDbPath = reportDbPath
    this.crossCheckConductor = crossCheckConductor
    this.credentialsConfig = credentialsConfig
    this.timeoutMs = timeoutMs
    this.env = env
    this.children = new Set()
  }
  close() {
    for (const child of this.children) child.kill()
  }
  async invoke(action, payload = {}, onEvent = () => {}) {
    if (!permitted.has(action)) throw new Error('不支援的固定操作')
    if (this.transport) return this.transport(action, payload, onEvent)
    const request = {
      action,
      ...payload,
      profile: action === 'old-node-preview' || action === 'remove-old-node' ? { ...this.profile, oldNode: payload.oldNode } : workerProfile(this, action),
      ...(this.dbPath ? { _dbPath: this.dbPath } : {}),
      ...(this.runsDir ? { _runsDir: this.runsDir } : {}),
      ...(this.reportDbPath ? { _reportDbPath: this.reportDbPath } : {}),
      ...(this.crossCheckConductor !== undefined ? { _crossCheckConductor: Boolean(this.crossCheckConductor) } : {}),
      ...(this.credentialsConfig ? { _credentialsConfig: this.credentialsConfig } : {}),
    }
    const timeout = this.timeoutMs ?? defaultTimeoutMs(action === 'resume-job' ? payload.burninAction ?? (payload.holdBackup ? 'hold_restore' : action) : action, true)
    return new Promise((resolveResult, reject) => {
      const child = spawn(this.pythonBin, [this.workerPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: { ...process.env, ...this.env },
      })
      attachStreamParser(child, {
        onEvent,
        timeoutMs: timeout,
        childrenSet: this.children,
        resolveResult,
        reject,
      })
      child.stdin.end(JSON.stringify(request) + '\n')
    })
  }
  async resume(jobId, onEvent = () => {}, options = {}) {
    return this.invoke('resume-job', { jobId, ...options }, onEvent)
  }
}

export function createBridge(options = {}) {
  const mode = options.mode || process.env.AIDC_BRIDGE_MODE || 'local'
  if (mode === 'ssh') return new SshBridge(options)
  return new LocalWorkerBridge(options)
}
