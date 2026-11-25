import { test, expect, type Page } from '@playwright/test'
import type { ActionId, BurninLevel, BurninResult, BurninView, DemoState, Job, Stage } from '../../contracts/demo-api'

// Optional installed browser channel for offline environments without a bundled Chromium cache.
test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

const NODE_A_ID = '11111111-1111-4111-8111-111111111111'
const NODE_B_ID = '22222222-2222-4222-8222-222222222222'
const FINISHED_AT = '2026-11-19T02:30:00Z'

interface RecordedRequest {
  method: string
  path: string
  nodeHeader: string | null
  body: unknown
}

function makeMachine(id: string, name: string, ip: string, mac: string) {
  return {
    id,
    name,
    vendor: 'Synthetic',
    model: 'Fixture',
    serial: `SER-${name}`,
    managementIp: ip,
    mac,
    bmcUrl: `https://console.invalid/${name}`,
    cpu: 'Synthetic CPU',
    cpuThreads: 64,
    memoryGiB: 512,
    gpus: ['NVIDIA H100 80GB HBM3'],
    disks: [{ model: 'Synthetic SSD', serial: `DISK-${name}`, wwn: `eui.${name}`, sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'available',
    powerState: 'power off',
    lastError: null,
    raidInterface: 'redfish',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
}

function makeNodeState(opts: {
  id: string
  name: string
  ip?: string
  mac?: string
  burnin?: BurninView
  jobs?: Job[]
  fleetBlockers?: DemoState['fleetBlockers']
  updatedAt?: string
}): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machineA = makeMachine(NODE_A_ID, 'NODE-A', '192.0.2.10', '02:00:00:00:00:01')
  const machineB = makeMachine(NODE_B_ID, 'NODE-B', '192.0.2.11', '02:00:00:00:00:02')
  const machine = opts.id === NODE_B_ID ? machineB : makeMachine(opts.id, opts.name, opts.ip ?? '192.0.2.10', opts.mac ?? '02:00:00:00:00:01')

  return {
    machine,
    connection: { connected: true, checkedAt: opts.updatedAt ?? '2026-11-19T02:00:00Z', error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '單碟部署' },
    stages: ids.map((id, i) => ({
      id,
      title: names[i]!,
      buttonLabel: names[i]!,
      description: '合成測試步驟',
      reason: i < 5 ? '已完成' : '',
      destructive: ['erase', 'deploy', 'recycle'].includes(id),
      enabled: i === 5,
      status: i < 5 ? 'completed' : i === 5 ? 'ready' : 'pending',
    } as Stage)),
    configDrive: { id: 'baseline', sha256: 'a'.repeat(64), editable: true },
    jobs: opts.jobs ?? [],
    evidence: [],
    quarantine: false,
    updatedAt: opts.updatedAt ?? '2026-11-19T02:00:00Z',
    assets: [
      { machine: machineA, readOnly: false, note: '資產已登錄' },
      { machine: machineB, readOnly: false, note: '資產已登錄' },
    ],
    catalog: { images: [], checkedAt: '2026-11-19T02:00:00Z', error: null, notice: '' },
    fleetEnabled: true,
    fleetBlockers: opts.fleetBlockers ?? [],
    burnin: opts.burnin ?? {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: null,
      history: [],
    },
  }
}

function burninSummary(jobId: string, verdict: BurninResult['verdict'], level: BurninLevel = 2, finishedAt = FINISHED_AT): BurninResult {
  return {
    jobId,
    verdict,
    reasons: verdict === 'fail' ? ['DIAG_FAIL'] : [],
    level,
    startedAt: '2026-11-19T02:00:00Z',
    finishedAt,
    inventoryAt: '2026-11-19T01:00:00Z',
    image: { name: 'aidc-burnin', version: '2026.11' },
    gpus: [],
    skipped: [],
    reportAvailable: true,
  }
}

function burninJobRecord(
  id: string,
  action: 'burnin' | 'burnin_finish',
  status: Job['status'],
  opts: { result?: string; finishedAt?: string | null } = {},
): Job {
  return {
    id,
    action,
    title: action === 'burnin' ? 'GPU 跑測' : '結束 GPU 跑測',
    status,
    createdAt: '2026-11-19T02:00:00Z',
    finishedAt: opts.finishedAt === undefined ? (status === 'running' || status === 'queued' ? null : FINISHED_AT) : opts.finishedAt,
    result: opts.result ?? '',
    events: [],
  }
}

async function setVisibility(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

async function setupFleetApi(page: Page, initialNodes: Record<string, DemoState>, defaultNodeId = NODE_A_ID) {
  await page.addInitScript(() => {
    try { sessionStorage.setItem('aidc-demo-tab', 'flow') } catch { /* ignore */ }
  })
  const requests: RecordedRequest[] = []
  const control = {
    nodes: { ...initialNodes } as Record<string, DemoState>,
    failNodeState: new Set<string>(),
    delayRefresh: null as null | Promise<void>,
  }

  await page.route('**/demo-api/**', async route => {
    const req = route.request()
    const pathname = new URL(req.url()).pathname.replace(/^\/demo-api\//, '')
    const method = req.method()
    const nodeHeader = req.headers()['x-demo-node'] ?? null
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return null } })() : null
    requests.push({ method, path: pathname, nodeHeader, body })

    if (pathname === 'bootstrap') {
      await route.fulfill({ status: 200, json: { csrf: 'SYN-CSRF', state: control.nodes[defaultNodeId] } })
      return
    }
    if (pathname === 'images') {
      const target = nodeHeader && control.nodes[nodeHeader] ? control.nodes[nodeHeader] : control.nodes[defaultNodeId]
      await route.fulfill({ status: 200, json: target })
      return
    }
    if (pathname === 'refresh') {
      if (control.delayRefresh) await control.delayRefresh
      const target = nodeHeader && control.nodes[nodeHeader] ? control.nodes[nodeHeader] : control.nodes[defaultNodeId]
      await route.fulfill({ status: 200, json: target })
      return
    }
    if (pathname === 'state') {
      const targetId = nodeHeader || defaultNodeId
      if (control.failNodeState.has(targetId)) {
        await route.fulfill({ status: 500, json: { error: 'NODE_STATE_UNAVAILABLE' } })
        return
      }
      const target = control.nodes[targetId]
      if (!target) {
        await route.fulfill({ status: 404, json: { error: '找不到指定節點' } })
        return
      }
      await route.fulfill({ status: 200, json: target })
      return
    }
    await route.fulfill({ status: 500, json: { error: `UNEXPECTED_API_${method}_${pathname}` } })
  })

  return { requests, control }
}

const OUTCOME_CASES: Array<{
  name: string
  action: 'burnin' | 'burnin_finish'
  verdict: BurninResult['verdict']
  jobStatus: Job['status']
  expectedLabel: string
  expectedTone: 'success' | 'error' | 'warning'
}> = [
  { name: 'pass', action: 'burnin', verdict: 'pass', jobStatus: 'completed', expectedLabel: '通過', expectedTone: 'success' },
  { name: 'fail', action: 'burnin', verdict: 'fail', jobStatus: 'completed', expectedLabel: '失敗', expectedTone: 'error' },
  { name: 'incomplete', action: 'burnin', verdict: 'incomplete', jobStatus: 'completed', expectedLabel: '不完整', expectedTone: 'warning' },
  { name: 'burnin_finish', action: 'burnin_finish', verdict: 'pass', jobStatus: 'completed', expectedLabel: '已收尾', expectedTone: 'success' },
]

for (const scenario of OUTCOME_CASES) {
  test(`current machine ${scenario.name} transition alerts once, stays open until manually closed, and sends no writes`, async ({ page }) => {
    await page.clock.install()
    const jobId = `job-current-${scenario.name}`
    const runningNodeA = makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(jobId, scenario.action, 'running')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: false,
        finishEnabled: false,
        running: { jobId, level: 2, checkpoint: 'diag_running', startedAt: '2026-11-19T02:00:00Z', deadlineAt: '2026-11-19T02:45:00Z' },
        latest: null,
        history: [],
      },
      updatedAt: '2026-11-19T02:01:00Z',
    })
    const { requests, control } = await setupFleetApi(page, {
      [NODE_A_ID]: runningNodeA,
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    })

    await page.goto('/')
    await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)
    await expect.poll(() => requests.some(r => r.path === 'images')).toBe(true)
    const afterBootCount = requests.length

    control.nodes[NODE_A_ID] = makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(jobId, scenario.action, scenario.jobStatus)],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: true,
        finishEnabled: false,
        running: null,
        latest: burninSummary(jobId, scenario.verdict, 2, FINISHED_AT),
        history: [burninSummary(jobId, scenario.verdict, 2, FINISHED_AT)],
      },
      updatedAt: '2026-11-19T02:30:05Z',
    })

    await page.clock.runFor(5100)

    const notif = page.locator(`.el-notification.burnin-alert-notification.burnin-alert--${scenario.expectedTone}`)
    await expect(notif).toHaveCount(1)
    await expect(notif).toHaveClass(/right/)
    await expect(notif.getByTestId('burnin-alert-machine')).toHaveText('NODE-A')
    await expect(notif.getByTestId('burnin-alert-result')).toHaveText(scenario.expectedLabel)
    await expect(notif.getByTestId('burnin-alert-time')).toContainText('結束時間：')
    await expect(notif.getByTestId('burnin-alert-time')).toContainText('(UTC+8)')
    await expect(notif.getByTestId('burnin-alert-view')).toHaveText('查看結果')

    // Must not auto-dismiss after waiting well past default 4.5s duration.
    await page.clock.runFor(12_000)
    await expect(notif).toHaveCount(1)

    // No write requests during polling/alerting.
    const postAlertWrites = requests.slice(afterBootCount).filter(r => r.method !== 'GET')
    expect(postAlertWrites).toEqual([])

    // Manual close dismisses the notification.
    await notif.locator('.el-notification__closeBtn').click()
    await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)
  })
}

