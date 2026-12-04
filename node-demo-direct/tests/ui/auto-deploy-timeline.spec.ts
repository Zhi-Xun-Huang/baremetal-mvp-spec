import { test, expect, type Page, type Route } from '@playwright/test'
import { join } from 'node:path'
import type {
  ActionId,
  BatchAutoDeployStage,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  DemoState,
  Stage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const CHAIN_ID = '00000000-0000-4000-8000-000000000701'
const ERASE_BATCH_ID = 'b-erase-70112233'
const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

const STAGES: BatchAutoDeployStage[] = ['prepare', 'inspect', 'erase', 'reinspect', 'ip', 'ready', 'deploy']

function makeFlowStages(): Stage[] {
  const defs: Array<[ActionId, string, Stage['status'], boolean]> = [
    ['enroll', '入庫建檔', 'completed', false],
    ['prepare', '準備機器', 'completed', false],
    ['inspect', '硬體盤點', 'completed', false],
    ['erase', '完整磁碟擦除', 'completed', false],
    ['ready', '部署準備', 'completed', false],
    ['deploy', '部署作業系統', 'ready', true],
    ['accept', '交付驗收', 'pending', false],
    ['recycle', '退役回收', 'pending', false],
    ['decommission', '退出並刪除機器', 'pending', false],
  ]
  return defs.map(([id, title, status, enabled]) => ({
    id,
    title,
    buttonLabel: title,
    description: `Synthetic ${id}`,
    reason: '',
    destructive: ['erase', 'deploy', 'recycle', 'decommission'].includes(id),
    enabled,
    status,
  }))
}

function makeEraseBatch(): BatchDeployBatch {
  return {
    batchId: ERASE_BATCH_ID,
    planId: 'plan-erase-701',
    digest: 'e'.repeat(64),
    operator: 'synthetic',
    confirmedAt: stamp(),
    dispatchDeadlineAt: stamp(),
    stopReason: null,
    cancelledAt: null,
    unresolvedCount: 0,
    reconciling: false,
    ipaBaseline: {},
    action: 'batch_erase',
    status: 'completed',
    concurrency: 2,
    counts: { pending: 0, admitting: 0, running: 0, blocked: 0, succeeded: 2, failed: 0, unknown: 0, cancelled: 0 },
    members: [0, 1].map(i => ({
      memberId: `m-erase-${i}`,
      nodeUuid: nodeId(i),
      nodeName: `SYN-TL-${i + 1}`,
      cycleNumber: 1,
      profileHash: 'p',
      snapshotHash: 's',
      warnings: [],
      status: 'succeeded',
      childPlanId: null,
      jobId: `job-erase-${i}`,
      resultCode: null,
      startedAt: stamp(),
      finishedAt: stamp(),
      message: null,
    })),
  }
}

function makeChain(variant: 'running' | 'completed' | 'stopped' = 'running'): BatchAutoDeployStatus {
  const eraseBatch = makeEraseBatch()
  const stepsByVariant: Record<'running' | 'completed' | 'stopped', BatchAutoDeployStatus['steps']> = {
    running: [
      { stage: 'prepare', status: 'skipped', batchId: null, batch: null },
      { stage: 'inspect', status: 'completed', batchId: null, batch: null },
      { stage: 'erase', status: 'completed', batchId: ERASE_BATCH_ID, batch: eraseBatch },
      { stage: 'reinspect', status: 'skipped', batchId: null, batch: null },
      { stage: 'ip', status: 'skipped', batchId: null, batch: null },
      { stage: 'ready', status: 'dispatching', batchId: null, batch: null },
    ],
    completed: [
      { stage: 'prepare', status: 'skipped', batchId: null, batch: null },
      { stage: 'inspect', status: 'completed', batchId: null, batch: null },
      { stage: 'erase', status: 'completed', batchId: ERASE_BATCH_ID, batch: eraseBatch },
      { stage: 'reinspect', status: 'skipped', batchId: null, batch: null },
      { stage: 'ip', status: 'completed', batchId: null, batch: null },
      { stage: 'ready', status: 'completed', batchId: null, batch: null },
      { stage: 'deploy', status: 'completed', batchId: null, batch: null },
    ],
    stopped: [
      { stage: 'prepare', status: 'completed', batchId: null, batch: null },
      { stage: 'inspect', status: 'partial', batchId: null, batch: null },
      { stage: 'erase', status: 'needs_reconciliation', batchId: ERASE_BATCH_ID, batch: eraseBatch },
    ],
  }
  return {
    chainId: CHAIN_ID,
    planId: 'plan-tl-1',
    phase: variant,
    reason: variant === 'stopped' ? 'AUTO_RECONCILIATION_REQUIRED' : null,
    message: variant === 'stopped' ? '本段有結果待核對，已停止後續步驟' : null,
    deadline: stamp(),
    stageDeadline: stamp(),
    steps: stepsByVariant[variant],
    members: [
      {
        nodeUuid: nodeId(0),
        hostname: 'tl-node-01',
        expectedIp: '10.89.15.11',
        stage: variant === 'completed' ? 'deploy' : variant === 'stopped' ? 'erase' : 'ready',
        status: variant === 'completed' ? 'succeeded' : variant === 'stopped' ? 'unknown' : 'running',
        exclusion: null,
        prepareStatus: 'skipped',
      },
      {
        nodeUuid: nodeId(1),
        hostname: 'tl-node-02',
        expectedIp: '10.89.15.12',
        stage: variant === 'completed' ? 'deploy' : variant === 'stopped' ? 'erase' : 'ready',
        status: variant === 'completed' ? 'succeeded' : variant === 'stopped' ? 'unknown' : 'running',
        exclusion: null,
        prepareStatus: 'skipped',
      },
    ],
  }
}

function makeState(): DemoState {
  const assets = [0, 1].map(i => ({
    machine: {
      id: nodeId(i),
      name: `SYN-TL-${i + 1}`,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: `SYN-TL-${i + 1}`,
      managementIp: `192.0.2.${60 + i}`,
      deploymentIp: `10.89.15.${11 + i}`,
      mac: `02:00:00:00:15:${String(i + 1).padStart(2, '0')}`,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [{ model: 'Synthetic NVMe', serial: `DISK-${i}`, wwn: `wwn-tl-${i}`, sizeBytes: 1e12, role: '' }],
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
      batchDeploy: true,
      batchDispatch: true,
      batchAutoDeploy: true,
      batchAccept: true,
      batchApprove: true,
      batchCycle: true,
    },
    stages: makeFlowStages(),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

async function mountTimeline(page: Page, variant: 'running' | 'completed' | 'stopped' = 'running') {
  const state = makeState()
  const chain = makeChain(variant)
  const eraseBatch = makeEraseBatch()
  await page.addInitScript(({ key, id }) => {
    sessionStorage.setItem(key, id)
  }, { key: AUTO_CHAIN_KEY, id: CHAIN_ID })
  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const url = new URL(route.request().url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
    if (path === 'state' || path === 'refresh' || path === 'images') return route.fulfill({ json: state })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: [eraseBatch], defaultTemplate: '#cloud-config\n' } })
    if (path === `batch/auto-deploy/${CHAIN_ID}`) return route.fulfill({ json: chain })
    return route.fulfill({ status: 404, json: { error: 'Unexpected route: ' + path } })
  })
  await page.goto('/')
  await expect(page.getByTestId('batch-auto-deploy-chain')).toBeVisible()
}

test('1440px renders all 7 timeline steps on a single horizontal row (equal top, strictly increasing left) without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await mountTimeline(page, 'running')

  const rects = await page.getByTestId('batch-auto-deploy-steps').evaluate((container, stages) => {
    return stages.map(stage => {
      const el = container.querySelector(`[data-testid="batch-auto-deploy-step-${stage}"]`) as HTMLElement
      const r = el.getBoundingClientRect()
      return { stage, top: r.top, left: r.left, right: r.right, width: r.width }
    })
  }, STAGES)

  expect(rects).toHaveLength(7)
  const firstTop = rects[0]!.top
  for (let i = 0; i < rects.length; i++) {
    expect(Math.abs(rects[i]!.top - firstTop)).toBeLessThanOrEqual(1)
    if (i > 0) {
      expect(rects[i]!.left).toBeGreaterThan(rects[i - 1]!.left)
    }
  }

  // No horizontal scrollbar on either the page or the timeline container.
  const overflow = await page.evaluate(() => {
    const tl = document.querySelector('[data-testid="batch-auto-deploy-steps"]') as HTMLElement
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      timeline: tl.scrollWidth - tl.clientWidth,
    }
  })
  expect(overflow.doc).toBeLessThanOrEqual(0)
  expect(overflow.timeline).toBeLessThanOrEqual(1)
})

