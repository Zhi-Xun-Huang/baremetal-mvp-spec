import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState, BatchReadyIpPlan, BatchReadyIpPlanRequest, BatchReadyIpPreflightNode, BatchReadyIpStatus, BatchReadyPlan } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const origin = 'http://127.0.0.1:5374'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const nodeId = (index: number) => 'node-' + String.fromCharCode(65 + index)
const now = () => new Date().toISOString()
function state(count: number): DemoState {
  const machine: DemoState['machine'] = {
    id: nodeId(0), name: nodeId(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A',
    managementIp: '10.89.7.10', deploymentIp: '10.89.7.11', mac: '02:00:00:00:00:01', bmcUrl: '',
    cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [],
    provisionState: 'active', powerState: 'power on', lastError: null, raidInterface: 'agent',
    disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true, machine,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: nodeId(i), name: nodeId(i), deploymentIp: '10.89.7.' + (11 + i) },
      readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt: now(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, storageMode: 'direct', raidEnabled: true, raidReason: '',
      batchDeploy: true, batchDispatch: true, batchIp: true, batchPrepare: true, batchInspect: true,
      batchErase: true, batchReady: true, batchAccept: true, batchRecycle: true, batchCycle: true,
      batchReadyWithIp: true,
    },
    stages: [], jobs: [], evidence: [], quarantine: false, updatedAt: now(),
    catalog: { images: [], checkedAt: now(), error: null, notice: '' },
  }
}

type Call = { path: string; method: string; body: unknown }
type Handler = (route: Route, call: Call) => Promise<void>
async function open(page: Page, initial: DemoState, handlers: Record<string, Handler> = {}) {
  const calls: Call[] = []
  await page.context().routeWebSocket('**/*', socket => socket.close())
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const call = { path, method: request.method(), body: request.postDataJSON() }
    calls.push(call)
    if (handlers[path]) return handlers[path]!(route, call)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: initial } })
    if (path === 'state' || path === 'images') return route.fulfill({ json: initial })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: [], defaultTemplate: '' } })
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route' } })
  })
  await page.goto('/')
  await page.getByTestId('tab-batch').click()
  return { calls, at: (path: string) => calls.filter(call => call.path === path) }
}

const response = (json: unknown): Handler => route => route.fulfill({ json })
const expires = () => new Date(Date.now() + 120_000).toISOString()
const noHan = /\p{Script=Han}/u

async function mobileEnglishDark(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
}

async function noOverflow(page: Page, dialogTestId?: string) {
  const bounds = await page.evaluate(testId => {
    const dialog = testId ? document.querySelector('[data-testid="' + testId + '"]') : null
    const box = dialog?.getBoundingClientRect()
    return {
      document: document.documentElement.scrollWidth - innerWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
      left: box?.left ?? 0,
      right: (box?.right ?? innerWidth) - innerWidth,
    }
  }, dialogTestId)
  expect(bounds.document).toBeLessThanOrEqual(1)
  expect(bounds.dialog).toBeLessThanOrEqual(1)
  expect(bounds.left).toBeGreaterThanOrEqual(-1)
  expect(bounds.right).toBeLessThanOrEqual(1)
}

const chainPath = 'batch/ready-ip'
const readyPath = 'batch/ready'
const chainId = 'synthetic-chain'
const currentIp = (i: number) => '10.89.7.' + (11 + i)
const by = (page: Page, id: string) => page.getByTestId('batch-ready-' + id)
const ipInput = (page: Page, id: string) => by(page, id).and(page.locator('input'))
const planFields = {
  id: 'synthetic-plan', digest: 'b'.repeat(64), confirmation: 'READY SYNTHETIC',
  createdBy: 'synthetic', ipaBaseline: {},
}
const readyMember = (nodeUuid: string) => ({
  nodeUuid, nodeName: nodeUuid, cycleNumber: 2, profileHash: 'p', snapshotHash: 's',
  provisionState: 'manageable', warnings: [],
})

function readyRow(i: number): BatchReadyIpPreflightNode {
  const ready = { nodeUuid: nodeId(i), eligible: true, reasons: [], warnings: [], provisionState: 'manageable' }
  return {
    nodeUuid: nodeId(i), eligible: true, changesIp: false, ready,
    ip: {
      ...ready, reasons: [], warnings: [], currentIp: currentIp(i), networkAttached: false, subnetCidr: '10.89.7.0/24',
      gatewayIp: '10.89.7.1', allocationPools: [{ start: '10.89.7.11', end: '10.89.7.200' }], unchanged: true,
    },
  }
}

