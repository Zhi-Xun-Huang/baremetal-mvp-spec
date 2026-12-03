import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState, BatchAcceptPreflightNode, BatchCyclePreflightNode } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'

const nodeId = (index: number) => 'node-' + String.fromCharCode(65 + index)
const now = () => new Date().toISOString()
function state(count: number): DemoState {
  const machine: DemoState['machine'] = {
    id: nodeId(0), name: nodeId(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A',
    managementIp: '192.0.2.10', deploymentIp: '192.0.2.11', mac: '02:00:00:00:00:01', bmcUrl: '',
    cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [],
    provisionState: 'active', powerState: 'power on', lastError: null, raidInterface: 'agent',
    disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true, machine,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: nodeId(i), name: nodeId(i), deploymentIp: '192.0.2.' + (11 + i) },
      readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt: now(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, storageMode: 'direct', raidEnabled: true, raidReason: '',
      batchDeploy: true, batchDispatch: true, batchIp: true, batchPrepare: true, batchInspect: true,
      batchErase: true, batchReady: true, batchAccept: true, batchRecycle: true, batchCycle: true,
      batchReadyWithIp: true,
    },
    stages: [{ id: 'accept', title: '交付驗收', buttonLabel: '交付驗收', description: '交付驗收', reason: '', destructive: false, enabled: true, status: 'ready' }], jobs: [], evidence: [], quarantine: false, updatedAt: now(),
    catalog: { images: [], checkedAt: now(), error: null, notice: '' },
  }
}

type Call = { path: string; method: string; body: unknown }
type Handler = (route: Route, call: Call) => Promise<void>
async function open(page: Page, initial: DemoState, handlers: Record<string, Handler> = {}) {
  const calls: Call[] = []
  await page.context().routeWebSocket('**/*', socket => socket.close())
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    const call = { path, method: request.method(), body: request.postDataJSON() }
    calls.push(call)
    if (handlers[path]) return handlers[path]!(route, call)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: initial } })
    if (path === 'state' || path === 'images') return route.fulfill({ json: initial })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: [], defaultTemplate: '' } })
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route' } })
  })
  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return { calls, at: (path: string) => calls.filter(call => call.path === path) }
}

const response = (json: unknown): Handler => route => route.fulfill({ json })

const noHan = /\p{Script=Han}/u

async function mobileEnglishDark(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
}

async function noOverflow(page: Page, dialogTestId?: string) {
  const bounds = await page.evaluate(testId => {
    const dialog = testId ? document.querySelector('[data-testid="' + testId + '"]') : null
    const box = dialog?.getBoundingClientRect()
    return {
      document: document.documentElement.scrollWidth - innerWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
      left: box?.left ?? 0,
      right: (box?.right ?? innerWidth) - innerWidth,
    }
  }, dialogTestId)
  expect(bounds.document).toBeLessThanOrEqual(1)
  expect(bounds.dialog).toBeLessThanOrEqual(1)
  expect(bounds.left).toBeGreaterThanOrEqual(-1)
  expect(bounds.right).toBeLessThanOrEqual(1)
}

const acceptPath = 'batch/accept'
const cyclePath = 'batch/cycle'
const byAccept = (page: Page, id: string) => page.getByTestId('batch-accept-' + id)
const byCycle = (page: Page, id: string) => page.getByTestId('batch-cycle-' + id)
const checks = ['boot', 'network', 'root-disk', 'gpu', 'excluded-disk']
const notesField = (page: Page) => byAccept(page, 'notes').and(page.locator('textarea'))
const attestation = { boot: true, network: true, rootDisk: true, gpu: true, excludedDisk: true, attestedEach: true }

function acceptRow(index: number, overrides: Partial<BatchAcceptPreflightNode> = {}): BatchAcceptPreflightNode {
  return { nodeUuid: nodeId(index), eligible: true, reasons: [], cycleNumber: index + 2, storageMode: 'direct', provisionState: 'active', ...overrides }
}

