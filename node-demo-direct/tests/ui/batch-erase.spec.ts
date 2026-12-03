import { expect, test, type Locator, type Page } from '@playwright/test'
import type {
  BatchDeployBatch, BatchErasePlan, BatchErasePlanRequest, BatchErasePreflightNode,
  BatchEraseRaidTarget, BatchMemberStatus, BatchRunStatus, DemoState, Disk,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

// Follow the active Playwright config's baseURL (default config → 5374; the
// temporary T176 config overrides it to 5375 without editing this file).
// Evaluated per test via test.info(), so it works inside openBatchTab.
function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}
const preflightPath = 'batch/erase/preflight'
const plansPath = 'batch/erase/plans'
const executePath = 'batch-deploy/execute'
const statuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const han = /\p{Script=Han}/u
const directLabel = '只擦除（單碟部署）'
const raidLabel = '擦除並建立 OS RAID1'
const raidReason = 'OS RAID1 需要至少兩顆已核定的磁碟'
const directComplete = '擦除完成；可進行網路準備'
const raidComplete = '擦除完成並建立 OS RAID1；可進行網路準備'
const id = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
const name = (index: number) => 'SYN-' + String.fromCharCode(65 + index)
const direct = (index: number): BatchErasePlanRequest['members'][number] => ({ nodeUuid: id(index), storageMode: 'direct' })
function disks(index: number): Disk[] {
  const label = String.fromCharCode(65 + index)
  return Array.from({ length: index === 1 ? 3 : 1 }, (_, disk) => ({
    model: `SYN-NVMe ${label}${disk + 1}`, serial: `SYN-${label}-${disk + 1}`,
    wwn: `eui.${(label.toLowerCase() + String(disk + 1)).padStart(32, '0')}`,
    sizeBytes: 512 * 1024 ** 3, role: 'Synthetic',
  }))
}
const raidDisks = disks(1).map(disk => disk.wwn)
const pair = (first: number, second: number): BatchEraseRaidTarget => ({
  kind: 'raid', memberWwns: [raidDisks[first]!, raidDisks[second]!],
})
const raid = (first = 0, second = 1): BatchErasePlanRequest['members'][number] => ({
  nodeUuid: id(1), storageMode: 'raid1', storageTarget: pair(first, second),
})

function fixture(count = 3): DemoState {
  const checkedAt = new Date().toISOString()
  const machine: DemoState['machine'] = {
    id: id(0), name: name(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1',
    managementIp: '192.0.2.10', deploymentIp: '192.0.2.20', mac: '02:00:00:00:00:01',
    bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32,
    gpus: [], disks: disks(0), provisionState: 'manageable', powerState: 'power off',
    lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    machine, fleetEnabled: true,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: id(i), name: name(i), disks: disks(i), deploymentIp: '192.0.2.' + (20 + i),
        mac: '02:00:00:00:00:' + String(i + 1).padStart(2, '0') },
      readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt, error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, batchDeploy: true, batchInspect: true, batchErase: true, batchReady: true,
      batchPrepare: true, batchDispatch: true, storageMode: 'direct', raidEnabled: true, raidReason: '',
    },
    stages: ([
      ['prepare', '準備機器'],
      ['inspect', '硬體盤點'],
      ['erase', '完整磁碟擦除'],
      ['ready', '部署準備'],
      ['deploy', '部署作業系統'],
    ] as const).map(([id, title]) => ({
      id, title, buttonLabel: title, description: title, reason: '', destructive: id === 'erase' || id === 'deploy', enabled: true, status: 'ready' as const,
    })), jobs: [], evidence: [], quarantine: false, updatedAt: checkedAt,
    catalog: { images: [], checkedAt, error: null, notice: '' },
  }
}

function preflight(state: DemoState): BatchErasePreflightNode[] {
  return state.assets.map(({ machine }, i) => ({
    nodeUuid: machine.id, eligible: true, reasons: [], warnings: [], provisionState: 'manageable',
    powerState: 'power off', newMachine: false, storageModes: i === 1 ? ['direct', 'raid1'] : ['direct'],
    raidTargets: i === 1 ? [pair(0, 1), pair(0, 2), pair(1, 2)] : [],
    diskCount: machine.disks.length, raidReason: i === 1 ? null : raidReason,
  }))
}

