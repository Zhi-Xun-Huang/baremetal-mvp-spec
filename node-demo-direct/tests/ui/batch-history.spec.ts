import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRunStatus,
  DemoState,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const autoChainId = '00000000-0000-4000-8000-000000000201'
const noHan = /\p{Script=Han}/u

const nodeId = (i: number) => '00000000-0000-4000-8000-00000000000' + i
const isoAt = (minutesOffset: number) =>
  new Date(Date.UTC(2026, 10, 18, 1, 0, 0) + minutesOffset * 60_000).toISOString()

function makeState(batchAutoDeploy = false): DemoState {
  const machine: DemoState['machine'] = {
    id: nodeId(0),
    name: 'Synthetic node 0',
    vendor: 'Synthetic',
    model: 'Fixture',
    serial: 'SYN-0',
    managementIp: '192.0.2.20',
    deploymentIp: '10.89.8.11',
    mac: '02:00:00:00:00:00',
    bmcUrl: '',
    cpu: 'Synthetic CPU',
    cpuThreads: 8,
    memoryGiB: 32,
    gpus: [],
    disks: [],
    provisionState: 'manageable',
    powerState: 'power off',
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true,
    machine,
    assets: [{ machine, readOnly: false, note: '' }],
    connection: { connected: true, checkedAt: isoAt(0), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      batchIp: true,
      batchPrepare: true,
      batchInspect: true,
      batchErase: true,
      batchReady: true,
      batchDeploy: true,
      batchDispatch: true,
      batchAccept: true,
      batchRecycle: true,
      batchCycle: true,
      batchAutoDeploy,
    },
    stages: [],
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: isoAt(0),
    catalog: { images: [], checkedAt: isoAt(0), error: null, notice: '' },
  }
}

function makeBatch(
  batchId: string,
  action: BatchDeployBatch['action'],
  status: BatchRunStatus,
  confirmedAt: string,
  memberCount = 1,
): BatchDeployBatch {
  const allStatuses: BatchMemberStatus[] = [
    'pending',
    'admitting',
    'running',
    'blocked',
    'succeeded',
    'failed',
    'unknown',
    'cancelled',
  ]
  const memberStatus: BatchMemberStatus =
    status === 'completed'
      ? 'succeeded'
      : status === 'needs_reconciliation' || status === 'paused_restart'
        ? 'unknown'
        : 'running'
  return {
    action,
    batchId,
    planId: 'plan-' + batchId,
    digest: '1'.repeat(64),
    status,
    operator: 'synthetic',
    confirmedAt,
    dispatchDeadlineAt: isoAt(999),
    stopReason: null,
    cancelledAt: null,
    counts: Object.fromEntries(
      allStatuses.map(s => [s, s === memberStatus ? memberCount : 0]),
    ) as BatchDeployBatch['counts'],
    unresolvedCount: ['running', 'unknown'].includes(memberStatus) ? memberCount : 0,
    reconciling: false,
    concurrency: 1,
    ipaBaseline: {},
    members: Array.from({ length: memberCount }, (_, idx) => ({
      nodeUuid: nodeId(idx),
      nodeName: 'Synthetic node ' + idx,
      cycleNumber: 1,
      profileHash: 'p',
      snapshotHash: 's',
      warnings: [],
      memberId: `m-${batchId}-${idx}`,
      status: memberStatus,
      childPlanId: null,
      jobId: null,
      resultCode: null,
      startedAt: null,
      finishedAt: null,
      message: null,
    })),
  }
}

async function setupApp(
  page: Page,
  opts: {
    batches?: BatchDeployBatch[]
    batchAutoDeploy?: boolean
    autoChain?: BatchAutoDeployStatus
  } = {},
) {
  const control = {
    batches: opts.batches ?? [],
    writeCalls: [] as string[],
  }
  const initial = makeState(opts.batchAutoDeploy ?? false)

  if (opts.autoChain) {
    await page.addInitScript(
      ({ k, v }) => sessionStorage.setItem(k, v),
      { k: AUTO_CHAIN_KEY, v: autoChainId },
    )
  }

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    if (req.method() !== 'GET' && !['bootstrap', 'images'].includes(path)) {
      control.writeCalls.push(`${req.method()} ${path}`)
    }
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: initial } })
    if (path === 'state' || path === 'images') return route.fulfill({ json: initial })
    if (path === 'batch-deploy/batches') {
      return route.fulfill({ json: { batches: control.batches, defaultTemplate: '#cloud-config\n' } })
    }
    if (path === `batch/auto-deploy/${autoChainId}` && opts.autoChain) {
      return route.fulfill({ json: opts.autoChain })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route: ' + path } })
  })

  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return control
}

