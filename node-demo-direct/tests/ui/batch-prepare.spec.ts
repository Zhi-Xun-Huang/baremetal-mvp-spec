import { test, expect, type Page, type Route } from '@playwright/test'
import type { BatchDeployBatch, BatchPreparePlan, BatchPreparePreflightNode, BatchMemberStatus, BatchRunStatus, DemoState } from '../../contracts/demo-api'

test.use({ channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined })
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

// Copied and adapted from batch-deploy.spec.ts. Every API request terminates in
// this fixture. No backend process, physical machine, credential or stored state.
const allStatuses: BatchMemberStatus[] = ['pending','admitting','running','blocked','succeeded','failed','unknown','cancelled']
function state(count = 3): DemoState {
  const machine: DemoState['machine'] = { id: 'node-A', name: 'node-A', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-A', managementIp: '10.0.0.1', deploymentIp: '10.0.0.11', mac: '02:00:00:00:00:01', bmcUrl: '', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32, gpus: [], disks: [], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  return { fleetEnabled: true, machine, connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false }, capabilities: { hardwareEnabled: true, batchDeploy: true, batchReady: true, batchPrepare: true, batchInspect: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '' }, stages: [], jobs: [], evidence: [], quarantine: false, updatedAt: new Date().toISOString(), assets: Array.from({ length: count }, (_, i) => ({ machine: { ...machine, id: 'node-' + String.fromCharCode(65 + i), name: 'node-' + String.fromCharCode(65 + i), deploymentIp: '10.0.0.' + (11 + i), mac: '02:00:00:00:00:0' + (i + 1) }, readOnly: false, note: '' })), catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' } }
}
function nodes(count = 3): BatchPreparePreflightNode[] {
  return Array.from({ length: count }, (_, i) => ({ nodeUuid: 'node-' + String.fromCharCode(65 + i), eligible: true, reasons: [], warnings: [], provisionState: i === 2 ? 'enroll' : 'manageable', powerState: i === 2 ? 'power off' : 'power on', newMachine: i === 2 }))
}
function plan(index = 1, selected = ['node-A'], forceOffFallback = false): BatchPreparePlan {
  return { id: 'plan-' + index, action: 'batch_prepare', createdBy: 'synthetic', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString(), confirmation: 'PREPARE ' + selected.length, digest: String(index).repeat(64), concurrency: Math.min(selected.length, 2), forceOffFallback, ipaBaseline: {}, members: selected.map(nodeUuid => ({ nodeUuid, nodeName: nodeUuid, cycleNumber: 1, profileHash: 'p', snapshotHash: 's', provisionState: nodeUuid === 'node-C' ? 'enroll' : 'manageable', powerState: nodeUuid === 'node-C' ? 'power off' : 'power on', newMachine: nodeUuid === 'node-C', warnings: [] })) }
}
function batch(status: BatchRunStatus = 'completed', statuses: BatchMemberStatus[] = ['succeeded']): BatchDeployBatch {
  return { action: 'batch_prepare', batchId: 'batch-prepare-A', planId: 'plan-1', digest: '1'.repeat(64), status, operator: 'synthetic', confirmedAt: new Date().toISOString(), dispatchDeadlineAt: new Date(Date.now() + 3600000).toISOString(), stopReason: null, cancelledAt: null, counts: Object.fromEntries(allStatuses.map(s => [s, statuses.filter(v => v === s).length])) as BatchDeployBatch['counts'], unresolvedCount: statuses.filter(s => ['pending','admitting','running','unknown'].includes(s)).length, reconciling: false, concurrency: 2, forceOffFallback: false, ipaBaseline: {}, members: statuses.map((status, i) => ({ ...plan(1, ['node-' + String.fromCharCode(65 + i)]).members[0]!, memberId: 'member-' + i, status, childPlanId: null, jobId: null, resultCode: null, startedAt: null, finishedAt: null, message: status === 'succeeded' ? '已回收至 manageable，可進行硬體盤點' : null })) }
}
type Call = { path: string; method: string; body: any }
type Handler = (route: Route) => Promise<void>
async function api(page: Page, initial = state(), batches: BatchDeployBatch[] = []) {
  // Batch and burn-in content live in their own tabs.
  await page.addInitScript(() => { try { if (!sessionStorage.getItem('aidc-demo-tab')) sessionStorage.setItem('aidc-demo-tab', 'batch') } catch { /* ignore */ } })
  const c = { state: initial, batches, nodes: nodes(initial.assets.length), requests: [] as Call[], plans: [] as BatchPreparePlan[], eligible: true, mutatePlan: (_plan: BatchPreparePlan) => {}, handlers: new Map<string, Handler>(), pageErrors: [] as string[], consoleErrors: [] as string[] }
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
    if (path === 'batch/prepare/preflight') return route.fulfill({ json: { eligible: c.nodes.every(n => n.eligible), nodes: c.nodes } })
    if (path === 'batch/prepare/plans') {
      const next = plan(c.plans.length + 1, body.members.map((m: {nodeUuid: string}) => m.nodeUuid), body.forceOffFallback)
      for (const member of next.members) {
        const row = c.nodes.find(node => node.nodeUuid === member.nodeUuid)!
        member.provisionState = row.provisionState
        member.powerState = row.powerState
        member.newMachine = row.newMachine
        member.warnings = [...row.warnings]
      }
      c.mutatePlan(next); c.plans.push(next)
      return route.fulfill({ json: { eligible: c.eligible, nodes: c.nodes, plan: c.eligible ? next : null } })
    }
    if (path === 'batch-deploy/execute') {
      const frozen = c.plans.at(-1)!
      const confirmed = batch('confirmed', frozen.members.map(() => 'pending'))
      confirmed.forceOffFallback = frozen.forceOffFallback
      confirmed.members = confirmed.members.map((member, i) => ({ ...member, ...frozen.members[i]! }))
      c.batches = [confirmed]
      return route.fulfill({ status: 202, json: { batchId: 'batch-prepare-A' } })
    }
    if (path.startsWith('batch-deploy/batches/')) return route.fulfill({ json: c.batches[0] })
    return route.fulfill({ json: c.state })
  })
  await page.goto('/'); await expect(page.getByTestId('language-toggle')).toBeVisible()
  return c
}
type Control = Awaited<ReturnType<typeof api>>
const requests = (c: Control, path: string) => c.requests.filter(r => r.path === path)
const input = (page: Page, id: string) => page.locator(`[data-testid="${id}"]:is(input,textarea), [data-testid="${id}"] input, [data-testid="${id}"] textarea`).first()
const row = (page: Page, suffix: string) => page.getByTestId('batch-prepare-node-node-' + suffix)
const checkbox = (page: Page, suffix: string) => row(page, suffix).getByRole('checkbox')
async function checkNode(page: Page, suffix: string) {
  await expect(checkbox(page, suffix)).toBeEnabled()
  // Element Plus intentionally hides the native input; operate its visible label.
  await row(page, suffix).locator('label.el-checkbox').click()
  await expect(checkbox(page, suffix)).toBeChecked()
}
async function select(page: Page, selected = ['A']) {
  await page.getByTestId('batch-prepare-open').click()
  for (const suffix of selected) await checkNode(page, suffix)
}
async function freeze(page: Page, selected = ['A']) {
  await select(page, selected); await page.getByTestId('batch-prepare-plan-create').click()
  await expect(page.getByTestId('batch-prepare-review')).toBeVisible()
}
async function consent(page: Page) {
  await page.getByTestId('batch-prepare-confirm-window').click()
  await page.getByTestId('batch-prepare-confirm-overwrite').click()
}
async function noOverflow(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  for (const dialog of await page.locator('.el-dialog:visible').all()) expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}

