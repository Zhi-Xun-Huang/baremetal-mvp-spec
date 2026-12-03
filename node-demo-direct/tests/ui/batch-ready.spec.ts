import { test, expect, type Page, type Route } from '@playwright/test'
import type { BatchDeployBatch, BatchReadyPlan, BatchReadyPreflightNode, BatchMemberStatus, BatchRunStatus, DemoState } from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

// Copied and adapted from batch-deploy.spec.ts. Every API request terminates in
// this fixture. No backend process, physical machine, credential or stored state.
const allStatuses: BatchMemberStatus[] = ['pending','admitting','running','blocked','succeeded','failed','unknown','cancelled']
function state(count = 3): DemoState {
  const machine: DemoState['machine'] = { id: 'node-A', name: 'node-A', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A', managementIp: '10.0.0.1', deploymentIp: '10.0.0.11', mac: '02:00:00:00:00:01', bmcUrl: '', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  return { fleetEnabled: true, machine, connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false }, capabilities: { hardwareEnabled: true, batchDeploy: true, batchReady: true, batchInspect: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '' }, stages: ([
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
function nodes(count = 3): BatchReadyPreflightNode[] {
  return Array.from({ length: count }, (_, i) => ({ nodeUuid: 'node-' + String.fromCharCode(65 + i), eligible: true, reasons: [], warnings: [], provisionState: i === 2 ? 'available' : 'manageable' }))
}
function plan(index = 1, selected = ['node-A']): BatchReadyPlan {
  return { id: 'plan-' + index, action: 'batch_ready', createdBy: 'synthetic', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString(), confirmation: 'READY ' + selected.length, digest: String(index).repeat(64), concurrency: Math.min(selected.length, 2), ipaBaseline: {}, members: selected.map((nodeUuid, i) => ({ nodeUuid, nodeName: nodeUuid, cycleNumber: 1, profileHash: 'p', snapshotHash: 's', provisionState: i === 2 ? 'available' : 'manageable', warnings: [] })) }
}
function batch(status: BatchRunStatus = 'completed', statuses: BatchMemberStatus[] = ['succeeded']): BatchDeployBatch {
  return { action: 'batch_ready', batchId: 'batch-ready-A', planId: 'plan-1', digest: '1'.repeat(64), status, operator: 'synthetic', confirmedAt: new Date().toISOString(), dispatchDeadlineAt: new Date(Date.now() + 3600000).toISOString(), stopReason: null, cancelledAt: null, counts: Object.fromEntries(allStatuses.map(s => [s, statuses.filter(v => v === s).length])) as BatchDeployBatch['counts'], unresolvedCount: statuses.filter(s => ['pending','admitting','running','unknown'].includes(s)).length, reconciling: false, concurrency: 2, ipaBaseline: {}, members: statuses.map((status, i) => ({ ...plan(1, ['node-' + String.fromCharCode(65 + i)]).members[0]!, memberId: 'member-' + i, status, childPlanId: null, jobId: null, resultCode: null, startedAt: null, finishedAt: null, message: status === 'succeeded' ? '網路準備完成，機器已轉為 available，可批次部署' : null })) }
}
type Call = { path: string; method: string; body: any }
type Handler = (route: Route) => Promise<void>
async function api(page: Page, initial = state(), batches: BatchDeployBatch[] = []) {
  // Merged lifecycle flow hosts batch steps and progress board.
  const c = { state: initial, batches, nodes: nodes(initial.assets.length), requests: [] as Call[], plans: [] as BatchReadyPlan[], eligible: true, mutatePlan: (_plan: BatchReadyPlan) => {}, handlers: new Map<string, Handler>(), pageErrors: [] as string[], consoleErrors: [] as string[] }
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
    if (path === 'batch/ready/preflight') return route.fulfill({ json: { eligible: c.nodes.every(n => n.eligible), nodes: c.nodes } })
    if (path === 'batch/ready/plans') {
      const next = plan(c.plans.length + 1, body.members.map((m: {nodeUuid: string}) => m.nodeUuid))
      c.mutatePlan(next); c.plans.push(next)
      return route.fulfill({ json: { eligible: c.eligible, nodes: c.nodes, plan: c.eligible ? next : null } })
    }
    if (path === 'batch-deploy/execute') {
      c.batches = [batch('confirmed', c.plans.at(-1)!.members.map(() => 'pending'))]
      return route.fulfill({ status: 202, json: { batchId: 'batch-ready-A' } })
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
const row = (page: Page, suffix: string) => page.getByTestId('batch-ready-node-node-' + suffix)
const checkbox = (page: Page, suffix: string) => row(page, suffix).getByRole('checkbox')
async function checkNode(page: Page, suffix: string) {
  await expect(checkbox(page, suffix)).toBeEnabled()
  // Element Plus intentionally hides the native input; operate its visible label.
  await row(page, suffix).locator('label.el-checkbox').click()
  await expect(checkbox(page, suffix)).toBeChecked()
}
async function openReady(page: Page, clear = true) {
  await page.getByTestId('phase-ready').getByRole('button').click()
  if (!clear) return
  const all = page.getByTestId('batch-ready-select-all')
  await expect(all.getByRole('checkbox')).toBeEnabled()
  if (await all.getByRole('checkbox').isChecked()) await all.click()
}
async function select(page: Page, selected = ['A']) {
  await openReady(page, true)
  for (const suffix of selected) await checkNode(page, suffix)
}
async function freeze(page: Page, selected = ['A']) {
  await select(page, selected); await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-review')).toBeVisible()
}
async function consent(page: Page, code = 'READY 1') {
  await page.getByTestId('batch-ready-confirm-window').click()
  // No typed code any more: the dialog sends the frozen plan's own code.
  void code
}
async function noOverflow(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  for (const dialog of await page.locator('.el-dialog:visible').all()) expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}

for (const flag of [false, undefined]) test(`01 ready gate ${flag} disables multi-target entry and sends zero ready API`, async ({ page }) => {
  await page.clock.install(); const s = state(); s.capabilities.batchReady = flag
  const c = await api(page, s); await page.clock.runFor(10000)
  await expect(page.getByTestId('phase-ready').getByRole('button')).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/ready/'))).toEqual([])
})
test('01 no machines hides batch bar and multi-target labels and sends zero ready API', async ({ page }) => {
  const c = await api(page, state(0))
  await expect(page.getByTestId('flow-batch-bar')).toHaveCount(0)
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  for (const id of ['phase-prepare', 'phase-inspect', 'phase-erase', 'phase-ready', 'phase-deploy', 'phase-accept', 'phase-recycle']) {
    await expect(page.getByTestId(id).getByRole('button')).not.toContainText(/（\d+ 台）/)
  }
  expect(c.requests.filter(r => r.path.startsWith('batch/ready/'))).toEqual([])
})
test('01 ready-only capability enables ready independently of deploy capability', async ({ page }) => {
  const s = state(); s.capabilities.batchDeploy = false
  await api(page, s); await expect(page.getByTestId('phase-ready').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
})
test('02 hardware disabled prevents opening', async ({ page }) => {
  const s = state(); s.capabilities.hardwareEnabled = false
  const c = await api(page, s); await expect(page.getByTestId('phase-ready').getByRole('button')).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/ready/'))).toEqual([])
})
for (const owner of ['selected','other']) test(`02 running job on ${owner} machine leaves entry matching batch deploy; per-node preflight decides`, async ({ page }) => {
  const s = state()
  if (owner === 'selected') s.jobs = [{ id: 'job-A', action: 'ready', title: 'Synthetic', status: 'running', createdAt: new Date().toISOString(), finishedAt: null, events: [], result: '' }]
  else s.fleetBlockers = [{ nodeUuid: 'node-B', nodeName: 'node-B', jobId: 'job-B', action: 'ready', status: 'running' }]
  const c = await api(page, s)
  await expect(page.getByTestId('phase-ready').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeEnabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/ready/'))).toEqual([])
})

test('03 opening sends exactly one whole-fleet preflight; loading blocks planning', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch/ready/preflight', async route => { await gate; await route.fulfill({ json: { eligible: true, nodes: c.nodes } }) })
  await openReady(page, false)
  await expect.poll(() => requests(c, 'batch/ready/preflight').length).toBe(1)
  expect(requests(c, 'batch/ready/preflight')[0]).toEqual({ path: 'batch/ready/preflight', method: 'POST', body: { nodeUuids: ['node-A','node-B','node-C'] } })
  await expect(page.getByTestId('batch-ready-plan-create')).toBeDisabled()
  await expect(checkbox(page, 'A')).toBeDisabled()
  release(); await expect(checkbox(page, 'A')).toBeEnabled()
  expect(requests(c, 'batch/ready/preflight')).toHaveLength(1)
})
test('05 ineligible reasons and unknown codes show; warnings remain selectable', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'READY_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }, { code: 'SYN_FUTURE_CODE', message: 'SYN_FUTURE_CODE' }]
  c.nodes[1]!.warnings = [{ code: 'BURNIN_WARN', message: 'warning' }]
  await openReady(page, true)
  await expect(checkbox(page, 'A')).toBeDisabled()
  await expect(page.getByTestId('batch-ready-reasons-node-A')).toContainText('本次流程已完成此步驟。（READY_STAGE_UNAVAILABLE）')
  await expect(page.getByTestId('batch-ready-reasons-node-A')).toContainText('SYN_FUTURE_CODE')
  await expect(row(page, 'B')).toContainText('BURNIN_WARN'); await checkNode(page, 'B')
})
test('06 recheck clears newly ineligible selections and updates selected count', async ({ page }) => {
  const c = await api(page); await select(page, ['A','B'])
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await page.getByTestId('batch-ready-recheck').click()
  await expect.poll(() => requests(c, 'batch/ready/preflight').length).toBe(2)
  await expect(checkbox(page, 'A')).not.toBeChecked(); await expect(checkbox(page, 'B')).toBeChecked()
  await expect(page.getByTestId('batch-ready-dialog')).toContainText('已選 1 / 3 台')
})
for (const failure of ['500','network']) test(`07 preflight ${failure} shows sanitized error and removes stale eligibility`, async ({ page }) => {
  const c = await api(page); c.nodes[0]!.warnings = [{ code: 'SYN_STALE_WARNING', message: 'SYN_STALE_WARNING' }]
  await select(page); await expect(row(page, 'A')).toContainText('SYN_STALE_WARNING')
  c.handlers.set('batch/ready/preflight', route => failure === 'network' ? route.abort('failed') : route.fulfill({ status: 500, json: { error: 'SYN_INTERNAL /srv/synthetic/private/file' } }))
  await page.getByTestId('batch-ready-recheck').click()
  await expect(page.getByTestId('batch-ready-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-ready-dialog-error')).not.toContainText(/SYN_INTERNAL|\/srv\/synthetic/)
  await expect(row(page, 'A')).not.toContainText('SYN_STALE_WARNING')
  await expect(row(page, 'A')).not.toContainText('首次盤點')
  await expect(checkbox(page, 'A')).toBeDisabled(); await expect(page.getByTestId('batch-ready-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/ready/plans')).toHaveLength(0)
})
test('08 no selection cannot create plan', async ({ page }) => {
  const c = await api(page); await openReady(page, true)
  await expect(checkbox(page, 'A')).toBeEnabled(); await expect(page.getByTestId('batch-ready-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/ready/plans')).toHaveLength(0)
})
for (const count of [1,2,3]) test(`09 ${count} selected sends only members and bounded concurrency`, async ({ page }) => {
  const c = await api(page), selected = ['A','B','C'].slice(0, count)
  await freeze(page, selected)
  expect(requests(c, 'batch/ready/plans')[0]!.body).toEqual({ members: selected.map(s => ({ nodeUuid: 'node-' + s })), concurrency: Math.min(count, 2) })
})
test('10 ineligible plan stays in selection, updates reasons and unchecks node', async ({ page }) => {
  const c = await api(page); await select(page)
  c.eligible = false; c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'SNAPSHOT_REFRESH_REQUIRED', message: 'stale' }]
  await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-ready-review')).toHaveCount(0)
  await expect(checkbox(page, 'A')).not.toBeChecked()
  await expect(page.getByTestId('batch-ready-reasons-node-A')).toContainText('SNAPSHOT_REFRESH_REQUIRED')
})
test('11 review trusts frozen server identity, mode, state and warnings', async ({ page }) => {
  const c = await api(page)
  c.mutatePlan = p => { Object.assign(p.members[0]!, { nodeName: 'frozen-node-X', provisionState: 'frozen-state' }); p.members[0]!.warnings = [{ code: 'SYN_FROZEN_WARNING', message: 'SYN_FROZEN_WARNING' }] }
  await freeze(page)
  const review = page.getByTestId('batch-ready-review')
  for (const value of ['frozen-node-X','frozen-state','SYN_FROZEN_WARNING']) await expect(review).toContainText(value)
  await expect(review.locator('.batch-plan-member-chain')).not.toContainText('node-A')
})
test('12 confirmation explains operation, exclusivity, failure policy and concurrency', async ({ page }) => {
  await api(page); await freeze(page, ['A','B'])
  const review = page.getByTestId('batch-ready-review')
  for (const text of ['不擦除磁碟','不部署','不變更 ConfigDrive','30 分鐘內有效','其他機器的單機操作暫停','失敗的機器不會自動重試','同時準備：2 台']) await expect(review).toContainText(text)
})
test('13 no typed code; the maintenance window alone gates submit and the frozen code is sent', async ({ page }) => {
  const c = await api(page); await freeze(page)
  const submit = page.getByTestId('batch-ready-confirm-submit')
  await expect(page.getByTestId('batch-ready-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-ready-review')).not.toContainText('確認碼')
  await expect(submit).toBeDisabled()
  await page.getByTestId('batch-ready-confirm-window').click(); await expect(submit).toBeEnabled()
  await page.getByTestId('batch-ready-confirm-window').click(); await expect(submit).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
  await page.getByTestId('batch-ready-confirm-window').click(); await submit.click()
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(requests(c, 'batch-deploy/execute')[0]!.body.confirmation).toBe('READY 1')
})
test('14 expired countdown refuses confirmation', async ({ page }) => {
  await page.clock.install(); const c = await api(page); await freeze(page); await consent(page)
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-ready-countdown')).toContainText('到期')
  await expect(page.getByTestId('batch-ready-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('15-16 exact execute payload without disk consent; double click submits once', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch-deploy/execute', async route => { await gate; await route.fulfill({ status: 202, json: { batchId: 'batch-ready-A' } }) })
  await freeze(page); await consent(page)
  await page.getByTestId('batch-ready-confirm-submit').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click() })
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(requests(c, 'batch-deploy/execute')[0]!.body).toEqual({ planId: 'plan-1', digest: '1'.repeat(64), confirmation: 'READY 1', exclusiveWindow: true, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  release(); await expect(page.getByTestId('batch-ready-dialog')).not.toBeVisible()
})
test('17 network retry keeps key and a new plan changes key', async ({ page }) => {
  const c = await api(page); c.handlers.set('batch-deploy/execute', route => route.abort('failed'))
  await freeze(page); await consent(page)
  for (let n = 1; n <= 2; n++) { await page.getByTestId('batch-ready-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(n); await expect(page.getByTestId('batch-ready-confirm-submit')).toBeEnabled() }
  const sent = requests(c, 'batch-deploy/execute')
  expect(sent[0]!.body.idempotencyKey).toBe(sent[1]!.body.idempotencyKey)
  await page.getByTestId('batch-ready-back').click(); await page.getByTestId('batch-ready-plan-create').click(); await consent(page)
  await page.getByTestId('batch-ready-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(3)
  expect(requests(c, 'batch-deploy/execute')[2]!.body.idempotencyKey).not.toBe(sent[0]!.body.idempotencyKey)
})
test('18 back invalidates old plan and resets maintenance and code', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page)
  await page.getByTestId('batch-ready-back').click()
  await expect(page.getByTestId('batch-ready-review')).toHaveCount(0)
  await checkNode(page, 'B'); await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-review')).toContainText('plan-2')
  await expect(page.getByTestId('batch-ready-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-ready-confirm-window').getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId('batch-ready-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('19 success closes dialog and loads ready board', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page); await page.getByTestId('batch-ready-confirm-submit').click()
  await expect(page.getByTestId('batch-ready-dialog')).not.toBeVisible()
  await expect(page.getByTestId('batch-board')).toContainText('批次網路準備看板')
  expect(c.pageErrors).toEqual([])
})

test('20 deploy board title remains deploy while ready title is distinct', async ({ page }) => {
  const b = batch(); b.action = 'batch_deploy'
  await api(page, state(), [b]); await expect(page.getByTestId('batch-board')).toContainText('批次部署看板')
  await expect(page.getByTestId('batch-board')).not.toContainText('批次網路準備看板')
})
test('21 ready board needs no deployment fields and does not crash or log console errors', async ({ page }) => {
  const b = batch(), c = await api(page, state(), [b]), board = page.getByTestId('batch-board')
  expect(b.image).toBeUndefined(); expect(b.members[0]!.storageTarget).toBeUndefined(); expect(b.members[0]!.configDrive).toBeUndefined()
  await expect(board).toContainText('批次網路準備看板'); await expect(board).toContainText('node-A'); await expect(board).toContainText('manageable')
  await expect(board).not.toContainText(/映像|儲存模式|目標碟|ConfigDrive|hostname|IP|MAC|10\.0\.0\.|02:00:/)
  expect(c.pageErrors).toEqual([]); expect(c.consoleErrors).toEqual([])
})
for (const [status, members, expected] of [
  ['dispatching', ['running','pending'], '網路準備中'],
  ['partial', ['succeeded','failed'], '準備完成'],
  ['completed', ['succeeded','succeeded'], '全部準備完成'],
] as Array<[BatchRunStatus,BatchMemberStatus[],string]>) test('22 ready status wording at ' + status, async ({ page }) => {
  const b = batch(status,members); b.members.forEach(m => m.message=null); await api(page,state(),[b])
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText(expected)
  // S5: the next-step button names the next step on purpose; the status wording itself must not.
  const statusText = await board.evaluate(el => {
    const copy = el.cloneNode(true) as HTMLElement
    copy.querySelectorAll('[data-testid^="batch-next-step"]').forEach(n => n.remove())
    return copy.textContent ?? ''
  })
  expect(statusText).not.toMatch(/部署|盤點|待交付驗收|%/)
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
  ['BATCH_READY_FAILED','網路準備失敗；請到單機頁查看並重試'],
  ['BATCH_ACTION_DISABLED','此批次動作目前未啟用'],
  ['READY_STAGE_UNAVAILABLE','目前狀態不可執行網路與部署準備'],
  ['READY_RETRY_SINGLE_NODE','上次網路準備未完成，請到單機頁重新嘗試'],
  ['INVENTORY_EXPIRING','盤點快過期，請盡快送出；過期的機器會在入場時被擋下'],
]) test('24 board localizes ' + code, async ({ page }) => {
  const b = batch('partial', ['failed']); b.members[0]!.resultCode = code!
  await api(page, state(), [b]); await expect(page.getByTestId('batch-member-node-A')).toContainText(`${chinese}（${code}）`)
})
for (const status of ['confirmed','dispatching','draining','paused_restart','needs_reconciliation','completed','partial','cancelled','closed_unresolved'] as BatchRunStatus[]) test('25 ready action availability at ' + status, async ({ page }) => {
  await api(page, state(), [batch(status, ['unknown','pending'])])
  await expect(page.getByTestId('batch-cancel')).toBeEnabled({ enabled: ['confirmed','dispatching','draining','paused_restart','needs_reconciliation'].includes(status) })
  const recovery = ['paused_restart','needs_reconciliation'].includes(status)
  await expect(page.getByTestId('batch-reconcile')).toBeEnabled({ enabled: recovery })
  await expect(page.getByTestId('batch-close')).toBeEnabled({ enabled: recovery })
})
for (const action of ['cancel','reconcile','close']) test('25 ready ' + action + ' uses existing batch route and consent', async ({ page }) => {
  const c = await api(page, state(), [batch('needs_reconciliation', ['unknown','pending'])])
  await page.getByTestId('batch-' + action).click()
  if (action === 'cancel') {
    expect(requests(c, 'batch-deploy/batches/batch-ready-A/cancel')).toHaveLength(0)
    await page.getByRole('button', { name: '確定取消', exact: true }).click()
  }
  if (action === 'close') {
    await expect(page.getByTestId('batch-close-submit')).toBeDisabled()
    await page.getByTestId('batch-close-ack').click(); await input(page, 'batch-close-code').fill('CLOSE 1')
    await page.getByTestId('batch-close-submit').click()
  }
  const path = 'batch-deploy/batches/batch-ready-A/' + action
  await expect.poll(() => requests(c, path).length).toBe(1)
  expect(requests(c, path)[0]!.body).toEqual(action === 'close' ? { acknowledgeUnknown: true, confirmation: 'CLOSE 1' } : {})
})
test('26 English dialog has translated modes, review and confirm controls', async ({ page }) => {
  await api(page); await page.getByTestId('language-toggle').click()
  await select(page)
  const dialog = page.getByTestId('batch-ready-dialog')
  await expect(dialog).toContainText('Batch Network & Deployment Prep')
  await expect(dialog).not.toContainText(/[\u3400-\u9fff]/)
  await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-review')).toContainText('Concurrent prep:')
  await expect(page.getByTestId('batch-ready-confirm-submit')).toHaveText('Confirm Batch Network Prep')
  await expect(dialog).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 English board translates labels, switch and backend member message', async ({ page }) => {
  await api(page, state(), [batch()]); await page.getByTestId('language-toggle').click()
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText('Batch Network Prep Board'); await expect(board).toContainText('All Network Preps Completed')
  await expect(board).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 dark mode changes board and dialog surfaces', async ({ page }) => {
  await api(page, state(), [batch()]); const board = page.getByTestId('batch-board')
  const light = await board.evaluate(el => getComputedStyle(el).backgroundColor)
  await page.getByTestId('theme-toggle').click()
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-pressed', 'true')
  expect(await board.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(light)
  await freeze(page); await expect(page.getByTestId('batch-ready-review')).toBeVisible()
  const background = await page.getByTestId('batch-ready-dialog').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(background).not.toBe('rgb(255, 255, 255)')
})
for (const phase of ['selection','confirmation','board']) test('27 mobile 390px no horizontal overflow in ' + phase, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await api(page, state(), phase === 'board' ? [batch('partial', allStatuses)] : [])
  if (phase === 'selection') await select(page)
  if (phase === 'confirmation') await freeze(page)
  await noOverflow(page)
  if (phase !== 'board') {
    await page.getByTestId('batch-ready-dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('batch-ready-dialog')).not.toBeVisible()
  }
})

test('T58 all batch gates off disables multi-target ready and emits no ready requests',async({page})=>{
  const s=state();s.capabilities.batchReady=false;s.capabilities.batchInspect=false;s.capabilities.batchDeploy=false
  const c=await api(page,s)
  await expect(page.getByTestId('tab-batch')).toHaveCount(0)
  await expect(page.getByTestId('phase-ready').getByRole('button')).toBeDisabled()
  expect(c.requests.filter(r=>r.path.startsWith('batch/ready/'))).toEqual([])
})
test('T58 ready-only gate enables only ready in multi-target flow',async({page})=>{
  const s=state();s.capabilities.batchInspect=false;s.capabilities.batchDeploy=false;s.capabilities.batchIp=false
  await api(page,s)
  await expect(page.getByTestId('phase-ready').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
})
test('T58 expiring inventory warning is prominent and selectable in both phases',async({page})=>{
  const c=await api(page),warning={code:'INVENTORY_EXPIRING',message:'盤點將於 9 分鐘內過期，過期後這台會在入場時被擋下'}
  c.nodes[0]!.warnings=[warning];c.mutatePlan=p=>{p.members[0]!.warnings=[warning]}
  await openReady(page, true)
  const w=page.getByTestId('batch-ready-warnings-node-A')
  await expect(w).toBeVisible();await expect(w).toHaveClass(/is-warning/);await expect(w).toContainText('9 分鐘')
  await checkNode(page,'A');await page.getByTestId('batch-ready-plan-create').click()
  const frozen=page.getByTestId('batch-ready-review').locator('.is-warning')
  await expect(frozen).toBeVisible();await expect(frozen).toContainText('9 分鐘');await expect(frozen).toContainText('INVENTORY_EXPIRING')
})
test('T58 inspect board retains title, status and test ids',async({page})=>{
  const b=batch();b.action='batch_inspect';b.members[0]!.mode='first';b.members[0]!.message=null
  await api(page,state(),[b]);await expect(page.getByTestId('batch-board')).toContainText('批次盤點看板')
  await expect(page.getByTestId('batch-member-node-A')).toContainText('盤點完成')
  await expect(page.getByTestId('batch-switch-node-A')).toHaveText('切換至此機')
})
test('04 ready selection uses preflight state without inventory modes',async({page})=>{
  const c=await api(page);c.nodes[0]!.provisionState='SYN-PREFLIGHT-STATE'
  await openReady(page, false)
  await expect(row(page,'A')).toContainText('node-A');await expect(row(page,'A')).toContainText('SYN-PREFLIGHT-STATE')
  await expect(row(page,'A')).not.toContainText(/首次盤點|重新盤點|恢復 available/)
})
test('T58 English expiring warning translates dynamic minutes in selection and review',async({page})=>{
  const c=await api(page),warning={code:'INVENTORY_EXPIRING',message:'盤點將於 7 分鐘內過期，過期後這台會在入場時被擋下'}
  c.nodes[0]!.warnings=[warning];c.mutatePlan=p=>{p.members[0]!.warnings=[warning]}
  await page.getByTestId('language-toggle').click();await select(page)
  await expect(page.getByTestId('batch-ready-warnings-node-A')).toContainText('7 min')
  await expect(page.getByTestId('batch-ready-dialog')).not.toContainText(/[\u3400-\u9fff]/)
  await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-review')).toContainText('7 min')
  await expect(page.getByTestId('batch-ready-dialog')).not.toContainText(/[\u3400-\u9fff]/)
})

test('select all checks every eligible machine only, toggles off, and shows a partial state', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false; c.nodes[1]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await openReady(page, true)
  const all = page.getByTestId('batch-ready-select-all')
  await expect(all).toContainText('2')
  await all.click()
  await expect(checkbox(page, 'A')).toBeChecked(); await expect(checkbox(page, 'C')).toBeChecked()
  await expect(checkbox(page, 'B')).not.toBeChecked()
  await page.getByTestId('batch-ready-plan-create').click()
  await expect(page.getByTestId('batch-ready-review')).toBeVisible()
  expect(requests(c, 'batch/ready/plans').at(-1)!.body.members).toEqual([{ nodeUuid: 'node-A' }, { nodeUuid: 'node-C' }])
  await page.getByTestId('batch-ready-back').click()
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
  await expect(page.getByTestId('batch-ready-expired-alert')).toHaveCount(0)
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-ready-expired-alert')).toContainText('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')
})