async function openFlowBatchDialog(page: Page, kind: 'accept' | 'cycle') {
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  if (kind === 'accept') {
    await page.getByTestId('phase-accept').getByRole('button').click()
  } else {
    await page.getByTestId('flow-batch-cycle').click()
  }
  const selectAll = page.getByTestId('batch-' + kind + '-select-all')
  await expect(selectAll.getByRole('checkbox')).toBeEnabled()
  if (await selectAll.getByRole('checkbox').isChecked()) {
    await selectAll.click()
  }
}

async function accept(page: Page, handlers: Record<string, Handler> = {}, results = [acceptRow(0)]) {
  const paddedResults = results.length >= 2
    ? results
    : [...results, acceptRow(1, { eligible: false, reasons: [{ code: 'ACCEPT_STAGE_UNAVAILABLE', message: 'Synthetic second node' }] })]
  const api = await open(page, state(paddedResults.length), {
    [acceptPath + '/preflight']: response({ results: paddedResults }), ...handlers,
  })
  await openFlowBatchDialog(page, 'accept')
  return api
}

async function fillAcceptance(page: Page) {
  await byAccept(page, 'select-all').click()
  for (const check of [...checks, 'attested']) await byAccept(page, check).click()
  await notesField(page).fill('Synthetic boot and device evidence')
}

test('C5: select only eligible nodes and gate acceptance on each item, RAID, and notes budget', async ({ page }) => {
  const results = [
    acceptRow(0), acceptRow(1, { storageMode: 'raid1' }),
    acceptRow(2, { eligible: false, reasons: [{ code: 'ACCEPT_STAGE_UNAVAILABLE', message: 'Synthetic deployment still running' }] }),
  ]
  const api = await accept(page, {
    [acceptPath]: response({ results: [{ nodeUuid: nodeId(0), ok: true }, { nodeUuid: nodeId(1), ok: true }] }),
  }, results)
  const by = (id: string) => byAccept(page, id)
  expect(api.at(acceptPath + '/preflight')).toEqual([{
    path: acceptPath + '/preflight', method: 'POST', body: { nodeUuids: results.map(row => row.nodeUuid) },
  }])
  await by('select-all').click()
  for (const i of [0, 1]) await expect(by('check-' + nodeId(i)).getByRole('checkbox')).toBeChecked()
  const blocked = by('check-' + nodeId(2)).getByRole('checkbox')
  await expect(blocked).toBeDisabled()
  await expect(blocked).not.toBeChecked()
  await expect(by('node-' + nodeId(1))).toContainText('OS RAID1')
  await expect(by('raid')).toBeVisible()

  const notes = notesField(page)
  const submit = by('submit')
  const suffix = '（批次驗收，共 2 台）'
  const maximum = 2000 - suffix.length
  await expect(by('notes-suffix')).toContainText(suffix)
  await expect(by('notes-suffix')).toContainText(String(maximum))
  await expect(notes).toHaveAttribute('maxlength', String(maximum))
  await notes.fill('  ab  ')
  for (const check of [...checks, 'raid', 'attested']) {
    await expect(submit).toBeDisabled()
    await by(check).click()
  }
  await expect(submit).toBeDisabled()
  await notes.fill(' abc ')
  await expect(submit).toBeEnabled()
  for (const check of [...checks, 'raid', 'attested']) {
    await by(check).click()
    await expect(submit).toBeDisabled()
    await by(check).click()
    await expect(submit).toBeEnabled()
  }
  const maxNotes = 'x'.repeat(maximum)
  await notes.fill(maxNotes + 'too long')
  await expect(notes).toHaveValue(maxNotes)
  await submit.click()
  await expect(by('result-' + nodeId(0))).toContainText('成功')
  expect(api.at(acceptPath)).toEqual([{
    path: acceptPath, method: 'POST', body: {
      members: [{ nodeUuid: nodeId(0) }, { nodeUuid: nodeId(1) }], ...attestation, raid: true, notes: maxNotes,
    },
  }])
})

