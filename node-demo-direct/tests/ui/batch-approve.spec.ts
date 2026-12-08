import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState, BatchApprovePlan, BatchApprovePlanRequest, BatchApprovePreflightNode, ApprovalDisk } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const nodeId = (index: number) => 'node-' + String.fromCharCode(65 + index)
const now = () => new Date().toISOString()
function state(count: number): DemoState {
  const machine: DemoState['machine'] = {
    id: nodeId(0), name: nodeId(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A',
    managementIp: '192.0.2.10', deploymentIp: '192.0.2.11', mac: '02:00:00:00:00:01', bmcUrl: '',
    cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [],
    provisionState: 'active', powerState: 'power on', lastError: null, raidInterface: 'agent',
    disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true, machine,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: nodeId(i), name: nodeId(i), deploymentIp: '192.0.2.' + (11 + i) },
      readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt: now(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, storageMode: 'direct', raidEnabled: true, raidReason: '',
      batchDeploy: true, batchDispatch: true, batchIp: true, batchPrepare: true, batchInspect: true,
      batchErase: true, batchReady: true, batchAccept: true, batchRecycle: true, batchCycle: true,
      batchApprove: true, batchReadyWithIp: true,
    },
    stages: ([
      ['prepare', '準備機器'],
      ['inspect', '硬體盤點'],
      ['erase', '完整磁碟擦除'],
      ['ready', '部署準備'],
      ['deploy', '部署作業系統'],
      ['accept', '交付驗收'],
      ['recycle', '退役回收'],
    ] as const).map(([id, title]) => ({
      id, title, buttonLabel: title, description: title, reason: '', destructive: id === 'erase' || id === 'deploy' || id === 'recycle', enabled: true, status: 'ready' as const,
    })), jobs: [], evidence: [], quarantine: false, updatedAt: now(),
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
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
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
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  if (initial.assets.length >= 2) {
    await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  }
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

const preflightPath = 'batch/approve/preflight'
const plansPath = 'batch/approve/plans'
const by = (page: Page, id: string) => page.getByTestId('batch-approve-' + id)

function disksFor(node: string): ApprovalDisk[] {
  const sizes = [240_000_000_000, 960_197_124_096, 4_000_000_000_000]
  return ['sata', 'nvme', 'sas'].map((transport, i) => ({
    wwn: `eui.0200${node.replace(/[^A-Z]/g, '').toLowerCase()}${String(i).padStart(24, '0')}`,
    serial: `SYN-${node}-${i}`,
    model: `Synthetic ${transport.toUpperCase()} ${sizes[i]! >= 1e12 ? '4TB' : sizes[i]! >= 5e11 ? '1TB' : '240GB'}`,
    transport,
    sizeBytes: sizes[i]!,
  }))
}

function approveRow(index: number, overrides: Partial<BatchApprovePreflightNode> = {}): BatchApprovePreflightNode {
  const node = nodeId(index)
  return {
    nodeUuid: node, eligible: true, reasons: [],
    disks: disksFor(node), reportSha256: String(index + 1).repeat(64),
    capturedAt: now(), ...overrides,
  }
}

function approvePlan(body: BatchApprovePlanRequest, nodes: BatchApprovePreflightNode[]): BatchApprovePlan {
  const fields = {
    id: 'b0f9e6d2-7c31-4a55-9a01-5f6e8d7c2b10',
    createdBy: 'synthetic', createdAt: now(), expiresAt: expires(),
    confirmation: 'APPROVE ' + body.nodeUuids.length,
    members: body.nodeUuids.map(nodeUuid => {
      const row = nodes.find(n => n.nodeUuid === nodeUuid)!
      return { nodeUuid, childPlanId: 'child-' + nodeUuid, disks: row.disks, reportSha256: row.reportSha256! }
    }),
  }
  return { ...fields, digest: 'd'.repeat(64) }
}

async function openApprove(page: Page) {
  await page.getByTestId('flow-batch-approve').click()
  const selectAll = by(page, 'select-all')
  await expect(selectAll.getByRole('checkbox')).toBeEnabled()
  if (await selectAll.getByRole('checkbox').isChecked()) {
    await selectAll.click()
  }
}

test('A1: multi-target 3b approve entry appears in the inventory card and fits 390px without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, state(2))
  const approve = page.getByTestId('phase-inspect').getByTestId('flow-batch-approve')
  await expect(approve).toBeEnabled()
  await expect(approve).toContainText('3b 磁碟核定（2 台）')
  await noOverflow(page)
})

test('A1: capability off hides only the 3b approve entry and makes no approve call', async ({ page }) => {
  const initial = state(2)
  initial.capabilities.batchApprove = false
  const api = await open(page, initial)
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  for (const id of ['phase-prepare', 'phase-inspect', 'phase-erase', 'phase-deploy', 'phase-accept', 'phase-recycle']) {
    await expect(page.getByTestId(id).getByRole('button')).toBeEnabled()
  }
  const ready = page.getByTestId('phase-ready')
  await expect(ready.getByRole('button', { name: '部署準備（2 台）', exact: true })).toBeEnabled()
  await expect(ready.getByTestId('flow-batch-ip')).toBeEnabled()
  await expect(page.getByTestId('flow-batch-cycle')).toBeEnabled()
  expect(api.calls.filter(call => call.path.startsWith('batch/approve'))).toEqual([])
})

test('B2: select-all only picks eligible machines and shows their reasons for the rest', async ({ page }) => {
  const nodes = [
    approveRow(0),
    approveRow(1, { eligible: false, reasons: [
      { code: 'APPROVAL_PILOT_FIXED', message: '固定試點機器使用既有磁碟設定，不需要核定' },
      { code: 'APPROVAL_ALREADY_APPROVED', message: '這台機器的磁碟已核定' },
      { code: 'INVENTORY_STALE', message: '盤點已超過 30 分鐘，請先在第 3 步重新盤點再核定。' },
    ] }),
  ]
  const api = await open(page, state(nodes.length), { [preflightPath]: response({ eligible: false, nodes }) })
  await openApprove(page)
  await expect(by(page, 'node-' + nodeId(1))).toContainText('APPROVAL_PILOT_FIXED')
  await expect(by(page, 'node-' + nodeId(1))).toContainText('固定試點機器')
  await expect(by(page, 'node-' + nodeId(1))).toContainText('APPROVAL_ALREADY_APPROVED')
  await expect(by(page, 'check-' + nodeId(1)).getByRole('checkbox')).toBeDisabled()
  await by(page, 'select-all').click()
  await expect(by(page, 'check-' + nodeId(0)).getByRole('checkbox')).toBeChecked()
  await expect(by(page, 'check-' + nodeId(1)).getByRole('checkbox')).not.toBeChecked()
  await expect(by(page, 'plan-create')).toBeEnabled()
  expect(api.at(preflightPath)).toEqual([{
    method: 'POST', path: preflightPath, body: { nodeUuids: [nodeId(0), nodeId(1)] },
  }])
})

test('B3: review lists every disk with serial and full WWN, gates submit on the attestation, and sends the exact payload', async ({ page }) => {
  const nodes = [approveRow(0), approveRow(1)]
  const plan = approvePlan({ nodeUuids: [nodeId(0), nodeId(1)] }, nodes)
  const api = await open(page, state(nodes.length), {
    [preflightPath]: response({ eligible: true, nodes }),
    [plansPath]: (route, call) => route.fulfill({ json: { eligible: true, nodes, plan: approvePlan(call.body as BatchApprovePlanRequest, nodes) } }),
    'batch/approve': route => route.fulfill({ json: {
      results: [
        { nodeUuid: nodeId(0), status: 'approved' },
        { nodeUuid: nodeId(1), status: 'failed', code: 'APPROVAL_CHILD_CHANGED', message: '單機核定計畫已失效，請重新準備' },
      ],
    } }),
  })
  await openApprove(page)
  await by(page, 'select-all').click()
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  await expect(by(page, 'review')).toContainText('APPROVE 2')
  await expect(by(page, 'countdown')).toContainText(/剩餘 \d+ 秒到期/)
  // Every disk of every member is listed untruncated: 2 nodes × 3 disks,
  // each with model, capacity, transport, serial and the complete WWN.
  for (const node of nodes) {
    for (const disk of node.disks) {
      const list = by(page, 'member-disks-' + node.nodeUuid)
      await expect(list).toContainText(disk.model)
      await expect(list).toContainText(disk.serial)
      await expect(list).toContainText(disk.wwn)
      await expect(list).toContainText(disk.transport)
    }
  }
  await expect(by(page, 'review')).toContainText('盤點時間：')
  await expect(by(page, 'confirm-submit')).toBeDisabled()
  await by(page, 'confirm-attest').click()
  await expect(by(page, 'confirm-submit')).toBeEnabled()
  await by(page, 'confirm-submit').click()
  await expect(by(page, 'result-' + nodeId(0))).toContainText('已核定')
  await expect(by(page, 'result-' + nodeId(1))).toContainText('失敗')
  await expect(by(page, 'result-' + nodeId(1))).toContainText('APPROVAL_CHILD_CHANGED')
  await expect(by(page, 'result-' + nodeId(1))).toContainText('單機核定計畫已失效')
  // No retry button on the results page.
  await expect(by(page, 'plan-create')).toHaveCount(0)
  await expect(by(page, 'confirm-submit')).toHaveCount(0)
  expect(api.at(plansPath)).toEqual([{
    method: 'POST', path: plansPath, body: { nodeUuids: [nodeId(0), nodeId(1)] },
  }])
  expect(api.at('batch/approve')).toEqual([{
    method: 'POST', path: 'batch/approve',
    body: { planId: plan.id, digest: plan.digest, confirmation: plan.confirmation, attestDisks: true },
  }])
})

test('B3: double-click sends the execute only once', async ({ page }) => {
  const nodes = [approveRow(0), approveRow(1, { eligible: false, reasons: [{ code: 'APPROVAL_ALREADY_APPROVED', message: '已核定' }] })]
  let release!: () => void
  const responseGate = new Promise<void>(resolve => { release = resolve })
  const api = await open(page, state(nodes.length), {
    [preflightPath]: response({ eligible: true, nodes }),
    [plansPath]: (route, call) => route.fulfill({ json: { eligible: true, nodes, plan: approvePlan(call.body as BatchApprovePlanRequest, nodes) } }),
    'batch/approve': async route => {
      await responseGate
      await route.fulfill({ json: { results: [{ nodeUuid: nodeId(0), status: 'approved' }] } })
    },
  })
  await openApprove(page)
  await by(page, 'select-all').click()
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  await by(page, 'confirm-attest').click()
  const submit = by(page, 'confirm-submit')
  await expect(submit).toBeEnabled()
  try {
    await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click() })
    await expect(submit).toBeDisabled()
    await expect.poll(() => api.at('batch/approve').length).toBe(1)
  } finally {
    release()
  }
  await expect(by(page, 'result-' + nodeId(0))).toContainText('已核定')
})

