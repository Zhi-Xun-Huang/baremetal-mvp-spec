import { test, expect, type Page } from '@playwright/test'
import type {
  ActionId,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRunStatus,
  DemoState,
  Job,
  Stage,
} from '../../contracts/demo-api'

// Optional installed browser channel for offline environments without a bundled Chromium cache.
test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

const NODE_A_ID = '11111111-1111-4111-8111-111111111111'
const NODE_B_ID = '22222222-2222-4222-8222-222222222222'
const NODE_C_ID = '33333333-3333-4333-8333-333333333333'
const NODE_D_ID = '44444444-4444-4444-8444-444444444444'
const NODE_E_ID = '55555555-5555-4555-8555-555555555555'
const FINISHED_AT = '2026-11-20T04:15:00Z'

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
  jobs?: Job[]
  fleetBlockers?: DemoState['fleetBlockers']
  updatedAt?: string
  batchCaps?: boolean
  assets?: DemoState['assets']
}): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machineA = makeMachine(NODE_A_ID, 'NODE-A', '192.0.2.10', '02:00:00:00:00:01')
  const machineB = makeMachine(NODE_B_ID, 'NODE-B', '192.0.2.11', '02:00:00:00:00:02')
  const machine = opts.id === NODE_B_ID
    ? machineB
    : opts.id === NODE_A_ID
      ? machineA
      : makeMachine(opts.id, opts.name, '192.0.2.19', '02:00:00:00:00:09')

  return {
    machine,
    connection: { connected: true, checkedAt: opts.updatedAt ?? '2026-11-20T04:00:00Z', error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: false,
      raidReason: '單碟部署',
      ...(opts.batchCaps !== false
        ? {
            batchDeploy: true,
            batchDispatch: true,
            batchInspect: true,
            batchReady: true,
            batchPrepare: true,
            batchErase: true,
            batchIp: true,
            batchRecycle: true,
            batchAccept: true,
            batchCycle: true,
            batchAutoDeploy: true,
          }
        : {}),
    },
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
    updatedAt: opts.updatedAt ?? '2026-11-20T04:00:00Z',
    assets: opts.assets ?? [
      { machine: machineA, readOnly: false, note: '資產已登錄' },
      { machine: machineB, readOnly: false, note: '資產已登錄' },
    ],
    catalog: { images: [], checkedAt: '2026-11-20T04:00:00Z', error: null, notice: '' },
    fleetEnabled: true,
    fleetBlockers: opts.fleetBlockers ?? [],
    burnin: {
      configured: true,
      image: { name: 'aidc-burnin', version: '2026.11' },
      enabled: true,
      finishEnabled: false,
      origin: null,
      startMode: 'available',
      restorePending: false,
      restoreReason: '',
      releaseEnabled: false,
      running: null,
      latest: null,
      history: [],
    },
  }
}

function makeJob(
  id: string,
  action: Job['action'],
  status: Job['status'],
  opts: { title?: string; finishedAt?: string | null; result?: string } = {},
): Job {
  return {
    id,
    action,
    title: opts.title ?? action,
    status,
    createdAt: '2026-11-20T04:00:00Z',
    finishedAt: opts.finishedAt === undefined
      ? (status === 'running' || status === 'queued' ? null : FINISHED_AT)
      : opts.finishedAt,
    result: opts.result ?? '',
    events: [],
  }
}

function makeBatch(opts: {
  batchId: string
  action: BatchDeployBatch['action']
  status: BatchRunStatus
  confirmedAt?: string
  cancelledAt?: string | null
  members: Array<{
    nodeUuid: string
    nodeName: string
    status: BatchMemberStatus
    jobId?: string | null
    finishedAt?: string | null
  }>
}): BatchDeployBatch {
  const counts: Record<BatchMemberStatus, number> = {
    pending: 0,
    admitting: 0,
    running: 0,
    blocked: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    cancelled: 0,
  }
  for (const m of opts.members) counts[m.status] += 1
  return {
    action: opts.action,
    batchId: opts.batchId,
    planId: `plan-${opts.batchId}`,
    digest: 'd'.repeat(64),
    status: opts.status,
    operator: 'demo-user',
    confirmedAt: opts.confirmedAt ?? '2026-11-20T04:00:00Z',
    dispatchDeadlineAt: '2026-11-20T06:00:00Z',
    stopReason: null,
    cancelledAt: opts.cancelledAt ?? null,
    counts,
    unresolvedCount: counts.unknown,
    reconciling: false,
    concurrency: 4,
    ipaBaseline: {},
    members: opts.members.map((m, idx) => ({
      memberId: `mem-${opts.batchId}-${idx}`,
      nodeUuid: m.nodeUuid,
      nodeName: m.nodeName,
      cycleNumber: 1,
      profileHash: 'p'.repeat(16),
      snapshotHash: 's'.repeat(16),
      warnings: [],
      status: m.status,
      childPlanId: `cp-${opts.batchId}-${idx}`,
      jobId: m.jobId ?? null,
      resultCode: null,
      startedAt: '2026-11-20T04:01:00Z',
      finishedAt: m.finishedAt ?? (['succeeded', 'failed', 'unknown', 'cancelled'].includes(m.status) ? FINISHED_AT : null),
      message: null,
    })),
  }
}

async function setVisibility(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

const READ_ONLY_POST_PATHS = new Set(['images', 'refresh', 'kvm/status'])

function findWriteRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter(r => r.method !== 'GET' && !READ_ONLY_POST_PATHS.has(r.path))
}

