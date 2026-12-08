import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  ActionId,
  BatchActionType,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  DemoState,
  Stage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}

const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

function makeStages(): Stage[] {
  const defs: Array<{ id: ActionId; title: string; buttonLabel: string; destructive?: boolean }> = [
    { id: 'enroll', title: '入庫建檔', buttonLabel: '入庫建檔' },
    { id: 'prepare', title: '準備機器', buttonLabel: '準備機器' },
    { id: 'inspect', title: '硬體盤點', buttonLabel: '硬體盤點' },
    { id: 'erase', title: '完整磁碟擦除', buttonLabel: '完整磁碟擦除', destructive: true },
    { id: 'ready', title: '部署準備', buttonLabel: '部署準備' },
    { id: 'deploy', title: '部署作業系統', buttonLabel: '部署作業系統', destructive: true },
    { id: 'accept', title: '交付驗收', buttonLabel: '交付驗收' },
    { id: 'recycle', title: '退役回收', buttonLabel: '退役回收', destructive: true },
    { id: 'decommission', title: '退出並刪除機器', buttonLabel: '退出並刪除機器', destructive: true },
  ]
  return defs.map(def => ({
    id: def.id,
    title: def.title,
    buttonLabel: def.buttonLabel,
    description: def.title,
    reason: '',
    destructive: Boolean(def.destructive),
    enabled: def.id === 'inspect',
    status: def.id === 'inspect' ? 'ready' : 'pending',
  }))
}

