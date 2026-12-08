import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRecycleMember,
  BatchRecyclePlan,
  BatchRecyclePreflightNode,
  BatchRunStatus,
  DemoState,
  StorageMode,
} from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

const allStatuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']

function state(count = 3): DemoState {
  const machine: DemoState['machine'] = {
    id: 'node-A',
    name: 'node-A',
    vendor: 'Synthetic',
    model: 'Fixture',
    serial: 'SYN-A',
    managementIp: '10.0.0.1',
    deploymentIp: '10.0.0.11',
    mac: '02:00:00:00:00:01',
    bmcUrl: '',
    cpu: 'Synthetic CPU',
    cpuThreads: 8,
    memoryGiB: 32,
    gpus: [],
    disks: [
      { model: 'Disk 1', serial: 'SN1', wwn: '0x1111', sizeBytes: 1e12, role: 'data' },
      { model: 'Disk 2', serial: 'SN2', wwn: '0x2222', sizeBytes: 1e12, role: 'data' },
    ],
    provisionState: 'active',
    powerState: 'power on',
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true,
    machine,
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      batchDeploy: true,
      batchReady: true,
      batchPrepare: true,
      batchInspect: true,
      batchErase: true,
      batchIp: true,
      batchRecycle: true,
      batchDispatch: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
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
    })),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: new Date().toISOString(),
    assets: Array.from({ length: count }, (_, i) => ({
      machine: {
        ...machine,
        id: 'node-' + String.fromCharCode(65 + i),
        name: 'node-' + String.fromCharCode(65 + i),
        deploymentIp: '10.0.0.' + (11 + i),
        mac: '02:00:00:00:00:0' + (i + 1),
      },
      readOnly: false,
      note: '',
    })),
    catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
  }
}

