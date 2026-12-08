import { expect, test, type Page, type Route } from '@playwright/test'
import type {
  BatchConfirmRequest, BatchDeployBatch, BatchIpPlan, BatchIpPlanRequest, BatchIpPreflightNode,
  BatchMemberStatus, BatchRunStatus, DemoState,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.goto('about:blank') })

// Copied and adapted from batch-erase.spec.ts. Every API request terminates in
// this fixture. No backend process, physical machine, credential or stored state.
const preflightPath = 'batch/ip/preflight'
const plansPath = 'batch/ip/plans'
const executePath = 'batch-deploy/execute'
const subnetPath = 'network/deploy-subnet'
const statuses: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const han = /\p{Script=Han}/u
const id = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
const name = (index: number) => 'SYN-' + String.fromCharCode(65 + index)
const currentIp = (index: number) => `10.82.0.${15 + index}`
const newIp = (index: number) => `10.82.0.${51 + index}`
const SUBNET = 'subnet-syn-0000-0000-0000-000000000001'
const SUBNET_B = 'subnet-syn-0000-0000-0000-00000000000b'
const stamp = () => new Date().toISOString()

function disks(index: number): DemoState['machine']['disks'] {
  const label = String.fromCharCode(65 + index)
  return [{ model: `SYN-NVMe ${label}1`, serial: `SYN-${label}-1`, wwn: `eui.${label.toLowerCase()}${'0'.repeat(31)}`, sizeBytes: 512 * 1024 ** 3, role: 'Synthetic' }]
}

function fixture(count = 3): DemoState {
  const checkedAt = stamp()
  const machine: DemoState['machine'] = {
    id: id(0), name: name(0), vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1',
    managementIp: '192.0.2.10', deploymentIp: currentIp(0), mac: '02:00:00:00:00:01',
    bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 8, memoryGiB: 32,
    gpus: [], disks: disks(0), provisionState: 'manageable', powerState: 'power off',
    lastError: null, raidInterface: 'agent', disablePowerOff: false, enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    machine, fleetEnabled: true,
    assets: Array.from({ length: count }, (_, i) => ({
      machine: { ...machine, id: id(i), name: name(i), disks: disks(i), deploymentIp: currentIp(i),
        mac: '02:00:00:00:00:' + String(i + 1).padStart(2, '0') },
      readOnly: false, note: '',
    })),
    connection: { connected: true, checkedAt, error: null, historical: false },
    capabilities: {
      hardwareEnabled: true, batchDeploy: true, batchInspect: true, batchErase: true, batchReady: true,
      batchPrepare: true, batchDispatch: true, batchIp: true, storageMode: 'direct', raidEnabled: true, raidReason: '',
    },
    stages: [{
      id: 'ready', title: '網路與部署準備', description: '部署準備', status: 'ready',
      reason: '', destructive: false, enabled: true, buttonLabel: '部署準備',
    }], jobs: [], evidence: [], quarantine: false, updatedAt: checkedAt,
    catalog: { images: [], checkedAt, error: null, notice: '' },
  }
}

type PreflightRow = BatchIpPreflightNode
function ipRow(nodeUuid: string, overrides: Partial<BatchIpPreflightNode> = {}): BatchIpPreflightNode {
  return {
    nodeUuid, eligible: true, reasons: [], warnings: [], currentIp: currentIp(Number(nodeUuid.slice(-1)) - 1),
    currentSubnetId: SUBNET, subnetId: SUBNET, networkAttached: true, subnetCidr: '10.82.0.0/24',
    allocationPools: [{ start: '10.82.0.10', end: '10.82.0.200' }], provisionState: 'manageable',
    unchanged: false, ...overrides,
  }
}

function subnetFixture(): Record<string, unknown> {
  return {
    primarySubnetId: SUBNET,
    subnets: [
      {
        id: SUBNET, name: 'deploy-net', cidr: '10.82.0.0/24', netmask: '255.255.255.0',
        gatewayIp: '10.82.0.1', dnsNameservers: ['10.82.0.53'], ipVersion: 4,
        allocationPools: [{ start: '10.82.0.10', end: '10.82.0.200' }],
        usage: { poolSize: 191, used: 3, free: 188 }, machineCount: 3, portCount: 3,
        isPrimary: true, deletable: false, deleteBlockReason: null,
      },
      {
        id: SUBNET_B, name: 'tenant-b', cidr: '10.83.0.0/24', netmask: '255.255.255.0',
        gatewayIp: '10.83.0.1', dnsNameservers: ['10.83.0.53'], ipVersion: 4,
        allocationPools: [{ start: '10.83.0.10', end: '10.83.0.200' }],
        usage: { poolSize: 191, used: 0, free: 191 }, machineCount: 0, portCount: 0,
        isPrimary: false, deletable: false, deleteBlockReason: null,
      },
    ],
    subnet: {
      id: SUBNET, name: 'deploy-net', cidr: '10.82.0.0/24', gatewayIp: '10.82.0.1',
      dnsNameservers: ['10.82.0.53'], ipVersion: 4, allocationPools: [{ start: '10.82.0.10', end: '10.82.0.200' }],
      isPrimary: true,
    },
    poolsDigest: 'digest-syn', usage: { poolSize: 191, used: 3, free: 188 },
    configDrive: { gateway: '10.82.0.1', dns: ['10.82.0.53'], netmask: '255.255.255.0', source: 'database' },
    warnings: [], machines: [], ports: [],
  }
}

