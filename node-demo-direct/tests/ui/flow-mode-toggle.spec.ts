import { test, expect, type Page, type Route } from '@playwright/test'
import { join } from 'node:path'
import type {
  ActionId,
  BatchAutoDeployRequest,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  DemoState,
  OsImage,
  Stage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const MODE_KEY = 'aidc_batch_operation_mode'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

const synthImage: OsImage = {
  id: '00000000-0000-4000-8000-000000000099',
  name: 'Synthetic Rocky',
  distro: 'Rocky',
  variant: 'OS',
  architecture: 'x86_64',
  sha512: 'a'.repeat(128),
  virtualSizeBytes: 4 * 1024 ** 3,
  minDiskGiB: 10,
  approvalSource: 'Synthetic allowlist',
  architectureSource: 'Synthetic catalog',
  raidImageReady: true,
}

function makeStages(): Stage[] {
  const defs: Array<[ActionId, string, Stage['status'], boolean]> = [
    ['enroll', '入庫建檔', 'completed', false],
    ['prepare', '準備機器', 'ready', true],
    ['inspect', '硬體盤點', 'ready', true],
    ['erase', '完整磁碟擦除', 'pending', false],
    ['ready', '部署準備', 'pending', false],
    ['deploy', '部署作業系統', 'pending', false],
    ['accept', '交付驗收', 'ready', true],
    ['recycle', '退役回收', 'ready', true],
    ['decommission', '退出並刪除機器', 'ready', true],
  ]
  return defs.map(([id, title, status, enabled]) => ({
    id,
    title,
    buttonLabel: title,
    description: `Synthetic stage ${id}`,
    reason: status === 'completed' ? '已完成' : '',
    destructive: ['erase', 'deploy', 'recycle', 'decommission'].includes(id),
    enabled,
    status,
  }))
}

type ModeFixtureOptions = {
  batchAutoDeploy?: boolean
  storageApprovalRequired?: boolean
  inventoryOnly?: boolean
  canStartNextCycle?: boolean
  eraseNext?: boolean
  forceRemoveOffline?: boolean
  secondNodeUninspected?: boolean
  secondNodeInvalidDiskIdentity?: boolean
  nodeCount?: number
  staleApprovedInventory?: boolean
  recoveryStage?: Pick<Stage, 'id' | 'status' | 'enabled' | 'reason' | 'retryOf'>
  autoStagesStatus?: 'running' | 'completed'
}

function makeState(opts: ModeFixtureOptions): DemoState {
  const assets = Array.from({ length: opts.nodeCount ?? 2 }, (_, i) => ({
    machine: {
      id: nodeId(i),
      name: `SYN-MODE-${i + 1}`,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: `SYN-M-${i + 1}`,
      managementIp: `192.0.2.${20 + i}`,
      deploymentIp: `10.89.12.${11 + i}`,
      mac: `02:00:00:00:12:${String(i + 1).padStart(2, '0')}`,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: i === 1 && opts.secondNodeUninspected
        ? []
        : [{
          model: 'Synthetic NVMe',
          serial: i === 1 && opts.secondNodeInvalidDiskIdentity ? '' : `DISK-${i}`,
          wwn: `wwn-mode-${i}`, sizeBytes: 1e12, role: '',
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
  const stages = makeStages().map(stage => {
    if (opts.autoStagesStatus && ['prepare', 'inspect', 'erase', 'ready', 'deploy'].includes(stage.id)) {
      return { ...stage, status: opts.autoStagesStatus === 'running' && stage.id !== 'inspect' ? stage.status : opts.autoStagesStatus }
    }
    if (opts.recoveryStage?.id === stage.id) {
      return { ...stage, ...opts.recoveryStage, buttonLabel: '重新嘗試' }
    }
    if (opts.staleApprovedInventory && stage.id === 'erase') {
      return { ...stage, reason: '磁碟盤點已過期，請在第 3 步按「重新盤點」。不需重做擦除或 RAID。' }
    }
    if (opts.eraseNext) {
      if (stage.id === 'prepare' || stage.id === 'inspect') return { ...stage, status: 'completed' as const, enabled: false }
      if (stage.id === 'erase') return { ...stage, status: 'ready' as const, enabled: true }
    }
    return stage
  })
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
      inventoryOnly: opts.inventoryOnly ?? false,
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
      batchAutoDeploy: opts.batchAutoDeploy ?? true,
      forceRemoveOffline: opts.forceRemoveOffline ?? false,
    },
    offlineRemoval: opts.forceRemoveOffline
      ? { available: false, reason: 'OFFLINE_EVIDENCE_MISSING', message: null, evidence: null }
      : undefined,
    stages,
    storageApproval: opts.storageApprovalRequired || opts.staleApprovedInventory
      ? {
          required: !!opts.storageApprovalRequired,
          approved: !!opts.staleApprovedInventory,
          eligible: !!opts.storageApprovalRequired,
          reason: '',
          approvedAt: opts.staleApprovedInventory ? stamp() : null,
          inventoryCapturedAt: opts.staleApprovedInventory ? new Date(Date.now() - 31 * 60_000).toISOString() : stamp(),
          disks: [{ model: 'Synthetic NVMe', serial: 'DISK-0', wwn: 'wwn-mode-0', transport: 'nvme', sizeBytes: 1e12 }],
        }
      : undefined,
    cycle: opts.canStartNextCycle
      ? { number: 1, canStartNext: true, decommissioned: false, history: [] }
      : undefined,
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [synthImage], checkedAt: stamp(), error: null, notice: '' },
  }
}

function makeBatch(batchId: string, action: BatchDeployBatch['action'], offsetMs = 0): BatchDeployBatch {
  const at = new Date(Date.now() + offsetMs).toISOString()
  return {
    batchId,
    planId: `p-${batchId}`,
    digest: 'd'.repeat(64),
    operator: 'synthetic',
    confirmedAt: at,
    dispatchDeadlineAt: at,
    stopReason: null,
    cancelledAt: null,
    unresolvedCount: 0,
    reconciling: false,
    ipaBaseline: {},
    action,
    status: 'completed',
    concurrency: 2,
    counts: { pending: 0, admitting: 0, running: 0, blocked: 0, succeeded: 2, failed: 0, unknown: 0, cancelled: 0 },
    members: [0, 1].map(i => ({
      memberId: `m-${batchId}-${i}`,
      nodeUuid: nodeId(i),
      nodeName: `SYN-MODE-${i + 1}`,
      cycleNumber: 1,
      profileHash: 'p',
      snapshotHash: 's',
      warnings: [],
      status: 'succeeded',
      childPlanId: null,
      jobId: `job-${batchId}-${i}`,
      resultCode: null,
      startedAt: stamp(),
      finishedAt: stamp(),
      message: null,
    })),
  }
}

function makeAutoChain(): BatchAutoDeployStatus {
  return {
    chainId: 'chain-mode-1',
    planId: 'plan-mode-1',
    phase: 'completed',
    reason: null,
    message: null,
    deadline: stamp(),
    stageDeadline: stamp(),
    steps: [
      { stage: 'prepare', status: 'skipped', batchId: null, batch: null },
      { stage: 'inspect', status: 'completed', batchId: null, batch: null },
      { stage: 'erase', status: 'completed', batchId: null, batch: null },
      { stage: 'reinspect', status: 'skipped', batchId: null, batch: null },
      { stage: 'ip', status: 'skipped', batchId: null, batch: null },
      { stage: 'ready', status: 'completed', batchId: null, batch: null },
      { stage: 'deploy', status: 'completed', batchId: null, batch: null },
    ],
    members: [
      { nodeUuid: nodeId(0), hostname: 'node-01', expectedIp: '10.89.12.11', stage: 'deploy', status: 'succeeded', exclusion: null, prepareStatus: 'skipped' },
    ],
  }
}

async function mountModeApp(
  page: Page,
  opts: ModeFixtureOptions & {
    batches?: BatchDeployBatch[]
    chain?: BatchAutoDeployStatus
    throwLocalStorage?: boolean
    rejectUnapprovedInAutoPreflight?: string
  } = {},
) {
  let current = makeState(opts)
  const approvalCalls: Array<{ path: string; body: unknown }> = []
  if (opts.throwLocalStorage) {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('Blocked by synthetic storage policy', 'SecurityError')
        },
      })
    })
  }
  if (opts.chain) {
    await page.addInitScript(({ k, id }) => {
      sessionStorage.setItem(k, id)
    }, { k: AUTO_CHAIN_KEY, id: opts.chain.chainId })
  }
  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: current } })
    if (path === 'state' || path === 'refresh' || path === 'images') return route.fulfill({ json: current })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: opts.batches ?? [], defaultTemplate: '#cloud-config\n' } })
    if (path === 'batch/inspect/preflight' && opts.secondNodeUninspected) {
      return route.fulfill({ json: {
        eligible: true,
        nodes: current.assets.map(({ machine }) => ({
          nodeUuid: machine.id, eligible: true, reasons: [], warnings: [],
          mode: machine.disks.length ? 'refresh' : 'first', restoreAvailable: false,
          provisionState: machine.provisionState, powerState: machine.powerState,
        })),
      } })
    }
    if (opts.chain && path === `batch/auto-deploy/${opts.chain.chainId}`) {
      return route.fulfill({ json: opts.chain })
    }
    if (path === 'batch/auto-deploy/preflight' && opts.rejectUnapprovedInAutoPreflight) {
      const body = req.postDataJSON() as BatchAutoDeployRequest
      const bad = opts.rejectUnapprovedInAutoPreflight
      const nodes = body.members.map(m => ({
        nodeUuid: m.nodeUuid,
        eligible: m.nodeUuid !== bad,
        mode: 'first',
        restoreAvailable: false,
        reasons: m.nodeUuid === bad
          ? [{ code: 'AUTO_DISKS_NOT_APPROVED', message: '請先核定這台機器的磁碟' }]
          : [],
        warnings: [],
        provisionState: 'manageable',
        powerState: 'power off',
        diskCount: 1,
        prepareRequired: false,
        startCycleRequired: false,
        originalIp: m.nodeUuid === nodeId(0) ? '10.89.12.11' : '10.89.12.12',
        expectedIp: m.ip ?? (m.nodeUuid === nodeId(0) ? '10.89.12.11' : '10.89.12.12'),
        releaseNetwork: false,
      }))
      return route.fulfill({ json: { eligible: false, nodes } })
    }
    if (path === 'batch/approve/preflight') {
      return route.fulfill({
        json: {
          eligible: true,
          nodes: Array.from({ length: current.assets.length }, (_, i) => ({
            nodeUuid: nodeId(i),
            eligible: i === 1,
            reasons: i === 0 ? [{ code: 'APPROVAL_ALREADY_APPROVED', message: '這台機器的磁碟已核定' }] : [],
            disks: [{ model: 'Synthetic NVMe', serial: `DISK-${i}`, wwn: `wwn-mode-${i}`, transport: 'nvme', sizeBytes: 1e12 }],
            reportSha256: 'b'.repeat(64),
            capturedAt: stamp(),
          })),
        },
      })
    }
    if (path === 'storage-approval/prepare') {
      approvalCalls.push({ path, body: req.postDataJSON() })
      return route.fulfill({
        json: {
          id: 'appr-plan-1',
          confirmation: 'APPROVE SYN-MODE-1',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          disks: current.storageApproval?.disks ?? [],
          summary: ['Synthetic NVMe · DISK-0 · wwn-mode-0'],
        },
      })
    }
    if (path === 'storage-approval/execute') {
      approvalCalls.push({ path, body: req.postDataJSON() })
      current = {
        ...current,
        capabilities: { ...current.capabilities, inventoryOnly: false },
        storageApproval: current.storageApproval
          ? { ...current.storageApproval, required: false, approved: true, approvedAt: stamp() }
          : undefined,
      }
      return route.fulfill({ json: current })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route: ' + path } })
  })
  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return { approvalCalls }
}