async function setupApi(
  page: Page,
  opts: {
    nodes: Record<string, DemoState>
    defaultNodeId?: string
    batches?: BatchDeployBatch[]
    autoChains?: Record<string, BatchAutoDeployStatus>
    initialTab?: string
    initialBatchMode?: 'auto' | 'manual'
    initialAutoChainId?: string
  },
) {
  await page.addInitScript(
    ({ tab, batchMode, chainId }) => {
      try {
        sessionStorage.setItem('aidc-demo-tab', tab)
        if (batchMode) localStorage.setItem('aidc_batch_operation_mode', batchMode)
        if (chainId) sessionStorage.setItem('aidc_active_auto_deploy_chain', chainId)
        else sessionStorage.removeItem('aidc_active_auto_deploy_chain')
      } catch { /* ignore */ }
    },
    {
      tab: opts.initialTab ?? 'flow',
      batchMode: opts.initialBatchMode ?? 'manual',
      chainId: opts.initialAutoChainId ?? '',
    },
  )

  const requests: RecordedRequest[] = []
  const control = {
    nodes: { ...opts.nodes } as Record<string, DemoState>,
    defaultNodeId: opts.defaultNodeId ?? NODE_A_ID,
    batches: [...(opts.batches ?? [])] as BatchDeployBatch[],
    autoChains: { ...(opts.autoChains ?? {}) } as Record<string, BatchAutoDeployStatus>,
    failNodeState: new Set<string>(),
    missingNodeState: new Set<string>(),
  }

  await page.route('**/demo-api/**', async route => {
    const req = route.request()
    const pathname = new URL(req.url()).pathname.replace(/^\/demo-api\//, '')
    const method = req.method()
    const nodeHeader = req.headers()['x-demo-node'] ?? null
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return null } })() : null
    requests.push({ method, path: pathname, nodeHeader, body })

    if (pathname === 'bootstrap') {
      await route.fulfill({ status: 200, json: { csrf: 'SYN-CSRF', state: control.nodes[control.defaultNodeId] } })
      return
    }
    if (pathname === 'state') {
      const targetId = nodeHeader && control.nodes[nodeHeader] ? nodeHeader : control.defaultNodeId
      if (control.missingNodeState.has(targetId)) {
        await route.fulfill({ status: 404, json: { error: '找不到指定節點' } })
        return
      }
      if (control.failNodeState.has(targetId)) {
        await route.fulfill({ status: 500, json: { error: 'synthetic state read error' } })
        return
      }
      await route.fulfill({ status: 200, json: control.nodes[targetId] })
      return
    }
    if (pathname === 'images' || pathname === 'refresh') {
      const targetId = nodeHeader && control.nodes[nodeHeader] ? nodeHeader : control.defaultNodeId
      await route.fulfill({ status: 200, json: control.nodes[targetId] })
      return
    }
    if (pathname === 'kvm/status') {
      await route.fulfill({ status: 200, json: { retained: false, idleMinutes: 15, idleRemainingMs: null } })
      return
    }
    if (pathname === 'batch-deploy/batches') {
      await route.fulfill({ status: 200, json: { batches: control.batches, defaultTemplate: '' } })
      return
    }
    if (pathname.startsWith('batch/auto-deploy/')) {
      const chainId = decodeURIComponent(pathname.slice('batch/auto-deploy/'.length))
      const chain = control.autoChains[chainId]
      if (!chain) {
        await route.fulfill({ status: 404, json: { error: '找不到全自動部署流程' } })
        return
      }
      await route.fulfill({ status: 200, json: chain })
      return
    }
    await route.fulfill({ status: 404, json: { error: `unexpected path ${pathname}` } })
  })

  return { control, requests }
}

test('single-node completed job alerts with step/time, auto-dismisses after 10s, and failed/unknown stay open', async ({ page }) => {
  await page.clock.install()
  const inspectJobId = 'job-inspect-ok'
  const eraseJobId = 'job-erase-fail'
  const powerJobId = 'job-power-unknown'

  const { control, requests } = await setupApi(page, {
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(inspectJobId, 'inspect', 'running')],
        updatedAt: '2026-11-20T04:01:00Z',
      }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B', updatedAt: '2026-11-20T04:01:00Z' }),
    },
  })

  await page.goto('/')
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  // 1. Inspect completes -> success alert, shows machine, step, result, time, auto-dismisses after 10s.
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(inspectJobId, 'inspect', 'completed'),
      makeJob(eraseJobId, 'erase', 'running'),
    ],
    updatedAt: '2026-11-20T04:15:01Z',
  })

  await page.clock.runFor(5100)
  const inspectBody = page.getByTestId(`job-alert-${inspectJobId}`)
  await expect(inspectBody).toBeVisible()
  await expect(inspectBody).toHaveAttribute('data-job-alert-tone', 'success')
  await expect(inspectBody.getByTestId('job-alert-subject')).toHaveText('NODE-A')
  await expect(inspectBody.getByTestId('job-alert-step')).toHaveText('硬體盤點')
  await expect(inspectBody.getByTestId('job-alert-result')).toHaveText('成功')
  await expect(inspectBody.getByTestId('job-alert-time')).toContainText('(UTC+8)')

  // 2. Erase fails + power starts on next poll (5s later): inspect still visible before 10s, then auto-dismisses after 10s total.
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(inspectJobId, 'inspect', 'completed'),
      makeJob(eraseJobId, 'erase', 'failed'),
      makeJob(powerJobId, 'power', 'running'),
    ],
    updatedAt: '2026-11-20T04:16:00Z',
  })
  await page.clock.runFor(5100)

  const eraseBody = page.getByTestId(`job-alert-${eraseJobId}`)
  await expect(eraseBody).toBeVisible()
  await expect(eraseBody).toHaveAttribute('data-job-alert-tone', 'error')
  await expect(eraseBody.getByTestId('job-alert-step')).toHaveText('磁碟擦除與儲存配置')
  await expect(eraseBody.getByTestId('job-alert-result')).toHaveText('失敗')

  // 3. Power becomes unknown; advance past 10s from inspect completion (5.1s + 5.1s + 5.1s > 10s) and >15s from erase failure.
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(inspectJobId, 'inspect', 'completed'),
      makeJob(eraseJobId, 'erase', 'failed'),
      makeJob(powerJobId, 'power', 'unknown'),
    ],
    updatedAt: '2026-11-20T04:17:00Z',
  })
  await page.clock.runFor(5100)

  // Completed inspect alert must have auto-dismissed after 10s.
  await expect(inspectBody).toHaveCount(0)

  const powerBody = page.getByTestId(`job-alert-${powerJobId}`)
  await expect(powerBody).toBeVisible()
  await expect(powerBody).toHaveAttribute('data-job-alert-tone', 'warning')
  await expect(powerBody.getByTestId('job-alert-step')).toHaveText('電源操作')
  await expect(powerBody.getByTestId('job-alert-result')).toHaveText('結果不明')

  // Advance another 15s: failed and unknown alerts MUST NOT auto-dismiss.
  await page.clock.runFor(15_000)
  await expect(eraseBody).toBeVisible()
  await expect(powerBody).toBeVisible()

  // Zero write requests sent throughout alerting.
  expect(findWriteRequests(requests)).toEqual([])
})

