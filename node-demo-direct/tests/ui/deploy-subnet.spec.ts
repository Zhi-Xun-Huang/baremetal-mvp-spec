import { test, expect, type Page } from '@playwright/test'
import type { ActionId, DemoState, Stage } from '../../contracts/demo-api'
import type {
  DeploySubnetPoolsApplyResponse,
  DeploySubnetPoolsPreviewResponse,
  DeploySubnetResponse,
} from '../../ui/client'

// Optional installed browser channel for offline environments without a bundled Chromium cache.
test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

const NODE_A_ID = '11111111-1111-4111-8111-111111111111'
const NODE_B_ID = '22222222-2222-4222-8222-222222222222'

interface RecordedReq {
  method: string
  path: string
  csrf: string | null
  body: unknown
}

function baseDemoState(): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machine = {
    id: NODE_A_ID,
    name: 'SYN-GPU-01',
    vendor: 'Synthetic',
    model: 'HGX-H100',
    serial: 'SER-01',
    managementIp: '10.20.0.10',
    mac: '02:00:00:00:00:01',
    bmcUrl: 'https://192.0.2.101',
    cpu: 'Synthetic CPU',
    cpuThreads: 64,
    memoryGiB: 512,
    gpus: ['NVIDIA H100 80GB HBM3'],
    disks: [{ model: 'SSD', serial: 'DISK-1', wwn: 'eui.1', sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'available',
    powerState: 'power off',
    lastError: null,
    raidInterface: 'redfish',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    machine,
    connection: { connected: true, checkedAt: '2026-11-19T03:00:00Z', error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '單碟部署' },
    stages: ids.map((id, i) => ({
      id,
      title: names[i]!,
      buttonLabel: names[i]!,
      description: '合成步驟',
      reason: i < 5 ? '已完成' : '',
      destructive: ['erase', 'deploy', 'recycle'].includes(id),
      enabled: i === 5,
      status: i < 5 ? 'completed' : i === 5 ? 'ready' : 'pending',
    } as Stage)),
    configDrive: { id: 'baseline', sha256: 'a'.repeat(64), editable: true },
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: '2026-11-19T03:00:00Z',
    assets: [{ machine, readOnly: false, note: '資產已登錄' }],
    catalog: { images: [], checkedAt: '2026-11-19T03:00:00Z', error: null, notice: '' },
    fleetEnabled: true,
    fleetBlockers: [],
  }
}

function subnetFixture(): DeploySubnetResponse {
  return {
    subnet: {
      id: 'subnet-deploy-01',
      name: 'deploy-net-v4',
      cidr: '10.20.0.0/24',
      gatewayIp: '10.20.0.1',
      dnsNameservers: ['10.20.0.53', '8.8.8.8'],
      ipVersion: 4,
      allocationPools: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.150' },
      ],
    },
    poolsDigest: 'digest-v1-aaaa',
    usage: { poolSize: 92, used: 23, free: 69 },
    machines: [
      {
        nodeUuid: NODE_A_ID,
        nodeName: 'SYN-GPU-01',
        deployIp: '10.20.0.10',
        bmcAddress: 'https://192.0.2.101',
        deployIpInPool: true,
      },
      {
        nodeUuid: NODE_B_ID,
        nodeName: 'SYN-GPU-02',
        deployIp: '10.20.0.88',
        bmcAddress: 'https://192.0.2.102',
        deployIpInPool: false,
      },
    ],
    ports: [
      {
        ip: '10.20.0.100',
        portId: 'port-100',
        deviceOwner: 'compute:nova',
        deviceId: 'dev-100',
        name: 'vm-port',
        status: 'ACTIVE',
        machine: null,
        inPool: true,
      },
      {
        ip: '10.20.0.2',
        portId: 'port-2',
        deviceOwner: 'network:dhcp',
        deviceId: 'dev-2',
        name: 'dhcp-port',
        status: 'ACTIVE',
        machine: null,
        inPool: false,
      },
      {
        ip: '10.20.0.88',
        portId: 'port-88',
        deviceOwner: 'baremetal:none',
        deviceId: NODE_B_ID,
        name: 'gpu02-port',
        status: 'DOWN',
        machine: { nodeUuid: NODE_B_ID, nodeName: 'SYN-GPU-02' },
        inPool: false,
      },
      {
        ip: '10.20.0.10',
        portId: 'port-10',
        deviceOwner: 'baremetal:none',
        deviceId: NODE_A_ID,
        name: 'gpu01-port',
        status: 'ACTIVE',
        machine: { nodeUuid: NODE_A_ID, nodeName: 'SYN-GPU-01' },
        inPool: true,
      },
    ],
  }
}

