import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}

const WORKSET_KEY = 'aidc_batch_workset'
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
    stages: [{ id: 'inspect', title: '硬體盤點', buttonLabel: '硬體盤點', description: '硬體盤點', reason: '', destructive: false, enabled: true, status: 'ready' }],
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
    delayStateGate?: () => Promise<void>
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
        if (opts.delayStateGate) await opts.delayStateGate()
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

async function openViewDropdown(page: Page) {
  await page.getByTestId('machine-view-select').click()
  await expect(page.locator('.el-select-dropdown.machine-view-popper:visible')).toBeVisible()
}

async function selectViewMachine(page: Page, id: string) {
  await openViewDropdown(page)
  await page.getByTestId(`machine-view-${id}`).click()
}

async function openTargets(page: Page) {
  const toggle = page.getByTestId('machine-targets-toggle')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
  }
  await expect(page.getByTestId('machine-targets-panel')).toBeVisible()
}

async function closeTargets(page: Page) {
  const toggle = page.getByTestId('machine-targets-toggle')
  if ((await toggle.getAttribute('aria-expanded')) === 'true') {
    await toggle.click()
  }
  await expect(page.getByTestId('machine-targets-panel')).not.toBeVisible()
}

const targetCheckbox = (page: Page, id: string) =>
  page.getByTestId(`machine-target-${id}`).getByRole('checkbox')

test('1440px desktop header aligns view dropdown, targets dropdown, collapsed status tags, and toggle on a single row', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await setupBarApp(page)

  // Expanded header single row
  const head = page.getByTestId('machine-card').locator('.machine-card-head')
  const [titleBox, viewBox, targetsBox, toggleBox] = await Promise.all([
    head.locator('h3').boundingBox(),
    page.getByTestId('machine-view-select').boundingBox(),
    page.getByTestId('machine-targets-toggle').boundingBox(),
    page.getByTestId('machine-card-toggle').boundingBox(),
  ])
  const refCenter = titleBox!.y + titleBox!.height / 2
  for (const box of [viewBox!, targetsBox!, toggleBox!]) {
    expect(Math.abs(box.y + box.height / 2 - refCenter)).toBeLessThanOrEqual(6)
  }
  expect(titleBox!.x).toBeLessThan(viewBox!.x)
  expect(viewBox!.x).toBeLessThan(targetsBox!.x)
  expect(targetsBox!.x).toBeLessThan(toggleBox!.x)

  // Collapsed header keeps both dropdowns, compact status tags, and toggle on the same single row
  await page.getByTestId('machine-card-toggle').click()
  await expect(page.getByTestId('machine-compact-status')).toBeVisible()
  const [cTitle, cView, cTargets, cStatus, cToggle] = await Promise.all([
    head.locator('h3').boundingBox(),
    page.getByTestId('machine-view-select').boundingBox(),
    page.getByTestId('machine-targets-toggle').boundingBox(),
    page.getByTestId('machine-compact-status').boundingBox(),
    page.getByTestId('machine-card-toggle').boundingBox(),
  ])
  const cRefCenter = cTitle!.y + cTitle!.height / 2
  for (const box of [cView!, cTargets!, cStatus!, cToggle!]) {
    expect(Math.abs(box.y + box.height / 2 - cRefCenter)).toBeLessThanOrEqual(6)
  }
  expect(cView!.x).toBeLessThan(cTargets!.x)
  expect(cTargets!.x).toBeLessThan(cStatus!.x)
  expect(cStatus!.x).toBeLessThan(cToggle!.x)
})

