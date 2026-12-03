import { test, expect, type Page, type Route } from '@playwright/test'
import type { BatchDeployBatch, BatchInspectPlan, BatchInspectPreflightNode, BatchMemberStatus, BatchRunStatus, DemoState } from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

// Copied and adapted from batch-deploy.spec.ts. Every API request terminates in
// this fixture. No backend process, physical machine, credential or stored state.
const allStatuses: BatchMemberStatus[] = ['pending','admitting','running','blocked','succeeded','failed','unknown','cancelled']
function state(count = 3): DemoState {
  const machine: DemoState['machine'] = { id: 'node-A', name: 'node-A', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A', managementIp: '10.0.0.1', deploymentIp: '10.0.0.11', mac: '02:00:00:00:00:01', bmcUrl: '', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  return { fleetEnabled: true, machine, connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false }, capabilities: { hardwareEnabled: true, batchDeploy: true, batchInspect: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '' }, stages: ([
      ['prepare', '準備機器'],
      ['inspect', '硬體盤點'],
      ['erase', '完整磁碟擦除'],
      ['ready', '部署準備'],
      ['deploy', '部署作業系統'],
      ['accept', '交付驗收'],
      ['recycle', '退役回收'],
    ] as const).map(([id, title]) => ({
      id, title, buttonLabel: title, description: title, reason: '', destructive: id === 'erase' || id === 'deploy' || id === 'recycle', enabled: true, status: 'ready' as const,
    })), jobs: [], evidence: [], quarantine: false, updatedAt: new Date().toISOString(), assets: Array.from({ length: count }, (_, i) => ({ machine: { ...machine, id: 'node-' + String.fromCharCode(65 + i), name: 'node-' + String.fromCharCode(65 + i), deploymentIp: '10.0.0.' + (11 + i), mac: '02:00:00:00:00:0' + (i + 1) }, readOnly: false, note: '' })), catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' } }
}
function nodes(count = 3): BatchInspectPreflightNode[] {
  return Array.from({ length: count }, (_, i) => ({ nodeUuid: 'node-' + String.fromCharCode(65 + i), eligible: true, reasons: [], warnings: [], mode: i === 0 ? 'first' : 'refresh', restoreAvailable: i === 2 }))
}
function plan(index = 1, selected = ['node-A']): BatchInspectPlan {
  return { id: 'plan-' + index, action: 'batch_inspect', createdBy: 'synthetic', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString(), confirmation: 'INSPECT ' + selected.length, digest: String(index).repeat(64), concurrency: Math.min(selected.length, 2), ipaBaseline: {}, members: selected.map((nodeUuid, i) => ({ nodeUuid, nodeName: nodeUuid, cycleNumber: 1, profileHash: 'p', snapshotHash: 's', mode: i ? 'refresh' : 'first', restoreAvailable: i === 2, provisionState: i === 2 ? 'available' : 'manageable', warnings: [] })) }
}
function batch(status: BatchRunStatus = 'completed', statuses: BatchMemberStatus[] = ['succeeded']): BatchDeployBatch {
  return { action: 'batch_inspect', batchId: 'batch-inspect-A', planId: 'plan-1', digest: '1'.repeat(64), status, operator: 'synthetic', confirmedAt: new Date().toISOString(), dispatchDeadlineAt: new Date(Date.now() + 3600000).toISOString(), stopReason: null, cancelledAt: null, counts: Object.fromEntries(allStatuses.map(s => [s, statuses.filter(v => v === s).length])) as BatchDeployBatch['counts'], unresolvedCount: statuses.filter(s => ['pending','admitting','running','unknown'].includes(s)).length, reconciling: false, concurrency: 2, ipaBaseline: {}, members: statuses.map((status, i) => ({ ...plan(1, ['node-' + String.fromCharCode(65 + i)]).members[0]!, memberId: 'member-' + i, status, childPlanId: null, jobId: null, resultCode: null, startedAt: null, finishedAt: null, message: status === 'succeeded' ? '盤點完成；新機請切換至該機核定磁碟' : null })) }
}
type Call = { path: string; method: string; body: any }
type Handler = (route: Route) => Promise<void>
async function api(page: Page, initial = state(), batches: BatchDeployBatch[] = []) {
  // Merged lifecycle flow hosts batch steps and progress board.
  const c = { state: initial, batches, nodes: nodes(initial.assets.length), requests: [] as Call[], plans: [] as BatchInspectPlan[], eligible: true, mutatePlan: (_plan: BatchInspectPlan) => {}, handlers: new Map<string, Handler>(), pageErrors: [] as string[], consoleErrors: [] as string[] }
  page.on('pageerror', error => c.pageErrors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') c.consoleErrors.push(message.text()) })
  const activeOrigin = test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== activeOrigin) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length), method = route.request().method()
    const body = route.request().postData() ? route.request().postDataJSON() : undefined
    c.requests.push({ path, method, body })
    if (c.handlers.has(path)) return c.handlers.get(path)!(route)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: c.state } })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: c.batches, defaultTemplate: '' } })
    if (path === 'batch/inspect/preflight') return route.fulfill({ json: { eligible: c.nodes.every(n => n.eligible), nodes: c.nodes } })
    if (path === 'batch/inspect/plans') {
      const next = plan(c.plans.length + 1, body.members.map((m: {nodeUuid: string}) => m.nodeUuid))
      c.mutatePlan(next); c.plans.push(next)
      return route.fulfill({ json: { eligible: c.eligible, nodes: c.nodes, plan: c.eligible ? next : null } })
    }
    if (path === 'batch-deploy/execute') {
      c.batches = [batch('confirmed', c.plans.at(-1)!.members.map(() => 'pending'))]
      return route.fulfill({ status: 202, json: { batchId: 'batch-inspect-A' } })
    }
    if (path.startsWith('batch-deploy/batches/')) return route.fulfill({ json: c.batches[0] })
    return route.fulfill({ json: c.state })
  })
  await page.goto('/'); await expect(page.getByTestId('language-toggle')).toBeVisible()
  if (initial.assets.length >= 2) {
    await page.getByTestId('machine-targets-toggle').click()
    await page.getByTestId('machine-targets-all').click()
    await page.getByTestId('machine-targets-toggle').click()
  }
  return c
}
type Control = Awaited<ReturnType<typeof api>>
const requests = (c: Control, path: string) => c.requests.filter(r => r.path === path)
const input = (page: Page, id: string) => page.locator(`[data-testid="${id}"]:is(input,textarea), [data-testid="${id}"] input, [data-testid="${id}"] textarea`).first()
const row = (page: Page, suffix: string) => page.getByTestId('batch-inspect-node-node-' + suffix)
const checkbox = (page: Page, suffix: string) => row(page, suffix).getByRole('checkbox')
async function checkNode(page: Page, suffix: string) {
  await expect(checkbox(page, suffix)).toBeEnabled()
  // Element Plus intentionally hides the native input; operate its visible label.
  await row(page, suffix).locator('label.el-checkbox').click()
  await expect(checkbox(page, suffix)).toBeChecked()
}
async function openInspect(page: Page, clear = true) {
  await page.getByTestId('phase-inspect').getByRole('button').click()
  if (!clear) return
  const all = page.getByTestId('batch-inspect-select-all')
  await expect(all.getByRole('checkbox')).toBeEnabled()
  if (await all.getByRole('checkbox').isChecked()) await all.click()
}
async function select(page: Page, selected = ['A']) {
  await openInspect(page, true)
  for (const suffix of selected) await checkNode(page, suffix)
}
async function freeze(page: Page, selected = ['A']) {
  await select(page, selected); await page.getByTestId('batch-inspect-plan-create').click()
  await expect(page.getByTestId('batch-inspect-review')).toBeVisible()
}
async function consent(page: Page, code = 'INSPECT 1') {
  await page.getByTestId('batch-inspect-confirm-window').click()
  // No typed code any more: the dialog sends the frozen plan's own code.
  void code
}
async function noOverflow(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  for (const dialog of await page.locator('.el-dialog:visible').all()) expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}

