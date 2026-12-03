import { test, expect, type Page } from '@playwright/test'
import type {
  ActionId,
  BatchRecyclePlan,
  BatchRecyclePlanRequest,
  BatchRecyclePreflightNode,
  DemoState,
  Stage,
  StorageMode,
} from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

type ExtendedStage = Stage & { earlyRecycle?: boolean }
type ExtendedRecyclePreflightNode = BatchRecyclePreflightNode & { earlyRecycle?: boolean }

const noHan = /\p{Script=Han}/u

function makeStages(opts: { earlyRecycle?: boolean; recycleReady?: boolean; accepted?: boolean }): ExtendedStage[] {
  const { earlyRecycle = false, recycleReady = true, accepted = !earlyRecycle } = opts
  const defs: Array<{ id: ActionId; title: string; buttonLabel: string; destructive?: boolean }> = [
    { id: 'enroll', title: '入庫建檔', buttonLabel: '入庫建檔' },
    { id: 'prepare', title: '準備機器', buttonLabel: '準備機器' },
    { id: 'inspect', title: '硬體盤點', buttonLabel: '開始盤點' },
    { id: 'erase', title: '完整磁碟擦除', buttonLabel: '執行擦除', destructive: true },
    { id: 'ready', title: '部署準備', buttonLabel: '準備部署網路' },
    { id: 'deploy', title: '部署作業系統', buttonLabel: '部署作業系統', destructive: true },
    { id: 'accept', title: '交付驗收', buttonLabel: '送出驗收' },
    { id: 'recycle', title: '退役與回收入池', buttonLabel: '退役回收', destructive: true },
  ]
  return defs.map((def, idx) => {
    if (def.id === 'recycle') {
      return {
        id: def.id,
        title: def.title,
        buttonLabel: def.buttonLabel,
        description: '結束目前 OS、重新盤點及擦除全部已核定磁碟，再回到可部署狀態。',
        reason: '',
        destructive: true,
        enabled: recycleReady,
        status: recycleReady ? 'ready' : 'pending',
        ...(earlyRecycle ? { earlyRecycle: true } : {}),
      }
    }
    if (accepted) {
      return {
        id: def.id,
        title: def.title,
        buttonLabel: def.buttonLabel,
        description: '合成步驟',
        reason: '已完成',
        destructive: Boolean(def.destructive),
        enabled: false,
        status: 'completed',
      }
    }
    // Unaccepted mid-cycle: steps 0..4 completed, step 5 (deploy) ready, step 6 (accept) pending
    return {
      id: def.id,
      title: def.title,
      buttonLabel: def.buttonLabel,
      description: '合成步驟',
      reason: idx < 5 ? '已完成' : '',
      destructive: Boolean(def.destructive),
      enabled: idx === 5,
      status: idx < 5 ? 'completed' : idx === 5 ? 'ready' : 'pending',
    }
  })
}

function makeState(opts: {
  provisionState?: string
  powerState?: string
  earlyRecycle?: boolean
  accepted?: boolean
  batchRecycle?: boolean
} = {}): DemoState {
  const {
    provisionState = 'available',
    powerState = 'power off',
    earlyRecycle = true,
    accepted = !earlyRecycle,
    batchRecycle = true,
  } = opts
  const baseMachine = {
    id: 'node-A',
    name: 'SYN-NODE-A',
    vendor: 'Synthetic',
    model: 'HGX-H100',
    serial: 'SYN-A',
    managementIp: '10.0.0.10',
    deploymentIp: '10.0.0.11',
    mac: '02:00:00:00:00:01',
    bmcUrl: 'https://console.invalid/kvm',
    cpu: 'Synthetic CPU',
    cpuThreads: 64,
    memoryGiB: 512,
    gpus: ['NVIDIA H100 80GB HBM3'],
    disks: [
      { model: 'NVMe A', serial: 'SN-1', wwn: 'eui.0001', sizeBytes: 1e12, role: 'OS' },
      { model: 'NVMe B', serial: 'SN-2', wwn: 'eui.0002', sizeBytes: 1e12, role: 'OS' },
    ],
    provisionState,
    powerState,
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true,
    machine: baseMachine,
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      batchRecycle,
      batchDispatch: batchRecycle,
    },
    stages: makeStages({ earlyRecycle, accepted }),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: new Date().toISOString(),
    assets: [
      { machine: baseMachine, readOnly: false, note: '' },
      { machine: { ...baseMachine, id: 'node-B', name: 'SYN-NODE-B', provisionState: 'available', powerState: 'power off' }, readOnly: false, note: '' },
      { machine: { ...baseMachine, id: 'node-C', name: 'SYN-NODE-C', provisionState: 'active', powerState: 'power on' }, readOnly: false, note: '' },
    ],
    catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
  }
}