async function selectAllTargets(page: Page) {
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
}

async function expectStageOrder(page: Page, ids: string[]) {
  const grid = page.getByTestId('phase-cycle').locator('..')
  await expect(grid.locator(':scope > .stage-card')).toHaveCount(ids.length)
  expect(await grid.locator(':scope > .stage-card').evaluateAll(cards => cards.map(card => card.getAttribute('data-testid'))))
    .toEqual(ids.map(id => `phase-${id}`))
}

async function captureCards(page: Page, filename: string, theme: 'dark' | 'light' = 'dark') {
  const folder = process.env.AIDC_T208_SHOTS
  if (!folder) return
  const current = await page.locator('html').getAttribute('data-theme')
  if ((current === 'dark') !== (theme === 'dark')) {
    await page.getByTestId('theme-toggle').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  }
  await page.getByTestId('phase-enroll').evaluate(card => card.scrollIntoView({ block: 'start' }))
  await page.screenshot({ path: join(folder, `${filename}.png`), animations: 'disabled' })
}

test('Full Auto mode with approved disks shows only the 6 minimal entries (hides steps 2-6 and 3b, keeps 1/7/8/9, offline force remove, auto-deploy, and start-cycle)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 })
  await mountModeApp(page, { canStartNextCycle: true, forceRemoveOffline: true })

  // Single target in Full Auto mode with disks approved.
  await expect(page.getByTestId('flow-mode-toggle')).toBeVisible()
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  const autoCard = page.getByTestId('phase-auto-deploy')
  const cycleCard = page.getByTestId('phase-cycle')
  await expect(autoCard.getByTestId('flow-run-all')).toHaveText('自動部署（1 台）')
  await expect(page.getByTestId('flow-batch-bar').getByTestId('flow-run-all')).toHaveCount(0)
  await expect(autoCard).toContainText('可執行')
  await expectStageOrder(page, ['enroll', 'auto-deploy', 'accept', 'recycle', 'decommission', 'cycle'])
  await expect(page.getByTestId('flow-auto-prereq-note')).toHaveCount(0)
  await expect(page.getByTestId('flow-auto-mode-note')).toContainText('第 2–6 步')

  // Steps 2–6 cards are completely hidden in Full Auto mode when disks are approved.
  for (const id of ['prepare', 'inspect', 'erase', 'ready', 'deploy']) {
    await expect(page.getByTestId(`phase-${id}`)).toHaveCount(0)
  }

  // Steps 1, 7, 8, 9 (including T206 offline force remove) and start-cycle remain visible.
  for (const id of ['enroll', 'accept', 'recycle', 'decommission']) {
    await expect(page.getByTestId(`phase-${id}`)).toBeVisible()
  }
  await expect(page.getByTestId('offline-remove-open')).toBeVisible()
  await expect(cycleCard.getByTestId('start-cycle')).toBeVisible()
  await expect(cycleCard.getByTestId('start-cycle')).toBeEnabled()
  await expect(page.getByTestId('start-cycle')).toHaveCount(1)
  await expect(page.getByTestId('cycle-panel').getByTestId('start-cycle')).toHaveCount(0)
  // Both additional cards occupy one grid column, just like their neighbours.
  const autoBox = (await autoCard.boundingBox())!
  const enrollBox = (await page.getByTestId('phase-enroll').boundingBox())!
  const cycleBox = (await cycleCard.boundingBox())!
  const recycleBox = (await page.getByTestId('phase-recycle').boundingBox())!
  expect(Math.abs(autoBox.y - enrollBox.y)).toBeLessThanOrEqual(2)
  expect(Math.abs(autoBox.width - enrollBox.width)).toBeLessThanOrEqual(2)
  expect(Math.abs(cycleBox.y - recycleBox.y)).toBeLessThanOrEqual(2)
  expect(Math.abs(cycleBox.width - recycleBox.width)).toBeLessThanOrEqual(2)

  // Ticking 2 approved machines updates Auto-deploy count, keeps flow-batch-cycle, and still hides 3b & IP.
  await selectAllTargets(page)
  await expect(autoCard.getByTestId('flow-run-all')).toHaveText('自動部署（2 台）')
  await expect(cycleCard.getByTestId('flow-batch-cycle')).toBeVisible()
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await captureCards(page, '1440-auto-multi')
})