test('other-machine single-node job finishes via fleetBlockers, view switches node and opens lifecycle tab (and fallback on read error)', async ({ page }) => {
  await page.clock.install()
  const deployJobB = 'job-node-b-deploy'
  const recycleJobC = 'job-node-c-recycle'

  const { control, requests } = await setupApi(page, {
    initialTab: 'burnin',
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        fleetBlockers: [
          { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: deployJobB, action: 'deploy', status: 'running' },
          { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', jobId: recycleJobC, action: 'recycle', status: 'running' },
        ],
        updatedAt: '2026-11-20T04:01:00Z',
      }),
      [NODE_B_ID]: makeNodeState({
        id: NODE_B_ID,
        name: 'NODE-B',
        jobs: [makeJob(deployJobB, 'deploy', 'failed')],
        updatedAt: '2026-11-20T04:15:01Z',
      }),
      [NODE_C_ID]: makeNodeState({
        id: NODE_C_ID,
        name: 'NODE-C',
        updatedAt: '2026-11-20T04:15:01Z',
      }),
    },
  })
  control.failNodeState.add(NODE_C_ID)

  await page.goto('/')
  await expect(page.getByTestId('tab-burnin')).toHaveAttribute('aria-selected', 'true')

  // Both remote jobs disappear from fleetBlockers.
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    fleetBlockers: [],
    updatedAt: '2026-11-20T04:15:05Z',
  })

  await page.clock.runFor(5100)

  const bodyB = page.getByTestId(`job-alert-${deployJobB}`)
  await expect(bodyB).toBeVisible()
  await expect(bodyB.getByTestId('job-alert-subject')).toHaveText('NODE-B')
  await expect(bodyB.getByTestId('job-alert-step')).toHaveText('部署作業系統')
  await expect(bodyB.getByTestId('job-alert-result')).toHaveText('失敗')

  const bodyC = page.getByTestId(`job-alert-${recycleJobC}`)
  await expect(bodyC).toBeVisible()
  await expect(bodyC).toHaveAttribute('data-job-alert-tone', 'warning')
  await expect(bodyC.getByTestId('job-alert-result')).toHaveText('結果不明')
  await expect(bodyC.getByTestId('job-alert-fallback')).toContainText('NODE-C')

  // Clicking "查看" on NODE-B's deploy alert switches to NODE-B and opens the lifecycle tab (flow).
  const reqCountBefore = requests.length
  await bodyB.getByTestId('job-alert-view').click()

  await expect(page.getByTestId('tab-flow')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('machine-card')).toContainText('NODE-B')
  await expect(bodyB).toHaveCount(0)

  // Verify only read-only GET /state requests were issued.
  const afterView = requests.slice(reqCountBefore)
  expect(afterView.some(r => r.method === 'GET' && r.path === 'state' && r.nodeHeader === NODE_B_ID)).toBe(true)
  expect(findWriteRequests(requests)).toEqual([])
})

test('decommission deleting operated node emits completed alert and clicking view stays safe', async ({ page }) => {
  await page.clock.install()
  const decommJobId = 'job-decomm-a'
  const machineB = makeMachine(NODE_B_ID, 'NODE-B', '192.0.2.11', '02:00:00:00:00:02')

  const { control, requests } = await setupApi(page, {
    initialTab: 'kvm',
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(decommJobId, 'decommission', 'running')],
        updatedAt: '2026-11-20T04:01:00Z',
      }),
      [NODE_B_ID]: makeNodeState({
        id: NODE_B_ID,
        name: 'NODE-B',
        assets: [{ machine: machineB, readOnly: false, note: '資產已登錄' }],
        updatedAt: '2026-11-20T04:15:01Z',
      }),
    },
  })

  await page.goto('/')

  // Node A is deleted by decommission: GET /state returns 404, bootstrap returns remaining NODE-B.
  control.missingNodeState.add(NODE_A_ID)
  control.defaultNodeId = NODE_B_ID

  await page.clock.runFor(5100)

  const decommBody = page.getByTestId(`job-alert-${decommJobId}`)
  await expect(decommBody).toBeVisible()
  await expect(decommBody.getByTestId('job-alert-subject')).toHaveText('NODE-A')
  await expect(decommBody.getByTestId('job-alert-step')).toHaveText('退出並刪除機器')
  await expect(decommBody.getByTestId('job-alert-result')).toHaveText('成功')

  await decommBody.getByTestId('job-alert-view').click()
  await expect(page.getByTestId('tab-flow')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('machine-card')).toContainText('NODE-B')
  expect(findWriteRequests(requests)).toEqual([])
})

