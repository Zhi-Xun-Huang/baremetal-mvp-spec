import { test, expect } from '@playwright/test'
import type { DemoState } from '../../contracts/demo-api'

function syntheticState(): DemoState {
  return {
    machine: {
      id: 'SYN-NODE-UUID-0001',
      name: 'SYN-NODE-01',
      vendor: 'SYN-VENDOR',
      model: 'SYN-MODEL-8G',
      serial: 'SYN-SERIAL-0001',
      managementIp: '192.0.2.10',
      bmcUrl: 'https://192.0.2.11',
      cpu: 'Synthetic CPU 64C',
      cpuThreads: 128,
      memoryGiB: 1024,
      gpus: ['Synthetic GPU 0'],
      disks: [
        { model: 'SYN-NVME-1', serial: 'SYN-DISK-01', wwn: 'eui.0000000000000001', sizeBytes: 1_920_000_000_000, role: 'OS 候選' },
      ],
      enrolled: true,
      provisionState: 'manageable',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      metadata: { customer: 'SYN-CUST', site: 'SYN-SITE', rack: 'R01', owner: 'SYN-OPS', notes: '' },
    },
    connection: { connected: true, checkedAt: '2026-04-14T02:00:00.000Z', error: null, historical: false },
    assets: [],
    catalog: { images: [], checkedAt: '2026-04-14T02:00:00.000Z', error: null, notice: 'Synthetic catalog' },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: true, raidReason: '單碟部署' },
    storage: { mode: 'direct', configured: false, configuredAt: null, syncVerified: false, target: null, summary: '單碟 OS' },
    stages: [
      { id: 'enroll', step: 1, title: '入庫建檔', description: '建立資產紀錄', buttonLabel: '入庫此節點', status: 'completed', enabled: false, reason: '已完成入庫', destructive: false, local: true },
    ],
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: '2026-04-14T02:00:05.000Z',
  }
}

test('unauthenticated bootstrap renders LoginPanel, displays login errors, and transitions to main UI after login', async ({ page }) => {
  let loggedIn = false
  const loginBodies: Array<{ username?: string; password?: string }> = []

  await page.route('**/demo-api/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname

    if (path === '/demo-api/auth/login') {
      const body = JSON.parse(route.request().postData() || '{}')
      loginBodies.push(body)
      if (body.username === 'admin' && body.password === 'ValidPass123!') {
        loggedIn = true
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ authenticated: true, username: 'admin', csrf: 'SYN-CSRF-TOKEN' }),
        })
      }
      return route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: '帳號或密碼錯誤' }),
      })
    }

    if (!loggedIn) {
      return route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: '請先登入平台', authenticated: false }),
      })
    }

    if (path === '/demo-api/bootstrap') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ csrf: 'SYN-CSRF-TOKEN', state: syntheticState() }),
      })
    }

    if (path === '/demo-api/images' || path === '/demo-api/state' || path === '/demo-api/refresh') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(syntheticState()),
      })
    }

    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' })
  })

  await page.goto('/')
  await expect(page.getByTestId('login-panel')).toBeVisible()
  await expect(page.locator('.machine-name')).toHaveCount(0)

  // Failed login shows error alert and stays on LoginPanel
  await page.getByTestId('login-username').fill('admin')
  await page.getByTestId('login-password').fill('WrongPassword')
  await page.getByTestId('login-submit').click()
  await expect(page.getByTestId('login-error')).toContainText('帳號或密碼錯誤')
  await expect(page.getByTestId('login-panel')).toBeVisible()

  // Valid login transitions to main platform UI
  await page.getByTestId('login-password').fill('ValidPass123!')
  await page.getByTestId('login-submit').click()
  await expect(page.getByTestId('login-panel')).toHaveCount(0)
  await expect(page.locator('.machine-name')).toContainText('SYN-NODE-01')
  expect(loginBodies).toHaveLength(2)
})

async function mockUnauth(page: import('@playwright/test').Page) {
  await page.route('**/demo-api/**', route =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: '請先登入平台', authenticated: false }),
    }),
  )
}

test('LoginPanel displays platform intro side-by-side on wide screens and stacks cleanly at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockUnauth(page)
  await page.goto('/')

  const intro = page.getByTestId('login-intro')
  const panel = page.getByTestId('login-panel')
  await expect(intro).toBeVisible()
  await expect(panel).toBeVisible()
  await expect(intro).toContainText('AIDC BMaaS')
  await expect(intro).toContainText('裸機即服務平台')
  await expect(intro).toContainText('全自動部署')
  await expect(intro).toContainText('GPU 跑測')
  await expect(intro).toContainText('KVM 遠端主控台')

  const [wideIntro, widePanel] = await Promise.all([intro.boundingBox(), panel.boundingBox()])
  expect(wideIntro!.x + wideIntro!.width).toBeLessThanOrEqual(widePanel!.x)
  expect(Math.abs(wideIntro!.y - widePanel!.y)).toBeLessThan(4)

  await page.setViewportSize({ width: 390, height: 844 })
  const [narrowIntro, narrowPanel] = await Promise.all([intro.boundingBox(), panel.boundingBox()])
  expect(narrowIntro!.y + narrowIntro!.height).toBeLessThanOrEqual(narrowPanel!.y)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('LoginPanel supports English and dark mode without untranslated Chinese', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem('aidc-ui-locale', 'en')
    localStorage.setItem('aidc-ui-theme', 'dark')
  })
  await mockUnauth(page)
  await page.goto('/')

  const shell = page.getByTestId('login-shell')
  await expect(shell).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(shell).toContainText('Bare Metal as a Service Platform')
  await expect(shell).toContainText('KVM Remote Console')
  await expect(shell).not.toContainText(/\p{Script=Han}/u)

  const bg = await shell.evaluate(el => getComputedStyle(el).backgroundColor)
  expect(bg).not.toBe('rgb(255, 255, 255)')
})
