import { test, expect, type Page, type Route } from '@playwright/test'
import type { ActionId, DemoState, Stage } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const readPath = 'openstack-endpoint'
const previewPath = 'openstack-endpoint/preview'
const han = /\p{Script=Han}/u

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const now = () => new Date().toISOString()

function baseDemoState(): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machine = {
    id: NODE_ID, name: 'SYN-GPU-01', vendor: 'Synthetic', model: 'HGX-H100', serial: 'SER-01',
    managementIp: '10.20.0.10', mac: '02:00:00:00:00:01', bmcUrl: 'https://192.0.2.101',
    cpu: 'Synthetic CPU', cpuThreads: 64, memoryGiB: 512, gpus: [],
    disks: [{ model: 'SSD', serial: 'DISK-1', wwn: 'eui.1', sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'available', powerState: 'power off', lastError: null, raidInterface: 'redfish',
    disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    machine,
    connection: { connected: true, checkedAt: '2026-12-02T03:00:00Z', error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '單碟部署' },
    stages: ids.map((id, i) => ({
      id, title: names[i]!, buttonLabel: names[i]!, description: '合成步驟', reason: '',
      destructive: false, enabled: false, status: 'pending',
    } as Stage)),
    jobs: [], evidence: [], quarantine: false, updatedAt: '2026-12-02T03:00:00Z',
    assets: [{ machine, readOnly: false, note: '' }],
    catalog: { images: [], checkedAt: '2026-12-02T03:00:00Z', error: null, notice: '' },
    fleetEnabled: true, fleetBlockers: [],
  }
}

function endpointView(overrides: Record<string, unknown> = {}) {
  return {
    authUrl: 'http://192.168.2.24:5000/v3',
    host: '192.168.2.24',
    scheme: 'http',
    port: '5000',
    path: '/v3',
    kinds: {
      daily: { inherits: true, host: '192.168.2.24' },
      network: { inherits: true, host: '192.168.2.24' },
      onboard: { inherits: true, host: '192.168.2.24' },
    },
    catalog: [
      { service: 'identity', interface: 'internal', url: 'http://192.168.2.24:5000/v3' },
      { service: 'baremetal', interface: 'internal', url: 'http://192.168.2.24:6385' },
      { service: 'network', interface: 'internal', url: 'http://192.168.2.24:9696' },
      { service: 'image', interface: 'internal', url: 'http://192.168.2.24:9292' },
    ],
    previous: null,
    canEdit: true,
    reason: null,
    ...overrides,
  }
}

const newHost = '192.168.2.30'
const afterAuthUrl = `http://${newHost}:5000/v3`

function previewOk(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    before: { authUrl: 'http://192.168.2.24:5000/v3' },
    after: { authUrl: afterAuthUrl },
    catalog: endpointView().catalog,
    plan: {
      id: '00000000-0000-4000-8000-000000000001',
      digest: 'd'.repeat(64),
      confirmation: `ENDPOINT ${newHost}`,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    },
    ...overrides,
  }
}

interface RecordedReq { method: string; path: string; csrf: string | null; body: unknown }

async function setup(page: Page, view = endpointView()) {
  const requests: RecordedReq[] = []
  const control = {
    demo: baseDemoState(),
    view: structuredClone(view) as ReturnType<typeof endpointView>,
    previewResponse: null as null | { status: number; json: unknown },
    applyStatus: 200 as number,
    restoreStatus: 200 as number,
  }
  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const method = req.method()
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return {} } })() : null
    const csrf = req.headers()['x-demo-csrf'] ?? null
    requests.push({ method, path, csrf, body })
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF-OS', state: control.demo } })
    if (path === 'state' || path === 'images') return route.fulfill({ json: control.demo })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: [], defaultTemplate: '' } })
    if (path === readPath) return route.fulfill({ json: control.view })
    if (path === previewPath) {
      if (control.previewResponse) return route.fulfill({ status: control.previewResponse.status, json: control.previewResponse.json })
      return route.fulfill({ json: previewOk() })
    }
    if (path === readPath && method === 'POST') return route.fulfill({ status: control.applyStatus, json: {} })
    if (path === 'openstack-endpoint/restore') return route.fulfill({ status: control.restoreStatus, json: {} })
    return route.fulfill({ json: {} })
  })
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  return {
    requests,
    control,
    by: (suffix: string) => page.getByTestId('os-endpoint-' + suffix),
  }
}