async function setupApi(
  page: Page,
  initial: DemoState,
  opts: {
    planOverrides?: Record<string, unknown>
    preflightNodes?: ExtendedRecyclePreflightNode[]
  } = {},
) {
  await page.addInitScript(() => {
    try { sessionStorage.setItem('aidc-demo-tab', 'flow') } catch { /* ignore */ }
  })
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const preflightNodes: ExtendedRecyclePreflightNode[] = opts.preflightNodes ?? [
    {
      nodeUuid: 'node-A',
      eligible: true,
      reasons: [],
      warnings: [{ code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS' }],
      provisionState: 'active',
      powerState: 'power on',
      diskCount: 2,
      storageMode: 'direct' as StorageMode,
      accepted: true,
      earlyRecycle: false,
    },
    {
      nodeUuid: 'node-B',
      eligible: true,
      reasons: [],
      warnings: [{ code: 'EARLY_RECYCLE', message: '本輪尚未交付驗收，回收會中止本輪' }],
      provisionState: 'available',
      powerState: 'power off',
      diskCount: 2,
      storageMode: 'direct' as StorageMode,
      accepted: false,
      earlyRecycle: true,
    },
    {
      nodeUuid: 'node-C',
      eligible: true,
      reasons: [],
      warnings: [{ code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS' }],
      provisionState: 'active',
      powerState: 'power on',
      diskCount: 2,
      storageMode: 'raid1' as StorageMode,
      accepted: false,
      earlyRecycle: true,
    },
  ]

  await page.route('**/demo-api/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.replace(/^\/demo-api\//, '')
    const method = req.method()
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return {} } })() : null
    calls.push({ method, path, body })

    if (path === 'bootstrap') {
      await route.fulfill({ json: { csrf: 'SYN-CSRF', state: initial } })
      return
    }
    if (path === 'batch-deploy/batches') {
      await route.fulfill({ json: { batches: [], defaultTemplate: '' } })
      return
    }
    if (path === 'plans') {
      const early = initial.stages.some(s => s.id === 'recycle' && (s as ExtendedStage).earlyRecycle === true)
      await route.fulfill({
        json: {
          id: 'PLAN-RECYCLE-1',
          action: 'recycle',
          title: '退役回收',
          nodeName: initial.machine.name,
          confirmation: `RECYCLE ${initial.machine.name}`,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          destructive: true,
          disks: initial.machine.disks,
          effects: early
            ? ['本輪尚未交付驗收，回收會中止本輪']
            : ['回收並擦除磁碟；不會自動開始新一輪。'],
          shutdownMayBeNeeded: initial.machine.provisionState === 'active',
          ...(early ? { earlyRecycle: true } : {}),
          ...(opts.planOverrides ?? {}),
        },
      })
      return
    }
    if (path === 'execute') {
      await route.fulfill({ status: 202, json: { jobId: 'JOB-RECYCLE-1' } })
      return
    }
    if (path === 'batch/recycle/preflight') {
      await route.fulfill({ json: { eligible: preflightNodes.every(n => n.eligible), nodes: preflightNodes } })
      return
    }
    if (path === 'batch/recycle/plans') {
      const reqBody = body as BatchRecyclePlanRequest
      const plan: BatchRecyclePlan = {
        id: 'batch-recycle-plan-1',
        action: 'batch_recycle',
        createdBy: 'synthetic',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        confirmation: `RECYCLE ${reqBody.members.length}`,
        digest: 'a'.repeat(64),
        concurrency: Math.min(reqBody.members.length, 2),
        forceOffFallback: Boolean(reqBody.forceOffFallback),
        ipaBaseline: {},
        members: reqBody.members.map(({ nodeUuid }) => {
          const row = preflightNodes.find(n => n.nodeUuid === nodeUuid)!
          return {
            nodeUuid,
            nodeName: 'SYN-' + nodeUuid.toUpperCase(),
            cycleNumber: 1,
            profileHash: 'p',
            snapshotHash: 's',
            provisionState: row.provisionState,
            powerState: row.powerState,
            storageMode: row.storageMode ?? 'direct',
            diskCount: row.diskCount,
            accepted: row.accepted,
            earlyRecycle: row.earlyRecycle,
            storageApproval: { diskWwns: ['eui.0001', 'eui.0002'], reportSha256: 'b'.repeat(64) },
            inventoryHash: 'inv',
            warnings: [...row.warnings],
          } as BatchRecyclePlan['members'][number]
        }),
      }
      await route.fulfill({ json: { eligible: true, nodes: preflightNodes, plan } })
      return
    }
    await route.fulfill({ json: initial })
  })

  return { calls }
}

