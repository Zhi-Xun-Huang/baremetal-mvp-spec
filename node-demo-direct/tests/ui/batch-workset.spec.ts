import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRunStatus,
  DemoState,
} from '../../contracts/demo-api'

// T178 §5 S5: the work set pre-ticks (work set ∩ eligible) machines in the next
// dialog; the next-step buttons carry only succeeded machines (Q4).
test.use({ serviceWorkers: 'block' })

function activeOrigin(): string {
  return test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
}
const WORKSET_KEY = 'aidc_batch_workset'
const AUTO_CHAIN_KEY = 'aidc_active_auto_deploy_chain'
const chainId = '00000000-0000-4000-8000-000000000201'
const nodeId = (i: number) => '00000000-0000-4000-8000-00000000001' + i
const stamp = () => new Date().toISOString()

function makeState(): DemoState {
  const assets = [0, 1, 2].map(i => {
    const machine: DemoState['machine'] = {
      id: nodeId(i),
      name: 'Workset node ' + i,
      vendor: 'Synthetic',
      model: 'Fixture',
      serial: 'WS-' + i,
      managementIp: '192.0.2.' + (40 + i),
      deploymentIp: '10.89.9.' + (11 + i),
      mac: '02:00:00:00:01:0' + i,
      bmcUrl: '',
      cpu: 'Synthetic CPU',
      cpuThreads: 8,
      memoryGiB: 32,
      gpus: [],
      disks: [{ model: 'Synthetic NVMe', serial: 'WS-DISK-' + i, wwn: 'ws-' + i, sizeBytes: 1e12, role: '' }],
      provisionState: 'manageable',
      powerState: 'power off',
      lastError: null,
      raidInterface: 'agent',
      disablePowerOff: false,
      enrolled: true,
      metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
    }
    return { machine, readOnly: false, note: '' }
  })
  return {
    fleetEnabled: true,
    machine: assets[0]!.machine,
    assets,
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
      batchAutoDeploy: true,
    },
    stages: (['prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle'] as const).map(id => ({
      id, title: id, buttonLabel: id, description: id, reason: '', destructive: false, enabled: true, status: 'ready' as const,
    })),
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: stamp(),
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

function makeBatch(action: BatchDeployBatch['action'], status: BatchRunStatus, memberStatuses: BatchMemberStatus[]): BatchDeployBatch {
  const all: BatchMemberStatus[] = ['pending', 'admitting', 'running', 'blocked', 'succeeded', 'failed', 'unknown', 'cancelled']
  return {
    action,
    batchId: '00000000-0000-4000-8000-000000000301',
    planId: 'plan-ws',
    digest: '1'.repeat(64),
    status,
    operator: 'synthetic',
    confirmedAt: stamp(),
    dispatchDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    stopReason: null,
    cancelledAt: null,
    counts: Object.fromEntries(all.map(s => [s, memberStatuses.filter(m => m === s).length])) as BatchDeployBatch['counts'],
    unresolvedCount: 0,
    reconciling: false,
    concurrency: 1,
    ipaBaseline: {},
    members: memberStatuses.map((st, i) => ({
      nodeUuid: nodeId(i),
      nodeName: 'Workset node ' + i,
      cycleNumber: 1,
      profileHash: 'p',
      snapshotHash: 's',
      warnings: [],
      memberId: 'm-' + i,
      status: st,
      childPlanId: null,
      jobId: null,
      resultCode: null,
      startedAt: null,
      finishedAt: null,
      message: null,
    })),
  }
}

function makeChain(): BatchAutoDeployStatus {
  return {
    chainId,
    planId: 'plan-chain',
    phase: 'partial',
    deadline: stamp(),
    stageDeadline: stamp(),
    reason: null,
    message: null,
    steps: [{ stage: 'deploy', status: 'partial', batchId: null, batch: null }],
    members: [0, 1].map(i => ({
      nodeUuid: nodeId(i),
      hostname: 'ws-' + i,
      expectedIp: '10.89.9.' + (11 + i),
      stage: 'deploy' as const,
      status: (i === 0 ? 'succeeded' : 'failed') as BatchMemberStatus,
      exclusion: null,
    })),
  }
}

const reason = { code: 'NOT_MANAGEABLE', message: 'Synthetic: not manageable' }

async function setupApp(
  page: Page,
  opts: {
    batches?: BatchDeployBatch[]
    chain?: BatchAutoDeployStatus
    ineligible?: number[]
    workset?: string[]
  } = {},
) {
  const state = makeState()
  const ineligible = new Set((opts.ineligible ?? []).map(nodeId))
  if (opts.workset) {
    await page.addInitScript(({ k, v }) => {
      if (!sessionStorage.getItem(k)) sessionStorage.setItem(k, v)
    }, { k: WORKSET_KEY, v: JSON.stringify(opts.workset) })
  }
  if (opts.chain) {
    await page.addInitScript(({ k, v }) => sessionStorage.setItem(k, v), { k: AUTO_CHAIN_KEY, v: chainId })
  }
  const node = (id: string) => ({
    nodeUuid: id,
    eligible: !ineligible.has(id),
    reasons: ineligible.has(id) ? [reason] : [],
    warnings: [],
    provisionState: 'manageable',
    powerState: 'power off',
  })
  const ids = () => state.assets.map(a => a.machine.id)

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)
    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state } })
    if (path === 'state' || path === 'refresh' || path === 'images') return route.fulfill({ json: state })
    if (path === 'batch-deploy/batches') return route.fulfill({ json: { batches: opts.batches ?? [], defaultTemplate: '#cloud-config\n' } })
    if (path === `batch/auto-deploy/${chainId}` && opts.chain) return route.fulfill({ json: opts.chain })
    if (path === 'batch/inspect/preflight') {
      return route.fulfill({ json: { eligible: true, nodes: ids().map(id => ({ ...node(id), mode: 'first', restoreAvailable: false })) } })
    }
    if (path === 'batch/erase/preflight') {
      return route.fulfill({
        json: {
          eligible: true,
          nodes: ids().map(id => ({ ...node(id), newMachine: false, storageModes: ['direct'], raidTargets: [], diskCount: 1, raidReason: null })),
        },
      })
    }
    if (path === 'batch/accept/preflight') {
      return route.fulfill({ json: { results: ids().map(id => ({ ...node(id), storageMode: 'direct' })) } })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected synthetic route' } })
  })
  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return state
}