async function setupApi(page: Page, initialSubnet = subnetFixture()) {
  await page.addInitScript(() => {
    try { sessionStorage.setItem('aidc-demo-tab', 'flow') } catch { /* ignore */ }
  })
  const requests: RecordedReq[] = []
  const control = {
    demo: baseDemoState(),
    subnet: structuredClone(initialSubnet),
    subnetDelay: null as null | Promise<void>,
    subnetError: null as null | { status: number; body: Record<string, unknown> },
    previewHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
    applyHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
  }

  await page.route('**/demo-api/**', async route => {
    const req = route.request()
    const method = req.method()
    const path = new URL(req.url()).pathname.replace(/^\/demo-api\//, '')
    const csrf = req.headers()['x-demo-csrf'] ?? null
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return {} } })() : null
    requests.push({ method, path, csrf, body })

    if (path === 'bootstrap') {
      await route.fulfill({ status: 200, json: { csrf: 'SYN-CSRF-NET', state: control.demo } })
      return
    }
    if (path === 'network/deploy-subnet') {
      if (control.subnetDelay) await control.subnetDelay
      if (control.subnetError) {
        await route.fulfill({ status: control.subnetError.status, json: control.subnetError.body })
        return
      }
      await route.fulfill({ status: 200, json: control.subnet })
      return
    }
    if (path === 'network/deploy-subnet/pools/preview') {
      if (control.previewHandler) {
        const res = control.previewHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      const pools = (body as { pools: Array<{ start: string; end: string }> }).pools
      const res: DeploySubnetPoolsPreviewResponse = {
        ok: true,
        errors: [],
        warnings: [],
        before: control.subnet.subnet.allocationPools,
        after: pools,
        usage: { poolSize: 120, used: 23, free: 97 },
      }
      await route.fulfill({ status: 200, json: res })
      return
    }
    if (path === 'network/deploy-subnet/pools') {
      if (control.applyHandler) {
        const res = control.applyHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      const pools = (body as { pools: Array<{ start: string; end: string }> }).pools
      const before = control.subnet.subnet.allocationPools
      control.subnet = {
        ...control.subnet,
        subnet: { ...control.subnet.subnet, allocationPools: pools },
        poolsDigest: 'digest-v2-bbbb',
        usage: { poolSize: 120, used: 23, free: 97 },
      }
      const res: DeploySubnetPoolsApplyResponse = {
        ok: true,
        errors: [],
        warnings: [],
        before,
        after: pools,
        usage: control.subnet.usage,
        poolsDigest: control.subnet.poolsDigest,
      }
      await route.fulfill({ status: 200, json: res })
      return
    }
    await route.fulfill({ status: 200, json: control.demo })
  })

  return { requests, control }
}