for (const flag of [false, undefined]) test(`01 inspect gate ${flag} disables multi-target entry and sends zero inspect API`, async ({ page }) => {
  await page.clock.install(); const s = state(); s.capabilities.batchInspect = flag
  const c = await api(page, s); await page.clock.runFor(10000)
  await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/inspect/'))).toEqual([])
})
test('01 no machines hides batch bar and multi-target labels and sends zero inspect API', async ({ page }) => {
  const c = await api(page, state(0))
  await expect(page.getByTestId('flow-batch-bar')).toHaveCount(0)
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  for (const id of ['phase-prepare', 'phase-inspect', 'phase-erase', 'phase-ready', 'phase-deploy', 'phase-accept', 'phase-recycle']) {
    await expect(page.getByTestId(id).getByRole('button')).not.toContainText(/（\d+ 台）/)
  }
  expect(c.requests.filter(r => r.path.startsWith('batch/inspect/'))).toEqual([])
})
test('01 inspect-only capability enables inspect independently of deploy capability', async ({ page }) => {
  const s = state(); s.capabilities.batchDeploy = false
  await api(page, s); await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
})
test('02 hardware disabled prevents opening', async ({ page }) => {
  const s = state(); s.capabilities.hardwareEnabled = false
  const c = await api(page, s); await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/inspect/'))).toEqual([])
})
for (const owner of ['selected','other']) test(`02 running job on ${owner} machine leaves entry matching batch deploy; per-node preflight decides`, async ({ page }) => {
  const s = state()
  if (owner === 'selected') s.jobs = [{ id: 'job-A', action: 'inspect', title: 'Synthetic', status: 'running', createdAt: new Date().toISOString(), finishedAt: null, events: [], result: '' }]
  else s.fleetBlockers = [{ nodeUuid: 'node-B', nodeName: 'node-B', jobId: 'job-B', action: 'inspect', status: 'running' }]
  const c = await api(page, s)
  await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeEnabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/inspect/'))).toEqual([])
})

