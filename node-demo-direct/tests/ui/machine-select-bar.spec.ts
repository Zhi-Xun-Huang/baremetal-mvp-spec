import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}

const WORKSET_KEY = 'aidc_batch_workset'
const MODE_KEY = 'aidc_batch_operation_mode'
const noHan = /\p{Script=Han}/u
const nodeId = (i: number) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0')
const stamp = () => new Date().toISOString()

interface MachineSpec {
  id: string
  name: string
  provisionState: string
  powerState: string
  readOnly?: boolean
}

function defaultMachines(count = 4): MachineSpec[] {
  const states = ['manageable', 'available', 'manageable', 'active']
  const powers = ['power off', 'power off', 'power on', 'power on']
  return Array.from({ length: count }, (_, i) => ({
    id: nodeId(i),
    name: `SYN-NODE-${i + 1}`,
    provisionState: states[i % states.length]!,
    powerState: powers[i % powers.length]!,
    readOnly: i === 3,
  }))
}

function makeState(
  specs: MachineSpec[] = defaultMachines(),
  opts: {
    currentIndex?: number
    fleetBlockers?: DemoState['fleetBlockers']
    fleetEnabled?: boolean
  } = {},
): DemoState {
  const assets = specs.map((spec, i) => ({
    machine: {
      id: spec.id,
      name: spec.name,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: `SYN-${i + 1}`,
      managementIp: `192.0.2.${20 + i}`,
      deploymentIp: `10.89.10.${11 + i}`,
      mac: `02:00:00:00:02:${String(i + 1).padStart(2, '0')}`,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [{ model: 'Synthetic NVMe', serial: `DISK-${i + 1}`, wwn: `wwn-${i + 1}`, sizeBytes: 1e12, role: '' }],
      provisionState: spec.provisionState,
      powerState: spec.powerState,
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    },
    readOnly: Boolean(spec.readOnly),
    note: '',
  }))
  const active = assets[opts.currentIndex ?? 0]!.machine
  return {
    fleetEnabled: opts.fleetEnabled ?? true,
    machine: active,
    assets,
    fleetBlockers: opts.fleetBlockers ?? [],
    connection: { connected: true, checkedAt: stamp(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      batchPrepare: true,
      batchInspect: true,
      batchErase: true,
      batchReady: true,
      batchDeploy: true,
      batchDispatch: true,
      batchAccept: true,
      batchRecycle: true,
      batchCycle: true,
      batchAutoDeploy: false,
    },
    stages: [],
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

async function setupBarApp(
  page: Page,
  opts: {
    specs?: MachineSpec[]
    fleetBlockers?: DemoState['fleetBlockers']
    ineligibleInspect?: string[]
  } = {},
) {
  const specs = opts.specs ?? defaultMachines()
  const ineligible = new Set(opts.ineligibleInspect ?? [])
  const stateById = new Map<string, DemoState>()
  specs.forEach((spec, idx) => {
    stateById.set(spec.id, makeState(specs, { currentIndex: idx, fleetBlockers: opts.fleetBlockers }))
  })
  let currentId = specs[0]!.id
  const selectCalls: string[] = []

  await page.addInitScript(({ k, v }) => localStorage.setItem(k, v), { k: MODE_KEY, v: 'manual' })
  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const headerNode = req.headers()['x-demo-node']

    if (path === 'bootstrap') {
      return route.fulfill({ json: { csrf: 'SYN-CSRF', state: stateById.get(currentId)! } })
    }
    if (path === 'state' || path === 'refresh' || path === 'images') {
      if (path === 'state' && headerNode && stateById.has(headerNode)) {
        selectCalls.push(headerNode)
        currentId = headerNode
      }
      return route.fulfill({ json: stateById.get(currentId)! })
    }
    if (path === 'batch-deploy/batches') {
      return route.fulfill({ json: { batches: [], defaultTemplate: '#cloud-config\n' } })
    }
    if (path === 'batch/inspect/preflight') {
      return route.fulfill({
        json: {
          eligible: ineligible.size === 0,
          nodes: specs.map(spec => ({
            nodeUuid: spec.id,
            eligible: !ineligible.has(spec.id),
            reasons: ineligible.has(spec.id)
              ? [{ code: 'INSPECT_STAGE_UNAVAILABLE', message: '目前狀態不可執行硬體盤點' }]
              : [],
            warnings: [],
            mode: 'first',
            restoreAvailable: false,
          })),
        },
      })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route: ' + path } })
  })

  await page.goto('/')
  await expect(page.getByTestId('machine-select')).toBeVisible()
  return { specs, selectCalls }
}

const targetCheckbox = (page: Page, id: string) =>
  page.getByTestId(`machine-target-${id}`).getByRole('checkbox')

test('clicking a machine name switches current view while ticking checkboxes keeps current view unchanged and does not write default to sessionStorage', async ({ page }) => {
  const { selectCalls } = await setupBarApp(page)

  // Default state: node 0 is viewed and visually checked, but sessionStorage stays empty.
  await expect(page.getByTestId(`machine-view-${nodeId(0)}`)).toHaveAttribute('aria-current', 'true')
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).not.toBeChecked()
  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 4')
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBeNull()

  // Ticking node 1 updates targets and writes workset, without switching current view.
  const callsBeforeTick = selectCalls.length
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).toBeChecked()
  await expect(page.getByTestId('machine-targets-count')).toContainText('2 / 4')
  await expect(page.getByTestId(`machine-view-${nodeId(0)}`)).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE-1')
  expect(selectCalls.length).toBe(callsBeforeTick)

  // Clicking node 2's name switches the viewed machine without altering ticked targets.
  await page.getByTestId(`machine-view-${nodeId(2)}`).click()
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE-3')
  await expect(page.getByTestId(`machine-view-${nodeId(2)}`)).toHaveAttribute('aria-current', 'true')
  await expect(page.getByTestId(`machine-view-${nodeId(0)}`)).not.toHaveAttribute('aria-current', 'true')
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(2))).not.toBeChecked()
})

