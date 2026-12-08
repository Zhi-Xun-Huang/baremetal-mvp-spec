import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState, BatchDeployBatch, BatchRecyclePlan, BatchRecyclePlanRequest, BatchRecyclePreflightNode } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}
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
      batchReadyWithIp: true,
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
  const origin = activeOrigin()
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

const gatedSteps = [
  ['batchPrepare', 'phase-prepare', 'stage', 'batch/prepare'],
  ['batchInspect', 'phase-inspect', 'stage', 'batch/inspect'],
  ['batchErase', 'phase-erase', 'stage', 'batch/erase'],
  ['batchIp', 'flow-batch-ip', 'secondary', 'batch/ip'],
  ['batchReady', 'phase-ready', 'stage', 'batch/ready'],
  ['batchDeploy', 'phase-deploy', 'stage', 'batch-deploy'],
  ['batchAccept', 'phase-accept', 'stage', 'batch/accept'],
  ['batchRecycle', 'phase-recycle', 'stage', 'batch/recycle'],
  ['batchCycle', 'flow-batch-cycle', 'secondary', 'batch/cycle'],
] as const

for (const [flag, targetId, kind, route] of gatedSteps) {
  test('A1: ' + flag + ' off gates only its flow action and makes no call', async ({ page }) => {
    const initial = state(2)
    initial.capabilities[flag] = false
    const api = await open(page, initial)
    for (const [otherFlag, otherTargetId, otherKind] of gatedSteps) {
      const action = otherKind === 'stage'
        ? page.getByTestId(otherTargetId).getByRole('button',
          otherTargetId === 'phase-ready' ? { name: '部署準備（2 台）', exact: true } : undefined)
        : page.getByTestId(otherTargetId === 'flow-batch-ip' ? 'phase-ready' : 'phase-cycle').getByTestId(otherTargetId)
      if (otherFlag === flag) {
        if (otherKind === 'stage') await expect(action).toBeDisabled()
        else await expect(action).toHaveCount(0)
      } else {
        await expect(action).toBeEnabled()
      }
    }
    expect(api.calls.filter(call => call.path.startsWith(route) && call.path !== 'batch-deploy/batches')).toEqual([])
  })
}

function recycleRow(index: number, overrides: Partial<BatchRecyclePreflightNode> = {}): BatchRecyclePreflightNode {
  return {
    nodeUuid: nodeId(index), eligible: true, reasons: [], warnings: [], accepted: true, diskCount: 3,
    provisionState: 'active', powerState: 'power on', storageMode: 'direct', ...overrides,
  }
}

test('B2: preflight storage, acceptance, and precise failure messages', async ({ page }) => {
  const failures = [
    ['RECYCLE_STAGE_UNAVAILABLE', '本輪尚未完成開機與交付驗收', '本輪尚未完成開機與交付驗收'],
    ['RECYCLE_ACCEPTANCE_INVALID', '驗收紀錄不完整或不屬於這台機器的本輪流程，請先重新完成第 7 步驗收。', '驗收紀錄不完整或不屬於這台機器的本輪流程，請先重新完成第 7 步驗收。'],
    ['RECYCLE_RETRY_SINGLE_NODE', 'Synthetic retry message', '上次退役回收未完成，請到單機頁重新嘗試'],
    ['RECYCLE_DISKS_NOT_APPROVED', 'Synthetic storage message', '請先到單機頁核定這台的磁碟'],
    ['BATCH_DUPLICATE_BMC_SYSTEM', 'Synthetic BMC system collision for C and D', 'Synthetic BMC system collision for C and D'],
    ['BATCH_DUPLICATE_DISK_WWN', 'Synthetic WWN eui.0000000000000001 overlaps E and F', 'Synthetic WWN eui.0000000000000001 overlaps E and F'],
  ] as const
  const nodes = [
    recycleRow(0), recycleRow(1, { storageMode: 'raid1', diskCount: 5, powerState: 'power off' }),
    ...failures.map(([code, message], i) => recycleRow(i + 2, {
      eligible: false, accepted: i > 1, reasons: [{ code, message }],
    })),
  ]
  const api = await open(page, state(nodes.length), { 'batch/recycle/preflight': response({ eligible: false, nodes }) })
  await page.getByTestId('phase-recycle').getByRole('button').click()
  const row = (i: number) => page.getByTestId('batch-recycle-node-' + nodeId(i))
  for (const label of ['active', 'power on', '單碟', '3 顆核定磁碟', '已驗收']) await expect(row(0)).toContainText(label)
  for (const label of ['power off', 'OS RAID1（會先移除 RAID）', '5 顆核定磁碟']) await expect(row(1)).toContainText(label)
  await expect(row(2)).toContainText('未驗收')
  await expect(row(2)).toContainText('請先完成第 7 步驗收')
  for (const [index, [code, , shown]] of failures.entries()) {
    const reason = page.getByTestId('batch-recycle-reasons-' + nodeId(index + 2))
    await expect(reason).toContainText(code)
    await expect(reason).toContainText(shown)
    await expect(row(index + 2).getByRole('checkbox')).toBeDisabled()
  }
  expect(api.at('batch/recycle/preflight')).toEqual([{
    method: 'POST', path: 'batch/recycle/preflight', body: { nodeUuids: nodes.map(row => row.nodeUuid) },
  }])
})