test('other machine burn-in disappearing from fleetBlockers performs read-only node state fetch and alerts', async ({ page }) => {
  await page.clock.install()
  const jobId = 'job-other-node-fail'
  const nodeAWithBlocker = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId, action: 'burnin', status: 'running' }],
    updatedAt: '2026-11-19T02:01:00Z',
  })
  const nodeBFinished = makeNodeState({
    id: NODE_B_ID,
    name: 'NODE-B',
    jobs: [burninJobRecord(jobId, 'burnin', 'completed')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: burninSummary(jobId, 'fail', 2, FINISHED_AT),
      history: [burninSummary(jobId, 'fail', 2, FINISHED_AT)],
    },
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })
  const { requests, control } = await setupFleetApi(page, {
    [NODE_A_ID]: nodeAWithBlocker,
    [NODE_B_ID]: nodeBFinished,
  })

  await page.goto('/')
  await expect.poll(() => requests.some(r => r.path === 'images')).toBe(true)
  const afterBootCount = requests.length

  // NODE-B finishes: blocker disappears on NODE-A poll.
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })

  await page.clock.runFor(5100)

  const notif = page.locator('.el-notification.burnin-alert-notification.burnin-alert--error')
  await expect(notif).toHaveCount(1)
  await expect(notif.getByTestId('burnin-alert-machine')).toHaveText('NODE-B')
  await expect(notif.getByTestId('burnin-alert-result')).toHaveText('失敗')
  await expect(notif.getByTestId('burnin-alert-time')).toContainText('(UTC+8)')

  // Verify read-only GET /demo-api/state with X-Demo-Node for NODE-B and zero writes.
  const sinceBoot = requests.slice(afterBootCount)
  expect(sinceBoot.some(r => r.method === 'GET' && r.path === 'state' && r.nodeHeader === NODE_B_ID)).toBe(true)
  expect(sinceBoot.filter(r => r.method !== 'GET')).toEqual([])

  // Active viewed machine must remain NODE-A until operator clicks 查看結果.
  await expect(page.locator('.machine-name')).toHaveText('NODE-A')
})