function chainPlan(body: BatchReadyIpPlanRequest, releaseNetworkRequired: boolean): BatchReadyIpPlan {
  return {
    ...planFields, action: 'batch_ready_ip', createdAt: now(), expiresAt: expires(),
    concurrency: body.concurrency!, request: { members: body.members, concurrency: body.concurrency! },
    ipMembers: body.members.flatMap(({ nodeUuid, ip }) => {
      if (!ip) return []
      return [{
        ...readyMember(nodeUuid), oldIp: currentIp(nodeUuid.charCodeAt(nodeUuid.length - 1) - 65),
        newIp: ip, releaseNetwork: releaseNetworkRequired, unchanged: false, networkHash: 'network',
      }]
    }),
    readyMembers: body.members.map(({ nodeUuid, ip }) => ({
      ...readyMember(nodeUuid), expectedIp: ip ?? currentIp(nodeUuid.charCodeAt(nodeUuid.length - 1) - 65),
      profileIdentityHash: 'identity',
    })),
    releaseNetworkRequired,
  }
}

function chain(phase: BatchReadyIpStatus['phase']): BatchReadyIpStatus {
  return {
    chainId, phase, planId: planFields.id, deadline: expires(), reason: null, message: phase === 'stopped' ? 'Synthetic result unknown' : null,
    ipBatchId: 'synthetic-ip-batch', readyBatchId: ['completed', 'partial', 'ready_running'].includes(phase) ? 'synthetic-ready-batch' : null,
    ip: null, ready: null,
    members: [{
      nodeUuid: nodeId(0), expectedIp: '10.89.7.73',
      ipStatus: phase === 'stopped' ? 'unknown' : phase === 'ip_running' ? 'running' : phase === 'cancelled' ? 'cancelled' : 'succeeded',
      readyStatus: phase === 'completed' ? 'succeeded' : phase === 'ready_running' ? 'running' : null,
      exclusion: phase === 'partial' ? { code: 'INVENTORY_EXPIRED', message: 'Synthetic inventory expired before ready' } : null,
    }],
  }
}

const chainEndpoint = chainPath + '/' + chainId
const openReady = (page: Page) => by(page, 'open').click()
async function toggleIp(page: Page) {
  await by(page, 'with-ip').click()
  await expect(by(page, 'ip-start')).toBeVisible()
}

for (const enabled of [false, true]) {
  test('E8: native ready routes with integration ' + (enabled ? 'toggle off' : 'flag off'), async ({ page }) => {
    const initial = state(1)
    initial.capabilities.batchReadyWithIp = enabled
    const nodes = [readyRow(0).ready]
    const plan: BatchReadyPlan = {
      ...planFields, action: 'batch_ready', createdAt: now(), expiresAt: expires(), concurrency: 1, members: [readyMember(nodeId(0))],
    }
    const api = await open(page, initial, {
      [readyPath + '/preflight']: response({ eligible: true, nodes }),
      [readyPath + '/plans']: response({ eligible: true, nodes, plan }),
      'batch-deploy/execute': route => route.fulfill({ status: 202, json: { batchId: 'synthetic-ready' } }),
    })
    await openReady(page)
    if (enabled) await expect(by(page, 'with-ip').getByRole('switch')).not.toBeChecked()
    else await expect(by(page, 'with-ip')).toHaveCount(0)
    await expect(by(page, 'ip-start')).toHaveCount(0)
    await expect(by(page, 'ip-value-' + nodeId(0))).toHaveCount(0)
    await by(page, 'select-all').click()
    await by(page, 'plan-create').click()
    const review = by(page, 'review')
    await expect(review).toContainText('逐台網路準備明細')
    await expect(review).toContainText('核對或建立固定 IP')
    await expect(by(page, 'ip-confirm-release')).toHaveCount(0)
    await expect(by(page, 'confirm-submit')).toBeDisabled()
    await by(page, 'confirm-window').click()
    await by(page, 'confirm-submit').click()
    await expect(by(page, 'dialog')).toBeHidden()
    expect(api.calls.filter(call => call.path.startsWith(readyPath) || call.path === 'batch-deploy/execute')).toEqual([
      { path: readyPath + '/preflight', method: 'POST', body: { nodeUuids: [nodeId(0)] } },
      { path: readyPath + '/plans', method: 'POST', body: { members: [{ nodeUuid: nodeId(0) }], concurrency: 1 } },
      { path: 'batch-deploy/execute', method: 'POST', body: {
        planId: plan.id, digest: plan.digest, confirmation: plan.confirmation,
        exclusiveWindow: true, idempotencyKey: expect.stringMatching(uuid),
      } },
    ])
  })
}

