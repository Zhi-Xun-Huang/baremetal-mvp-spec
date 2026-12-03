import { test, expect, type Page, type Route } from '@playwright/test'
import type { BatchDeployBatch, BatchDeployPlan, BatchMemberStatus, BatchPreflightNode, BatchRunStatus, DemoState, OsImage } from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })
// Stop application timers before Playwright disposes route handlers; otherwise
// a final scheduled poll can escape interception during page teardown.
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

// All requests to the application API terminate here. No real backend, machine,
// credentials, stored state, or OpenStack endpoint is involved.
const TEMPLATE = '#cloud-config\n# SYN-TEMPLATE-SECRET-44\nusers: []\n'
const statuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
const image = (id = 'image-A'): OsImage => ({ id, name: id, distro: 'rocky', variant: 'driver-ready', architecture: 'x86_64', sha512: 'a'.repeat(128), virtualSizeBytes: 1000, minDiskGiB: 1, approvalSource: 'synthetic', architectureSource: 'synthetic' })
const target = (suffix = 'A') => ({ kind: 'disk' as const, memberWwns: ['wwn-' + suffix] })
function state(): DemoState {
  const machine: DemoState['machine'] = { id: 'node-A', name: 'node-A', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A', managementIp: '10.0.0.1', deploymentIp: '10.0.0.11', mac: '02:00:00:00:00:01', bmcUrl: '', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: ['A','B'].map(s => ({ model: 'SSD-' + s, serial: 'serial-' + s, wwn: 'wwn-' + s, sizeBytes: 1e12, role: 'OS' })), provisionState: 'available', powerState: 'power off', lastError: null, raidInterface: 'software', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  return { fleetEnabled: true, machine, connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false }, capabilities: { hardwareEnabled: true, batchDeploy: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '' }, stages: [{ id: 'deploy', title: '部署作業系統', buttonLabel: '部署作業系統', description: '部署作業系統', reason: '', destructive: true, enabled: true, status: 'ready' }], jobs: [], evidence: [], quarantine: false, updatedAt: new Date().toISOString(), assets: [machine, { ...machine, id: 'node-B', name: 'node-B', deploymentIp: '10.0.0.12', mac: '02:00:00:00:00:02' }].map(machine => ({ machine, readOnly: false, note: '' })), catalog: { images: [image(), image('image-B')], checkedAt: new Date().toISOString(), error: null, notice: '' } }
}
function preflight(): BatchPreflightNode[] {
  return ['node-A','node-B'].map(nodeUuid => ({ nodeUuid, eligible: true, reasons: [], warnings: [], storageMode: 'direct', storageTargets: [target()], configDrive: 'pending-template' }))
}
function plan(index = 1, members = ['node-A']): BatchDeployPlan {
  return { id: 'plan-' + index, action: 'batch_deploy', createdBy: 'synthetic', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(), confirmation: 'DEPLOY 1 NODE (node-A)', digest: String(index).repeat(64), concurrency: 1, templateSha256: 'b'.repeat(64), image: image(), ipaBaseline: {}, members: members.map((nodeUuid, i) => ({ nodeUuid, nodeName: nodeUuid, cycleNumber: 1, profileHash: 'p', snapshotHash: 's', inventoryRun: 'inventory-A', inventoryCapturedAt: new Date().toISOString(), inventoryHash: 'i', storageMode: 'direct', storageTarget: target(), storageReceiptHash: 'r', vifId: 'vif-' + i, ip: '10.0.0.' + (11 + i), mac: '02:00:00:00:00:0' + (i + 1), hostname: 'worker-' + i, configDrive: { sha256: 'c'.repeat(64), sizeBytes: 100 }, warnings: [] })) }
}
function batch(status: BatchRunStatus = 'needs_reconciliation', states: BatchMemberStatus[] = ['unknown','pending']): BatchDeployBatch {
  return { batchId: 'batch-A', planId: 'plan-1', digest: '1'.repeat(64), status, operator: 'synthetic', confirmedAt: new Date().toISOString(), dispatchDeadlineAt: new Date(Date.now() + 3600000).toISOString(), stopReason: null, cancelledAt: null, counts: Object.fromEntries(statuses.map(s => [s, states.filter(v => v === s).length])) as BatchDeployBatch['counts'], unresolvedCount: states.filter(s => ['unknown','pending','running','admitting'].includes(s)).length, reconciling: false, concurrency: 1, image: image(), ipaBaseline: {}, members: states.map((status, i) => ({ ...plan(1, ['node-' + String.fromCharCode(65 + i)]).members[0]!, memberId: 'member-' + i, status, childPlanId: null, jobId: null, resultCode: null, startedAt: null, finishedAt: null, message: null })) }
}
type Call = { path: string; body: any }
type Handler = (route: Route) => Promise<void>
async function api(page: Page, initial = state(), initialBatches: BatchDeployBatch[] = []) {
  // Merged lifecycle flow hosts batch steps and progress board.
  const control = { state: initial, batches: initialBatches, nodes: preflight(), eligible: true, requests: [] as Call[], plans: [] as BatchDeployPlan[], handlers: new Map<string, Handler>(), console: [] as string[], errors: [] as string[] }
  page.on('console', m => control.console.push(m.text()))
  page.on('pageerror', e => control.errors.push(e.message))
  const activeOrigin = test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== activeOrigin) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.replace('/demo-api/', '')
    const body = route.request().postData() ? route.request().postDataJSON() : undefined
    control.requests.push({ path, body })
    if (control.handlers.has(path)) return control.handlers.get(path)!(route)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: control.state } })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: control.batches, defaultTemplate: TEMPLATE } })
    if (path === 'batch-deploy/preflight') return route.fulfill({ json: { imageId: body.imageId, eligible: control.nodes.every(n => n.eligible), nodes: control.nodes } })
    if (path === 'batch-deploy/plans') {
      const next = plan(control.plans.length + 1, body.members.map((m: any) => m.nodeUuid))
      next.image = image(body.imageId)
      next.members.forEach((m, i) => { m.storageTarget = body.members[i].storageTarget })
      control.plans.push(next)
      return route.fulfill({ json: { eligible: control.eligible, plan: control.eligible ? next : null, nodes: control.nodes } })
    }
    if (path === 'batch-deploy/execute') return route.fulfill({ status: 202, json: { batchId: 'batch-A' } })
    if (path.startsWith('batch-deploy/batches/')) return route.fulfill({ json: control.batches[0] })
    return route.fulfill({ json: control.state })
  })
  await page.goto('/')
  await expect(page.getByTestId('language-toggle')).toBeVisible()
  if (initial.assets.length >= 2) {
    await page.getByTestId('machine-targets-toggle').click()
    await page.getByTestId('machine-targets-all').click()
    await page.getByTestId('machine-targets-toggle').click()
  }
  return control
}
type Control = Awaited<ReturnType<typeof api>>
const calls = (c: Control, path: string) => c.requests.filter(r => r.path === 'batch-deploy/' + path)
const input = (page: Page, id: string) => page.locator(`[data-testid="${id}"]:is(input,textarea), [data-testid="${id}"] input, [data-testid="${id}"] textarea`).first()
async function choose(page: Page, id: string, label: string | RegExp) {
  await page.getByTestId(id).click()
  await page.getByRole('option', { name: label, exact: typeof label === 'string' }).click()
}
async function select(page: Page) {
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await choose(page, 'batch-image-select', 'image-A')
  const boxA = page.getByTestId('batch-node-node-A').getByRole('checkbox')
  const boxB = page.getByTestId('batch-node-node-B').getByRole('checkbox')
  await expect(boxA).toBeEnabled()
  if (!(await boxA.isChecked())) await page.getByTestId('batch-node-node-A').click()
  if ((await boxB.isEnabled()) && (await boxB.isChecked())) await page.getByTestId('batch-node-node-B').click()
}
async function freeze(page: Page) {
  await select(page)
  await page.getByTestId('batch-plan-create').click()
  await expect(page.getByTestId('batch-plan-review')).toBeVisible()
}
async function consent(page: Page, confirmation = 'DEPLOY 1 NODE (node-A)') {
  await page.getByTestId('batch-confirm-window').click()
  await page.getByTestId('batch-confirm-overwrite').click()
  // No typed code any more: the dialog sends the frozen plan's own code.
  void confirmation
}
async function settled(page: Page) { await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))) }
async function visibility(page: Page, hidden: boolean) {
  // Deterministic browser visibility event; no real background tab interaction.
  await page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')) }, hidden)
}