test('other machine read failure still shows fallback notification with warning tone and no writes', async ({ page }) => {
  await page.clock.install()
  const jobId = 'job-other-read-fail'
  const { requests, control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId, action: 'burnin', status: 'running' }],
      updatedAt: '2026-11-19T02:01:00Z',
    }),
    [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
  })
  control.failNodeState.add(NODE_B_ID)

  await page.goto('/')
  await expect.poll(() => requests.some(r => r.path === 'images')).toBe(true)
  const afterBootCount = requests.length

  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })

  await page.clock.runFor(5100)

  const notif = page.locator('.el-notification.burnin-alert-notification.burnin-alert--warning')
  await expect(notif).toHaveCount(1)
  await expect(notif.getByTestId('burnin-alert-fallback')).toHaveText('NODE-B 的跑測已結束，請查看結果')
  await expect(notif.getByTestId('burnin-alert-view')).toHaveText('查看結果')

  const sinceBoot = requests.slice(afterBootCount)
  expect(sinceBoot.some(r => r.method === 'GET' && r.path === 'state' && r.nodeHeader === NODE_B_ID)).toBe(true)
  expect(sinceBoot.filter(r => r.method !== 'GET')).toEqual([])
})

test('already-finished jobs on initial load or reload never alert, and a finished job alerts only once', async ({ page }) => {
  await page.clock.install()
  const alreadyDoneId = 'job-preexisting-done'
  const activeJobId = 'job-dedup-once'

  const { control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(alreadyDoneId, 'burnin', 'completed')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: true,
        finishEnabled: false,
        running: null,
        latest: burninSummary(alreadyDoneId, 'pass', 2, '2026-11-19T01:00:00Z'),
        history: [burninSummary(alreadyDoneId, 'pass', 2, '2026-11-19T01:00:00Z')],
      },
      updatedAt: '2026-11-19T01:05:00Z',
    }),
    [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
  })

  // Initial load with already-completed job: must NOT alert.
  await page.goto('/')
  await page.clock.runFor(10_000)
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)

  // Now reload with an active running job and finish it across polls.
  const runningState = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [burninJobRecord(activeJobId, 'burnin', 'running')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: false,
      finishEnabled: false,
      running: { jobId: activeJobId, level: 2, checkpoint: 'diag_running', startedAt: '2026-11-19T02:00:00Z', deadlineAt: '2026-11-19T02:45:00Z' },
      latest: burninSummary(alreadyDoneId, 'pass', 2, '2026-11-19T01:00:00Z'),
      history: [burninSummary(alreadyDoneId, 'pass', 2, '2026-11-19T01:00:00Z')],
    },
    updatedAt: '2026-11-19T02:01:00Z',
  })
  control.nodes[NODE_A_ID] = runningState
  await page.reload()
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)

  const doneState = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [burninJobRecord(activeJobId, 'burnin', 'completed')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: burninSummary(activeJobId, 'pass', 2, FINISHED_AT),
      history: [burninSummary(activeJobId, 'pass', 2, FINISHED_AT)],
    },
    // Keep another unrelated job running so polling continues after activeJobId finishes.
    fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: 'job-inspect-other', action: 'inspect', status: 'running' }],
    updatedAt: '2026-11-19T02:30:05Z',
  })
  control.nodes[NODE_A_ID] = doneState
  await page.clock.runFor(5100)
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(1)

  // Even if a stale poll transiently shows the same jobId running and then completed again, never alert twice.
  control.nodes[NODE_A_ID] = { ...runningState, updatedAt: '2026-11-19T02:30:10Z' }
  await page.clock.runFor(5100)
  control.nodes[NODE_A_ID] = { ...doneState, updatedAt: '2026-11-19T02:30:15Z' }
  await page.clock.runFor(5100)
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(1)

  // Reloading after completion must not alert again.
  await page.reload()
  await page.clock.runFor(6000)
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)
})