test('E8: turning integration back off restores the native ready plan', async ({ page }) => {
  const row = readyRow(0)
  const plan: BatchReadyPlan = {
    ...planFields, action: 'batch_ready', createdAt: now(), expiresAt: expires(), concurrency: 1, members: [readyMember(nodeId(0))],
  }
  const api = await open(page, state(1), {
    [readyPath + '/preflight']: response({ eligible: true, nodes: [row.ready] }),
    [chainPath + '/preflight']: response({ eligible: true, nodes: [row] }),
    [readyPath + '/plans']: response({ eligible: true, nodes: [row.ready], plan }),
  })
  await openReady(page)
  await toggleIp(page)
  await ipInput(page, 'ip-value-' + nodeId(0)).fill('10.89.7.73')
  await by(page, 'with-ip').click()
  await expect(by(page, 'ip-start')).toHaveCount(0)
  await by(page, 'select-all').click()
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toContainText('逐台網路準備明細')
  expect(api.at(chainPath + '/plans')).toEqual([])
  expect(api.at(readyPath + '/preflight')).toHaveLength(2)
  expect(api.at(readyPath + '/plans')[0]?.body).toEqual({ members: [{ nodeUuid: nodeId(0) }], concurrency: 1 })
})

test('E9: distinct reason groups, incrementing and overriding IPs, omit unchanged addresses from payloads', async ({ page }) => {
  const rows = [0, 1, 2, 3].map(readyRow)
  const bad = rows[3]!
  bad.eligible = bad.ip.eligible = bad.ready.eligible = false
  bad.ip.reasons.push({ code: 'SYNTHETIC_IP_CONFLICT', message: 'Synthetic IP conflict' })
  bad.ready.reasons.push({ code: 'READY_STAGE_UNAVAILABLE', message: 'Synthetic network-ready prerequisite missing' })
  const api = await open(page, state(4), {
    [readyPath + '/preflight']: response({ eligible: false, nodes: rows.map(row => row.ready) }),
    [chainPath + '/preflight']: (route, call) => route.fulfill({ json: call.body && 'members' in (call.body as object)
      ? { eligible: true, nodes: rows.slice(0, 3) }
      : { eligible: false, nodes: rows } }),
    [chainPath + '/plans']: (route, call) => route.fulfill({ json: {
      eligible: true, nodes: rows.slice(0, 3), plan: chainPlan(call.body as BatchReadyIpPlanRequest, false),
    } }),
  })
  await openReady(page)
  await expect(by(page, 'node-' + nodeId(0)).getByRole('checkbox')).toBeEnabled()
  await toggleIp(page)
  const blocked = by(page, 'reasons-' + nodeId(3))
  const groups = blocked.locator('.sub-reasons-block')
  await expect(groups).toHaveCount(2)
  await expect(groups.nth(0)).toContainText('IP：')
  await expect(groups.nth(0)).toContainText('Synthetic IP conflict')
  await expect(groups.nth(0)).not.toContainText('Synthetic network-ready prerequisite missing')
  await expect(groups.nth(1)).toContainText('網路準備：')
  await expect(groups.nth(1)).toContainText('Synthetic network-ready prerequisite missing')
  await expect(groups.nth(1)).not.toContainText('Synthetic IP conflict')
  await expect(by(page, 'node-' + nodeId(3)).getByRole('checkbox')).toBeDisabled()
  await by(page, 'select-all').click()
  const field = (i: number) => ipInput(page, 'ip-value-' + nodeId(i))
  await expect(field(0)).toBeVisible()
  await expect(by(page, 'node-' + nodeId(0))).toContainText('沿用原 IP')
  await ipInput(page, 'ip-start').fill('10.89.7.60')
  await by(page, 'ip-apply-start').click()
  for (const [i, octet] of [60, 61, 62].entries()) await expect(field(i)).toHaveValue('10.89.7.' + octet)
  await field(0).fill('10.89.7.70')
  await ipInput(page, 'ip-start').fill('10.89.7.80')
  await expect(field(0)).toHaveValue('10.89.7.70')
  await expect(field(1)).toHaveValue('10.89.7.81')
  await field(1).fill(currentIp(1))
  await field(2).clear()
  for (const i of [1, 2]) await expect(by(page, 'node-' + nodeId(i))).toContainText('沿用原 IP')
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  const members = [{ nodeUuid: nodeId(0), ip: '10.89.7.70' }, { nodeUuid: nodeId(1) }, { nodeUuid: nodeId(2) }]
  expect(api.calls.filter(call => call.path.startsWith(chainPath))).toEqual([
    { path: chainPath + '/preflight', method: 'POST', body: { nodeUuids: rows.map(row => row.nodeUuid) } },
    { path: chainPath + '/preflight', method: 'POST', body: { members } },
    { path: chainPath + '/plans', method: 'POST', body: { members, concurrency: 2 } },
  ])
})