test('Full Auto mode shows on-demand prereqs (steps 2-3 + 3b) when single machine needs disk approval and hides them automatically once approved', async ({ page }) => {
  const { approvalCalls } = await mountModeApp(page, { storageApprovalRequired: true, inventoryOnly: true })

  // Unapproved single machine in Full Auto mode: shows steps 2-3, 3b approval controls, and prereq note; steps 4-6 stay hidden.
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-auto-prereq-note')).toContainText('這台機器還沒有核定磁碟，自動部署前請先完成盤點與 3b 核定。')
  for (const id of ['prepare', 'inspect']) {
    await expect(page.getByTestId(`phase-${id}`)).toBeVisible()
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }
  for (const id of ['erase', 'ready', 'deploy']) {
    await expect(page.getByTestId(`phase-${id}`)).toHaveCount(0)
  }
  await expect(page.getByTestId('storage-approval')).toBeVisible()
  await expect(page.getByTestId('storage-approval-open')).toBeVisible()
  await expect(page.getByTestId('next-action-approve')).toBeVisible()

  // Complete single-node 3b approval without switching mode.
  await page.getByTestId('storage-approval-open').click()
  await expect(page.getByTestId('storage-approval-prompt')).toBeVisible()
  await page.getByRole('button', { name: '核定磁碟', exact: true }).click()

  await expect(page.getByTestId('storage-approval-note')).toBeVisible()
  expect(approvalCalls).toEqual([
    { path: 'storage-approval/prepare', body: {} },
    { path: 'storage-approval/execute', body: { planId: 'appr-plan-1', confirmation: 'APPROVE SYN-MODE-1' } },
  ])
  // Condition cleared: steps 2-3, 3b panel, and prereq note disappear automatically while staying in Full Auto mode.
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-auto-prereq-note')).toHaveCount(0)
  await expect(page.getByTestId('storage-approval')).toHaveCount(0)
  for (const id of ['prepare', 'inspect', 'erase', 'ready', 'deploy']) {
    await expect(page.getByTestId(`phase-${id}`)).toHaveCount(0)
  }
})