function nodes(count = 3): BatchRecyclePreflightNode[] {
  return Array.from({ length: count }, (_, i) => ({
    nodeUuid: 'node-' + String.fromCharCode(65 + i),
    eligible: true,
    reasons: [],
    warnings: i === 0 ? [{ code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS 並擦除全部核定磁碟' }] : [],
    provisionState: i === 0 ? 'active' : 'available',
    powerState: i === 0 ? 'power on' : 'power off',
    diskCount: 2,
    storageMode: i === 1 ? ('raid1' as StorageMode) : ('direct' as StorageMode),
    accepted: true,
  }))
}

function plan(index = 1, selected = ['node-A'], forceOffFallback = false): BatchRecyclePlan {
  return {
    id: 'plan-' + index,
    action: 'batch_recycle',
    createdBy: 'synthetic',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 120000).toISOString(),
    confirmation: 'RECYCLE ' + selected.length,
    digest: String(index).repeat(64),
    concurrency: Math.min(selected.length, 2),
    forceOffFallback,
    ipaBaseline: {},
    members: selected.map(nodeUuid => ({
      nodeUuid,
      nodeName: nodeUuid,
      cycleNumber: 1,
      profileHash: 'p',
      snapshotHash: 's',
      provisionState: 'active',
      powerState: 'power on',
      storageMode: (nodeUuid === 'node-B' ? 'raid1' : 'direct') as StorageMode,
      diskCount: 2,
      accepted: true,
      storageApproval: { diskWwns: ['0x1111', '0x2222'], reportSha256: 'a'.repeat(64) },
      inventoryHash: 'inv',
      warnings: [],
    })),
  }
}

function batch(status: BatchRunStatus = 'completed', statuses: BatchMemberStatus[] = ['succeeded']): BatchDeployBatch {
  return {
    action: 'batch_recycle',
    batchId: 'batch-recycle-A',
    planId: 'plan-1',
    digest: '1'.repeat(64),
    status,
    operator: 'synthetic',
    confirmedAt: new Date().toISOString(),
    dispatchDeadlineAt: new Date(Date.now() + 3600000).toISOString(),
    stopReason: null,
    cancelledAt: null,
    counts: Object.fromEntries(allStatuses.map(s => [s, statuses.filter(v => v === s).length])) as BatchDeployBatch['counts'],
    unresolvedCount: statuses.filter(s => ['pending', 'admitting', 'running', 'unknown'].includes(s)).length,
    reconciling: false,
    concurrency: 2,
    forceOffFallback: true,
    ipaBaseline: {},
    members: statuses.map((status, i) => ({
      ...plan(1, ['node-' + String.fromCharCode(65 + i)]).members[0]!,
      memberId: 'member-' + i,
      status,
      childPlanId: null,
      jobId: 'job-' + i,
      resultCode: null,
      startedAt: null,
      finishedAt: null,
      message: status === 'succeeded' ? '已退役、擦除並回到 available；可開始新一輪部署' : null,
    })),
  }
}

type Call = { path: string; method: string; body: any }
type Handler = (route: Route) => Promise<void>

async function api(page: Page, initial = state(), batches: BatchDeployBatch[] = []) {
  // Merged lifecycle flow hosts batch steps and progress board.
  const c = {
    state: initial,
    batches,
    nodes: nodes(initial.assets.length),
    requests: [] as Call[],
    plans: [] as BatchRecyclePlan[],
    eligible: true,
    mutatePlan: (_plan: BatchRecyclePlan) => {},
    handlers: new Map<string, Handler>(),
    pageErrors: [] as string[],
    consoleErrors: [] as string[],
  }
  page.on('pageerror', error => c.pageErrors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') c.consoleErrors.push(message.text())
  })
  const activeOrigin = test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== activeOrigin) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const method = route.request().method()
    const body = route.request().postData() ? route.request().postDataJSON() : undefined
    c.requests.push({ path, method, body })
    if (c.handlers.has(path)) return c.handlers.get(path)!(route)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: c.state } })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: c.batches, defaultTemplate: '' } })
    if (path === 'batch/recycle/preflight') return route.fulfill({ json: { eligible: c.nodes.every(n => n.eligible), nodes: c.nodes } })
    if (path === 'batch/recycle/plans') {
      const next = plan(c.plans.length + 1, body.members.map((m: { nodeUuid: string }) => m.nodeUuid), body.forceOffFallback)
      for (const member of next.members) {
        const row = c.nodes.find(node => node.nodeUuid === member.nodeUuid)!
        member.provisionState = row.provisionState
        member.powerState = row.powerState
        member.storageMode = row.storageMode ?? 'direct'
        member.diskCount = row.diskCount
        member.accepted = row.accepted
        member.warnings = [...row.warnings]
      }
      c.mutatePlan(next)
      c.plans.push(next)
      return route.fulfill({ json: { eligible: c.eligible, nodes: c.nodes, plan: c.eligible ? next : null } })
    }
    if (path === 'batch-deploy/execute') {
      const frozen = c.plans.at(-1)!
      const confirmed = batch('confirmed', frozen.members.map(() => 'pending'))
      confirmed.forceOffFallback = frozen.forceOffFallback
      confirmed.members = confirmed.members.map((member, i) => ({ ...member, ...frozen.members[i]! }))
      c.batches = [confirmed]
      return route.fulfill({ status: 202, json: { batchId: 'batch-recycle-A' } })
    }
    if (path.startsWith('batch-deploy/batches/')) return route.fulfill({ json: c.batches[0] })
    return route.fulfill({ json: c.state })
  })
  await page.goto('/')
  await expect(page.getByTestId('language-toggle')).toBeVisible()
  if (initial.assets.length >= 2) {
    await page.getByTestId('machine-targets-toggle').click()
    await page.getByTestId('machine-targets-all').click()
    await page.getByTestId('machine-targets-toggle').click()
  }
  return c
}

type Control = Awaited<ReturnType<typeof api>>
const requests = (c: Control, path: string) => c.requests.filter(r => r.path === path)
const row = (page: Page, suffix: string) => page.getByTestId('batch-recycle-node-node-' + suffix)
const checkbox = (page: Page, suffix: string) => row(page, suffix).getByRole('checkbox')