test('batch completion alerts once with summary, suppresses member node jobs, and view selects the batch (auto -> manual)', async ({ page }) => {
  await page.clock.install()
  const eraseBatchId = 'batch-erase-4ok-1fail'
  const inspectBatchId = 'batch-inspect-ok'
  const memberJobA = 'job-batch-member-a'
  const memberJobB = 'job-batch-member-b'

  const olderBatch = makeBatch({
    batchId: 'batch-older-deploy',
    action: 'batch_deploy',
    status: 'completed',
    confirmedAt: '2026-11-20T03:00:00Z',
    members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: 'job-old-deploy-a' }],
  })

  const runningEraseBatch = makeBatch({
    batchId: eraseBatchId,
    action: 'batch_erase',
    status: 'dispatching',
    confirmedAt: '2026-11-20T04:01:00Z',
    members: [
      { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'running', jobId: memberJobA },
      { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'running', jobId: memberJobB },
      { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'succeeded', jobId: 'job-batch-member-c' },
      { nodeUuid: NODE_D_ID, nodeName: 'NODE-D', status: 'succeeded', jobId: 'job-batch-member-d' },
      { nodeUuid: NODE_E_ID, nodeName: 'NODE-E', status: 'succeeded', jobId: 'job-batch-member-e' },
    ],
  })

  const runningInspectBatch = makeBatch({
    batchId: inspectBatchId,
    action: 'batch_inspect',
    status: 'dispatching',
    confirmedAt: '2026-11-20T04:02:00Z',
    members: [
      { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'running', jobId: 'job-insp-c' },
    ],
  })

  const { control, requests } = await setupApi(page, {
    initialTab: 'flow',
    initialBatchMode: 'auto',
    batches: [runningInspectBatch, runningEraseBatch, olderBatch],
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(memberJobA, 'erase', 'running')],
        fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: memberJobB, action: 'erase', status: 'running' }],
        updatedAt: '2026-11-20T04:01:30Z',
      }),
      [NODE_B_ID]: makeNodeState({
        id: NODE_B_ID,
        name: 'NODE-B',
        jobs: [makeJob(memberJobB, 'erase', 'failed')],
        updatedAt: '2026-11-20T04:15:01Z',
      }),
    },
  })

  await page.goto('/')
  // Wait for initial batch list load (already-finished olderBatch must not alert).
  await expect.poll(() => requests.some(r => r.path === 'batch-deploy/batches')).toBe(true)
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  // Now both member jobs finish AND both batches finish:
  // - eraseBatchId -> partial (4 succeeded, 1 failed) -> stays open (no auto-dismiss)
  // - inspectBatchId -> completed (1 succeeded) -> auto-dismisses after 10s
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [makeJob(memberJobA, 'erase', 'completed')],
    fleetBlockers: [],
    updatedAt: '2026-11-20T04:15:02Z',
  })
  control.batches = [
    makeBatch({
      batchId: inspectBatchId,
      action: 'batch_inspect',
      status: 'completed',
      confirmedAt: '2026-11-20T04:02:00Z',
      members: [{ nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'succeeded', jobId: 'job-insp-c' }],
    }),
    makeBatch({
      batchId: eraseBatchId,
      action: 'batch_erase',
      status: 'partial',
      confirmedAt: '2026-11-20T04:01:00Z',
      members: [
        { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: memberJobA },
        { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'failed', jobId: memberJobB },
        { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'succeeded', jobId: 'job-batch-member-c' },
        { nodeUuid: NODE_D_ID, nodeName: 'NODE-D', status: 'succeeded', jobId: 'job-batch-member-d' },
        { nodeUuid: NODE_E_ID, nodeName: 'NODE-E', status: 'succeeded', jobId: 'job-batch-member-e' },
      ],
    }),
    olderBatch,
  ]

  // Trigger batch poll (3s) + single-node poll (5s).
  await page.clock.runFor(5100)

  // Only the two batch alerts appear; member jobs memberJobA and memberJobB MUST NOT alert individually!
  await expect(page.getByTestId(`job-alert-${memberJobA}`)).toHaveCount(0)
  await expect(page.getByTestId(`job-alert-${memberJobB}`)).toHaveCount(0)

  const eraseAlert = page.getByTestId(`job-alert-${eraseBatchId}`)
  await expect(eraseAlert).toBeVisible()
  await expect(eraseAlert).toHaveAttribute('data-job-alert-kind', 'batch')
  await expect(eraseAlert).toHaveAttribute('data-job-alert-tone', 'warning')
  await expect(eraseAlert.getByTestId('job-alert-result')).toHaveText('部分完成')
  await expect(eraseAlert.getByTestId('job-alert-summary')).toHaveText('批次擦除：4 台成功、1 台失敗')

  const inspectAlert = page.getByTestId(`job-alert-${inspectBatchId}`)
  await expect(inspectAlert).toBeVisible()
  await expect(inspectAlert).toHaveAttribute('data-job-alert-tone', 'success')
  await expect(inspectAlert.getByTestId('job-alert-result')).toHaveText('完成')
  await expect(inspectAlert.getByTestId('job-alert-summary')).toHaveText('批次盤點：1 台成功')

  // Advance 10.5s: completed inspect batch auto-dismisses, partial erase batch stays open.
  await page.clock.runFor(10_500)
  await expect(inspectAlert).toHaveCount(0)
  await expect(eraseAlert).toBeVisible()

  // Clicking "查看" on eraseAlert switches to batch tab, switches mode from auto -> manual so the finished
  // standalone batch is visible, and selects eraseBatchId (NOT the newer inspectBatchId).
  await eraseAlert.getByTestId('job-alert-view').click()
  await expect(page.getByTestId('tab-batch')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('batch-board')).toBeVisible()
  await expect(page.getByTestId('batch-board')).toContainText(eraseBatchId)
  await expect(eraseAlert).toHaveCount(0)

  expect(findWriteRequests(requests)).toEqual([])
})