for (const flag of [false, undefined]) test(`01 prepare gate ${flag} hides entry and sends zero prepare API`, async ({ page }) => {
  await page.clock.install(); const s = state(); s.capabilities.batchPrepare = flag
  const c = await api(page, s); await page.clock.runFor(10000)
  await expect(page.getByTestId('batch-prepare-open')).toHaveCount(0)
  expect(c.requests.filter(r => r.path.startsWith('batch/prepare/'))).toEqual([])
})
test('01 no machines hides entry even when prepare is enabled', async ({ page }) => {
  const c = await api(page, state(0))
  await expect(page.getByTestId('batch-prepare-open')).toHaveCount(0)
  expect(c.requests.filter(r => r.path.startsWith('batch/prepare/'))).toEqual([])
})
for (const enabled of [false, true]) test('01 prepare alone controls the batch tab: ' + enabled, async ({ page }) => {
  const s = state()
  Object.assign(s.capabilities, { batchDeploy: false, batchInspect: false, batchReady: false, batchPrepare: enabled })
  const c = await api(page, s)
  await expect(page.getByRole('tab', { name: '批次操作', exact: true })).toHaveCount(enabled ? 1 : 0)
  if (enabled) {
    await expect(page.getByTestId('batch-actions').getByRole('button')).toHaveText(['2批次回收至可管理'])
    await expect(page.getByTestId('batch-prepare-open')).toBeEnabled()
  }
  expect(c.requests.filter(r => r.path.startsWith('batch/prepare/'))).toEqual([])
})
test('02 hardware disabled prevents opening', async ({ page }) => {
  const s = state(); s.capabilities.hardwareEnabled = false
  const c = await api(page, s); await expect(page.getByTestId('batch-prepare-open')).toBeDisabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/prepare/'))).toEqual([])
})
for (const owner of ['selected','other']) test(`02 running job on ${owner} machine leaves entry matching batch deploy; per-node preflight decides`, async ({ page }) => {
  const s = state()
  if (owner === 'selected') s.jobs = [{ id: 'job-A', action: 'prepare', title: 'Synthetic', status: 'running', createdAt: new Date().toISOString(), finishedAt: null, events: [], result: '' }]
  else s.fleetBlockers = [{ nodeUuid: 'node-B', nodeName: 'node-B', jobId: 'job-B', action: 'prepare', status: 'running' }]
  const c = await api(page, s)
  await expect(page.getByTestId('batch-prepare-open')).toBeEnabled()
  await expect(page.getByTestId('batch-open')).toBeEnabled()
  expect(c.requests.filter(r => r.path.startsWith('batch/prepare/'))).toEqual([])
})