function makeState(opts: {
  capabilities?: Partial<DemoState['capabilities']>
  nodeCount?: number
} = {}): DemoState {
  const count = opts.nodeCount ?? 3
  const assets = Array.from({ length: count }, (_, i) => ({
    machine: {
      id: nodeId(i),
      name: `SYN-MERGE-${i + 1}`,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: `SYN-M-${i + 1}`,
      managementIp: `192.0.2.${40 + i}`,
      deploymentIp: `10.89.11.${21 + i}`,
      mac: `02:00:00:00:05:${String(i + 1).padStart(2, '0')}`,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [{
        model: `Synthetic NVMe ${i + 1}`,
        serial: `SYN-DISK-${i + 1}`,
        wwn: `eui.0000000000000000000000000000010${i + 1}`,
        sizeBytes: 1e12,
        role: '',
      }],
      provisionState: 'manageable',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    },
    readOnly: false,
    note: '',
  }))

  return {
    fleetEnabled: true,
    machine: assets[0]!.machine,
    assets,
    connection: { connected: true, checkedAt: stamp(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      batchPrepare: true,
      batchInspect: true,
      batchApprove: true,
      batchErase: true,
      batchIp: true,
      batchReady: true,
      batchDeploy: true,
      batchDispatch: true,
      batchAccept: true,
      batchRecycle: true,
      batchCycle: true,
      batchAutoDeploy: true,
      ...opts.capabilities,
    },
    stages: makeStages(),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: {
      images: [{ id: 'img-syn-1', name: 'Ubuntu 22.04 Synthetic', sizeBytes: 2e9, status: 'active' }],
      checkedAt: stamp(),
      error: null,
      notice: '',
    },
  }
}

function makeBatch(
  batchId: string,
  action: BatchActionType,
  status: BatchDeployBatch['status'],
  members: Array<{ index: number; status: BatchMemberStatus }>,
): BatchDeployBatch {
  const now = stamp()
  const statuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
  const rows = members.map(m => ({
    nodeUuid: nodeId(m.index),
    nodeName: `SYN-MERGE-${m.index + 1}`,
    cycleNumber: 1,
    profileHash: 'p',
    snapshotHash: 's',
    warnings: [],
    memberId: `m-${batchId}-${m.index}`,
    status: m.status,
    childPlanId: null,
    jobId: `job-${batchId}-${m.index}`,
    resultCode: m.status === 'failed' ? 'STEP_FAILED' : null,
    startedAt: now,
    finishedAt: ['succeeded', 'failed', 'unknown', 'blocked', 'cancelled'].includes(m.status) ? now : null,
    message: m.status === 'failed' ? 'Synthetic failure' : null,
  }))
  const counts = Object.fromEntries(statuses.map(s => [s, rows.filter(r => r.status === s).length])) as BatchDeployBatch['counts']
  return {
    batchId,
    action,
    planId: `plan-${batchId}`,
    digest: '1'.repeat(64),
    status,
    operator: 'synthetic',
    confirmedAt: now,
    dispatchDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    stopReason: null,
    cancelledAt: null,
    counts,
    unresolvedCount: 0,
    reconciling: false,
    concurrency: 2,
    ipaBaseline: {},
    members: rows,
  }
}

function makeAutoChain(
  chainId: string,
  phase: BatchAutoDeployStatus['phase'],
  memberDeployStatuses: Array<{ index: number; status: BatchMemberStatus }>,
): BatchAutoDeployStatus {
  const now = stamp()
  return {
    chainId,
    planId: `plan-${chainId}`,
    phase,
    stageDeadline: new Date(Date.now() + 30 * 60_000).toISOString(),
    deadline: new Date(Date.now() + 90 * 60_000).toISOString(),
    message: null,
    reason: null,
    steps: [
      { stage: 'inspect', status: 'completed', batchId: 'b-chain-inspect', batch: null },
      { stage: 'erase', status: 'completed', batchId: 'b-chain-erase', batch: null },
      { stage: 'ready', status: 'completed', batchId: 'b-chain-ready', batch: null },
      { stage: 'deploy', status: phase === 'running' ? 'dispatching' : 'completed', batchId: 'b-chain-deploy', batch: null },
    ],
    members: memberDeployStatuses.map(m => ({
      nodeUuid: nodeId(m.index),
      hostname: `syn-merge-${m.index + 1}`,
      expectedIp: `10.89.11.${21 + m.index}`,
      stage: 'deploy' as const,
      status: m.status,
      exclusion: null,
    })),
  }
}

async function mountMergedApp(
  page: Page,
  opts: {
    capabilities?: Partial<DemoState['capabilities']>
    nodeCount?: number
    initialNodeIndex?: number
    initialWorkset?: string[]
    batches?: BatchDeployBatch[]
    batchesSequence?: BatchDeployBatch[][]
    chain?: BatchAutoDeployStatus | null
    chainSequence?: BatchAutoDeployStatus[]
    storedTab?: string
    cycle?: DemoState['cycle']
  } = {},
) {
  const baseState = { ...makeState({ capabilities: opts.capabilities, nodeCount: opts.nodeCount }), ...(opts.cycle ? { cycle: opts.cycle } : {}) }
  const initialIndex = opts.initialNodeIndex ?? 0
  let currentNodeId = baseState.assets[initialIndex]?.machine.id ?? baseState.machine.id
  const stateFor = (targetId: string): DemoState => {
    const entry = baseState.assets.find(a => a.machine.id === targetId) ?? baseState.assets[0]!
    return { ...baseState, machine: entry.machine }
  }
  const apiCalls: Array<{ method: string; path: string; nodeHeader: string }> = []
  let batchPollIdx = 0
  let chainPollIdx = 0

  if (opts.storedTab || opts.chain || opts.chainSequence?.length || opts.initialWorkset) {
    const chainId = opts.chain?.chainId ?? opts.chainSequence?.[0]?.chainId ?? ''
    const storedTab = opts.storedTab ?? ''
    const worksetJson = opts.initialWorkset ? JSON.stringify(opts.initialWorkset) : ''
    await page.addInitScript(({ tab, activeChain, ws }) => {
      if (tab) sessionStorage.setItem('aidc-demo-tab', tab)
      if (activeChain) sessionStorage.setItem('aidc_active_auto_deploy_chain', activeChain)
      if (ws && !sessionStorage.getItem('aidc_batch_workset')) sessionStorage.setItem('aidc_batch_workset', ws)
    }, { tab: storedTab, activeChain: chainId, ws: worksetJson })
  }

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const nodeHeader = req.headers()['x-demo-node'] ?? ''
    apiCalls.push({ method: req.method(), path, nodeHeader })

    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: stateFor(currentNodeId) } })
    if (path === 'state' || path === 'refresh' || path === 'images') {
      if (nodeHeader && baseState.assets.some(a => a.machine.id === nodeHeader)) {
        currentNodeId = nodeHeader
      }
      return route.fulfill({ json: stateFor(currentNodeId) })
    }
    if (path === 'batch-deploy/batches') {
      const list = opts.batchesSequence
        ? opts.batchesSequence[Math.min(batchPollIdx++, opts.batchesSequence.length - 1)]!
        : (opts.batches ?? [])
      return route.fulfill({ json: { batches: list, defaultTemplate: '#cloud-config\nhostname: {{hostname}}\n' } })
    }
    if (path.startsWith('batch/auto-deploy/')) {
      const chainData = opts.chainSequence
        ? opts.chainSequence[Math.min(chainPollIdx++, opts.chainSequence.length - 1)]!
        : opts.chain
      if (chainData) return route.fulfill({ json: chainData })
      return route.fulfill({ status: 404, json: { error: 'not found' } })
    }
    if (path === 'deploy-subnet') {
      return route.fulfill({ json: { subnets: [], primarySubnetId: '' } })
    }
    return route.fulfill({ status: 404, json: { error: `unexpected ${path}` } })
  })

  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return { apiCalls }
}

