import { test, expect, type Page, type Route } from '@playwright/test'
import type { ActionId, ApprovalDisk, DemoState, Stage, StorageApprovalView } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}

const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

function makeStages(opts: { eraseEnabled?: boolean } = {}): Stage[] {
  const defs: Array<{ id: ActionId; title: string; buttonLabel: string; destructive?: boolean }> = [
    { id: 'enroll', title: '入庫建檔', buttonLabel: '入庫建檔' },
    { id: 'prepare', title: '準備機器', buttonLabel: '準備機器' },
    { id: 'inspect', title: '硬體盤點', buttonLabel: '硬體盤點' },
    { id: 'erase', title: '完整磁碟擦除', buttonLabel: '完整磁碟擦除', destructive: true },
    { id: 'ready', title: '部署準備', buttonLabel: '部署準備' },
    { id: 'deploy', title: '部署作業系統', buttonLabel: '部署作業系統', destructive: true },
    { id: 'accept', title: '交付驗收', buttonLabel: '交付驗收' },
    { id: 'recycle', title: '退役回收', buttonLabel: '退役回收', destructive: true },
    { id: 'decommission', title: '退出並刪除機器', buttonLabel: '退出並刪除機器', destructive: true },
  ]
  return defs.map(def => ({
    id: def.id,
    title: def.title,
    buttonLabel: def.buttonLabel,
    description: def.title,
    reason: '',
    destructive: Boolean(def.destructive),
    enabled: def.id === 'erase' ? (opts.eraseEnabled ?? true) : false,
    status: def.id === 'erase' && (opts.eraseEnabled ?? true) ? 'ready' : 'pending',
  }))
}

function makeApprovalDisks(i: number): ApprovalDisk[] {
  return [
    {
      wwn: `eui.0000000000000000000000000000000${i + 1}`,
      serial: `SYN-DISK-${i + 1}`,
      model: `Synthetic NVMe ${i + 1}`,
      transport: 'nvme',
      sizeBytes: 1e12,
    },
  ]
}

function makeState(opts: {
  capabilities?: Partial<DemoState['capabilities']>
  eraseEnabled?: boolean
  storageApproval?: StorageApprovalView
} = {}): DemoState {
  const assets = [0, 1, 2, 3].map(i => ({
    machine: {
      id: nodeId(i),
      name: `SYN-NODE-${i + 1}`,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: `SYN-${i + 1}`,
      managementIp: `192.0.2.${20 + i}`,
      deploymentIp: `10.89.11.${11 + i}`,
      mac: `02:00:00:00:03:${String(i + 1).padStart(2, '0')}`,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [{ model: `Synthetic NVMe ${i + 1}`, serial: `SYN-DISK-${i + 1}`, wwn: `eui.0000000000000000000000000000000${i + 1}`, sizeBytes: 1e12, role: '' }],
      provisionState: 'manageable',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    },
    readOnly: false,
    note: '',
  }))

  return {
    fleetEnabled: true,
    machine: assets[0]!.machine,
    assets,
    connection: { connected: true, checkedAt: stamp(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      batchPrepare: true,
      batchInspect: true,
      batchApprove: true,
      batchErase: true,
      batchIp: true,
      batchReady: true,
      batchDeploy: true,
      batchDispatch: true,
      batchAccept: true,
      batchRecycle: true,
      batchCycle: true,
      batchAutoDeploy: false,
      ...opts.capabilities,
    },
    ...(opts.storageApproval ? { storageApproval: opts.storageApproval } : {}),
    stages: makeStages({ eraseEnabled: opts.eraseEnabled }),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

async function setupFlowApp(
  page: Page,
  opts: {
    capabilities?: Partial<DemoState['capabilities']>
    eraseEnabled?: boolean
    storageApproval?: StorageApprovalView
    ineligibleErase?: string[]
  } = {},
) {
  const state = makeState(opts)
  const ineligibleErase = new Set(opts.ineligibleErase ?? [])
  const apiCalls: string[] = []

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    apiCalls.push(`${req.method()} ${path}`)

    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
    if (path === 'state' || path === 'refresh' || path === 'images') return route.fulfill({ json: state })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: [], defaultTemplate: '#cloud-config\n' } })
    if (path === 'deploy-subnet') {
      return route.fulfill({
        json: {
          primarySubnetId: 'sub-1',
          subnets: [{
            id: 'sub-1',
            name: 'deploy-primary',
            cidr: '10.89.11.0/24',
            netmask: '255.255.255.0',
            gatewayIp: '10.89.11.1',
            dnsNameservers: [],
            ipVersion: 4,
            allocationPools: [{ start: '10.89.11.10', end: '10.89.11.200' }],
            usage: { poolSize: 191, used: 4, free: 187 },
            machineCount: 4,
            portCount: 4,
            isPrimary: true,
            deletable: false,
            deleteBlockReason: null,
          }],
        },
      })
    }
    if (path === 'batch/erase/preflight') {
      return route.fulfill({
        json: {
          eligible: ineligibleErase.size === 0,
          nodes: state.assets.map(({ machine }) => ({
            nodeUuid: machine.id,
            eligible: !ineligibleErase.has(machine.id),
            reasons: ineligibleErase.has(machine.id)
              ? [{ code: 'ERASE_DISKS_NOT_APPROVED', message: '請先到單機頁核定這台的磁碟' }]
              : [],
            warnings: [],
            provisionState: 'manageable',
            powerState: 'power off',
            newMachine: false,
            storageModes: ['direct'],
            raidTargets: [],
            raidMemberWwns: [],
            diskCount: 1,
            raidReason: null,
          })),
        },
      })
    }
    if (path === 'batch/approve/preflight') {
      return route.fulfill({
        json: {
          eligible: true,
          nodes: state.assets.map(({ machine }, i) => ({
            nodeUuid: machine.id,
            eligible: true,
            reasons: [],
            disks: makeApprovalDisks(i),
            reportSha256: String(i + 1).repeat(64),
            capturedAt: stamp(),
          })),
        },
      })
    }
    if (path === 'batch/ip/preflight') {
      return route.fulfill({
        json: {
          eligible: true,
          nodes: state.assets.map(({ machine }) => ({
            nodeUuid: machine.id,
            eligible: true,
            reasons: [],
            warnings: [],
            currentIp: machine.deploymentIp ?? null,
            currentSubnetId: 'sub-1',
            subnetId: 'sub-1',
            networkAttached: false,
            subnetCidr: '10.89.11.0/24',
            gatewayIp: '10.89.11.1',
            allocationPools: [{ start: '10.89.11.10', end: '10.89.11.200' }],
            provisionState: 'manageable',
            unchanged: false,
          })),
        },
      })
    }
    if (path === 'batch/cycle/preflight') {
      return route.fulfill({
        json: {
          results: state.assets.map(({ machine }) => ({
            nodeUuid: machine.id,
            eligible: true,
            reasons: [],
            cycleNumber: 1,
          })),
        },
      })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route: ' + path } })
  })

  await page.goto('/')
  await expect(page.getByTestId('machine-select')).toBeVisible()
  return { state, apiCalls }
}