test('sidebar places Deploy Network after Images, renders summary, both tables, out-of-pool highlight, and numeric IP sort', async ({ page }) => {
  await setupApi(page)
  await page.goto('/')

  // Verify tab ordering inside the 資產與映像 group: 映像 -> 部署網路 -> 機器入庫資訊.
  const assetGroup = page.locator('.sidebar-group').filter({ hasText: '資產與映像' })
  const tabIds = await assetGroup.locator('[role="tab"]').evaluateAll(els =>
    els.map(el => el.getAttribute('data-testid')),
  )
  expect(tabIds).toEqual(['tab-images', 'tab-network', 'tab-asset'])
  await expect(page.getByTestId('tab-network')).toContainText('部署網路')

  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('machine-card')).toBeHidden()
  await expect(page.getByTestId('deploy-subnet-summary')).toBeVisible()

  // Summary fields.
  await expect(page.getByTestId('subnet-name')).toHaveText('deploy-net-v4')
  await expect(page.getByTestId('subnet-cidr')).toHaveText('10.20.0.0/24')
  await expect(page.getByTestId('subnet-gateway')).toHaveText('10.20.0.1')
  await expect(page.getByTestId('subnet-dns')).toHaveText('10.20.0.53, 8.8.8.8')
  await expect(page.getByTestId('subnet-pool-0')).toHaveText('10.20.0.10 – 10.20.0.50')
  await expect(page.getByTestId('subnet-pool-1')).toHaveText('10.20.0.100 – 10.20.0.150')
  await expect(page.getByTestId('subnet-usage')).toContainText('已用 23 / 92（可用 69）')
  await expect(page.getByTestId('subnet-usage-bar')).toBeVisible()

  // Table 1: Demo machines, including yellow out-of-pool badge & row class.
  const machineRows = page.getByTestId('deploy-subnet-machines-table').locator('tbody tr')
  await expect(machineRows).toHaveCount(2)
  await expect(machineRows.nth(0)).toContainText('SYN-GPU-01')
  await expect(machineRows.nth(0)).toContainText('10.20.0.10')
  await expect(machineRows.nth(0)).toContainText('https://192.0.2.101')
  await expect(machineRows.nth(0).getByTestId('machine-in-pool-yes')).toHaveText('範圍內')
  await expect(machineRows.nth(1)).toContainText('SYN-GPU-02')
  await expect(machineRows.nth(1)).toContainText('10.20.0.88')
  await expect(machineRows.nth(1)).toContainText('https://192.0.2.102')
  await expect(machineRows.nth(1).getByTestId('machine-in-pool-no')).toHaveText('範圍外')
  await expect(machineRows.nth(1)).toHaveClass(/subnet-row-out-of-pool/)

  // Table 2: Used IPs sorted numerically ascending by default (.2, .10, .88, .100).
  const portsTable = page.getByTestId('deploy-subnet-ports-table')
  const ipTextsAsc = await portsTable.locator('[data-testid="port-ip-cell"]').allInnerTexts()
  expect(ipTextsAsc).toEqual(['10.20.0.2', '10.20.0.10', '10.20.0.88', '10.20.0.100'])

  const ownerTextsAsc = await portsTable.locator('[data-testid="port-owner-cell"]').allInnerTexts()
  expect(ownerTextsAsc).toEqual(['其他（network:dhcp）', 'SYN-GPU-01', 'SYN-GPU-02', '其他（compute:nova）'])

  // Out-of-pool ports marked yellow.
  await expect(portsTable.locator('tbody tr').nth(0).getByTestId('port-in-pool-no')).toHaveText('範圍外')
  await expect(portsTable.locator('tbody tr').nth(1).getByTestId('port-in-pool-yes')).toHaveText('範圍內')

  // Clicking IP sort header reverses to descending (.100, .88, .10, .2).
  await portsTable.locator('thead th').first().click()
  const ipTextsDesc = await portsTable.locator('[data-testid="port-ip-cell"]').allInnerTexts()
  expect(ipTextsDesc).toEqual(['10.20.0.100', '10.20.0.88', '10.20.0.10', '10.20.0.2'])
})

test('loading state, load error alert, and refresh button recover cleanly', async ({ page }) => {
  const { control } = await setupApi(page)
  let releaseLoad!: () => void
  control.subnetDelay = new Promise<void>(resolve => { releaseLoad = resolve })
  control.subnetError = { status: 503, body: { error: 'Neutron 暫時無回應' } }

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('deploy-subnet-loading')).toBeVisible()
  await expect(page.getByTestId('deploy-subnet-edit-open')).toBeDisabled()

  releaseLoad()
  control.subnetDelay = null
  await expect(page.getByTestId('deploy-subnet-error')).toBeVisible()
  await expect(page.getByTestId('deploy-subnet-error')).toContainText('Neutron 暫時無回應')

  control.subnetError = null
  await page.getByTestId('deploy-subnet-refresh').click()
  await expect(page.getByTestId('deploy-subnet-error')).toHaveCount(0)
  await expect(page.getByTestId('subnet-name')).toHaveText('deploy-net-v4')
  await expect(page.getByTestId('deploy-subnet-edit-open')).toBeEnabled()
})