test('batch tab is removed and stored batch tab falls back to flow', async ({ page }) => {
  await mountMergedApp(page, { storedTab: 'batch' })

  await expect(page.getByTestId('tab-batch')).toHaveCount(0)
  await expect(page.getByTestId('batch-mode-toggle')).toHaveCount(0)
  await expect(page.getByTestId('tab-flow')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('phase-enroll')).toBeVisible()
  // Empty batches + no active auto chain: progress section stays hidden.
  await expect(page.getByTestId('flow-progress-section')).toHaveCount(0)
})

async function openTargets(page: Page) {
  const toggle = page.getByTestId('machine-targets-toggle')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
  }
  await expect(page.getByTestId('machine-targets-panel')).toBeVisible()
}

async function closeTargets(page: Page) {
  const toggle = page.getByTestId('machine-targets-toggle')
  if ((await toggle.getAttribute('aria-expanded')) === 'true') {
    await toggle.click()
  }
  await expect(page.getByTestId('machine-targets-panel')).toHaveCount(0)
}

async function selectAllTargets(page: Page) {
  await openTargets(page)
  await page.getByTestId('machine-targets-all').click()
  await closeTargets(page)
}

async function selectViewMachine(page: Page, id: string) {
  await page.getByTestId('machine-view-select').click()
  await page.locator('.el-select-dropdown.machine-view-popper:visible').getByTestId(`machine-view-${id}`).click()
}

test('flow-run-all respects batchAutoDeploy capability and opens auto-deploy dialog for 1 or N targets', async ({ page }) => {
  await mountMergedApp(page, { capabilities: { batchAutoDeploy: false } })
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)

  await mountMergedApp(page, { capabilities: { batchAutoDeploy: true } })
  const runAll = page.getByTestId('phase-auto-deploy').getByTestId('flow-run-all')
  await expect(runAll).toBeVisible()
  await expect(runAll).toHaveText('自動部署（1 台）')

  await runAll.click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()
  await page.getByTestId('batch-auto-deploy-dialog').getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).not.toBeVisible()

  // Selecting all 3 machines updates the Auto-deploy target count and still opens the dialog.
  await selectAllTargets(page)
  await expect(runAll).toHaveText('自動部署（3 台）')
  await runAll.click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()
})