test('view dropdown switches current machine, preserves multi-target ticks, and disables while switch is in flight', async ({ page }) => {
  let releaseSwitch: (() => void) | null = null
  let blockNextSwitch = false
  const { selectCalls } = await setupBarApp(page, {
    delayStateGate: async () => {
      if (!blockNextSwitch) return
      await new Promise<void>(resolve => { releaseSwitch = resolve })
    },
  })

  // Default trigger shows count without opening popover, and sessionStorage stays untouched.
  await expect(page.getByTestId('machine-targets-count')).toContainText('操作對象：1 / 4 台')
  await expect(page.getByTestId('machine-view-select')).toContainText('SYN-NODE-1')
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBeNull()

  // Tick node 1 in targets popover: updates count/workset without changing viewed machine.
  const callsBeforeTick = selectCalls.length
  await openTargets(page)
  await expect(page.getByTestId(`machine-viewing-badge-${nodeId(0)}`)).toHaveText('檢視中')
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).not.toBeChecked()
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await expect(page.getByTestId('machine-targets-count')).toContainText('操作對象：2 / 4 台')
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE-1')
  expect(selectCalls.length).toBe(callsBeforeTick)
  await closeTargets(page)

  // Switch viewed machine to node 2 while blocking the response to verify disabled gate.
  blockNextSwitch = true
  await selectViewMachine(page, nodeId(2))
  await expect.poll(() => selectCalls.includes(nodeId(2))).toBe(true)
  const selectInput = page.getByTestId('machine-view-select').locator('input')
  await expect(selectInput).toBeDisabled()
  const countDuringBlock = selectCalls.length
  releaseSwitch!()
  blockNextSwitch = false

  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE-3')
  await expect(page.getByTestId('machine-view-select')).toContainText('SYN-NODE-3')
  expect(selectCalls.length).toBe(countDuringBlock)

  // Multi-target selection stays intact after switching view.
  await openTargets(page)
  await expect(page.getByTestId(`machine-viewing-badge-${nodeId(2)}`)).toHaveText('檢視中')
  await expect(page.getByTestId(`machine-viewing-badge-${nodeId(0)}`)).toHaveCount(0)
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(2))).not.toBeChecked()
})