function frozen(index: number, body: BatchErasePlanRequest, state: DemoState): BatchErasePlan {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    action: 'batch_erase', confirmation: 'ERASE ' + body.members.length, digest: index.toString(16).padStart(64, '0'),
    createdBy: 'synthetic', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
    concurrency: body.concurrency ?? 1, ipaBaseline: {},
    members: body.members.map(member => {
      const machine = state.assets.find(asset => asset.machine.id === member.nodeUuid)!.machine
      return {
        ...member, nodeName: machine.name, cycleNumber: 1, profileHash: 'a'.repeat(64), snapshotHash: 'b'.repeat(64),
        provisionState: 'manageable', powerState: 'power off', newMachine: false, warnings: [],
        diskCount: machine.disks.length, inventoryHash: 'c'.repeat(64),
        storageApproval: { diskWwns: machine.disks.map(disk => disk.wwn), reportSha256: 'd'.repeat(64) },
      }
    }),
  }
}

function batch(plan: BatchErasePlan, status: BatchRunStatus, memberStatuses: BatchMemberStatus[]): BatchDeployBatch {
  return {
    action: 'batch_erase', batchId: '20000000-0000-4000-8000-000000000001', planId: plan.id, digest: plan.digest,
    status, operator: 'synthetic', confirmedAt: new Date().toISOString(),
    dispatchDeadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(), stopReason: null, cancelledAt: null,
    counts: Object.fromEntries(statuses.map(key => [key, memberStatuses.filter(status => status === key).length])) as BatchDeployBatch['counts'],
    unresolvedCount: memberStatuses.filter(status => ['pending', 'admitting', 'running', 'unknown'].includes(status)).length,
    reconciling: false, concurrency: plan.concurrency, ipaBaseline: {},
    members: plan.members.map((member, i) => ({
      ...member, memberId: 'SYN-MEMBER-' + i, status: memberStatuses[i]!, childPlanId: null, jobId: null, resultCode: null,
      startedAt: null, finishedAt: null,
      message: memberStatuses[i] === 'succeeded' ? member.storageMode === 'raid1' ? raidComplete : directComplete : null,
    })),
  }
}

type ApiCall = { path: string; method: string; body: unknown }
async function openBatchTab(page: Page, options: { state?: DemoState; batches?: BatchDeployBatch[] } = {}) {
  const state = options.state ?? fixture()
  const rows = preflight(state), requests: ApiCall[] = [], plans: BatchErasePlan[] = []
  const origin = activeOrigin()
  const control = { rows, plans, batches: options.batches ?? [], calls: (path: string) => requests.filter(call => call.path === path) }
  await page.context().route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort('blockedbyclient')
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length), method = request.method()
    const body: unknown = request.postData() ? request.postDataJSON() : undefined
    requests.push({ path, method, body })
    switch (`${method} ${path}`) {
      case 'GET bootstrap':
        return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
      case 'GET state':
      case 'POST refresh':
      case 'POST images':
        return route.fulfill({ json: state })
      case 'GET batch-deploy/batches':
        return route.fulfill({ json: { batches: control.batches, defaultTemplate: '' } })
      case `POST ${preflightPath}`:
        return route.fulfill({ json: { eligible: rows.every(row => row.eligible), nodes: rows } })
      case `POST ${plansPath}`: {
        const plan = frozen(plans.length + 1, body as BatchErasePlanRequest, state)
        plans.push(plan)
        return route.fulfill({ json: { eligible: true, nodes: rows, plan } })
      }
      case `POST ${executePath}`: {
        const plan = plans.at(-1)!
        const accepted = batch(plan, 'confirmed', plan.members.map(() => 'pending'))
        control.batches = [accepted]
        return route.fulfill({ status: 202, json: { batchId: accepted.batchId } })
      }
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic API request.' } })
  })
  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
  return control
}

