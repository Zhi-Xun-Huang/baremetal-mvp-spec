import { test, expect, type Page } from '@playwright/test'
import type { ActionId, BurninLevel, BurninResult, BurninView, DemoState, Stage } from '../../contracts/demo-api'

// Optional installed browser channel for offline environments without a bundled Chromium cache.
test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

function baseFixture(burnin?: BurninView): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const state: DemoState = {
    machine: {
      id: 'SYN-UUID',
      name: 'SYN-NODE',
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: 'SYN-1',
      managementIp: '192.0.2.10',
      mac: '02:00:00:00:00:01',
      bmcUrl: 'https://console.invalid/kvm',
      cpu: 'Synthetic CPU',
      cpuThreads: 64,
      memoryGiB: 512,
      gpus: ['NVIDIA H100 80GB HBM3'],
      disks: [{ model: 'Synthetic SSD', serial: 'SYN-DISK', wwn: 'eui.synthetic', sizeBytes: 1e12, role: 'OS' }],
      provisionState: 'available',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'redfish',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    },
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: 'RAID1 尚待實測' },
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
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: new Date().toISOString(),
    assets: [],
    catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
    burnin,
  }
  state.assets = [{ machine: structuredClone(state.machine), readOnly: false, note: '資產已登錄' }]
  return state
}

async function setupBurninApi(page: Page, initial: DemoState) {
  // Batch and burn-in content live in their own tabs.
  await page.addInitScript(() => { try { if (!sessionStorage.getItem('aidc-demo-tab')) sessionStorage.setItem('aidc-demo-tab', 'burnin') } catch { /* ignore */ } })
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const control = { state: initial }

  await page.route('**/demo-api/**', async route => {
    const pathname = new URL(route.request().url()).pathname
    const path = pathname.split('/').at(-1)!
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() ?? {} : {}
    requests.push({ path, body })

    if (path === 'bootstrap') {
      await route.fulfill({ status: 200, json: { csrf: 'SYN-CSRF', state: control.state } })
      return
    }
    if (path === 'plans') {
      const action = body.action as 'burnin' | 'burnin_finish'
      const level = (body.level ?? 2) as BurninLevel
      await route.fulfill({
        status: 200,
        json: {
          id: `SYN-BURNIN-PLAN-${action}-${level}`,
          action,
          title: action === 'burnin' ? 'GPU 跑測' : '結束 GPU 跑測',
          level,
          nodeName: 'SYN-NODE',
          confirmation: `CONFIRM ${action} SYN-NODE`,
          destructive: false,
          disks: [],
          effects: ['以唯讀跑測映像執行 DCGM 診斷；不寫磁碟、不清洗'],
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          image: control.state.burnin?.image ?? { name: 'aidc-burnin', version: '2026.11' },
        },
      })
      return
    }
    if (path === 'execute') {
      await route.fulfill({ status: 202, json: { jobId: 'SYN-BURNIN-JOB' } })
      return
    }
    await route.fulfill({ status: 200, json: control.state })
  })

  return { requests, control }
}

test('unconfigured and disabled burnin states show explicit reasons and disable start button without altering next-action', async ({ page }) => {
  const unconfiguredState = baseFixture({
    configured: false,
    image: null,
    enabled: false,
    reason: '尚未設定跑測映像',
    finishEnabled: false,
    running: null,
    latest: null,
    history: [],
  })
  const { control } = await setupBurninApi(page, unconfiguredState)
  await page.goto('/')

  // Burnin tool is in the machine card, NOT in lifecycle stage cards, and does not change next-action
  await expect(page.getByTestId('burnin-panel')).toBeVisible()
  const cards = page.locator('.stage-card')
  await expect(cards).toHaveCount(9)
  await expect(cards.filter({ has: page.getByTestId('burnin-panel') })).toHaveCount(0)
  await expect(cards.and(page.getByTestId('phase-cycle'))).toHaveCount(1)
  await expect(page.getByTestId('next-action')).toContainText('下一步：部署作業系統')
  await expect(page.getByTestId('next-action')).not.toContainText('GPU 跑測')

  await expect(page.getByTestId('burnin-unconfigured-tag')).toContainText('尚未設定跑測映像')
  await expect(page.getByTestId('burnin-disabled-reason')).toContainText('尚未設定跑測映像')
  await expect(page.getByTestId('burnin-start-button')).toBeDisabled()

  // Switch to configured but disabled
  control.state = baseFixture({
    configured: true,
    image: { name: 'aidc-burnin-ramdisk', version: 'v1.2.0' },
    enabled: false,
    reason: '需要 available、direct、關機、非維護且單一 VIF',
    finishEnabled: false,
    running: null,
    latest: null,
    history: [],
  })
  await page.reload()
  await expect(page.getByTestId('burnin-image-tag')).toContainText('aidc-burnin-ramdisk · v1.2.0')
  await expect(page.getByTestId('burnin-disabled-reason')).toContainText('需要 available、direct、關機、非維護且單一 VIF')
  await expect(page.getByTestId('burnin-start-button')).toBeDisabled()
})