test('ticked targets persist in sessionStorage aidc_batch_workset across page reload', async ({ page }) => {
  await setupBarApp(page)

  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(2)}`).click()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(
    JSON.stringify([nodeId(0), nodeId(2)]),
  )

  await page.reload()
  await expect(page.getByTestId('machine-select')).toBeVisible()
  await expect(page.getByTestId('machine-targets-count')).toContainText('操作對象：2 / 4 台')
  await openTargets(page)
  await expect(targetCheckbox(page, nodeId(0))).toBeChecked()
  await expect(targetCheckbox(page, nodeId(1))).not.toBeChecked()
  await expect(targetCheckbox(page, nodeId(2))).toBeChecked()
})

test('select-all, select-same-state (by provisionState), and clear shortcuts update trigger count and workset', async ({ page }) => {
  await setupBarApp(page)
  await openTargets(page)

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

  // Closing popover preserves count on trigger button.
  await closeTargets(page)
  await expect(page.getByTestId('machine-targets-count')).toContainText('0 / 4')
})

test('view dropdown shows blocker/read-only badges and omits empty powerState tags everywhere', async ({ page }) => {
  const specs = defaultMachines(4)
  specs[0]!.powerState = ''
  specs[2]!.powerState = '   '
  await setupBarApp(page, {
    specs,
    fleetBlockers: [
      { nodeUuid: nodeId(1), nodeName: 'SYN-NODE-2', jobId: 'job-run', action: 'inspect', status: 'running' },
      { nodeUuid: nodeId(2), nodeName: 'SYN-NODE-3', jobId: 'job-unk', action: 'erase', status: 'unknown' },
    ],
  })

  // Trigger label for node 0 has no dangling separator when powerState is empty.
  await expect(page.getByTestId('machine-view-select')).not.toContainText('·')

  // Collapsed compact status omits empty power tag.
  await page.getByTestId('machine-card-toggle').click()
  const compactTags = page.getByTestId('machine-compact-status').locator('.el-tag')
  await expect(compactTags).toHaveCount(1)
  await expect(compactTags.first()).toContainText('manageable')
  await page.getByTestId('machine-card-toggle').click()

  // View dropdown options: blockers, readonly, and zero empty tags.
  await openViewDropdown(page)
  await expect(page.getByTestId(`machine-job-${nodeId(0)}`)).toHaveCount(0)
  await expect(page.getByTestId(`machine-job-${nodeId(1)}`)).toHaveText('進行中')
  await expect(page.getByTestId(`machine-job-${nodeId(2)}`)).toHaveText('待核對')
  await expect(page.getByTestId(`machine-readonly-${nodeId(3)}`)).toHaveText('唯讀')

  const opt0Tags = page.getByTestId(`machine-view-${nodeId(0)}`).locator('.el-tag')
  await expect(opt0Tags).toHaveCount(1)
  await expect(opt0Tags.first()).toHaveText('manageable')

  const opt2Tags = page.getByTestId(`machine-view-${nodeId(2)}`).locator('.el-tag')
  await expect(opt2Tags).toHaveCount(2) // manageable + 待核對 (empty powerState omitted)
  await page.keyboard.press('Escape')

  // Targets popover also omits empty powerState tags (node 0 has only 檢視中 + manageable).
  await openTargets(page)
  const row0 = page.locator('.machine-target-row').first()
  const row0Tags = row0.locator('.el-tag')
  await expect(row0Tags).toHaveCount(2)
  await expect(row0Tags.nth(0)).toHaveText('檢視中')
  await expect(row0Tags.nth(1)).toHaveText('manageable')
})

test('ticking machines in the targets popover pre-ticks eligible targets when opening a batch dialog', async ({ page }) => {
  await setupBarApp(page, { ineligibleInspect: [nodeId(1)] })

  // Tick node 1 (ineligible) and node 2 (eligible) in addition to default node 0 (eligible).
  await openTargets(page)
  await page.getByTestId(`machine-target-${nodeId(1)}`).click()
  await page.getByTestId(`machine-target-${nodeId(2)}`).click()
  await closeTargets(page)

  await page.getByTestId('phase-inspect').getByRole('button').click()
  await expect(page.getByTestId('batch-inspect-dialog')).toBeVisible()

  await expect(page.getByTestId(`batch-inspect-node-${nodeId(0)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(1)}`).getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(1)}`).getByRole('checkbox')).toBeDisabled()
  await expect(page.getByTestId(`batch-inspect-reasons-${nodeId(1)}`)).toBeVisible()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(2)}`).getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId(`batch-inspect-node-${nodeId(3)}`).getByRole('checkbox')).not.toBeChecked()
})

test('lists with more than 8 machines scroll internally inside targets popover without an expand button', async ({ page }) => {
  await setupBarApp(page, { specs: defaultMachines(10) })

  await expect(page.getByTestId('machine-select-expand')).toHaveCount(0)
  await openTargets(page)
  await expect(page.locator('.machine-target-row')).toHaveCount(10)

  const scrollable = await page.getByTestId('machine-targets-list').evaluate(el => el.scrollHeight > el.clientHeight)
  expect(scrollable).toBe(true)
})

test('English mode contains no residual Chinese and 390px viewport stacks both dropdowns without horizontal overflow', async ({ page }) => {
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
  await expect(page.getByTestId('machine-targets-count')).toContainText('Targets: 1 / 10')

  // On 390px, both dropdowns stack full-width on separate lines.
  const [viewBox, targetsBox] = await Promise.all([
    page.getByTestId('machine-view-select').boundingBox(),
    page.getByTestId('machine-targets-toggle').boundingBox(),
  ])
  expect(targetsBox!.y).toBeGreaterThanOrEqual(viewBox!.y + viewBox!.height - 1)
  expect(Math.abs(viewBox!.width - targetsBox!.width)).toBeLessThanOrEqual(4)

  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)

  // Open view dropdown: no Chinese, no overflow.
  await openViewDropdown(page)
  await expect(page.locator('.el-select-dropdown.machine-view-popper:visible')).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')

  // Open targets popover: no Chinese, no overflow.
  await openTargets(page)
  await expect(page.getByTestId('machine-targets-panel')).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1)
})