const control = (page: Page, suffix: string) => page.getByTestId('batch-erase-' + suffix)
const row = (page: Page, index: number) => control(page, 'node-' + id(index))
const box = (page: Page, index: number) => row(page, index).getByRole('checkbox')
const mode = (page: Page, index: number) => control(page, 'mode-' + id(index))
const target = (page: Page, index: number) => control(page, 'target-' + id(index))
const confirm = (page: Page) => control(page, 'confirm-submit')
const board = (page: Page) => page.getByTestId('batch-board')
const member = (page: Page, index: number) => page.getByTestId('batch-member-' + id(index))

async function openErase(page: Page) {
  await page.getByTestId('phase-erase').getByRole('button').click()
  await expect(control(page, 'dialog')).toBeVisible()
  const selectAll = control(page, 'select-all')
  await expect(selectAll.getByRole('checkbox')).toBeEnabled()
  if (await selectAll.getByRole('checkbox').isChecked()) {
    await selectAll.click()
  }
  for (const i of [0, 1, 2]) {
    await expect(box(page, i)).not.toBeChecked()
  }
}
async function select(page: Page, index: number) {
  await expect(box(page, index)).toBeEnabled()
  await row(page, index).locator('label.el-checkbox').click()
  await expect(box(page, index)).toBeChecked()
}
async function dropdown(page: Page, selector: Locator) {
  await selector.click()
  const combobox = selector.getByRole('combobox')
  await expect(combobox).toHaveAttribute('aria-expanded', 'true')
  const listId = await combobox.getAttribute('aria-controls')
  expect(listId).toBeTruthy()
  return page.locator(`[role="listbox"][id="${listId}"]`)
}
async function choose(page: Page, selector: Locator, option: string | RegExp) {
  const list = await dropdown(page, selector)
  await list.getByRole('option', { name: option, exact: typeof option === 'string' }).click()
}
async function choosePair(page: Page, last: 2 | 3) {
  // Multi-select of individual disks: leave exactly B1 + B{last} selected.
  // Deselect unwanted disks first, because the picker allows at most two.
  const list = await dropdown(page, target(page, 1))
  const option = (n: number) => list.getByRole('option', { name: new RegExp(`SYN-NVMe B${n}\\b`) })
  const wanted = new Set([1, last])
  for (const n of [1, 2, 3]) {
    if (!wanted.has(n) && await option(n).getAttribute('aria-selected') === 'true') await option(n).click()
  }
  for (const n of wanted) {
    if (await option(n).getAttribute('aria-selected') !== 'true') await option(n).click()
  }
  await page.keyboard.press('Escape')
}
async function freeze(page: Page) {
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
}
async function freezeDirect(page: Page) {
  await openErase(page)
  await select(page, 0)
  await choose(page, mode(page, 0), directLabel)
  await freeze(page)
}
async function grantConsent(page: Page) {
  await control(page, 'confirm-window').click()
  await control(page, 'confirm-overwrite').click()
}

for (const flag of [false, undefined]) test(`disabled or missing erase capability (${flag}) disables multi-target step and never preflights`, async ({ page }) => {
  await page.clock.install()
  const state = fixture()
  if (flag === undefined) delete state.capabilities.batchErase
  else state.capabilities.batchErase = flag
  const api = await openBatchTab(page, { state })
  await page.clock.runFor(10_000)
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('phase-batch-note-erase')).toContainText('此步驟的批次功能未開啟')
  expect([...api.calls(preflightPath), ...api.calls(plansPath)]).toEqual([])
})

test('erase entry follows lifecycle order and opening reads preflight for the whole fleet', async ({ page }) => {
  const api = await openBatchTab(page)
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeEnabled()
  expect(api.calls(preflightPath)).toEqual([])
  await openErase(page)
  await expect(box(page, 0)).toBeEnabled()
  expect(api.calls(preflightPath)).toEqual([{ method: 'POST', path: preflightPath, body: { nodeUuids: [id(0), id(1), id(2)] } }])
})

test('selected machines have no default mode and direct-only exposes its reason and sole option', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await select(page, 1)
  for (const index of [0, 1]) await expect(mode(page, index)).toContainText('請選擇儲存方式')
  await expect(row(page, 0)).toContainText(raidReason)
  await expect(control(page, 'mode-missing')).toHaveText('請為每台選擇儲存方式')
  await expect(control(page, 'plan-create')).toBeDisabled()
  const options = (await dropdown(page, mode(page, 0))).getByRole('option')
  await expect(options).toHaveText([directLabel])
  await options.getByText(directLabel, { exact: true }).click()
  await expect(control(page, 'plan-create')).toBeDisabled()
  expect(api.calls(plansPath)).toEqual([])
})