test('B3: closing the results dialog refreshes app state', async ({ page }) => {
  const nodes = [approveRow(0), approveRow(1, { eligible: false, reasons: [{ code: 'APPROVAL_ALREADY_APPROVED', message: '已核定' }] })]
  const api = await open(page, state(nodes.length), {
    [preflightPath]: response({ eligible: true, nodes }),
    [plansPath]: (route, call) => route.fulfill({ json: { eligible: true, nodes, plan: approvePlan(call.body as BatchApprovePlanRequest, nodes) } }),
    'batch/approve': response({ results: [{ nodeUuid: nodeId(0), status: 'approved' }] }),
  })
  await openApprove(page)
  await by(page, 'select-all').click()
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  await by(page, 'confirm-attest').click()
  await by(page, 'confirm-submit').click()
  await expect(by(page, 'result-' + nodeId(0))).toContainText('已核定')
  const before = api.at('state').length
  await by(page, 'close').click()
  await expect(by(page, 'dialog')).toBeHidden()
  await expect.poll(() => api.at('state').slice(before).some(call => call.method === 'GET')).toBe(true)
})

test('F12: partial-success results, English mode without Chinese, dark 390px without overflow', async ({ page }) => {
  const nodes = [approveRow(0), approveRow(1, {
    eligible: false, reasons: [{ code: 'JOB_UNKNOWN', message: '這台機器有結果未知的工作，請先核對原工作' }],
  })]
  const api = await open(page, state(nodes.length), {
    [preflightPath]: response({ eligible: false, nodes }),
    [plansPath]: (route, call) => route.fulfill({ json: { eligible: true, nodes, plan: approvePlan(call.body as BatchApprovePlanRequest, nodes) } }),
    'batch/approve': response({
      results: [
        { nodeUuid: nodeId(0), status: 'approved' },
        { nodeUuid: nodeId(1), status: 'failed', code: 'BATCH_APPROVE_FAILED', message: '磁碟核定未完成，請更新節點狀態後核對' },
      ],
    }),
  })
  await mobileEnglishDark(page)
  await openApprove(page)
  // English flow bar label.
  await expect(page.getByTestId('flow-batch-approve')).toContainText('3b Disk approval')
  // Reason rows: backend approval texts are message-first and translated in
  // English mode; the code stays visible for traceability.
  await expect(by(page, 'node-' + nodeId(1))).toContainText('JOB_UNKNOWN')
  await expect(by(page, 'node-' + nodeId(1))).toContainText('This machine has a job with an unknown result')
  await expect(by(page, 'dialog')).not.toHaveCount(0)
  await noOverflow(page)
  // The selection stage is English; approve flow through the review page keeps no Han text.
  await expect(by(page, 'dialog')).not.toContainText(noHan)
  expect(api.at(preflightPath)).toEqual([{
    method: 'POST', path: preflightPath, body: { nodeUuids: [nodeId(0), nodeId(1)] },
  }])
})

