import { test, expect, type Page } from '@playwright/test'
import type { ActionId, DemoState, Stage } from '../../contracts/demo-api'
import type { DeploySubnetResponse, DeploySubnetSummary } from '../../ui/client'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })

const NODE_A_ID = '11111111-1111-4111-8111-111111111111'
const NODE_B_ID = '22222222-2222-4222-8222-222222222222'
const SUBNET_PRIMARY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUBNET_SECONDARY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SUBNET_NEW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

interface RecordedReq {
  method: string
  path: string
  search: string
  body: unknown
}

function makeDemoState(): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machineA = {
    id: NODE_A_ID,
    name: 'SYN-GPU-01',
    vendor: 'Synthetic',
    model: 'HGX-H100',
    serial: 'SER-01',
    managementIp: '192.168.2.33',
    deploymentIp: '192.168.2.33',
    subnetId: SUBNET_PRIMARY_ID,
    mac: '02:00:00:00:00:01',
    pxeMac: '02:00:00:00:00:01',
    bmcUrl: 'https://192.0.2.101',
    bmcAddress: 'https://192.0.2.101',
    cpu: 'Synthetic CPU',
    cpuThreads: 64,
    memoryGiB: 512,
    gpus: ['NVIDIA H100'],
    disks: [{ model: 'SSD-A', serial: 'DISK-A1', wwn: 'eui.a1', sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'manageable',
    powerState: 'power off',
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  const machineB = {
    ...machineA,
    id: NODE_B_ID,
    name: 'SYN-GPU-02',
    serial: 'SER-02',
    managementIp: '192.168.2.34',
    deploymentIp: '192.168.2.34',
    subnetId: SUBNET_PRIMARY_ID,
    mac: '02:00:00:00:00:02',
    pxeMac: '02:00:00:00:00:02',
    bmcUrl: 'https://192.0.2.102',
    bmcAddress: 'https://192.0.2.102',
    disks: [{ model: 'SSD-B', serial: 'DISK-B1', wwn: 'eui.b1', sizeBytes: 1e12, role: 'OS' }],
  }
  return {
    machine: machineA,
    connection: { connected: true, checkedAt: '2026-11-27T01:00:00Z', error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: false,
      raidReason: '單碟部署',
      batchDeploy: true,
      batchAutoDeploy: true,
      batchIp: true,
    },
    stages: ids.map((id, i) => ({
      id,
      title: names[i]!,
      buttonLabel: names[i]!,
      description: '合成步驟',
      reason: i < 2 ? '已完成' : '',
      destructive: ['erase', 'deploy', 'recycle'].includes(id),
      enabled: i === 2,
      status: i < 2 ? 'completed' : i === 2 ? 'ready' : 'pending',
    } as Stage)),
    configDrive: { id: 'baseline', sha256: 'a'.repeat(64), editable: true },
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: '2026-11-27T01:00:00Z',
    assets: [
      { machine: machineA, readOnly: false, note: '資產已登錄' },
      { machine: machineB, readOnly: false, note: '資產已登錄' },
    ],
    catalog: {
      images: [{
        id: 'img-ubuntu-24',
        name: 'ubuntu-24.04-pure-os',
        distro: 'ubuntu',
        variant: '純 OS',
        architecture: 'x86_64',
        sha512: 'b'.repeat(128),
        virtualSizeBytes: 10e9,
        minDiskGiB: 20,
        approvalSource: 'builtin',
        architectureSource: 'builtin',
      }],
      checkedAt: '2026-11-27T01:00:00Z',
      error: null,
      notice: '',
    },
    fleetEnabled: true,
    fleetBlockers: [],
  }
}

function makeSubnets(): DeploySubnetSummary[] {
  return [
    {
      id: SUBNET_PRIMARY_ID,
      name: 'baremetal-primary',
      cidr: '192.168.2.0/24',
      netmask: '255.255.255.0',
      gatewayIp: '192.168.2.254',
      dnsNameservers: ['192.168.2.26'],
      ipVersion: 4,
      allocationPools: [{ start: '192.168.2.52', end: '192.168.2.80' }],
      usage: { poolSize: 29, used: 2, free: 27 },
      machineCount: 2,
      portCount: 2,
      isPrimary: true,
      deletable: false,
      deleteBlockReason: '主子網不可刪除',
    },
    {
      id: SUBNET_SECONDARY_ID,
      name: 'tenant-a-subnet',
      cidr: '10.20.10.0/24',
      netmask: '255.255.255.0',
      gatewayIp: '10.20.10.254',
      dnsNameservers: ['10.20.10.53'],
      ipVersion: 4,
      allocationPools: [{ start: '10.20.10.10', end: '10.20.10.50' }],
      usage: { poolSize: 41, used: 1, free: 40 },
      machineCount: 1,
      portCount: 1,
      isPrimary: false,
      deletable: false,
      deleteBlockReason: '仍有機器使用此子網',
    },
  ]
}

function buildSubnetResponse(subnets: DeploySubnetSummary[], selectedId: string): DeploySubnetResponse {
  const chosen = subnets.find(s => s.id === selectedId) ?? subnets[0]!
  return {
    primarySubnetId: SUBNET_PRIMARY_ID,
    subnets,
    subnet: {
      id: chosen.id,
      name: chosen.name,
      cidr: chosen.cidr,
      gatewayIp: chosen.gatewayIp,
      dnsNameservers: chosen.dnsNameservers,
      ipVersion: chosen.ipVersion,
      allocationPools: chosen.allocationPools,
      isPrimary: chosen.isPrimary,
    },
    poolsDigest: `digest-${chosen.id}`,
    usage: chosen.usage,
    configDrive: {
      gateway: chosen.gatewayIp,
      dns: chosen.dnsNameservers,
      netmask: chosen.netmask,
      source: 'database',
    },
    warnings: [],
    machines: chosen.id === SUBNET_PRIMARY_ID
      ? [
          { nodeUuid: NODE_A_ID, nodeName: 'SYN-GPU-01', deployIp: '192.168.2.33', subnetId: SUBNET_PRIMARY_ID, inSelectedSubnet: true, bmcAddress: '192.0.2.101', deployIpInPool: false },
          { nodeUuid: NODE_B_ID, nodeName: 'SYN-GPU-02', deployIp: '192.168.2.34', subnetId: SUBNET_PRIMARY_ID, inSelectedSubnet: true, bmcAddress: '192.0.2.102', deployIpInPool: false },
        ]
      : [],
    ports: chosen.id === SUBNET_SECONDARY_ID
      ? [{
          ip: '10.20.10.20',
          subnetId: SUBNET_SECONDARY_ID,
          portId: 'port-sec-20',
          deviceOwner: '',
          deviceId: '',
          name: 'stale-sec-port',
          status: 'DOWN',
          machine: null,
          inPool: true,
          deletable: true,
          deleteBlockReason: null,
        }]
      : [],
  }
}

async function setupMultiSubnetApi(page: Page) {
  await page.addInitScript(() => {
    try { sessionStorage.setItem('aidc-demo-tab', 'flow') } catch { /* ignore */ }
  })

  const requests: RecordedReq[] = []
  let subnets = makeSubnets()
  const demo = makeDemoState()

  await page.route('**/demo-api/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname.replace(/^\/demo-api\//, '')
    const method = req.method()
    const body = method === 'POST' ? (() => { try { return req.postDataJSON() } catch { return {} } })() : null
    requests.push({ method, path, search: url.search, body })

    if (path === 'bootstrap') {
      await route.fulfill({ status: 200, json: { csrf: 'SYN-CSRF-MULTI', state: demo } })
      return
    }
    if (path === 'state') {
      await route.fulfill({ status: 200, json: demo })
      return
    }
    if (path === 'network/deploy-subnet') {
      const requestedId = url.searchParams.get('subnetId') || SUBNET_PRIMARY_ID
      await route.fulfill({ status: 200, json: buildSubnetResponse(subnets, requestedId) })
      return
    }
    if (path === 'network/deploy-subnet/subnets/preview') {
      const payload = (body ?? {}) as { name: string; cidr: string; pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
      await route.fulfill({
        status: 200,
        json: {
          ok: true,
          errors: [],
          warnings: [],
          subnet: {
            id: '',
            name: payload.name,
            cidr: payload.cidr,
            gatewayIp: payload.gatewayIp ?? null,
            dnsNameservers: payload.dnsNameservers ?? [],
            ipVersion: 4,
            allocationPools: payload.pools,
            isPrimary: false,
          },
          netmask: '255.255.255.0',
          usage: { poolSize: 41, used: 0, free: 41 },
        },
      })
      return
    }
    if (path === 'network/deploy-subnet/subnets') {
      const payload = (body ?? {}) as { name: string; cidr: string; pools: Array<{ start: string; end: string }>; gatewayIp?: string | null; dnsNameservers?: string[] }
      const created: DeploySubnetSummary = {
        id: SUBNET_NEW_ID,
        name: payload.name,
        cidr: payload.cidr,
        netmask: '255.255.255.0',
        gatewayIp: payload.gatewayIp ?? null,
        dnsNameservers: payload.dnsNameservers ?? [],
        ipVersion: 4,
        allocationPools: payload.pools,
        usage: { poolSize: 41, used: 0, free: 41 },
        machineCount: 0,
        portCount: 0,
        isPrimary: false,
        deletable: true,
        deleteBlockReason: null,
      }
      subnets = [...subnets, created]
      await route.fulfill({
        status: 201,
        json: {
          ok: true,
          errors: [],
          warnings: [],
          subnet: {
            id: created.id,
            name: created.name,
            cidr: created.cidr,
            gatewayIp: created.gatewayIp,
            dnsNameservers: created.dnsNameservers,
            ipVersion: 4,
            allocationPools: created.allocationPools,
            isPrimary: false,
          },
          netmask: '255.255.255.0',
          usage: created.usage,
          poolsDigest: `digest-${created.id}`,
        },
      })
      return
    }
    if (path === `network/deploy-subnet/subnets/${SUBNET_NEW_ID}/delete`) {
      subnets = subnets.filter(s => s.id !== SUBNET_NEW_ID)
      await route.fulfill({ status: 200, json: { ok: true, errors: [], warnings: [] } })
      return
    }
    if (path === 'network/deploy-subnet/pools/preview' || path === 'network/deploy-subnet/pools') {
      const payload = (body ?? {}) as { subnetId?: string; name?: string; pools?: Array<{ start: string; end: string }> }
      const current = subnets.find(s => s.id === (payload.subnetId ?? SUBNET_PRIMARY_ID))
      if (path === 'network/deploy-subnet/pools' && current && typeof payload.name === 'string' && payload.name.trim()) {
        subnets = subnets.map(s => (s.id === current.id ? { ...s, name: payload.name!.trim() } : s))
      }
      const hasName = typeof payload.name === 'string'
      await route.fulfill({
        status: 200,
        json: {
          ok: true,
          errors: [],
          warnings: [],
          before: hasName ? { name: current?.name ?? '', pools: payload.pools ?? [] } : (payload.pools ?? []),
          after: hasName ? { name: payload.name ?? '', pools: payload.pools ?? [] } : (payload.pools ?? []),
          ...(hasName ? {
            beforeSettings: { name: current?.name ?? '', gatewayIp: current?.gatewayIp ?? null, dnsNameservers: current?.dnsNameservers ?? [] },
            afterSettings: { name: payload.name ?? '', gatewayIp: current?.gatewayIp ?? null, dnsNameservers: current?.dnsNameservers ?? [] },
          } : {}),
          usage: { poolSize: 41, used: 0, free: 41 },
          poolsDigest: 'digest-updated',
        },
      })
      return
    }
    if (path === 'onboarding/prepare') {
      const payload = (body ?? {}) as { displayName: string; nodeName: string; subnetId?: string }
      await route.fulfill({
        status: 200,
        json: {
          id: 'plan-enr-1',
          nodeUuid: '33333333-3333-4333-8333-333333333333',
          nodeName: payload.nodeName,
          displayName: payload.displayName,
          confirmation: 'ENROLL-OK',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          summary: [`子網：${payload.subnetId ?? 'primary'}`],
        },
      })
      return
    }
    if (path === 'onboarding/execute') {
      await route.fulfill({
        status: 200,
        json: {
          status: 'registered',
          nodeId: '33333333-3333-4333-8333-333333333333',
          operationId: 'op-enr-1',
        },
      })
      return
    }
    if (path === 'onboarding/registration/read') {
      await route.fulfill({
        status: 200,
        json: {
          displayName: 'SYN-GPU-01',
          nodeName: 'SYN-GPU-01',
          bmcAddress: 'https://192.0.2.101',
          redfishSystemId: '/redfish/v1/Systems/system',
          bootInterface: 'ipxe',
          mac: '02:00:00:00:00:01',
          ip: '192.168.2.33',
          subnetId: SUBNET_PRIMARY_ID,
          verifyCa: false,
        },
      })
      return
    }
    if (path === 'onboarding/registration/prepare') {
      await route.fulfill({
        status: 200,
        json: {
          id: 'plan-reg-1',
          confirmation: 'REG-OK',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      })
      return
    }
    if (path === 'batch-deploy/batches') {
      await route.fulfill({ status: 200, json: { batches: [], defaultTemplate: '#cloud-config\n' } })
      return
    }
    if (path === 'batch-deploy/templates') {
      await route.fulfill({ status: 200, json: { templates: [], lastUsedId: null } })
      return
    }
    if (path === 'batch/auto-deploy/preflight') {
      const payload = (body ?? {}) as { members?: Array<{ nodeUuid: string; ip?: string; subnetId?: string }> }
      await route.fulfill({
        status: 200,
        json: {
          eligible: true,
          nodes: (payload.members ?? []).map(m => ({
            nodeUuid: m.nodeUuid,
            eligible: true,
            reasons: [],
            warnings: [],
            mode: 'refresh',
            restoreAvailable: false,
            provisionState: 'manageable',
            powerState: 'power off',
            diskCount: 1,
            originalIp: m.nodeUuid === NODE_A_ID ? '192.168.2.33' : '192.168.2.34',
            expectedIp: m.ip ?? (m.nodeUuid === NODE_A_ID ? '192.168.2.33' : '192.168.2.34'),
            originalSubnetId: SUBNET_PRIMARY_ID,
            expectedSubnetId: m.subnetId ?? SUBNET_PRIMARY_ID,
            releaseNetwork: false,
            prepareRequired: false,
            startCycleRequired: false,
          })),
        },
      })
      return
    }

    await route.fulfill({ status: 200, json: {} })
  })

  return { requests }
}

test.describe('T164 Multi-Subnet UI Workflows', () => {
  test('switches subnets, creates a new L3 subnet (10.20.30.0/24), edits with subnetId, and deletes unused secondary subnet', async ({ page }) => {
    const { requests } = await setupMultiSubnetApi(page)
    await page.goto('/')

    await page.getByTestId('tab-network').click()
    await expect(page.getByTestId('deploy-subnet-switcher')).toBeVisible()
    await expect(page.getByTestId(`subnet-tab-primary-${SUBNET_PRIMARY_ID}`)).toBeVisible()
    await expect(page.getByTestId('subnet-cidr')).toHaveText('192.168.2.0/24')
    await expect(page.getByTestId('deploy-subnet-delete-open')).toHaveCount(0)

    // Switch to secondary subnet (in use -> delete button disabled)
    await page.getByTestId(`subnet-tab-${SUBNET_SECONDARY_ID}`).click()
    await expect(page.getByTestId('subnet-cidr')).toHaveText('10.20.10.0/24')
    await expect(page.getByTestId('deploy-subnet-delete-open')).toBeVisible()
    await expect(page.getByTestId('deploy-subnet-delete-open')).toBeDisabled()

    // Create new L3 subnet 10.20.30.0/24
    await page.getByTestId('deploy-subnet-create-open').click()
    await expect(page.getByTestId('deploy-subnet-create-dialog')).toBeVisible()

    await page.getByTestId('create-subnet-name').fill('tenant-b-subnet')
    await page.getByTestId('create-subnet-cidr').fill('10.20.30.0/24')
    await page.getByTestId('create-pool-start-0').fill('10.20.30.10')
    await page.getByTestId('create-pool-end-0').fill('10.20.30.50')
    await page.getByTestId('create-subnet-gateway').fill('10.20.30.254')
    await page.getByTestId('create-dns-add').click()
    await page.getByTestId('create-dns-input-0').fill('10.20.30.53')

    await page.getByTestId('create-subnet-preview').click()
    await expect(page.getByTestId('create-subnet-preview-result')).toBeVisible()
    await expect(page.getByTestId('create-subnet-preview-pool-size')).toHaveText('41')
    await expect(page.getByTestId('create-subnet-submit')).toBeDisabled()

    await page.getByTestId('create-subnet-confirm-checkbox').click()
    await expect(page.getByTestId('create-subnet-submit')).toBeEnabled()
    await page.getByTestId('create-subnet-submit').click()

    // Reloaded & switched to the newly created subnet
    await expect(page.getByTestId('deploy-subnet-create-dialog')).not.toBeVisible()
    await expect(page.getByTestId('subnet-name')).toHaveText('tenant-b-subnet')
    await expect(page.getByTestId('subnet-cidr')).toHaveText('10.20.30.0/24')

    const createReq = requests.find(r => r.path === 'network/deploy-subnet/subnets')
    expect(createReq?.body).toEqual({
      name: 'tenant-b-subnet',
      cidr: '10.20.30.0/24',
      pools: [{ start: '10.20.30.10', end: '10.20.30.50' }],
      gatewayIp: '10.20.30.254',
      dnsNameservers: ['10.20.30.53'],
      confirmed: true,
    })

    // Editing this secondary subnet renames it and passes subnetId + name in preview & apply requests
    await page.getByTestId('deploy-subnet-edit-open').click()
    await expect(page.getByTestId('subnet-name-input')).toHaveValue('tenant-b-subnet')
    await page.getByTestId('subnet-name-input').fill('tenant-b-renamed')
    await page.getByTestId('deploy-subnet-preview').click()
    await expect(page.getByTestId('preview-before-name')).toContainText('tenant-b-subnet')
    await expect(page.getByTestId('preview-after-name')).toContainText('tenant-b-renamed')
    const editPreviewReq = requests.filter(r => r.path === 'network/deploy-subnet/pools/preview').at(-1)
    expect((editPreviewReq?.body as { subnetId?: string; name?: string })?.subnetId).toBe(SUBNET_NEW_ID)
    expect((editPreviewReq?.body as { subnetId?: string; name?: string })?.name).toBe('tenant-b-renamed')
    await page.getByTestId('deploy-subnet-confirm-checkbox').click()
    await page.getByTestId('deploy-subnet-submit').click()
    await expect(page.getByTestId('deploy-subnet-edit-dialog')).not.toBeVisible()
    await expect(page.getByTestId('subnet-name')).toHaveText('tenant-b-renamed')

    // Delete unused secondary subnet -> switches back to primary
    await expect(page.getByTestId('deploy-subnet-delete-open')).toBeEnabled()
    await page.getByTestId('deploy-subnet-delete-open').click()
    await expect(page.getByTestId('subnet-delete-dialog')).toBeVisible()
    await expect(page.getByTestId('subnet-delete-cidr')).toHaveText('10.20.30.0/24')
    await expect(page.getByTestId('subnet-delete-submit')).toBeDisabled()

    await page.getByTestId('subnet-delete-confirm-checkbox').click()
    await page.getByTestId('subnet-delete-submit').click()

    await expect(page.getByTestId('subnet-delete-dialog')).not.toBeVisible()
    await expect(page.getByTestId('subnet-cidr')).toHaveText('192.168.2.0/24')

    const deleteReq = requests.find(r => r.path === `network/deploy-subnet/subnets/${SUBNET_NEW_ID}/delete`)
    expect(deleteReq?.body).toEqual({ expectedCidr: '10.20.30.0/24', confirmed: true })
  })

  test('selects secondary subnet during New Node Enrollment and Registration Edit', async ({ page }) => {
    const { requests } = await setupMultiSubnetApi(page)
    await page.goto('/')

    // 1. New Node Enrollment (located in Asset Management tab)
    await page.getByTestId('tab-asset').click()
    await page.getByTestId('onboarding-open').click()
    await expect(page.getByTestId('onboarding-form')).toBeVisible()
    await expect(page.getByTestId('enrollment-subnet')).toBeVisible()
    await expect(page.getByTestId('enrollment-subnet-hint')).toContainText('192.168.2.0/24')

    await page.getByTestId('display-name').fill('SYN-GPU-03')
    await page.getByTestId('ironic-name').fill('syn-gpu-03')
    await page.getByTestId('bmc-address').fill('https://192.0.2.103')
    await page.getByTestId('bmc-user').fill('admin')
    await page.getByTestId('bmc-password').fill('pass1234')
    await page.getByTestId('enrollment-mac').fill('02:00:00:00:00:03')
    // Typing an IP inside secondary subnet auto-selects secondary subnet
    await page.getByTestId('enrollment-ip').fill('10.20.10.42')
    await expect(page.getByTestId('enrollment-subnet-hint')).toContainText('10.20.10.0/24')

    await page.getByTestId('enrollment-prepare').click()
    await expect(page.getByTestId('enrollment-plan')).toBeVisible()

    const enrPrepReq = requests.find(r => r.path === 'onboarding/prepare')
    expect((enrPrepReq?.body as { subnetId?: string; ip?: string })).toMatchObject({
      ip: '10.20.10.42',
      subnetId: SUBNET_SECONDARY_ID,
    })

    await page.getByTestId('onboarding-form').getByRole('button', { name: '取消' }).click()

    // 2. Registration Edit
    await page.getByTestId('edit-registration').click()
    await expect(page.getByTestId('registration-editor')).toBeVisible()
    await expect(page.getByTestId('registration-subnet')).toBeVisible()
    await expect(page.getByTestId('registration-subnet-hint')).toContainText('192.168.2.0/24')

    await page.getByTestId('registration-ip').fill('10.20.10.44')
    await expect(page.getByTestId('registration-subnet-hint')).toContainText('10.20.10.0/24')

    await page.getByTestId('registration-editor').getByRole('button', { name: '準備更新' }).click()
    await expect(page.getByTestId('registration-editor').getByRole('button', { name: '確認儲存' })).toBeVisible()

    const regPrepReq = requests.find(r => r.path === 'onboarding/registration/prepare')
    expect((regPrepReq?.body as { subnetId?: string; ip?: string })).toMatchObject({
      ip: '10.20.10.44',
      subnetId: SUBNET_SECONDARY_ID,
    })
  })

  test('assigns nodes to different subnets in Batch Auto-Deploy', async ({ page }) => {
    const { requests } = await setupMultiSubnetApi(page)
    await page.goto('/')

    await page.getByTestId('flow-run-all').click()
    await expect(page.getByTestId('batch-auto-deploy-dialog')).toBeVisible()

    // Select image
    await page.getByTestId('batch-auto-deploy-image-select').click()
    await page.getByRole('option', { name: 'ubuntu-24.04-pure-os' }).click()

    // Toggle "同時設定部署 IP"
    await page.getByTestId('batch-auto-deploy-with-ip').click()

    // NODE_A is pre-ticked from the active target (coordinator Fix #2); tick NODE_B as well
    await expect(page.getByTestId(`batch-auto-deploy-check-${NODE_A_ID}`).getByRole('checkbox')).toBeChecked()
    await page.getByTestId(`batch-auto-deploy-check-${NODE_B_ID}`).click()

    await page.getByTestId(`batch-auto-deploy-mode-${NODE_A_ID}`).click()
    await page.locator('.el-popper[aria-hidden="false"] .el-select-dropdown__item', { hasText: '單碟部署' }).click()
    await expect(page.locator('.el-popper[aria-hidden="false"]')).toHaveCount(0)

    await page.getByTestId(`batch-auto-deploy-mode-${NODE_B_ID}`).click()
    await page.locator('.el-popper[aria-hidden="false"] .el-select-dropdown__item', { hasText: '單碟部署' }).click()

    // Assign NODE_A to primary subnet IP 192.168.2.60 and NODE_B to secondary subnet IP 10.20.10.25
    await expect(page.getByTestId(`batch-auto-deploy-subnet-${NODE_A_ID}`)).toBeVisible()
    await expect(page.getByTestId(`batch-auto-deploy-subnet-${NODE_B_ID}`)).toBeVisible()

    await page.getByTestId(`batch-auto-deploy-ip-value-${NODE_A_ID}`).fill('192.168.2.60')
    await page.getByTestId(`batch-auto-deploy-ip-value-${NODE_B_ID}`).fill('10.20.10.25')
    await expect(page.getByTestId(`batch-auto-deploy-subnet-hint-${NODE_B_ID}`)).toContainText('10.20.10.10 – 10.20.10.50')

    await page.getByTestId('batch-auto-deploy-preflight-btn').click()
    await expect(page.getByTestId('batch-auto-deploy-preflight')).toBeVisible()

    const preflightReq = requests.find(r => r.path === 'batch/auto-deploy/preflight')
    const members = (preflightReq?.body as { members?: Array<{ nodeUuid: string; ip?: string; subnetId?: string }> })?.members ?? []
    expect(members).toHaveLength(2)
    expect(members.find(m => m.nodeUuid === NODE_A_ID)).toMatchObject({
      ip: '192.168.2.60',
      subnetId: SUBNET_PRIMARY_ID,
    })
    expect(members.find(m => m.nodeUuid === NODE_B_ID)).toMatchObject({
      ip: '10.20.10.25',
      subnetId: SUBNET_SECONDARY_ID,
    })
  })
})