test('RAID1 requires an explicit pair and plan uses exact per-machine payload with concurrency capped at two', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await control(page, 'select-all').click()
  await choose(page, mode(page, 0), directLabel)
  await choose(page, mode(page, 1), raidLabel)
  await choose(page, mode(page, 2), directLabel)
  await expect(target(page, 1)).toContainText('選擇兩顆實體磁碟')
  await expect(control(page, 'target-missing')).toHaveText('請為選擇 RAID1 的機器指定成員磁碟')
  await expect(control(page, 'plan-create')).toBeDisabled()
  expect(api.calls(plansPath)).toEqual([])
  const list = await dropdown(page, target(page, 1))
  const options = list.getByRole('option')
  await expect(options).toHaveCount(3)
  const first = list.getByRole('option', { name: /SYN-NVMe B1\b/ })
  await expect(first).toContainText('512 GiB')
  await expect(first).toContainText(raidDisks[0]!.slice(-8))
  await expect(first).not.toContainText(' + ')
  await first.click()
  await list.getByRole('option', { name: /SYN-NVMe B2\b/ }).click()
  await page.keyboard.press('Escape')
  await freeze(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [direct(0), raid(), direct(2)], concurrency: 2 } }])
})

test('RAID1 picker needs two individual disks, caps at two, sorts members and clears on mode change', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 1)
  await choose(page, mode(page, 1), raidLabel)
  let list = await dropdown(page, target(page, 1))
  const option = (n: number) => list.getByRole('option', { name: new RegExp(`SYN-NVMe B${n}\\b`) })
  for (const n of [1, 2, 3]) await expect(option(n)).not.toContainText(' + ')
  await option(2).click()
  await expect(control(page, 'target-missing')).toHaveText('請為選擇 RAID1 的機器指定成員磁碟')
  await expect(control(page, 'plan-create')).toBeDisabled()
  await option(1).click()
  await expect(option(3)).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(control(page, 'target-missing')).toHaveCount(0)
  await expect(control(page, 'plan-create')).toBeEnabled()

  await choose(page, mode(page, 1), directLabel)
  await expect(target(page, 1)).toHaveCount(0)
  await choose(page, mode(page, 1), raidLabel)
  await expect(target(page, 1)).toContainText('選擇兩顆實體磁碟')
  await expect(control(page, 'target-missing')).toHaveText('請為選擇 RAID1 的機器指定成員磁碟')
  await expect(control(page, 'plan-create')).toBeDisabled()
  expect(api.calls(plansPath)).toEqual([])

  list = await dropdown(page, target(page, 1))
  for (const n of [1, 2, 3]) await expect(option(n)).not.toHaveAttribute('aria-selected', 'true')
  await option(2).click()
  await option(1).click()
  await page.keyboard.press('Escape')
  await freeze(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [raid()], concurrency: 1 } }])
})

test('one selected machine produces concurrency one without a direct storageTarget', async ({ page }) => {
  const api = await openBatchTab(page)
  await freezeDirect(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [direct(0)], concurrency: 1 } }])
})

const reasons = {
  unapproved: { code: 'ERASE_DISKS_NOT_APPROVED', message: '請先到單機頁核定這台的磁碟' },
  manageable: { code: 'ERASE_REQUIRES_MANAGEABLE_OFF', message: '擦除需要 manageable、關機且非 maintenance 的機器' },
  bmc: { code: 'BATCH_DUPLICATE_BMC_SYSTEM', message: '下列節點指向相同的 BMC System：' + [id(3), id(4)].join('、') },
  disk: { code: 'BATCH_DUPLICATE_DISK_WWN', message: '核定磁碟 WWN ' + raidDisks[0] + ' 同時出現在下列節點：' + [id(3), id(4)].join('、') },
  future: { code: 'SYN_FUTURE_CODE', message: 'Synthetic future backend reason' },
}