test('T197 card shows authUrl, per-kind inheritance, catalog with mismatch marks, previous host', async ({ page }) => {
  const { by } = await setup(page, endpointView({
    kinds: {
      daily: { inherits: true, host: '192.168.2.24' },
      network: { inherits: false, host: '192.168.2.99' },
      onboard: { inherits: true, host: '192.168.2.24' },
    },
    catalog: [
      { service: 'identity', interface: 'internal', url: 'http://192.168.2.24:5000/v3' },
      { service: 'baremetal', interface: 'internal', url: 'http://192.168.2.77:6385' },
    ],
    previous: { host: '192.168.2.10', changedAt: '2026-12-01T08:00:00Z', operator: 'operator-a' },
  }))

  await expect(by('auth-url')).toHaveText('http://192.168.2.24:5000/v3')
  await expect(by('host')).toHaveText('192.168.2.24')
  // Per-kind rows: inherited vs own address.
  await expect(by('kind-daily')).toContainText('沿用頂層')
  await expect(by('kind-network')).toContainText('有自己的位址')
  await expect(by('kind-network')).toContainText('192.168.2.99')
  // Catalog mismatch mark only on the baremetal row.
  await expect(by('catalog-0')).not.toContainText('主機與 Keystone 不一致')
  await expect(by('catalog-1')).toContainText('主機與 Keystone 不一致')
  // Previous change record.
  await expect(by('previous')).toContainText('2026-12-01T08:00:00Z')
  await expect(by('previous')).toContainText('operator-a')
  await expect(by('previous')).toContainText('192.168.2.10')
  // Editable: no readonly alert, edit button enabled.
  await expect(by('readonly')).toHaveCount(0)
  await expect(by('edit-open')).toBeEnabled()
  // A previous address on an editable card offers restore (T197 task book item 3).
  await expect(by('restore-open')).toContainText('192.168.2.10')
})

test('T197 canEdit=false shows the reason and disables editing', async ({ page }) => {
  const { by } = await setup(page, endpointView({
    canEdit: false,
    reason: 'network 憑證有獨立的 auth_url，需人工處理',
  }))
  await expect(by('readonly')).toContainText('network 憑證有獨立的 auth_url，需人工處理')
  await expect(by('edit-open')).toBeDisabled()
  await expect(by('restore-open')).toHaveCount(0)
})