function frozen(index: number, body: BatchIpPlanRequest, needsRelease: boolean): BatchIpPlan {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    action: 'batch_ip', confirmation: 'IP ' + body.members.length, digest: index.toString(16).padStart(64, '0'),
    createdBy: 'synthetic', createdAt: stamp(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
    concurrency: body.concurrency ?? 1,
    members: body.members.map(member => ({
      nodeUuid: member.nodeUuid, nodeName: name(Number(member.nodeUuid.slice(-1)) - 1), cycleNumber: 1,
      profileHash: 'a'.repeat(64), snapshotHash: 'b'.repeat(64),
      oldIp: currentIp(Number(member.nodeUuid.slice(-1)) - 1), newIp: member.ip,
      subnetId: member.subnetId, releaseNetwork: needsRelease, unchanged: false,
      warnings: [], networkHash: 'c'.repeat(64),
    })),
  }
}

function batch(plan: BatchIpPlan, status: BatchRunStatus, memberStatuses: BatchMemberStatus[]): BatchDeployBatch {
  return {
    action: 'batch_ip', batchId: '20000000-0000-4000-8000-000000000001', planId: plan.id, digest: plan.digest,
    status, operator: 'synthetic', confirmedAt: stamp(),
    dispatchDeadlineAt: new Date(Date.now() + 30 * 60_000).toISOString(), stopReason: null, cancelledAt: null,
    counts: Object.fromEntries(statuses.map(key => [key, memberStatuses.filter(status => status === key).length])) as BatchDeployBatch['counts'],
    unresolvedCount: memberStatuses.filter(status => ['pending', 'admitting', 'running', 'unknown'].includes(status)).length,
    reconciling: false, concurrency: plan.concurrency, ipaBaseline: {},
    members: plan.members.map((member, i) => ({
      ...member, memberId: 'SYN-MEMBER-' + i, status: memberStatuses[i]!, childPlanId: null, jobId: null, resultCode: null,
      startedAt: null, finishedAt: null,
      message: memberStatuses[i] === 'succeeded' ? '部署 IP 已更新為 ' + member.newIp + (member.releaseNetwork ? '；請重新做網路準備' : '') : null,
    })),
  }
}