test('C5/C6: direct-only payload omits RAID; repeated clicks send once and closing refreshes state', async ({ page }) => {
  let release!: () => void
  const responseGate = new Promise<void>(resolve => { release = resolve })
  const api = await accept(page, {
    [acceptPath]: async route => {
      await responseGate
      await route.fulfill({ json: { results: [{ nodeUuid: nodeId(0), ok: true }] } })
    },
  })
  await fillAcceptance(page)
  await expect(byAccept(page, 'raid')).toHaveCount(0)
  const submit = byAccept(page, 'submit')
  await expect(submit).toBeEnabled()
  try {
    await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click() })
    await expect(submit).toBeDisabled()
    await expect.poll(() => api.at(acceptPath).length).toBe(1)
  } finally {
    release()
  }
  await expect(byAccept(page, 'result-' + nodeId(0))).toContainText('驗收紀錄已寫入')
  expect(api.at(acceptPath)).toEqual([{
    path: acceptPath, method: 'POST',
    body: { members: [{ nodeUuid: nodeId(0) }], ...attestation, notes: 'Synthetic boot and device evidence' },
  }])
  const before = api.at('state').length
  await byAccept(page, 'close').click()
  await expect(byAccept(page, 'dialog')).toBeHidden()
  await expect.poll(() => api.at('state').slice(before).some(call => call.method === 'GET')).toBe(true)
})

test('C6: per-node failures, retry subset, and request-level 4xx', async ({ page }) => {
  let attempt = 0
  const api = await accept(page, {
    [acceptPath]: route => ++attempt === 1
      ? route.fulfill({ json: { results: [
          { nodeUuid: nodeId(0), ok: true },
          { nodeUuid: nodeId(1), ok: false, code: 'CYCLE_CHANGED', message: 'Synthetic cycle changed' },
          { nodeUuid: nodeId(2), ok: false, code: 'BATCH_ACCEPT_RAID_REQUIRED', message: 'Synthetic RAID check required' },
        ] } })
      : route.fulfill({ status: 409, json: { error: 'Synthetic batch acceptance conflict' } }),
  }, [acceptRow(0), acceptRow(1), acceptRow(2)])
  await fillAcceptance(page)
  const by = (id: string) => byAccept(page, id)
  await by('submit').click()
  await expect(by('result-' + nodeId(0))).toContainText('成功')
  await expect(by('result-' + nodeId(1))).toContainText('CYCLE_CHANGED')
  await expect(by('result-' + nodeId(1))).toContainText('Synthetic cycle changed')
  await expect(by('result-' + nodeId(2))).toContainText('BATCH_ACCEPT_RAID_REQUIRED')
  await expect(by('result-' + nodeId(2))).toContainText('Synthetic RAID check required')
  await by('retry').click()
  await expect.poll(() => api.at(acceptPath + '/preflight').length).toBe(2)
  await expect(by('check-' + nodeId(1)).getByRole('checkbox')).toBeChecked()
  await expect(by('check-' + nodeId(2)).getByRole('checkbox')).toBeChecked()
  await expect(by('check-' + nodeId(0)).getByRole('checkbox')).not.toBeChecked()
  await by('submit').click()
  await expect(by('error')).toContainText('Synthetic batch acceptance conflict')
  expect(api.at(acceptPath)[1]?.body).toEqual({
    members: [{ nodeUuid: nodeId(1) }, { nodeUuid: nodeId(2) }], ...attestation, notes: 'Synthetic boot and device evidence',
  })
})

const cycleRows: BatchCyclePreflightNode[] = [
  { nodeUuid: nodeId(0), cycleNumber: 3, eligible: true, reasons: [] },
  { nodeUuid: nodeId(1), cycleNumber: 8, eligible: true, reasons: [] },
  { nodeUuid: nodeId(2), cycleNumber: 2, eligible: false, reasons: [{ code: 'CYCLE_NOT_READY', message: 'Synthetic recycle receipt missing for node C' }] },
]

