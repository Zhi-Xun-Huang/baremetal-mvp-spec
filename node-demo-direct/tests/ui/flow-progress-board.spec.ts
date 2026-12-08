import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  BatchAutoDeployMember,
  BatchAutoDeployPlan,
  BatchAutoDeployRequest,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRunStatus,
  DemoState,
  OsImage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const autoChainId = '00000000-0000-4000-8000-000000000101'
const planId = '00000000-0000-4000-8000-000000000103'
const noHan = /\p{Script=Han}/u

const image: OsImage = {
  id: '00000000-0000-4000-8000-000000000104',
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

const nodeId = (i: number) => '00000000-0000-4000-8000-00000000000' + i
const ipFor = (i: number) => '10.89.8.' + (11 + i)
const stamp = () => new Date().toISOString()

function makeState(batchAutoDeploy: boolean | undefined = true): DemoState {
  const assets = [0, 1].map(i => {
    const machine: DemoState['machine'] = {
      id: nodeId(i),
      name: 'Synthetic node ' + i,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: 'SYN-' + i,
      managementIp: '192.0.2.' + (20 + i),
      deploymentIp: ipFor(i),
      mac: '02:00:00:00:00:0' + i,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [
        { model: 'Synthetic NVMe 0', serial: i + '-DISK-0', wwn: 'synthetic-' + i + '-0', sizeBytes: 1e12, role: '' },
      ],
      provisionState: 'manageable',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    }
    return { machine, readOnly: false, note: '' }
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
      ...(batchAutoDeploy === undefined ? {} : { batchAutoDeploy }),
    },
    stages: [],
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [image], checkedAt: stamp(), error: null, notice: '' },
  }
}

function makeBatch(batchId: string, action: BatchDeployBatch['action'], status: BatchRunStatus): BatchDeployBatch {
  const allStatuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
  const memberStatus: BatchMemberStatus = status === 'completed' ? 'succeeded' : 'running'
  return {
    action,
    batchId,
    planId: 'plan-' + batchId,
    digest: '1'.repeat(64),
    status,
    operator: 'synthetic',
    confirmedAt: stamp(),
    dispatchDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    stopReason: null,
    cancelledAt: null,
    counts: Object.fromEntries(allStatuses.map(s => [s, s === memberStatus ? 1 : 0])) as BatchDeployBatch['counts'],
    unresolvedCount: memberStatus === 'running' ? 1 : 0,
    reconciling: false,
    concurrency: 1,
    ipaBaseline: {},
    members: [
      {
        nodeUuid: nodeId(0),
        nodeName: 'Synthetic node 0',
        cycleNumber: 1,
        profileHash: 'p',
        snapshotHash: 's',
        warnings: [],
        memberId: 'm-' + batchId,
        status: memberStatus,
        childPlanId: null,
        jobId: null,
        resultCode: null,
        startedAt: null,
        finishedAt: null,
        message: null,
      },
    ],
  }
}

function makeAutoChain(
  phase: BatchAutoDeployStatus['phase'],
  steps?: BatchAutoDeployStatus['steps'],
): BatchAutoDeployStatus {
  return {
    chainId: autoChainId,
    planId,
    phase,
    deadline: stamp(),
    stageDeadline: stamp(),
    reason: null,
    message: null,
    steps: steps ?? [
      { stage: 'inspect', status: phase === 'running' ? 'dispatching' : 'completed', batchId: null, batch: null },
    ],
    members: [
      {
        nodeUuid: nodeId(0),
        hostname: 'rack-01',
        expectedIp: ipFor(0),
        stage: phase === 'running' ? 'inspect' : 'deploy',
        status: phase === 'running' ? 'running' : 'succeeded',
        exclusion: null,
      },
    ],
  }
}

type PlanMemberWithCycle = BatchAutoDeployMember & { startCycleRequired?: boolean }
type PlanWithCycle = Omit<BatchAutoDeployPlan, 'members'> & { members: PlanMemberWithCycle[] }