async function openRecycle(page: Page, clear = true) {
  await page.getByTestId('phase-recycle').getByRole('button').click()
  await expect(page.getByTestId('batch-recycle-dialog')).toBeVisible()
  if (!clear) return
  const all = page.getByTestId('batch-recycle-select-all')
  await expect(all.getByRole('checkbox')).toBeEnabled()
  if (await all.getByRole('checkbox').isChecked()) {
    await all.click()
  }
  for (const suffix of ['A', 'B', 'C']) {
    await expect(checkbox(page, suffix)).not.toBeChecked()
  }
}
async function checkNode(page: Page, suffix: string) {
  await expect(checkbox(page, suffix)).toBeEnabled()
  await row(page, suffix).locator('label.el-checkbox').click()
  await expect(checkbox(page, suffix)).toBeChecked()
}

test('01 feature gate: batchRecycle=false or undefined disables multi-target step button', async ({ page }) => {
  for (const flag of [false, undefined]) {
    const s = state()
    if (flag === undefined) delete s.capabilities.batchRecycle
    else s.capabilities.batchRecycle = flag
    const c = await api(page, s)
    await expect(page.getByTestId('phase-recycle').getByRole('button')).toBeDisabled()
    await expect(page.getByTestId('phase-batch-note-recycle')).toContainText('此步驟的批次功能未開啟')
    expect(requests(c, 'batch/recycle/preflight')).toHaveLength(0)
  }
})

test('02 feature gate: batchRecycle=true enables step 8 button with target count', async ({ page }) => {
  await api(page)
  const btn = page.getByTestId('phase-recycle').getByRole('button')
  await expect(btn).toBeEnabled()
  await expect(btn).toContainText('退役回收（3 台）')
})

test('03 preflight renders nodes, storage modes, disk count, acceptance and warning colors', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.warnings = [
    { code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS' },
    { code: 'POWER_ON_SHUTDOWN', message: '這台開機中，回收會先要求正常關機' },
  ]
  c.nodes[1]!.storageMode = 'raid1'
  c.nodes[2]!.accepted = false

  await openRecycle(page, true)
  await expect(page.getByTestId('batch-recycle-dialog')).toBeVisible()
  expect(requests(c, 'batch/recycle/preflight')[0]!.body).toEqual({
    nodeUuids: ['node-A', 'node-B', 'node-C'],
  })

  // Machine A: direct, active, power on, warnings
  const rowA = row(page, 'A')
  await expect(rowA).toContainText('active')
  await expect(rowA).toContainText('power on')
  await expect(rowA).toContainText('單碟')
  await expect(rowA).toContainText('2 顆核定磁碟')
  await expect(rowA).toContainText('已驗收')

  const warnA = page.getByTestId('batch-recycle-warnings-node-A')
  await expect(warnA).toContainText('提醒事項（仍可勾選）：')
  const warnRed = warnA.locator('li.warn-error')
  await expect(warnRed).toHaveCSS('color', 'rgb(240, 68, 56)')
  const warnOrange = warnA.locator('li.warn-warning')
  await expect(warnOrange).toHaveCSS('color', 'rgb(247, 144, 9)')

  // Machine B: RAID1 label
  const rowB = row(page, 'B')
  await expect(rowB).toContainText('OS RAID1（會先移除 RAID）')

  // Machine C: unaccepted
  const rowC = row(page, 'C')
  await expect(rowC).toContainText('未驗收')
})

test('04 ineligible reasons: RECYCLE_STAGE_UNAVAILABLE shows backend message and unaccepted hint', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false
  c.nodes[0]!.accepted = false
  c.nodes[0]!.reasons = [{ code: 'RECYCLE_STAGE_UNAVAILABLE', message: '請先完成上一個步驟。' }]

  c.nodes[1]!.eligible = false
  c.nodes[1]!.accepted = true
  c.nodes[1]!.reasons = [{ code: 'RECYCLE_DISKS_NOT_APPROVED', message: '' }]

  await openRecycle(page, true)

  const reasonsA = page.getByTestId('batch-recycle-reasons-node-A')
  await expect(reasonsA).toContainText('請先完成上一個步驟。（RECYCLE_STAGE_UNAVAILABLE）')
  await expect(reasonsA).toContainText('尚未驗收的機器請先完成第 7 步驗收')

  const reasonsB = page.getByTestId('batch-recycle-reasons-node-B')
  await expect(reasonsB).toContainText('請先到單機頁核定這台的磁碟（RECYCLE_DISKS_NOT_APPROVED）')
  await expect(reasonsB).not.toContainText('尚未驗收的機器請先完成第 7 步驗收')
})

