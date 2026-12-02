import { test, expect, type Page } from '@playwright/test'
import type { ActionId, DemoState, Stage } from '../../contracts/demo-api'
import type {
  DeploySubnetPoolsApplyResponse,
  DeploySubnetPoolsPreviewResponse,
  DeploySubnetPortDeleteResponse,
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
      // T188: not pinned by default; system ports sit at the old DHCP-assigned
      // addresses inside the pool. systemPorts/systemPinned/operatorPools are
      // optional fields the panel degrades gracefully without.
      operatorPools: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.152' },
      ],
      systemPorts: [
        { role: 'dhcp', portId: 'port-dhcp', ip: '10.20.0.100', expectedIp: '10.20.0.151', pinned: false },
        { role: 'metadata', portId: 'port-meta', ip: null, expectedIp: '10.20.0.152', pinned: false },
      ],
      systemPinned: false,
    },
    poolsDigest: 'digest-v1-aaaa',
    usage: { poolSize: 92, used: 23, free: 69 },
    configDrive: {
      gateway: '10.20.0.1',
      dns: ['10.20.0.53', '8.8.8.8'],
      netmask: '255.255.255.0',
      source: 'database',
    },
    warnings: [],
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
        deletable: true,
        deleteBlockReason: null,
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
        deletable: false,
        deleteBlockReason: '系統保留（DHCP）不可刪除',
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
        deletable: false,
        deleteBlockReason: '目前指派給 Demo 機器 SYN-GPU-02',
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
        deletable: false,
        deleteBlockReason: '目前指派給 Demo 機器 SYN-GPU-01',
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
    deletePortHandler: null as null | ((portId: string, body: Record<string, unknown>) => { status: number; json: unknown }),
    pinPreviewHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
    pinHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
    subnetsPreviewHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
    subnetsCreateHandler: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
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
      const reqBody = body as { pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
      const res: DeploySubnetPoolsPreviewResponse = {
        ok: true,
        errors: [],
        warnings: [],
        before: {
          pools: control.subnet.subnet.allocationPools,
          gatewayIp: control.subnet.subnet.gatewayIp,
          dnsNameservers: control.subnet.subnet.dnsNameservers,
        },
        after: {
          pools: reqBody.pools,
          gatewayIp: 'gatewayIp' in reqBody ? (reqBody.gatewayIp ?? null) : control.subnet.subnet.gatewayIp,
          dnsNameservers: 'dnsNameservers' in reqBody ? (reqBody.dnsNameservers ?? []) : control.subnet.subnet.dnsNameservers,
        },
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
      const reqBody = body as { pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
      const before = {
        pools: control.subnet.subnet.allocationPools,
        gatewayIp: control.subnet.subnet.gatewayIp,
        dnsNameservers: control.subnet.subnet.dnsNameservers,
      }
      const nextGateway = 'gatewayIp' in reqBody ? (reqBody.gatewayIp ?? null) : control.subnet.subnet.gatewayIp
      const nextDns = 'dnsNameservers' in reqBody ? (reqBody.dnsNameservers ?? []) : control.subnet.subnet.dnsNameservers
      control.subnet = {
        ...control.subnet,
        subnet: {
          ...control.subnet.subnet,
          allocationPools: reqBody.pools,
          gatewayIp: nextGateway,
          dnsNameservers: nextDns,
        },
        configDrive: control.subnet.configDrive
          ? { ...control.subnet.configDrive, gateway: nextGateway, dns: nextDns, source: 'database' }
          : null,
        poolsDigest: 'digest-v2-bbbb',
        usage: { poolSize: 120, used: 23, free: 97 },
      }
      const res: DeploySubnetPoolsApplyResponse = {
        ok: true,
        errors: [],
        warnings: [],
        before,
        after: { pools: reqBody.pools, gatewayIp: nextGateway, dnsNameservers: nextDns },
        usage: control.subnet.usage,
        poolsDigest: control.subnet.poolsDigest,
      }
      await route.fulfill({ status: 200, json: res })
      return
    }
    const delMatch = /^network\/deploy-subnet\/ports\/([^/]+)\/delete$/.exec(path)
    if (delMatch) {
      const portId = decodeURIComponent(delMatch[1]!)
      if (control.deletePortHandler) {
        const res = control.deletePortHandler(portId, body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      control.subnet = {
        ...control.subnet,
        ports: control.subnet.ports.filter(p => p.portId !== portId),
        usage: {
          ...control.subnet.usage,
          used: Math.max(0, control.subnet.usage.used - 1),
          free: control.subnet.usage.free + 1,
        },
      }
      const res: DeploySubnetPortDeleteResponse = { ok: true, errors: [], warnings: [] }
      await route.fulfill({ status: 200, json: res })
      return
    }
    if (path === 'network/deploy-subnet/subnets/preview' || path === 'network/deploy-subnet/subnets') {
      const isCreateWrite = path === 'network/deploy-subnet/subnets'
      if (control.subnetsPreviewHandler && !isCreateWrite) {
        const res = control.subnetsPreviewHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      if (control.subnetsCreateHandler && isCreateWrite) {
        const res = control.subnetsCreateHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      const reqBody = body as { name: string; cidr: string; pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
      const write = path === 'network/deploy-subnet/subnets'
      const res = {
        ok: true,
        errors: [],
        warnings: [],
        subnet: {
          id: write ? 'subnet-new-40' : '',
          name: reqBody.name,
          cidr: reqBody.cidr,
          gatewayIp: reqBody.gatewayIp ?? null,
          dnsNameservers: reqBody.dnsNameservers ?? [],
          ipVersion: 4,
          allocationPools: reqBody.pools,
          isPrimary: false,
        },
        netmask: '255.255.255.0',
        usage: { poolSize: 49, used: 0, free: 49 },
        ...(write ? { poolsDigest: 'digest-new-40' } : {}),
      }
      await route.fulfill({ status: write ? 201 : 200, json: res })
      return
    }
    if (path === 'network/deploy-subnet/pins/preview') {
      if (control.pinPreviewHandler) {
        const res = control.pinPreviewHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      // Default synthetic pin preview: operator ranges = current allocation pools
      // with the last two addresses reserved for the system ports.
      const pools = control.subnet.subnet.allocationPools.map(p => ({ ...p }))
      const last = pools[pools.length - 1]!
      const dhcpIp = last.end.replace(/(\d+)$/, m => String(Number(m) - 1))
      const res = {
        ok: true,
        errors: [],
        warnings: [],
        before: { pools: control.subnet.subnet.allocationPools },
        after: { pools: [...pools.slice(0, -1), { ...last, end: dhcpIp }] },
        afterOperatorPools: pools,
        systemIps: { dhcp: dhcpIp, metadata: last.end },
        usage: { poolSize: 118, used: 23, free: 95 },
      }
      await route.fulfill({ status: 200, json: res })
      return
    }
    if (path === 'network/deploy-subnet/pins') {
      if (control.pinHandler) {
        const res = control.pinHandler(body as Record<string, unknown>)
        await route.fulfill({ status: res.status, json: res.json })
        return
      }
      const pools = control.subnet.subnet.allocationPools.map(p => ({ ...p }))
      const last = pools[pools.length - 1]!
      const dhcpIp = last.end.replace(/(\d+)$/, m => String(Number(m) - 1))
      const neutronPools = [...pools.slice(0, -1), { ...last, end: dhcpIp }]
      control.subnet = {
        ...control.subnet,
        subnet: {
          ...control.subnet.subnet,
          allocationPools: neutronPools,
          operatorPools: pools,
          systemPorts: [
            { role: 'dhcp', portId: 'port-dhcp', ip: dhcpIp, expectedIp: dhcpIp, pinned: true },
            { role: 'metadata', portId: 'port-meta', ip: last.end, expectedIp: last.end, pinned: true },
          ],
          systemPinned: true,
        },
        poolsDigest: 'digest-pinned-cccc',
        usage: { poolSize: 118, used: 23, free: 95 },
      }
      const res = {
        ok: true,
        errors: [],
        warnings: [],
        before: { pools: [...neutronPools] },
        after: { pools: [...neutronPools] },
        afterOperatorPools: pools,
        systemIps: { dhcp: dhcpIp, metadata: last.end },
        usage: { poolSize: 118, used: 23, free: 95 },
        poolsDigest: 'digest-pinned-cccc',
      }
      await route.fulfill({ status: 200, json: res })
      return
    }
    await route.fulfill({ status: 200, json: control.demo })
  })

  return { requests, control }
}

test('sidebar places Deploy Network after Images, renders summary, ConfigDrive source, both tables, out-of-pool highlight, and numeric IP sort', async ({ page }) => {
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
  await expect(page.getByTestId('deploy-subnet-edit-open')).toHaveText('修改部署網路')

  // Summary fields + ConfigDrive source (matched -> no mismatch warnings).
  await expect(page.getByTestId('subnet-name')).toHaveText('deploy-net-v4')
  await expect(page.getByTestId('subnet-cidr')).toHaveText('10.20.0.0/24')
  await expect(page.getByTestId('subnet-gateway')).toHaveText('10.20.0.1')
  await expect(page.getByTestId('subnet-gateway-configdrive')).toContainText('ConfigDrive 使用：10.20.0.1（來源：資料庫）')
  await expect(page.getByTestId('subnet-dns')).toHaveText('10.20.0.53, 8.8.8.8')
  await expect(page.getByTestId('subnet-dns-configdrive')).toContainText('ConfigDrive 使用：10.20.0.53, 8.8.8.8（來源：資料庫）')
  await expect(page.getByTestId('deploy-subnet-warnings')).toHaveCount(0)
  await expect(page.getByTestId('subnet-gateway-mismatch')).toHaveCount(0)
  await expect(page.getByTestId('subnet-dns-mismatch')).toHaveCount(0)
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
  // T189: network:dhcp owners render as 系統使用（…） instead of 其他（…）.
  expect(ownerTextsAsc).toEqual(['系統使用（network:dhcp）', 'SYN-GPU-01', 'SYN-GPU-02', '其他（compute:nova）'])

  // Out-of-pool ports marked yellow.
  await expect(portsTable.locator('tbody tr').nth(0).getByTestId('port-in-pool-no')).toHaveText('範圍外')
  await expect(portsTable.locator('tbody tr').nth(1).getByTestId('port-in-pool-yes')).toHaveText('範圍內')

  // Clicking IP sort header reverses to descending (.100, .88, .10, .2).
  await portsTable.locator('thead th').first().click()
  const ipTextsDesc = await portsTable.locator('[data-testid="port-ip-cell"]').allInnerTexts()
  expect(ipTextsDesc).toEqual(['10.20.0.100', '10.20.0.88', '10.20.0.10', '10.20.0.2'])
})

test('summary displays ConfigDrive environment source and yellow mismatch warnings when differing from Neutron', async ({ page }) => {
  const mismatched = subnetFixture()
  mismatched.configDrive = {
    gateway: '10.20.0.254',
    dns: ['1.1.1.1'],
    netmask: '255.255.255.0',
    source: 'environment',
  }
  mismatched.warnings = [
    { code: 'CONFIGDRIVE_GATEWAY_MISMATCH', message: 'ConfigDrive 閘道與 Neutron 子網不一致' },
    { code: 'CONFIGDRIVE_DNS_MISMATCH', message: 'ConfigDrive DNS 與 Neutron 子網不一致' },
  ]
  const { control } = await setupApi(page, mismatched)
  await page.goto('/')
  await page.getByTestId('tab-network').click()

  await expect(page.getByTestId('deploy-subnet-warnings')).toBeVisible()
  await expect(page.getByTestId('deploy-subnet-warnings')).toContainText('ConfigDrive 閘道與 Neutron 子網不一致')
  await expect(page.getByTestId('deploy-subnet-warnings')).toContainText('ConfigDrive DNS 與 Neutron 子網不一致')
  await expect(page.getByTestId('subnet-gateway-configdrive')).toContainText('ConfigDrive 使用：10.20.0.254（來源：環境變數）')
  await expect(page.getByTestId('subnet-gateway-mismatch')).toHaveText('與子網不一致')
  await expect(page.getByTestId('subnet-dns-configdrive')).toContainText('ConfigDrive 使用：1.1.1.1（來源：環境變數）')
  await expect(page.getByTestId('subnet-dns-mismatch')).toHaveText('與子網不一致')

  // After aligning with database source and refreshing, warnings clear.
  control.subnet = subnetFixture()
  await page.getByTestId('deploy-subnet-refresh').click()
  await expect(page.getByTestId('deploy-subnet-warnings')).toHaveCount(0)
  await expect(page.getByTestId('subnet-gateway-configdrive')).toContainText('來源：資料庫')
  await expect(page.getByTestId('subnet-gateway-mismatch')).toHaveCount(0)
  await expect(page.getByTestId('subnet-dns-mismatch')).toHaveCount(0)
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

test('edit dialog supports multi-segment add/delete, array-shape preview, preview errors blocking submit, omits unchanged gateway/DNS, and applies + reloads', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-name')).toBeVisible()

  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.el-dialog__title')).toHaveText('修改部署網路')

  // Existing two segments prefilled from the operator ranges (T189: the editor
  // starts from operatorPools, whose highest segment ends .152).
  await expect(dialog.getByTestId('pool-start-0')).toHaveValue('10.20.0.10')
  await expect(dialog.getByTestId('pool-end-1')).toHaveValue('10.20.0.152')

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

  // Preview returns legacy array shape before/after + errors (red, with IPs) and warnings (yellow) -> Submit MUST remain disabled.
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
  await expect(dialog.getByTestId('preview-before-gateway')).toHaveCount(0)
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
    '我了解這會改變之後部署使用的網路設定，已部署的機器不會自動更新',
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
  // Unchanged gatewayIp and dnsNameservers must NOT be included in the request body.
  expect(applyCall!.body).toEqual({
    pools: [
      { start: '10.20.0.10', end: '10.20.0.50' },
      { start: '10.20.0.100', end: '10.20.0.200' },
    ],
    expectedPoolsDigest: 'digest-v1-aaaa',
    confirmed: true,
  })
  expect(Object.keys(applyCall!.body as Record<string, unknown>)).not.toContain('gatewayIp')
  expect(Object.keys(applyCall!.body as Record<string, unknown>)).not.toContain('dnsNameservers')

  // Reloaded subnet data reflects the updated pools.
  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(subnetLoadsBeforeApply)
  await expect(page.getByTestId('subnet-pool-1')).toHaveText('10.20.0.100 – 10.20.0.200')
})

test('gateway and DNS editing validates formats (max 3 DNS), sends only changed fields, renders object-shape before/after and gateway warnings', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  control.previewHandler = body => {
    const req = body as { pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
    const warnings = 'gatewayIp' in req
      ? [{ code: 'GATEWAY_CHANGED', message: '修改閘道會影響新部署機器的預設路由，請確認新閘道已就緒' }]
      : []
    return {
      status: 200,
      json: {
        ok: true,
        errors: [],
        warnings,
        before: {
          pools: control.subnet.subnet.allocationPools,
          gatewayIp: control.subnet.subnet.gatewayIp,
          dnsNameservers: control.subnet.subnet.dnsNameservers,
        },
        after: {
          pools: req.pools,
          gatewayIp: 'gatewayIp' in req ? (req.gatewayIp ?? null) : control.subnet.subnet.gatewayIp,
          dnsNameservers: 'dnsNameservers' in req ? (req.dnsNameservers ?? []) : control.subnet.subnet.dnsNameservers,
        },
        usage: control.subnet.usage,
      } satisfies DeploySubnetPoolsPreviewResponse,
    }
  }

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-name')).toBeVisible()

  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await expect(dialog.getByTestId('subnet-gateway-input')).toHaveValue('10.20.0.1')
  await expect(dialog.getByTestId('dns-input-0')).toHaveValue('10.20.0.53')
  await expect(dialog.getByTestId('dns-input-1')).toHaveValue('8.8.8.8')

  // Live gateway validation.
  await dialog.getByTestId('subnet-gateway-input').fill('999.0.0.1')
  await expect(dialog.getByTestId('subnet-gateway-error')).toContainText('閘道 IP 格式不正確')
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeDisabled()

  // Live DNS validation + max 3 limit.
  await dialog.getByTestId('subnet-gateway-input').fill('10.20.0.254')
  await dialog.getByTestId('dns-add').click()
  await expect(dialog.getByTestId('dns-add')).toBeDisabled()
  await expect(dialog.getByTestId('dns-row-error-2')).toContainText('請填寫 DNS IP')
  await dialog.getByTestId('dns-input-2').fill('8.8.8.8')
  await expect(dialog.getByTestId('dns-row-error-2')).toContainText('DNS IP 重複')
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeDisabled()

  // Remove the 3rd DNS so DNS returns to unchanged ['10.20.0.53', '8.8.8.8']; only gateway is changed!
  await dialog.getByTestId('dns-remove-2').click()
  await expect(dialog.getByTestId('dns-add')).toBeEnabled()
  await expect(dialog.getByTestId('deploy-subnet-preview')).toBeEnabled()

  await dialog.getByTestId('deploy-subnet-preview').click()

  const firstPreview = requests.filter(r => r.path === 'network/deploy-subnet/pools/preview').at(-1)!
  // T189: untouched pool rows now carry the operator ranges (highest end .152).
  expect(firstPreview.body).toEqual({
    pools: control.subnet.subnet.operatorPools,
    gatewayIp: '10.20.0.254',
    expectedPoolsDigest: 'digest-v1-aaaa',
    confirmed: true,
  })
  expect(Object.keys(firstPreview.body as Record<string, unknown>)).not.toContain('dnsNameservers')

  // Object-shape before/after renders pools, gateway, DNS and gateway warning.
  await expect(dialog.getByTestId('preview-before-gateway')).toContainText('10.20.0.1')
  await expect(dialog.getByTestId('preview-after-gateway')).toContainText('10.20.0.254')
  await expect(dialog.getByTestId('preview-before-dns')).toContainText('10.20.0.53, 8.8.8.8')
  await expect(dialog.getByTestId('preview-after-dns')).toContainText('10.20.0.53, 8.8.8.8')
  await expect(dialog.getByTestId('preview-warnings')).toContainText('修改閘道會影響新部署機器的預設路由')

  // Now also edit DNS and submit -> sends both gatewayIp and dnsNameservers.
  await dialog.getByTestId('dns-input-1').fill('1.1.1.1')
  await expect(dialog.getByTestId('deploy-subnet-preview-result')).toHaveCount(0)
  await dialog.getByTestId('deploy-subnet-preview').click()
  await expect(dialog.getByTestId('preview-after-dns')).toContainText('10.20.0.53, 1.1.1.1')
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-submit').click()

  await expect(dialog).toBeHidden()
  const applyCall = requests.find(r => r.path === 'network/deploy-subnet/pools')!
  // T189: pool rows carry the operator ranges.
  expect(applyCall.body).toEqual({
    pools: control.subnet.subnet.operatorPools,
    gatewayIp: '10.20.0.254',
    dnsNameservers: ['10.20.0.53', '1.1.1.1'],
    expectedPoolsDigest: 'digest-v1-aaaa',
    confirmed: true,
  })
  await expect(page.getByTestId('subnet-gateway')).toHaveText('10.20.0.254')
  await expect(page.getByTestId('subnet-dns')).toHaveText('10.20.0.53, 1.1.1.1')

  // Reopen dialog and change ONLY DNS -> gatewayIp must be omitted.
  // Also test array before/after paired with beforeSettings/afterSettings (backend compat).
  control.previewHandler = body => {
    const req = body as { pools: Array<{ start: string; end: string }>; dnsNameservers?: string[] }
    return {
      status: 200,
      json: {
        ok: true,
        errors: [],
        warnings: [],
        before: control.subnet.subnet.allocationPools,
        after: req.pools,
        beforeSettings: {
          gatewayIp: control.subnet.subnet.gatewayIp,
          dnsNameservers: control.subnet.subnet.dnsNameservers,
        },
        afterSettings: {
          gatewayIp: control.subnet.subnet.gatewayIp,
          dnsNameservers: req.dnsNameservers ?? control.subnet.subnet.dnsNameservers,
        },
        usage: control.subnet.usage,
      } satisfies DeploySubnetPoolsPreviewResponse,
    }
  }
  await page.getByTestId('deploy-subnet-edit-open').click()
  await dialog.getByTestId('dns-remove-1').click()
  await dialog.getByTestId('deploy-subnet-preview').click()
  const dnsOnlyPreview = requests.filter(r => r.path === 'network/deploy-subnet/pools/preview').at(-1)!
  // T189: the reopened editor starts from operatorPools again.
  expect(dnsOnlyPreview.body).toEqual({
    pools: control.subnet.subnet.operatorPools,
    dnsNameservers: ['10.20.0.53'],
    expectedPoolsDigest: 'digest-v2-bbbb',
    confirmed: true,
  })
  expect(Object.keys(dnsOnlyPreview.body as Record<string, unknown>)).not.toContain('gatewayIp')
  await expect(dialog.getByTestId('preview-before-dns')).toContainText('10.20.0.53, 1.1.1.1')
  await expect(dialog.getByTestId('preview-after-dns')).toContainText('10.20.0.53')
  await expect(dialog.getByTestId('preview-after-dns')).not.toContainText('1.1.1.1')
})

test('stale port deletion shows delete button only when deletable, displays block reasons, requires secondary confirmation, handles errors, and reloads on success', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('deploy-subnet-ports-table')).toBeVisible()

  // Delete button appears ONLY for port-100 (deletable: true).
  await expect(page.getByTestId('port-delete-port-100')).toBeVisible()
  await expect(page.getByTestId('port-delete-port-100')).toHaveClass(/el-button--danger/)
  await expect(page.getByTestId('port-delete-port-2')).toHaveCount(0)
  await expect(page.getByTestId('port-delete-port-88')).toHaveCount(0)
  await expect(page.getByTestId('port-delete-port-10')).toHaveCount(0)

  // Non-deletable ports expose deleteBlockReason when expanded.
  const blockDetails = page.getByTestId('port-block-reason-port-2')
  await expect(blockDetails).toBeVisible()
  await blockDetails.locator('summary').click()
  await expect(blockDetails).toContainText('系統保留（DHCP）不可刪除')

  // Click delete on port-100 -> secondary confirmation dialog displays IP, port ID, and mandatory checkbox.
  await page.getByTestId('port-delete-port-100').click()
  const delDialog = page.getByTestId('port-delete-dialog')
  await expect(delDialog).toBeVisible()
  await expect(delDialog.getByTestId('port-delete-ip')).toHaveText('10.20.0.100')
  await expect(delDialog.getByTestId('port-delete-id')).toHaveText('port-100')
  await expect(delDialog.getByTestId('port-delete-confirm-checkbox')).toContainText('我了解此 port 將從 Neutron 刪除')
  await expect(delDialog.getByTestId('port-delete-submit')).toBeDisabled()

  // Failure (409 structured error with IP and business reason) stays in dialog and displays reason + IP.
  control.deletePortHandler = () => ({
    status: 409,
    json: {
      ok: false,
      errors: [{ code: 'PORT_IN_USE', message: '此 Port 目前已重新指派，不可刪除', ips: ['10.20.0.100'] }],
      warnings: [],
    },
  })
  await delDialog.getByTestId('port-delete-confirm-checkbox').click()
  await expect(delDialog.getByTestId('port-delete-submit')).toBeEnabled()
  await delDialog.getByTestId('port-delete-submit').click()

  await expect(delDialog).toBeVisible()
  await expect(delDialog.getByTestId('port-delete-error')).toContainText('此 Port 目前已重新指派，不可刪除')
  await expect(delDialog.getByTestId('port-delete-error')).toContainText('10.20.0.100')
  // Checkbox resets after failure so operator must re-confirm.
  await expect(delDialog.getByTestId('port-delete-submit')).toBeDisabled()

  // Success deletes port with exact body { expectedIp, confirmed: true } and reloads subnet.
  control.deletePortHandler = null
  const loadsBeforeDelete = requests.filter(r => r.path === 'network/deploy-subnet').length
  await delDialog.getByTestId('port-delete-confirm-checkbox').click()
  await delDialog.getByTestId('port-delete-submit').click()

  await expect(delDialog).toBeHidden()
  const deleteCalls = requests.filter(r => r.method === 'POST' && r.path === 'network/deploy-subnet/ports/port-100/delete')
  expect(deleteCalls).toHaveLength(2)
  expect(deleteCalls[1]!.csrf).toBe('SYN-CSRF-NET')
  expect(deleteCalls[1]!.body).toEqual({ expectedIp: '10.20.0.100', confirmed: true })

  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(loadsBeforeDelete)
  await expect(page.getByTestId('port-delete-port-100')).toHaveCount(0)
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

test('English locale, dark mode, and 390px mobile layout stay clean across summary, edit dialog, and port delete dialog', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const fixture = subnetFixture()
  fixture.configDrive = {
    gateway: '10.20.0.254',
    dns: ['1.1.1.1'],
    netmask: '255.255.255.0',
    source: 'environment',
  }
  fixture.warnings = [{ code: 'CONFIGDRIVE_MISMATCH', message: 'ConfigDrive differs from Neutron subnet' }]
  fixture.ports = fixture.ports.map(p => (p.deletable ? p : { ...p, deleteBlockReason: 'Assigned to active service' }))

  const { control } = await setupApi(page, fixture)
  control.previewHandler = body => {
    const req = body as { pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
    return {
      status: 200,
      json: {
        ok: true,
        errors: [],
        warnings: [{ code: 'USED_IP_OUTSIDE_POOL', message: 'Existing IP outside new pool', ips: ['10.20.0.88'] }],
        before: {
          pools: control.subnet.subnet.allocationPools,
          gatewayIp: control.subnet.subnet.gatewayIp,
          dnsNameservers: control.subnet.subnet.dnsNameservers,
        },
        after: {
          pools: req.pools,
          gatewayIp: 'gatewayIp' in req ? (req.gatewayIp ?? null) : control.subnet.subnet.gatewayIp,
          dnsNameservers: 'dnsNameservers' in req ? (req.dnsNameservers ?? []) : control.subnet.subnet.dnsNameservers,
        },
        usage: { poolSize: 92, used: 23, free: 69 },
      } satisfies DeploySubnetPoolsPreviewResponse,
    }
  }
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
  expect(panelText).toContain('Edit Deploy Network')
  expect(panelText).toContain('Source: Environment')
  expect(panelText).toContain('Differs from subnet')
  expect(panelText).toContain('Out of pool')
  // T189: network:dhcp owners render as System (…), not Other (…).
  expect(panelText).toContain('System (network:dhcp)')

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

  await dialog.getByTestId('deploy-subnet-cancel').click()
  await expect(dialog).toBeHidden()

  // Open port delete dialog -> verify English & 390px fit.
  await page.getByTestId('port-delete-port-100').click()
  const delDialog = page.getByTestId('port-delete-dialog')
  await expect(delDialog).toBeVisible()
  const delText = (await delDialog.innerText()).trim()
  expect(delText).not.toMatch(/[\u4e00-\u9fff]/)
  expect(delText).toContain('Delete Stale Port')
  expect(delText).toContain('I understand this port will be deleted from Neutron')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
/* ---------- T189: system-port pinning (DHCP / metadata) ---------- */

function pinnedFixture(): DeploySubnetResponse {
  const fixture = subnetFixture()
  fixture.subnet = {
    ...fixture.subnet,
    allocationPools: [
      { start: '10.20.0.10', end: '10.20.0.50' },
      { start: '10.20.0.100', end: '10.20.0.150' },
    ],
    operatorPools: [
      { start: '10.20.0.10', end: '10.20.0.50' },
      { start: '10.20.0.100', end: '10.20.0.152' },
    ],
    systemPorts: [
      { role: 'dhcp', portId: 'port-dhcp', ip: '10.20.0.151', expectedIp: '10.20.0.151', pinned: true },
      { role: 'metadata', portId: 'port-meta', ip: '10.20.0.152', expectedIp: '10.20.0.152', pinned: true },
    ],
    systemPinned: true,
  }
  fixture.ports = [
    ...fixture.ports,
    { ip: '10.20.0.151', portId: 'port-dhcp', deviceOwner: 'network:dhcp', deviceId: 'dev-dhcp', name: 'dhcp-port', status: 'ACTIVE', machine: null, inPool: false, deletable: false, deleteBlockReason: null },
    { ip: '10.20.0.152', portId: 'port-meta', deviceOwner: 'network:distributed', deviceId: 'ovnmeta-x', name: 'meta-port', status: 'ACTIVE', machine: null, inPool: false, deletable: false, deleteBlockReason: null },
  ]
  return fixture
}

test('T189 system ports section shows pinned and unpinned states with roles, current and expected IPs', async ({ page }) => {
  await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()

  // Unpinned fixture: DHCP holds an in-pool address (位置不符), metadata has none yet.
  await expect(page.getByTestId('subnet-system-ports')).toBeVisible()
  await expect(page.getByTestId('system-port-dhcp')).toContainText('DHCP')
  await expect(page.getByTestId('system-port-dhcp')).toContainText('10.20.0.100')
  await expect(page.getByTestId('system-port-dhcp')).toContainText('10.20.0.151')
  await expect(page.getByTestId('system-port-status-dhcp')).toHaveText('未固定（位置不符）')
  await expect(page.getByTestId('system-port-metadata')).toContainText('metadata')
  await expect(page.getByTestId('system-port-metadata')).toContainText('10.20.0.152')
  await expect(page.getByTestId('system-port-status-metadata')).toHaveText('未固定')
  await expect(page.getByTestId('deploy-subnet-pin-open')).toBeEnabled()
  await expect(page.getByTestId('system-ports-pinned')).toHaveCount(0)

  // Pinned fixture: both rows show 已固定 and the button disappears.
  await setupApi(page, pinnedFixture())
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('system-port-status-dhcp')).toHaveText('已固定')
  await expect(page.getByTestId('system-port-status-metadata')).toHaveText('已固定')
  await expect(page.getByTestId('system-ports-pinned')).toContainText('兩個系統 port 位址皆已固定')
  await expect(page.getByTestId('deploy-subnet-pin-open')).toHaveCount(0)

  // IP table marks system ports as 系統使用.
  const portsTable = page.getByTestId('deploy-subnet-ports-table')
  const ownerTexts = await portsTable.locator('[data-testid="port-owner-cell"]').allInnerTexts()
  expect(ownerTexts).toContain('系統使用（network:dhcp）')
  expect(ownerTexts).toContain('系統使用（network:distributed）')
})

test('T189 pools editor initializes from operatorPools and shows the reserved-address hint', async ({ page }) => {
  await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')

  // Initial values come from operatorPools (highest segment ends .152, not .150).
  await expect(dialog.getByTestId('pool-start-0')).toHaveValue('10.20.0.10')
  await expect(dialog.getByTestId('pool-end-1')).toHaveValue('10.20.0.152')

  // Live hint names both reserved addresses for the current input.
  const hint = dialog.getByTestId('pool-system-hint')
  await expect(hint).toContainText('最後兩個位址 10.20.0.151、10.20.0.152 將固定給 DHCP 與 metadata')
  await expect(hint).toContainText('不分配給機器')

  // Shrinking the last segment below 3 addresses drops the concrete hint.
  await dialog.getByTestId('pool-end-1').fill('10.20.0.101')
  await expect(dialog.getByTestId('pool-system-hint')).toHaveCount(0)
  await expect(dialog.getByTestId('pool-system-hint-empty')).toBeVisible()

  // Create dialog carries the same rule hint.
  await dialog.getByTestId('deploy-subnet-cancel').click()
  await page.getByTestId('deploy-subnet-create-open').click()
  await page.getByTestId('create-pool-start-0').fill('10.20.30.10')
  await page.getByTestId('create-pool-end-0').fill('10.20.30.50')
  await expect(page.getByTestId('create-pool-system-hint')).toContainText('最後兩個位址 10.20.30.49、10.20.30.50')
})

test('T189 preview shows operator ranges, Neutron pools, systemIps, and system error codes', async ({ page }) => {
  const { control } = await setupApi(page)
  control.previewHandler = () => ({
    status: 200,
    json: {
      ok: false,
      errors: [{ code: 'SYSTEM_IP_IN_USE', message: '保留位址已被其他 port 使用', ips: ['10.20.0.152'] }],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.150' },
      ],
      afterOperatorPools: [
        { start: '10.20.0.10', end: '10.20.0.50' },
        { start: '10.20.0.100', end: '10.20.0.152' },
      ],
      systemIps: { dhcp: '10.20.0.151', metadata: '10.20.0.152' },
      usage: { poolSize: 118, used: 23, free: 95 },
    },
  })
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()

  await expect(dialog.getByTestId('preview-after-operator-pools')).toContainText('10.20.0.100 – 10.20.0.152')
  await expect(dialog.getByTestId('preview-after-neutron-pools')).toContainText('10.20.0.100 – 10.20.0.150')
  await expect(dialog.getByTestId('preview-system-ips')).toContainText('DHCP：10.20.0.151')
  await expect(dialog.getByTestId('preview-system-ips')).toContainText('metadata：10.20.0.152')
  await expect(dialog.getByTestId('preview-errors')).toContainText('SYSTEM_IP_IN_USE')
  await expect(dialog.getByTestId('preview-errors')).toContainText('10.20.0.152')
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeDisabled()

  // The remaining system error codes render through the shared issue formatter.
  control.previewHandler = () => ({
    status: 200,
    json: {
      ok: false,
      errors: [
        { code: 'SYSTEM_RANGE_TOO_SMALL', message: '最高一段至少需要 3 個位址' },
        { code: 'SYSTEM_PORT_PIN_REJECTED', message: 'Neutron 拒絕更新系統 port（HTTP 403）' },
        { code: 'SYSTEM_PORT_PIN_UNCERTAIN', message: '系統 port 更新結果不明' },
        { code: 'SYSTEM_PORTS_NOT_READY', message: '系統 port 尚未就緒，請稍後再按固定' },
      ],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: control.subnet.subnet.allocationPools,
      systemIps: null,
      usage: { poolSize: 92, used: 23, free: 69 },
    },
  })
  await dialog.getByTestId('pool-end-1').fill('10.20.0.153')
  await dialog.getByTestId('deploy-subnet-preview').click()
  for (const code of ['SYSTEM_RANGE_TOO_SMALL', 'SYSTEM_PORT_PIN_REJECTED', 'SYSTEM_PORT_PIN_UNCERTAIN', 'SYSTEM_PORTS_NOT_READY']) {
    await expect(dialog.getByTestId('preview-errors')).toContainText(code)
  }
})

test('T189 pin flow: preview → confirm → exact payload → reload', async ({ page }) => {
  const { requests } = await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()

  await page.getByTestId('deploy-subnet-pin-open').click()
  const dialog = page.getByTestId('deploy-subnet-pin-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('deploy-subnet-pin-loading')).toHaveCount(0)
  await expect(dialog.getByTestId('pin-preview-before')).toContainText('10.20.0.100 – 10.20.0.150')
  await expect(dialog.getByTestId('pin-preview-after-operator-pools')).toContainText('10.20.0.100 – 10.20.0.150')
  await expect(dialog.getByTestId('pin-preview-after-neutron-pools')).toContainText('10.20.0.100 – 10.20.0.149')
  await expect(dialog.getByTestId('pin-preview-system-ips')).toContainText('DHCP：10.20.0.149')
  await expect(dialog.getByTestId('pin-preview-system-ips')).toContainText('metadata：10.20.0.150')

  // Submit disabled until confirmed.
  await expect(dialog.getByTestId('deploy-subnet-pin-submit')).toBeDisabled()
  await dialog.getByTestId('deploy-subnet-pin-confirm-checkbox').click()
  await expect(dialog.getByTestId('deploy-subnet-pin-submit')).toBeEnabled()

  const subnetLoadsBefore = requests.filter(r => r.path === 'network/deploy-subnet').length
  await dialog.getByTestId('deploy-subnet-pin-submit').click()

  await expect(dialog).toBeHidden()
  const previewCall = requests.find(r => r.path === 'network/deploy-subnet/pins/preview')
  expect(previewCall?.body).toEqual({ subnetId: 'subnet-deploy-01', expectedPoolsDigest: 'digest-v1-aaaa' })
  const pinCall = requests.find(r => r.path === 'network/deploy-subnet/pins')
  expect(pinCall?.method).toBe('POST')
  expect(pinCall?.csrf).toBe('SYN-CSRF-NET')
  expect(pinCall?.body).toEqual({ subnetId: 'subnet-deploy-01', expectedPoolsDigest: 'digest-v1-aaaa', confirmed: true })

  // Reloaded data shows the pinned pools and the pinned state.
  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(subnetLoadsBefore)
  await expect(page.getByTestId('subnet-pool-1')).toHaveText('10.20.0.100 – 10.20.0.149')
  await expect(page.getByTestId('system-ports-pinned')).toBeVisible()
})

test('T189 pin rejection shows structured errors and stays in dialog', async ({ page }) => {
  const { control } = await setupApi(page)
  control.pinHandler = () => ({
    status: 409,
    json: {
      ok: false,
      errors: [{ code: 'SYSTEM_PORT_PIN_REJECTED', message: 'Neutron 拒絕更新系統 port（HTTP 403）', ips: [] }],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: control.subnet.subnet.allocationPools,
      systemIps: { dhcp: '10.20.0.149', metadata: '10.20.0.150' },
      usage: control.subnet.usage,
    },
  })
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-pin-open').click()
  const dialog = page.getByTestId('deploy-subnet-pin-dialog')
  await expect(dialog.getByTestId('pin-preview-system-ips')).toBeVisible()
  await dialog.getByTestId('deploy-subnet-pin-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-pin-submit').click()

  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('pin-preview-errors')).toContainText('SYSTEM_PORT_PIN_REJECTED')
  await expect(dialog.getByTestId('pin-preview-errors')).toContainText('Neutron 拒絕更新系統 port')
  await expect(dialog.getByTestId('deploy-subnet-pin-submit')).toBeDisabled()
})

test('T189 create flow reloads with unpinned system ports and SYSTEM_PORTS_NOT_READY hint', async ({ page }) => {
  const { control } = await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-create-open').click()
  await page.getByTestId('create-subnet-name').fill('tenant-c-subnet')
  await page.getByTestId('create-subnet-cidr').fill('10.20.40.0/24')
  await page.getByTestId('create-pool-start-0').fill('10.20.40.10')
  await page.getByTestId('create-pool-end-0').fill('10.20.40.60')
  await page.getByTestId('create-subnet-preview').click()
  await expect(page.getByTestId('create-subnet-preview-result')).toBeVisible()
  await page.getByTestId('create-subnet-confirm-checkbox').click()
  await page.getByTestId('create-subnet-submit').click()
  await expect(page.getByTestId('deploy-subnet-create-dialog')).not.toBeVisible()

  // Created subnet reloads with unpinned system ports and SYSTEM_PORTS_NOT_READY
  // surfaced as a warning; the pin button is available for a later retry.
  control.subnet = {
    ...control.subnet,
    subnet: {
      ...control.subnet.subnet,
      id: 'subnet-new-40',
      name: 'tenant-c-subnet',
      cidr: '10.20.40.0/24',
      operatorPools: [{ start: '10.20.40.10', end: '10.20.40.60' }],
      systemPorts: [
        { role: 'dhcp', portId: 'port-new-dhcp', ip: null, expectedIp: '10.20.40.59', pinned: false },
        { role: 'metadata', portId: 'port-new-meta', ip: null, expectedIp: '10.20.40.60', pinned: false },
      ],
      systemPinned: false,
    },
    warnings: [{ code: 'SYSTEM_PORTS_NOT_READY', message: '系統 port 尚未就緒，請稍後再按固定' }],
  }
  await page.getByTestId('deploy-subnet-refresh').click()
  await expect(page.getByTestId('subnet-system-ports')).toContainText('未固定')
  await expect(page.getByTestId('deploy-subnet-warnings')).toContainText('SYSTEM_PORTS_NOT_READY')
  await expect(page.getByTestId('deploy-subnet-pin-open')).toBeEnabled()
})

test('T189 English mode shows system ports and pin dialog without Chinese; 390px dark fits', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupApi(page, pinnedFixture())
  await page.goto('/')
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-system-ports')).toBeVisible()
  await expect(page.getByTestId('system-port-status-dhcp')).toHaveText('Pinned')
  const ownerTexts = await page.getByTestId('deploy-subnet-ports-table').locator('[data-testid="port-owner-cell"]').allInnerTexts()
  expect(ownerTexts).toContain('System (network:dhcp)')

  const panelText = (await page.getByTestId('deploy-subnet-panel').innerText()).trim()
  expect(panelText).not.toMatch(/[一-鿿]/)
  expect(panelText).toContain('System ports (DHCP / metadata)')
  expect(panelText).toContain('Both system-port addresses are pinned')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  // Unpinned fixture: open the pin dialog in English, run preview, confirm flow.
  // Language and theme persist in localStorage across goto; no second toggle.
  await setupApi(page)
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByTestId('deploy-subnet-pin-open').click()
  const dialog = page.getByTestId('deploy-subnet-pin-dialog')
  await expect(dialog.getByTestId('pin-preview-system-ips')).toContainText('DHCP: 10.20.0.149')
  await expect(dialog.getByTestId('pin-preview-system-ips')).toContainText('metadata: 10.20.0.150')
  await expect(dialog.getByTestId('deploy-subnet-pin-confirm-checkbox')).toContainText('I understand the system-port addresses')
  await dialog.getByTestId('deploy-subnet-pin-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-pin-submit').click()
  await expect(dialog).toBeHidden()

  const dialogText = (await dialog.innerText()).trim()
  expect(dialogText).not.toMatch(/[一-鿿]/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

/* ---------- T197: controller VIP display and CONTROLLER_VIP_IN_POOL ---------- */

test('T197 controller VIP shows in subnet detail and CONTROLLER_VIP_IN_POOL gets its Chinese explanation', async ({ page }) => {
  const { control } = await setupApi(page)
  // Backend adds controllerVip to the read view; degrade gracefully when absent.
  control.subnet = {
    ...control.subnet,
    subnet: { ...control.subnet.subnet, controllerVip: '192.168.2.24' },
  } as DeploySubnetResponse

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await expect(page.getByTestId('subnet-controller-vip')).toContainText('控制節點 VIP：192.168.2.24')
  await expect(page.getByTestId('subnet-controller-vip')).toContainText('保留給 OpenStack 控制節點')

  // Pool-edit rejection shows the fixed Chinese explanation with the code.
  control.previewHandler = () => ({
    status: 200,
    json: {
      ok: false,
      errors: [{ code: 'CONTROLLER_VIP_IN_POOL', message: 'CONTROLLER_VIP_IN_POOL' }],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: control.subnet.subnet.allocationPools,
      usage: control.subnet.usage,
    },
  })
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()
  await expect(dialog.getByTestId('preview-errors')).toContainText('CONTROLLER_VIP_IN_POOL')
  await expect(dialog.getByTestId('preview-errors')).toContainText('控制節點 VIP：192.168.2.24')
  await expect(dialog.getByTestId('preview-errors')).toContainText('分配範圍不可包含控制節點 VIP')
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeDisabled()
})

/* ---------- T199: allow IPs outside the range (ack interface) ---------- */

function outsideRangePreviewBody(control: { subnet: DeploySubnetResponse }) {
  return {
    ok: true,
    errors: [],
    warnings: [{
      code: 'USED_IP_OUTSIDE_RANGE',
      message: '已使用位址將位於新分配範圍外：10.20.0.10（SYN-GPU-01）、10.20.0.88（SYN-GPU-02）',
      ips: ['10.20.0.10', '10.20.0.88'],
      machines: [
        { ip: '10.20.0.10', nodeName: 'SYN-GPU-01' },
        { ip: '10.20.0.88', nodeName: 'SYN-GPU-02' },
      ],
    }],
    before: control.subnet.subnet.allocationPools,
    after: control.subnet.subnet.allocationPools,
    requiresOutsideAck: true,
    usage: control.subnet.usage,
  }
}

test('T199 outside-range warning shows rows and note; submit gated on the ack; payload carries acknowledgeOutsideRange', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  control.previewHandler = () => ({ status: 200, json: outsideRangePreviewBody(control) })

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()

  // Yellow warning box with the per-machine rows and the fixed explanation.
  await expect(dialog.getByTestId('preview-warnings')).toContainText('USED_IP_OUTSIDE_RANGE')
  await expect(dialog.getByTestId('preview-outside-range-note')).toContainText('這些機器的 IP 將位於新範圍外。Neutron 會保留其 port 與 DHCP 位址')
  await expect(page.getByTestId('preview-outside-range-rows')).toContainText('10.20.0.10（SYN-GPU-01）')
  await expect(page.getByTestId('preview-outside-range-rows')).toContainText('10.20.0.88（SYN-GPU-02）')

  // Submit gated: base consent alone is not enough; the outside-ack is required.
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeDisabled()
  await dialog.getByTestId('deploy-subnet-outside-ack').click()
  await expect(dialog.getByTestId('deploy-subnet-submit')).toBeEnabled()

  const subnetLoadsBefore = requests.filter(r => r.path === 'network/deploy-subnet').length
  await dialog.getByTestId('deploy-subnet-submit').click()
  await expect(dialog).toBeHidden()

  const applyCall = requests.find(r => r.method === 'POST' && r.path === 'network/deploy-subnet/pools')!
  expect(applyCall.body).toEqual({
    pools: control.subnet.subnet.allocationPools,
    expectedPoolsDigest: 'digest-v1-aaaa',
    confirmed: true,
    acknowledgeOutsideRange: true,
  })
  expect(Object.keys(applyCall.body as Record<string, unknown>)).toContain('acknowledgeOutsideRange')
  await expect.poll(() => requests.filter(r => r.path === 'network/deploy-subnet').length).toBeGreaterThan(subnetLoadsBefore)
})

test('T199 without the outside-range warning the payload omits acknowledgeOutsideRange and no ack box shows', async ({ page }) => {
  const { requests, control } = await setupApi(page)
  control.previewHandler = () => ({
    status: 200,
    json: {
      ok: true,
      errors: [],
      warnings: [{ code: 'USED_IP_OUTSIDE_POOL', message: '部分已使用 IP 不在新範圍內', ips: ['10.20.0.88'] }],
      before: control.subnet.subnet.allocationPools,
      after: control.subnet.subnet.allocationPools,
      usage: control.subnet.usage,
    },
  })

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()

  // Regular warning renders; no outside-range note/rows/ack box.
  await expect(dialog.getByTestId('preview-warnings')).toContainText('部分已使用 IP 不在新範圍內')
  await expect(dialog.getByTestId('preview-outside-range-note')).toHaveCount(0)
  await expect(page.getByTestId('preview-outside-range-rows')).toHaveCount(0)
  await expect(dialog.getByTestId('deploy-subnet-outside-ack')).toHaveCount(0)

  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-submit').click()
  await expect(dialog).toBeHidden()
  const applyCall = requests.find(r => r.method === 'POST' && r.path === 'network/deploy-subnet/pools')!
  expect(Object.keys(applyCall.body as Record<string, unknown>)).not.toContain('acknowledgeOutsideRange')
})

test('T199 OUTSIDE_RANGE_ACK_REQUIRED error from the server shows its Chinese explanation', async ({ page }) => {
  const { control } = await setupApi(page)
  control.previewHandler = () => ({ status: 200, json: outsideRangePreviewBody(control) })
  control.applyHandler = () => ({
    status: 409,
    json: {
      ok: false,
      errors: [{ code: 'OUTSIDE_RANGE_ACK_REQUIRED', message: '請確認保留位於新分配範圍外的已使用位址' }],
      warnings: [],
      before: control.subnet.subnet.allocationPools,
      after: control.subnet.subnet.allocationPools,
      usage: control.subnet.usage,
    },
  })

  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-edit-open').click()
  const dialog = page.getByTestId('deploy-subnet-edit-dialog')
  await dialog.getByTestId('deploy-subnet-preview').click()
  await dialog.getByTestId('deploy-subnet-confirm-checkbox').click()
  await dialog.getByTestId('deploy-subnet-outside-ack').click()
  await dialog.getByTestId('deploy-subnet-submit').click()

  // The structured 409 lands in the preview errors (existing behaviour for
  // ok:false apply responses), showing the fixed code with its message.
  await expect(dialog.getByTestId('preview-errors')).toContainText('OUTSIDE_RANGE_ACK_REQUIRED')
  await expect(dialog.getByTestId('preview-errors')).toContainText('請確認保留位於新分配範圍外的已使用位址')
  await expect(dialog).toBeVisible()
})

test('T199 create flow: outside-range warning rows, ack gate, payload carries the field; English 390px clean', async ({ page }) => {
  const { control } = await setupApi(page)
  const createCalls: Array<Record<string, unknown>> = []
  await page.goto('/')
  await page.getByTestId('tab-network').click()
  await page.getByTestId('deploy-subnet-create-open').click()
  await page.getByTestId('create-subnet-name').fill('tenant-d-subnet')
  await page.getByTestId('create-subnet-cidr').fill('10.20.50.0/24')
  await page.getByTestId('create-pool-start-0').fill('10.20.50.10')
  await page.getByTestId('create-pool-end-0').fill('10.20.50.60')

  control.subnetsPreviewHandler = () => ({
    status: 200,
    json: {
      ok: true,
      errors: [],
      warnings: [{
        code: 'USED_IP_OUTSIDE_RANGE',
        message: '已使用位址將位於新分配範圍外：10.20.50.10（SYN-GPU-01）',
        ips: ['10.20.50.10'],
        machines: [{ ip: '10.20.50.10', nodeName: 'SYN-GPU-01' }],
      }],
      subnet: {
        id: '', name: 'tenant-d-subnet', cidr: '10.20.50.0/24', gatewayIp: null,
        dnsNameservers: [], ipVersion: 4,
        allocationPools: [{ start: '10.20.50.10', end: '10.20.50.60' }], isPrimary: false,
      },
      netmask: '255.255.255.0',
      usage: { poolSize: 49, used: 0, free: 49 },
      requiresOutsideAck: true,
    },
  })
  await page.getByTestId('create-subnet-preview').click()

  await expect(page.getByTestId('create-subnet-preview-warnings')).toContainText('USED_IP_OUTSIDE_RANGE')
  await expect(page.getByTestId('create-subnet-outside-range-note')).toContainText('這些機器的 IP 將位於新範圍外')
  await expect(page.getByTestId('create-subnet-outside-range-rows')).toContainText('10.20.50.10（SYN-GPU-01）')
  await expect(page.getByTestId('create-subnet-submit')).toBeDisabled()

  await page.getByTestId('create-subnet-confirm-checkbox').click()
  await expect(page.getByTestId('create-subnet-submit')).toBeDisabled()
  await page.getByTestId('create-subnet-outside-ack').click()
  await expect(page.getByTestId('create-subnet-submit')).toBeEnabled()

  control.subnetsCreateHandler = (body: Record<string, unknown>) => {
    createCalls.push(structuredClone(body))
    return { status: 201, json: { ok: true, errors: [], warnings: [] } }
  }
  await page.getByTestId('create-subnet-submit').click()
  await expect(page.getByTestId('deploy-subnet-create-dialog')).toBeHidden()
  expect(createCalls[0]).toEqual({
    name: 'tenant-d-subnet',
    cidr: '10.20.50.0/24',
    pools: [{ start: '10.20.50.10', end: '10.20.50.60' }],
    gatewayIp: null,
    dnsNameservers: [],
    confirmed: true,
    acknowledgeOutsideRange: true,
  })

  // English + 390px dark: the create dialog has no Chinese left and fits.
  // The EN preview uses an English synthetic backend message so the no-Han
  // assertion covers the whole dialog (backend strings are data, not UI).
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('deploy-subnet-create-open').click()
  await page.getByTestId('create-subnet-name').fill('tenant-e-subnet')
  await page.getByTestId('create-subnet-cidr').fill('10.20.60.0/24')
  await page.getByTestId('create-pool-start-0').fill('10.20.60.10')
  await page.getByTestId('create-pool-end-0').fill('10.20.60.60')
  control.subnetsPreviewHandler = () => ({
    status: 200,
    json: {
      ok: true,
      errors: [],
      warnings: [{
        code: 'USED_IP_OUTSIDE_RANGE',
        message: 'In-use addresses will sit outside the new allocation pools: 10.20.50.10 (SYN-GPU-01)',
        ips: ['10.20.50.10'],
        machines: [{ ip: '10.20.50.10', nodeName: 'SYN-GPU-01' }],
      }],
      subnet: {
        id: '', name: 'tenant-e-subnet', cidr: '10.20.60.0/24', gatewayIp: null,
        dnsNameservers: [], ipVersion: 4,
        allocationPools: [{ start: '10.20.60.10', end: '10.20.60.60' }], isPrimary: false,
      },
      netmask: '255.255.255.0',
      usage: { poolSize: 49, used: 0, free: 49 },
      requiresOutsideAck: true,
    },
  })
  await page.getByTestId('create-subnet-preview').click()
  await expect(page.getByTestId('create-subnet-outside-range-note')).toContainText('These machines\' IPs will sit outside the new range')
  await expect(page.getByTestId('create-subnet-outside-range-rows')).toContainText('10.20.50.10（SYN-GPU-01）')
  const dialogText = (await page.getByTestId('deploy-subnet-create-dialog').innerText()).trim()
  expect(dialogText).not.toMatch(/[一-鿿]/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