test('ticked targets persist in sessionStorage aidc_batch_workset across page reload', async ({ page }) => {
  await setupBarApp(page)

  await page.getByTestId(`machine-target-${nodeId(2)}`).click()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(
    JSON.stringify([nodeId(0), nodeId(2)]),
  )

  await page.reload()
  await expect(page.getByTestId('machine-select')).toBeVisible()
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).not.toBeChecked()
  await expect(targetCheckbox(page, nodeId(2))).toBeChecked()
  await expect(page.getByTestId('machine-targets-count')).toContainText('2 / 4')
})

test('select-all, select-same-state (by provisionState), and clear shortcuts update targets and workset', async ({ page }) => {
  await setupBarApp(page)

  // Select all -> 4 / 4
  await page.getByTestId('machine-targets-all').click()
  await expect(page.getByTestId('machine-targets-count')).toContainText('4 / 4')
  for (const i of [0, 1, 2, 3]) await expect(targetCheckbox(page, nodeId(i))).toBeChecked()

  // Select same state as current (SYN-NODE-1 is manageable -> node 0 and node 2)
  await page.getByTestId('machine-targets-same').click()
  await expect(page.getByTestId('machine-targets-count')).toContainText('2 / 4')
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).not.toBeChecked()
  await expect(targetCheckbox(page, nodeId(2))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(3))).not.toBeChecked()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(
    JSON.stringify([nodeId(0), nodeId(2)]),
  )

  // Clear -> 0 / 4 (must stay cleared, not snap back to current machine)
  await page.getByTestId('machine-targets-clear').click()
  await expect(page.getByTestId('machine-targets-count')).toContainText('0 / 4')
  for (const i of [0, 1, 2, 3]) await expect(targetCheckbox(page, nodeId(i))).not.toBeChecked()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(JSON.stringify([]))
})

test('shows in-progress, pending-check, and read-only badges from fleetBlockers and assets', async ({ page }) => {
  await setupBarApp(page, {
    fleetBlockers: [
      { nodeUuid: nodeId(1), nodeName: 'SYN-NODE-2', jobId: 'job-run', action: 'inspect', status: 'running' },
      { nodeUuid: nodeId(2), nodeName: 'SYN-NODE-3', jobId: 'job-unk', action: 'erase', status: 'unknown' },
    ],
  })

  await expect(page.getByTestId(`machine-job-${nodeId(0)}`)).toHaveCount(0)
  await expect(page.getByTestId(`machine-job-${nodeId(1)}`)).toHaveText('進行中')
  await expect(page.getByTestId(`machine-job-${nodeId(2)}`)).toHaveText('待核對')
  await expect(page.getByTestId(`machine-readonly-${nodeId(3)}`)).toHaveText('唯讀')
})

test('ticking machines in the bar pre-ticks eligible targets when opening a batch dialog', async ({ page }) => {
  await setupBarApp(page, { ineligibleInspect: [nodeId(1)] })

  // Tick node 1 (ineligible) and node 2 (eligible) in addition to default node 0 (eligible).
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await page.getByTestId(`machine-target-${nodeId(2)}`).click()

  await page.getByTestId('tab-batch').click()
  await page.getByTestId('batch-inspect-open').click()
  await expect(page.getByTestId('batch-inspect-dialog')).toBeVisible()

  await expect(page.getByTestId(`batch-inspect-node-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(1)}`).getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(1)}`).getByRole('checkbox')).toBeDisabled()
  await expect(page.getByTestId(`batch-inspect-reasons-${nodeId(1)}`)).toBeVisible()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
})

test('shows first 8 machines by default and expands/collapses when more than 8 exist', async ({ page }) => {
  await setupBarApp(page, { specs: defaultMachines(10) })

  await expect(page.locator('.machine-select-item')).toHaveCount(8)
  const expandBtn = page.getByTestId('machine-select-expand')
  await expect(expandBtn).toContainText('10')
  await expandBtn.click()
  await expect(page.locator('.machine-select-item')).toHaveCount(10)
  await expandBtn.click()
  await expect(page.locator('.machine-select-item')).toHaveCount(8)
})

test('English mode contains no residual Chinese and 390px viewport has no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupBarApp(page, {
    specs: defaultMachines(10),
    fleetBlockers: [
      { nodeUuid: nodeId(1), nodeName: 'SYN-NODE-2', jobId: 'job-run', action: 'inspect', status: 'running' },
      { nodeUuid: nodeId(2), nodeName: 'SYN-NODE-3', jobId: 'job-unk', action: 'erase', status: 'unknown' },
    ],
  })

  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  const bar = page.getByTestId('machine-select')
  await expect(bar).not.toContainText(noHan)
  await expect(page.getByTestId('machine-targets-count')).toContainText('1 / 10 selected')

  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
  await expect.poll(() =>
    bar.evaluate(el => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)

  await page.getByTestId('machine-select-expand').click()
  await expect(bar).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
})