test('05 select all toggles eligible nodes and creates plan with forceOffFallback', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false
  c.nodes[1]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]

  await openRecycle(page, true)
  const selectAll = page.getByTestId('batch-recycle-select-all')
  await selectAll.click()

  await expect(checkbox(page, 'A')).toBeChecked()
  await expect(checkbox(page, 'B')).not.toBeChecked()
  await expect(checkbox(page, 'C')).toBeChecked()

  // Toggle forceOff checkbox
  const forceOff = page.getByTestId('batch-recycle-force-off')
  await expect(forceOff).not.toBeChecked()
  await forceOff.click()
  await expect(forceOff).toBeChecked()

  // Create plan
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()

  const planReq = requests(c, 'batch/recycle/plans')[0]!
  expect(planReq.body).toEqual({
    members: [{ nodeUuid: 'node-A' }, { nodeUuid: 'node-C' }],
    concurrency: 2,
    forceOffFallback: true,
  })

  // Review shows frozen summary
  const review = page.getByTestId('batch-recycle-review')
  await expect(review).toContainText('同時處理：2 台')
  await expect(review).toContainText('強制關機備援：開')
  await expect(review).toContainText('這些機器會被關機、退役，全部已核定磁碟的資料會被永久清除')

  // Both consents gate submission
  const submitBtn = page.getByTestId('batch-recycle-confirm-submit')
  await expect(submitBtn).toBeDisabled()

  await page.getByTestId('batch-recycle-confirm-window').click()
  await expect(submitBtn).toBeDisabled()

  await page.getByTestId('batch-recycle-confirm-overwrite').click()
  await expect(submitBtn).toBeEnabled()

  // Submit confirmation
  await submitBtn.click()
  await expect(page.getByTestId('batch-recycle-dialog')).not.toBeVisible()

  const execReq = requests(c, 'batch-deploy/execute')[0]!
  expect(execReq.body).toMatchObject({
    planId: 'plan-1',
    confirmation: 'RECYCLE 2',
    exclusiveWindow: true,
    overwriteDisks: true,
  })
})

test('06 going back invalidates frozen plan and resets consents', async ({ page }) => {
  await api(page)
  await openRecycle(page, true)
  await checkNode(page, 'A')
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()

  await page.getByTestId('batch-recycle-confirm-window').click()
  await page.getByTestId('batch-recycle-back').click()

  await expect(page.getByTestId('batch-recycle-review')).not.toBeVisible()
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-confirm-window')).not.toBeChecked()
})

test('07 batch recycle board displays run and member states with forceOffFallback', async ({ page }) => {
  const b = batch('dispatching', ['running', 'succeeded'])
  b.forceOffFallback = true
  await api(page, state(), [b])

  const board = page.getByTestId('batch-board')
  await expect(board).toBeVisible()
  await expect(board.getByRole('heading', { level: 3 })).toHaveText('批次退役回收看板')
  await expect(board).toContainText('回收中')
  await expect(board).toContainText('強制關機備援：開')

  const memberA = page.getByTestId('batch-member-node-A')
  await expect(memberA).toContainText('node-A')
  await expect(memberA).toContainText('單碟')
  await expect(memberA).toContainText('2 顆磁碟')
})

test('08 English localization covers button, dialog titles, unaccepted hint, and consents', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false
  c.nodes[0]!.accepted = false
  c.nodes[0]!.reasons = [{ code: 'RECYCLE_STAGE_UNAVAILABLE', message: '請先完成上一個步驟。' }]
  c.nodes[1]!.storageMode = 'raid1'

  await page.getByTestId('language-toggle').click()

  const openBtn = page.getByTestId('phase-recycle').getByRole('button')
  await expect(openBtn).toContainText('Decommission & Recycle (3 machines)')
  await openRecycle(page, true)
  const dlg = page.getByTestId('batch-recycle-dialog')
  await expect(dlg).toContainText('Batch Retire & Recycle · Select Machines')

  // Unaccepted hint localized
  const reasonsA = page.getByTestId('batch-recycle-reasons-node-A')
  await expect(reasonsA).toContainText('Please complete the previous step first.（RECYCLE_STAGE_UNAVAILABLE）')
  await expect(reasonsA).toContainText('Machines not yet accepted must complete Step 7 acceptance first')

  // RAID1 label localized
  await expect(row(page, 'B')).toContainText('OS RAID1 (RAID will be removed first)')

  // Check node B and proceed to review
  await checkNode(page, 'B')
  await page.getByTestId('batch-recycle-plan-create').click()

  await expect(dlg).toContainText('Batch Retire & Recycle · Review & Confirm')
  await expect(page.getByTestId('batch-recycle-countdown')).toContainText('Plan valid time remaining:')
  await expect(page.getByTestId('batch-recycle-confirm-window')).toContainText('I confirm that this is a maintenance window')
  await expect(page.getByTestId('batch-recycle-confirm-overwrite')).toContainText('I understand that existing systems on these 1 machines will be terminated')
})

