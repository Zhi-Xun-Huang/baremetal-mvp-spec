import { expect, test, type Page } from '@playwright/test'
import type { ActionId, BurninOrigin, BurninPlan, BurninView, DemoState } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const origins = ['available', 'active', 'manageable'] as const
const nodeName = 'SYN-NODE'
const image = { name: 'SYN-BURNIN', version: '1.0' }
const oldControls = '[data-testid^="customer-hold-"], [id^="customer-hold-"], [class*="customer-hold-"]'
const oldWords = /客戶機檢測|保留|\b(?:adopt|undeploy)\b|customer hold/i
const han = /\p{Script=Han}/u
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const disabledReason = 'Synthetic policy blocks burn-in for this machine.'
const restoreReason = 'Synthetic firmware did not return to the original system.'
type PlanAction = BurninPlan['action'] | 'hold_release'
type Language = 'zh-TW' | 'en'

const effects = {
  'zh-TW': {
    available: '以記憶體中的跑測映像啟動；收尾返回可部署狀態，不安裝 OS、不擦除磁碟。',
    active: '這台有系統在運作：跑測前會正常關機，結束跑測後還原並回到原系統；不擦除磁碟。',
    manageable: '準備固定 IP 與開機網路後開始跑測；不擦除磁碟。',
  },
  en: {
    available: 'Boot the burn-in image from memory, then return to deployable state.',
    active: 'Shut down gracefully before burn-in and return to the original system afterward.',
    manageable: 'Prepare the fixed IP and boot network before burn-in.',
  },
}

function fixture(provisionState: BurninOrigin, burnin: Partial<BurninView> = {}): DemoState {
  const checkedAt = new Date().toISOString()
  const machine: DemoState['machine'] = {
    id: 'f6d269a6-b5e2-44d7-9d5f-e9559c884615', name: nodeName, vendor: 'Synthetic',
    model: 'Fixture', serial: 'SYN-1', managementIp: '192.0.2.10', mac: '02:00:00:00:00:01',
    bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 64, memoryGiB: 512,
    gpus: [], disks: [], provisionState, powerState: provisionState === 'active' ? 'power on' : 'power off',
    lastError: null, raidInterface: 'redfish', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  const actions: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  return {
    machine, assets: [{ machine, readOnly: false, note: '' }],
    connection: { connected: true, checkedAt, error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '',
      burninFromActive: true, burninFromManageable: true,
    },
    stages: actions.map(id => ({
      id, title: id, buttonLabel: id, description: '', reason: '',
      destructive: false, enabled: false, status: 'pending',
    })),
    catalog: { images: [], checkedAt, error: null, notice: '' },
    jobs: [], evidence: [], quarantine: false, updatedAt: checkedAt,
    burnin: {
      configured: true, image, enabled: true, finishEnabled: false, finishPending: false,
      origin: null, startMode: provisionState, restorePending: false, restoreReason: '',
      releaseEnabled: false, running: null, latest: null, history: [],
      ...burnin,
    },
  }
}

function finishFixture(origin: BurninOrigin, overrides: Partial<BurninView> = {}) {
  return fixture('active', {
    origin, startMode: null, enabled: false, finishPending: true, finishEnabled: true, ...overrides,
  })
}

function planFor(action: PlanAction, origin: BurninOrigin, language: Language) {
  const shared = {
    id: `SYN-${origin}-${action}`, nodeName, action, destructive: false, disks: [],
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }
  if (action === 'hold_release') return { ...shared, effects: ['原系統將不再還原。'] }
  const finishEffect = {
    available: effects['zh-TW'].available,
    active: '結束跑測並還原原系統，依你的選擇開機或保持關機。',
    manageable: '結束跑測並回到可管理狀態，維持網路設定。',
  }
  return {
    ...shared, origin, level: 2, image, confirmation: `CONFIRM ${action} ${nodeName}`,
    effects: [action === 'burnin' ? effects[language][origin] : finishEffect[origin]],
  }
}

async function openBurnin(page: Page, baseURL: string | undefined, state: DemoState, options: {
  language?: Language
  failExecute?: boolean
} = {}) {
  if (!baseURL) throw new Error('Playwright baseURL is required')
  const origin = new URL(baseURL).origin
  const plans: unknown[] = []
  const executions: unknown[] = []
  let readAfterExecute = false
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) {
      await route.abort('blockedbyclient')
      return
    }
    if (!url.pathname.startsWith('/demo-api/')) {
      await route.continue()
      return
    }
    switch (`${request.method()} ${url.pathname}`) {
      case 'GET /demo-api/bootstrap':
        await route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
        return
      case 'GET /demo-api/state':
        readAfterExecute ||= executions.length > 0
        await route.fulfill({ json: state })
        return
      case 'POST /demo-api/refresh':
      case 'POST /demo-api/images':
        await route.fulfill({ json: state })
        return
      case 'POST /demo-api/plans': {
        const body = request.postDataJSON()
        plans.push(body)
        const action = body?.action
        const mode = action === 'burnin' ? state.burnin?.startMode : state.burnin?.origin
        if (mode && ['burnin', 'burnin_finish', 'hold_release'].includes(action)) {
          await route.fulfill({ json: planFor(action, mode, options.language ?? 'zh-TW') })
          return
        }
        break
      }
      case 'POST /demo-api/execute':
        executions.push(request.postDataJSON())
        if (options.failExecute) await route.abort('failed')
        else await route.fulfill({ status: 202, json: { jobId: 'SYN-BURNIN-JOB' } })
        return
    }
    await route.fulfill({ status: 404, json: { error: 'Unexpected synthetic API request.' } })
  })
  await page.goto('/')
  if (options.language === 'en') await page.getByTestId('language-toggle').click()
  await page.getByTestId('tab-burnin').click()
  await expect(page.getByTestId('burnin-panel')).toBeVisible()
  return { plans, executions, didReadAfterExecute: () => readAfterExecute }
}