test('batch needs_reconciliation and cancelled statuses alert once without auto-dismiss', async ({ page }) => {
  await page.clock.install()
  const reconcileBatchId = 'batch-reconcile-1'
  const cancelBatchId = 'batch-cancel-1'

  const { control } = await setupApi(page, {
    batches: [
      makeBatch({
        batchId: reconcileBatchId,
        action: 'batch_ready',
        status: 'dispatching',
        confirmedAt: '2026-11-20T04:01:00Z',
        members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'running', jobId: 'job-r-a' }],
      }),
      makeBatch({
        batchId: cancelBatchId,
        action: 'batch_deploy',
        status: 'draining',
        confirmedAt: '2026-11-20T04:02:00Z',
        members: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'running', jobId: 'job-c-b' }],
      }),
    ],
    nodes: {
      [NODE_A_ID]: makeNodeState({ id: NODE_A_ID, name: 'NODE-A' }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  control.batches = [
    makeBatch({
      batchId: reconcileBatchId,
      action: 'batch_ready',
      status: 'needs_reconciliation',
      confirmedAt: '2026-11-20T04:01:00Z',
      members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'unknown', jobId: 'job-r-a' }],
    }),
    makeBatch({
      batchId: cancelBatchId,
      action: 'batch_deploy',
      status: 'cancelled',
      confirmedAt: '2026-11-20T04:02:00Z',
      cancelledAt: FINISHED_AT,
      members: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'cancelled', jobId: 'job-c-b' }],
    }),
  ]

  await page.clock.runFor(3500)

  const recBody = page.getByTestId(`job-alert-${reconcileBatchId}`)
  await expect(recBody).toBeVisible()
  await expect(recBody.getByTestId('job-alert-result')).toHaveText('需要核對')
  await expect(recBody.getByTestId('job-alert-summary')).toHaveText('批次網路準備：1 台結果不明')

  const cancelBody = page.getByTestId(`job-alert-${cancelBatchId}`)
  await expect(cancelBody).toBeVisible()
  await expect(cancelBody.getByTestId('job-alert-result')).toHaveText('已取消')
  await expect(cancelBody.getByTestId('job-alert-summary')).toHaveText('批次部署：1 台已取消')

  // Neither should auto-dismiss or duplicate on subsequent polls.
  await page.clock.runFor(15_000)
  await expect(recBody).toHaveCount(1)
  await expect(cancelBody).toHaveCount(1)
})