test('390px renders vertical top-to-bottom timeline with zero horizontal overflow on page and card', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mountTimeline(page, 'running')

  const rects = await page.getByTestId('batch-auto-deploy-steps').evaluate((container, stages) => {
    return stages.map(stage => {
      const el = container.querySelector(`[data-testid="batch-auto-deploy-step-${stage}"]`) as HTMLElement
      const r = el.getBoundingClientRect()
      return { stage, top: r.top, left: r.left, right: r.right }
    })
  }, STAGES)

  expect(rects).toHaveLength(7)
  for (let i = 1; i < rects.length; i++) {
    expect(rects[i]!.top).toBeGreaterThan(rects[i - 1]!.top)
  }

  const fit = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="batch-auto-deploy-chain"]') as HTMLElement
    const tl = document.querySelector('[data-testid="batch-auto-deploy-steps"]') as HTMLElement
    const cardRect = card.getBoundingClientRect()
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      tlOverflow: tl.scrollWidth - tl.clientWidth,
      cardRightOverflow: cardRect.right - window.innerWidth,
    }
  })
  expect(fit.docOverflow).toBeLessThanOrEqual(0)
  expect(fit.cardOverflow).toBeLessThanOrEqual(1)
  expect(fit.tlOverflow).toBeLessThanOrEqual(1)
  expect(fit.cardRightOverflow).toBeLessThanOrEqual(1)
})

