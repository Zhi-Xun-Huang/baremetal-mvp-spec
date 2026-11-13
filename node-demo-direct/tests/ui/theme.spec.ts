import { test, expect, type Page } from '@playwright/test'
import type { DemoState, Stage } from '../../contracts/demo-api'

// T3 theme/language toggle tests. Contract: outputs/herdr-tasks/T3-glm-tests.md
// Synthetic data only (fixture + mock copied from tests/ui/demo.spec.ts, not imported).
// Written against the contract before implementation exists; run only after the
// implementation is reported complete.

test('theme toggle defaults to light, switches to dark and persists across reload', async ({ page }) => {
  const { posts } = await fakeApi(page)
  // The page periodically POSTs /demo-api/images for the catalog poll; that is
  // not a toggle-triggered mutation, so it is filtered out of the assertions.
  const togglePosts = () => posts.filter(path => path !== 'images')
  const html = page.locator('html')
  const themeToggle = page.locator('header.hero').getByTestId('theme-toggle')
  await page.goto('/')
  await expect(html).toHaveAttribute('lang', 'zh-TW')
  await expect(themeToggle).toHaveText('深色')
  await expect(html).not.toHaveClass(/dark/)
  await expect(html).not.toHaveAttribute('data-theme', 'dark')
  const panelCard = page.locator('.panel-card').first()
  const lightBackground = await panelCard.evaluate(el => getComputedStyle(el).backgroundColor)
  await themeToggle.click()
  await expect(html).toHaveClass(/dark/)
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await expect(themeToggle).toHaveText('淺色')
  await expect.poll(async () => panelCard.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(lightBackground)
  expect(await page.evaluate(() => localStorage.getItem('aidc-ui-theme'))).toBe('dark')
  await page.reload()
  await expect(html).toHaveClass(/dark/)
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await expect(themeToggle).toHaveText('淺色')
  await themeToggle.click()
  await expect(html).not.toHaveClass(/dark/)
  await expect(html).not.toHaveAttribute('data-theme', 'dark')
  await expect(themeToggle).toHaveText('深色')
  expect(await page.evaluate(() => localStorage.getItem('aidc-ui-theme'))).toBe('light')
  expect(togglePosts()).toHaveLength(0)
})

test('language toggle switches to English, preserves machine data and persists across reload', async ({ page }) => {
  const { posts } = await fakeApi(page)
  const togglePosts = () => posts.filter(path => path !== 'images')
  const html = page.locator('html')
  const languageToggle = page.locator('header.hero').getByTestId('language-toggle')
  await page.goto('/')
  await expect(html).toHaveAttribute('lang', 'zh-TW')
  await expect(languageToggle).toHaveText('English')
  await languageToggle.click()
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(languageToggle).toHaveText('繁體中文')
  const tabNames = await page.getByRole('tab').allTextContents()
  expect(tabNames.some(name => /kvm/i.test(name))).toBe(true)
  expect(tabNames.some(name => name.includes('主控台'))).toBe(false)
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE')
  expect(await page.evaluate(() => localStorage.getItem('aidc-ui-locale'))).toBe('en')
  await page.reload()
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(languageToggle).toHaveText('繁體中文')
  await languageToggle.click()
  await expect(html).toHaveAttribute('lang', 'zh-TW')
  await expect(languageToggle).toHaveText('English')
  await expect(page.getByRole('tab', { name: 'KVM 主控台' })).toBeVisible()
  expect(togglePosts()).toHaveLength(0)
})

test('dark mode with English fits a 390px viewport without horizontal scroll', async ({ page }) => {
  await fakeApi(page)
  await page.goto('/')
  await page.locator('header.hero').getByTestId('theme-toggle').click()
  await page.locator('header.hero').getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await page.screenshot({ path: 'test-results/theme-dark-en-mobile.png', fullPage: true })
})

test('toggles still work and send no requests while the node is busy', async ({ page }) => {
  const busy = fixture()
  busy.quarantine = true
  busy.stages = busy.stages.map(s => s.id === 'erase' ? { ...s, status: 'unknown', enabled: false } : s)
  busy.jobs = [{ id: 'SYN-UNKNOWN-JOB', action: 'erase', title: '完整磁碟擦除', status: 'unknown', createdAt: new Date().toISOString(), finishedAt: null, events: [{ at: new Date().toISOString(), kind: 'warning', message: '結果未知，請勿重送' }], result: 'SYNTHETIC UNKNOWN' }]
  const { posts } = await fakeApi(page, busy)
  const togglePosts = () => posts.filter(path => path !== 'images')
  const themeToggle = page.locator('header.hero').getByTestId('theme-toggle')
  const languageToggle = page.locator('header.hero').getByTestId('language-toggle')
  await page.goto('/')
  await expect(page.getByText('操作節點（SYN-NODE）：上次操作未完成')).toBeVisible()
  await themeToggle.click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.getByText('操作節點（SYN-NODE）：上次操作未完成')).toBeVisible()
  await languageToggle.click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE')
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  expect(togglePosts()).toHaveLength(0)
})