test('03 opening sends exactly one whole-fleet preflight; loading blocks planning', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch/inspect/preflight', async route => { await gate; await route.fulfill({ json: { eligible: true, nodes: c.nodes } }) })
  await openInspect(page, false)
  await expect.poll(() => requests(c, 'batch/inspect/preflight').length).toBe(1)
  expect(requests(c, 'batch/inspect/preflight')[0]).toEqual({ path: 'batch/inspect/preflight', method: 'POST', body: { nodeUuids: ['node-A','node-B','node-C'] } })
  await expect(page.getByTestId('batch-inspect-plan-create')).toBeDisabled()
  await expect(checkbox(page, 'A')).toBeDisabled()
  release(); await expect(checkbox(page, 'A')).toBeEnabled()
  expect(requests(c, 'batch/inspect/preflight')).toHaveLength(1)
})
test('04 each machine shows first, refresh, and available-restoring refresh', async ({ page }) => {
  await api(page); await openInspect(page, false)
  await expect(row(page, 'A')).toContainText('node-A'); await expect(row(page, 'A')).toContainText('首次盤點')
  await expect(row(page, 'B')).toContainText('重新盤點'); await expect(row(page, 'B')).not.toContainText('恢復 available')
  await expect(row(page, 'C')).toContainText('重新盤點（完成後恢復 available）')
})
test('05 ineligible reasons and unknown codes show; warnings remain selectable', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'INSPECT_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }, { code: 'SYN_FUTURE_CODE', message: 'SYN_FUTURE_CODE' }]
  c.nodes[1]!.warnings = [{ code: 'BURNIN_WARN', message: 'warning' }]
  await openInspect(page, true)
  await expect(checkbox(page, 'A')).toBeDisabled()
  await expect(page.getByTestId('batch-inspect-reasons-node-A')).toContainText('本次流程已完成此步驟。（INSPECT_STAGE_UNAVAILABLE）')
  await expect(page.getByTestId('batch-inspect-reasons-node-A')).toContainText('SYN_FUTURE_CODE')
  await expect(row(page, 'B')).toContainText('BURNIN_WARN'); await checkNode(page, 'B')
})
test('06 recheck clears newly ineligible selections and updates selected count', async ({ page }) => {
  const c = await api(page); await select(page, ['A','B'])
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await page.getByTestId('batch-inspect-recheck').click()
  await expect.poll(() => requests(c, 'batch/inspect/preflight').length).toBe(2)
  await expect(checkbox(page, 'A')).not.toBeChecked(); await expect(checkbox(page, 'B')).toBeChecked()
  await expect(page.getByTestId('batch-inspect-dialog')).toContainText('已選 1 / 3 台')
})
for (const failure of ['500','network']) test(`07 preflight ${failure} shows sanitized error and removes stale eligibility`, async ({ page }) => {
  const c = await api(page); c.nodes[0]!.warnings = [{ code: 'SYN_STALE_WARNING', message: 'SYN_STALE_WARNING' }]
  await select(page); await expect(row(page, 'A')).toContainText('SYN_STALE_WARNING')
  c.handlers.set('batch/inspect/preflight', route => failure === 'network' ? route.abort('failed') : route.fulfill({ status: 500, json: { error: 'SYN_INTERNAL /srv/synthetic/private/file' } }))
  await page.getByTestId('batch-inspect-recheck').click()
  await expect(page.getByTestId('batch-inspect-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-inspect-dialog-error')).not.toContainText(/SYN_INTERNAL|\/srv\/synthetic/)
  await expect(row(page, 'A')).not.toContainText('SYN_STALE_WARNING')
  await expect(row(page, 'A')).not.toContainText('首次盤點')
  await expect(checkbox(page, 'A')).toBeDisabled(); await expect(page.getByTestId('batch-inspect-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/inspect/plans')).toHaveLength(0)
})
test('08 no selection cannot create plan', async ({ page }) => {
  const c = await api(page); await openInspect(page, true)
  await expect(checkbox(page, 'A')).toBeEnabled(); await expect(page.getByTestId('batch-inspect-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/inspect/plans')).toHaveLength(0)
})
for (const count of [1,2,3]) test(`09 ${count} selected sends only members and bounded concurrency`, async ({ page }) => {
  const c = await api(page), selected = ['A','B','C'].slice(0, count)
  await freeze(page, selected)
  expect(requests(c, 'batch/inspect/plans')[0]!.body).toEqual({ members: selected.map(s => ({ nodeUuid: 'node-' + s })), concurrency: Math.min(count, 2) })
})
test('10 ineligible plan stays in selection, updates reasons and unchecks node', async ({ page }) => {
  const c = await api(page); await select(page)
  c.eligible = false; c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'SNAPSHOT_REFRESH_REQUIRED', message: 'stale' }]
  await page.getByTestId('batch-inspect-plan-create').click()
  await expect(page.getByTestId('batch-inspect-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-inspect-review')).toHaveCount(0)
  await expect(checkbox(page, 'A')).not.toBeChecked()
  await expect(page.getByTestId('batch-inspect-reasons-node-A')).toContainText('SNAPSHOT_REFRESH_REQUIRED')
})
test('11 review trusts frozen server identity, mode, state and warnings', async ({ page }) => {
  const c = await api(page)
  c.mutatePlan = p => { Object.assign(p.members[0]!, { nodeName: 'frozen-node-X', mode: 'refresh', restoreAvailable: true, provisionState: 'frozen-state' }); p.members[0]!.warnings = [{ code: 'SYN_FROZEN_WARNING', message: 'SYN_FROZEN_WARNING' }] }
  await freeze(page)
  const review = page.getByTestId('batch-inspect-review')
  for (const value of ['frozen-node-X','frozen-state','重新盤點（完成後恢復 available）','SYN_FROZEN_WARNING']) await expect(review).toContainText(value)
  await expect(review.locator('.batch-plan-member-chain')).not.toContainText('node-A')
})
test('12 confirmation explains operation, exclusivity, failure policy and concurrency', async ({ page }) => {
  await api(page); await freeze(page, ['A','B'])
  const review = page.getByTestId('batch-inspect-review')
  for (const text of ['開機進入 IPA','不擦除磁碟','不部署','其他機器的單機操作暫停','失敗的機器不會自動重試','同時盤點：2 台']) await expect(review).toContainText(text)
})
test('13 no typed code; the maintenance window alone gates submit and the frozen code is sent', async ({ page }) => {
  const c = await api(page); await freeze(page)
  const submit = page.getByTestId('batch-inspect-confirm-submit')
  await expect(page.getByTestId('batch-inspect-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-inspect-review')).not.toContainText('確認碼')
  await expect(submit).toBeDisabled()
  await page.getByTestId('batch-inspect-confirm-window').click(); await expect(submit).toBeEnabled()
  await page.getByTestId('batch-inspect-confirm-window').click(); await expect(submit).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
  await page.getByTestId('batch-inspect-confirm-window').click(); await submit.click()
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(requests(c, 'batch-deploy/execute')[0]!.body.confirmation).toBe('INSPECT 1')
})
test('14 expired countdown refuses confirmation', async ({ page }) => {
  await page.clock.install(); const c = await api(page); await freeze(page); await consent(page)
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-inspect-countdown')).toContainText('到期')
  await expect(page.getByTestId('batch-inspect-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('15-16 exact execute payload without disk consent; double click submits once', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch-deploy/execute', async route => { await gate; await route.fulfill({ status: 202, json: { batchId: 'batch-inspect-A' } }) })
  await freeze(page); await consent(page)
  await page.getByTestId('batch-inspect-confirm-submit').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click() })
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(requests(c, 'batch-deploy/execute')[0]!.body).toEqual({ planId: 'plan-1', digest: '1'.repeat(64), confirmation: 'INSPECT 1', exclusiveWindow: true, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  release(); await expect(page.getByTestId('batch-inspect-dialog')).not.toBeVisible()
})
test('17 network retry keeps key and a new plan changes key', async ({ page }) => {
  const c = await api(page); c.handlers.set('batch-deploy/execute', route => route.abort('failed'))
  await freeze(page); await consent(page)
  for (let n = 1; n <= 2; n++) { await page.getByTestId('batch-inspect-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(n); await expect(page.getByTestId('batch-inspect-confirm-submit')).toBeEnabled() }
  const sent = requests(c, 'batch-deploy/execute')
  expect(sent[0]!.body.idempotencyKey).toBe(sent[1]!.body.idempotencyKey)
  await page.getByTestId('batch-inspect-back').click(); await page.getByTestId('batch-inspect-plan-create').click(); await consent(page)
  await page.getByTestId('batch-inspect-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(3)
  expect(requests(c, 'batch-deploy/execute')[2]!.body.idempotencyKey).not.toBe(sent[0]!.body.idempotencyKey)
})
test('18 back invalidates old plan and resets maintenance and code', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page)
  await page.getByTestId('batch-inspect-back').click()
  await expect(page.getByTestId('batch-inspect-review')).toHaveCount(0)
  await checkNode(page, 'B'); await page.getByTestId('batch-inspect-plan-create').click()
  await expect(page.getByTestId('batch-inspect-review')).toContainText('plan-2')
  await expect(page.getByTestId('batch-inspect-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-inspect-confirm-window').getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId('batch-inspect-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('19 success closes dialog and loads inspect board', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page); await page.getByTestId('batch-inspect-confirm-submit').click()
  await expect(page.getByTestId('batch-inspect-dialog')).not.toBeVisible()
  await expect(page.getByTestId('batch-board')).toContainText('批次盤點看板')
  expect(c.pageErrors).toEqual([])
})

test('20 deploy board title remains deploy while inspect title is distinct', async ({ page }) => {
  const b = batch(); b.action = 'batch_deploy'
  await api(page, state(), [b]); await expect(page.getByTestId('batch-board')).toContainText('批次部署看板')
  await expect(page.getByTestId('batch-board')).not.toContainText('批次盤點看板')
})
test('21 inspect board needs no deployment fields and does not crash or log console errors', async ({ page }) => {
  const b = batch(), c = await api(page, state(), [b]), board = page.getByTestId('batch-board')
  expect(b.image).toBeUndefined(); expect(b.members[0]!.storageTarget).toBeUndefined(); expect(b.members[0]!.configDrive).toBeUndefined()
  await expect(board).toContainText('批次盤點看板'); await expect(board).toContainText('node-A'); await expect(board).toContainText('manageable')
  await expect(board).not.toContainText(/映像|儲存模式|目標碟|ConfigDrive|hostname|IP|MAC|10\.0\.0\.|02:00:/)
  expect(c.pageErrors).toEqual([]); expect(c.consoleErrors).toEqual([])
})
for (const [status, members, expected] of [
  ['dispatching', ['running','pending'], '盤點執行中'],
  ['partial', ['succeeded','failed'], '盤點完成'],
  ['completed', ['succeeded','succeeded'], '全部盤點完成'],
] as Array<[BatchRunStatus,BatchMemberStatus[],string]>) test('22 inspect status wording at ' + status, async ({ page }) => {
  await api(page, state(), [batch(status, members)])
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText(expected); await expect(board).not.toContainText(/部署|待交付驗收|%/)
})
test('23 member message is visible and switch button does not imply acceptance', async ({ page }) => {
  const b = batch(); b.members[0]!.message = 'SYN-MEMBER-MESSAGE'
  const c = await api(page, state(), [b])
  await expect(page.getByTestId('batch-member-node-A')).toContainText('SYN-MEMBER-MESSAGE')
  await expect(page.getByTestId('batch-switch-node-A')).toHaveText('切換至此機')
  await page.getByTestId('batch-switch-node-A').click()
  await expect.poll(() => requests(c, 'state').length).toBeGreaterThan(0)
})
for (const [code, chinese] of [
  ['BATCH_INSPECT_FAILED','盤點失敗；請到單機頁查看並重試'],
  ['BATCH_ACTION_DISABLED','此批次動作目前未啟用'],
  ['INSPECT_STAGE_UNAVAILABLE','目前狀態不可執行硬體盤點'],
  ['INSPECT_RETRY_SINGLE_NODE','上次盤點未完成，請到單機頁重新嘗試'],
  ['BATCH_NODE_RESERVED','批次仍保留這台機器，請等待批次結束或完成核對'],
]) test('24 board localizes ' + code, async ({ page }) => {
  const b = batch('partial', ['failed']); b.members[0]!.resultCode = code!
  await api(page, state(), [b]); await expect(page.getByTestId('batch-member-node-A')).toContainText(`${chinese}（${code}）`)
})
for (const status of ['confirmed','dispatching','draining','paused_restart','needs_reconciliation','completed','partial','cancelled','closed_unresolved'] as BatchRunStatus[]) test('25 inspect action availability at ' + status, async ({ page }) => {
  await api(page, state(), [batch(status, ['unknown','pending'])])
  await expect(page.getByTestId('batch-cancel')).toBeEnabled({ enabled: ['confirmed','dispatching','draining','paused_restart','needs_reconciliation'].includes(status) })
  const recovery = ['paused_restart','needs_reconciliation'].includes(status)
  await expect(page.getByTestId('batch-reconcile')).toBeEnabled({ enabled: recovery })
  await expect(page.getByTestId('batch-close')).toBeEnabled({ enabled: recovery })
})
for (const action of ['cancel','reconcile','close']) test('25 inspect ' + action + ' uses existing batch route and consent', async ({ page }) => {
  const c = await api(page, state(), [batch('needs_reconciliation', ['unknown','pending'])])
  await page.getByTestId('batch-' + action).click()
  if (action === 'cancel') {
    expect(requests(c, 'batch-deploy/batches/batch-inspect-A/cancel')).toHaveLength(0)
    await page.getByRole('button', { name: '確定取消', exact: true }).click()
  }
  if (action === 'close') {
    await expect(page.getByTestId('batch-close-submit')).toBeDisabled()
    await page.getByTestId('batch-close-ack').click(); await input(page, 'batch-close-code').fill('CLOSE 1')
    await page.getByTestId('batch-close-submit').click()
  }
  const path = 'batch-deploy/batches/batch-inspect-A/' + action
  await expect.poll(() => requests(c, path).length).toBe(1)
  expect(requests(c, path)[0]!.body).toEqual(action === 'close' ? { acknowledgeUnknown: true, confirmation: 'CLOSE 1' } : {})
})
test('26 English dialog has translated modes, review and confirm controls', async ({ page }) => {
  await api(page); await page.getByTestId('language-toggle').click()
  await select(page)
  const dialog = page.getByTestId('batch-inspect-dialog')
  await expect(dialog).toContainText('Batch Hardware Inventory'); await expect(dialog).toContainText('First Inventory')
  await expect(dialog).not.toContainText(/[\u3400-\u9fff]/)
  await page.getByTestId('batch-inspect-plan-create').click()
  await expect(page.getByTestId('batch-inspect-review')).toContainText('Concurrent inventory:')
  await expect(page.getByTestId('batch-inspect-confirm-submit')).toHaveText('Confirm Batch Inventory')
  await expect(dialog).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 English board translates labels, switch and backend member message', async ({ page }) => {
  await api(page, state(), [batch()]); await page.getByTestId('language-toggle').click()
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText('Batch Inventory Board'); await expect(board).toContainText('All Inventories Completed')
  await expect(board).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 dark mode changes board and dialog surfaces', async ({ page }) => {
  await api(page, state(), [batch()]); const board = page.getByTestId('batch-board')
  const light = await board.evaluate(el => getComputedStyle(el).backgroundColor)
  await page.getByTestId('theme-toggle').click()
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-pressed', 'true')
  expect(await board.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(light)
  await freeze(page); await expect(page.getByTestId('batch-inspect-review')).toBeVisible()
  const background = await page.getByTestId('batch-inspect-dialog').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(background).not.toBe('rgb(255, 255, 255)')
})
for (const phase of ['selection','confirmation','board']) test('27 mobile 390px no horizontal overflow in ' + phase, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await api(page, state(), phase === 'board' ? [batch('partial', allStatuses)] : [])
  if (phase === 'selection') await select(page)
  if (phase === 'confirmation') await freeze(page)
  await noOverflow(page)
  if (phase !== 'board') {
    await page.getByTestId('batch-inspect-dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('batch-inspect-dialog')).not.toBeVisible()
  }
})

test('select all checks every eligible machine only, toggles off, and shows a partial state', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false; c.nodes[1]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await openInspect(page, true)
  const all = page.getByTestId('batch-inspect-select-all')
  await expect(all).toContainText('2')
  await all.click()
  await expect(checkbox(page, 'A')).toBeChecked(); await expect(checkbox(page, 'C')).toBeChecked()
  await expect(checkbox(page, 'B')).not.toBeChecked()
  await page.getByTestId('batch-inspect-plan-create').click()
  await expect(page.getByTestId('batch-inspect-review')).toBeVisible()
  expect(requests(c, 'batch/inspect/plans').at(-1)!.body.members).toEqual([{ nodeUuid: 'node-A' }, { nodeUuid: 'node-C' }])
  await page.getByTestId('batch-inspect-back').click()
  await expect(all.locator('.el-checkbox__input')).toHaveClass(/is-checked/)
  await all.click()
  await expect(checkbox(page, 'A')).not.toBeChecked(); await expect(checkbox(page, 'C')).not.toBeChecked()
  await checkNode(page, 'A')
  await expect(all.locator('.el-checkbox__input')).toHaveClass(/is-indeterminate/)
})

test('S3a expired frozen plan displays 120-second validity alert', async ({ page }) => {
  await page.clock.install()
  await api(page)
  await freeze(page)
  await expect(page.getByTestId('batch-inspect-expired-alert')).toHaveCount(0)
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-inspect-expired-alert')).toContainText('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')
})