test('03 opening sends exactly one whole-fleet preflight; loading blocks planning', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch/prepare/preflight', async route => { await gate; await route.fulfill({ json: { eligible: true, nodes: c.nodes } }) })
  await page.getByTestId('batch-prepare-open').click()
  await expect.poll(() => requests(c, 'batch/prepare/preflight').length).toBe(1)
  expect(requests(c, 'batch/prepare/preflight')[0]).toEqual({ path: 'batch/prepare/preflight', method: 'POST', body: { nodeUuids: ['node-A','node-B','node-C'] } })
  await expect(page.getByTestId('batch-prepare-plan-create')).toBeDisabled()
  await expect(checkbox(page, 'A')).toBeDisabled()
  release(); await expect(checkbox(page, 'A')).toBeEnabled()
  expect(requests(c, 'batch/prepare/preflight')).toHaveLength(1)
})
test('05 ineligible reasons and unknown codes show; warnings remain selectable', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }, { code: 'SYN_FUTURE_CODE', message: 'SYN_FUTURE_CODE' }]
  c.nodes[1]!.warnings = [{ code: 'BURNIN_WARN', message: 'warning' }]
  await page.getByTestId('batch-prepare-open').click()
  await expect(checkbox(page, 'A')).toBeDisabled()
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('本次流程已完成此步驟。（PREPARE_STAGE_UNAVAILABLE）')
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('SYN_FUTURE_CODE')
  await expect(row(page, 'B')).toContainText('BURNIN_WARN'); await checkNode(page, 'B')
})
test('06 recheck clears newly ineligible selections and updates selected count', async ({ page }) => {
  const c = await api(page); await select(page, ['A','B'])
  c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await page.getByTestId('batch-prepare-recheck').click()
  await expect.poll(() => requests(c, 'batch/prepare/preflight').length).toBe(2)
  await expect(checkbox(page, 'A')).not.toBeChecked(); await expect(checkbox(page, 'B')).toBeChecked()
  await expect(page.getByTestId('batch-prepare-dialog')).toContainText('已選 1 / 3 台')
})
for (const failure of ['500','network']) test(`07 preflight ${failure} shows sanitized error and removes stale eligibility`, async ({ page }) => {
  const c = await api(page); c.nodes[0]!.warnings = [{ code: 'SYN_STALE_WARNING', message: 'SYN_STALE_WARNING' }]
  await select(page); await expect(row(page, 'A')).toContainText('SYN_STALE_WARNING')
  c.handlers.set('batch/prepare/preflight', route => failure === 'network' ? route.abort('failed') : route.fulfill({ status: 500, json: { error: 'SYN_INTERNAL /srv/synthetic/private/file' } }))
  await page.getByTestId('batch-prepare-recheck').click()
  await expect(page.getByTestId('batch-prepare-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-prepare-dialog-error')).not.toContainText(/SYN_INTERNAL|\/srv\/synthetic/)
  await expect(row(page, 'A')).not.toContainText('SYN_STALE_WARNING')
  await expect(row(page, 'A')).not.toContainText('新機')
  await expect(checkbox(page, 'A')).toBeDisabled(); await expect(page.getByTestId('batch-prepare-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/prepare/plans')).toHaveLength(0)
})
test('08 no selection cannot create plan', async ({ page }) => {
  const c = await api(page); await page.getByTestId('batch-prepare-open').click()
  await expect(checkbox(page, 'A')).toBeEnabled(); await expect(page.getByTestId('batch-prepare-plan-create')).toBeDisabled()
  expect(requests(c, 'batch/prepare/plans')).toHaveLength(0)
})
for (const count of [1,2,3]) test(`09 ${count} selected sends only members and bounded concurrency`, async ({ page }) => {
  const c = await api(page), selected = ['A','B','C'].slice(0, count)
  await freeze(page, selected)
  expect(requests(c, 'batch/prepare/plans')[0]!.body).toEqual({ members: selected.map(s => ({ nodeUuid: 'node-' + s })), concurrency: Math.min(count, 2), forceOffFallback: false })
})
test('10 ineligible plan stays in selection, updates reasons and unchecks node', async ({ page }) => {
  const c = await api(page); await select(page)
  c.eligible = false; c.nodes[0]!.eligible = false; c.nodes[0]!.reasons = [{ code: 'SNAPSHOT_REFRESH_REQUIRED', message: 'stale' }]
  await page.getByTestId('batch-prepare-plan-create').click()
  await expect(page.getByTestId('batch-prepare-dialog-error')).toBeVisible()
  await expect(page.getByTestId('batch-prepare-review')).toHaveCount(0)
  await expect(checkbox(page, 'A')).not.toBeChecked()
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('SNAPSHOT_REFRESH_REQUIRED')
})
test('11 review trusts frozen server identity, mode, state and warnings', async ({ page }) => {
  const c = await api(page)
  c.mutatePlan = p => { Object.assign(p.members[0]!, { nodeName: 'frozen-node-X', provisionState: 'frozen-state' }); p.members[0]!.warnings = [{ code: 'SYN_FROZEN_WARNING', message: 'SYN_FROZEN_WARNING' }] }
  await freeze(page)
  const review = page.getByTestId('batch-prepare-review')
  for (const value of ['frozen-node-X','frozen-state','SYN_FROZEN_WARNING']) await expect(review).toContainText(value)
  const member = review.locator('.batch-plan-member-chain')
  await expect(member.locator('strong')).toHaveText('frozen-node-X')
  await expect(member.locator('.mono')).toHaveText('（node-A）')
})
test('12 confirmation explains operation, exclusivity, failure policy and concurrency', async ({ page }) => {
  await api(page); await freeze(page, ['A','B'])
  const review = page.getByTestId('batch-prepare-review')
  for (const text of ['active 機器的 OS 會被結束','不擦除磁碟','不部署','任一台失敗或結果不明，其餘機器會停止派發','不自動重試','同時回收：2 台']) await expect(review).toContainText(text)
})
test('13 no typed code; either missing consent disables submit', async ({ page }) => {
  const c = await api(page); await freeze(page, ['A','C'])
  const submit = page.getByTestId('batch-prepare-confirm-submit')
  const windowGate = page.getByTestId('batch-prepare-confirm-window')
  const overwriteGate = page.getByTestId('batch-prepare-confirm-overwrite')
  await expect(page.getByTestId('batch-prepare-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-prepare-review')).not.toContainText('確認碼')
  await expect(page.getByTestId('batch-prepare-dialog').getByRole('textbox')).toHaveCount(0)
  await expect(windowGate.getByRole('checkbox')).not.toBeChecked()
  await expect(overwriteGate.getByRole('checkbox')).not.toBeChecked()
  await expect(submit).toBeDisabled()
  await windowGate.click(); await expect(submit).toBeDisabled()
  await overwriteGate.click(); await expect(submit).toBeEnabled()
  await windowGate.click(); await expect(submit).toBeDisabled()
  await windowGate.click(); await expect(submit).toBeEnabled()
  await overwriteGate.click(); await expect(submit).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
  await overwriteGate.click(); await submit.click()
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(requests(c, 'batch-deploy/execute')[0]!.body.confirmation).toBe('PREPARE 2')
})
test('14 expired countdown refuses confirmation', async ({ page }) => {
  await page.clock.install(); const c = await api(page); await freeze(page); await consent(page)
  await page.clock.runFor(121000)
  await expect(page.getByTestId('batch-prepare-countdown')).toContainText('到期')
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('15-16 exact execute payload with frozen confirmation; double click submits once', async ({ page }) => {
  const c = await api(page); let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  c.handlers.set('batch-deploy/execute', async route => { await gate; await route.fulfill({ status: 202, json: { batchId: 'batch-prepare-A' } }) })
  await select(page, ['A','C'])
  await page.getByTestId('batch-prepare-force-off').click()
  await page.getByTestId('batch-prepare-plan-create').click()
  await expect(page.getByTestId('batch-prepare-review')).toContainText('已開啟（OS 未回應 ACPI 時改為強制關機）')
  await consent(page)
  await page.getByTestId('batch-prepare-confirm-submit').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click() })
  await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(1)
  expect(c.plans[0]!.confirmation).toBe('PREPARE 2')
  expect(requests(c, 'batch-deploy/execute')[0]!.body).toEqual({ planId: 'plan-1', digest: '1'.repeat(64), confirmation: c.plans[0]!.confirmation, exclusiveWindow: true, overwriteDisks: true, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  release(); await expect(page.getByTestId('batch-prepare-dialog')).not.toBeVisible()
})
test('17 network retry keeps key and a new plan changes key', async ({ page }) => {
  const c = await api(page); c.handlers.set('batch-deploy/execute', route => route.abort('failed'))
  await freeze(page); await consent(page)
  for (let n = 1; n <= 2; n++) { await page.getByTestId('batch-prepare-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(n); await expect(page.getByTestId('batch-prepare-confirm-submit')).toBeEnabled() }
  const sent = requests(c, 'batch-deploy/execute')
  expect(sent[0]!.body.idempotencyKey).toBe(sent[1]!.body.idempotencyKey)
  await page.getByTestId('batch-prepare-back').click(); await page.getByTestId('batch-prepare-plan-create').click(); await consent(page)
  await page.getByTestId('batch-prepare-confirm-submit').click(); await expect.poll(() => requests(c, 'batch-deploy/execute').length).toBe(3)
  expect(requests(c, 'batch-deploy/execute')[2]!.body.idempotencyKey).not.toBe(sent[0]!.body.idempotencyKey)
})
test('18 back invalidates old plan and resets maintenance and code', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page)
  await page.getByTestId('batch-prepare-back').click()
  await expect(page.getByTestId('batch-prepare-review')).toHaveCount(0)
  await checkNode(page, 'B'); await page.getByTestId('batch-prepare-plan-create').click()
  await expect(page.getByTestId('batch-prepare-review')).toContainText('plan-2')
  await expect(page.getByTestId('batch-prepare-confirm-code')).toHaveCount(0)
  await expect(page.getByTestId('batch-prepare-confirm-window').getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId('batch-prepare-confirm-overwrite').getByRole('checkbox')).not.toBeChecked()
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})
test('19 success closes dialog and loads prepare board', async ({ page }) => {
  const c = await api(page); await freeze(page); await consent(page); await page.getByTestId('batch-prepare-confirm-submit').click()
  await expect(page.getByTestId('batch-prepare-dialog')).not.toBeVisible()
  await expect(page.getByTestId('batch-board')).toContainText('批次回收看板')
  expect(c.pageErrors).toEqual([])
})

for (const [action, button, label, title, status, switchText] of [
  ['batch_deploy', 'batch-open', '6批次部署', '批次部署看板', '部署完成，待交付驗收', '切換至此機驗收'],
  ['batch_inspect', 'batch-inspect-open', '3批次盤點', '批次盤點看板', '盤點完成', '切換至此機'],
  ['batch_ready', 'batch-ready-open', '5批次網路準備', '批次網路準備看板', '準備完成', '切換至此機'],
] as const) test('20 retains existing entry and board semantics for ' + action, async ({ page }) => {
  const b = batch()
  b.action = action
  delete b.forceOffFallback
  const member = b.members[0]!
  delete member.powerState
  delete member.newMachine
  member.message = null
  if (action === 'batch_inspect') member.mode = 'first'
  await api(page, state(), [b])
  await expect(page.getByTestId(button)).toHaveText(label)
  await expect(page.getByTestId('batch-board')).toContainText(title)
  await expect(page.getByTestId('batch-board')).not.toContainText(/批次回收看板|強制關機備援/)
  await expect(page.getByTestId('batch-member-node-A')).toContainText(status)
  await expect(page.getByTestId('batch-switch-node-A')).toHaveText(switchText)
})
test('21 prepare board needs no deployment fields and does not crash or log console errors', async ({ page }) => {
  const b = batch(), c = await api(page, state(), [b]), board = page.getByTestId('batch-board')
  expect(b.image).toBeUndefined(); expect(b.members[0]!.storageTarget).toBeUndefined(); expect(b.members[0]!.configDrive).toBeUndefined()
  await expect(board).toContainText('批次回收看板'); await expect(board).toContainText('node-A'); await expect(board).toContainText('manageable')
  await expect(page.getByTestId('batch-member-node-A')).toContainText('power on')
  await expect(board).not.toContainText(/映像|儲存模式|目標碟|ConfigDrive|hostname|IP|MAC|10\.0\.0\.|02:00:/)
  expect(c.pageErrors).toEqual([]); expect(c.consoleErrors).toEqual([])
})
for (const [status, members, expected] of [
  ['dispatching', ['running','pending'], '派發回收中'],
  ['draining', ['running','pending'], '停止新派發（等待進行中完成）'],
  ['partial', ['succeeded','failed'], '回收完成'],
  ['completed', ['succeeded','succeeded'], '全部回收完成'],
] as Array<[BatchRunStatus,BatchMemberStatus[],string]>) test('22 prepare status wording at ' + status, async ({ page }) => {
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
  await expect(page.getByTestId('batch-member-node-A')).toContainText(members[0] === 'running' ? '回收中' : '回收完成')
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
  ['BATCH_PREPARE_FAILED','回收失敗；請到單機頁查看'],
  ['PREPARE_STAGE_UNAVAILABLE','目前狀態不可執行回收'],
  ['PREPARE_RETRY_SINGLE_NODE','上次回收未完成，請到單機頁重新嘗試'],
  ['ACTIVE_OS_WILL_STOP','這台目前是 active，回收會結束現有 OS'],
  ['POWER_ON_SHUTDOWN','這台開機中，回收會先要求正常關機'],
  ['BATCH_STOPPED_BEFORE_EXECUTE','批次已停止，這台未送出'],
]) test('24 board localizes ' + code, async ({ page }) => {
  const b = batch('partial', [code === 'BATCH_STOPPED_BEFORE_EXECUTE' ? 'blocked' : 'failed'])
  b.members[0]!.resultCode = code!
  if (code === 'BATCH_STOPPED_BEFORE_EXECUTE') b.members[0]!.message = chinese!
  await api(page, state(), [b]); await expect(page.getByTestId('batch-member-node-A')).toContainText(`${chinese}（${code}）`)
})
for (const status of ['confirmed','dispatching','draining','paused_restart','needs_reconciliation','completed','partial','cancelled','closed_unresolved'] as BatchRunStatus[]) test('25 prepare action availability at ' + status, async ({ page }) => {
  await api(page, state(), [batch(status, ['unknown','pending'])])
  await expect(page.getByTestId('batch-cancel')).toBeEnabled({ enabled: ['confirmed','dispatching','draining','paused_restart','needs_reconciliation'].includes(status) })
  const recovery = ['paused_restart','needs_reconciliation'].includes(status)
  await expect(page.getByTestId('batch-reconcile')).toBeEnabled({ enabled: recovery })
  await expect(page.getByTestId('batch-close')).toBeEnabled({ enabled: recovery })
})
for (const action of ['cancel','reconcile','close']) test('25 prepare ' + action + ' uses existing batch route and consent', async ({ page }) => {
  const c = await api(page, state(), [batch('needs_reconciliation', ['unknown','pending'])])
  await page.getByTestId('batch-' + action).click()
  if (action === 'cancel') {
    expect(requests(c, 'batch-deploy/batches/batch-prepare-A/cancel')).toHaveLength(0)
    await page.getByRole('button', { name: '確定取消', exact: true }).click()
  }
  if (action === 'close') {
    await expect(page.getByTestId('batch-close-submit')).toBeDisabled()
    await page.getByTestId('batch-close-ack').click(); await input(page, 'batch-close-code').fill('CLOSE 1')
    await page.getByTestId('batch-close-submit').click()
  }
  const path = 'batch-deploy/batches/batch-prepare-A/' + action
  await expect.poll(() => requests(c, path).length).toBe(1)
  expect(requests(c, path)[0]!.body).toEqual(action === 'close' ? { acknowledgeUnknown: true, confirmation: 'CLOSE 1' } : {})
})
test('26 English selection translates the new-machine badge and both warnings', async ({ page }) => {
  const c = await api(page)
  Object.assign(c.nodes[0]!, { warnings: activeWarnings, provisionState: 'active' })
  await page.getByTestId('language-toggle').click()
  await select(page)
  const dialog = page.getByTestId('batch-prepare-dialog')
  await expect(dialog).toContainText('Batch Recycle to Manageable')
  await expect(row(page, 'C').getByText('New', { exact: true })).toBeVisible()
  const warnings = page.getByTestId('batch-prepare-warnings-node-A')
  await expect(warnings).toContainText('recycling will terminate the active OS')
  await expect(warnings).toContainText('recycling will request graceful shutdown first')
  await expect(dialog).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 English review translates the countdown and confirm controls', async ({ page }) => {
  await api(page); await page.getByTestId('language-toggle').click()
  await freeze(page)
  await expect(page.getByTestId('batch-prepare-review')).toContainText('Concurrent recycle:')
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toHaveText('Confirm Batch Recycle')
  await expect(page.getByTestId('batch-prepare-dialog')).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 English board translates labels, switch and backend member message', async ({ page }) => {
  await api(page, state(), [batch()]); await page.getByTestId('language-toggle').click()
  const board = page.getByTestId('batch-board')
  await expect(board).toContainText('Batch Recycle Board'); await expect(board).toContainText('All Recycles Completed')
  await expect(page.getByTestId('batch-member-node-A')).toContainText('Recycled to manageable; ready for hardware inventory')
  await expect(page.getByTestId('batch-switch-node-A')).toHaveText('Switch to this machine')
  await expect(board).not.toContainText(/[\u3400-\u9fff]/)
})
test('26 dark mode changes board and dialog surfaces', async ({ page }) => {
  await api(page, state(), [batch()]); const board = page.getByTestId('batch-board')
  const light = await board.evaluate(el => getComputedStyle(el).backgroundColor)
  await page.getByTestId('theme-toggle').click()
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-pressed', 'true')
  expect(await board.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(light)
  await freeze(page); await expect(page.getByTestId('batch-prepare-review')).toBeVisible()
  const background = await page.getByTestId('batch-prepare-dialog').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(background).not.toBe('rgb(255, 255, 255)')
})
for (const phase of ['selection','confirmation','board']) test('27 mobile 390px no horizontal overflow in ' + phase, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await api(page, state(), phase === 'board' ? [batch('partial', allStatuses)] : [])
  if (phase === 'selection') await select(page)
  if (phase === 'confirmation') await freeze(page)
  await noOverflow(page)
  if (phase !== 'board') {
    await page.getByTestId('batch-prepare-dialog').getByRole('button', { name: '取消', exact: true }).click()
    await expect(page.getByTestId('batch-prepare-dialog')).not.toBeVisible()
  }
})

test('batch tab does not show the operated-machine card', async ({ page }) => {
  await api(page)
  await expect(page.getByTestId('batch-prepare-open')).toBeVisible()
  await expect(page.getByTestId('machine-card')).toBeHidden()
})

for (const flags of [{}, { batchInspect: false, batchDeploy: false }]) {
  test('entry buttons follow lifecycle order with flags ' + JSON.stringify(flags), async ({ page }) => {
    const s = state()
    Object.assign(s.capabilities, flags)
    await api(page, s)
    const entries = [
      [s.capabilities.batchPrepare, 'batch-prepare-open', '2批次回收至可管理'],
      [s.capabilities.batchInspect, 'batch-inspect-open', '3批次盤點'],
      [s.capabilities.batchIp, 'batch-ip-open', '批次設定部署 IP'],
      [s.capabilities.batchReady, 'batch-ready-open', '5批次網路準備'],
      [s.capabilities.batchDeploy, 'batch-open', '6批次部署'],
    ].filter(([enabled]) => enabled)
    const buttons = page.getByTestId('batch-actions').getByRole('button')
    await expect(buttons).toHaveText(entries.map(([, , text]) => String(text)))
    for (const [index, [, testId]] of entries.entries()) {
      await expect(buttons.nth(index)).toHaveAttribute('data-testid', String(testId))
    }
  })
}

test('select all checks only eligible machines, toggles off, and shows partial selection', async ({ page }) => {
  const c = await api(page)
  c.nodes[1]!.eligible = false
  c.nodes[1]!.reasons = [{ code: 'JOB_IN_PROGRESS', message: 'busy' }]
  await page.getByTestId('batch-prepare-open').click()
  const all = page.getByTestId('batch-prepare-select-all')
  await expect(all).toContainText('2')
  await expect(checkbox(page, 'B')).toBeDisabled()
  await all.click()
  await expect(checkbox(page, 'A')).toBeChecked()
  await expect(checkbox(page, 'C')).toBeChecked()
  await expect(checkbox(page, 'B')).not.toBeChecked()
  await page.getByTestId('batch-prepare-plan-create').click()
  await expect(page.getByTestId('batch-prepare-review')).toBeVisible()
  expect(requests(c, 'batch/prepare/plans')[0]!.body.members).toEqual([{ nodeUuid: 'node-A' }, { nodeUuid: 'node-C' }])
  await page.getByTestId('batch-prepare-back').click()
  await expect(all.locator('.el-checkbox__input')).toHaveClass(/is-checked/)
  await all.click()
  await expect(checkbox(page, 'A')).not.toBeChecked()
  await expect(checkbox(page, 'C')).not.toBeChecked()
  await checkNode(page, 'A')
  await expect(all.locator('.el-checkbox__input')).toHaveClass(/is-indeterminate/)
})

const activeWarnings = [
  { code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS' },
  { code: 'POWER_ON_SHUTDOWN', message: '這台開機中，回收會先要求正常關機' },
]

test('active and power-on warnings use red and orange in both phases without blocking selection', async ({ page }) => {
  const c = await api(page)
  Object.assign(c.nodes[0]!, { warnings: activeWarnings, provisionState: 'active', powerState: 'power on' })
  await page.getByTestId('batch-prepare-open').click()
  await expect(row(page, 'A').getByText('active', { exact: true })).toBeVisible()
  await expect(row(page, 'A').getByText('power on', { exact: true })).toBeVisible()
  await expect(row(page, 'C').getByText('新機', { exact: true })).toBeVisible()
  const checkWarnings = async (area: ReturnType<Page['getByTestId']>) => {
    const active = area.locator('li.warn-error')
    const powered = area.locator('li.warn-warning')
    await expect(active).toBeVisible()
    await expect(active).toHaveText('這台目前是 active，回收會結束現有 OS（ACTIVE_OS_WILL_STOP）')
    await expect(active).toHaveCSS('color', 'rgb(240, 68, 56)')
    await expect(powered).toBeVisible()
    await expect(powered).toHaveText('這台開機中，回收會先要求正常關機（POWER_ON_SHUTDOWN）')
    await expect(powered).toHaveCSS('color', 'rgb(247, 144, 9)')
  }
  await checkWarnings(page.getByTestId('batch-prepare-warnings-node-A'))
  await checkNode(page, 'A')
  await checkNode(page, 'C')
  await page.getByTestId('batch-prepare-plan-create').click()
  const review = page.getByTestId('batch-prepare-review')
  await checkWarnings(review)
  await expect(review.getByText('新機', { exact: true })).toBeVisible()
  await expect(review).toContainText('power off')
})

test('fallback defaults off; returning to selection and changing it requires a fresh frozen plan', async ({ page }) => {
  const c = await api(page)
  const fallback = page.getByTestId('batch-prepare-force-off')
  const review = page.getByTestId('batch-prepare-review')
  const create = page.getByTestId('batch-prepare-plan-create')
  await select(page)
  await expect(fallback.getByRole('checkbox')).not.toBeChecked()
  await create.click()
  await expect(review).toContainText('未開啟（僅正常關機）')
  await expect(fallback).toHaveCount(0)
  await consent(page)
  await page.getByTestId('batch-prepare-back').click()
  await expect(review).toHaveCount(0)
  await fallback.click()
  await expect(fallback.getByRole('checkbox')).toBeChecked()
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toHaveCount(0)
  await create.click()
  await expect(review).toContainText('plan-2')
  await expect(review).toContainText('已開啟（OS 未回應 ACPI 時改為強制關機）')
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toBeDisabled()
  expect(requests(c, 'batch/prepare/plans').map(r => r.body)).toEqual([
    { members: [{ nodeUuid: 'node-A' }], concurrency: 1, forceOffFallback: false },
    { members: [{ nodeUuid: 'node-A' }], concurrency: 1, forceOffFallback: true },
  ])
  expect(requests(c, 'batch-deploy/execute')).toHaveLength(0)
})

for (const value of [true, false, undefined]) {
  test('board displays frozen fallback ' + value, async ({ page }) => {
    const b = batch()
    b.forceOffFallback = value
    await api(page, state(), [b])
    const board = page.getByTestId('batch-board')
    if (value === undefined) await expect(board).not.toContainText('強制關機備援')
    else await expect(board).toContainText(value ? '強制關機備援：開' : '強制關機備援：關')
  })
}

test('T93-01 displays backend stage message, falls back to generic label when empty, and translates to English', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false
  c.nodes[0]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '請先完成上一個步驟。' }]
  c.nodes[1]!.eligible = false
  c.nodes[1]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '' }]

  await page.getByTestId('batch-prepare-open').click()
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('請先完成上一個步驟。（PREPARE_STAGE_UNAVAILABLE）')
  await expect(page.getByTestId('batch-prepare-reasons-node-B')).toContainText('目前狀態不可執行回收（PREPARE_STAGE_UNAVAILABLE）')

  await page.getByTestId('batch-prepare-cancel').click()
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('batch-prepare-open').click()
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('Please complete the previous step first.（PREPARE_STAGE_UNAVAILABLE）')
})