test('timeline step states (completed, active, skipped, error, pending), expand/collapse board, and English mode without Chinese', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await mountTimeline(page, 'running')

  // Verify visual state classes & data-step-state attributes.
  await expect(page.getByTestId('batch-auto-deploy-step-prepare')).toHaveClass(/is-skipped/)
  await expect(page.getByTestId('batch-auto-deploy-step-prepare')).toHaveAttribute('data-step-state', 'skipped')
  await expect(page.getByTestId('batch-auto-deploy-step-inspect')).toHaveClass(/is-completed/)
  await expect(page.getByTestId('batch-auto-deploy-step-inspect')).toHaveAttribute('data-step-state', 'completed')
  await expect(page.getByTestId('batch-auto-deploy-step-ready')).toHaveClass(/is-active/)
  await expect(page.getByTestId('batch-auto-deploy-step-ready')).toHaveAttribute('data-step-state', 'active')
  await expect(page.getByTestId('batch-auto-deploy-step-deploy')).toHaveClass(/is-pending/)
  await expect(page.getByTestId('batch-auto-deploy-step-deploy')).toHaveAttribute('data-step-state', 'pending')

  // No "第 N 步：" step numbering anywhere in the timeline.
  await expect(page.getByTestId('batch-auto-deploy-steps')).not.toContainText(/第 \d+ 步：/)

  // Expand and collapse embedded board from a timeline node.
  const toggleBtn = page.getByTestId('batch-auto-deploy-step-toggle-erase')
  await expect(toggleBtn).toBeVisible()
  await expect(page.getByTestId('batch-auto-deploy-embedded-board')).toHaveCount(0)
  await toggleBtn.click()
  await expect(page.getByTestId('batch-auto-deploy-embedded-board')).toBeVisible()
  await expect(page.getByTestId('batch-auto-deploy-step-erase')).toHaveClass(/is-expanded/)
  await toggleBtn.click()
  await expect(page.getByTestId('batch-auto-deploy-embedded-board')).toHaveCount(0)

  // Switch to English mode: zero Chinese in the timeline and progress card.
  await page.getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByTestId('batch-auto-deploy-chain')).not.toContainText(noHan)
  await expect(page.getByTestId('batch-auto-deploy-steps')).not.toContainText(/Step \d+:/)

  // Verify error visual state on a stopped chain.
  await mountTimeline(page, 'stopped')
  await expect(page.getByTestId('batch-auto-deploy-step-erase')).toHaveClass(/is-error/)
  await expect(page.getByTestId('batch-auto-deploy-step-erase')).toHaveAttribute('data-step-state', 'error')
})

for (const variant of ['completed', 'stopped'] as const) {
  test(`1440px dark ${variant} timeline has at least 3:1 contrast for status icons`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await mountTimeline(page, variant)
    await page.getByTestId('theme-toggle').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

    const steps = page.getByTestId('batch-auto-deploy-steps')
    const statuses = variant === 'completed' ? ['completed'] : ['completed', 'warning', 'error']
    for (const status of statuses) {
      const dot = steps.locator(`.timeline-dot.is-${status}`).first()
      await expect(dot).toBeVisible()
      const contrast = await dot.evaluate(element => {
        const { color, backgroundColor } = getComputedStyle(element)
        function luminance(rgb: string) {
          const channels = rgb.match(/\d+/g)!.slice(0, 3).map(Number)
          const linear = channels.map(value => {
            const srgb = value / 255
            return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
          })
          return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
        }
        const values = [luminance(color), luminance(backgroundColor)]
        return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
      })
      expect(contrast, status).toBeGreaterThanOrEqual(3)
    }
    if (process.env.AIDC_T207D_SHOTS) {
      const capture = variant === 'stopped' ? 'failed' : 'completed'
      await page.getByTestId('batch-auto-deploy-chain').scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(process.env.AIDC_T207D_SHOTS, `dark-${capture}-1440.png`) })
    }
  })
}