test('full-auto deploy chain alerts once with stopped stage, suppresses stage batches and member jobs, and view opens auto mode', async ({ page }) => {
  await page.clock.install()
  const chainId = 'chain-auto-stop-1'
  const inspectBatchId = 'batch-auto-stage-inspect'
  const eraseBatchId = 'batch-auto-stage-erase'
  const eraseJobA = 'job-auto-erase-a'
  const eraseJobB = 'job-auto-erase-b'

  const stageInspectDone = makeBatch({
    batchId: inspectBatchId,
    action: 'batch_inspect',
    status: 'completed',
    confirmedAt: '2026-11-20T04:00:00Z',
    members: [
      { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: 'job-auto-insp-a' },
      { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'succeeded', jobId: 'job-auto-insp-b' },
    ],
  })
  const stageEraseRunning = makeBatch({
    batchId: eraseBatchId,
    action: 'batch_erase',
    status: 'dispatching',
    confirmedAt: '2026-11-20T04:05:00Z',
    members: [
      { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'running', jobId: eraseJobA },
      { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'running', jobId: eraseJobB },
    ],
  })

  const runningChain: BatchAutoDeployStatus = {
    chainId,
    planId: 'plan-auto-1',
    phase: 'running',
    deadline: '2026-11-20T08:00:00Z',
    stageDeadline: '2026-11-20T05:00:00Z',
    reason: null,
    message: null,
    steps: [
      { stage: 'prepare', status: 'skipped', batchId: null, batch: null },
      { stage: 'inspect', status: 'completed', batchId: inspectBatchId, batch: stageInspectDone },
      { stage: 'erase', status: 'dispatching', batchId: eraseBatchId, batch: stageEraseRunning },
    ],
    members: [
      { nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'erase', status: 'running', exclusion: null },
      { nodeUuid: NODE_B_ID, hostname: 'node-b', expectedIp: '192.0.2.11', stage: 'erase', status: 'running', exclusion: null },
    ],
  }

  const { control, requests } = await setupApi(page, {
    initialTab: 'flow',
    initialBatchMode: 'manual',
    initialAutoChainId: chainId,
    batches: [stageEraseRunning, stageInspectDone],
    autoChains: { [chainId]: runningChain },
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(eraseJobA, 'erase', 'running')],
        fleetBlockers: [{ nodeUuid: NODE_B_ID, nodeName: 'NODE-B', jobId: eraseJobB, action: 'erase', status: 'running' }],
        updatedAt: '2026-11-20T04:05:10Z',
      }),
      [NODE_B_ID]: makeNodeState({
        id: NODE_B_ID,
        name: 'NODE-B',
        jobs: [makeJob(eraseJobB, 'erase', 'failed')],
        updatedAt: '2026-11-20T04:15:01Z',
      }),
    },
  })

  await page.goto('/')
  await expect.poll(() => requests.some(r => r.path === `batch/auto-deploy/${chainId}`)).toBe(true)
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  // Chain stops at erase stage; inner batch finishes partial; member jobs finish.
  const stageErasePartial = makeBatch({
    batchId: eraseBatchId,
    action: 'batch_erase',
    status: 'partial',
    confirmedAt: '2026-11-20T04:05:00Z',
    members: [
      { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: eraseJobA },
      { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'failed', jobId: eraseJobB },
    ],
  })
  control.batches = [stageErasePartial, stageInspectDone]
  control.autoChains[chainId] = {
    ...runningChain,
    phase: 'stopped',
    reason: 'STAGE_FAILED',
    message: '擦除階段失敗',
    steps: [
      { stage: 'prepare', status: 'skipped', batchId: null, batch: null },
      { stage: 'inspect', status: 'completed', batchId: inspectBatchId, batch: stageInspectDone },
      { stage: 'erase', status: 'partial', batchId: eraseBatchId, batch: stageErasePartial },
    ],
    members: [
      { nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'erase', status: 'succeeded', exclusion: null },
      { nodeUuid: NODE_B_ID, hostname: 'node-b', expectedIp: '192.0.2.11', stage: 'erase', status: 'failed', exclusion: null },
    ],
  }
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [makeJob(eraseJobA, 'erase', 'completed')],
    fleetBlockers: [],
    updatedAt: '2026-11-20T04:15:05Z',
  })

  await page.clock.runFor(5100)

  // Exactly ONE alert: the auto-deploy chain alert. Inner stage batch & member jobs MUST NOT alert.
  await expect(page.locator('.job-alert-notification')).toHaveCount(1)
  await expect(page.getByTestId(`job-alert-${eraseBatchId}`)).toHaveCount(0)
  await expect(page.getByTestId(`job-alert-${eraseJobA}`)).toHaveCount(0)
  await expect(page.getByTestId(`job-alert-${eraseJobB}`)).toHaveCount(0)

  const chainAlert = page.getByTestId(`job-alert-${chainId}`)
  await expect(chainAlert).toBeVisible()
  await expect(chainAlert).toHaveAttribute('data-job-alert-kind', 'auto_deploy')
  await expect(chainAlert).toHaveAttribute('data-job-alert-tone', 'error')
  await expect(chainAlert.getByTestId('job-alert-result')).toHaveText('已停止')
  await expect(chainAlert.getByTestId('job-alert-summary')).toHaveText('停在：擦除')

  // Does not auto-dismiss after 15s.
  await page.clock.runFor(15_000)
  await expect(chainAlert).toBeVisible()

  // Clicking "查看" opens batch tab in auto mode so BatchAutoDeployProgress is visible.
  await chainAlert.getByTestId('job-alert-view').click()
  await expect(page.getByTestId('tab-batch')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  expect(findWriteRequests(requests)).toEqual([])
})

test('background tab uses （工作完成）, upgrades to （需要處理） without downgrading or stacking, and restores on foreground', async ({ page }) => {
  await page.clock.install()
  const okJobId = 'job-bg-ok'
  const failJobId = 'job-bg-fail'
  const okJob2Id = 'job-bg-ok-2'

  const { control } = await setupApi(page, {
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(okJobId, 'prepare', 'running')],
        updatedAt: '2026-11-20T04:01:00Z',
      }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await expect(page).toHaveTitle('AIDC BMaaS')

  await setVisibility(page, true)

  // 1. Normal completion in background -> （工作完成）AIDC BMaaS
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(okJobId, 'prepare', 'completed'),
      makeJob(failJobId, 'deploy', 'running'),
    ],
    updatedAt: '2026-11-20T04:05:00Z',
  })
  await page.clock.runFor(5100)
  await expect(page).toHaveTitle('（工作完成）AIDC BMaaS')

  // 2. Failure in background -> upgrades to （需要處理）AIDC BMaaS (never stacks!)
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(okJobId, 'prepare', 'completed'),
      makeJob(failJobId, 'deploy', 'failed'),
      makeJob(okJob2Id, 'inspect', 'running'),
    ],
    updatedAt: '2026-11-20T04:10:00Z',
  })
  await page.clock.runFor(5100)
  await expect(page).toHaveTitle('（需要處理）AIDC BMaaS')

  // 3. Another normal completion while still hidden -> MUST stay （需要處理） (never downgrade or stack!)
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(okJobId, 'prepare', 'completed'),
      makeJob(failJobId, 'deploy', 'failed'),
      makeJob(okJob2Id, 'inspect', 'completed'),
    ],
    updatedAt: '2026-11-20T04:15:00Z',
  })
  await page.clock.runFor(5100)
  await expect(page).toHaveTitle('（需要處理）AIDC BMaaS')

  // 4. Returning to foreground restores original title.
  await setVisibility(page, false)
  await expect(page).toHaveTitle('AIDC BMaaS')
})

test('already-finished jobs, batches, and auto-deploy chains never alert on initial load or reload', async ({ page }) => {
  await page.clock.install()
  const doneChainId = 'chain-already-done'
  const doneBatch = makeBatch({
    batchId: 'batch-already-done',
    action: 'batch_erase',
    status: 'partial',
    confirmedAt: '2026-11-20T03:00:00Z',
    members: [
      { nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: 'job-done-1' },
      { nodeUuid: NODE_B_ID, nodeName: 'NODE-B', status: 'failed', jobId: 'job-done-2' },
    ],
  })
  const doneChain: BatchAutoDeployStatus = {
    chainId: doneChainId,
    planId: 'plan-done',
    phase: 'completed',
    deadline: '2026-11-20T08:00:00Z',
    stageDeadline: '2026-11-20T05:00:00Z',
    reason: null,
    message: null,
    steps: [{ stage: 'deploy', status: 'completed', batchId: 'b-done', batch: null }],
    members: [{ nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'deploy', status: 'succeeded', exclusion: null }],
  }

  await setupApi(page, {
    initialAutoChainId: doneChainId,
    batches: [doneBatch],
    autoChains: { [doneChainId]: doneChain },
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [
          makeJob('job-old-ok', 'inspect', 'completed'),
          makeJob('job-old-fail', 'deploy', 'failed'),
          makeJob('job-old-unk', 'power', 'unknown'),
        ],
        updatedAt: '2026-11-20T04:00:00Z',
      }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await page.clock.runFor(6000)
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  await page.reload()
  await page.clock.runFor(6000)
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)
})