test('Full Auto multi-target offers batch preparation and inventory when a selected machine has no disks', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 })
  await mountModeApp(page, { secondNodeUninspected: true })
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  await selectAllTargets(page)
  const inspectCard = page.getByTestId('phase-inspect')
  await expect(inspectCard.getByTestId('flow-batch-approve')).toBeVisible()
  await expect(page.getByTestId('phase-auto-deploy').getByTestId('flow-auto-prereq-note'))
    .toHaveText('所選機器中有尚未盤點或未核定磁碟的目標，自動部署前請先完成盤點與 3b 核定。')
  await expectStageOrder(page, ['enroll', 'prepare', 'inspect', 'auto-deploy', 'accept', 'recycle', 'decommission', 'cycle'])
  for (const id of ['prepare', 'inspect']) {
    const name = id === 'prepare' ? '準備機器（2 台）' : '硬體盤點（2 台）'
    const button = page.getByTestId(`phase-${id}`).getByRole('button', { name, exact: true })
    await expect(button).toHaveText(/（2 台）/)
    await expect(button).toBeEnabled()
  }
  await captureCards(page, '1440-auto-prereqs-multi')
  await inspectCard.getByRole('button', { name: '硬體盤點（2 台）', exact: true }).click()
  await expect(page.getByTestId('batch-inspect-dialog')).toBeVisible()
})