test.describe('01 feature gate', () => {
  for (const enabled of [false, undefined]) test(`batchDeploy=${enabled}: no entry, board, or batch requests`, async ({ page }) => {
    await page.clock.install()
    const s = state(); s.capabilities.batchDeploy = enabled
    const c = await api(page, s, [batch()])
    await page.clock.runFor(12000)
    await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
    await expect(page.getByTestId('batch-board')).toHaveCount(0)
    expect(c.requests.filter(r => r.path.startsWith('batch-deploy/'))).toEqual([])
  })
})

test('02 eligibility, warnings, explicit multi-disk choice and single-node concurrency', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.warnings = [{ code: 'BURNIN_WARN', message: 'synthetic warning' }]
  c.nodes[0]!.storageTargets.push(target('B'))
  c.nodes[1]!.eligible = false; c.nodes[1]!.reasons = [{ code: 'NODE_NOT_READY', message: 'not ready' }]
  await select(page)
  await expect(page.getByTestId('batch-node-node-B').locator('input')).toBeDisabled()
  await expect(page.getByTestId('batch-reasons-node-B')).toContainText('NODE_NOT_READY')
  await expect(page.getByTestId('batch-warnings-node-A')).toContainText('BURNIN_WARN')
  await expect(page.getByTestId('batch-node-node-A').locator('input')).toBeChecked()
  await expect(page.getByTestId('batch-target-node-A')).not.toContainText('serial-A')
  await expect(page.getByTestId('batch-plan-create')).toBeDisabled()
  await choose(page, 'batch-target-node-A', /serial-B/)
  await expect(page.getByTestId('batch-plan-create')).toBeEnabled()
  await page.getByTestId('batch-plan-create').click()
  expect(calls(c, 'plans')[0]!.body.members).toEqual([{ nodeUuid: 'node-A', storageTarget: target('B') }])
  expect(calls(c, 'plans')[0]!.body.concurrency).toBe(1)
})