async function prepareStart(page: Page) {
  await page.getByTestId('burnin-start-button').click()
  await page.getByTestId('burnin-prepare').click()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeVisible()
}

async function prepareFinish(page: Page) {
  await page.getByTestId('burnin-finish-button').click()
  await expect(page.getByTestId('burnin-confirm-submit')).toBeVisible()
}

function confirmedBody(action: BurninPlan['action'], origin: BurninOrigin) {
  return {
    planId: `SYN-${origin}-${action}`,
    idempotencyKey: expect.stringMatching(uuid),
    confirmation: `CONFIRM ${action} ${nodeName}`,
    exclusiveWindow: true,
  }
}

for (const language of ['zh-TW', 'en'] as const) {
  for (const origin of origins) {
    test(`${language} ${origin} has one start entry, displays its effects and removes legacy controls`, async ({ page, baseURL }) => {
      const api = await openBurnin(page, baseURL, fixture(origin), { language })
      const label = language === 'en' ? 'Start Burn-in' : '開始跑測'
      const start = page.getByRole('button', { name: label, exact: true })
      await expect(start).toHaveCount(1)
      await expect(start).toBeEnabled()
      await expect(page.locator(oldControls)).toHaveCount(0)
      expect(await page.locator('body').innerText()).not.toMatch(oldWords)
      await prepareStart(page)
      const dialog = page.getByTestId('burnin-dialog')
      await expect(dialog.getByRole('listitem').filter({ hasText: effects[language][origin] })).toBeVisible()
      expect(api.plans).toEqual([{ action: 'burnin', level: 2 }])
      expect(await dialog.innerText()).not.toMatch(oldWords)
      if (language === 'en') {
        await expect(dialog).toContainText('GPU Burn-in · Execution Plan')
        await expect(page.getByTestId('burnin-panel')).not.toContainText(han)
        await expect(dialog).not.toContainText(han)
      }
    })
  }
}