test('T197 preview failure shows Chinese explanations for the fixed ENDPOINT_* codes', async ({ page }) => {
  const { requests, control, by } = await setup(page)
  await by('edit-open').click()
  const dialog = page.getByTestId('os-endpoint-edit-dialog')
  await by('host-input').fill(newHost)
  control.previewResponse = {
    status: 200,
    json: {
      ok: false,
      errors: [
        { code: 'ENDPOINT_AUTH_FAILED', message: 'ENDPOINT_AUTH_FAILED', kind: 'network' },
        { code: 'ENDPOINT_CATALOG_MISMATCH', message: 'ENDPOINT_CATALOG_MISMATCH', services: ['image', 'network'] },
        { code: 'ENDPOINT_API_UNREACHABLE', message: 'ENDPOINT_API_UNREACHABLE' },
        { code: 'ENDPOINT_VIP_IN_POOL', message: 'ENDPOINT_VIP_IN_POOL' },
        { code: 'ENDPOINT_VIP_IN_USE', message: 'ENDPOINT_VIP_IN_USE' },
      ],
      warnings: [],
      before: { authUrl: 'http://192.168.2.24:5000/v3' },
      after: { authUrl: afterAuthUrl },
      catalog: [],
      plan: null,
    },
  }
  await by('preview').click()
  const errors = page.getByTestId('os-endpoint-preview-errors')
  for (const code of ['ENDPOINT_AUTH_FAILED', 'ENDPOINT_CATALOG_MISMATCH', 'ENDPOINT_API_UNREACHABLE', 'ENDPOINT_VIP_IN_POOL', 'ENDPOINT_VIP_IN_USE']) {
    await expect(errors).toContainText(code)
  }
  await expect(errors).toContainText('以新位址建立憑證 session 失敗')
  await expect(errors).toContainText('憑證：network')
  await expect(errors).toContainText('服務：image, network')
  await expect(errors).toContainText('無法從新位址讀取 Ironic 或 Neutron')
  await expect(errors).toContainText('新主機落在部署子網的分配範圍內')
  await expect(errors).toContainText('新主機已被某個 Neutron port 使用')
  await expect(by('submit')).toBeDisabled()
  expect(requests.filter(r => r.path === previewPath)).toHaveLength(1)

  // Host validation errors render inline without a preview call.
  control.previewResponse = null
  await by('host-input').fill('127.0.0.1')
  await expect(page.getByTestId('os-endpoint-host-error')).toContainText('loopback')
  await by('host-input').fill('192.168.2.24')
  await expect(page.getByTestId('os-endpoint-host-error')).toContainText('與目前相同')
  await by('host-input').fill('not a host!')
  await expect(page.getByTestId('os-endpoint-host-error')).toContainText('主機格式不符')
})

test('T197 preview success gates submit on countdown, consent and exact confirm code; payload exact', async ({ page }) => {
  const { requests, by } = await setup(page)
  await by('edit-open').click()
  await by('host-input').fill(newHost)
  await by('preview').click()

  await expect(by('preview-result')).toBeVisible()
  await expect(by('preview-after')).toContainText(afterAuthUrl)
  await expect(by('countdown')).toContainText(/剩餘 \d+ 秒到期/)
  await expect(by('consent')).toContainText('我已用 kolla 完成 VIP 變更，並確認目前沒有進行中的工作')

  const submit = by('submit')
  await expect(submit).toBeDisabled()
  // Consent alone is not enough.
  await by('consent').click()
  await expect(submit).toBeDisabled()
  // Wrong code is not enough.
  await by('confirm-code').fill('ENDPOINT 192.168.2.1')
  await expect(submit).toBeDisabled()
  await by('confirm-code').fill(`ENDPOINT ${newHost}`)
  await expect(submit).toBeEnabled()

  // Double click sends once (dialog closes after success; the queued second
  // DOM click lands on the already-submitting state and is ignored).
  await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click() })
  const applyCalls = requests.filter(r => r.path === readPath && r.method === 'POST')
  await expect.poll(() => requests.filter(r => r.path === readPath && r.method === 'POST').length).toBe(1)
  expect(applyCalls[0]!.csrf).toBe('SYN-CSRF-OS')
  expect(applyCalls[0]!.body).toEqual({
    planId: '00000000-0000-4000-8000-000000000001',
    digest: 'd'.repeat(64),
    confirmation: `ENDPOINT ${newHost}`,
  })

  // After apply the card reloads with the new view.
  await expect(page.getByTestId('os-endpoint-edit-dialog')).toBeHidden()
})