function recyclePlan(body: BatchRecyclePlanRequest, revision: number, nodes: BatchRecyclePreflightNode[]): BatchRecyclePlan {
  return {
    action: 'batch_recycle', id: 'recycle-plan-' + revision, digest: String(revision).repeat(64),
    confirmation: 'RECYCLE ' + revision, createdBy: 'synthetic', createdAt: now(), expiresAt: expires(),
    forceOffFallback: Boolean(body.forceOffFallback), concurrency: body.concurrency!, ipaBaseline: {},
    members: body.members.map(({ nodeUuid }) => {
      const row = nodes.find(node => node.nodeUuid === nodeUuid)!
      return {
        nodeUuid, nodeName: nodeUuid, cycleNumber: 1, profileHash: 'profile', snapshotHash: 'snapshot',
        provisionState: row.provisionState, powerState: row.powerState, storageMode: row.storageMode!,
        storageApproval: { diskWwns: [], reportSha256: null }, inventoryHash: 'inventory',
        diskCount: row.diskCount, accepted: row.accepted, warnings: [],
      }
    }),
  }
}

test('B3: freeze default, replace the plan after changing fallback, and send exact consent', async ({ page }) => {
  const nodes = [recycleRow(0), recycleRow(1, { storageMode: 'raid1' })]
  let revision = 0
  const api = await open(page, state(2), {
    'batch/recycle/preflight': response({ eligible: true, nodes }),
    'batch/recycle/plans': (route, call) => route.fulfill({ json: {
      eligible: true, nodes, plan: recyclePlan(call.body as BatchRecyclePlanRequest, ++revision, nodes),
    } }),
    'batch-deploy/execute': route => route.fulfill({ status: 202, json: { batchId: 'synthetic-recycle' } }),
  })
  const by = (id: string) => page.getByTestId('batch-recycle-' + id)
  await page.getByTestId('phase-recycle').getByRole('button').click()
  const selectAll = by('select-all')
  await expect(selectAll.getByRole('checkbox')).toBeEnabled()
  if (await selectAll.getByRole('checkbox').isChecked()) await selectAll.click()
  const fallback = by('force-off')
  await expect(fallback.getByRole('checkbox')).not.toBeChecked()
  await by('select-all').click()
  await by('plan-create').click()
  await expect(by('review')).toContainText('recycle-plan-1')
  await by('confirm-window').click()
  await by('confirm-overwrite').click()
  await expect(by('confirm-submit')).toBeEnabled()
  await by('back').click()
  await fallback.click()
  await expect(by('review')).toHaveCount(0)
  await by('plan-create').click()
  await expect(by('review')).toContainText('recycle-plan-2')
  expect(api.at('batch/recycle/plans').map(({ method, body }) => ({ method, body }))).toEqual([false, true].map(forceOffFallback => ({
    method: 'POST', body: { members: [{ nodeUuid: nodeId(0) }, { nodeUuid: nodeId(1) }], concurrency: 2, forceOffFallback },
  })))
  await expect(by('review')).toContainText('永久清除')
  await expect(by('review')).toContainText('完成後每台仍需「開始新一輪」')
  await expect(by('review').getByRole('textbox')).toHaveCount(0)
  await expect(by('confirm-submit')).toBeDisabled()
  await by('confirm-window').click()
  await expect(by('confirm-submit')).toBeDisabled()
  await by('confirm-overwrite').click()
  await by('confirm-window').click()
  await expect(by('confirm-submit')).toBeDisabled()
  await by('confirm-window').click()
  await by('confirm-submit').click()
  expect(api.at('batch-deploy/execute')).toEqual([{
    path: 'batch-deploy/execute', method: 'POST', body: {
      planId: 'recycle-plan-2', digest: '2'.repeat(64), confirmation: 'RECYCLE 2',
      exclusiveWindow: true, overwriteDisks: true, idempotencyKey: expect.stringMatching(uuid),
    },
  }])
})