test('edit dialog supports multi-segment add/delete, live format check, preview errors blocking submit, and confirmed apply + reload', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-name')).toBeVisible()

  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await expect(dialog).toBeVisible()

  // Existing two segments prefilled.
  await expect(dialog.getByTestId('pool-start-0')).toHaveValue('10.20.0.10')
  await expect(dialog.getByTestId('pool-end-1')).toHaveValue('10.20.0.150')

  // Add a third segment -> empty triggers live validation and disables Preview.
  await dialog.getByTestId('pool-add').click()
  await expect(dialog.getByTestId('pool-row-error-2')).toContainText('請填寫起始 IP')
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeDisabled()

  // Invalid IP format.
  await dialog.getByTestId('pool-start-2').fill('10.20.0.999')
  await dialog.getByTestId('pool-end-2').fill('10.20.0.210')
  await expect(dialog.getByTestId('pool-row-error-2')).toContainText('起始 IP 格式不正確')
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeDisabled()

  // Reversed range (start > end).
  await dialog.getByTestId('pool-start-2').fill('10.20.0.220')
  await dialog.getByTestId('pool-end-2').fill('10.20.0.200')
  await expect(dialog.getByTestId('pool-row-error-2')).toContainText('起始 IP 不可大於結束 IP')
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeDisabled()

  // Delete the third segment -> valid again.
  await dialog.getByTestId('pool-remove-2').click()
  await expect(dialog.getByTestId('pool-row-2')).toHaveCount(0)
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeEnabled()

  // Preview returns errors (red, with IPs) and warnings (yellow) -> Submit MUST remain disabled.
  control.previewHandler = () => ({
    status: 200,
    json: {
      ok: false,
      errors: [{ code: 'GATEWAY_IN_POOL', message: '分配範圍不可包含閘道 IP', ips: ['10.20.0.1'] }],
      warnings: [{ code: 'USED_IP_OUTSIDE_POOL', message: '部分已使用 IP 不在新範圍內', ips: ['10.20.0.88'] }],
      before: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.150' },
      ],
      after: [
        { start: '10.20.0.1', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.200' },
      ],
      usage: { poolSize: 151, used: 23, free: 128 },
    } satisfies DeploySubnetPoolsPreviewResponse,
  })
  await dialog.getByTestId('pool-start-0').fill('10.20.0.1')
  await dialog.getByTestId('pool-end-1').fill('10.20.0.200')
  await dialog.getByTestId('deploy-subnet-preview').click()

  await expect(dialog.getByTestId('preview-before')).toContainText('10.20.0.10 – 10.20.0.50')
  await expect(dialog.getByTestId('preview-after')).toContainText('10.20.0.1 – 10.20.0.50')
  await expect(dialog.getByTestId('preview-after')).toContainText('10.20.0.100 – 10.20.0.200')
  await expect(dialog.getByTestId('preview-usage')).toContainText('已用 23 / 151（可用 128）')
  await expect(dialog.getByTestId('preview-errors')).toContainText('分配範圍不可包含閘道 IP')
  await expect(dialog.getByTestId('preview-errors')).toContainText('10.20.0.1')
  await expect(dialog.getByTestId('preview-warnings')).toContainText('部分已使用 IP 不在新範圍內')
  await expect(dialog.getByTestId('preview-warnings')).toContainText('10.20.0.88')
  await expect(dialog.getByTestId('deploy-subnet-confirm-checkbox')).toHaveCount(0)
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeDisabled()

  // Fix start IP -> preview invalidates immediately, then re-preview succeeds with warning only.
  await dialog.getByTestId('pool-start-0').fill('10.20.0.10')
  await expect(dialog.getByTestId('deploy-subnet-preview-result')).toHaveCount(0)

  control.previewHandler = body => ({
    status: 200,
    json: {
      ok: true,
      errors: [],
      warnings: [{ code: 'USED_IP_OUTSIDE_POOL', message: '部分已使用 IP 不在新範圍內', ips: ['10.20.0.88'] }],
      before: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.150' },
      ],
      after: body.pools as Array<{ start: string; end: string }>,
      usage: { poolSize: 142, used: 23, free: 119 },
    } satisfies DeploySubnetPoolsPreviewResponse,
  })
  await dialog.getByTestId('deploy-subnet-preview').click()

  await expect(dialog.getByTestId('preview-errors')).toHaveCount(0)
  await expect(dialog.getByTestId('preview-warnings')).toContainText('10.20.0.88')
  await expect(dialog.getByTestId('deploy-subnet-confirm-checkbox')).toContainText(
    '我了解這會改變之後部署可分配的 IP，已在使用的 IP 不受影響',
  )
  // Submit disabled until confirmation checkbox is ticked.
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeDisabled()
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeEnabled()

  const subnetLoadsBeforeApply = requests.filter(r => r.path === 'network/deploy-subnet').length
  await dialog.getByTestId('deploy-subnet-submit').click()

  await expect(dialog).toBeHidden()
  const applyCall = requests.find(r => r.method === 'POST' && r.path === 'network/deploy-subnet/pools')
  expect(applyCall).toBeDefined()
  expect(applyCall!.csrf).toBe('SYN-CSRF-NET')
  expect(applyCall!.body).toEqual({
    pools: [
      { start: '10.20.0.10', end: '10.20.0.50' },
      { start: '10.20.0.100', end: '10.20.0.200' },
    ],
    expectedPoolsDigest: 'digest-v1-aaaa',
    confirmed: true,
  })

  // Reloaded subnet data reflects the updated pools.
  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(subnetLoadsBeforeApply)
  await expect(page.getByTestId('subnet-pool-1')).toHaveText('10.20.0.100 – 10.20.0.200')
})