test('T93-02 warning section title shows "提醒事項：" when ineligible and "提醒事項（仍可勾選）：" when eligible', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false
  c.nodes[0]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }]
  c.nodes[0]!.warnings = [{ code: 'ACTIVE_OS_WILL_STOP', message: '這台目前是 active，回收會結束現有 OS' }]

  c.nodes[1]!.eligible = true
  c.nodes[1]!.reasons = []
  c.nodes[1]!.warnings = [{ code: 'POWER_ON_SHUTDOWN', message: '這台開機中，回收會先要求正常關機' }]

  await page.getByTestId('batch-prepare-open').click()
  const warnA = page.getByTestId('batch-prepare-warnings-node-A')
  await expect(warnA).toContainText('提醒事項：')
  await expect(warnA).not.toContainText('提醒事項（仍可勾選）：')

  const warnB = page.getByTestId('batch-prepare-warnings-node-B')
  await expect(warnB).toContainText('提醒事項（仍可勾選）：')

  await page.getByTestId('batch-prepare-cancel').click()
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('batch-prepare-open').click()
  await expect(page.getByTestId('batch-prepare-warnings-node-A')).toContainText('Warnings:')
  await expect(page.getByTestId('batch-prepare-warnings-node-A')).not.toContainText('Warnings (still selectable):')
  await expect(page.getByTestId('batch-prepare-warnings-node-B')).toContainText('Warnings (still selectable):')
})