test('board and auto-deploy next-step buttons carry succeeded machines into MachineSelectBar and highlight target step without opening dialogs', async ({ page }) => {
  const inspectBatch = makeBatch('b-inspect-done', 'batch_inspect', 'partial', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'failed' },
    { index: 2, status: 'succeeded' },
  ])
  const completedChain = makeAutoChain('chain-done-1', 'completed', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'succeeded' },
  ])

  await mountMergedApp(page, {
    batches: [inspectBatch],
    chain: completedChain,
  })

  // Both AutoDeployProgress and BatchProgressBoard live in flow-progress-section below FlowPanel.
  const progressSection = page.getByTestId('flow-progress-section')
  await expect(progressSection).toBeVisible()
  await expect(progressSection.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  await expect(progressSection.getByTestId('batch-board')).toBeVisible()

  // Verify DOM order: progress section renders below FlowPanel's phase cards.
  const phaseBox = await page.getByTestId('phase-decommission').boundingBox()
  const progressBox = await progressSection.boundingBox()
  expect(phaseBox).not.toBeNull()
  expect(progressBox).not.toBeNull()
  expect(progressBox!.y).toBeGreaterThan(phaseBox!.y)

  // 1) Board "next step" (inspect -> erase): selects ONLY the 2 succeeded machines (0, 2), highlights phase-erase, opens NO dialog.
  await page.getByTestId('batch-next-step').click()
  await expect(page.getByTestId('batch-erase-dialog')).not.toBeVisible()
  await expect(page.getByTestId('machine-targets-count')).toContainText('2 / 3')
  await openTargets(page)
  await expect(page.getByTestId(`machine-target-${nodeId(0)}`).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(1)}`).locator('input[type="checkbox"]')).not.toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(2)}`).locator('input[type="checkbox"]')).toBeChecked()
  await closeTargets(page)
  await expect(page.getByTestId('phase-erase')).toHaveAttribute('data-highlighted', 'true')

  // 2) Board "next step approve" (3b disk approval): highlights flow-batch-approve and opens NO dialog.
  await page.getByTestId('batch-next-step-approve').click()
  await expect(page.getByTestId('batch-approve-dialog')).not.toBeVisible()
  await expect(page.getByTestId('phase-inspect').getByTestId('flow-batch-approve')).toHaveAttribute('data-highlighted', 'true')

  // 3) Auto-deploy "next accept": selects deployed machines (0, 1), highlights phase-accept, opens NO dialog.
  await page.getByTestId('batch-auto-deploy-next-accept').click()
  await expect(page.getByTestId('batch-accept-dialog')).not.toBeVisible()
  await expect(page.getByTestId('machine-targets-count')).toContainText('2 / 3')
  await openTargets(page)
  await expect(page.getByTestId(`machine-target-${nodeId(0)}`).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(1)}`).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(2)}`).locator('input[type="checkbox"]')).not.toBeChecked()
  await closeTargets(page)
  await expect(page.getByTestId('phase-accept')).toHaveAttribute('data-highlighted', 'true')
})

test('network and cycle board links scroll to and highlight the associated cards', async ({ page }) => {
  const members = [{ index: 0, status: 'succeeded' }, { index: 1, status: 'succeeded' }] as const
  await mountMergedApp(page, {
    batches: [
      makeBatch('b-ip-1', 'batch_ip', 'completed', [...members]),
      makeBatch('b-cyc-1', 'batch_recycle', 'completed', [...members]),
    ],
  })
  await page.getByTestId('batch-history-select').click()
  await page.getByRole('option', { name: /b-ip-1/ }).click()
  const next = page.getByTestId('batch-next-step')
  await expect(next).toContainText('第 5 步：批次網路準備')
  await next.click()
  const ready = page.getByTestId('phase-ready')
  await expect(ready.getByTestId('flow-batch-ip')).toBeEnabled()
  await expect(ready).toHaveAttribute('data-highlighted', 'true')
  await expect(ready).toBeInViewport()

  await page.getByTestId('batch-history-select').click()
  await page.getByRole('option', { name: /b-cyc-1/ }).click()
  await expect(next).toContainText('批次開始新一輪')
  await next.click()
  const cycle = page.getByTestId('phase-cycle')
  await expect(cycle.getByTestId('flow-batch-cycle')).toBeEnabled()
  await expect(cycle).toHaveAttribute('data-highlighted', 'true')
  await expect(cycle).toBeInViewport()
})