test('02 concurrency has no control and follows the selection up to two', async ({ page }) => {
  const c = await api(page); await select(page)
  await expect(page.getByTestId('batch-concurrency-1')).toHaveCount(0)
  await expect(page.getByText('同時部署上限')).toHaveCount(0)
  await page.getByTestId('batch-node-node-B').click()
  await page.getByTestId('batch-plan-create').click()
  await expect.poll(() => calls(c, 'plans').length).toBe(1)
  expect(calls(c, 'plans')[0]!.body.members).toHaveLength(2)
  expect(calls(c, 'plans')[0]!.body.concurrency).toBe(2)
})

test('02 recheck reruns preflight in place and clears a stale reason', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false; c.nodes[1]!.reasons = [{ code: 'SNAPSHOT_REFRESH_REQUIRED', message: 'stale' }]
  await select(page)
  await expect(page.getByTestId('batch-reasons-node-B')).toContainText('SNAPSHOT_REFRESH_REQUIRED')
  await expect.poll(() => calls(c, 'preflight').length).toBe(1)
  c.nodes[1]!.eligible = true; c.nodes[1]!.reasons = []
  await page.getByTestId('batch-preflight-refresh').click()
  await expect.poll(() => calls(c, 'preflight').length).toBe(2)
  await expect(page.getByTestId('batch-node-node-B').locator('input')).toBeEnabled()
  await expect(page.getByTestId('batch-node-node-A').locator('input')).toBeChecked()
})