test('D7: show cycle preflight reason, submit frozen cycle numbers, and show per-node results', async ({ page }) => {
  const api = await open(page, state(3), {
    [cyclePath + '/preflight']: response({ results: cycleRows }),
    [cyclePath]: response({ results: [
      { nodeUuid: nodeId(0), ok: true },
      { nodeUuid: nodeId(1), ok: false, code: 'CYCLE_CHANGED', message: 'Synthetic cycle changed for node B' },
    ] }),
  })
  const by = (id: string) => byCycle(page, id)
  await openFlowBatchDialog(page, 'cycle')
  await expect(by('reasons-' + nodeId(2))).toContainText('CYCLE_NOT_READY')
  await expect(by('reasons-' + nodeId(2))).toContainText('Synthetic recycle receipt missing for node C')
  await expect(by('check-' + nodeId(2)).getByRole('checkbox')).toBeDisabled()
  await by('select-all').click()
  await expect(by('node-' + nodeId(0))).toContainText('第 3 輪')
  await expect(by('node-' + nodeId(1))).toContainText('第 8 輪')
  await expect(by('submit')).toBeDisabled()
  await by('confirm').click()
  await by('submit').click()
  await expect(by('result-' + nodeId(0))).toContainText('成功')
  await expect(by('result-' + nodeId(1))).toContainText('CYCLE_CHANGED')
  await expect(by('result-' + nodeId(1))).toContainText('輪次已改變，請重新檢查')
  expect(api.at(cyclePath + '/preflight')).toEqual([{
    path: cyclePath + '/preflight', method: 'POST', body: { nodeUuids: cycleRows.map(row => row.nodeUuid) },
  }])
  expect(api.at(cyclePath)).toEqual([{
    path: cyclePath, method: 'POST', body: {
      members: [{ nodeUuid: nodeId(0), expectedCycleNumber: 3 }, { nodeUuid: nodeId(1), expectedCycleNumber: 8 }],
      confirmed: true,
    },
  }])
})

for (const kind of ['accept', 'cycle'] as const) {
  test('F12: ' + kind + ' mobile English layout in dark theme without overflow', async ({ page }) => {
    const results = kind === 'accept'
      ? [acceptRow(0, { storageMode: 'raid1' }), acceptRow(1, { eligible: false, reasons: [{ code: 'ACCEPT_STAGE_UNAVAILABLE', message: 'Synthetic second node' }] })]
      : cycleRows
    await open(page, state(results.length), { ['batch/' + kind + '/preflight']: response({ results }) })
    await mobileEnglishDark(page)
    const by = (id: string) => page.getByTestId('batch-' + kind + '-' + id)
    await openFlowBatchDialog(page, kind)
    await by('select-all').click()
    await expect(by(kind === 'accept' ? 'raid' : 'confirm')).toBeVisible()
    if (kind === 'cycle') await expect(by('dialog')).not.toContainText(noHan)
    else {
      await expect(by('dialog')).toContainText('Batch Acceptance')
      await expect(by('dialog')).not.toContainText(noHan)
    }
    await noOverflow(page, 'batch-' + kind + '-dialog')
  })
}

test('F12: English acceptance dialog contains no Chinese text', async ({ page }) => {
  const results = [acceptRow(0, { storageMode: 'raid1' }), acceptRow(1, { eligible: false, reasons: [{ code: 'ACCEPT_STAGE_UNAVAILABLE', message: 'Synthetic second node' }] })]
  await open(page, state(results.length), { [acceptPath + '/preflight']: response({ results }) })
  await page.getByTestId('language-toggle').click()
  await openFlowBatchDialog(page, 'accept')
  await byAccept(page, 'select-all').click()
  await expect(byAccept(page, 'dialog')).not.toContainText(noHan)
})

/* ---------- T192 S3b: shared BatchLocalShell ---------- */