test('Full Auto reveals the inspect card for 3b even when every selected machine has an inventory', async ({ page }) => {
  await mountModeApp(page, { secondNodeInvalidDiskIdentity: true })
  await selectAllTargets(page)
  await expect(page.getByTestId('phase-prepare')).toHaveCount(0)
  await expect(page.getByTestId('phase-inspect').getByTestId('flow-batch-approve')).toBeEnabled()
  await expectStageOrder(page, ['enroll', 'inspect', 'auto-deploy', 'accept', 'recycle', 'decommission', 'cycle'])
})

test('Auto-deploy preflight opens 3b for the rejected member and closing preserves all three deployment targets', async ({ page }) => {
  await mountModeApp(page, { nodeCount: 3, rejectUnapprovedInAutoPreflight: nodeId(1) })
  await selectAllTargets(page)
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  await expect(page.getByTestId('flow-run-all')).toContainText('（3 台）')

  await page.getByTestId('flow-run-all').click()
  const autoDlg = page.getByTestId('batch-auto-deploy-dialog')
  await expect(autoDlg).toBeVisible()
  await page.getByTestId('batch-auto-deploy-image-select').click()
  await page.locator('.el-popper[aria-hidden="false"]').getByRole('option', { name: /Synthetic Rocky/ }).click()
  await page.getByTestId('batch-auto-deploy-apply-mode-direct').click()
  await page.getByTestId('batch-auto-deploy-preflight-btn').click()
  await expect(page.getByTestId(`batch-auto-deploy-preflight-reasons-${nodeId(1)}`)).toContainText('AUTO_DISKS_NOT_APPROVED')

  const gotoApprove = page.getByTestId(`batch-auto-deploy-goto-approve-${nodeId(1)}`)
  await expect(gotoApprove).toBeVisible()
  await gotoApprove.click()

  await expect(autoDlg).not.toBeVisible()
  await expect(page.getByTestId('batch-approve-dialog')).toBeVisible()
  await expect(page.getByTestId(`batch-approve-node-${nodeId(1)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-approve-node-${nodeId(0)}`).getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId(`batch-approve-node-${nodeId(2)}`).getByRole('checkbox')).not.toBeChecked()
  await page.getByTestId('batch-approve-dialog').getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByTestId('batch-approve-dialog')).not.toBeVisible()
  await expect(page.getByTestId('flow-run-all')).toContainText('（3 台）')
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('aidc_batch_workset') ?? '[]')))
    .toEqual([nodeId(0), nodeId(1), nodeId(2)])
})