test('select all chooses only eligible machines and shows Chinese reasons and raw future reason', async ({ page }) => {
  const api = await openBatchTab(page, { state: fixture(5) })
  const blocked = [[1, [reasons.unapproved]], [2, [reasons.manageable, reasons.future]], [3, [reasons.bmc, reasons.disk]],
    [4, [reasons.bmc, reasons.disk]]] as const
  for (const [i, issues] of blocked) Object.assign(api.rows[i]!, { eligible: false, reasons: issues })
  await openErase(page)
  await expect(control(page, 'select-all')).toContainText('可執行的 1 台')
  await control(page, 'select-all').click()
  await expect(box(page, 0)).toBeChecked()
  for (const [i, issues] of blocked) {
    await expect(box(page, i)).toBeDisabled()
    await expect(box(page, i)).not.toBeChecked()
    const list = control(page, 'reasons-' + id(i))
    for (const issue of issues) await expect(list).toContainText(`${issue.message}（${issue.code}）`)
  }
  await choose(page, mode(page, 0), directLabel)
  await freeze(page)
  expect(api.calls(plansPath).map(call => call.body)).toEqual([{ members: [direct(0)], concurrency: 1 }])
})

test('frozen review discloses all disks, requires both consents and executes once with exactly the frozen fields', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  for (const index of [0, 1]) await select(page, index)
  await choose(page, mode(page, 0), directLabel)
  await choose(page, mode(page, 1), raidLabel)
  await choosePair(page, 2)
  await freeze(page)
  const dialog = control(page, 'dialog')
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await expect(dialog.getByRole('checkbox')).toHaveCount(2)
  await expect(control(page, 'review')).toContainText('全部已核定磁碟的資料會被永久清除')
  await expect(control(page, 'review')).toContainText('其他磁碟仍會被擦除')
  const directCard = control(page, 'plan-member-' + id(0)), raidCard = control(page, 'plan-member-' + id(1))
  await expect(directCard).toContainText(name(0))
  await expect(directCard).toContainText(directLabel)
  await expect(directCard).toContainText('1 顆核定磁碟')
  await expect(raidCard).toContainText(name(1))
  await expect(raidCard).toContainText('OS RAID1')
  await expect(raidCard).toContainText('3 顆核定磁碟')
  await expect(raidCard).toContainText(pair(0, 1).memberWwns.join(' + '))
  await expect(raidCard).not.toContainText(raidDisks[2]!)
  const window = control(page, 'confirm-window'), overwrite = control(page, 'confirm-overwrite')
  await expect(window.getByRole('checkbox')).not.toBeChecked()
  await expect(overwrite.getByRole('checkbox')).not.toBeChecked()
  await expect(confirm(page)).toBeDisabled()
  await overwrite.click()
  await expect(confirm(page)).toBeDisabled()
  await overwrite.click()
  await window.click()
  await expect(confirm(page)).toBeDisabled()
  expect(api.calls(executePath)).toEqual([])
  await overwrite.click()
  await expect(confirm(page)).toBeEnabled()
  await confirm(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect(dialog).not.toBeVisible()
  await expect(board(page)).toBeVisible()
  const [plan] = api.plans
  expect(api.calls(executePath)).toEqual([{ path: executePath, method: 'POST', body: {
    planId: plan!.id, digest: plan!.digest, confirmation: 'ERASE 2', exclusiveWindow: true, overwriteDisks: true,
    idempotencyKey: expect.stringMatching(uuidV4),
  } }])
})

