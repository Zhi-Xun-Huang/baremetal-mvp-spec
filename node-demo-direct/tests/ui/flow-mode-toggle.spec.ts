import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  ActionId,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  DemoState,
  Stage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const MODE_KEY = 'aidc_batch_operation_mode'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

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

function makeState(opts: {
  batchAutoDeploy?: boolean
  storageApprovalRequired?: boolean
  canStartNextCycle?: boolean
  eraseNext?: boolean
} = {}): DemoState {
  const assets = [0, 1].map(i => ({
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
      disks: [{ model: 'Synthetic NVMe', serial: `DISK-${i}`, wwn: `wwn-mode-${i}`, sizeBytes: 1e12, role: '' }],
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
      batchAutoDeploy: opts.batchAutoDeploy ?? true,
    },
    stages: opts.eraseNext
      ? makeStages().map(s => s.id === 'prepare' || s.id === 'inspect'
        ? { ...s, status: 'completed' as const, enabled: false }
        : s.id === 'erase' ? { ...s, status: 'ready' as const, enabled: true } : s)
      : makeStages(),
    storageApproval: opts.storageApprovalRequired
      ? {
          required: true,
          approved: false,
          eligible: true,
          reason: '',
          approvedAt: null,
          inventoryCapturedAt: stamp(),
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
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

function makeBatch(batchId: string, action: BatchDeployBatch['action']): BatchDeployBatch {
  return {
    batchId,
    planId: `p-${batchId}`,
    action,
    status: 'completed',
    createdAt: stamp(),
    startedAt: stamp(),
    finishedAt: stamp(),
    concurrency: 2,
    counts: { total: 2, pending: 0, running: 0, succeeded: 2, failed: 0, unknown: 0, cancelled: 0 },
    members: [0, 1].map(i => ({
      nodeUuid: nodeId(i),
      nodeName: `SYN-MODE-${i + 1}`,
      status: 'succeeded',
      jobId: `job-${batchId}-${i}`,
      startedAt: stamp(),
      finishedAt: stamp(),
      error: null,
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
  opts: {
    batchAutoDeploy?: boolean
    storageApprovalRequired?: boolean
    canStartNextCycle?: boolean
    eraseNext?: boolean
    batches?: BatchDeployBatch[]
    chain?: BatchAutoDeployStatus
    throwLocalStorage?: boolean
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
    if (opts.chain && path === `batch/auto-deploy/${opts.chain.chainId}`) {
      return route.fulfill({ json: opts.chain })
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

test('default Full Auto mode keeps steps 2-3 and 3b available, hides only steps 4-6 and IP, and keeps steps 7-9 actionable', async ({ page }) => {
  await mountModeApp(page, { storageApprovalRequired: true, canStartNextCycle: true })
  await selectAllTargets(page)

  await expect(page.getByTestId('flow-mode-toggle')).toBeVisible()
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('flow-batch-approve')).toBeVisible()
  await expect(page.getByTestId('flow-batch-cycle')).toBeVisible()
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await expect(page.getByTestId('flow-auto-mode-note')).toContainText(
    '全自動模式下第 4–6 步（擦除、網路準備、部署）由「一次跑完」執行。第一次使用的機器請先完成第 3 步盤點與 3b 磁碟核定。',
  )

  // Prerequisite steps 2 and 3 remain visible & actionable in Full Auto mode.
  for (const id of ['prepare', 'inspect']) {
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }
  // Single-node 3b approval card & next-action 3b button remain visible in Full Auto mode.
  await expect(page.getByTestId('storage-approval')).toBeVisible()
  await expect(page.getByTestId('storage-approval-open')).toBeVisible()
  await expect(page.getByTestId('next-action-approve')).toBeVisible()

  // Steps 4-6 cards still show status & description, but action buttons are hidden.
  for (const id of ['erase', 'ready', 'deploy']) {
    const card = page.getByTestId(`phase-${id}`)
    await expect(card).toBeVisible()
    await expect(card.getByRole('button')).toHaveCount(0)
  }

  // Steps 7-9 and single-node start-cycle remain visible & actionable.
  for (const id of ['accept', 'recycle', 'decommission']) {
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }
  await expect(page.getByTestId('start-cycle')).toBeVisible()
})

test('Full Auto mode points the next-action box at Run all when the next step is 4-6, and Step-by-step restores its button', async ({ page }) => {
  await mountModeApp(page, { eraseNext: true })
  const box = page.getByTestId('next-action')
  await expect(box).toContainText('完整磁碟擦除')
  await expect(box).toContainText('全自動模式下此步驟由上方「一次跑完」執行；要單獨執行請切換到「逐步」。')
  await expect(box.getByRole('button')).toHaveCount(0)
  await page.getByTestId('flow-mode-manual').click()
  await expect(box.getByRole('button', { name: '完整磁碟擦除' })).toBeVisible()
  await expect(box).not.toContainText('一次跑完')
})

test('single unapproved machine in Full Auto mode can complete single-node 3b disk approval without switching mode', async ({ page }) => {
  const { approvalCalls } = await mountModeApp(page, { storageApprovalRequired: true })

  // Default 1 target in Full Auto mode.
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 2')
  await expect(page.getByTestId('storage-approval-open')).toBeVisible()
  await expect(page.getByTestId('next-action-approve')).toBeVisible()

  await page.getByTestId('storage-approval-open').click()
  await expect(page.getByTestId('storage-approval-prompt')).toBeVisible()
  await page.getByRole('button', { name: '核定磁碟', exact: true }).click()

  await expect(page.getByTestId('storage-approval-note')).toBeVisible()
  expect(approvalCalls).toEqual([
    { path: 'storage-approval/prepare', body: {} },
    { path: 'storage-approval/execute', body: { planId: 'appr-plan-1', confirmation: 'APPROVE SYN-MODE-1' } },
  ])
  // Still in Full Auto mode after single-node 3b approval.
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
})

test('switching to Step-by-step hides Run All, reveals steps 4-6, and shows 3b/IP/cycle when 2+ machines are ticked', async ({ page }) => {
  await mountModeApp(page, { storageApprovalRequired: true })

  // Switch to manual while only 1 machine is selected.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  await expect(page.getByTestId('flow-auto-mode-note')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-approve')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-cycle')).toHaveCount(0)
  await expect(page.getByTestId('storage-approval-open')).toBeVisible()

  for (const id of ['prepare', 'inspect', 'erase', 'ready', 'deploy']) {
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeVisible()
  }

  // Tick 2 machines: 3b, IP, and start-cycle all appear.
  await selectAllTargets(page)
  await expect(page.getByTestId('flow-batch-approve')).toBeVisible()
  await expect(page.getByTestId('flow-batch-ip')).toBeVisible()
  await expect(page.getByTestId('flow-batch-cycle')).toBeVisible()
})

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
})

test('throwing localStorage still renders Full Auto mode without crashing', async ({ page }) => {
  await mountModeApp(page, { throwLocalStorage: true })
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toHaveCount(0)

  // Clicking manual still works in-memory even when localStorage.setItem throws.
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-mode-manual').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeVisible()
})

test('board next-step targeting step 3 stays in Full Auto, while step 4 switches to Step-by-step and highlights step 4', async ({ page }) => {
  await mountModeApp(page, {
    batches: [makeBatch('b-prep-1', 'batch_prepare'), makeBatch('b-insp-1', 'batch_inspect')],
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

  // 1) Prepare batch (selected first) -> "next step" targets step 3 (inspect): stays in Full Auto mode!
  await expect(page.getByTestId('batch-next-step')).toContainText('第 3 步：批次盤點')
  await page.getByTestId('batch-next-step').click()
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('flow-run-all')).toBeVisible()
  await expect(page.getByTestId('phase-inspect')).toHaveAttribute('data-highlighted', 'true')

  // 2) Switch board to inspect batch -> "next step" targets step 4 (erase): switches to Step-by-step!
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
  await expect(page.getByTestId('flow-batch-approve')).toBeVisible()
  await expect(page.getByTestId('flow-batch-ip')).toBeVisible()
  await expect(page.getByTestId('flow-batch-cycle')).toBeVisible()
})

test('English dark mode at 390px renders both modes and progress card with zero Chinese characters and zero horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mountModeApp(page, { chain: makeAutoChain() })
  await selectAllTargets(page)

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

  // Full Auto mode: note & progress card have zero Chinese and omit step numbers.
  await expect(page.getByTestId('flow-auto-mode-note')).toContainText('steps 4–6')
  await expect(page.getByTestId('flow-auto-mode-note')).not.toContainText(noHan)
  await expect(page.getByTestId('batch-auto-deploy-chain')).not.toContainText(noHan)
  await expect(page.getByTestId('batch-auto-deploy-step-prepare')).toContainText('Return to Manageable')
  await expect(page.getByTestId('batch-auto-deploy-step-prepare')).not.toContainText(/Step \d+:/)
  await checkNoHanAndOverflow()

  // Switch to Step-by-step mode
  await page.getByTestId('flow-mode-manual').click()
  await expect(page.getByTestId('flow-batch-ip')).toBeVisible()
  await checkNoHanAndOverflow()
})