for (const requiresRelease of [false, true]) {
  test('E10/E11: two-stage review, releaseNetwork=' + requiresRelease + ', exact execution and chain reload', async ({ page }) => {
    const row = readyRow(0)
    row.ip.networkAttached = requiresRelease
    const nodes = [row]
    const api = await open(page, state(1), {
      [readyPath + '/preflight']: response({ eligible: true, nodes: nodes.map(row => row.ready) }),
      [chainPath + '/preflight']: response({ eligible: true, nodes }),
      [chainPath + '/plans']: (route, call) => route.fulfill({ json: {
        eligible: true, nodes, plan: chainPlan(call.body as BatchReadyIpPlanRequest, requiresRelease),
      } }),
      [chainPath + '/execute']: route => route.fulfill({ status: 202, json: { chainId } }),
      [chainEndpoint]: response(chain('ip_running')),
    })
    await openReady(page)
    await toggleIp(page)
    await by(page, 'select-all').click()
    await ipInput(page, 'ip-value-' + nodeId(0)).fill('10.89.7.73')
    await by(page, 'plan-create').click()
    const review = by(page, 'review')
    for (const label of ['第一段：設定部署 IP（共 1 台）', '第二段：網路準備（共 1 台）', currentIp(0), '10.89.7.73',
      '改 IP 失敗的機器不會進行網路準備', '結果不明，流程會停在第一段', '盤點過期的機器會被排除']) {
      await expect(review).toContainText(label)
    }
    const submit = by(page, 'confirm-submit')
    await expect(submit).toBeDisabled()
    if (requiresRelease) {
      await expect(by(page, 'ip-confirm-release')).toBeVisible()
      await by(page, 'ip-confirm-release').click()
      await expect(submit).toBeDisabled()
      await by(page, 'ip-confirm-release').click()
    } else {
      await expect(by(page, 'ip-confirm-release')).toHaveCount(0)
    }
    await by(page, 'confirm-window').click()
    if (requiresRelease) {
      await expect(submit).toBeDisabled()
      await by(page, 'ip-confirm-release').click()
    }
    await submit.click()
    const card = by(page, 'ip-chain')
    await expect(card).toContainText('第一段：設定部署 IP 進行中')
    expect(api.at(chainPath + '/execute')).toEqual([{
      path: chainPath + '/execute', method: 'POST',
      body: { planId: planFields.id, digest: planFields.digest, confirmation: planFields.confirmation,
        exclusiveWindow: true, idempotencyKey: expect.stringMatching(uuid), ...(requiresRelease ? { releaseNetwork: true } : {}) },
    }])
    expect(api.at('batch-deploy/execute')).toEqual([])
    const before = api.at(chainEndpoint).length
    await page.reload()
    await expect(card).toContainText(chainId)
    await expect(card).toContainText('第一段：設定部署 IP 進行中')
    await expect.poll(() => api.at(chainEndpoint).length).toBeGreaterThan(before)
    expect(api.at(chainPath + '/execute')).toHaveLength(1)
  })
}

