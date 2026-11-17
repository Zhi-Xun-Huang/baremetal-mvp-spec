import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  BatchAutoDeployMember,
  BatchAutoDeployPlan,
  BatchAutoDeployRequest,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchReadyIpStatus,
  BatchRunStatus,
  DemoState,
  OsImage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const origin = 'http://127.0.0.1:5374'
const MODE_KEY = 'aidc_batch_operation_mode'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const READY_IP_CHAIN_KEY = 'aidc_active_ready_ip_chain'
const autoChainId = '00000000-0000-4000-8000-000000000101'
const readyIpChainId = '00000000-0000-4000-8000-000000000102'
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

function makeAutoChain(phase: BatchAutoDeployStatus['phase']): BatchAutoDeployStatus {
  return {
    chainId: autoChainId,
    planId,
    phase,
    deadline: stamp(),
    stageDeadline: stamp(),
    reason: null,
    message: null,
    steps: [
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

function makeReadyIpChain(phase: BatchReadyIpStatus['phase']): BatchReadyIpStatus {
  return {
    chainId: readyIpChainId,
    planId: 'plan-ready-ip',
    phase,
    deadline: stamp(),
    reason: null,
    message: null,
    ipBatchId: 'batch-sub-ip',
    readyBatchId: null,
    ip: null,
    ready: null,
    members: [
      {
        nodeUuid: nodeId(1),
        expectedIp: ipFor(1),
        ipStatus: phase === 'completed' ? 'succeeded' : 'running',
        readyStatus: null,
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
    batches?: BatchDeployBatch[]
    autoChain?: BatchAutoDeployStatus
    readyIpChain?: BatchReadyIpStatus
    withStartCycle?: boolean
  } = {},
) {
  const initial = makeState(opts.batchAutoDeploy)
  const batches = opts.batches ?? []
  const autoChain = opts.autoChain
  const readyIpChain = opts.readyIpChain

  if (autoChain || readyIpChain) {
    await page.addInitScript(
      ({ aKey, aId, rKey, rId, hasA, hasR }) => {
        if (hasA) sessionStorage.setItem(aKey, aId)
        if (hasR) sessionStorage.setItem(rKey, rId)
      },
      {
        aKey: AUTO_CHAIN_KEY,
        aId: autoChainId,
        rKey: READY_IP_CHAIN_KEY,
        rId: readyIpChainId,
        hasA: Boolean(autoChain),
        hasR: Boolean(readyIpChain),
      },
    )
  }

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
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
    if (path === `batch/ready-ip/${readyIpChainId}` && readyIpChain) {
      return route.fulfill({ json: readyIpChain })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route' } })
  })

  await page.goto('/')
  await page.getByTestId('tab-batch').click()
}

const byActions = (page: Page) => page.getByTestId('batch-actions').getByRole('button')

test('without batchAutoDeploy capability, toggle is hidden and fixed to manual mode', async ({ page }) => {
  await page.addInitScript(k => localStorage.setItem(k, 'auto'), MODE_KEY)
  await setupApp(page, { batchAutoDeploy: false })

  await expect(page.getByTestId('batch-mode-toggle')).toHaveCount(0)
  await expect(page.getByTestId('batch-auto-deploy-open')).toHaveCount(0)
  await expect(byActions(page)).toHaveText([
    '批次設定部署 IP',
    '2批次回收至可管理',
    '3批次盤點',
    '4批次擦除',
    '5批次網路準備',
    '6批次部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])
})

test('default full-auto mode shows auto deploy, accept, recycle and start-cycle; manual mode shows all manual buttons without auto deploy', async ({ page }) => {
  await setupApp(page, { batchAutoDeploy: true })

  await expect(page.getByTestId('batch-mode-toggle')).toBeVisible()
  await expect(byActions(page)).toHaveText([
    '全自動部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])

  await page.getByTestId('batch-mode-manual').click()
  await expect(page.getByTestId('batch-auto-deploy-open')).toHaveCount(0)
  await expect(byActions(page)).toHaveText([
    '批次設定部署 IP',
    '2批次回收至可管理',
    '3批次盤點',
    '4批次擦除',
    '5批次網路準備',
    '6批次部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])

  await page.getByTestId('batch-mode-auto').click()
  await expect(byActions(page)).toHaveText([
    '全自動部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])
})

test('localStorage persists mode across reloads and falls back to auto on corrupted or failing storage', async ({ page }) => {
  await setupApp(page, { batchAutoDeploy: true })

  await page.getByTestId('batch-mode-manual').click()
  expect(await page.evaluate(k => localStorage.getItem(k), MODE_KEY)).toBe('manual')

  await page.reload()
  await page.getByTestId('tab-batch').click()
  await expect(byActions(page)).toHaveText([
    '批次設定部署 IP',
    '2批次回收至可管理',
    '3批次盤點',
    '4批次擦除',
    '5批次網路準備',
    '6批次部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])

  // Corrupted value falls back to default auto
  await page.evaluate(k => localStorage.setItem(k, '{corrupted'), MODE_KEY)
  await page.reload()
  await page.getByTestId('tab-batch').click()
  await expect(byActions(page)).toHaveText([
    '全自動部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])

  // Throwing localStorage getter/setter uses default without crashing
  await page.addInitScript(() => {
    Object.defineProperty(Storage.prototype, 'getItem', {
      configurable: true,
      value: () => { throw new Error('storage blocked') },
    })
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      value: () => { throw new Error('storage blocked') },
    })
  })
  await page.reload()
  await page.getByTestId('tab-batch').click()
  await expect(byActions(page)).toHaveText([
    '全自動部署',
    '7批次驗收',
    '8批次退役回收',
    '批次開始新一輪',
  ])
  await page.getByTestId('batch-mode-manual').click()
  await expect(page.getByTestId('batch-auto-deploy-open')).toHaveCount(0)
})

test('progress cards filter by mode for finished batches while keeping running batches visible in both modes', async ({ page }) => {
  const finishedDeploy = makeBatch('done-dep-1', 'batch_deploy', 'completed')
  const runningInspect = makeBatch('run-insp-1', 'batch_inspect', 'dispatching')
  const finishedRecycle = makeBatch('done-rec-1', 'batch_recycle', 'completed')

  await setupApp(page, {
    batchAutoDeploy: true,
    batches: [finishedDeploy, runningInspect, finishedRecycle],
    autoChain: makeAutoChain('completed'),
    readyIpChain: makeReadyIpChain('ip_running'),
  })

  // Auto mode (default):
  // - completed autoChain visible
  // - ip_running readyIpChain visible (still running!)
  // - board shows runningInspect + finishedRecycle, hides finishedDeploy
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  await expect(page.getByTestId('batch-ready-ip-chain')).toBeVisible()
  const selector = page.getByTestId('batch-board').locator('.batch-select')
  await selector.click()
  const visiblePopper = page.locator('.el-select-dropdown:visible')
  await expect(visiblePopper.getByRole('option', { name: /#run-insp/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#done-rec/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#done-dep/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Switch to Manual mode:
  // - completed autoChain hidden
  // - ip_running readyIpChain still visible
  // - board shows finishedDeploy + runningInspect, hides finishedRecycle
  await page.getByTestId('batch-mode-manual').click()
  await expect(page.getByTestId('batch-auto-deploy-chain')).toHaveCount(0)
  await expect(page.getByTestId('batch-ready-ip-chain')).toBeVisible()
  await selector.click()
  await expect(visiblePopper.getByRole('option', { name: /#done-dep/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#run-insp/ })).toBeVisible()
  await expect(visiblePopper.getByRole('option', { name: /#done-rec/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
})

test('running auto-deploy chain remains visible in manual mode without cancelling it', async ({ page }) => {
  await setupApp(page, {
    batchAutoDeploy: true,
    autoChain: makeAutoChain('running'),
    readyIpChain: makeReadyIpChain('completed'),
  })

  // Auto mode: running autoChain visible, completed readyIpChain hidden
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  await expect(page.getByTestId('batch-ready-ip-chain')).toHaveCount(0)

  // Manual mode: running autoChain STILL visible, completed readyIpChain becomes visible
  await page.getByTestId('batch-mode-manual').click()
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
  await expect(page.getByTestId('batch-ready-ip-chain')).toBeVisible()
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

  // Verify toggle and toolbar in English dark 390px
  const toggle = page.getByTestId('batch-mode-toggle')
  await expect(toggle).toContainText('Full Auto')
  await expect(toggle).toContainText('Manual')
  await expect(page.getByTestId('batch-actions')).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1)

  // Open auto-deploy dialog and reach review screen
  await page.getByTestId('batch-auto-deploy-open').click()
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
  await page.getByTestId('batch-auto-deploy-open').click()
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