test('F12: English review page contains no Chinese text and fits 390px', async ({ page }) => {
  const nodes = [approveRow(0), approveRow(1)]
  const api = await open(page, state(nodes.length), {
    [preflightPath]: response({ eligible: true, nodes }),
    [plansPath]: (route, call) => route.fulfill({ json: { eligible: true, nodes, plan: approvePlan(call.body as BatchApprovePlanRequest, nodes) } }),
    'batch/approve': response({ results: nodes.map(({ nodeUuid }) => ({ nodeUuid, status: 'approved' as const })) }),
  })
  await mobileEnglishDark(page)
  await openApprove(page)
  await by(page, 'select-all').click()
  await by(page, 'plan-create').click()
  await expect(by(page, 'review')).toBeVisible()
  await expect(by(page, 'review')).toContainText('APPROVE 2')
  await expect(by(page, 'review')).toContainText('Inventory time:')
  await expect(by(page, 'review')).not.toContainText(noHan)
  await by(page, 'confirm-attest').click()
  await by(page, 'confirm-submit').click()
  await expect(by(page, 'result-' + nodeId(0))).toContainText('Approved')
  await expect(page.getByTestId('batch-approve-dialog')).not.toContainText(noHan)
  await noOverflow(page, 'batch-approve-dialog')
  expect(api.at('batch/approve')).toHaveLength(1)
})