for (const width of [1280, 390]) test(`02 image select and reload button share one row at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 })
  await api(page); await select(page)
  const a = (await page.getByTestId('batch-image-select').boundingBox())!, b = (await page.getByTestId('batch-images-refresh').boundingBox())!
  expect(Math.abs((a.y + a.height / 2) - (b.y + b.height / 2))).toBeLessThan(4)
  expect(a.x + a.width).toBeLessThanOrEqual(b.x)
})

test('03 ineligible plan stays in selection with per-node reasons', async ({ page }) => {
  const c = await api(page); await select(page)
  c.eligible = false; c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'INVENTORY_STALE', message: 'stale' }]
  await page.getByTestId('batch-plan-create').click()
  await expect(page.getByTestId('batch-reasons-node-A')).toContainText('INVENTORY_STALE')
  await expect(page.getByTestId('batch-plan-review')).toHaveCount(0)
  await expect(page.getByTestId('batch-dialog-error')).toBeVisible()
  expect(calls(c, 'execute')).toHaveLength(0)
})

test('04 no typed code; maintenance window and disk overwrite consent both gate submit and the frozen code is sent', async ({ page }) => {
  const c = await api(page); await freeze(page)
  const submit = page.getByTestId('batch-confirm-submit')
  await expect(page.getByTestId('batch-confirm-code')).toHaveCount(0)
  await expect(submit).toBeDisabled()
  await page.getByTestId('batch-confirm-window').click(); await expect(submit).toBeDisabled()
  await page.getByTestId('batch-confirm-overwrite').click(); await expect(submit).toBeEnabled()
  await page.getByTestId('batch-confirm-window').click(); await expect(submit).toBeDisabled()
  await page.getByTestId('batch-confirm-window').click(); await page.getByTestId('batch-confirm-overwrite').click(); await expect(submit).toBeDisabled()
  expect(calls(c, 'execute')).toHaveLength(0)
  await page.getByTestId('batch-confirm-overwrite').click(); await submit.click()
  await expect.poll(() => calls(c, 'execute').length).toBe(1)
  expect(calls(c, 'execute')[0]!.body.confirmation).toBe(c.plans.at(-1)!.confirmation)
})
test('04 countdown expires using browser clock, never sends expired plan', async ({ page }) => {
  await page.clock.install(); const c = await api(page); await freeze(page); await consent(page)
  await expect(page.getByTestId('batch-confirm-submit')).toBeEnabled()
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-countdown')).toContainText('到期')
  await expect(page.getByTestId('batch-confirm-submit')).toBeDisabled()
  expect(calls(c, 'execute')).toHaveLength(0)
})

for (const change of ['back', 'image', 'machine', 'target', 'template', 'prefix', 'start', 'pad']) test(`05 ${change} invalidates old frozen plan and resets consent`, async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.storageTargets.push(target('B'))
  await select(page); await choose(page, 'batch-target-node-A', /serial-A/)
  await input(page, 'batch-naming-prefix').fill('worker-')
  await page.getByTestId('batch-plan-create').click(); await consent(page)
  await page.getByTestId('batch-back-select').click()
  await expect(page.getByTestId('batch-confirm-submit')).toHaveCount(0)
  if (change === 'image') await choose(page, 'batch-image-select', 'image-B')
  if (change === 'machine') await page.getByTestId('batch-node-node-B').click()
  if (change === 'target') await choose(page, 'batch-target-node-A', /serial-B/)
  if (change === 'template') await input(page, 'batch-template').fill('#cloud-config\n# changed')
  if (change === 'prefix') await input(page, 'batch-naming-prefix').fill('new-')
  if (change === 'start') await input(page, 'batch-naming-start').fill('5')
  if (change === 'pad') await input(page, 'batch-naming-pad').fill('4')
  await page.getByTestId('batch-plan-create').click()
  await expect(page.getByTestId('batch-plan-review')).toContainText('plan-2')
  await expect(page.getByTestId('batch-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-confirm-submit')).toBeDisabled()
  expect(calls(c, 'execute')).toHaveLength(0)
  await consent(page); await page.getByTestId('batch-confirm-submit').click()
  await expect.poll(() => calls(c, 'execute').length).toBe(1)
  expect(calls(c, 'execute')[0]!.body.digest).toBe('2'.repeat(64))
})

test('06 exact confirmation payload, double click sends once, successful send burns template', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch-deploy/execute', async route => { await gate; await route.fulfill({ status: 202, json: { batchId: 'batch-A' } }) })
  await freeze(page); await consent(page)
  await page.getByTestId('batch-confirm-submit').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click() })
  await expect.poll(() => calls(c, 'execute').length).toBe(1)
  const payload = calls(c, 'execute')[0]!.body
  expect(payload).toEqual({ planId: 'plan-1', digest: '1'.repeat(64), confirmation: c.plans[0]!.confirmation, exclusiveWindow: true, overwriteDisks: true, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  release(); await expect(page.getByTestId('batch-dialog')).not.toBeVisible()
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }))).not.toContain('SYN-TEMPLATE-SECRET-44')
  expect(c.console.join('\n')).not.toContain('SYN-TEMPLATE-SECRET-44')
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('batch-dialog')).toBeVisible()
  await expect(input(page, 'batch-template')).toHaveValue(TEMPLATE)
  expect(c.errors).toEqual([])
})

test('06 network retry reuses key, new plan uses new key', async ({ page }) => {
  const c = await api(page)
  c.handlers.set('batch-deploy/execute', route => route.abort('failed'))
  await freeze(page); await consent(page)
  for (let i = 1; i <= 2; i++) {
    await page.getByTestId('batch-confirm-submit').click()
    await expect.poll(() => calls(c, 'execute').length).toBe(i)
    await expect(page.getByTestId('batch-confirm-submit')).toBeEnabled()
  }
  expect(calls(c, 'execute')[0]!.body.idempotencyKey).toBe(calls(c, 'execute')[1]!.body.idempotencyKey)
  await page.getByTestId('batch-back-select').click(); await page.getByTestId('batch-plan-create').click(); await consent(page)
  await page.getByTestId('batch-confirm-submit').click()
  await expect.poll(() => calls(c, 'execute').length).toBe(3)
  expect(calls(c, 'execute')[2]!.body.idempotencyKey).not.toBe(calls(c, 'execute')[0]!.body.idempotencyKey)
})

test('07 successful send removes a user-edited template from the next dialog and browser persistence', async ({ page }) => {
  const c = await api(page); await select(page)
  const secret = '#cloud-config\n# SYN-EPHEMERAL-TEMPLATE-44'
  await input(page, 'batch-template').fill(secret)
  await page.getByTestId('batch-plan-create').click(); await consent(page); await page.getByTestId('batch-confirm-submit').click()
  await expect(page.getByTestId('batch-dialog')).not.toBeVisible()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('batch-dialog')).toBeVisible()
  await expect(input(page, 'batch-template')).toHaveValue(TEMPLATE)
  const persisted = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]))
  expect(persisted).not.toContain('SYN-EPHEMERAL-TEMPLATE-44'); expect(c.console.join('\n')).not.toContain('SYN-EPHEMERAL-TEMPLATE-44')
})

test('08 every member status, honest counts, mixed outcome, unknown raw code, handoff link, no percentage', async ({ page }) => {
  const b = batch('partial', statuses); b.members[6]!.resultCode = 'FUTURE_SYN_REASON'
  const c = await api(page, state(), [b])
  await expect(page.getByTestId('batch-board')).toContainText('部分完成')
  const labels = ['排隊待派發','派發前核對中','部署執行中','未啟動','部署完成，待交付驗收','部署失敗','結果待核對','已取消']
  for (let i = 0; i < statuses.length; i++) {
    await expect(page.getByTestId('batch-member-node-' + String.fromCharCode(65 + i))).toContainText(labels[i]!)
    await expect(page.getByTestId('batch-count-' + statuses[i])).toContainText('1')
  }
  await expect(page.getByTestId('batch-counts')).toContainText('總計 8 台')
  await expect(page.getByTestId('batch-board')).toContainText('FUTURE_SYN_REASON')
  await expect(page.getByTestId('batch-board')).not.toContainText('%')
  await expect(page.getByTestId('batch-board')).not.toContainText('全部部署完成')
  await page.getByTestId('batch-switch-node-E').click()
  await expect.poll(() => c.requests.filter(r => r.path === 'state').length).toBeGreaterThan(0)
})

for (const status of ['confirmed','dispatching','draining','paused_restart','needs_reconciliation','completed','partial','cancelled','closed_unresolved'] as BatchRunStatus[]) test(`09 board actions at ${status}`, async ({ page }) => {
  const c = await api(page, state(), [batch(status)])
  const active = ['confirmed','dispatching','draining','paused_restart','needs_reconciliation'].includes(status)
  const recovery = ['paused_restart','needs_reconciliation'].includes(status)
  await expect(page.getByTestId('batch-cancel')).toBeEnabled({ enabled: active })
  await expect(page.getByTestId('batch-reconcile')).toBeEnabled({ enabled: recovery })
  await expect(page.getByTestId('batch-close')).toBeEnabled({ enabled: recovery })
  expect(calls(c, 'execute')).toHaveLength(0)
})

test('09 cancel requires a separate confirmation; reconcile only posts an empty body', async ({ page }) => {
  const c = await api(page, state(), [batch()])
  await page.getByTestId('batch-cancel').click()
  await expect(page.getByRole('dialog', { name: '取消尚未開始的機器' })).toBeVisible()
  expect(calls(c, 'batches/batch-A/cancel')).toHaveLength(0)
  await page.getByRole('button', { name: '返回', exact: true }).click()
  await page.getByTestId('batch-cancel').click(); await page.getByRole('button', { name: '確定取消', exact: true }).click()
  await expect.poll(() => calls(c, 'batches/batch-A/cancel').length).toBe(1)
  await page.getByTestId('batch-reconcile').click()
  await expect.poll(() => calls(c, 'batches/batch-A/reconcile').length).toBe(1)
  expect(calls(c, 'batches/batch-A/reconcile')[0]!.body).toEqual({})
})

test('09 reconciling disables recovery; zero unknown disables close', async ({ page }) => {
  const b = batch(); b.reconciling = true
  const c = await api(page, state(), [b])
  await expect(page.getByTestId('batch-reconcile')).toBeDisabled(); await expect(page.getByTestId('batch-close')).toBeDisabled()
  c.batches = [batch('needs_reconciliation', ['succeeded'])]
  await visibility(page, false)
  await expect(page.getByTestId('batch-count-unknown').locator('strong')).toHaveText('0')
  await expect(page.getByTestId('batch-reconcile')).toBeEnabled()
  await expect(page.getByTestId('batch-close')).toBeDisabled()
})

test('09 close consent is exact and stale unknown count cannot be sent', async ({ page }) => {
  await page.clock.install(); const c = await api(page, state(), [batch()])
  await page.getByTestId('batch-close').click()
  await expect(input(page, 'batch-close-code')).toHaveValue('')
  await input(page, 'batch-close-code').fill('CLOSE 1'); await expect(page.getByTestId('batch-close-submit')).toBeDisabled()
  await page.getByTestId('batch-close-ack').click()
  for (const code of ['close 1', 'CLOSE 2', ' CLOSE 1', 'CLOSE 1 ']) { await input(page, 'batch-close-code').fill(code); await expect(page.getByTestId('batch-close-submit')).toBeDisabled() }
  await input(page, 'batch-close-code').fill('CLOSE 1'); await expect(page.getByTestId('batch-close-submit')).toBeEnabled()
  c.batches = [batch('needs_reconciliation', ['unknown','unknown'])]
  await page.clock.runFor(3100)
  await expect(page.getByTestId('batch-count-unknown')).toContainText('2')
  await expect(page.getByTestId('batch-close-submit')).toBeDisabled()
  expect(calls(c, 'batches/batch-A/close')).toHaveLength(0)
  await input(page, 'batch-close-code').fill('CLOSE 2'); await page.getByTestId('batch-close-submit').click()
  await expect.poll(() => calls(c, 'batches/batch-A/close').length).toBe(1)
  expect(calls(c, 'batches/batch-A/close')[0]!.body).toEqual({ acknowledgeUnknown: true, confirmation: 'CLOSE 2' })
})

test('10 no retry, resend or whole-batch rollback controls or affirmative instructions', async ({ page }) => {
  await api(page, state(), [batch()])
  const board = page.getByTestId('batch-board')
  await expect(board.getByRole('button', { name: /重試|重送|回滾|retry|resend|rollback/i })).toHaveCount(0)
  await expect(board).not.toContainText(/整批回滾|重新派發|重新送出部署/)
  // Close explanation explicitly says "不會重送"; that required negative
  // statement is not a resend control or an instruction to resend.
})

test('11 dispatch-disabled confirmed notice and hardware-disabled writes', async ({ page }) => {
  const s = state(); s.capabilities.batchDispatch = false; s.capabilities.hardwareEnabled = false
  const c = await api(page, s, [batch('confirmed')])
  await expect(page.getByTestId('batch-dispatch-disabled-notice')).toContainText('派發功能未開啟')
  await expect(page.getByTestId('batch-dispatch-not-started-notice')).toHaveCount(0)
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  for (const id of ['batch-cancel','batch-reconcile','batch-close']) await expect(page.getByTestId(id)).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch-deploy/') && r.body)).toHaveLength(0)
})

test('11 dispatch enabled but still confirmed tells the operator it did not start', async ({ page }) => {
  await api(page, state(), [batch('confirmed')])
  await expect(page.getByTestId('batch-dispatch-not-started-notice')).toContainText('尚未開始派發')
  await expect(page.getByTestId('batch-dispatch-disabled-notice')).toHaveCount(0)
})

test('11 hardware disabled also prevents otherwise available recovery writes', async ({ page }) => {
  const s = state(); s.capabilities.hardwareEnabled = false
  const c = await api(page, s, [batch()])
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  for (const id of ['batch-cancel','batch-reconcile','batch-close']) await expect(page.getByTestId(id)).toBeDisabled()
  await expect(page.getByTestId('batch-board')).toContainText('操作服務未啟用')
  expect(c.requests.filter(r => r.path.startsWith('batch-deploy/') && r.body)).toHaveLength(0)
})

for (const status of [400,403,404,409,500,'network'] as const) test(`12 plan API ${status} displays error without crash or false success`, async ({ page }) => {
  const c = await api(page)
  c.handlers.set('batch-deploy/plans', route => status === 'network' ? route.abort('failed') : route.fulfill({ status, json: { error: 'SYN_SAFE_ERROR_' + status } }))
  await select(page); await page.getByTestId('batch-plan-create').click()
  await expect(page.getByTestId('batch-dialog-error')).toBeVisible()
  if (status !== 'network' && status !== 500) await expect(page.getByTestId('batch-dialog-error')).toContainText('SYN_SAFE_ERROR_' + status)
  await expect(page.getByTestId('batch-plan-review')).toHaveCount(0)
  await expect(page.getByTestId('batch-dialog-error')).not.toContainText('SYN-TEMPLATE-SECRET-44')
  expect(calls(c, 'execute')).toHaveLength(0); expect(c.errors).toEqual([])
})

for (const status of [400,403,404,409,500,'network'] as const) test(`12 execute API ${status} keeps plan, shows error, never announces a batch`, async ({ page }) => {
  const c = await api(page)
  c.handlers.set('batch-deploy/execute', route => status === 'network' ? route.abort('failed') : route.fulfill({ status, json: { error: 'SYN_EXECUTE_ERROR_' + status } }))
  await freeze(page); await consent(page); await page.getByTestId('batch-confirm-submit').click()
  await expect(page.getByTestId('batch-dialog-error')).toBeVisible()
  if (status !== 'network' && status !== 500) await expect(page.getByTestId('batch-dialog-error')).toContainText('SYN_EXECUTE_ERROR_' + status)
  await expect(page.getByTestId('batch-plan-review')).toBeVisible()
  await expect(page.getByTestId('batch-board')).toHaveCount(0)
  expect(calls(c, 'execute')).toHaveLength(1); expect(c.errors).toEqual([])
})

for (const action of ['cancel','reconcile','close']) test(`12 ${action} API failure stays unresolved and does not claim success`, async ({ page }) => {
  const c = await api(page, state(), [batch()])
  c.handlers.set('batch-deploy/batches/batch-A/' + action, route => route.fulfill({ status: 409, json: { error: 'SYN_ACTION_ERROR' } }))
  await page.getByTestId('batch-' + action).click()
  if (action === 'cancel') await page.getByRole('button', { name: '確定取消', exact: true }).click()
  if (action === 'close') {
    await page.getByTestId('batch-close-ack').click(); await input(page, 'batch-close-code').fill('CLOSE 1')
    await page.getByTestId('batch-close-submit').click()
  }
  await expect(page.getByText('SYN_ACTION_ERROR', { exact: true })).toBeVisible()
  await expect(page.getByTestId('batch-member-node-A')).toContainText('unknown')
  await expect(page.locator('.el-message--success')).toHaveCount(0)
  expect(c.errors).toEqual([])
})

test('12 unsafe backend error must not echo template or internal path', async ({ page }) => {
  const c = await api(page)
  c.handlers.set('batch-deploy/plans', route => route.fulfill({ status: 500, json: { error: 'internal /srv/synthetic/private/plan.json ' + TEMPLATE } }))
  await select(page); await page.getByTestId('batch-plan-create').click()
  await expect(page.getByTestId('batch-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-dialog-error')).not.toContainText('SYN-TEMPLATE-SECRET-44')
  await expect(page.getByTestId('batch-dialog-error')).not.toContainText('/srv/synthetic/private/plan.json')
})

test('12 list failure must be visible rather than silently looking like no batches', async ({ page }) => {
  const c = await api(page)
  c.handlers.set('batch-deploy/batches', route => route.fulfill({ status: 500, json: { error: 'SYN_LIST_ERROR' } }))
  await page.reload()
  await expect(page.getByTestId('batch-list-error')).toBeVisible()
  await expect(page.getByText('SYN_LIST_ERROR', { exact: true })).toHaveCount(0)
})

test('13 unfinished polls, terminal stops, hidden pauses and foreground resumes', async ({ page }) => {
  await page.clock.install(); const c = await api(page, state(), [batch()])
  await expect(page.getByTestId('batch-board')).toBeVisible()
  const before = calls(c, 'batches').length
  await page.clock.runFor(3100); await expect.poll(() => calls(c, 'batches').length).toBe(before + 1)
  await visibility(page, true); const hidden = calls(c, 'batches').length
  await page.clock.runFor(12000); expect(calls(c, 'batches')).toHaveLength(hidden)
  await visibility(page, false); await expect.poll(() => calls(c, 'batches').length).toBe(hidden + 1)
  c.batches = [batch('completed', ['succeeded'])]
  await page.clock.runFor(3100); await expect(page.getByTestId('batch-board')).toContainText('全部部署完成')
  const terminal = calls(c, 'batches').length
  await page.clock.runFor(12000); expect(calls(c, 'batches')).toHaveLength(terminal)
})

test('13 empty list does not poll', async ({ page }) => {
  await page.clock.install(); const c = await api(page)
  await expect.poll(() => calls(c, 'batches').length).toBe(1)
  await page.clock.runFor(15000); expect(calls(c, 'batches')).toHaveLength(1)
})

test('13 delayed list requests do not overlap, even on repeated foreground events', async ({ page }) => {
  await page.clock.install(); const c = await api(page, state(), [batch()])
  let active = 0, maximum = 0, release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch-deploy/batches', async route => { active++; maximum = Math.max(active, maximum); await gate; active--; await route.fulfill({ json: { batches: c.batches, defaultTemplate: TEMPLATE } }) })
  await page.clock.runFor(3100); await expect.poll(() => active).toBe(1)
  await visibility(page, false); await visibility(page, false); await page.clock.runFor(12000)
  expect(maximum).toBe(1); expect(active).toBe(1)
  release(); await expect.poll(() => active).toBe(0)
})

test('14 English and dark mode apply to batch selection, confirmation and board', async ({ page }) => {
  await api(page, state(), [batch('partial', ['succeeded','failed'])])
  const light = await page.getByTestId('batch-board').evaluate(el => getComputedStyle(el).backgroundColor)
  await page.getByTestId('language-toggle').click(); await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('batch-board')).toContainText(/Batch deployment/i)
  const color = await page.getByTestId('batch-board').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(color).not.toBe('rgb(255, 255, 255)')
  expect(color).not.toBe(light)
  await freeze(page)
  await expect(page.getByTestId('batch-confirm-submit')).toContainText(/Confirm/i)
  await expect(page.getByTestId('batch-countdown')).toHaveText(/^Expires in \d+ s$/)
})

test('14 mobile 390px selection, frozen confirmation and board have no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await api(page, state(), [batch('partial', statuses)]); 
  const noOverflow = async () => {
    await settled(page); 
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1); 
    const dialogs = page.locator('.el-dialog:visible')
    for (const dialog of await dialogs.all()) { expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1); }
  }
  await expect(page.getByTestId('batch-board')).toBeVisible(); await noOverflow()
  await select(page); await noOverflow()
  await page.getByTestId('batch-plan-create').click(); await expect(page.getByTestId('batch-plan-review')).toBeVisible(); await noOverflow(); await page.getByTestId('batch-dialog').getByRole('button', { name: '取消', exact: true }).click(); await expect(page.getByTestId('batch-dialog')).not.toBeVisible(); 
})

test('select all checks every eligible machine only and toggles off', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false; c.nodes[1]!.reasons = [{ code: 'NODE_NOT_READY', message: 'not ready' }]
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await choose(page, 'batch-image-select', 'image-A')
  const all = page.getByTestId('batch-select-all')
  await expect(all).toContainText('1')
  if (await all.getByRole('checkbox').isChecked()) await all.click()
  await all.click()
  await expect(page.getByTestId('batch-node-node-A').getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId('batch-node-node-B').getByRole('checkbox')).not.toBeChecked()
  await all.click()
  await expect(page.getByTestId('batch-node-node-A').getByRole('checkbox')).not.toBeChecked()
})