for (const change of ['mode', 'RAID pair'] as const) {
  test(`going back and changing ${change} invalidates plan and clears both consents`, async ({ page }) => {
    const api = await openBatchTab(page)
    await openErase(page)
    await select(page, 1)
    await choose(page, mode(page, 1), raidLabel)
    await choosePair(page, 2)
    await freeze(page)
    await grantConsent(page)
    await expect(confirm(page)).toBeEnabled()
    await control(page, 'back').click()
    await expect(control(page, 'review')).toHaveCount(0)
    await expect(confirm(page)).toHaveCount(0)
    if (change === 'mode') {
      await choose(page, mode(page, 1), directLabel)
      await expect(target(page, 1)).toHaveCount(0)
    } else await choosePair(page, 3)
    await freeze(page)
    expect(api.calls(plansPath).map(call => call.body)).toEqual([
      { members: [raid()], concurrency: 1 },
      { members: [change === 'mode' ? direct(1) : raid(0, 2)], concurrency: 1 },
    ])
    const [old, next] = api.plans
    await expect(control(page, 'review')).toContainText(next!.id)
    await expect(control(page, 'review')).not.toContainText(old!.id)
    for (const suffix of ['confirm-window', 'confirm-overwrite']) {
      await expect(control(page, suffix).getByRole('checkbox')).not.toBeChecked()
    }
    await expect(confirm(page)).toBeDisabled()
    expect(api.calls(executePath)).toEqual([])
  })
}

test('expired erase confirmation cannot submit even after both checkboxes were selected', async ({ page }) => {
  await page.clock.install()
  const api = await openBatchTab(page)
  await freezeDirect(page)
  await grantConsent(page)
  await expect(confirm(page)).toBeEnabled()
  await page.clock.fastForward(121_000)
  await expect(control(page, 'countdown')).toHaveText('計畫已到期，請重新準備')
  await expect(confirm(page)).toBeDisabled()
  await expect(control(page, 'confirm-overwrite').getByRole('checkbox')).toBeDisabled()
  expect(api.calls(executePath)).toEqual([])
})

test('erase board changes from dispatching to completed with per-machine modes and completion messages', async ({ page }) => {
  await page.clock.install()
  const state = fixture()
  const plan = frozen(1, { members: [direct(0), raid()], concurrency: 2 }, state)
  const api = await openBatchTab(page, { state, batches: [batch(plan, 'dispatching', ['running', 'running'])] })
  await expect(board(page).getByRole('heading', { name: '批次擦除看板' })).toBeVisible()
  await expect(board(page)).toContainText('派發擦除中')
  await expect(member(page, 0)).toContainText('擦除中')
  await expect(board(page).getByTestId('batch-count-running')).toContainText('2')
  api.batches = [batch(plan, 'completed', ['succeeded', 'succeeded'])]
  await page.clock.runFor(3100)
  await expect(board(page)).toContainText('全部擦除完成')
  await expect(member(page, 0)).toContainText('只擦除')
  await expect(member(page, 0)).toContainText('1 顆磁碟')
  await expect(member(page, 0)).toContainText(directComplete)
  await expect(member(page, 1)).toContainText('OS RAID1')
  await expect(member(page, 1)).toContainText('3 顆磁碟')
  await expect(member(page, 1)).toContainText(pair(0, 1).memberWwns.join(' + '))
  await expect(member(page, 1)).toContainText(raidComplete)
})

test('erase board maps known failure reasons and preserves a future result code', async ({ page }) => {
  const state = fixture()
  const plan = frozen(1, { members: [direct(0), raid(), direct(2)], concurrency: 2 }, state)
  const record = batch(plan, 'partial', ['failed', 'blocked', 'blocked'])
  record.members[0]!.resultCode = 'BATCH_ERASE_FAILED'
  record.members[1]!.resultCode = reasons.unapproved.code
  record.members[2]!.resultCode = reasons.future.code
  await openBatchTab(page, { state, batches: [record] })
  await expect(member(page, 0)).toContainText('擦除失敗；請到單機頁查看（BATCH_ERASE_FAILED）')
  await expect(member(page, 1)).toContainText(`${reasons.unapproved.message}（${reasons.unapproved.code}）`)
  await expect(member(page, 2)).toContainText(reasons.future.code)
})

test('erase board translates T82 duplicate result codes into Chinese reasons', async ({ page }) => {
  const state = fixture()
  const plan = frozen(1, { members: [direct(0), raid()], concurrency: 2 }, state)
  const record = batch(plan, 'partial', ['blocked', 'blocked'])
  record.members[0]!.resultCode = reasons.bmc.code
  record.members[1]!.resultCode = reasons.disk.code
  await openBatchTab(page, { state, batches: [record] })
  const bmcReason = member(page, 0).locator('.is-reason'), diskReason = member(page, 1).locator('.is-reason')
  await expect(bmcReason).toContainText(reasons.bmc.code)
  await expect(diskReason).toContainText(reasons.disk.code)
  await expect.soft(bmcReason).toContainText(/相同.*BMC|BMC.*(?:相同|重複)/)
  await expect.soft(diskReason).toContainText(/(?:重疊|重複).*WWN|WWN.*(?:重疊|重複|同時)/)
})