test('a null startMode shows the backend reason and cannot start', async ({ page, baseURL }) => {
  const api = await openBurnin(page, baseURL, fixture('active', {
    enabled: false, startMode: null, reason: disabledReason,
  }))
  await expect(page.getByTestId('burnin-start-button')).toBeDisabled()
  await expect(page.getByTestId('burnin-disabled-reason')).toHaveText(disabledReason)
  expect(api.plans).toEqual([])
})

for (const forceOff of [false, true]) {
  test(`active start requires both consents and sends exact payload with force-off ${forceOff}`, async ({ page, baseURL }) => {
    const api = await openBurnin(page, baseURL, fixture('active'))
    await prepareStart(page)
    const submit = page.getByTestId('burnin-confirm-submit')
    const window = page.getByTestId('burnin-confirm-window')
    const downtime = page.getByTestId('burnin-confirm-downtime')
    const force = page.getByTestId('burnin-confirm-force-off')
    await expect(downtime).toContainText('跑測期間會關機，客戶無法使用')
    await expect(force).toContainText('改為強制關機')
    for (const checkbox of [window, downtime, force]) {
      await expect(checkbox.getByRole('checkbox')).not.toBeChecked()
    }
    await expect(submit).toBeDisabled()
    await window.click()
    await expect(submit).toBeDisabled()
    await window.click()
    await downtime.click()
    await expect(submit).toBeDisabled()
    expect(api.executions).toEqual([])
    await window.click()
    if (forceOff) await force.click()
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect.poll(api.didReadAfterExecute).toBe(true)
    expect(api.executions).toEqual([{
      ...confirmedBody('burnin', 'active'), customerDowntime: true,
      ...(forceOff ? { forceOffFallback: true } : {}),
    }])
  })
}

for (const origin of ['available', 'manageable'] as const) {
  test(`${origin} start keeps the legacy body without downtime or force-off consent`, async ({ page, baseURL }) => {
    const api = await openBurnin(page, baseURL, fixture(origin))
    await prepareStart(page)
    await expect(page.getByTestId('burnin-confirm-downtime')).toHaveCount(0)
    await expect(page.getByTestId('burnin-confirm-force-off')).toHaveCount(0)
    const submit = page.getByTestId('burnin-confirm-submit')
    await expect(submit).toBeDisabled()
    await page.getByTestId('burnin-confirm-window').click()
    await submit.click()
    await expect.poll(api.didReadAfterExecute).toBe(true)
    expect(api.executions).toEqual([{ ...confirmedBody('burnin', origin), overwriteDisks: false }])
  })
}

for (const powerOnAfter of [true, false]) {
  test(`active finish defaults to power-on and explicitly sends ${powerOnAfter}`, async ({ page, baseURL }) => {
    const api = await openBurnin(page, baseURL, finishFixture('active'))
    await prepareFinish(page)
    const power = page.getByTestId('burnin-finish-power-on')
    await expect(power).toHaveText('結束後開機回原系統')
    await expect(power.getByRole('checkbox')).toBeChecked()
    if (!powerOnAfter) await power.click()
    await page.getByTestId('burnin-confirm-window').click()
    await page.getByTestId('burnin-confirm-submit').click()
    await expect.poll(api.didReadAfterExecute).toBe(true)
    expect(api.plans).toEqual([{ action: 'burnin_finish' }])
    expect(api.executions).toEqual([{ ...confirmedBody('burnin_finish', 'active'), powerOnAfter }])
  })
}

for (const origin of ['available', 'manageable'] as const) {
  test(`${origin} finish has no power-on choice or payload field`, async ({ page, baseURL }) => {
    const api = await openBurnin(page, baseURL, finishFixture(origin))
    await prepareFinish(page)
    await expect(page.getByTestId('burnin-finish-power-on')).toHaveCount(0)
    await page.getByTestId('burnin-confirm-window').click()
    await page.getByTestId('burnin-confirm-submit').click()
    await expect.poll(api.didReadAfterExecute).toBe(true)
    expect(api.plans).toEqual([{ action: 'burnin_finish' }])
    expect(api.executions).toEqual([{ ...confirmedBody('burnin_finish', origin), overwriteDisks: false }])
  })
}