function makeAutoPlan(input: BatchAutoDeployRequest, withStartCycle = true): PlanWithCycle {
  return {
    id: planId,
    action: 'batch_auto_deploy',
    digest: 'b'.repeat(64),
    createdBy: 'synthetic',
    createdAt: stamp(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    confirmation: 'AUTO-DEPLOY ' + input.members.length,
    ipaHash: 'ipa',
    concurrency: input.concurrency ?? 1,
    imageId: input.imageId,
    templateHash: 'tpl',
    releaseNetworkRequired: false,
    members: input.members.map((m, i) => {
      const idx = m.nodeUuid === nodeId(0) ? 0 : 1
      const machine = makeState().assets[idx]!.machine
      return {
        nodeUuid: m.nodeUuid,
        nodeName: machine.name,
        hostname: m.hostname ?? 'rack-0' + (i + 1),
        mac: machine.mac,
        cycleNumber: 1,
        identityHash: 'id',
        registrationRevision: null,
        originalIp: ipFor(idx),
        expectedIp: m.ip ?? ipFor(idx),
        initialProvisionState: idx === 1 ? 'available' : 'manageable',
        initialPowerState: 'power off',
        prepareRequired: idx === 1,
        ...(withStartCycle && idx === 1 ? { startCycleRequired: true } : {}),
        storageMode: m.storageMode,
        storageTarget: m.storageTarget,
        releaseNetwork: false,
        ipNetworkHash: null,
        disks: machine.disks.map(d => ({
          wwn: d.wwn,
          serial: d.serial,
          model: d.model,
          transport: 'nvme',
          size_bytes: d.sizeBytes,
        })),
        image,
        imageHash: 'img',
        configDriveSha256: 'drv',
      }
    }),
  }
}

async function setupApp(
  page: Page,
  opts: {
    batchAutoDeploy?: boolean
    hardwareEnabled?: boolean
    batches?: BatchDeployBatch[]
    autoChain?: BatchAutoDeployStatus
    withStartCycle?: boolean
    onReconcile?: (batchId: string) => void
  } = {},
) {
  const initial = makeState(opts.batchAutoDeploy)
  if (opts.hardwareEnabled !== undefined) {
    initial.capabilities.hardwareEnabled = opts.hardwareEnabled
  }
  const batches = opts.batches ?? []
  const autoChain = opts.autoChain

  if (autoChain) {
    await page.addInitScript(
      ({ aKey, aId }) => {
        sessionStorage.setItem(aKey, aId)
      },
      {
        aKey: AUTO_CHAIN_KEY,
        aId: autoChainId,
      },
    )
  }

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const body = req.postDataJSON()

    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: initial } })
    if (path === 'state' || path === 'images') return route.fulfill({ json: initial })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches, defaultTemplate: '#cloud-config\n' } })
    if (path === 'batch/auto-deploy/preflight') {
      const input = body as BatchAutoDeployRequest
      return route.fulfill({
        json: {
          eligible: true,
          nodes: input.members.map((m, idx) => ({
            nodeUuid: m.nodeUuid,
            eligible: true,
            mode: 'first',
            restoreAvailable: false,
            reasons: [],
            warnings: [],
            provisionState: idx === 1 ? 'available' : 'manageable',
            powerState: 'power off',
            diskCount: 1,
            prepareRequired: idx === 1,
            originalIp: ipFor(idx),
            expectedIp: ipFor(idx),
            releaseNetwork: false,
          })),
        },
      })
    }
    if (path === 'batch/auto-deploy/plans') {
      const input = body as BatchAutoDeployRequest
      return route.fulfill({
        json: {
          eligible: true,
          nodes: [],
          plan: makeAutoPlan(input, opts.withStartCycle ?? true),
        },
      })
    }
    if (path === `batch/auto-deploy/${autoChainId}` && autoChain) {
      return route.fulfill({ json: autoChain })
    }
    const recMatch = path.match(/^batch-deploy\/batches\/([^/]+)\/reconcile$/)
    if (recMatch && req.method() === 'POST') {
      const targetId = decodeURIComponent(recMatch[1]!)
      opts.onReconcile?.(targetId)
      const matched = batches.find(b => b.batchId === targetId) ?? batches[0]
      if (matched) return route.fulfill({ json: { batch: matched } })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route' } })
  })

  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
}