test('plan dialog defaults to level 2, invalidates plan on level change, sends exact body, and cancel sends no execute', async ({ page }) => {
  const state = baseFixture({
    configured: true,
    image: { name: 'aidc-burnin-ramdisk', version: 'v1.2.0' },
    enabled: true,
    reason: '',
    finishEnabled: false,
    running: null,
    latest: null,
    history: [],
  })
  const { requests } = await setupBurninApi(page, state)
  await page.goto('/')

  await expect(page.getByTestId('burnin-start-button')).toBeEnabled()
  await page.getByTestId('burnin-start-button').click()

  const dialog = page.getByTestId('burnin-dialog')
  await expect(dialog).toBeVisible()
  // Default level 2 (45 min) and static disclosures
  await expect(page.getByTestId('burnin-level-select')).toContainText('Level 2（45 分）')
  const notes = page.getByTestId('burnin-static-notes')
  await expect(notes).toContainText('會開機')
  await expect(notes).toContainText('deploy interface')
  await expect(notes).toContainText('不寫磁碟、不清洗')
  await expect(notes).toContainText('不影響生命週期進度')

  // Prepare with default level 2
  await page.getByTestId('burnin-prepare').click()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeVisible()
  expect(requests.filter(r => r.path === 'plans')).toHaveLength(1)
  expect(requests.find(r => r.path === 'plans')!.body).toEqual({ action: 'burnin', level: 2 })

  // Tick window, then change level to 4 -> invalidates plan and unticks window
  await page.getByTestId('burnin-confirm-window').click()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeEnabled()

  await page.getByTestId('burnin-level-select').click()
  await page.getByRole('option', { name: 'Level 4（6 小時）', exact: true }).click()
  await expect(page.getByTestId('burnin-confirm-submit')).toHaveCount(0)
  await expect(page.getByTestId('burnin-prepare')).toBeVisible()

  // Cancel sends no execute
  await page.getByTestId('burnin-cancel').click()
  await expect(dialog).not.toBeVisible()
  expect(requests.filter(r => r.path === 'execute')).toHaveLength(0)

  // Reopen, select level 3, prepare and execute
  await page.getByTestId('burnin-start-button').click()
  await page.getByTestId('burnin-level-select').click()
  await page.getByRole('option', { name: 'Level 3（2.5 小時）', exact: true }).click()
  await page.getByTestId('burnin-prepare').click()
  await page.getByTestId('burnin-confirm-window').click()
  await page.getByTestId('burnin-confirm-submit').click()

  await expect.poll(() => requests.filter(r => r.path === 'execute').length).toBe(1)
  const planReq = requests.filter(r => r.path === 'plans').at(-1)!
  expect(planReq.body).toEqual({ action: 'burnin', level: 3 })
  const execReq = requests.find(r => r.path === 'execute')!
  expect(execReq.body).toMatchObject({
    planId: 'SYN-BURNIN-PLAN-burnin-3',
    confirmation: 'CONFIRM burnin SYN-NODE',
    exclusiveWindow: true,
    overwriteDisks: false,
  })
  expect(String(execReq.body.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/)
})

test('running state displays checkpoint in Chinese and unfinished state triggers burnin_finish flow', async ({ page }) => {
  const state = baseFixture({
    configured: true,
    image: { name: 'aidc-burnin-ramdisk', version: 'v1.2.0' },
    enabled: false,
    reason: '跑測尚未收尾',
    finishEnabled: true,
    finishReason: '跑測尚未收尾，請先結束跑測以恢復 direct',
    running: {
      jobId: '11111111-2222-4333-8444-555555555555',
      level: 2,
      checkpoint: 'diag_running',
      startedAt: '2026-11-03T08:00:00Z',
      deadlineAt: '2026-11-03T08:45:00Z',
    },
    latest: null,
    history: [],
  })
  const { requests } = await setupBurninApi(page, state)
  await page.goto('/')

  await expect(page.getByTestId('burnin-running')).toBeVisible()
  await expect(page.getByTestId('burnin-checkpoint')).toContainText('DCGM 診斷執行中（diag_running）')
  await expect(page.getByTestId('burnin-unfinished-alert')).toContainText('跑測未收尾，機器仍在跑測映像中；生命週期步驟會被擋下')

  await page.getByTestId('burnin-finish-button').click()
  await expect(page.getByTestId('burnin-dialog')).toBeVisible()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeVisible()
  expect(requests.find(r => r.path === 'plans')!.body).toEqual({ action: 'burnin_finish' })

  await page.getByTestId('burnin-confirm-window').click()
  await page.getByTestId('burnin-confirm-submit').click()
  await expect.poll(() => requests.filter(r => r.path === 'execute').length).toBe(1)
  expect(requests.find(r => r.path === 'execute')!.body).toMatchObject({
    planId: 'SYN-BURNIN-PLAN-burnin_finish-2',
    confirmation: 'CONFIRM burnin_finish SYN-NODE',
    exclusiveWindow: true,
    overwriteDisks: false,
  })
})

test('manual mode can prepare level zero while default selection stays at level two', async ({ page }) => {
  const { requests } = await setupBurninApi(page, baseFixture({
    configured: true, image: { name: 'synthetic-live', version: 'synthetic-manual' },
    enabled: true, finishEnabled: false, running: null, latest: null, history: [],
  }))
  await page.goto('/')
  await page.getByTestId('burnin-start-button').click()
  await expect(page.getByTestId('burnin-level-select')).toContainText('Level 2（45 分）')
  await page.getByTestId('burnin-level-select').click()
  await page.getByRole('option', { name: 'Level 0：手動模式（主控台登入）', exact: true }).click()
  await expect(page.getByTestId('burnin-manual-dialog-hint')).toContainText('gpu-fryer <秒數>')
  await expect(page.getByTestId('burnin-manual-dialog-hint')).not.toContainText('sudo')
  await expect(page.getByTestId('burnin-static-notes')).toContainText('不執行自動 DCGM 診斷')
  await page.getByTestId('burnin-prepare').click()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeDisabled()
  expect(requests.find(r => r.path === 'plans')!.body).toEqual({ action: 'burnin', level: 0 })
  await page.getByTestId('burnin-cancel').click()
  expect(requests.filter(r => r.path === 'execute')).toHaveLength(0)
})

test('manual running, completed and historical results have console guidance and no automatic verdict in both languages', async ({ page }) => {
  const jobId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const latest: BurninResult = {
    jobId, level: 0, verdict: 'incomplete', reasons: [], gpus: [], skipped: [],
    startedAt: '2026-11-05T00:00:00Z', finishedAt: '2026-11-05T00:10:00Z', inventoryAt: null,
    image: { name: 'synthetic-live', version: 'synthetic-manual' }, reportAvailable: true,
  }
  const view: BurninView = {
    configured: true, image: latest.image, enabled: false, finishEnabled: false,
    running: { jobId, level: 0, checkpoint: 'baseline', startedAt: latest.startedAt, deadlineAt: '2026-11-05T00:30:00Z' },
    latest: null, history: [],
  }
  const { control } = await setupBurninApi(page, baseFixture(view))
  await page.goto('/')
  await expect(page.getByTestId('burnin-manual-hint')).toContainText('已自動登入 root')
  control.state = baseFixture({ ...view, running: null, finishEnabled: true, latest, history: [{ ...latest, verdict: 'pass' }] })
  await page.reload()
  await expect(page.getByTestId('burnin-finish-button')).toBeEnabled()
  await expect(page.getByTestId('burnin-latest-verdict')).toHaveText('手動模式，無自動判定')
  await expect(page.getByTestId('burnin-manual-hint')).toContainText('完成後請按收尾關機還原')
  await page.getByTestId('burnin-history').locator('summary').first().click()
  const item = page.getByTestId(`burnin-history-item-${jobId}`)
  await expect(item.locator('summary')).toContainText('手動模式，無自動判定')
  await expect(item.locator('summary')).not.toContainText('通過')
  await page.getByTestId('language-toggle').click()
  await expect(page.getByTestId('burnin-latest-verdict')).toHaveText('Manual mode, no automatic verdict')
  await expect(page.getByTestId('burnin-manual-hint')).toContainText('automatically logged in as root')
  await expect(page.getByTestId('burnin-manual-hint')).toContainText('gpu-fryer <seconds>')
  await expect(item.locator('summary')).toContainText('Manual mode, no automatic verdict')
})

for (const verdict of ['pass', 'warn', 'fail', 'incomplete'] as const) {
  test(`result view renders ${verdict} verdict, new T17 reason codes, unknown codes verbatim, per-GPU table, skipped note, report link, history, dark mode and 390px mobile`, async ({ page }) => {
    const expectedLabel = { pass: '通過', warn: '警告', fail: '不通過', incomplete: '未完成' }[verdict]
    const jobId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const pastJobId = '99999999-8888-4777-8666-555555555555'
    const latest: BurninResult = {
      jobId,
      verdict,
      reasons: [
        'GPU_IDENTITY_MISMATCH',
        'PRE_EXISTING_XID',
        'MIG_ENABLED',
        'DRIVER_MISMATCH',
        'FUTURE_UNKNOWN_REASON_XYZ',
      ],
      level: 2,
      startedAt: '2026-11-03T09:00:00Z',
      finishedAt: '2026-11-03T09:42:00Z',
      inventoryAt: '2026-11-03T08:30:00Z',
      image: { name: 'aidc-burnin-ramdisk', version: '2026.11.03' },
      gpus: [
        {
          index: 0,
          pci_bus_id: '0000:01:00.0',
          serial: 'GPU-SN-001',
          verdict: 'pass',
          reasons: [],
          aer: { correctable: 3693, nonfatal: 0, fatal: 2, upstream_correctable: 12 },
        },
        {
          index: 1,
          pci_bus_id: '0000:02:00.0',
          serial: null,
          verdict,
          reasons: ['PRE_EXISTING_XID', 'UNMAPPED_GPU_CODE_42'],
        },
      ],
      skipped: [
        { test: 'pcie', gpu_index: null, reason: 'not_supported' },
        { test: 'pcie', gpu_index: 0, reason: 'not_supported' },
        { test: 'pcie', gpu_index: 1, reason: 'not_supported' },
        { test: 'memory', gpu_index: null, reason: 'not_supported' },
        { test: 'memory', gpu_index: 1, reason: 'not_supported' },
        { test: 'memory', gpu_index: 0, reason: 'not_supported' },
        { test: 'memory', gpu_index: 0, reason: 'skip' },
        { test: 'legacy', gpu_index: null },
      ],
      reportAvailable: true,
    }
    const state = baseFixture({
      configured: true,
      image: { name: 'aidc-burnin-ramdisk', version: '2026.11.03' },
      enabled: true,
      reason: '',
      finishEnabled: false,
      running: null,
      latest,
      history: [
        { jobId, verdict, level: 2, finishedAt: latest.finishedAt },
        { ...latest, jobId: pastJobId, verdict: 'pass', level: 1, finishedAt: '2026-11-02T10:00:00Z' },
      ],
    })
    await setupBurninApi(page, state)
    await page.goto('/')

    await expect(page.getByTestId('burnin-latest-verdict')).toHaveText(expectedLabel)
    const reasonsBox = page.getByTestId('burnin-latest-reasons')
    await expect(reasonsBox).toContainText('GPU 型號或 VBIOS 與盤點不符（GPU_IDENTITY_MISMATCH）')
    await expect(reasonsBox).toContainText('跑測前已有 Xid 錯誤（PRE_EXISTING_XID）')
    await expect(reasonsBox).toContainText('MIG 已啟用（跑測前應關閉）（MIG_ENABLED）')
    await expect(reasonsBox).toContainText('Driver 版本與映像紀錄不符（DRIVER_MISMATCH）')
    // Unknown reason code must be displayed verbatim, never hidden
    await expect(reasonsBox).toContainText('FUTURE_UNKNOWN_REASON_XYZ')

    // Per-GPU table
    const gpuTable = page.getByTestId('burnin-latest-gpus')
    await expect(gpuTable).toContainText('0000:01:00.0')
    await expect(gpuTable).toContainText('GPU-SN-001')
    await expect(gpuTable).toContainText('0000:02:00.0')
    await expect(gpuTable).toContainText('UNMAPPED_GPU_CODE_42')
    const aerCells = gpuTable.getByTestId('burnin-gpu-aer')
    await expect(aerCells.nth(0)).toHaveText('可修正 +3693，上游埠 +12，致命 +2')
    await expect(aerCells.nth(1)).toHaveText('未取得')

    // Skipped list
    const skipped = page.getByTestId('burnin-latest-skipped')
    await expect(skipped.locator('li')).toHaveText([
      'pcie、memory：全部 2 張 GPU 不支援，不影響判定',
      'memory：GPU #0 已略過，不影響判定',
      'legacy：整體 已略過（原因未記錄），不影響判定',
    ])

    // Inventory baseline & report download link
    await expect(page.getByTestId('burnin-latest-inventory')).not.toHaveText('—')
    const downloadLink = page.getByTestId('burnin-report-download')
    await expect(downloadLink).toHaveAttribute('href', `/demo-api/burnin/${jobId}/report`)

    // History expansion
    const history = page.getByTestId('burnin-history')
    await history.locator('summary').first().click()
    const item = page.getByTestId(`burnin-history-item-${pastJobId}`)
    await item.locator('summary').click()
    await expect(item).toContainText(pastJobId)
    await expect(item.locator('.burnin-skipped-list li')).toHaveCount(3)
    await expect(item.locator('.burnin-skipped-list')).toContainText('pcie、memory')

    // English i18n check + dark mode + 390px mobile responsive check (no horizontal scroll)
    if (verdict === 'fail') {
      await page.getByTestId('language-toggle').click()
      await expect(page.getByTestId('burnin-latest-verdict')).toHaveText('Fail')
      await expect(reasonsBox).toContainText('GPU model or VBIOS does not match inventory（GPU_IDENTITY_MISMATCH）')
      await expect(reasonsBox).toContainText('FUTURE_UNKNOWN_REASON_XYZ')
      await expect(skipped).toContainText('pcie, memory: All 2 GPUs — Not supported, does not affect verdict')

      await page.getByTestId('theme-toggle').click()
      await expect(page.locator('html')).toHaveClass(/dark/)
      await page.setViewportSize({ width: 390, height: 844 })
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
      expect(scrollWidth).toBeLessThanOrEqual(391)
    }
  })
}

test('GPU serial provenance and conflicts appear in both hardware views on mobile and in dark mode', async ({ page }) => {
  const state = baseFixture()
  const date = '2026-11-06T02:30:00Z'
  state.machine.gpuDetails = [
    { model: 'Synthetic NVIDIA GPU', pciBdf: '0000:11:00.0', serial: 'SYN-BURNIN-1', serialSource: 'burnin', serialObservedAt: date },
    { model: 'Synthetic NVIDIA GPU', pciBdf: '0000:12:00.0', serial: 'SYN-IPA-2', serialSource: 'ipa',
      burninSerial: 'SYN-BURNIN-2', burninSerialObservedAt: date, serialMismatch: true, serialChanged: true },
    { model: 'Synthetic ASPEED', pciBdf: '0000:02:00.0', serial: null },
  ]
  state.assets[0]!.machine = structuredClone(state.machine)
  await setupBurninApi(page, state)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  const header = page.getByTestId('header-gpu-list')
  await expect(header).toContainText('序號：SYN-BURNIN-1')
  await expect(header).not.toContainText('來源：GPU 跑測')
  await expect(header).toContainText('序號：SYN-IPA-2')
  await expect(header).toContainText('GPU 跑測序號：SYN-BURNIN-2')
  await expect(header).toContainText('與 IPA 不一致')
  await expect(header).toContainText('GPU 序號與上次跑測不同（可能換卡）')
  // The BMC's own video chip is not a compute GPU and is left out of the list.
  await expect(header.locator('li').filter({ hasText: 'Synthetic ASPEED' })).toHaveCount(0)
  await expect(header.locator('li')).toHaveCount(2)

  await page.getByRole('tab', { name: '機器入庫資訊' }).click()
  const assets = page.getByRole('tabpanel').locator('.gpu-list')
  await expect(assets).toContainText('序號：SYN-BURNIN-1')
  await expect(assets).not.toContainText('來源：GPU 跑測')
  await expect(assets).toContainText('GPU 序號與上次跑測不同（可能換卡）')
  await page.getByTestId('language-toggle').click()
  await expect(assets).toContainText('Serial: SYN-BURNIN-1')
  await expect(assets).not.toContainText('Source: GPU Burn-in')
  await expect(assets).toContainText('differs from IPA')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('burn-in job log shows step and Ironic state lines under the burn-in panel, only for burn-in jobs', async ({ page }) => {
  const view: BurninView = {
    configured: true, image: { name: 'aidc-burnin-ramdisk', version: 'v3' }, enabled: false, reason: '跑測進行中',
    finishEnabled: false, finishReason: '',
    running: { jobId: '11111111-2222-4333-8444-555555555555', level: 1, checkpoint: 'booted', startedAt: '2026-11-05T00:50:16Z', deadlineAt: '2026-11-05T01:10:16Z' },
    latest: null, history: [],
  }
  const state = baseFixture(view)
  state.jobs = [
    { id: 'SYN-OLD-INSPECT', action: 'inspect', title: '硬體盤點', status: 'completed', createdAt: '2026-11-04T00:00:00Z', finishedAt: '2026-11-04T00:10:00Z', result: '', events: [{ at: '2026-11-04T00:01:00Z', kind: 'info', message: '啟動 IPA，開始硬體盤點。' }] },
    { id: '11111111-2222-4333-8444-555555555555', action: 'burnin', title: 'GPU 跑測', status: 'running', createdAt: '2026-11-05T00:50:16Z', finishedAt: null, result: '', events: [
      { at: '2026-11-05T00:50:17Z', kind: 'info', message: '跑測前檢查通過：映像 aidc-burnin-ramdisk（v3），Level 1。' },
      { at: '2026-11-05T00:50:30Z', kind: 'info', message: 'Ironic 狀態：wait call-back' },
    ] },
  ]
  await setupBurninApi(page, state)
  await page.goto('/')
  const log = page.getByTestId('burnin-job-log')
  await expect(log).toBeVisible()
  await expect(log).toContainText('Ironic 狀態：wait call-back')
  await expect(log).toContainText('跑測前檢查通過')
  await expect(log).not.toContainText('啟動 IPA')

  const plain = baseFixture(view)
  plain.jobs = [state.jobs[0]!]
  await setupBurninApi(page, plain)
  await page.reload()
  await expect(page.getByTestId('burnin-running')).toBeVisible()
  await expect(page.getByTestId('burnin-job-log')).toHaveCount(0)
})

test('unfinished burn-in with stale status keeps the finish button visible but disabled, with the reason', async ({ page }) => {
  const state = baseFixture({
    configured: true,
    image: { name: 'aidc-burnin-ramdisk', version: 'v9' },
    enabled: false,
    reason: '跑測尚未收尾',
    finishPending: true,
    finishEnabled: false,
    finishReason: '請先更新機器狀態（1 分鐘內）再結束跑測',
    running: null,
    latest: null,
    history: [],
  })
  await setupBurninApi(page, state)
  await page.goto('/')
  const button = page.getByTestId('burnin-finish-button')
  await expect(button).toBeVisible()
  await expect(button).toBeDisabled()
  await expect(page.getByTestId('burnin-unfinished-alert')).toContainText('請先更新機器狀態（1 分鐘內）再結束跑測')
})