test('B4: recycle board presents action-specific state, fallback and reason', async ({ page }) => {
  const plan = recyclePlan({ members: [{ nodeUuid: nodeId(0) }], concurrency: 1, forceOffFallback: true }, 1, [recycleRow(0)])
  const batch: BatchDeployBatch = {
    action: 'batch_recycle', batchId: 'synthetic-recycle', planId: plan.id, digest: plan.digest,
    status: 'partial', operator: 'synthetic', confirmedAt: now(), dispatchDeadlineAt: expires(), stopReason: null,
    cancelledAt: null, counts: { pending: 0, admitting: 0, running: 0, succeeded: 0, blocked: 0, failed: 1, unknown: 0, cancelled: 0 },
    unresolvedCount: 0, reconciling: false, concurrency: 1, ipaBaseline: {}, forceOffFallback: true,
    members: [{
      ...plan.members[0]!, memberId: 'member-A', status: 'failed', childPlanId: null, jobId: null,
      resultCode: 'BATCH_RECYCLE_FAILED', startedAt: now(), finishedAt: now(), message: null,
    }],
  }
  await open(page, state(1), {
    'batch-deploy/batches': response({ batches: [batch], defaultTemplate: '' }),
    'batch-deploy/batches/synthetic-recycle': response(batch),
  })
  const board = page.getByTestId('batch-board')
  await expect(board.getByRole('heading', { name: '批次退役回收看板' })).toBeVisible()
  await expect(board.getByText('強制關機備援：開', { exact: true })).toBeVisible()
  const member = board.getByTestId('batch-member-' + nodeId(0))
  await expect(member.getByText('回收失敗', { exact: true })).toBeVisible()
  await expect(member).toContainText('退役回收失敗；請到單機頁查看')
})

async function openEnglishRecycle(page: Page) {
  const nodes = [
    recycleRow(0, { storageMode: 'raid1' }),
    recycleRow(1, { eligible: false, accepted: false, reasons: [{ code: 'RECYCLE_STAGE_UNAVAILABLE', message: 'Finish acceptance for node B first.' }] }),
  ]
  await open(page, state(2), {
    'batch/recycle/preflight': response({ eligible: false, nodes }),
    'batch/recycle/plans': response({ eligible: true, nodes, plan: recyclePlan({ members: [{ nodeUuid: nodeId(0) }], concurrency: 1 }, 1, nodes) }),
  })
  await mobileEnglishDark(page)
  await page.getByTestId('phase-recycle').getByRole('button').click()
  const dialog = page.getByTestId('batch-recycle-dialog')
  await expect(dialog).toContainText('Finish acceptance for node B first.')
  const selectAll = page.getByTestId('batch-recycle-select-all')
  if (await selectAll.getByRole('checkbox').isChecked()) {
    await selectAll.click()
  }
  return dialog
}

async function freezeEnglishRecycle(page: Page) {
  await page.getByTestId('batch-recycle-select-all').click()
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()
}

test('F12: recycle selection in English and both screens fit 390px in dark theme', async ({ page }) => {
  const dialog = await openEnglishRecycle(page)
  await expect(dialog).not.toContainText(noHan)
  await noOverflow(page, 'batch-recycle-dialog')
  await freezeEnglishRecycle(page)
  await noOverflow(page, 'batch-recycle-dialog')
})

test('F12: English recycle review contains no Chinese text', async ({ page }) => {
  const dialog = await openEnglishRecycle(page)
  await freezeEnglishRecycle(page)
  await expect(dialog).not.toContainText(noHan)
})