test('job alert deep link switches back to flow tab and focuses the completed batch', async ({ page }) => {
  const runningBatch = makeBatch('b-alert-1', 'batch_inspect', 'dispatching', [
    { index: 0, status: 'running' },
    { index: 1, status: 'pending' },
  ])
  const completedBatch = makeBatch('b-alert-1', 'batch_inspect', 'completed', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'succeeded' },
  ])

  await mountMergedApp(page, {
    batchesSequence: [[runningBatch], [completedBatch]],
  })

  // Switch away to burnin tab while batch is dispatching.
  await page.getByTestId('tab-burnin').click()
  await expect(page.getByTestId('tab-burnin')).toHaveAttribute('aria-selected', 'true')

  // Wait for the batch poll to observe completion and fire the job alert notification.
  const viewBtn = page.getByTestId('job-alert-view')
  await expect(viewBtn).toBeVisible({ timeout: 10000 })
  await viewBtn.click()

  await expect(page.getByTestId('tab-flow')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('flow-progress-section')).toBeVisible()
  await expect(page.getByTestId('batch-board')).toContainText('b-alert-1')
})

test('English dark mode at 390px has zero Chinese text and zero horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const inspectBatch = makeBatch('b-en-390', 'batch_inspect', 'completed', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'succeeded' },
  ])
  const chain = makeAutoChain('chain-en-390', 'completed', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'succeeded' },
  ])

  await mountMergedApp(page, { batches: [inspectBatch], chain })

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await selectAllTargets(page)

  await expect(page.getByTestId('phase-auto-deploy').getByTestId('flow-run-all')).toHaveText('Auto-deploy (3 machines)')
  await expect(page.getByTestId('flow-progress-section')).toBeVisible()

  const text = await page.evaluate(() => {
    const toggleText = document.querySelector('[data-testid="language-toggle"]')?.textContent?.trim() ?? ''
    const bodyText = document.body.innerText
    return toggleText ? bodyText.replace(toggleText, '') : bodyText
  })
  expect(text).not.toMatch(noHan)

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)

  // Step-by-step mode also renders 3b Disk approval cleanly in English dark 390px.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-batch-approve')).toContainText('3b Disk approval (3 machines)')
  const manualOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(manualOverflow).toBeLessThanOrEqual(0)
})

test('flow-run-all pre-ticks exact operation targets in BatchAutoDeployDialog for 1 and 3 targets', async ({ page }) => {
  await mountMergedApp(page)
  const checkOf = (i: number) => page.getByTestId(`batch-auto-deploy-check-${nodeId(i)}`).getByRole('checkbox')

  // Default 1 target (node 0): only node 0 is pre-ticked.
  await page.getByTestId('flow-run-all').click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()
  await expect(checkOf(0)).toBeChecked()
  await expect(checkOf(1)).not.toBeChecked()
  await expect(checkOf(2)).not.toBeChecked()
  await page.getByTestId('batch-auto-deploy-dialog').getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).not.toBeVisible()

  // Select 2 targets (node 0 and node 2): only 0 and 2 are pre-ticked, 1 stays unchecked.
  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(2)}`).click()
  await closeTargets(page)
  await page.getByTestId('flow-run-all').click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()
  await expect(checkOf(0)).toBeChecked()
  await expect(checkOf(1)).not.toBeChecked()
  await expect(checkOf(2)).toBeChecked()
  await page.getByTestId('batch-auto-deploy-dialog').getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).not.toBeVisible()

  // Select all 3 targets: all 3 are pre-ticked.
  await selectAllTargets(page)
  await page.getByTestId('flow-run-all').click()
  await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()
  await expect(checkOf(0)).toBeChecked()
  await expect(checkOf(1)).toBeChecked()
  await expect(checkOf(2)).toBeChecked()
})

test('single target mismatch shows flow-target-mismatch and blocks single-node step without sending API', async ({ page }) => {
  // View node 1 (B), tick node 0 (A) only.
  const { apiCalls } = await mountMergedApp(page, { initialNodeIndex: 1 })
  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(0)}`).click()
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await closeTargets(page)

  await expect(page.getByTestId('flow-target-mismatch')).toBeVisible()
  const countBefore = apiCalls.length

  await page.getByTestId('flow-mode-manual').click()
  await page.getByTestId('phase-inspect').getByRole('button').click()
  await expect(page.locator('.el-message--warning')).toContainText('勾選的那台不是目前檢視的機器')
  await expect(page.getByTestId('confirm-dialog')).toHaveCount(0)
  await expect(page.getByTestId('batch-inspect-dialog')).not.toBeVisible()
  expect(apiCalls.slice(countBefore)).toEqual([])
})