test('prepare board keeps its existing completion labels and per-machine controls', async ({ page }) => {
  const state = fixture()
  const plan = frozen(1, { members: [direct(0)], concurrency: 1 }, state)
  const record = batch(plan, 'completed', ['succeeded'])
  record.action = 'batch_prepare'
  record.members[0]!.message = '已回收至 manageable，可進行硬體盤點'
  await openBatchTab(page, { state, batches: [record] })
  await expect(board(page).getByRole('heading', { name: '批次回收看板' })).toBeVisible()
  await expect(board(page)).toContainText('全部回收完成')
  await expect(member(page, 0)).toContainText('已回收至 manageable，可進行硬體盤點')
  await expect(member(page, 0)).not.toContainText('只擦除')
  await expect(page.getByTestId('batch-switch-' + id(0))).toHaveText('切換至此機')
})

test('English selection and confirmation use translated labels and disclose the full erase scope', async ({ page }) => {
  const api = await openBatchTab(page)
  for (const row of api.rows) if (row.raidReason) row.raidReason = 'OS RAID1 needs at least two approved disks'
  await page.getByTestId('language-toggle').click()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toHaveText(/full disk erase/i)
  await openErase(page)
  await expect(control(page, 'dialog')).toContainText('Select Machines and Storage Mode')
  await select(page, 1)
  await choose(page, mode(page, 1), 'Erase and configure OS RAID1')
  await choosePair(page, 2)
  await expect(control(page, 'dialog')).not.toContainText(han)
  await freeze(page)
  await expect(control(page, 'dialog')).toContainText('Review Frozen Plan')
  await expect(control(page, 'review')).toContainText('Data on all approved disks across these machines will be permanently erased')
  await expect(confirm(page)).toHaveText('Confirm Batch Erase')
  await expect(control(page, 'dialog')).not.toContainText(han)
})

test('English selection localizes the new manageable/off preflight reason', async ({ page }) => {
  const api = await openBatchTab(page)
  Object.assign(api.rows[0]!, { eligible: false, reasons: [reasons.manageable], provisionState: 'active' })
  await page.getByTestId('language-toggle').click()
  await openErase(page)
  const issue = control(page, 'reasons-' + id(0))
  await expect(issue).toContainText(reasons.manageable.code)
  await expect(issue).toContainText(/manageable.{0,70}power(?:ed)? off|power(?:ed)? off.{0,70}manageable/i)
  await expect(issue).not.toContainText(han)
})

test('English erase board localizes direct mode and approved disk count', async ({ page }) => {
  const state = fixture()
  const plan = frozen(1, { members: [direct(0), raid()], concurrency: 2 }, state)
  await openBatchTab(page, { state, batches: [batch(plan, 'completed', ['succeeded', 'succeeded'])] })
  await page.getByTestId('language-toggle').click()
  await expect(board(page).getByRole('heading', { name: 'Batch Erase Board' })).toBeVisible()
  await expect(board(page)).toContainText('All Erases Complete')
  await expect(member(page, 0)).toContainText('Erase complete; ready for network prep')
  await expect(member(page, 1)).toContainText('Erase complete with OS RAID1 established; ready for network prep')
  await expect.soft(member(page, 0)).toContainText(/erase only/i)
  await expect.soft(member(page, 0).locator('.batch-member-details')).toContainText(/approved disk/i)
  await expect.soft(member(page, 0)).not.toContainText(han)
})

test('English selection localizes the direct-only RAID reason returned by the backend', async ({ page }) => {
  await openBatchTab(page)
  await page.getByTestId('language-toggle').click()
  await openErase(page)
  const reason = row(page, 0).locator('.batch-raid-reason')
  await expect(reason).toContainText(/at least (?:two|2) approved disks/i)
  await expect(reason).not.toContainText(han)
})