test('Level 0 manual mode ready alerts once with blue style', async ({ page }) => {
  await page.clock.install()
  const jobId = 'job-manual-ready'
  const { requests, control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(jobId, 'burnin', 'running')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: false,
        finishEnabled: false,
        running: { jobId, level: 0, checkpoint: 'baseline', startedAt: '2026-11-19T02:00:00Z', deadlineAt: '2026-11-19T02:30:00Z' },
        latest: null,
        history: [],
      },
      updatedAt: '2026-11-19T02:05:00Z',
    }),
    [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
  })

  await page.goto('/')
  await expect.poll(() => requests.some(r => r.path === 'images')).toBe(true)
  const afterBootCount = requests.length

  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [burninJobRecord(jobId, 'burnin', 'completed', { result: '手動模式已就緒，請到 KVM 主控台操作；完成後請收尾' })],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: false,
      finishPending: true,
      finishEnabled: true,
      running: null,
      latest: burninSummary(jobId, 'incomplete', 0, FINISHED_AT),
      history: [burninSummary(jobId, 'incomplete', 0, FINISHED_AT)],
    },
    updatedAt: '2026-11-19T02:10:00Z',
  })

  await page.clock.runFor(5100)

  const notif = page.locator('.el-notification.burnin-alert-notification.burnin-alert--manual')
  await expect(notif).toHaveCount(1)
  await expect(notif.locator('.el-notification__title')).toHaveText('GPU 跑測：手動模式已就緒')
  await expect(notif.getByTestId('burnin-alert-machine')).toHaveText('NODE-A')
  await expect(notif.getByTestId('burnin-alert-result')).toHaveText('手動模式已就緒')
  await expect(notif.getByTestId('burnin-alert-time')).toContainText('(UTC+8)')
  expect(requests.slice(afterBootCount).filter(r => r.method !== 'GET')).toEqual([])
})

