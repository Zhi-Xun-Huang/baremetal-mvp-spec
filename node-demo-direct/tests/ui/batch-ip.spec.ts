import { expect, test, type Locator, type Page } from '@playwright/test'
import type {
  BatchDeployBatch, BatchIpPlan, BatchIpPlanRequest, BatchIpPreflightNode, BatchIpPreflightRequest,
  BatchIpRequestMember, BatchMemberStatus, BatchRunStatus, DemoState,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const origin = 'http://127.0.0.1:5374'
const preflightPath = 'batch/ip/preflight', plansPath = 'batch/ip/plans', executePath = 'batch-deploy/execute'
const statuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
const id = (i: number) => `89000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
const name = (i: number) => 'SYN-IP-' + String.fromCharCode(65 + i)
const oldIp = (i: number) => `10.89.7.${10 + i}`
const change = (i: number, ip = `10.89.7.${50 + i}`): BatchIpRequestMember => ({ nodeUuid: id(i), ip })
const partialMessage = '舊網路已部分解除，請重新做網路準備'
const han = /\p{Script=Han}/u

function stateFixture(count = 3): DemoState {
  const checkedAt = new Date().toISOString()
  const machine: DemoState['machine'] = {
    id: id(0), name: name(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1',
    managementIp: '192.0.2.10', deploymentIp: oldIp(0), mac: '02:00:00:00:00:01',
    bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32,
    gpus: [], disks: [], provisionState: 'manageable', powerState: 'power off', lastError: null,
    raidInterface: 'agent', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    machine, fleetEnabled: true,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: id(i), name: name(i), deploymentIp: oldIp(i) }, readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt, error: null, historical: false },
    capabilities: { hardwareEnabled: true, batchIp: true, batchDeploy: true, batchInspect: true, batchErase: true,
      batchReady: true, batchPrepare: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '' },
    stages: [], jobs: [], evidence: [], quarantine: false, updatedAt: checkedAt,
    catalog: { images: [], checkedAt, error: null, notice: '' },
  }
}

function preflightRows(state: DemoState): BatchIpPreflightNode[] {
  return state.assets.map(({ machine }, i) => ({
    nodeUuid: machine.id, eligible: true, reasons: [], warnings: [], provisionState: i === 1 ? 'available' : 'manageable',
    currentIp: oldIp(i), networkAttached: i === 1, subnetCidr: '10.89.7.0/24', gatewayIp: '10.89.7.1',
    allocationPools: [{ start: '10.89.7.10', end: '10.89.7.120' }, { start: '10.89.7.200', end: '10.89.7.254' }],
    unchanged: false,
  }))
}

function frozen(body: BatchIpPlanRequest, rows: BatchIpPreflightNode[], index = 1): BatchIpPlan {
  return {
    id: `89000001-0000-4000-8000-${String(index).padStart(12, '0')}`, action: 'batch_ip',
    confirmation: `IP ${body.members.length}`, digest: index.toString(16).padStart(64, '0'), createdBy: 'synthetic',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(), concurrency: body.concurrency ?? 1,
    members: body.members.map(({ nodeUuid, ip }) => {
      const i = rows.findIndex(row => row.nodeUuid === nodeUuid), row = rows[i]!, before = row.currentIp!
      return { nodeUuid, nodeName: name(i), cycleNumber: 1, profileHash: 'a'.repeat(64), snapshotHash: 'b'.repeat(64),
        networkHash: 'c'.repeat(64), oldIp: before, newIp: ip, releaseNetwork: row.networkAttached && before !== ip,
        unchanged: before === ip, warnings: [] }
    }),
  }
}

function batch(plan: BatchIpPlan, status: BatchRunStatus, memberStatuses: BatchMemberStatus[]): BatchDeployBatch {
  return {
    action: 'batch_ip', batchId: '89000002-0000-4000-8000-000000000001', planId: plan.id, digest: plan.digest,
    status, operator: 'synthetic', confirmedAt: new Date().toISOString(), dispatchDeadlineAt: new Date(Date.now() + 1_800_000).toISOString(),
    stopReason: null, cancelledAt: null, reconciling: false, concurrency: plan.concurrency, ipaBaseline: {},
    counts: Object.fromEntries(statuses.map(key => [key, memberStatuses.filter(s => s === key).length])) as BatchDeployBatch['counts'],
    unresolvedCount: memberStatuses.filter(s => ['pending', 'admitting', 'running', 'unknown'].includes(s)).length,
    members: plan.members.map((member, i) => ({ ...member, memberId: `SYN-${i}`, status: memberStatuses[i]!,
      childPlanId: null, jobId: null, resultCode: null, startedAt: null, finishedAt: null,
      message: memberStatuses[i] === 'succeeded' ? `部署 IP 已更新為 ${member.newIp}${member.releaseNetwork ? '；請重新做網路準備' : ''}` : null })),
  }
}

type ApiCall = { path: string; method: string; body: unknown }

async function openBatchTab(page: Page, state = stateFixture(), batches: BatchDeployBatch[] = []) {
  const rows = preflightRows(state), requests: ApiCall[] = [], plans: BatchIpPlan[] = [], unexpected: ApiCall[] = []
  const api = { rows, plans, batches, unexpected, rejected: new Map<string, BatchIpPreflightNode['reasons']>(),
    calls: (path: string) => requests.filter(call => call.path === path) }
  await page.context().route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort('blockedbyclient')
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length), method = request.method()
    const body: unknown = request.postData() ? request.postDataJSON() : undefined
    const call = { path, method, body }
    requests.push(call)
    switch (`${method} ${path}`) {
      case 'GET bootstrap': return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
      case 'GET state':
      case 'POST refresh':
      case 'POST images': return route.fulfill({ json: state })
      case 'GET batch-deploy/batches': return route.fulfill({ json: { batches: api.batches, defaultTemplate: '' } })
      case `POST ${preflightPath}`: {
        const input = body as BatchIpPreflightRequest
        const nodes = 'nodeUuids' in input
          ? input.nodeUuids.map(uuid => rows.find(row => row.nodeUuid === uuid)!)
          : input.members.map(({ nodeUuid, ip }) => {
            const row = rows.find(row => row.nodeUuid === nodeUuid)!, reasons = api.rejected.get(nodeUuid) ?? row.reasons
            return { ...row, eligible: !reasons.length, reasons, unchanged: row.currentIp === ip }
          })
        return route.fulfill({ json: { eligible: nodes.every(row => row.eligible), nodes } })
      }
      case `POST ${plansPath}`: {
        const plan = frozen(body as BatchIpPlanRequest, rows, plans.length + 1)
        plans.push(plan)
        return route.fulfill({ json: { eligible: true, nodes: rows, plan } })
      }
      case `POST ${executePath}`: {
        const plan = plans.at(-1)!
        const accepted = batch(plan, 'confirmed', plan.members.map(() => 'pending'))
        api.batches = [accepted]
        return route.fulfill({ status: 202, json: { batchId: accepted.batchId } })
      }
    }
    unexpected.push(call)
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic API request' } })
  })
  await page.goto('/')
  await page.getByTestId('tab-batch').click()
  await expect(page.getByTestId('batch-actions')).toBeVisible()
  return api
}

const control = (page: Page, key: string) => page.getByTestId('batch-ip-' + key)
const label = (page: Page, i: number) => control(page, 'node-' + id(i))
const card = (page: Page, i: number) => page.locator('.batch-ip-node-card').filter({ has: label(page, i) })
const box = (page: Page, i: number) => label(page, i).getByRole('checkbox')
const field = (page: Page, i: number) => control(page, 'value-' + id(i)).and(page.getByRole('textbox'))
const start = (page: Page) => control(page, 'start').and(page.getByRole('textbox'))
const confirm = (page: Page) => control(page, 'confirm-submit')
const reviewMember = (page: Page, i: number) => control(page, 'plan-member-' + id(i))
const board = (page: Page) => page.getByTestId('batch-board')
const member = (page: Page, i: number) => page.getByTestId('batch-member-' + id(i))

async function openIp(page: Page) {
  await control(page, 'open').click()
  await expect(control(page, 'dialog')).toBeVisible()
  await expect(control(page, 'select-all').getByRole('checkbox')).toBeEnabled()
}
async function select(page: Page, i: number, ip?: string) {
  await expect(box(page, i)).toBeEnabled()
  await label(page, i).click()
  await expect(box(page, i)).toBeChecked()
  if (ip) await field(page, i).fill(ip)
}
async function freeze(page: Page) {
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
}

const legacyButtons = ['2批次回收至可管理', '3批次盤點', '4批次擦除', '5批次網路準備', '6批次部署']
for (const flag of [false, undefined]) test(`missing or disabled batchIp (${flag}) preserves the other entries without IP requests`, async ({ page }) => {
  await page.clock.install()
  const state = stateFixture()
  if (flag === undefined) delete state.capabilities.batchIp
  else state.capabilities.batchIp = flag
  const api = await openBatchTab(page, state)
  await page.clock.runFor(10_000)
  await expect(control(page, 'open')).toHaveCount(0)
  await expect(page.getByTestId('batch-actions').getByRole('button')).toHaveText(legacyButtons)
  expect([...api.calls(preflightPath), ...api.calls(plansPath), ...api.unexpected]).toEqual([])
})

const issues = [
  { code: 'IP_REQUIRES_IDLE_NODE', message: '已部署或使用中的機器不能改部署 IP' },
  { code: 'IP_PILOT_FIXED', message: '固定試點機的部署 IP 不可變更' },
  { code: 'IP_IN_USE_BY_NODE', message: '新 IP 已登記給另一台機器' },
  { code: 'IP_IN_USE_BY_PORT', message: '新 IP 已由其他 Neutron port 使用' },
  { code: 'IP_OLD_PORT_AMBIGUOUS', message: '舊 MAC 無法唯一對應已綁定的 port' },
  { code: 'SYN_FUTURE_CODE', message: 'Synthetic reason from the backend' },
]

test('entry order and nodeUuids preflight show the network baseline and block ineligible machines', async ({ page }) => {
  const api = await openBatchTab(page, stateFixture(7))
  for (const [i, issue] of issues.entries()) Object.assign(api.rows[i + 1]!, { eligible: false, reasons: [issue] })
  await expect(page.getByTestId('batch-actions').getByRole('button')).toHaveText(['批次設定部署 IP', ...legacyButtons])
  expect(api.calls(preflightPath)).toEqual([])
  await openIp(page)
  expect(api.calls(preflightPath)).toEqual([{ method: 'POST', path: preflightPath, body: { nodeUuids: api.rows.map(row => row.nodeUuid) } }])
  for (const [i, row] of api.rows.entries()) {
    await expect(card(page, i)).toContainText(row.currentIp!)
    await expect(card(page, i)).toContainText(row.provisionState!)
    await expect(card(page, i)).toContainText('10.89.7.0/24')
    await expect(card(page, i)).toContainText('10.89.7.10 ~ 10.89.7.120, 10.89.7.200 ~ 10.89.7.254')
  }
  await expect(card(page, 1)).toContainText('已掛網路，改 IP 會先解除舊網路，之後需重新做第 5 步')
  await expect(card(page, 0)).not.toContainText('已掛網路')
  await control(page, 'select-all').click()
  await expect(box(page, 0)).toBeChecked()
  for (const [i, issue] of issues.entries()) {
    await expect(box(page, i + 1)).toBeDisabled()
    await expect(box(page, i + 1)).not.toBeChecked()
    await expect(control(page, 'reasons-' + id(i + 1))).toContainText(`${issue.message}（${issue.code}）`)
  }
  expect(api.calls(plansPath)).toEqual([])
})

test('start IP follows selected rows in list order and explicit reapply overwrites per-machine edits', async ({ page }) => {
  await openBatchTab(page)
  await openIp(page)
  await select(page, 2)
  await select(page, 0)
  await select(page, 1)
  await start(page).fill('10.89.7.90')
  for (const i of [0, 1, 2]) await expect(field(page, i)).toHaveValue(`10.89.7.${90 + i}`)
  await field(page, 1).fill('10.89.7.211')
  await start(page).fill('10.89.7.100')
  await expect(field(page, 1)).toHaveValue('10.89.7.211')
  await expect(field(page, 2)).toHaveValue('10.89.7.102')
  await control(page, 'apply-start').click()
  for (const i of [0, 1, 2]) await expect(field(page, i)).toHaveValue(`10.89.7.${100 + i}`)
})

test('increment stops at 254 without rolling over to the next subnet', async ({ page }) => {
  await openBatchTab(page)
  await openIp(page)
  await control(page, 'select-all').click()
  await start(page).fill('10.89.7.253')
  await expect(field(page, 0)).toHaveValue('10.89.7.253')
  await expect(field(page, 1)).toHaveValue('10.89.7.254')
  await expect(field(page, 2)).toHaveValue(oldIp(2))
  await expect(control(page, 'dialog')).toContainText('IP 末段超過 254，已停止後續機器的自動填入')
  await start(page).fill('10.89.7.240')
  await expect(field(page, 2)).toHaveValue('10.89.7.242')
  await expect(control(page, 'dialog')).not.toContainText('IP 末段超過 254')
})

test('unchanged, duplicate and invalid IP badges react to edits and invalid values cannot request a plan', async ({ page }) => {
  const api = await openBatchTab(page)
  await openIp(page)
  await select(page, 0)
  await select(page, 1, oldIp(0))
  await expect(card(page, 0)).toContainText('不變')
  for (const i of [0, 1]) await expect(card(page, i)).toContainText('批次內重複')
  await expect(control(page, 'plan-create')).toBeDisabled()
  await field(page, 1).fill('10.89.7.010')
  await expect(card(page, 1)).toContainText('格式錯誤（需私有 IPv4）')
  await expect(card(page, 0)).not.toContainText('批次內重複')
  await expect(control(page, 'plan-create')).toBeDisabled()
  await field(page, 1).fill('8.8.8.8')
  await expect(card(page, 1)).toContainText('格式錯誤（需私有 IPv4）')
  await field(page, 1).fill('10.89.7.52')
  await expect(card(page, 1)).not.toContainText('格式錯誤')
  await expect(control(page, 'plan-create')).toBeEnabled()
  expect(api.calls(preflightPath)).toHaveLength(1)
  expect(api.calls(plansPath)).toEqual([])
})

test('full members preflight deselects a newly ineligible machine and sends only eligible IPs to plans', async ({ page }) => {
  const api = await openBatchTab(page, stateFixture(4))
  await openIp(page)
  await control(page, 'select-all').click()
  await start(page).fill('10.89.7.50')
  const all = [0, 1, 2, 3].map(i => change(i)), remaining = [all[0], all[2], all[3]]
  api.rejected.set(id(1), [issues[3]!])
  await control(page, 'plan-create').click()
  await expect(control(page, 'dialog-error')).toContainText('已取消勾選不合格機器')
  await expect(box(page, 1)).not.toBeChecked()
  await expect(box(page, 1)).toBeDisabled()
  await expect(control(page, 'reasons-' + id(1))).toContainText(issues[3]!.message)
  expect(api.calls(preflightPath).at(-1)).toEqual({ method: 'POST', path: preflightPath, body: { members: all } })
  expect(api.calls(plansPath)).toEqual([])
  await freeze(page)
  expect(api.calls(preflightPath).at(-1)?.body).toEqual({ members: remaining })
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath, body: { members: remaining, concurrency: 2 } }])
})

for (const release of [true, false]) test(`frozen review and exact execution body with release=${release}`, async ({ page }) => {
  const api = await openBatchTab(page)
  await openIp(page)
  await select(page, 0, change(0).ip)
  if (release) {
    await select(page, 1, change(1).ip)
    await select(page, 2)
  }
  await freeze(page)
  const dialog = control(page, 'dialog'), window = control(page, 'confirm-window'), network = control(page, 'confirm-release')
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await expect(dialog.getByRole('checkbox')).toHaveCount(release ? 2 : 1)
  await expect(control(page, 'review')).toContainText('不開機、不擦除、不部署')
  await expect(control(page, 'review')).toContainText('需重新做第 5 步')
  await expect(reviewMember(page, 0)).toContainText(`${oldIp(0)} → ${change(0).ip}`)
  await expect(confirm(page)).toBeDisabled()
  if (release) {
    await expect(reviewMember(page, 1)).toContainText(`${oldIp(1)} → ${change(1).ip}`)
    await expect(reviewMember(page, 1)).toContainText('將先解除舊網路')
    await expect(reviewMember(page, 2)).toContainText(oldIp(2))
    await expect(reviewMember(page, 2)).toContainText('不變')
    await expect(network).toContainText('這 1 台的舊網路會被解除')
    await network.click()
    await expect(confirm(page)).toBeDisabled()
    await network.click()
  } else await expect(network).toHaveCount(0)
  await window.click()
  if (release) {
    await expect(confirm(page)).toBeDisabled()
    expect(api.calls(executePath)).toEqual([])
    await network.click()
  }
  await expect(confirm(page)).toBeEnabled()
  await confirm(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect(dialog).not.toBeVisible()
  await expect(board(page)).toBeVisible()
  const plan = api.plans[0]!
  expect(api.calls(plansPath)[0]?.body).toEqual({ members: release ? [change(0), change(1), change(2, oldIp(2))] : [change(0)], concurrency: release ? 2 : 1 })
  expect(api.calls(executePath)).toEqual([{ method: 'POST', path: executePath, body: {
    planId: plan.id, digest: plan.digest, confirmation: `IP ${release ? 3 : 1}`, exclusiveWindow: true,
    ...(release ? { releaseNetwork: true } : {}), idempotencyKey: expect.stringMatching(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/),
  } }])
  expect(api.unexpected).toEqual([])
})

test('back discards the frozen review and editing an IP requires a new plan and fresh consents', async ({ page }) => {
  const api = await openBatchTab(page)
  await openIp(page)
  await select(page, 1, change(1).ip)
  await freeze(page)
  for (const suffix of ['confirm-window', 'confirm-release']) await control(page, suffix).click()
  await expect(confirm(page)).toBeEnabled()
  await control(page, 'back').click()
  await expect(control(page, 'review')).toHaveCount(0)
  await expect(confirm(page)).toHaveCount(0)
  await expect(field(page, 1)).toHaveValue(change(1).ip)
  await field(page, 1).fill('10.89.7.219')
  await freeze(page)
  expect(api.plans[0]?.id).not.toBe(api.plans[1]?.id)
  expect(api.calls(plansPath).map(call => call.body)).toEqual([
    { members: [change(1)], concurrency: 1 }, { members: [change(1, '10.89.7.219')], concurrency: 1 },
  ])
  await expect(reviewMember(page, 1)).toContainText(`${oldIp(1)} → 10.89.7.219`)
  for (const suffix of ['confirm-window', 'confirm-release']) await expect(control(page, suffix).getByRole('checkbox')).not.toBeChecked()
  await expect(confirm(page)).toBeDisabled()
  expect(api.calls(executePath)).toEqual([])
})

test('expired IP plan disables both consents and submission', async ({ page }) => {
  await page.clock.install()
  const api = await openBatchTab(page)
  await openIp(page)
  await select(page, 1, change(1).ip)
  await freeze(page)
  await expect(control(page, 'countdown')).toContainText(/剩餘：\d+ 秒/)
  for (const suffix of ['confirm-window', 'confirm-release']) await control(page, suffix).click()
  await expect(confirm(page)).toBeEnabled()
  await page.clock.fastForward(121_000)
  await expect(control(page, 'countdown')).toHaveText('計畫已到期，請重新準備')
  await expect(confirm(page)).toBeDisabled()
  for (const suffix of ['confirm-window', 'confirm-release']) await expect(control(page, suffix).getByRole('checkbox')).toBeDisabled()
  expect(api.calls(executePath)).toEqual([])
})

function boardPlan(state: DemoState) {
  return frozen({ members: [change(0), change(1), change(2, oldIp(2))], concurrency: 2 }, preflightRows(state))
}

test('IP board polls from setting to complete and translates both variable result messages', async ({ page }) => {
  await page.clock.install()
  const state = stateFixture(), plan = boardPlan(state)
  const api = await openBatchTab(page, state, [batch(plan, 'dispatching', ['running', 'running', 'pending'])])
  await expect(board(page).getByRole('heading', { name: '批次設定部署 IP 看板' })).toBeVisible()
  await expect(board(page)).toContainText('設定中')
  await expect(member(page, 0)).toContainText('設定中')
  await expect(board(page).getByTestId('batch-count-running')).toContainText('2')
  api.batches = [batch(plan, 'completed', ['succeeded', 'succeeded', 'succeeded'])]
  await page.clock.runFor(3100)
  await expect(board(page)).toContainText('全部設定完成')
  await expect(member(page, 0)).toContainText('設定完成')
  await expect(member(page, 1)).toContainText(`${oldIp(1)} → ${change(1).ip}`)
  await expect(member(page, 2)).toContainText('不變')
  await expect(member(page, 1)).toContainText('已解除舊網路，需重做第 5 步')
  await expect(member(page, 0)).toContainText(`部署 IP 已更新為 ${change(0).ip}`)
  await expect(member(page, 1)).toContainText(`部署 IP 已更新為 ${change(1).ip}；請重新做網路準備`)
  await page.getByTestId('language-toggle').click()
  await expect(board(page).getByRole('heading', { name: 'Batch Configure Deployment IP Board' })).toBeVisible()
  await expect(member(page, 0)).toContainText(`Deployment IP updated to ${change(0).ip}`)
  await expect(member(page, 1)).toContainText(`Deployment IP updated to ${change(1).ip}; please rerun network prep`)
  await expect(member(page, 2)).toContainText('Unchanged')
})

test('failed IP board member shows the backend partial release message and the mapped failure', async ({ page }) => {
  const state = stateFixture(), record = batch(boardPlan(state), 'partial', ['succeeded', 'failed', 'blocked'])
  Object.assign(record.members[1]!, { message: partialMessage, resultCode: 'BATCH_IP_FAILED' })
  await openBatchTab(page, state, [record])
  await expect(member(page, 1)).toContainText('設定失敗')
  await expect(member(page, 1)).toContainText(partialMessage)
  await expect(member(page, 1)).toContainText('部署 IP 設定失敗；請到單機頁查看（BATCH_IP_FAILED）')
})

test('IP board distinguishes a frozen release request from a completed release', async ({ page }) => {
  const state = stateFixture(), record = batch(boardPlan(state), 'partial', ['succeeded', 'blocked', 'succeeded'])
  record.members[1]!.resultCode = 'IP_OLD_PORT_AMBIGUOUS'
  await openBatchTab(page, state, [record])
  await expect(member(page, 1)).toContainText('未啟動（前置攔截）')
  await expect(member(page, 1)).not.toContainText('已解除舊網路，需重做第 5 步', { timeout: 1500 })
})

test('existing prepare board keeps its own labels and node controls', async ({ page }) => {
  const state = stateFixture(), record = batch(boardPlan(state), 'completed', ['succeeded', 'succeeded', 'succeeded'])
  record.action = 'batch_prepare'
  record.members[0]!.message = '已回收至 manageable，可進行硬體盤點'
  await openBatchTab(page, state, [record])
  await expect(board(page).getByRole('heading', { name: '批次回收看板' })).toBeVisible()
  await expect(board(page)).toContainText('全部回收完成')
  await expect(member(page, 0)).toContainText('已回收至 manageable，可進行硬體盤點')
  await expect(member(page, 0)).not.toContainText('設定完成')
  await expect(page.getByTestId('batch-switch-' + id(0))).toHaveText('切換至此機')
})

test('English titles and release consent cover both IP selection and frozen review', async ({ page }) => {
  await openBatchTab(page)
  await page.getByTestId('language-toggle').click()
  await expect(control(page, 'open')).toHaveText(/deployment IP/i)
  await openIp(page)
  await expect(control(page, 'dialog')).toContainText('Select Machines and Specify IPs')
  await select(page, 1, change(1).ip)
  await expect(card(page, 1)).toContainText('Network attached')
  await freeze(page)
  await expect(control(page, 'dialog')).toContainText('Review Frozen Plan')
  await expect(control(page, 'confirm-release')).toContainText(/old network/i)
  await expect(control(page, 'review')).toContainText('does not power on, erase, or deploy')
  await expect(confirm(page)).toHaveText('Confirm Batch IP Configuration')
})

test('English selection localizes select all, selected count and current IP labels', async ({ page }) => {
  await openBatchTab(page)
  await page.getByTestId('language-toggle').click()
  await openIp(page)
  await select(page, 1, change(1).ip)
  await expect(control(page, 'dialog')).not.toContainText(han)
})

test('English frozen review localizes the countdown and deployment IP label', async ({ page }) => {
  await openBatchTab(page)
  await page.getByTestId('language-toggle').click()
  await openIp(page)
  await select(page, 1, change(1).ip)
  await freeze(page)
  await expect.soft(control(page, 'countdown')).not.toContainText(han)
  await expect.soft(reviewMember(page, 1)).not.toContainText(han)
})

test('English IP dialog and board localize the T88 ambiguous port and partial release statuses', async ({ page }) => {
  const state = stateFixture(), record = batch(boardPlan(state), 'partial', ['succeeded', 'failed', 'blocked'])
  Object.assign(record.members[1]!, { message: partialMessage, resultCode: 'BATCH_IP_FAILED' })
  const api = await openBatchTab(page, state, [record])
  Object.assign(api.rows[1]!, { eligible: false, reasons: [issues[4]!] })
  await page.getByTestId('language-toggle').click()
  await expect(member(page, 1)).toContainText('Configuration Failed')
  await openIp(page)
  const reason = control(page, 'reasons-' + id(1))
  await expect(reason).toContainText('IP_OLD_PORT_AMBIGUOUS')
  await expect.soft(reason).not.toContainText(han, { timeout: 1500 })
  await control(page, 'cancel').click()
  await expect(member(page, 1)).toContainText('Deployment IP configuration failed; check single-node page')
  await expect.soft(member(page, 1)).not.toContainText(han, { timeout: 1500 })
})

async function noOverflow(surface: Locator) {
  await expect.poll(() => surface.evaluate(element => {
    const root = document.documentElement, rect = element.getBoundingClientRect()
    return { page: root.scrollWidth - root.clientWidth, inside: element.scrollWidth - element.clientWidth,
      outside: Math.max(0, Math.ceil(-rect.left), Math.ceil(rect.right - root.clientWidth)) }
  }), { timeout: 2000 }).toEqual({ page: 0, inside: 0, outside: 0 })
}

test('dark IP board fits a 390px viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const state = stateFixture()
  await openBatchTab(page, state, [batch(boardPlan(state), 'completed', ['succeeded', 'succeeded', 'succeeded'])])
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(board(page)).toBeVisible()
  await noOverflow(board(page))
})

for (const step of ['selection', 'review']) test(`dark English IP ${step} fits a 390px viewport`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openBatchTab(page)
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByTestId('language-toggle').click()
  await openIp(page)
  await select(page, 1, change(1).ip)
  if (step === 'review') await freeze(page)
  await noOverflow(control(page, 'dialog'))
  await noOverflow(step === 'selection' ? card(page, 1) : reviewMember(page, 1))
})