test('initial load selects newest batch; manual selection persists across polls until an unseen new batch arrives without triggering writes', async ({ page }) => {
  await page.clock.install()
  const oldErase = makeBatch('old-eras', 'batch_erase', 'completed', isoAt(10))
  const newDeploy = makeBatch('new-depl', 'batch_deploy', 'dispatching', isoAt(20))

  // Intentionally put older batch first in array to verify newest-by-time selection on first load
  const c = await setupApp(page, { batches: [oldErase, newDeploy] })
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText('new-depl')
  await expect(board).toContainText('批次部署看板')

  // Operator manually selects the older batch
  await page.getByTestId('batch-history-select').click()
  const popper = page.locator('.el-select-dropdown.batch-history-popper:visible')
  await popper.getByRole('option', { name: /#old-eras/ }).click()
  await expect(board).toContainText('old-eras')
  await expect(board).toContainText('批次擦除看板')

  // Subsequent poll updates existing batch metadata without any new batch ID -> must NOT switch away
  c.batches = [
    makeBatch('old-eras', 'batch_erase', 'completed', isoAt(10), 2),
    makeBatch('new-depl', 'batch_deploy', 'dispatching', isoAt(20), 1),
  ]
  await page.clock.runFor(6000)
  await expect(board).toContainText('old-eras')
  await expect(board).toContainText('總計 2 台')

  // A brand-new unseen batch arrives (initiated externally) -> auto-switches to it
  const thirdInspect = makeBatch('ext-insp', 'batch_inspect', 'dispatching', isoAt(30))
  c.batches = [oldErase, newDeploy, thirdInspect]
  await page.clock.runFor(6000)
  await expect(board).toContainText('ext-insp')
  await expect(board).toContainText('批次盤點看板')

  // Auto-switching must never fire any write operations
  expect(c.writeCalls).toEqual([])
})

test('dropdown renders all 7 step names, UTC+8 time, status, node count, and sorts active/reconciling batches first with color markers', async ({ page }) => {
  const batches: BatchDeployBatch[] = [
    makeBatch('fin-recy', 'batch_recycle', 'completed', isoAt(50), 2),
    makeBatch('fin-prep', 'batch_prepare', 'partial', isoAt(40), 3),
    makeBatch('fin-read', 'batch_ready', 'cancelled', isoAt(30), 1),
    makeBatch('act-conf', 'batch_ip', 'confirmed', isoAt(10), 2),
    makeBatch('act-disp', 'batch_deploy', 'dispatching', isoAt(15), 4),
    makeBatch('act-paus', 'batch_erase', 'paused_restart', isoAt(12), 1),
    makeBatch('act-reco', 'batch_inspect', 'needs_reconciliation', isoAt(20), 5),
  ]

  await setupApp(page, { batches })
  await page.getByTestId('batch-history-select').click()
  const popper = page.locator('.el-select-dropdown.batch-history-popper:visible')
  const options = popper.locator('.el-select-dropdown__item')
  await expect(options).toHaveCount(7)

  const texts = await options.allInnerTexts()
  const idsInOrder = texts.map(t => /#([a-z0-9-]{8})/.exec(t)?.[1])
  expect(idsInOrder).toEqual([
    'act-reco', // active/reconcile tier, ts 20
    'act-disp', // active/reconcile tier, ts 15
    'act-paus', // active/reconcile tier, ts 12
    'act-conf', // active/reconcile tier, ts 10
    'fin-recy', // finished tier, ts 50
    'fin-prep', // finished tier, ts 40
    'fin-read', // finished tier, ts 30
  ])

  // Verify step names, UTC+8 time, status, node count
  expect(texts[0]).toContain('盤點')
  expect(texts[0]).toContain('UTC+8')
  expect(texts[0]).toContain('待核對或收尾')
  expect(texts[0]).toContain('5 台')
  expect(texts[1]).toContain('部署')
  expect(texts[1]).toContain('4 台')
  expect(texts[2]).toContain('擦除')
  expect(texts[3]).toContain('設定 IP')
  expect(texts[4]).toContain('退役回收')
  expect(texts[5]).toContain('回收至可管理')
  expect(texts[6]).toContain('網路準備')

  // Verify priority & reconciliation color marker classes
  await expect(options.nth(0)).toHaveClass(/is-priority-option/)
  await expect(options.nth(0)).toHaveClass(/is-reconcile-option/)
  await expect(options.nth(1)).toHaveClass(/is-priority-option/)
  await expect(options.nth(4)).not.toHaveClass(/is-priority-option/)
})

test('defaults to 20 items, expands via Show more, and keeps selected old batch visible even when pushed past top 20', async ({ page }) => {
  await page.clock.install()
  const batches: BatchDeployBatch[] = Array.from({ length: 25 }, (_, i) => {
    const num = String(i + 1).padStart(2, '0')
    return makeBatch(`hist-${num}x`, 'batch_deploy', i === 24 ? 'dispatching' : 'completed', isoAt(i + 1))
  }).reverse() // hist-25x (newest, dispatching) down to hist-01x (oldest)

  const c = await setupApp(page, { batches })
  const select = page.getByTestId('batch-history-select')
  await select.click()
  const popper = page.locator('.el-select-dropdown.batch-history-popper:visible')

  // Default 20 options + "Show more (5 more)" button
  await expect(popper.locator('.el-select-dropdown__item')).toHaveCount(20)
  const showMoreBtn = popper.getByTestId('batch-history-show-more')
  await expect(showMoreBtn).toContainText('顯示更多（還有 5 筆）')

  // Select the 20th visible item (hist-06x)
  await popper.getByRole('option', { name: /#hist-06x/ }).click()
  await expect(page.getByTestId('batch-board')).toContainText('hist-06x')

  // An older batch (hist-02x) transitions to needs_reconciliation -> moves to priority tier (index 1),
  // pushing selected hist-06x to index 20 (outside top 20). Selected batch MUST still appear!
  c.batches = c.batches.map(b =>
    b.batchId === 'hist-02x' ? { ...b, status: 'needs_reconciliation' } : b,
  )
  await page.clock.runFor(6000)

  // Trigger display must keep formatted summary (not raw batchId) and dropdown must list top 20 + hist-06x (21 total)
  await expect(select).toContainText('部署')
  await select.click()
  await expect(popper.locator('.el-select-dropdown__item')).toHaveCount(21)
  await expect(popper.getByRole('option', { name: /#hist-06x/ })).toBeVisible()
  await expect(popper.getByTestId('batch-history-show-more')).toContainText('顯示更多（還有 4 筆）')

  // Clicking Show more expands remaining entries without closing dropdown
  await popper.getByTestId('batch-history-show-more').click()
  await expect(popper.locator('.el-select-dropdown__item')).toHaveCount(25)
  await expect(popper.getByTestId('batch-history-show-more')).toHaveCount(0)
  await expect(popper.getByRole('option', { name: /#hist-01x/ })).toBeVisible()
})

test('step filter narrows dropdown list and selects newest matching batch when current selection is excluded', async ({ page }) => {
  const batches: BatchDeployBatch[] = [
    makeBatch('dep-new1', 'batch_deploy', 'completed', isoAt(30)),
    makeBatch('era-old1', 'batch_erase', 'completed', isoAt(10)),
    makeBatch('era-new1', 'batch_erase', 'completed', isoAt(25)),
    makeBatch('ins-one1', 'batch_inspect', 'completed', isoAt(20)),
  ]

  await setupApp(page, { batches })
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText('dep-new1')

  // Filter to Erase -> current (deploy) excluded, so switches to newest Erase (era-new1)
  const filter = page.getByTestId('batch-step-filter')
  await filter.click()
  await page.locator('.el-select-dropdown:visible').getByRole('option', { name: '擦除' }).click()
  await expect(board).toContainText('era-new1')
  await expect(board).toContainText('批次擦除看板')

  // Batch selector now lists only Erase batches
  await page.getByTestId('batch-history-select').click()
  const popper = page.locator('.el-select-dropdown.batch-history-popper:visible')
  await expect(popper.locator('.el-select-dropdown__item')).toHaveCount(2)
  await expect(popper.getByRole('option', { name: /#era-new1/ })).toBeVisible()
  await expect(popper.getByRole('option', { name: /#era-old1/ })).toBeVisible()
  await page.keyboard.press('Escape')

  // Filter to an action with 0 records -> keeps current board visible and shows empty state in dropdown
  await filter.click()
  await page.locator('.el-select-dropdown:visible').getByRole('option', { name: '網路準備' }).click()
  await expect(board).toContainText('era-new1')
  await page.getByTestId('batch-history-select').click()
  await expect(popper).toContainText('此步驟目前沒有批次紀錄')
  await page.keyboard.press('Escape')

  // Back to All -> all 4 batches listed again
  await filter.click()
  await page.locator('.el-select-dropdown:visible').getByRole('option', { name: '全部步驟' }).click()
  await page.getByTestId('batch-history-select').click()
  await expect(popper.locator('.el-select-dropdown__item')).toHaveCount(4)
})

test('embedded board inside auto-deploy card does not show filter, history select, or Show more', async ({ page }) => {
  const stepBatch = makeBatch('chain-in', 'batch_inspect', 'needs_reconciliation', isoAt(10))
  const autoChain: BatchAutoDeployStatus = {
    chainId: autoChainId,
    planId: 'plan-auto-1',
    phase: 'needs_reconciliation',
    deadline: isoAt(99),
    stageDeadline: isoAt(99),
    reason: null,
    message: null,
    steps: [{ stage: 'inspect', status: 'needs_reconciliation', batchId: stepBatch.batchId, batch: null }],
    members: [
      {
        nodeUuid: nodeId(0),
        hostname: 'rack-01',
        expectedIp: '10.89.8.11',
        stage: 'inspect',
        status: 'unknown',
        exclusion: null,
      },
    ],
  }

  await setupApp(page, { batchAutoDeploy: true, batches: [stepBatch], autoChain })
  await page.getByTestId('batch-auto-deploy-step-toggle-inspect').click()

  const embedded = page.getByTestId('batch-auto-deploy-embedded-board')
  await expect(embedded.getByTestId('batch-board')).toBeVisible()
  await expect(embedded.getByTestId('batch-step-filter')).toHaveCount(0)
  await expect(embedded.getByTestId('batch-history-select')).toHaveCount(0)
  await expect(embedded.getByTestId('batch-history-show-more')).toHaveCount(0)
})

test('English dark theme at 390px renders filter, dropdown, UTC+8, and Show more without Chinese or horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const batches: BatchDeployBatch[] = [
    makeBatch('en-rec01', 'batch_inspect', 'needs_reconciliation', isoAt(1), 2),
    ...Array.from({ length: 22 }, (_, i) =>
      makeBatch(`en-dep${String(i + 1).padStart(2, '0')}`, 'batch_deploy', 'completed', isoAt(i + 2), 1),
    ),
  ]

  await setupApp(page, { batches })
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  const board = page.getByTestId('batch-board')
  await expect(board).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth)),
  ).toBeLessThanOrEqual(1)

  await page.getByTestId('batch-history-select').click()
  const popper = page.locator('.el-select-dropdown.batch-history-popper:visible')
  await expect(popper).toBeVisible()
  await expect(popper).not.toContainText(noHan)
  await expect(popper).toContainText('UTC+8')
  await expect(popper.getByTestId('batch-history-show-more')).toContainText('Show more (3 more)')

  await expect.poll(() =>
    popper.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return Math.max(rect.right - window.innerWidth, -rect.left, el.scrollWidth - el.clientWidth)
    }),
  ).toBeLessThanOrEqual(1)
})