test('clicking 查看結果 switches machine via selectNode, respects switchBusy guard, and opens GPU burn-in tab', async ({ page }) => {
  await page.clock.install()
  const jobId = 'job-switch-to-b'
  const nodeBFinished = makeNodeState({
    id: NODE_B_ID,
    name: 'NODE-B',
    jobs: [burninJobRecord(jobId, 'burnin', 'completed')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: burninSummary(jobId, 'pass', 2, FINISHED_AT),
      history: [burninSummary(jobId, 'pass', 2, FINISHED_AT)],
    },
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })
  const { requests, control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId, action: 'burnin', status: 'running' }],
      updatedAt: '2026-11-19T02:01:00Z',
    }),
    [NODE_B_ID]: nodeBFinished,
  })

  await page.goto('/')
  await expect(page.getByRole('tab', { name: '生命週期流程' })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => requests.some(r => r.path === 'images')).toBe(true)

  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })
  await page.clock.runFor(5100)

  const notif = page.locator('.el-notification.burnin-alert-notification')
  await expect(notif).toHaveCount(1)

  // Verify switchBusy guard: while manual refresh is in flight, clicking 查看結果 does not switch machine or close notification.
  let releaseRefresh!: () => void
  control.delayRefresh = new Promise<void>(resolve => { releaseRefresh = resolve })
  await page.getByTestId('refresh').click()
  await notif.getByTestId('burnin-alert-view').click()
  await expect(page.locator('.machine-name')).toHaveText('NODE-A')
  await expect(notif).toHaveCount(1)
  releaseRefresh()
  control.delayRefresh = null
  await expect(page.getByTestId('refresh')).toBeEnabled()

  const beforeViewCount = requests.length
  await notif.getByTestId('burnin-alert-view').click()

  await expect(page.locator('.machine-name')).toHaveText('NODE-B')
  await expect(page.getByRole('tab', { name: 'GPU 跑測' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('burnin-panel')).toBeVisible()
  await expect(page.getByTestId('burnin-latest-verdict')).toHaveText('通過')
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(0)

  // Switching via 查看結果 uses GET /demo-api/state with X-Demo-Node only (no writes).
  const switchCalls = requests.slice(beforeViewCount)
  expect(switchCalls.some(r => r.method === 'GET' && r.path === 'state' && r.nodeHeader === NODE_B_ID)).toBe(true)
  expect(switchCalls.filter(r => r.method !== 'GET')).toEqual([])
})