test('T93-04 active node with PREPARE_STAGE_UNAVAILABLE shows hint to use step 8, while non-active does not', async ({ page }) => {
  const c = await api(page)
  c.nodes[0]!.eligible = false
  c.nodes[0]!.provisionState = 'active'
  c.nodes[0]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }]

  c.nodes[1]!.eligible = false
  c.nodes[1]!.provisionState = 'manageable'
  c.nodes[1]!.reasons = [{ code: 'PREPARE_STAGE_UNAVAILABLE', message: '本次流程已完成此步驟。' }]

  const btn = page.getByTestId('batch-prepare-open')
  await expect(btn).toHaveText('2批次回收至可管理')
  await expect(btn).toHaveAttribute('title', '第 2 步：把機器退回 manageable；已部署的機器請用批次退役回收')

  await btn.click()
  await expect(page.getByTestId('batch-prepare-dialog')).toContainText('批次回收至可管理 · 選擇機器')

  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('已部署的機器要回收，請使用第 8 步「退役與回收入池」。')
  await expect(page.getByTestId('batch-prepare-reasons-node-B')).not.toContainText('已部署的機器要回收，請使用第 8 步「退役與回收入池」。')

  await page.getByTestId('batch-prepare-cancel').click()
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('batch-prepare-open').click()
  await expect(page.getByTestId('batch-prepare-reasons-node-A')).toContainText('To recycle a deployed machine, please use Step 8 "Retire & Recycle to Pool".')
})

test('S3a expired frozen plan displays 120-second validity alert and disables submit', async ({ page }) => {
  await page.clock.install()
  await api(page)
  await freeze(page)
  await expect(page.getByTestId('batch-prepare-expired-alert')).toHaveCount(0)
  await page.clock.runFor(121000)
  const alert = page.getByTestId('batch-prepare-expired-alert')
  await expect(alert).toBeVisible()
  await expect(alert).toContainText('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')
  await expect(page.getByTestId('batch-prepare-confirm-submit')).toBeDisabled()
})