test('single-node earlyRecycle on non-active machine shows abort tag, danger button, and warning without active OS line', async ({ page }) => {
  const { calls } = await setupApi(page, makeState({ provisionState: 'available', powerState: 'power off', earlyRecycle: true }))
  await page.goto('/')

  // Early recycle never hijacks the suggested next action.
  await expect(page.getByTestId('next-action')).toContainText('下一步：部署作業系統')

  const card = page.getByTestId('phase-recycle')
  await expect(card.getByTestId('early-recycle-tag')).toHaveText('中止本輪')
  const btn = card.getByRole('button')
  await expect(btn).toHaveText('中止本輪並回收')
  await expect(btn).toHaveClass(/el-button--danger/)

  await btn.click()
  const dialog = page.getByTestId('confirm-dialog')
  await expect(dialog).toBeVisible()
  const notice = dialog.getByTestId('early-recycle-notice')
  await expect(notice).toBeVisible()
  await expect(notice).toHaveClass(/el-alert--warning/)
  await expect(notice).toContainText('本輪尚未交付驗收，回收會中止本輪；會擦除全部已核定磁碟')
  await expect(notice).not.toContainText('會結束現有 OS')

  // Rest of confirmation flow remains unchanged.
  await expect(dialog.getByTestId('confirm-submit')).toBeDisabled()
  await dialog.getByTestId('confirm-window').click()
  await expect(dialog.getByTestId('confirm-submit')).toBeDisabled()
  await dialog.getByTestId('confirm-overwrite').click()
  await expect(dialog.getByTestId('confirm-submit')).toBeEnabled()
  await dialog.getByTestId('confirm-submit').click()
  await expect.poll(() => calls.filter(c => c.path === 'execute').length).toBe(1)
})

test('single-node earlyRecycle on active machine additionally warns that active OS will stop', async ({ page }) => {
  await setupApi(page, makeState({ provisionState: 'active', powerState: 'power on', earlyRecycle: true }))
  await page.goto('/')

  await page.getByTestId('phase-recycle').getByRole('button').click()
  const dialog = page.getByTestId('confirm-dialog')
  const notice = dialog.getByTestId('early-recycle-notice')
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('本輪尚未交付驗收，回收會中止本輪；會擦除全部已核定磁碟')
  await expect(notice).toContainText('會結束現有 OS')
  await expect(dialog.getByTestId('confirm-force-off')).toBeVisible()
})