// D3 removed the auto/manual mode toggle; all batches and any active auto-deploy chain
// now render together below the lifecycle flow without mode filtering.
test('merged flow shows active auto-deploy chain and all batches without mode toggle', async ({ page }) => {
  const chainInspect = makeBatch('chain-in', 'batch_inspect', 'completed')
  const chainErase = makeBatch('chain-er', 'batch_erase', 'dispatching')
  const unrelatedRunning = makeBatch('run-insp', 'batch_inspect', 'dispatching')
  const unrelatedReconcile = makeBatch('rec-eras', 'batch_erase', 'needs_reconciliation')
  const unrelatedDone = makeBatch('done-dep', 'batch_deploy', 'completed')

  await setupApp(page, {
    batchAutoDeploy: true,
    batches: [chainInspect, chainErase, unrelatedRunning, unrelatedReconcile, unrelatedDone],
    autoChain: makeAutoChain('completed', [
      { stage: 'inspect', status: 'completed', batchId: chainInspect.batchId, batch: null },
      { stage: 'erase', status: 'dispatching', batchId: chainErase.batchId, batch: null },
    ]),
  })

  await expect(page.getByTestId('batch-mode-toggle')).toHaveCount(0)
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  const selector = page.getByTestId('batch-board').locator('.batch-select')
  await selector.click()
  const visiblePopper = page.locator('.el-select-dropdown:visible')
  await expect(visiblePopper.getByRole('option', { name: /#run-insp/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#rec-eras/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#chain-in/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#chain-er/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#done-dep/ })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('expanding a stage inside auto-deploy card shows native board with actions and collapses cleanly; 390px dark English passes', async ({ page }) => {
  const reconciled: string[] = []
  const chainIpBatch = makeBatch('chain-ip', 'batch_ip', 'needs_reconciliation')
  chainIpBatch.counts.running = 0
  chainIpBatch.counts.unknown = 1
  chainIpBatch.unresolvedCount = 1
  chainIpBatch.members[0]!.status = 'unknown'

  await setupApp(page, {
    batchAutoDeploy: true,
    batches: [chainIpBatch],
    autoChain: makeAutoChain('needs_reconciliation', [
      { stage: 'inspect', status: 'completed', batchId: null, batch: null },
      { stage: 'ip', status: 'needs_reconciliation', batchId: chainIpBatch.batchId, batch: null },
    ]),
    onReconcile: id => reconciled.push(id),
  })

  const chainCard = page.getByTestId('batch-auto-deploy-chain')
  await expect(chainCard).toBeVisible()
  await expect(page.getByTestId('flow-progress-section')).toBeVisible()

  const toggleBtn = page.getByTestId('batch-auto-deploy-step-toggle-ip')
  await expect(toggleBtn).toContainText('展開看板（#chain-ip）')
  await toggleBtn.click()

  const embedded = page.getByTestId('batch-auto-deploy-embedded-board')
  await expect(embedded).toBeVisible()
  await expect(embedded.getByTestId('batch-board')).toContainText('批次設定部署 IP 看板')
  await expect(embedded.getByTestId('batch-cancel')).toBeVisible()
  await expect(embedded.getByTestId('batch-close')).toBeVisible()

  const reconcileBtn = embedded.getByTestId('batch-reconcile')
  await expect(reconcileBtn).toBeEnabled()
  await reconcileBtn.click()
  await expect.poll(() => reconciled).toEqual(['chain-ip'])

  // Check English + Dark + 390px while expanded
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(toggleBtn).toContainText('Collapse Board (#chain-ip)')
  await expect(chainCard).not.toContainText(noHan)
  await expect.poll(() =>
    chainCard.evaluate(el => Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth)),
  ).toBeLessThanOrEqual(1)

  // Collapse again
  await toggleBtn.click()
  await expect(embedded).toHaveCount(0)
  await expect(toggleBtn).toContainText('Expand Board (#chain-ip)')
})

test('embedded board respects hardwareEnabled read-only gate', async ({ page }) => {
  const chainEraseBatch = makeBatch('chain-er-ro', 'batch_erase', 'needs_reconciliation')
  await setupApp(page, {
    batchAutoDeploy: true,
    hardwareEnabled: false,
    batches: [chainEraseBatch],
    autoChain: makeAutoChain('needs_reconciliation', [
      { stage: 'erase', status: 'needs_reconciliation', batchId: chainEraseBatch.batchId, batch: null },
    ]),
  })

  await page.getByTestId('batch-auto-deploy-step-toggle-erase').click()
  const embedded = page.getByTestId('batch-auto-deploy-embedded-board')
  await expect(embedded).toBeVisible()
  await expect(embedded.getByTestId('batch-reconcile')).toBeDisabled()
  await expect(embedded.getByTestId('batch-cancel')).toBeDisabled()
  await expect(embedded.getByTestId('batch-close')).toBeDisabled()
})

async function selectOption(page: Page, testId: string, option: string | RegExp) {
  await page.getByTestId(testId).click()
  const dropdown = page.locator('.el-popper[aria-hidden="false"]')
  await expect(dropdown).toHaveCount(1)
  await dropdown.getByRole('option', { name: option }).click()
  await expect(dropdown).toHaveCount(0)
}

test('confirmation shows startCycleRequired badge when true and omits when absent; English dark 390px has no Chinese or overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupApp(page, { batchAutoDeploy: true, withStartCycle: true })

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  // Verify Auto-deploy button in English dark 390px
  await expect(page.getByTestId('phase-auto-deploy').getByTestId('flow-run-all')).toHaveText('Auto-deploy (1 machines)')
  await expect(page.getByTestId('flow-batch-bar')).not.toContainText(noHan)
  await expect(page.getByTestId('phase-auto-deploy')).not.toContainText(noHan)
  await expect(page.getByTestId('phase-cycle')).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1)

  // Open auto-deploy dialog and reach review screen
  await page.getByTestId('flow-run-all').click()
  await selectOption(page, 'batch-auto-deploy-image-select', /Synthetic Rocky/)
  await page.getByTestId('batch-auto-deploy-select-all').click()
  for (const i of [0, 1]) {
    await selectOption(page, 'batch-auto-deploy-mode-' + nodeId(i), /direct/i)
  }
  await page.getByTestId('batch-auto-deploy-preflight-btn').click()
  await expect(page.getByTestId('batch-auto-deploy-preflight')).toBeVisible()
  await page.getByTestId('batch-auto-deploy-plan-create').click()
  await expect(page.getByTestId('batch-auto-deploy-review')).toBeVisible()

  // Node 0: no startCycleRequired -> omitted; Node 1: startCycleRequired=true -> visible alongside prepareRequired
  await expect(page.getByTestId('batch-auto-deploy-start-cycle-' + nodeId(0))).toHaveCount(0)
  await expect(page.getByTestId('batch-auto-deploy-start-cycle-' + nodeId(1))).toContainText('Will start new cycle first')
  await expect(page.getByTestId('batch-auto-deploy-plan-member-' + nodeId(1))).toContainText('Will return to manageable first')
  await expect(page.getByTestId('batch-auto-deploy-dialog')).not.toContainText(noHan)
  await expect.poll(() =>
    page.getByTestId('batch-auto-deploy-dialog').evaluate(el => {
      const box = el.getBoundingClientRect()
      return Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth, box.right - innerWidth, -box.left)
    }),
  ).toBeLessThanOrEqual(1)

  // Switch back to Chinese to verify Chinese label too
  await page.getByTestId('batch-auto-deploy-dialog').getByRole('button', { name: 'Cancel' }).click()
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('flow-run-all').click()
  await selectOption(page, 'batch-auto-deploy-image-select', /Synthetic Rocky/)
  await page.getByTestId('batch-auto-deploy-select-all').click()
  for (const i of [0, 1]) {
    await selectOption(page, 'batch-auto-deploy-mode-' + nodeId(i), '單碟部署（direct）')
  }
  await page.getByTestId('batch-auto-deploy-preflight-btn').click()
  await page.getByTestId('batch-auto-deploy-plan-create').click()
  await expect(page.getByTestId('batch-auto-deploy-start-cycle-' + nodeId(0))).toHaveCount(0)
  await expect(page.getByTestId('batch-auto-deploy-start-cycle-' + nodeId(1))).toContainText('會先開始新一輪')
  await expect(page.getByTestId('batch-auto-deploy-plan-member-' + nodeId(1))).toContainText('會先轉回 manageable')
})