const inspectBox = (page: Page, i: number) =>
  page.getByTestId('batch-inspect-node-' + nodeId(i)).getByRole('checkbox')

test('next step after a partial prepare batch carries only the succeeded machine to MachineSelectBar and highlights inspect without opening dialog', async ({ page }) => {
  await setupApp(page, { batches: [makeBatch('batch_prepare', 'partial', ['succeeded', 'failed'])] })
  const next = page.getByTestId('batch-next-step')
  await expect(next).toContainText('第 3 步：批次盤點')
  await expect(next).toContainText('1 台')
  await next.click()
  await expect(page.getByTestId('batch-inspect-dialog')).not.toBeVisible()
  await expect(page.getByTestId('phase-inspect')).toHaveAttribute('data-highlighted', 'true')
  await page.getByTestId('machine-targets-toggle').click()
  await expect(page.getByTestId('machine-target-' + nodeId(0)).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId('machine-target-' + nodeId(1)).locator('input[type="checkbox"]')).not.toBeChecked()
  await expect(page.getByTestId('machine-target-' + nodeId(2)).locator('input[type="checkbox"]')).not.toBeChecked()
  await page.getByTestId('machine-targets-toggle').click()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(JSON.stringify([nodeId(0)]))
})

test('an ineligible machine in the work set stays unticked and shows its reason', async ({ page }) => {
  await setupApp(page, { workset: [nodeId(0), nodeId(1)], ineligible: [1] })
  await page.getByTestId('flow-mode-manual').click()
  await page.getByTestId('phase-inspect').getByRole('button').click()
  await expect(inspectBox(page, 0)).toBeChecked()
  await expect(inspectBox(page, 1)).not.toBeChecked()
  await expect(inspectBox(page, 1)).toBeDisabled()
  await expect(page.getByTestId('batch-inspect-reasons-' + nodeId(1))).toBeVisible()
  await expect(inspectBox(page, 2)).not.toBeChecked()
})

test('a finished auto chain next-accept selects only the deployed machine and highlights accept without opening dialog', async ({ page }) => {
  await setupApp(page, { chain: makeChain() })
  const next = page.getByTestId('batch-auto-deploy-next-accept')
  await expect(next).toContainText('1 台')
  await next.click()
  await expect(page.getByTestId('batch-accept-dialog')).not.toBeVisible()
  await expect(page.getByTestId('phase-accept')).toHaveAttribute('data-highlighted', 'true')
  await page.getByTestId('machine-targets-toggle').click()
  await expect(page.getByTestId('machine-target-' + nodeId(0)).locator('input[type="checkbox"]')).toBeChecked()
  await expect(page.getByTestId('machine-target-' + nodeId(1)).locator('input[type="checkbox"]')).not.toBeChecked()
  await page.getByTestId('machine-targets-toggle').click()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(JSON.stringify([nodeId(0)]))
})

test('the work set survives a page reload and pre-ticks the next step dialog', async ({ page }) => {
  await setupApp(page, { batches: [makeBatch('batch_prepare', 'completed', ['succeeded', 'succeeded'])] })
  await page.getByTestId('batch-next-step').click()
  await expect(page.getByTestId('phase-inspect')).toHaveAttribute('data-highlighted', 'true')
  await page.reload()
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  expect(await page.evaluate(k => sessionStorage.getItem(k), WORKSET_KEY)).toBe(JSON.stringify([nodeId(0), nodeId(1)]))
  await page.getByTestId('phase-inspect').getByRole('button').click()
  await expect(inspectBox(page, 0)).toBeChecked()
  await expect(inspectBox(page, 1)).toBeChecked()
  await expect(inspectBox(page, 2)).not.toBeChecked()
})

test('turning the erase capability off closes an open erase dialog', async ({ page }) => {
  const state = await setupApp(page, { workset: [nodeId(0), nodeId(1)] })
  await page.getByTestId('flow-mode-manual').click()
  await page.getByTestId('phase-erase').getByRole('button').click()
  await expect(page.getByTestId('batch-erase-dialog')).toBeVisible()
  state.capabilities.batchErase = false
  // The modal overlay covers the header; the poll is what normally delivers this.
  await page.getByTestId('refresh').dispatchEvent('click')
  await expect(page.getByTestId('batch-erase-dialog')).toBeHidden()
})

test('switching to a machine from the board opens its lifecycle flow tab', async ({ page }) => {
  await setupApp(page, { batches: [makeBatch('batch_prepare', 'partial', ['succeeded', 'failed'])] })
  await page.getByTestId('batch-switch-' + nodeId(1)).click()
  await expect(page.getByTestId('tab-flow')).toHaveAttribute('aria-selected', 'true')
})
