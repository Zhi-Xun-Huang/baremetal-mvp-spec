import { test, expect, type Page } from '@playwright/test'
import type { DemoState } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off', video: 'off' })
const node = 'synthetic-kvm-node', csrf = 'synthetic-csrf', ticket = '1'.repeat(64)

async function open(page: Page, baseURL: string, options: { retained: boolean; invalid?: 'resume' | 'upgrade'; mobile?: boolean }) {
  const machine: DemoState['machine'] = { id: node, name: 'Synthetic node', vendor: 'Synthetic', model: 'Synthetic', serial: 'SYN',
    managementIp: '192.0.2.1', deploymentIp: '192.0.2.2', mac: '02:00:00:00:00:01', bmcUrl: 'https://synthetic.invalid/',
    cpu: 'Synthetic', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [], provisionState: 'manageable', powerState: 'power off',
    lastError: null, raidInterface: 'redfish', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  const time = new Date().toISOString()
  const state: DemoState = { fleetEnabled: true, machine, connection: { connected: true, checkedAt: time, error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '' },
    stages: [], jobs: [], evidence: [], quarantine: false, updatedAt: time, assets: [{ machine, readOnly: false, note: '' }],
    catalog: { images: [], checkedAt: time, error: null, notice: '' } }
  let retained = options.retained
  const calls: Array<{ action: string; body: unknown; node: string | undefined; csrf: string | undefined }> = []
  const streams: string[] = []
  const origin = new URL(baseURL).origin
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    if (url.pathname === '/demo-api/bootstrap') return route.fulfill({ json: { csrf, state } })
    if (!url.pathname.startsWith('/demo-api/kvm/')) return route.fulfill({ json: state })
    const action = url.pathname.split('/').at(-1)!, headers = req.headers()
    calls.push({ action, body: req.postDataJSON(), node: headers['x-demo-node'], csrf: headers['x-demo-csrf'] })
    if (action === 'status') return route.fulfill({ json: { retained, idleMinutes: 15 } })
    if (action === 'resume') {
      if (options.invalid === 'resume') {
        retained = false
        return route.fulfill({ status: 409, json: { code: 'KVM_LOGIN_REQUIRED' } })
      }
      return route.fulfill({ json: { ticket, nodeUuid: node, bmcHost: 'synthetic.invalid' } })
    }
    if (action === 'logout') {
      retained = false
      return route.fulfill({ json: { loggedOut: true } })
    }
    return route.fulfill({ json: { closed: true } })
  })
  await page.routeWebSocket('**/*', ws => {
    const url = new URL(ws.url())
    if (url.host !== new URL(origin).host || url.pathname !== '/demo-api/kvm/stream') return ws.close()
    streams.push(url.searchParams.get('ticket') ?? '')
    if (options.invalid === 'upgrade') {
      retained = false
      ws.close({ code: 1000 })
    }
  })
  await page.goto('/')
  if (options.mobile) {
    await page.getByTestId('language-toggle').click()
    await page.getByTestId('theme-toggle').click()
  }
  await page.getByTestId('tab-kvm').click()
  await page.evaluate(() => {
    const proto = WebSocket.prototype, base = Object.getPrototypeOf(proto)
    for (const key of Object.getOwnPropertyNames(base)) if (!(key in Object.getOwnPropertyDescriptors(proto)))
      Object.defineProperty(proto, key, Object.getOwnPropertyDescriptor(base, key)!)
  })
  return { calls, streams }
}

test('retained KVM connects directly, places status, connect and sign-out on one row, keeps sign-in on disconnect, and can sign out', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const { calls, streams } = await open(page, baseURL!, { retained: true })
  const retainedText = page.getByTestId('kvm-retained')
  const resumeBtn = page.getByTestId('kvm-resume')
  const logoutBtn = page.getByTestId('kvm-logout')
  await expect(retainedText).toHaveText('BMC 已登入（保留中，15 分鐘未使用會自動登出）')
  await expect(logoutBtn).toHaveText('登出')
  await expect(page.getByTestId('kvm-password')).toHaveCount(0)

  // Status text, Connect button, and Sign-out button sit on the same row
  const [textBox, resumeBox, logoutBox] = await Promise.all([
    retainedText.boundingBox(), resumeBtn.boundingBox(), logoutBtn.boundingBox(),
  ])
  expect(Math.abs(textBox!.y - resumeBox!.y)).toBeLessThan(12)
  expect(Math.abs(resumeBox!.y - logoutBox!.y)).toBeLessThan(4)
  expect(resumeBox!.x + resumeBox!.width).toBeLessThanOrEqual(logoutBox!.x)

  expect(streams).toHaveLength(0)
  await resumeBtn.click()
  await expect.poll(() => streams).toEqual([ticket])
  expect(calls.find(call => call.action === 'resume')).toEqual({ action: 'resume', body: {}, node, csrf })
  expect(calls.some(call => call.action === 'session')).toBe(false)
  await expect(logoutBtn).toBeVisible()
  await page.getByTestId('kvm-disconnect').click()
  await expect(retainedText).toBeVisible()
  await logoutBtn.click()
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
  await expect(resumeBtn).toHaveCount(0)
  await expect(logoutBtn).toHaveCount(0)
  expect(calls.find(call => call.action === 'logout')).toEqual({ action: 'logout', body: {}, node, csrf })
})

test('KVM without a retained session shows the BMC credentials form', async ({ page, baseURL }) => {
  const { calls, streams } = await open(page, baseURL!, { retained: false })
  await expect(page.getByTestId('kvm-login')).toBeVisible()
  await expect(page.getByTestId('kvm-username')).toBeVisible()
  await expect(page.getByTestId('kvm-password')).toBeVisible()
  await expect(page.getByTestId('kvm-logout')).toHaveCount(0)
  await expect.poll(() => calls.map(call => call.action)).toEqual(['status'])
  expect(streams).toHaveLength(0)
})

for (const invalid of ['resume','upgrade'] as const) test(`a lost BMC session at ${invalid} requires credentials without retry`, async ({ page, baseURL }) => {
  const { calls, streams } = await open(page, baseURL!, { retained: true, invalid })
  await page.getByTestId('kvm-resume').click()
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
  await expect(page.getByTestId('kvm-resume')).toHaveCount(0)
  expect(calls.filter(call => call.action === 'resume')).toHaveLength(1)
  expect(calls.some(call => call.action === 'session')).toBe(false)
  expect(streams).toHaveLength(invalid === 'resume' ? 0 : 1)
})

test('retained KVM controls fit a 390px English dark page', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, baseURL!, { retained: true, mobile: true })
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.getByTestId('kvm-retained')).toContainText('15 minutes of inactivity')
  await expect(page.getByTestId('kvm-logout')).toHaveText('Sign out')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