test('toggles during an open plan dialog keep the dialog state and send no requests', async ({ page }) => {
  const { posts } = await fakeApi(page)
  await page.goto('/')
  await page.getByTestId('phase-erase').getByRole('button').click()
  await page.getByTestId('erase-storage-select').click()
  await page.getByRole('option', { name: '全機擦除，不建立 RAID（單碟部署）', exact: true }).click()
  await page.getByTestId('prepare-storage').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  // The modal overlay intercepts pointer events on the hero (correct modal
  // behaviour); force-click still exercises the toggle handlers to prove that
  // even a fired toggle cannot disturb the dialog or send mutations.
  await page.locator('header.hero').getByTestId('theme-toggle').click({ force: true })
  await page.locator('header.hero').getByTestId('language-toggle').click({ force: true })
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(posts.filter(path => path === 'plans')).toHaveLength(1)
  expect(posts.filter(path => path !== 'plans' && path !== 'images')).toHaveLength(0)
})

async function fakeApi(page: Page, initial = fixture()) {
  const posts: string[] = []
  await page.route('**/demo-api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.split('/').at(-1)!
    if (request.method() !== 'GET' && path !== 'bootstrap') {
      posts.push(path)
      // Only the erase plan succeeds (so the confirmation dialog can open);
      // every other mutation fails loudly and is recorded for assertions.
      if (path === 'plans' && (request.postDataJSON() as { action?: string }).action === 'erase') {
        await route.fulfill({ json: { id: 'SYN-PLAN', action: 'erase', title: '完整磁碟擦除', nodeName: 'SYN-NODE', confirmation: 'ERASE SYN-NODE', expiresAt: new Date(Date.now() + 120000).toISOString(), destructive: true, effects: ['將寫入指定磁碟，沒有自動重試'], disks: initial.machine.disks } })
      } else {
        await route.fulfill({ status: 400, json: { error: 'theme-tests: unexpected mutation' } })
      }
      return
    }
    await route.fulfill({ json: path === 'bootstrap' ? { csrf: 'SYN-CSRF', state: initial } : initial })
  })
  return { posts }
}

function fixture(): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle'] as const
  const state: DemoState = {
    machine: { id: 'SYN-UUID', name: 'SYN-NODE', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1', managementIp: '192.0.2.10', mac: '02:00:00:00:00:01', bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 64, memoryGiB: 512, gpus: ['Synthetic GPU'], disks: [{ model: 'Synthetic SSD', serial: 'SYN-DISK', wwn: 'eui.synthetic', sizeBytes: 1e12, role: 'OS' }], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'redfish', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } },
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: 'RAID1 尚待實測' },
    stages: ids.map((id, i) => ({ id, title: names[i]!, buttonLabel: names[i]!, description: '合成測試步驟', reason: i < 3 ? '已完成' : '', destructive: ['erase', 'deploy', 'recycle'].includes(id), enabled: i === 3, status: i < 3 ? 'completed' : i === 3 ? 'ready' : 'pending' } as Stage)),
    jobs: [], evidence: [{ id: 'SYN-E', title: '過往測試', status: 'partial', observedAt: '2026-01-01T00:00:00Z', summary: '只代表過往結果', source: 'synthetic' }], quarantine: false, updatedAt: new Date().toISOString(),
    assets: [], catalog: { images: ['Rocky 純 OS', 'Rocky driver-ready', 'Ubuntu 純 OS', 'Ubuntu driver-ready'].map((name, i) => ({ id: `SYN-IMG-${i}`, name, distro: i < 2 ? 'rocky' : 'ubuntu', variant: i % 2 ? 'driver-ready' : '純 OS', architecture: 'x86_64', sha512: String(i).repeat(128), virtualSizeBytes: 1e10, minDiskGiB: 0, approvalSource: '合成白名單', architectureSource: '合成架構紀錄' })), checkedAt: new Date().toISOString(), error: null, notice: '合成指定白名單' },
  }
  state.machine.disks.push({ model: 'Synthetic SSD 2', serial: 'SYN-DISK-2', wwn: 'eui.synthetic2', sizeBytes: 1e12, role: '部署排除' })
  state.catalog.images = state.catalog.images.map((image, i) => ({ ...image, raidImageReady: true, rootfsUuid: `55000000-0000-4000-8000-00000000000${i}` }))
  state.assets = [{ machine: structuredClone(state.machine), readOnly: false, note: '資產已登錄' }, { machine: { ...structuredClone(state.machine), id: 'SYN-OLD', name: 'SYN-RETIRED', cpu: 'Secondary CPU', managementIp: '192.0.2.29', bmcUrl: '', cpuThreads: null, memoryGiB: null, gpus: [], raidSummary: '2 × SATA RAID1；4 × U.2 RAID5（目標配置）' }, readOnly: true, note: '資產已登錄' }]
  return state
}