type ApiCall = { path: string; method: string; body: unknown }
async function openBatchTab(page: Page, options: {
  state?: DemoState
  batches?: BatchDeployBatch[]
  fleetRows?: (state: DemoState) => PreflightRow[]
  planNeedsRelease?: boolean
  poolOccupied?: boolean
} = {}) {
  const state = options.state ?? fixture()
  const fleetRows = options.fleetRows ?? (s => s.assets.map(({ machine }) => ipRow(machine.id)))
  const rows = fleetRows(state)
  const requests: ApiCall[] = [], plans: BatchIpPlan[] = []
  const control = {
    rows, plans, batches: options.batches ?? [], planNeedsRelease: options.planNeedsRelease ?? false,
    poolOccupied: options.poolOccupied ?? false,
    calls: (path: string) => requests.filter(call => call.path === path),
  }
  await page.context().routeWebSocket('**/*', socket => socket.close())
  await page.context().route('**/*', async (route: Route) => {
    const request = route.request(), url = new URL(request.url())
    if (url.pathname.startsWith('/api/')) return route.abort('blockedbyclient')
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length), method = request.method()
    const body: unknown = request.postData() ? request.postDataJSON() : undefined
    requests.push({ path, method, body })
    switch (true) {
      case path === 'bootstrap':
        return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
      case path === 'state':
      case path === 'refresh':
      case path === 'images':
        return route.fulfill({ json: state })
      case path === subnetPath:
        return route.fulfill({ json: subnetFixture() })
      case path === 'batch-deploy/batches':
        return route.fulfill({ json: { batches: control.batches, defaultTemplate: '' } })
      case path === preflightPath: {
        const input = body as { nodeUuids?: string[]; members?: Array<{ nodeUuid: string; ip: string }> }
        if (input.members) {
          const rows = input.members.map(member => {
            const base = fleetRows(state).find(row => row.nodeUuid === member.nodeUuid) ?? ipRow(member.nodeUuid)
            if (control.poolOccupied && member.ip === '10.82.0.77') {
              return { ...base, eligible: false, reasons: [{ code: 'IP_IN_USE_BY_PORT', message: '新 IP 已由其他 Neutron port 使用' }] }
            }
            return { ...base, ip: member.ip }
          })
          return route.fulfill({ json: { eligible: rows.every(row => row.eligible), nodes: rows } })
        }
        return route.fulfill({ json: { eligible: rows.every(row => row.eligible), nodes: rows } })
      }
      case path === plansPath: {
        const input = body as BatchIpPlanRequest
        const needsRelease = control.planNeedsRelease
        if (!input.members.every(member => member.ip !== '10.82.0.77')) {
          return route.fulfill({ json: { eligible: false, nodes: input.members.map(member =>
            member.ip === '10.82.0.77'
              ? ipRow(member.nodeUuid, { eligible: false, reasons: [{ code: 'IP_IN_USE_BY_PORT', message: '新 IP 已由其他 Neutron port 使用' }] })
              : ipRow(member.nodeUuid)), plan: null } })
        }
        const plan = frozen(plans.length + 1, input, needsRelease)
        plans.push(plan)
        return route.fulfill({ json: { eligible: true, nodes: fleetRows(state), plan } })
      }
      case path === executePath: {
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

const control = (page: Page, suffix: string) => page.getByTestId('batch-ip-' + suffix)
const row = (page: Page, index: number) => control(page, 'node-' + id(index))
const box = (page: Page, index: number) => row(page, index).getByRole('checkbox')
const mode = (page: Page, index: number) => control(page, 'mode-' + id(index))
const ipValue = (page: Page, index: number) => control(page, 'value-' + id(index))
const confirm = (page: Page) => control(page, 'confirm-submit')
const board = (page: Page) => page.getByTestId('batch-board')
const member = (page: Page, index: number) => page.getByTestId('batch-member-' + id(index))

async function openErase(page: Page) {
  await page.getByTestId('phase-ready').getByTestId('flow-batch-ip').click()
  await expect(control(page, 'dialog')).toBeVisible()
  const selectAll = control(page, 'select-all')
  await expect(selectAll.getByRole('checkbox')).toBeEnabled()
  if (await selectAll.getByRole('checkbox').isChecked()) {
    await selectAll.click()
  }
}
async function select(page: Page, index: number) {
  await expect(box(page, index)).toBeEnabled()
  await row(page, index).locator('label.el-checkbox').click()
  await expect(box(page, index)).toBeChecked()
}
async function fillIp(page: Page, index: number, ip: string) {
  await ipValue(page, index).fill(ip)
  await ipValue(page, index).press('Tab')
  await page.waitForTimeout(0)
}

test('disabled or missing batchIp capability hides entry and never preflights', async ({ page }) => {
  await page.clock.install()
  const state = fixture()
  delete state.capabilities.batchIp
  const api = await openBatchTab(page, { state })
  await page.clock.runFor(10_000)
  await expect(page.getByTestId('flow-batch-ip')).toHaveCount(0)
  expect([...api.calls(preflightPath), ...api.calls(plansPath)]).toEqual([])
})

test('opening preflights the whole fleet, select-all covers only eligible machines and per-machine fields appear', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  expect(api.calls(preflightPath)).toEqual([{ method: 'POST', path: preflightPath, body: { nodeUuids: [id(0), id(1), id(2)] } }])
  expect(api.calls(subnetPath)).toHaveLength(1)
  await expect(control(page, 'current-' + id(0))).toContainText(currentIp(0))
  await expect(row(page, 0)).toContainText('deploy-net (10.82.0.0/24)')
  api.rows[1]!.eligible = false
  api.rows[1]!.reasons = [{ code: 'IP_REQUIRES_IDLE_NODE', message: '已部署或使用中的機器不能改部署 IP' }]
  await control(page, 'recheck').click()
  await expect(control(page, 'reasons-' + id(1))).toContainText('已部署或使用中的機器不能改部署 IP（IP_REQUIRES_IDLE_NODE）')
  await expect(control(page, 'select-all')).toContainText('可執行的 2 台')
  await control(page, 'select-all').click()
  await expect(box(page, 0)).toBeChecked()
  await expect(box(page, 1)).not.toBeChecked()
  await expect(box(page, 2)).toBeChecked()
})

test('an IP colliding with a Neutron port shows the Chinese reason and cannot freeze', async ({ page }) => {
  const api = await openBatchTab(page, { poolOccupied: true })
  await openErase(page)
  await select(page, 0)
  await fillIp(page, 0, '10.82.0.77')
  await expect(control(page, 'dialog-error')).toBeHidden()
  await expect(control(page, 'reasons-' + id(0))).toContainText('新 IP 已由其他 Neutron port 使用（IP_IN_USE_BY_PORT）')
  await expect(control(page, 'target-missing')).toContainText('部分所選機器未通過前檢查')
  await expect(control(page, 'plan-create')).toBeDisabled()
  expect(api.calls(plansPath)).toEqual([])
})

test('plan payload is exactly {members:[{nodeUuid,ip,subnetId?}],concurrency} and one member caps concurrency', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await fillIp(page, 0, newIp(0))
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  expect(api.calls(plansPath)).toEqual([{ method: 'POST', path: plansPath,
    body: { members: [{ nodeUuid: id(0), ip: newIp(0), subnetId: SUBNET }], concurrency: 1 } }])
})

test('confirm omits releaseNetwork when no member releases the old network', async ({ page }) => {
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await fillIp(page, 0, newIp(0))
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  await expect(control(page, 'confirm-release')).toHaveCount(0)
  await control(page, 'confirm-window').click()
  await expect(confirm(page)).toBeEnabled()
  await confirm(page).click()
  await expect(board(page)).toBeVisible()
  const sent = api.calls(executePath)
  expect(sent).toHaveLength(1)
  const payload = sent[0]!.body as BatchConfirmRequest
  expect(payload.exclusiveWindow).toBe(true)
  expect('releaseNetwork' in payload).toBe(false)
})

test('plan releasing the old network requires release consent and sends releaseNetwork: true', async ({ page }) => {
  const api = await openBatchTab(page, { planNeedsRelease: true })
  await openErase(page)
  await select(page, 1)
  await fillIp(page, 1, newIp(1))
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  await expect(control(page, 'plan-member-' + id(1))).toContainText(currentIp(1) + ' → ' + newIp(1))
  await expect(control(page, 'confirm-release')).toBeVisible()
  await control(page, 'confirm-window').click()
  await expect(confirm(page)).toBeDisabled()
  await control(page, 'confirm-release').click()
  await expect(confirm(page)).toBeEnabled()
  await confirm(page).click()
  await expect(board(page)).toBeVisible()
  const sent = api.calls(executePath)
  expect(sent).toHaveLength(1)
  const payload = sent[0]!.body as BatchConfirmRequest
  expect(payload.releaseNetwork).toBe(true)
  expect(payload.confirmation).toBe('IP 1')
})

test('expired plan cannot submit even after consent', async ({ page }) => {
  await page.clock.install()
  const api = await openBatchTab(page)
  await openErase(page)
  await select(page, 0)
  await fillIp(page, 0, newIp(0))
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  await control(page, 'confirm-window').click()
  await expect(confirm(page)).toBeEnabled()
  await page.clock.fastForward(121_000)
  await expect(control(page, 'countdown')).toHaveText('計畫已到期，請重新準備')
  await expect(confirm(page)).toBeDisabled()
  expect(api.calls(executePath)).toEqual([])
})

test('English mode shows no Chinese anywhere in selection and review', async ({ page }) => {
  await openBatchTab(page, { planNeedsRelease: true })
  await page.getByTestId('language-toggle').click()
  await expect(page.getByTestId('flow-batch-ip')).toHaveText(/configure deployment ip/i)
  await openErase(page)
  await select(page, 0)
  await expect(control(page, 'dialog')).toContainText('Current IP:')
  await expect(control(page, 'dialog')).not.toContainText(han)
  await fillIp(page, 0, newIp(0))
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  await expect(control(page, 'confirm-window')).toContainText('exclusive maintenance window')
  await expect(control(page, 'confirm-release')).toContainText('release the old network')
  await expect(confirm(page)).toHaveText('Confirm Batch Deployment IP Update')
  await expect(control(page, 'dialog')).not.toContainText(han)
})

test('dark theme at 390px fits selection and review without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openBatchTab(page, { planNeedsRelease: true })
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await openErase(page)
  await select(page, 0)
  await fillIp(page, 0, newIp(0))
  const noOverflow = async () => {
    await expect.poll(() => control(page, 'dialog').evaluate(element => {
      const root = document.documentElement, box = element.getBoundingClientRect()
      return {
        page: root.scrollWidth - root.clientWidth,
        inside: element.scrollWidth - element.clientWidth,
        outside: Math.max(0, Math.ceil(-box.left), Math.ceil(box.right - root.clientWidth)),
      }
    })).toEqual({ page: 0, inside: 0, outside: 0 })
  }
  await noOverflow()
  await control(page, 'plan-create').click()
  await expect(control(page, 'review')).toBeVisible()
  await noOverflow()
})