test('Full Auto shows failed inventory recovery ahead of a healthy earlier stage', async ({ page }) => {
  await mountModeApp(page, {
    recoveryStage: { id: 'inspect', status: 'failed', retryOf: 'synthetic-inspect', enabled: true, reason: '' },
  })
  const card = page.getByTestId('phase-inspect')
  await expect(card).toContainText('失敗')
  await expect(card.getByRole('button', { name: '重新嘗試' })).toBeEnabled()
  await expect(page.getByTestId('next-action')).toContainText('下一步：硬體盤點')
  await expect(page.getByTestId('next-action').getByRole('button', { name: '重新嘗試' })).toBeEnabled()
  await expect(page.getByTestId('phase-prepare')).toHaveCount(0)
})

test('Full Auto shows unknown erase and its recovery reason while the server disables retry', async ({ page }) => {
  const reason = '需先取得最新閒置狀態；機器仍在執行或狀態無法確認。'
  await mountModeApp(page, {
    recoveryStage: { id: 'erase', status: 'unknown', enabled: false, reason },
  })
  const card = page.getByTestId('phase-erase')
  await expect(card).toContainText('未知')
  await expect(card.getByRole('button', { name: '重新嘗試' })).toBeDisabled()
  await expect(page.getByTestId('next-action')).toContainText(reason)
  await expect(page.getByTestId('next-action').getByRole('button', { name: '重新嘗試' })).toBeDisabled()
})

test('Full Auto does not reclassify approved disks after inventory expires for single or multiple targets', async ({ page }) => {
  await mountModeApp(page, { staleApprovedInventory: true })
  const expectNoPrereqs = async () => {
    for (const id of ['flow-auto-prereq-note', 'flow-batch-approve', 'phase-prepare', 'phase-inspect']) {
      await expect(page.getByTestId(id)).toHaveCount(0)
    }
  }
  const expired = page.getByTestId('inventory-expired')
  const expectAutoExpiredWording = async () => {
    // Step 3 is hidden in Full Auto, so the alert must not send the operator to it as the only path.
    await expect(expired).toContainText('按「自動部署」會在部署前重新盤點')
    await expect(expired).toContainText('切換到逐步模式')
  }
  await expectNoPrereqs()
  await expectAutoExpiredWording()
  await selectAllTargets(page)
  await expect(page.getByTestId('flow-run-all')).toContainText('（2 台）')
  await expectNoPrereqs()
  await expectAutoExpiredWording()

  // Step-by-step shows step 3 again and keeps the original wording.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('phase-inspect')).toBeVisible()
  await expect(expired).toContainText('磁碟盤點已過期，請在第 3 步按「重新盤點」。')
  await expect(expired).not.toContainText('自動部署')
})