test('restore failure displays a red reason and offers a finish retry but blocks unavailable release', async ({ page, baseURL }) => {
  const api = await openBurnin(page, baseURL, finishFixture('active', {
    restorePending: true, restoreReason, finishEnabled: false, releaseEnabled: false,
  }))
  const alert = page.getByTestId('burnin-restore-pending-alert')
  await expect(alert).toHaveClass(/el-alert--error/)
  await expect(alert).toContainText(restoreReason)
  await expect(page.getByTestId('burnin-restore-release')).toBeDisabled()
  await expect(page.getByTestId('burnin-finish-button')).toHaveCount(0)
  await page.getByTestId('burnin-restore-retry').click()
  await expect(page.getByTestId('burnin-finish-power-on').getByRole('checkbox')).toBeChecked()
  expect(api.plans).toEqual([{ action: 'burnin_finish' }])
  expect(api.executions).toEqual([])
})

test('available release uses only the acknowledgement and exact release payload', async ({ page, baseURL }) => {
  const api = await openBurnin(page, baseURL, finishFixture('active', {
    restorePending: true, restoreReason, finishEnabled: false, releaseEnabled: true,
  }))
  const release = page.getByTestId('burnin-restore-release')
  await expect(release).toBeEnabled()
  await release.click()
  const dialog = page.getByTestId('burnin-dialog')
  const submit = page.getByTestId('burnin-confirm-submit')
  const consent = page.getByTestId('burnin-release-acknowledged')
  await expect(submit).toBeVisible()
  await expect(submit).toBeDisabled()
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await expect(dialog.getByRole('checkbox')).toHaveCount(1)
  await expect(consent).toContainText('原系統將不再還原')
  await expect(consent.getByRole('checkbox')).not.toBeChecked()
  expect(api.executions).toEqual([])
  await consent.click()
  await submit.click()
  await expect.poll(api.didReadAfterExecute).toBe(true)
  expect(api.plans).toEqual([{ action: 'hold_release' }])
  expect(api.executions).toEqual([{
    planId: 'SYN-active-hold_release', idempotencyKey: expect.stringMatching(uuid), releaseAcknowledged: true,
  }])
})

test('two clicks in the same event turn submit exactly one execute', async ({ page, baseURL }) => {
  const api = await openBurnin(page, baseURL, fixture('active'))
  await prepareStart(page)
  await page.getByTestId('burnin-confirm-window').click()
  await page.getByTestId('burnin-confirm-downtime').click()
  const submit = page.getByTestId('burnin-confirm-submit')
  await expect(submit).toBeEnabled()
  await submit.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect.poll(api.didReadAfterExecute).toBe(true)
  expect(api.executions).toEqual([{ ...confirmedBody('burnin', 'active'), customerDowntime: true }])
})

test('execute network failure is visible and is not automatically retried', async ({ page, baseURL }) => {
  const api = await openBurnin(page, baseURL, fixture('available'), { failExecute: true })
  await prepareStart(page)
  await page.getByTestId('burnin-confirm-window').click()
  await page.getByTestId('burnin-confirm-submit').click()
  const error = page.getByRole('alert').filter({ hasText: 'Failed to fetch' })
  await expect(error).toBeVisible()
  await expect(error).toContainText('操作未完成')
  expect(api.executions).toEqual([{ ...confirmedBody('burnin', 'available'), overwriteDisks: false }])
})

test('dark mode active-start confirmation fits the 390px viewport', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openBurnin(page, baseURL, fixture('active'))
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  await prepareStart(page)
  const dialog = page.getByTestId('burnin-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('burnin-confirm-downtime')).toBeVisible()
  await expect.poll(() => dialog.evaluate(element => {
    const root = document.documentElement
    const box = element.getBoundingClientRect()
    return root.scrollWidth <= root.clientWidth && element.scrollWidth <= element.clientWidth
      && box.left >= 0 && box.right <= root.clientWidth
  })).toBe(true)
})