test('T197 expired plan blocks submit and invalid consent/code paths stay blocked', async ({ page }) => {
  const { requests, control, by } = await setup(page)
  control.previewResponse = {
    status: 200,
    json: previewOk({ plan: {
      id: '00000000-0000-4000-8000-000000000001',
      digest: 'd'.repeat(64),
      confirmation: `ENDPOINT ${newHost}`,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    } }),
  }
  await by('edit-open').click()
  await by('host-input').fill(newHost)
  await by('preview').click()
  await expect(by('expired-alert')).toBeVisible()
  // Expired plan: consent and code inputs are disabled, submit stays blocked.
  await expect(by('consent')).toBeDisabled()
  await expect(by('confirm-code')).toBeDisabled()
  await expect(by('submit')).toBeDisabled()
  expect(requests.filter(r => r.path === readPath && r.method === 'POST')).toHaveLength(0)
})

test('T197 restore flow sends the exact RESTORE confirmation and reloads', async ({ page }) => {
  const { requests, control, by } = await setup(page, endpointView({
    previous: { host: '192.168.2.10', changedAt: '2026-12-01T08:00:00Z', operator: 'operator-a' },
  }))
  await expect(by('restore-open')).toBeEnabled()
  await by('restore-open').click()
  const dialog = page.getByTestId('os-endpoint-restore-dialog')
  await expect(dialog).toBeVisible()

  const submit = by('restore-submit')
  await expect(submit).toBeDisabled()
  await by('restore-consent').click()
  await expect(submit).toBeDisabled()
  await by('restore-confirm-code').fill('RESTORE 192.168.2.99')
  await expect(submit).toBeDisabled()
  await by('restore-confirm-code').fill('RESTORE 192.168.2.10')
  await expect(submit).toBeEnabled()

  control.restoreStatus = 409
  await submit.click()
  await expect(page.getByTestId('os-endpoint-restore-error')).toBeVisible()
  await expect(submit).toBeDisabled()

  control.restoreStatus = 200
  await by('restore-consent').click()
  await by('restore-confirm-code').fill('RESTORE 192.168.2.10')
  await submit.click()
  await expect(dialog).toBeHidden()
  const restoreCalls = requests.filter(r => r.path === 'openstack-endpoint/restore')
  expect(restoreCalls[0]!.body).toEqual({ confirmation: 'RESTORE 192.168.2.10' })
})

test('T197 English mode shows no Chinese and 390px fits without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { by } = await setup(page, endpointView({
    kinds: {
      daily: { inherits: true, host: '192.168.2.24' },
      network: { inherits: false, host: '192.168.2.99' },
      onboard: { inherits: true, host: '192.168.2.24' },
    },
    catalog: [
      { service: 'identity', interface: 'internal', url: 'http://192.168.2.24:5000/v3' },
      { service: 'baremetal', interface: 'internal', url: 'http://192.168.2.77:6385' },
    ],
    previous: { host: '192.168.2.10', changedAt: '2026-12-01T08:00:00Z', operator: 'operator-a' },
  }))
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  await expect(by('card')).toBeVisible()
  await expect(by('auth-url')).toContainText('http://192.168.2.24:5000/v3')
  await expect(by('kind-network')).toContainText('Has its own address')
  await expect(by('catalog-1')).toContainText('Host differs from Keystone')
  await expect(by('previous')).toContainText('Previous host:')

  const cardText = (await by('card').innerText()).trim()
  expect(cardText).not.toMatch(han)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  // Edit dialog in English: preview → consent flow, no Chinese.
  await by('edit-open').click()
  await by('host-input').fill(newHost)
  await by('preview').click()
  await expect(by('preview-result')).toBeVisible()
  await by('consent').click()
  await by('confirm-code').fill(`ENDPOINT ${newHost}`)
  const dialogText = (await page.getByTestId('os-endpoint-edit-dialog').innerText()).trim()
  expect(dialogText).not.toMatch(han)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await page.getByTestId('os-endpoint-cancel').click()
  await expect(page.getByTestId('os-endpoint-edit-dialog')).toBeHidden()

  // Restore dialog in English.
  await by('restore-open').click()
  const restoreText = (await page.getByTestId('os-endpoint-restore-dialog').innerText()).trim()
  expect(restoreText).not.toMatch(han)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