test('single target mismatch also blocks start-cycle on phase-cycle without opening confirm box or calling API', async ({ page }) => {
  const { apiCalls } = await mountMergedApp(page, {
    initialNodeIndex: 1,
    cycle: { number: 1, canStartNext: true, decommissioned: false, history: [] },
  })
  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(0)}`).click()
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await closeTargets(page)

  await expect(page.getByTestId('flow-target-mismatch')).toBeVisible()
  const startCycleBtn = page.getByTestId('phase-cycle').getByTestId('start-cycle')
  await expect(startCycleBtn).toBeVisible()
  const countBefore = apiCalls.length

  await startCycleBtn.click()
  await expect(page.locator('.el-message--warning')).toContainText('勾選的那台不是目前檢視的機器')
  await expect(page.locator('.el-message-box')).toHaveCount(0)
  expect(apiCalls.slice(countBefore)).toEqual([])
})

test('switching view clears single-node workset matching old view so target follows new view without mismatch', async ({ page }) => {
  await mountMergedApp(page, { initialNodeIndex: 0, initialWorkset: [nodeId(0)] })
  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 3')
  await expect(page.getByTestId('flow-target-mismatch')).toHaveCount(0)

  await selectViewMachine(page, nodeId(1))
  await expect(page.getByTestId('machine-card')).toContainText('SYN-MERGE-2')
  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 3')
  await openTargets(page)
  await expect(page.getByTestId(`machine-target-${nodeId(1)}`).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(0)}`).locator('input[type="checkbox"]')).not.toBeChecked()
  await closeTargets(page)
  await expect(page.getByTestId('flow-target-mismatch')).toHaveCount(0)
})

test('board next-step with 1 succeeded machine switches view to it once, selects only it, highlights erase, and opens no dialog', async ({ page }) => {
  const inspectBatch = makeBatch('b-inspect-one', 'batch_inspect', 'partial', [
    { index: 0, status: 'succeeded' },
    { index: 1, status: 'failed' },
  ])
  // Start viewing node 1 (B) while only node 0 (A) succeeded.
  const { apiCalls } = await mountMergedApp(page, { initialNodeIndex: 1, batches: [inspectBatch] })
  await expect(page.getByTestId('machine-card')).toContainText('SYN-MERGE-2')
  await expect(page.getByTestId('batch-next-step')).toBeVisible()

  const beforeSelectCalls = apiCalls.filter(c => c.path === 'state' && c.nodeHeader === nodeId(0)).length
  await page.getByTestId('batch-next-step').click()

  await expect(page.getByTestId('machine-card')).toContainText('SYN-MERGE-1')
  const selectCallsForA = apiCalls.filter(c => c.path === 'state' && c.nodeHeader === nodeId(0)).length - beforeSelectCalls
  expect(selectCallsForA).toBe(1)

  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 3')
  await openTargets(page)
  await expect(page.getByTestId(`machine-target-${nodeId(0)}`).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(1)}`).locator('input[type="checkbox"]')).not.toBeChecked()
  await expect(page.getByTestId(`machine-target-${nodeId(2)}`).locator('input[type="checkbox"]')).not.toBeChecked()
  await closeTargets(page)
  await expect(page.getByTestId('phase-erase')).toHaveAttribute('data-highlighted', 'true')
  await expect(page.getByTestId('flow-target-mismatch')).toHaveCount(0)
  await expect(page.getByTestId('batch-erase-dialog')).not.toBeVisible()
})

test('English mode renders flow-target-mismatch with no Chinese characters', async ({ page }) => {
  await mountMergedApp(page, { initialNodeIndex: 1 })
  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(0)}`).click()
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await closeTargets(page)
  await page.getByTestId('language-toggle').click()

  const notice = page.getByTestId('flow-target-mismatch')
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('The ticked machine is not the one on screen')
  await expect(notice).not.toContainText(noHan)
})