test('Full Auto mode points the next-action box at Auto-deploy when the next step is 2-6 (approved), and Step-by-step restores its button', async ({ page }) => {
  // Case A: next step is step 2 (prepare) on an approved machine -> points to Auto-deploy.
  await mountModeApp(page)
  const box = page.getByTestId('next-action')
  await expect(box).toContainText('準備機器')
  await expect(box).toContainText('全自動模式下此步驟由「自動部署」卡片執行。要單獨執行請切換到「逐步」。')
  await expect(box.getByRole('button')).toHaveCount(0)

  // Case B: next step is step 4 (erase) on an approved machine -> points to Auto-deploy, and Step-by-step restores its button.
  await mountModeApp(page, { eraseNext: true })
  await expect(box).toContainText('完整磁碟擦除')
  await expect(box).toContainText('全自動模式下此步驟由「自動部署」卡片執行。要單獨執行請切換到「逐步」。')
  await expect(box.getByRole('button')).toHaveCount(0)
  await page.getByTestId('flow-mode-manual').click()
  await expect(box.getByRole('button', { name: '完整磁碟擦除' })).toBeVisible()
  await expect(box).not.toContainText('自動部署')
})

test('switching to Step-by-step hides Auto-deploy, reveals all 9 steps, and shows 3b/IP/cycle when 2+ machines are ticked', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 })
  await mountModeApp(page)

  // Switch to manual while only 1 machine is selected.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  await expect(page.getByTestId('flow-auto-mode-note')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-cycle')).toHaveCount(0)

  const steps = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle', 'decommission']
  for (const id of steps) {
    await expect(page.getByTestId(`phase-${id}`)).toBeVisible()
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }
  await expectStageOrder(page, [...steps, 'cycle'])
  await expect(page.getByTestId('phase-auto-deploy')).toHaveCount(0)
  const cycleCard = page.getByTestId('phase-cycle')
  await expect(cycleCard.getByRole('button')).toBeDisabled()
  await expect(cycleCard).toContainText('需先完成第 8 步退役與回收入池')
  await captureCards(page, '1440-manual-single')

  // Tick 2 machines: 3b, IP, and start-cycle all appear.
  await selectAllTargets(page)
  await expect(page.getByTestId('phase-inspect').getByTestId('flow-batch-approve')).toBeEnabled()
  await expect(page.getByTestId('phase-ready').getByTestId('flow-batch-ip')).toBeEnabled()
  await expect(cycleCard.getByTestId('flow-batch-cycle')).toBeEnabled()
  await captureCards(page, '1440-manual-multi')
  await captureCards(page, '1440-manual-light', 'light')
})

for (const [status, label] of [['completed', '已完成'], ['running', '進行中']] as const) {
  test(`Auto-deploy card reflects ${status} stage state`, async ({ page }) => {
    await mountModeApp(page, { autoStagesStatus: status })
    await expect(page.getByTestId('phase-auto-deploy')).toContainText(label)
  })
}

test('selected mode persists in localStorage across reload', async ({ page }) => {
  await mountModeApp(page)
  await page.getByTestId('flow-mode-manual').click()
  expect(await page.evaluate(k => localStorage.getItem(k), MODE_KEY)).toBe('manual')

  await page.reload()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeVisible()

  // Switch back to auto and confirm persistence.
  await page.getByTestId('flow-mode-auto').click()
  expect(await page.evaluate(k => localStorage.getItem(k), MODE_KEY)).toBe('auto')
  await page.reload()
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('phase-erase')).toHaveCount(0)
})

test('throwing localStorage still renders Full Auto mode without crashing', async ({ page }) => {
  await mountModeApp(page, { throwLocalStorage: true })
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('phase-erase')).toHaveCount(0)

  // Clicking manual still works in-memory even when localStorage.setItem throws.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeVisible()
})