async function selectThreeMachines(page: Page) {
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await page.getByTestId(`machine-target-${nodeId(2)}`).click()
  await page.getByTestId('machine-targets-toggle').click()
  await expect(page.getByTestId('machine-targets-count')).toContainText('3 / 4')
}

test('single target keeps original step labels and opens single-node confirmation flow', async ({ page }) => {
  await setupFlowApp(page, { eraseEnabled: true })

  const eraseBtn = page.getByTestId('phase-erase').getByRole('button')
  await expect(eraseBtn).toHaveText('完整磁碟擦除')
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-cycle')).toHaveCount(0)
  await expect(page.getByTestId('phase-batch-note-enroll')).toHaveCount(0)
  await expect(page.getByTestId('phase-batch-note-decommission')).toHaveCount(0)

  await eraseBtn.click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  await expect(page.getByTestId('batch-erase-dialog')).toHaveCount(0)
})

test('selecting 3 machines updates button labels, ignores single-node stage.enabled, and pre-ticks only eligible targets in batch erase dialog', async ({ page }) => {
  await setupFlowApp(page, {
    eraseEnabled: false,
    ineligibleErase: [nodeId(1)],
  })

  // Single-node erase is disabled when stage.enabled is false.
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()

  // Selecting 3 machines enables erase via batchErase capability and appends count.
  await selectThreeMachines(page)
  const eraseBtn = page.getByTestId('phase-erase').getByRole('button')
  await expect(eraseBtn).toBeEnabled()
  await expect(eraseBtn).toHaveText('完整磁碟擦除（3 台）')

  await eraseBtn.click()
  await expect(page.getByTestId('batch-erase-dialog')).toBeVisible()
  await expect(page.getByTestId('confirm-dialog')).toHaveCount(0)

  // Node 0 and 2 are eligible & pre-ticked; node 1 is ineligible & unticked with reasons; node 3 wasn't selected.
  await expect(page.getByTestId(`batch-erase-node-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-erase-node-${nodeId(1)}`).getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId(`batch-erase-node-${nodeId(1)}`).getByRole('checkbox')).toBeDisabled()
  await expect(page.getByTestId(`batch-erase-reasons-${nodeId(1)}`)).toBeVisible()
  await expect(page.getByTestId(`batch-erase-node-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-erase-node-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
})

test('multi-target disables single-only steps (enroll, decommission) and disabled batch capabilities with clear notes', async ({ page }) => {
  await setupFlowApp(page, {
    capabilities: { batchDeploy: false, batchApprove: false },
    storageApproval: {
      required: true,
      approved: false,
      approvedAt: null,
      inventoryCapturedAt: stamp(),
      eligible: true,
      reason: '',
      disks: makeApprovalDisks(0),
    },
  })

  await selectThreeMachines(page)

  // Single-only steps stay disabled with explanation.
  for (const id of ['enroll', 'decommission'] as const) {
    await expect(page.getByTestId(`phase-${id}`).getByRole('button')).toBeDisabled()
    await expect(page.getByTestId(`phase-batch-note-${id}`)).toHaveText('此步驟一次只能操作一台，請只勾選一台')
  }

  // Batch capability off: disabled with capability note.
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('phase-batch-note-deploy')).toHaveText('此步驟的批次功能未開啟')
  await expect(page.getByTestId('next-action-approve')).toBeDisabled()
  await expect(page.getByTestId('next-action-approve-note')).toHaveText('此步驟的批次功能未開啟')
  await expect(page.getByTestId('storage-approval-open')).toBeDisabled()
  await expect(page.getByTestId('storage-approval-batch-note')).toHaveText('此步驟的批次功能未開啟')
})

test('multi-target disk approval opens 3b batch approve dialog with selected machines pre-ticked', async ({ page }) => {
  await setupFlowApp(page, {
    storageApproval: {
      required: true,
      approved: false,
      approvedAt: null,
      inventoryCapturedAt: stamp(),
      eligible: true,
      reason: '',
      disks: makeApprovalDisks(0),
    },
  })

  await selectThreeMachines(page)

  const nextApprove = page.getByTestId('next-action-approve')
  await expect(nextApprove).toBeEnabled()
  await expect(nextApprove).toHaveText('核定磁碟並開放第 4 步（3 台）')
  await nextApprove.click()

  await expect(page.getByTestId('batch-approve-dialog')).toBeVisible()
  await expect(page.getByTestId(`batch-approve-check-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-approve-check-${nodeId(1)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-approve-check-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-approve-check-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
})

test('multi-target shows secondary IP and start-cycle buttons only when enabled and pre-ticks selected targets', async ({ page }) => {
  await setupFlowApp(page, { capabilities: { batchIp: true, batchCycle: true } })

  await selectThreeMachines(page)
  const ip = page.getByTestId('phase-ready').getByTestId('flow-batch-ip')
  const cycle = page.getByTestId('phase-cycle').getByTestId('flow-batch-cycle')
  await expect(ip).toBeVisible()
  await expect(cycle).toBeVisible()

  await ip.click()
  await expect(page.getByTestId('batch-ip-dialog')).toBeVisible()
  await expect(page.getByTestId(`batch-ip-node-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-ip-node-${nodeId(1)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-ip-node-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-ip-node-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
  await page.getByTestId('batch-ip-dialog').getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByTestId('batch-ip-dialog')).toBeHidden()

  await cycle.click()
  await expect(page.getByTestId('batch-cycle-dialog')).toBeVisible()
  await expect(page.getByTestId(`batch-cycle-check-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-cycle-check-${nodeId(1)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-cycle-check-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-cycle-check-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
})

test('secondary IP and start-cycle buttons stay hidden when their capabilities are disabled', async ({ page }) => {
  await setupFlowApp(page, { capabilities: { batchIp: false, batchCycle: false } })
  await selectThreeMachines(page)
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  await expect(page.getByTestId('flow-batch-cycle')).toHaveCount(0)
  const cycle = page.getByTestId('phase-cycle')
  await expect(cycle.getByRole('button')).toBeDisabled()
  await expect(cycle).toContainText('此步驟的批次功能未開啟')
})

test('English dark mode at 390px has no residual Chinese or horizontal overflow on multi-target flow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupFlowApp(page, { capabilities: { batchDeploy: false } })

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  await selectThreeMachines(page)
  const flowPanel = page.locator('[role="tabpanel"]').filter({ visible: true })
  await expect(flowPanel).toContainText('(3 machines)')
  await expect(page.getByTestId('phase-batch-note-enroll')).toContainText('one machine')
  await expect(page.getByTestId('phase-batch-note-deploy')).toContainText('Batch capability is not enabled')
  await expect(flowPanel).not.toContainText(noHan)

  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
})