test('digest mismatch on apply displays stale conflict message and reload button refreshes fresh state', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  control.applyHandler = () => ({
    status: 409,
    json: { code: 'POOLS_DIGEST_MISMATCH', error: 'expectedPoolsDigest does not match current allocation pools' },
  })

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-name')).toBeVisible()

  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-submit').click()

  await expect(dialog.getByTestId('deploy-subnet-dialog-error')).toContainText('範圍已被其他人修改，請重新載入')
  await expect(dialog.getByTestId('deploy-subnet-stale-reload')).toBeVisible()

  // Clicking Reload updates subnet data from server.
  control.subnet = {
    ...control.subnet,
    poolsDigest: 'digest-v9-fresh',
    subnet: { ...control.subnet.subnet, allocationPools: [{ start: '10.20.0.20', end: '10.20.0.90' }] },
  }
  const loadsBefore = requests.filter(r => r.path === 'network/deploy-subnet').length
  await dialog.getByTestId('deploy-subnet-stale-reload').click()

  await expect(dialog).toBeHidden()
  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(loadsBefore)
  await expect(page.getByTestId('subnet-pool-0')).toHaveText('10.20.0.20 – 10.20.0.90')
})

test('a business rejection at apply (409 with structured errors) lists the IPs and blocks submit', async ({ page }) => {
  // Review T137: apply used to drop the structured errors and show only a generic message.
  const { control } = await setupApi(page)
  control.applyHandler = body => ({
    status: 409,
    json: {
      ok: false,
      errors: [{ code: 'POOL_EXCLUDES_ALLOCATED', message: '新範圍會排除已使用的 IP：10.20.0.41（SYN-NODE-A）', ips: ['10.20.0.41'] }],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: (body as { pools: Array<{ start: string; end: string }> }).pools,
      usage: control.subnet.usage,
    },
  })
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-name')).toBeVisible()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-submit').click()
  await expect(dialog.getByTestId('preview-errors')).toContainText('10.20.0.41')
  await expect(dialog.getByTestId('preview-errors')).toContainText('SYN-NODE-A')
  await expect(dialog).toBeVisible()
})

test('English locale, dark mode, and 390px mobile layout stay clean without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { control } = await setupApi(page)
  control.previewHandler = body => ({
    status: 200,
    json: {
      ok: true,
      errors: [],
      warnings: [{ code: 'USED_IP_OUTSIDE_POOL', message: 'Existing IP outside new pool', ips: ['10.20.0.88'] }],
      before: control.subnet.subnet.allocationPools,
      after: body.pools as Array<{ start: string; end: string }>,
      usage: { poolSize: 92, used: 23, free: 69 },
    } satisfies DeploySubnetPoolsPreviewResponse,
  })
  control.applyHandler = () => ({
    status: 409,
    json: { code: 'POOLS_DIGEST_MISMATCH', error: 'digest mismatch' },
  })

  await page.goto('/')
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveClass(/dark/)

  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('deploy-subnet-summary')).toBeVisible()

  const panelText = (await page.getByTestId('deploy-subnet-panel').innerText()).trim()
  expect(panelText).not.toMatch(/[\u4e00-\u9fff]/)
  expect(panelText).toContain('Deploy Network')
  expect(panelText).toContain('Out of pool')
  expect(panelText).toContain('Other (network:dhcp)')

  // Dark surface check & no page-level horizontal overflow at 390px.
  const cardBg = await page.getByTestId('deploy-subnet-summary-card').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(cardBg).not.toBe('rgb(255, 255, 255)')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  // Open edit dialog, run preview, trigger digest mismatch -> verify English & 390px fit.
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()
  await expect(dialog.getByTestId('deploy-subnet-confirm-checkbox')).toBeVisible()
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-submit').click()
  await expect(dialog.getByTestId('deploy-subnet-dialog-error')).toContainText('Allocation pools were modified by someone else; please reload.')

  const dialogText = (await dialog.innerText()).trim()
  expect(dialogText).not.toMatch(/[\u4e00-\u9fff]/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