test('board next-step targeting step 3 or step 4 switches approved machines to Step-by-step so there is no dead-end', async ({ page }) => {
  await mountModeApp(page, {
    batches: [makeBatch('b-prep-1', 'batch_prepare', 2000), makeBatch('b-insp-1', 'batch_inspect', 0)],
    chain: makeAutoChain(),
  })

  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  // Progress card headings omit "第 N 步：" numbering.
  const expectedNames: Array<[string, string]> = [
    ['prepare', '回收至可管理'],
    ['inspect', '盤點'],
    ['erase', '擦除'],
    ['reinspect', '重新盤點'],
    ['ip', '設定 IP'],
    ['ready', '網路準備'],
    ['deploy', '部署'],
  ]
  for (const [stage, title] of expectedNames) {
    const stepCard = page.getByTestId(`batch-auto-deploy-step-${stage}`)
    await expect(stepCard).toContainText(title)
    await expect(stepCard).not.toContainText(/第 \d+ 步：/)
  }

  // 1) Prepare batch -> "next step" targets step 3 (inspect): switches to Step-by-step and highlights phase-inspect!
  await expect(page.getByTestId('batch-next-step')).toContainText('第 3 步：批次盤點')
  await page.getByTestId('batch-next-step').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('phase-inspect')).toHaveAttribute('data-highlighted', 'true')
  await expect(page.getByTestId('phase-inspect').getByRole('button', { name: '硬體盤點（2 台）', exact: true })).toBeVisible()

  // Switch back to Full Auto and test inspect batch -> "next step" targets step 4 (erase).
  await page.getByTestId('flow-mode-auto').click()
  await expect(page.getByTestId('phase-erase')).toHaveCount(0)
  await page.getByTestId('batch-history-select').click()
  await page.getByRole('option', { name: /b-insp-1/ }).click()
  await expect(page.getByTestId('batch-next-step')).toContainText('第 4 步：批次擦除')
  await page.getByTestId('batch-next-step').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  await expect(page.getByTestId('phase-erase')).toHaveAttribute('data-highlighted', 'true')
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeVisible()
  // Auto-deploy progress card remains visible in manual mode too.
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
})

test('batchAutoDeployEnabled=false hides the mode toggle and renders Step-by-step mode', async ({ page }) => {
  await mountModeApp(page, { batchAutoDeploy: false })

  await expect(page.getByTestId('flow-mode-toggle')).toHaveCount(0)
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  await expect(page.getByTestId('flow-auto-mode-note')).toHaveCount(0)
  for (const id of ['prepare', 'inspect', 'erase', 'ready', 'deploy']) {
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }

  await selectAllTargets(page)
  await expect(page.getByTestId('flow-batch-bar')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-approve')).toBeVisible()
  await expect(page.getByTestId('flow-batch-ip')).toBeVisible()
  await expect(page.getByTestId('flow-batch-cycle')).toBeVisible()
})

test('English dark mode at 390px renders both modes, prereq note, and timeline with zero Chinese characters and zero horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mountModeApp(page, { storageApprovalRequired: true, chain: makeAutoChain() })

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  const checkNoHanAndOverflow = async () => {
    const text = await page.evaluate(() => {
      const toggleText = document.querySelector('[data-testid="language-toggle"]')?.textContent?.trim() ?? ''
      const bodyText = document.body.innerText
      return toggleText ? bodyText.replace(toggleText, '') : bodyText
    })
    expect(text).not.toMatch(noHan)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  }

  // Full Auto mode with prereq note visible.
  await expect(page.getByTestId('flow-run-all')).toHaveText('Auto-deploy (1 machines)')
  await expect(page.getByTestId('flow-auto-prereq-note')).toContainText('3b disk approval')
  const chain = page.getByTestId('batch-auto-deploy-chain')
  await expect(chain).toBeVisible()
  await expect(chain).not.toContainText(noHan)
  await expect(page.getByTestId('batch-auto-deploy-steps')).toBeVisible()
  const prepare = page.getByTestId('batch-auto-deploy-step-prepare')
  await expect(prepare).toContainText('Return to Manageable')
  await expect(prepare).not.toContainText(/Step \d+:/)
  await checkNoHanAndOverflow()

  // Full Auto with every machine ticked: multi-target label and prereq note in English, no overflow.
  await selectAllTargets(page)
  await expect(page.getByTestId('flow-run-all')).toContainText('(2 machines)')
  await expect(page.getByTestId('flow-auto-prereq-note')).toContainText('Some selected machines')
  await expect(chain).not.toContainText(noHan)
  await checkNoHanAndOverflow()
  await captureCards(page, '390-auto-multi')

  // Switch to Step-by-step mode and verify zero Chinese & zero overflow.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('phase-erase')).toBeVisible()
  await expect(page.getByTestId('flow-batch-ip')).toBeVisible()
  await checkNoHanAndOverflow()
})