test('English locale and dark mode render translated single/batch/auto-deploy alerts and titles without Chinese characters', async ({ page }) => {
  await page.clock.install()
  const singleJobId = 'job-en-single-ok'
  const batchId = 'batch-en-erase-partial'
  const chainId = 'chain-en-auto-partial'

  const runningBatch = makeBatch({
    batchId,
    action: 'batch_erase',
    status: 'dispatching',
    confirmedAt: '2026-11-20T04:01:00Z',
    members: [
      { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'running', jobId: 'job-en-bc' },
      { nodeUuid: NODE_D_ID, nodeName: 'NODE-D', status: 'running', jobId: 'job-en-bd' },
    ],
  })
  const runningChain: BatchAutoDeployStatus = {
    chainId,
    planId: 'plan-en-auto',
    phase: 'running',
    deadline: '2026-11-20T08:00:00Z',
    stageDeadline: '2026-11-20T05:00:00Z',
    reason: null,
    message: null,
    steps: [{ stage: 'ready', status: 'dispatching', batchId: 'b-en-inner', batch: null }],
    members: [{ nodeUuid: NODE_E_ID, hostname: 'node-e', expectedIp: '192.0.2.15', stage: 'ready', status: 'running', exclusion: null }],
  }

  const { control } = await setupApi(page, {
    initialAutoChainId: chainId,
    batches: [runningBatch],
    autoChains: { [chainId]: runningChain },
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(singleJobId, 'ready', 'running')],
        updatedAt: '2026-11-20T04:01:00Z',
      }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)

  // First test foreground batch + auto-deploy alerts in English + dark mode.
  control.batches = [
    makeBatch({
      batchId,
      action: 'batch_erase',
      status: 'partial',
      confirmedAt: '2026-11-20T04:01:00Z',
      members: [
        { nodeUuid: NODE_C_ID, nodeName: 'NODE-C', status: 'succeeded', jobId: 'job-en-bc' },
        { nodeUuid: NODE_D_ID, nodeName: 'NODE-D', status: 'failed', jobId: 'job-en-bd' },
      ],
    }),
  ]
  control.autoChains[chainId] = {
    ...runningChain,
    phase: 'partial',
    steps: [{ stage: 'ready', status: 'partial', batchId: 'b-en-inner', batch: null }],
    members: [{ nodeUuid: NODE_E_ID, hostname: 'node-e', expectedIp: '192.0.2.15', stage: 'ready', status: 'failed', exclusion: null }],
  }

  await page.clock.runFor(3500)
  await expect(page.locator('.el-notification.job-alert-notification')).toHaveCount(2)

  // Now move to background and finish single-node job -> "(Job Done) AIDC BMaaS"
  await setVisibility(page, true)
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(singleJobId, 'ready', 'completed'),
      makeJob('job-en-fail-bg', 'deploy', 'running'),
    ],
    updatedAt: '2026-11-20T04:10:00Z',
  })
  await page.clock.runFor(5100)
  await expect(page).toHaveTitle('(Job Done) AIDC BMaaS')

  // Verify zero Chinese characters and dark surface across all 3 visible alerts.
  const notifications = page.locator('.el-notification.job-alert-notification')
  await expect(notifications).toHaveCount(3)
  for (const el of await notifications.all()) {
    const text = (await el.innerText()).trim()
    expect(text).not.toMatch(/[\u4e00-\u9fff]/)
    const bg = await el.evaluate(node => getComputedStyle(node).backgroundColor)
    expect(bg).not.toBe('rgb(255, 255, 255)')
  }

  await expect(page.getByTestId(`job-alert-${batchId}`).getByTestId('job-alert-summary')).toContainText('Batch erase: 1 succeeded, 1 failed')
  await expect(page.getByTestId(`job-alert-${chainId}`).getByTestId('job-alert-summary')).toContainText('Stopped at: Network Prep')

  // Failure in background upgrades title to "(Action Needed) AIDC BMaaS".
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [
      makeJob(singleJobId, 'ready', 'completed'),
      makeJob('job-en-fail-bg', 'deploy', 'failed'),
    ],
    updatedAt: '2026-11-20T04:15:00Z',
  })
  await page.clock.runFor(5100)
  await expect(page).toHaveTitle('(Action Needed) AIDC BMaaS')

  // Restore on foreground.
  await setVisibility(page, false)
  await expect(page).toHaveTitle('AIDC BMaaS')
})