test('09 390px viewport fits selection and review without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await api(page)
  await openRecycle(page, true)

  const dlg = page.getByTestId('batch-recycle-dialog')
  await expect(dlg).toBeVisible()

  const checkOverflow = async () => {
    const overflow = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="batch-recycle-dialog"] .el-dialog')
      if (!el) return 0
      return el.scrollWidth - el.clientWidth
    })
    expect(overflow).toBeLessThanOrEqual(0)
  }

  await checkOverflow()

  await checkNode(page, 'A')
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()

  await checkOverflow()
})

test('10 1440x900 dark theme multi-target lifecycle flow enables all 6 batch steps', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const s = state()
  s.capabilities.batchPrepare = true
  s.capabilities.batchInspect = true
  s.capabilities.batchErase = true
  s.capabilities.batchReady = true
  s.capabilities.batchDeploy = true
  s.capabilities.batchRecycle = true

  await api(page, s)

  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  for (const id of ['phase-prepare', 'phase-inspect', 'phase-erase', 'phase-deploy', 'phase-recycle']) {
    await expect(page.getByTestId(id).getByRole('button')).toBeEnabled()
  }
  await expect(page.getByTestId('phase-ready').getByRole('button', { name: /^部署準備（\d+ 台）$/ })).toBeEnabled()
})

test('11 expired recycle plan cannot submit even after both consents are checked', async ({ page }) => {
  await page.clock.install()
  const c = await api(page)
  await openRecycle(page, true)
  await checkNode(page, 'A')
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()

  await page.getByTestId('batch-recycle-confirm-window').click()
  await page.getByTestId('batch-recycle-confirm-overwrite').click()
  const submitBtn = page.getByTestId('batch-recycle-confirm-submit')
  await expect(submitBtn).toBeEnabled()

  await page.clock.fastForward(121_000)
  await expect(page.getByTestId('batch-recycle-expired-notice')).toBeVisible()
  await expect(submitBtn).toBeDisabled()
  await expect(page.getByTestId('batch-recycle-confirm-window').getByRole('checkbox')).toBeDisabled()
  await expect(page.getByTestId('batch-recycle-confirm-overwrite').getByRole('checkbox')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})

test('12 closing dialog resets selection, forceOffFallback, and frozen plan on reopen', async ({ page }) => {
  await api(page)
  await openRecycle(page, true)
  await checkNode(page, 'A')
  const forceOff = page.getByTestId('batch-recycle-force-off')
  await forceOff.click()
  await expect(forceOff).toBeChecked()
  await page.getByTestId('batch-recycle-plan-create').click()
  await expect(page.getByTestId('batch-recycle-review')).toBeVisible()

  await page.getByTestId('batch-recycle-cancel').click()
  await expect(page.getByTestId('batch-recycle-dialog')).not.toBeVisible()

  await openRecycle(page, false)
  await expect(page.getByTestId('batch-recycle-review')).toHaveCount(0)
  await expect(page.getByTestId('batch-recycle-force-off')).not.toBeChecked()
  // Workset (A, B, C from MachineSelectBar) is re-applied cleanly rather than keeping only A.
  await expect(checkbox(page, 'A')).toBeChecked()
  await expect(checkbox(page, 'B')).toBeChecked()
  await expect(checkbox(page, 'C')).toBeChecked()
})