test('background tab prefixes document.title without stacking and restores on foreground return', async ({ page }) => {
  await page.clock.install()
  const jobA = 'job-bg-a'
  const jobB = 'job-bg-b'
  const { control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(jobA, 'burnin', 'running')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: false,
        finishEnabled: false,
        running: { jobId: jobA, level: 2, checkpoint: 'diag_running', startedAt: '2026-11-19T02:00:00Z', deadlineAt: '2026-11-19T02:45:00Z' },
        latest: null,
        history: [],
      },
      fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: jobB, action: 'burnin', status: 'running' }],
      updatedAt: '2026-11-19T02:01:00Z',
    }),
    [NODE_B_ID]: makeNodeState({
      id: NODE_B_ID,
      name: 'NODE-B',
      jobs: [burninJobRecord(jobB, 'burnin', 'completed')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: true,
        finishEnabled: false,
        running: null,
        latest: burninSummary(jobB, 'pass', 2, FINISHED_AT),
        history: [burninSummary(jobB, 'pass', 2, FINISHED_AT)],
      },
      updatedAt: '2026-11-19T02:30:05Z',
    }),
  })

  await page.goto('/')
  await expect(page).toHaveTitle('AIDC BMaaS')

  // Move tab to background, finish both burn-in jobs while hidden.
  await setVisibility(page, true)
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [burninJobRecord(jobA, 'burnin', 'completed')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: burninSummary(jobA, 'pass', 2, FINISHED_AT),
      history: [burninSummary(jobA, 'pass', 2, FINISHED_AT)],
    },
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })

  await page.clock.runFor(5100)
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(2)
  // Prefix must be added once even when multiple alerts fire in background.
  await expect(page).toHaveTitle('（工作完成）AIDC BMaaS')

  // Returning to foreground restores original title while keeping notifications open.
  await setVisibility(page, false)
  await expect(page).toHaveTitle('AIDC BMaaS')
  await expect(page.locator('.burnin-alert-notification')).toHaveCount(2)
})

test('English locale and dark mode render translated notifications, background title, and dark surface', async ({ page }) => {
  await page.clock.install()
  const jobA = 'job-en-dark-a'
  const jobB = 'job-en-dark-b'
  const { control } = await setupFleetApi(page, {
    [NODE_A_ID]: makeNodeState({
      id: NODE_A_ID,
      name: 'NODE-A',
      jobs: [burninJobRecord(jobA, 'burnin', 'running')],
      burnin: {
        configured: true,
        image: { name: 'aidc-burnin', version: '2026.11' },
        enabled: false,
        finishEnabled: false,
        running: { jobId: jobA, level: 2, checkpoint: 'diag_running', startedAt: '2026-11-19T02:00:00Z', deadlineAt: '2026-11-19T02:45:00Z' },
        latest: null,
        history: [],
      },
      fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: jobB, action: 'burnin', status: 'running' }],
      updatedAt: '2026-11-19T02:01:00Z',
    }),
    [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
  })
  control.failNodeState.add(NODE_B_ID)

  await page.goto('/')
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)

  await setVisibility(page, true)
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [burninJobRecord(jobA, 'burnin', 'completed')],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      running: null,
      latest: burninSummary(jobA, 'pass', 2, FINISHED_AT),
      history: [burninSummary(jobA, 'pass', 2, FINISHED_AT)],
    },
    fleetBlockers: [],
    updatedAt: '2026-11-19T02:30:05Z',
  })

  await page.clock.runFor(5100)

  const alerts = page.locator('.el-notification.burnin-alert-notification')
  await expect(alerts).toHaveCount(2)
  await expect(page).toHaveTitle('(Action Needed) AIDC BMaaS')

  // Verify English copy and zero Chinese characters in both notifications.
  for (const el of await alerts.all()) {
    const text = (await el.innerText()).trim()
    expect(text).not.toMatch(/[\u4e00-\u9fff]/)
    const bg = await el.evaluate(node => getComputedStyle(node).backgroundColor)
    expect(bg).not.toBe('rgb(255, 255, 255)')
  }

  const passAlert = page.locator('.el-notification.burnin-alert--success')
  await expect(passAlert).toContainText('GPU Burn-in Finished')
  await expect(passAlert).toContainText('Pass')
  await expect(passAlert).toContainText('View result')

  const fallbackAlert = page.locator('.el-notification.burnin-alert--warning')
  await expect(fallbackAlert).toContainText('Burn-in on NODE-B has finished; please check the result')
  await expect(fallbackAlert).toContainText('View result')

  await setVisibility(page, false)
  await expect(page).toHaveTitle('AIDC BMaaS')
})