const phases = {
  ip_running: '第一段：設定部署 IP 進行中', ip_done: '第一段已完成，準備啟動第二段',
  ready_running: '第二段：網路準備進行中', completed: '已全數完成',
  partial: '部分完成', stopped: '已停止', cancelled: '已取消',
} satisfies Record<BatchReadyIpStatus['phase'], string>

for (const phase of Object.keys(phases) as Array<keyof typeof phases>) {
  test('E11: chain progress ' + phase, async ({ page }) => {
    await page.addInitScript(id => sessionStorage.setItem('aidc_active_ready_ip_chain', id), chainId)
    await open(page, state(1), { [chainEndpoint]: response(chain(phase)) })
    const card = by(page, 'ip-chain')
    await expect(card.locator('.chain-head').getByText(phases[phase], { exact: true })).toBeVisible()
    await expect(card).toContainText(nodeId(0))
    if (phase === 'partial') {
      await expect(card).toContainText('Synthetic inventory expired before ready')
      await expect(card).toContainText('INVENTORY_EXPIRED')
    }
    if (phase === 'stopped') {
      const alert = card.locator('.chain-stopped-alert.el-alert--error')
      await expect(alert).toBeVisible()
      await expect(alert).toContainText('流程已停在第一段')
      await expect(alert).toContainText('Synthetic result unknown')
      await expect(card).toContainText('第一段結果待核對，第二段已停止')
    }
  })
}

test('E11: cancelling a chain requires secondary confirmation', async ({ page }) => {
  let phase: BatchReadyIpStatus['phase'] = 'ip_running'
  await page.addInitScript(id => sessionStorage.setItem('aidc_active_ready_ip_chain', id), chainId)
  const api = await open(page, state(1), {
    [chainEndpoint]: route => route.fulfill({ json: chain(phase) }),
    [chainEndpoint + '/cancel']: route => {
      phase = 'cancelled'
      return route.fulfill({ json: chain(phase) })
    },
  })
  await by(page, 'ip-cancel').click()
  const prompt = page.getByRole('dialog', { name: '取消批次組合' })
  await expect(prompt).toBeVisible()
  expect(api.at(chainEndpoint + '/cancel')).toEqual([])
  await prompt.getByRole('button', { name: '返回' }).click()
  await expect(prompt).toBeHidden()
  expect(api.at(chainEndpoint + '/cancel')).toEqual([])
  await by(page, 'ip-cancel').click()
  await prompt.getByRole('button', { name: '確定取消' }).click()
  await expect(by(page, 'ip-chain')).toContainText('此組合批次已取消')
  expect(api.at(chainEndpoint + '/cancel')).toEqual([{
    path: chainEndpoint + '/cancel', method: 'POST', body: {},
  }])
})

test('F12: ready with IP in English, dark theme, 390px without overflow', async ({ page }) => {
  const blocked = readyRow(1)
  blocked.eligible = blocked.ready.eligible = false
  blocked.ready.reasons.push({ code: 'READY_STAGE_UNAVAILABLE', message: 'Synthetic inventory needed' })
  const nodes = [readyRow(0), blocked]
  await open(page, state(2), {
    [readyPath + '/preflight']: response({ eligible: false, nodes: nodes.map(row => row.ready) }),
    [chainPath + '/preflight']: (route, call) => route.fulfill({ json: call.body && 'members' in (call.body as object)
      ? { eligible: true, nodes: [nodes[0]] } : { eligible: false, nodes } }),
    [chainPath + '/plans']: (route, call) => route.fulfill({ json: {
      eligible: true, nodes: [nodes[0]], plan: chainPlan(call.body as BatchReadyIpPlanRequest, true),
    } }),
  })
  await mobileEnglishDark(page)
  await openReady(page)
  await toggleIp(page)
  const dialog = by(page, 'dialog')
  await expect(dialog).toContainText('Synthetic inventory needed')
  await expect(dialog).not.toContainText(noHan)
  await noOverflow(page, 'batch-ready-dialog')
  await by(page, 'select-all').click()
  await ipInput(page, 'ip-value-' + nodeId(0)).fill('10.89.7.73')
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  await expect(by(page, 'ip-confirm-release')).toBeVisible()
  await expect(dialog).not.toContainText(noHan)
  await noOverflow(page, 'batch-ready-dialog')
})