async function noOverflow(surface: Locator) {
  await expect.poll(() => surface.evaluate(element => {
    const root = document.documentElement, box = element.getBoundingClientRect()
    return {
      page: root.scrollWidth - root.clientWidth,
      inside: element.scrollWidth - element.clientWidth,
      outside: Math.max(0, Math.ceil(-box.left), Math.ceil(box.right - root.clientWidth)),
    }
  })).toEqual({ page: 0, inside: 0, outside: 0 })
}

test('dark theme at 390px fits erase board, selection and RAID review without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const state = fixture()
  const plan = frozen(1, { members: [direct(0), raid()], concurrency: 2 }, state)
  await openBatchTab(page, { state, batches: [batch(plan, 'completed', ['succeeded', 'succeeded'])] })
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(board(page)).toBeVisible()
  await noOverflow(board(page))
  await openErase(page)
  await select(page, 1)
  await choose(page, mode(page, 1), raidLabel)
  await choosePair(page, 2)
  await noOverflow(control(page, 'dialog'))
  await freeze(page)
  await expect(control(page, 'plan-member-' + id(1))).toContainText(pair(0, 1).memberWwns.join(' + '))
  await noOverflow(control(page, 'dialog'))
})

test('RAID1 picker also works when preflight returns S2 raidMemberWwns without raidTargets', async ({ page }) => {
  const api = await openBatchTab(page)
  api.rows[1]!.raidTargets = []
  api.rows[1]!.raidMemberWwns = [...raidDisks]
  await openErase(page)
  await select(page, 1)
  await choose(page, mode(page, 1), raidLabel)
  await choosePair(page, 3)
  await freeze(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [raid(0, 2)], concurrency: 1 } }])
})

/* ---------- T195 Q2: apply one storage mode to the whole batch ---------- */

test('T195 Q2 apply-to-batch: direct fills every selected machine and clears raid members; plan payload unchanged', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await select(page, 1)

  // Machines start with no default mode (invariant preserved by the buttons).
  await expect(mode(page, 0)).toContainText('請選擇儲存方式')

  // Direct application fills every selected machine, including raid-capable ones.
  await control(page, 'apply-mode-direct').click()
  for (const index of [0, 1]) {
    await expect(mode(page, index)).toContainText(directLabel)
    await expect(target(page, index)).toHaveCount(0)
  }
  await expect(control(page, 'mode-missing')).toHaveCount(0)

  // RAID members of a previously picked pair are cleared by applying direct.
  await choose(page, mode(page, 1), raidLabel)
  await choosePair(page, 3)
  await control(page, 'apply-mode-direct').click()
  await expect(mode(page, 1)).toContainText(directLabel)
  await expect(target(page, 1)).toHaveCount(0)

  await freeze(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [direct(0), direct(1)], concurrency: 2 } }])
})

test('T195 Q2 apply-to-batch: raid1 only touches raid-capable machines and never picks members', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await select(page, 1)

  await control(page, 'apply-mode-raid1').click()
  // Node 1 supports raid1; node 0 stays untouched (no mode mis-set).
  await expect(mode(page, 1)).toContainText(raidLabel)
  await expect(mode(page, 0)).toContainText('請選擇儲存方式')
  // Deliberately no auto-picking: the picker is empty and node 1 still misses
  // its members while node 0 still misses its mode (hints stay honest).
  await expect(control(page, 'mode-missing')).toBeVisible()
  await expect(control(page, 'plan-create')).toBeDisabled()
  expect(api.calls(plansPath)).toEqual([])

  // Operator picks the missing pieces per machine; then the plan can freeze.
  await choosePair(page, 2)
  await choose(page, mode(page, 0), directLabel)
  await choosePair(page, 2)
  await freeze(page)
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [direct(0), raid(0, 1)], concurrency: 2 } }])
})

test('T195 Q2 apply-to-batch: with no explicit selection it applies to all eligible machines', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await control(page, 'apply-mode-direct').click()
  for (const index of [0, 1, 2]) {
    await expect(mode(page, index)).toContainText(directLabel)
  }
  await expect(control(page, 'mode-missing')).toHaveCount(0)
  expect(api.calls(plansPath)).toEqual([])
})
