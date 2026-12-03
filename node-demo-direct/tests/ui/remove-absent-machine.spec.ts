import { test, expect, type Page } from '@playwright/test'
import type { DemoState, Stage } from '../../contracts/demo-api'

// All identities and addresses below are synthetic.
const A = '10000000-0000-4000-8000-0000000000a1'
const B = '10000000-0000-4000-8000-0000000000b2'
const PLAN_ID = '30000000-0000-4000-8000-000000000003'

function machine(id: string, name: string): DemoState['machine'] {
  return {
    id, name, vendor: 'Synthetic', model: 'SYN', serial: 'SYN-' + name, managementIp: '192.168.100.10', mac: '02:00:00:00:00:11',
    bmcUrl: '', cpu: 'SYN CPU', cpuThreads: 8, memoryGiB: 64, gpus: [], disks: [], provisionState: 'active', powerState: 'power on',
    lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
}
function fixture(viewed: string, withB = true): DemoState {
  const assets = [machine(A, 'SYN-ALIVE'), ...(withB ? [machine(B, 'SYN-GONE')] : [])]
  return {
    fleetEnabled: true,
    onboardingStatus: { pendingOperations: [], oldRemovalPending: null },
    machine: assets.find(m => m.id === viewed) ?? assets[0]!,
    assets: assets.map(m => ({ machine: m, readOnly: false, note: '' })),
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '' },
    stages: [{ id: 'enroll', title: '入庫建檔', buttonLabel: '入庫建檔', description: '合成', reason: '', destructive: false, enabled: false, status: 'completed' } as Stage],
    jobs: [], evidence: [], catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
    quarantine: false, updatedAt: new Date().toISOString(),
  }
}

async function fakeApi(page: Page, opts: { absent: boolean }) {
  const requests: Array<{ path: string; node?: string; body: unknown }> = []
  const control = { removed: false }
  await page.route('**/demo-api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice('/demo-api'.length)
    const body = request.method() === 'POST' ? request.postDataJSON() ?? {} : {}
    const node = request.headers()['x-demo-node']
    requests.push({ path, node, body })
    let data: unknown
    if (path === '/bootstrap') data = { csrf: 'synthetic-csrf', state: fixture(control.removed ? A : B, !control.removed) }
    else if (path === '/state' || path === '/images') data = fixture(control.removed ? A : (node ?? B), !control.removed)
    else if (path === '/onboarding/machine/prepare') data = {
      id: PLAN_ID, nodeUuid: B, nodeName: 'SYN-GONE', confirmation: '刪除機器 ' + B, alreadyAbsent: opts.absent,
      expiresAt: new Date(Date.now() + 120000).toISOString(),
    }
    else if (path === '/onboarding/machine/execute') { control.removed = true; data = { deleted: true, nodeUuid: B } }
    else { await route.fulfill({ json: {} }); return }
    await route.fulfill({ json: data })
  })
  return { requests, control }
}

test('a machine already deleted from Ironic is archived after confirmation, sending only prepare and execute', async ({ page }) => {
  const { requests } = await fakeApi(page, { absent: true })
  await page.goto('/')
  await page.getByTestId('tab-asset').click()
  await page.getByTestId('remove-absent-machine').click()
  const box = page.locator('.el-message-box')
  await expect(box).toContainText('Ironic 已查無 SYN-GONE')
  await expect(box).toContainText('不會對 OpenStack 送出任何寫入')
  await box.getByRole('button', { name: '移除機器紀錄' }).click()
  await expect(page.locator('.el-message--success')).toContainText('已移除 SYN-GONE 的機器紀錄')
  const removal = requests.filter(r => r.path.startsWith('/onboarding/machine'))
  expect(removal.map(r => r.path)).toEqual(['/onboarding/machine/prepare', '/onboarding/machine/execute'])
  expect(removal[0]!.body).toEqual({})
  expect(removal[1]!.body).toEqual({ planId: PLAN_ID, confirmation: '刪除機器 ' + B })
})

test('a machine that still exists in Ironic is never executed from this button', async ({ page }) => {
  const { requests } = await fakeApi(page, { absent: false })
  await page.goto('/')
  await page.getByTestId('tab-asset').click()
  await page.getByTestId('remove-absent-machine').click()
  await expect(page.locator('.el-message--info')).toContainText('請改用第 9 步')
  await expect(page.locator('.el-message-box')).toHaveCount(0)
  expect(requests.filter(r => r.path === '/onboarding/machine/execute')).toHaveLength(0)
})

test('cancelling the confirmation sends no execute', async ({ page }) => {
  const { requests } = await fakeApi(page, { absent: true })
  await page.goto('/')
  await page.getByTestId('tab-asset').click()
  await page.getByTestId('remove-absent-machine').click()
  await page.locator('.el-message-box').getByRole('button', { name: '取消' }).click()
  expect(requests.filter(r => r.path === '/onboarding/machine/execute')).toHaveLength(0)
})

test('English mode shows no Chinese on the button and confirmation', async ({ page }) => {
  await fakeApi(page, { absent: true })
  await page.addInitScript(() => { try { localStorage.setItem('aidc-ui-locale', 'en') } catch { /* ignore */ } })
  await page.goto('/')
  await page.getByTestId('tab-asset').click()
  const btn = page.getByTestId('remove-absent-machine')
  await expect(btn).not.toHaveText(/[一-鿿]/)
  await btn.click()
  await expect(page.locator('.el-message-box')).not.toContainText(/[一-鿿]/)
})