test('full-auto deploy completed auto-dismisses after 10s, cancelled persists, and same job/batch/chain never duplicates', async ({ page }) => {
  await page.clock.install()
  const chainId = 'chain-auto-complete-1'
  const innerDeployBatchId = 'batch-auto-stage-deploy'
  const deployJobA = 'job-auto-dep-a'

  const innerBatchRunning = makeBatch({
    batchId: innerDeployBatchId,
    action: 'batch_deploy',
    status: 'dispatching',
    confirmedAt: '2026-11-20T04:01:00Z',
    members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'running', jobId: deployJobA }],
  })
  const runningChain: BatchAutoDeployStatus = {
    chainId,
    planId: 'plan-auto-ok',
    phase: 'running',
    deadline: '2026-11-20T08:00:00Z',
    stageDeadline: '2026-11-20T05:00:00Z',
    reason: null,
    message: null,
    steps: [{ stage: 'deploy', status: 'dispatching', batchId: innerDeployBatchId, batch: innerBatchRunning }],
    members: [{ nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'deploy', status: 'running', exclusion: null }],
  }

  const { control } = await setupApi(page, {
    initialAutoChainId: chainId,
    batches: [innerBatchRunning],
    autoChains: { [chainId]: runningChain },
    nodes: {
      [NODE_A_ID]: makeNodeState({
        id: NODE_A_ID,
        name: 'NODE-A',
        jobs: [makeJob(deployJobA, 'deploy', 'running')],
        updatedAt: '2026-11-20T04:01:30Z',
      }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  const innerBatchDone = makeBatch({
    batchId: innerDeployBatchId,
    action: 'batch_deploy',
    status: 'completed',
    confirmedAt: '2026-11-20T04:01:00Z',
    members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'succeeded', jobId: deployJobA }],
  })
  control.batches = [innerBatchDone]
  control.autoChains[chainId] = {
    ...runningChain,
    phase: 'completed',
    steps: [{ stage: 'deploy', status: 'completed', batchId: innerDeployBatchId, batch: innerBatchDone }],
    members: [{ nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'deploy', status: 'succeeded', exclusion: null }],
  }
  control.nodes[NODE_A_ID] = makeNodeState({
    id: NODE_A_ID,
    name: 'NODE-A',
    jobs: [makeJob(deployJobA, 'deploy', 'completed')],
    updatedAt: '2026-11-20T04:15:02Z',
  })

  await page.clock.runFor(5100)
  const alertBody = page.getByTestId(`job-alert-${chainId}`)
  await expect(alertBody).toBeVisible()
  await expect(alertBody).toHaveAttribute('data-job-alert-tone', 'success')
  await expect(alertBody.getByTestId('job-alert-result')).toHaveText('完成')
  await expect(alertBody.getByTestId('job-alert-summary')).toHaveText('共 1 台完成部署')
  // Inner stage batch and member job did not fire separately.
  await expect(page.locator('.job-alert-notification')).toHaveCount(1)

  // Completed auto-deploy auto-dismisses after 10s, and never re-fires on subsequent refreshes.
  await page.clock.runFor(10_500)
  await expect(alertBody).toHaveCount(0)
  await page.getByTestId('refresh').click()
  await page.clock.runFor(5000)
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)
})

test('full-auto deploy cancelled alerts once with stopped stage and does not auto-dismiss', async ({ page }) => {
  await page.clock.install()
  const chainId = 'chain-auto-cancelled-1'
  const ipBatchId = 'batch-auto-stage-ip'

  const ipBatchRunning = makeBatch({
    batchId: ipBatchId,
    action: 'batch_ip',
    status: 'draining',
    confirmedAt: '2026-11-20T04:01:00Z',
    members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'running', jobId: 'job-auto-ip-a' }],
  })
  const runningChain: BatchAutoDeployStatus = {
    chainId,
    planId: 'plan-auto-cancel',
    phase: 'running',
    deadline: '2026-11-20T08:00:00Z',
    stageDeadline: '2026-11-20T05:00:00Z',
    reason: null,
    message: null,
    steps: [{ stage: 'ip', status: 'draining', batchId: ipBatchId, batch: ipBatchRunning }],
    members: [{ nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'ip', status: 'running', exclusion: null }],
  }

  const { control } = await setupApi(page, {
    initialAutoChainId: chainId,
    batches: [ipBatchRunning],
    autoChains: { [chainId]: runningChain },
    nodes: {
      [NODE_A_ID]: makeNodeState({ id: NODE_A_ID, name: 'NODE-A', updatedAt: '2026-11-20T04:01:30Z' }),
      [NODE_B_ID]: makeNodeState({ id: NODE_B_ID, name: 'NODE-B' }),
    },
  })

  await page.goto('/')
  await expect(page.locator('.job-alert-notification')).toHaveCount(0)

  const ipBatchCancelled = makeBatch({
    batchId: ipBatchId,
    action: 'batch_ip',
    status: 'cancelled',
    confirmedAt: '2026-11-20T04:01:00Z',
    cancelledAt: FINISHED_AT,
    members: [{ nodeUuid: NODE_A_ID, nodeName: 'NODE-A', status: 'cancelled', jobId: 'job-auto-ip-a' }],
  })
  control.batches = [ipBatchCancelled]
  control.autoChains[chainId] = {
    ...runningChain,
    phase: 'cancelled',
    steps: [{ stage: 'ip', status: 'cancelled', batchId: ipBatchId, batch: ipBatchCancelled }],
    members: [{ nodeUuid: NODE_A_ID, hostname: 'node-a', expectedIp: '192.0.2.10', stage: 'ip', status: 'cancelled', exclusion: null }],
  }

  await page.clock.runFor(3500)
  await expect(page.locator('.job-alert-notification')).toHaveCount(1)
  const alertBody = page.getByTestId(`job-alert-${chainId}`)
  await expect(alertBody).toBeVisible()
  await expect(alertBody).toHaveAttribute('data-job-alert-tone', 'info')
  await expect(alertBody.getByTestId('job-alert-result')).toHaveText('已取消')
  await expect(alertBody.getByTestId('job-alert-summary')).toHaveText('停在：設定 IP')

  // Cancelled alert stays open after 15s.
  await page.clock.runFor(15_000)
  await expect(alertBody).toBeVisible()
})