test('single-node normal delivered recycle keeps original button label, no abort tag, and no early warning', async ({ page }) => {
  await setupApi(page, makeState({ provisionState: 'active', powerState: 'power on', earlyRecycle: false, accepted: true }))
  await page.goto('/')

  await expect(page.getByTestId('next-action')).toContainText('下一步：退役與回收入池')
  const card = page.getByTestId('phase-recycle')
  await expect(card.getByTestId('early-recycle-tag')).toHaveCount(0)
  await expect(card.getByRole('button')).toHaveText('退役回收')

  await card.getByRole('button').click()
  const dialog = page.getByTestId('confirm-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('early-recycle-notice')).toHaveCount(0)
})

test('batch recycle dialog shows mixed Delivered / Abort Cycle tags and counts early-recycle nodes on review screen', async ({ page }) => {
  await setupApi(page, makeState({ earlyRecycle: true, batchRecycle: true }))
  await page.goto('/')
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-target-node-B').click()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('phase-recycle').getByRole('button').click()

  const dlg = page.getByTestId('batch-recycle-dialog')
  await expect(dlg).toBeVisible()

  // Selection badges: node-A is delivered, node-B & node-C are early recycle (中止本輪).
  await expect(dlg.getByTestId('batch-recycle-mode-node-A')).toHaveText('已交付')
  await expect(dlg.getByTestId('batch-recycle-mode-node-B')).toHaveText('中止本輪')
  await expect(dlg.getByTestId('batch-recycle-mode-node-C')).toHaveText('中止本輪')

  // Uncheck pre-ticked node-B so ONLY delivered node-A stays selected -> review shows 已交付 and NO early-recycle notice.
  await dlg.getByTestId('batch-recycle-node-node-B').locator('label.el-checkbox').click()
  await dlg.getByTestId('batch-recycle-plan-create').click()
  await expect(dlg.getByTestId('batch-recycle-review')).toBeVisible()
  await expect(dlg.getByTestId('batch-recycle-review-mode-node-A')).toHaveText('已交付')
  await expect(dlg.getByTestId('batch-recycle-early-notice')).toHaveCount(0)

  // Go back, select all 3 (1 delivered + 2 early recycle) -> review shows mixed tags and count 2.
  await dlg.getByTestId('batch-recycle-back').click()
  await dlg.getByTestId('batch-recycle-select-all').click()
  await dlg.getByTestId('batch-recycle-plan-create').click()
  await expect(dlg.getByTestId('batch-recycle-review')).toBeVisible()

  await expect(dlg.getByTestId('batch-recycle-review-mode-node-A')).toHaveText('已交付')
  await expect(dlg.getByTestId('batch-recycle-review-mode-node-B')).toHaveText('中止本輪')
  await expect(dlg.getByTestId('batch-recycle-review-mode-node-C')).toHaveText('中止本輪')
  await expect(dlg.getByTestId('batch-recycle-early-notice')).toContainText('其中 2 台尚未交付驗收')
})

test('English locale, dark mode, and 390px mobile layout fit without Chinese text or horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupApi(page, makeState({ provisionState: 'active', powerState: 'power on', earlyRecycle: true, batchRecycle: true }))
  await page.goto('/')

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)

  // Single-node Step 8 card + confirm dialog in English / dark / 390px.
  const card = page.getByTestId('phase-recycle')
  await expect(card.getByTestId('early-recycle-tag')).toHaveText('Abort Cycle')
  await expect(card.getByRole('button')).toHaveText('Abort Cycle & Recycle')
  expect((await card.innerText()).trim()).not.toMatch(noHan)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  await card.getByRole('button').click()
  const confirmDialog = page.getByTestId('confirm-dialog')
  await expect(confirmDialog.getByTestId('early-recycle-notice')).toBeVisible()
  const confirmText = (await confirmDialog.innerText()).trim()
  expect(confirmText).not.toMatch(noHan)
  expect(confirmText).toContain('abort this cycle')
  expect(confirmText).toContain('terminate the active OS')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await confirmDialog.getByRole('button', { name: 'Cancel' }).click()

  // Batch recycle selection + review in English / dark / 390px.
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('phase-recycle').getByRole('button').click()
  const batchDlg = page.getByTestId('batch-recycle-dialog')
  await expect(batchDlg.getByTestId('batch-recycle-mode-node-A')).toHaveText('Delivered')
  await expect(batchDlg.getByTestId('batch-recycle-mode-node-B')).toHaveText('Abort Cycle')
  expect((await batchDlg.innerText()).trim()).not.toMatch(noHan)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  // All 3 machines are already pre-ticked from MachineSelectBar.
  await batchDlg.getByTestId('batch-recycle-plan-create').click()
  await expect(batchDlg.getByTestId('batch-recycle-early-notice')).toContainText('2 of these machines have not been delivered/accepted')
  expect((await batchDlg.innerText()).trim()).not.toMatch(noHan)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