test('T192 selected count and submit list only count ticked machines that are still eligible', async ({ page }) => {
  // Node A eligible, node B ticked then demoted by a later preflight, node C always ineligible.
  const initialRows = [
    acceptRow(0),
    acceptRow(1, { storageMode: 'raid1' }),
    acceptRow(2, { eligible: false, reasons: [{ code: 'ACCEPT_STAGE_UNAVAILABLE', message: 'Synthetic deployment still running' }] }),
  ]
  let demote = false
  const api = await accept(page, {
    [acceptPath]: response({ results: [{ nodeUuid: nodeId(0), ok: true }] }),
    [acceptPath + '/preflight']: route => route.fulfill({ json: {
      results: (demote ? initialRows.map(row => row.nodeUuid === nodeId(1) ? { ...row, eligible: false, reasons: [{ code: 'ALREADY_ACCEPTED', message: 'ALREADY_ACCEPTED' }] } : row) : initialRows),
    } }),
  }, initialRows)
  const by = (id: string) => byAccept(page, id)
  const counter = by('selected-count')

  // Select all eligible -> counter shows 2 / 3, ineligible checkbox stays off.
  await by('select-all').click()
  await expect(counter).toContainText('已選 2 / 3 台')
  await expect(by('check-' + nodeId(2)).getByRole('checkbox')).toBeDisabled()

  // Re-run preflight with B demoted: B stays ticked in the map but the counter
  // and the submit list must now only include A.
  demote = true
  await by('preflight-reload').click()
  await expect(by('reasons-' + nodeId(1))).toContainText('ALREADY_ACCEPTED')
  await expect(counter).toContainText('已選 1 / 3 台')
  await expect(by('check-' + nodeId(1)).getByRole('checkbox')).toBeDisabled()

  // Submit sends only the currently eligible ticked machine.
  for (const check of [...checks, 'attested']) await by(check).click()
  await notesField(page).fill('Synthetic retry evidence')
  await by('submit').click()
  await expect(by('result-' + nodeId(0))).toContainText('成功')
  expect(api.at(acceptPath)).toEqual([{
    path: acceptPath, method: 'POST',
    body: { members: [{ nodeUuid: nodeId(0) }], ...attestation, notes: 'Synthetic retry evidence' },
  }])
})

test('T192 cycle preflight failure keeps ineligible machines out of the submit list', async ({ page }) => {
  // C is ineligible from the start; D loses eligibility after being ticked.
  const rows: BatchCyclePreflightNode[] = [
    { nodeUuid: nodeId(0), cycleNumber: 3, eligible: true, reasons: [] },
    { nodeUuid: nodeId(1), cycleNumber: 8, eligible: true, reasons: [] },
    { nodeUuid: nodeId(2), cycleNumber: 2, eligible: false, reasons: [{ code: 'CYCLE_NOT_READY', message: 'Synthetic recycle receipt missing for node C' }] },
  ]
  let demote = false
  const api = await open(page, state(3), {
    [cyclePath + '/preflight']: route => route.fulfill({ json: {
      results: demote
        ? [rows[0]!, { ...rows[1]!, eligible: false, reasons: [{ code: 'CYCLE_NOT_READY', message: 'Synthetic demotion' }] }, rows[2]!]
        : rows,
    } }),
    [cyclePath]: response({ results: [{ nodeUuid: nodeId(0), ok: true }] }),
  })
  const by = (id: string) => byCycle(page, id)
  const counter = by('selected-count')
  await openFlowBatchDialog(page, 'cycle')
  await by('select-all').click()
  await expect(counter).toContainText('已選 2 / 3 台')

  demote = true
  await by('preflight-reload').click()
  await expect(counter).toContainText('已選 1 / 3 台')
  await by('confirm').click()
  await by('submit').click()
  await expect(by('result-' + nodeId(0))).toContainText('成功')
  expect(api.at(cyclePath)).toEqual([{
    path: cyclePath, method: 'POST', body: {
      members: [{ nodeUuid: nodeId(0), expectedCycleNumber: 3 }],
      confirmed: true,
    },
  }])
})
