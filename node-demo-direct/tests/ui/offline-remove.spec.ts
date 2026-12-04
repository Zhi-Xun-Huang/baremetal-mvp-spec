import { test, expect, type Page, type Route } from '@playwright/test'
import type {
  ActionId,
  DemoState,
  Job,
  OfflineRemovalEvidence,
  OfflineRemovalPartialEffects,
  OfflineRemovalPlan,
  OfflineRemovalReceipt,
  OfflineRemovalReconcile,
  OfflineRemovalView,
  Stage,
} from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const noHan = /\p{Script=Han}/u
const stamp = () => new Date().toISOString()

const NODE_A = '11111111-1111-4111-8111-111111111111'
const NODE_B = '22222222-2222-4222-8222-222222222222'
const JOB_UNKNOWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const JOB_DONE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const JOB_FAILED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const JOB_RUNNING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function makeEvidence(): OfflineRemovalEvidence {
  return {
    node: {
      uuid: NODE_A,
      name: 'SYN-OFF-1',
      provision_state: 'active',
      power_state: null,
      fault: 'power failure',
      maintenance: true,
      maintenance_reason: 'BMC unreachable',
    },
    physicalPortId: 'port-phys-1',
    vifId: 'vif-fixed-1',
    fixedIpPort: {
      id: 'port-fixed-1',
      ip: '10.89.10.42',
      revision: 3,
      mac: '02:00:00:00:00:42',
      deviceId: NODE_A,
      bindingHostId: null,
      reservationDescription: null,
    },
    orphanPortIds: ['port-orphan-1'],
  }
}

const DEFAULT_WARNINGS = [
  '本次不擦除磁碟。機器若重新接上網路，舊 OS 仍會使用原部署 IP。',
  '要再使用須重新入庫、盤點與核定。此操作無法復原。',
  '若其他管理員在最後核對後啟用 console 或建立 instance 關聯，Ironic 刪除仍可能觸發 console driver 或移除該關聯。',
]

function makePartialEffects(): OfflineRemovalPartialEffects {
  return {
    maintenanceSetByJob: true,
    maintenanceActive: true,
    vifDetached: true,
    fixedPort: {
      id: 'port-fixed-1',
      status: 'reserved',
      description: 'aidc-offline-reserved 2026-12-03',
    },
    leftoverPorts: ['port-orphan-1'],
  }
}

function makeReceipt(overrides: Partial<OfflineRemovalReceipt> = {}): OfflineRemovalReceipt {
  return {
    forced: true,
    releaseIp: false,
    deleted: true,
    deletedPorts: ['port-orphan-1'],
    reservedPort: { id: 'port-fixed-1', ip: '10.89.10.42' },
    leftoverPorts: ['port-leftover-9'],
    differences: [],
    ...overrides,
  }
}

function makeStages(): Stage[] {
  const defs: Array<[ActionId, string, Stage['status'], boolean]> = [
    ['enroll', '入庫建檔', 'completed', false],
    ['prepare', '準備機器', 'completed', false],
    ['inspect', '硬體盤點', 'completed', false],
    ['erase', '完整磁碟擦除', 'completed', false],
    ['ready', '部署準備', 'completed', false],
    ['deploy', '部署作業系統', 'completed', false],
    ['accept', '交付驗收', 'completed', false],
    ['recycle', '退役回收', 'blocked', false],
    ['decommission', '退出並刪除機器', 'blocked', false],
  ]
  return defs.map(([id, title, status, enabled]) => ({
    id,
    title,
    buttonLabel: title,
    description: `Synthetic stage ${id}`,
    reason: status === 'blocked' ? 'power fault' : '',
    destructive: ['erase', 'deploy', 'recycle', 'decommission'].includes(id),
    enabled,
    status,
  }))
}

function makeMachine(id: string, name: string, idx: number) {
  return {
    id,
    name,
    vendor: 'Synthetic',
    model: 'Fixture',
    serial: `SYN-OFF-${idx}`,
    managementIp: `192.0.2.${40 + idx}`,
    deploymentIp: `10.89.10.${40 + idx}`,
    mac: `02:00:00:00:00:${String(40 + idx).padStart(2, '0')}`,
    bmcUrl: '',
    cpu: 'Synthetic CPU',
    cpuThreads: 8,
    memoryGiB: 32,
    gpus: [],
    disks: [{ model: 'NVMe', serial: `DISK-${idx}`, wwn: `wwn-off-${idx}`, sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'active',
    powerState: '',
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
}

function makeState(opts: {
  forceRemoveOffline?: boolean
  hardwareEnabled?: boolean
  batchAutoDeploy?: boolean
  offlineRemoval?: OfflineRemovalView | null
  jobs?: Job[]
  quarantine?: boolean
  onlyNodeB?: boolean
  fleetBlockers?: DemoState['fleetBlockers']
} = {}): DemoState {
  const mA = makeMachine(NODE_A, 'SYN-OFF-1', 1)
  const mB = makeMachine(NODE_B, 'SYN-OFF-2', 2)
  const activeMachine = opts.onlyNodeB ? mB : mA
  const assets = opts.onlyNodeB
    ? [{ machine: mB, readOnly: false, note: '' }]
    : [
        { machine: mA, readOnly: false, note: '' },
        { machine: mB, readOnly: false, note: '' },
      ]
  return {
    fleetEnabled: true,
    fleetBlockers: opts.fleetBlockers ?? [],
    machine: activeMachine,
    assets,
    offlineRemoval: opts.offlineRemoval === undefined
      ? (opts.onlyNodeB
        ? { available: false, reason: 'OFFLINE_EVIDENCE_MISSING', message: null, evidence: null }
        : { available: true, reason: null, message: null, evidence: makeEvidence() })
      : opts.offlineRemoval,
    connection: { connected: true, checkedAt: stamp(), error: null, historical: false },
    capabilities: {
      hardwareEnabled: opts.hardwareEnabled ?? true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
      forceRemoveOffline: opts.forceRemoveOffline ?? true,
      batchAutoDeploy: opts.batchAutoDeploy ?? false,
    },
    stages: makeStages(),
    jobs: opts.jobs ?? [],
    evidence: [],
    quarantine: opts.quarantine ?? false,
    updatedAt: stamp(),
    catalog: { images: [], checkedAt: stamp(), error: null, notice: '' },
  }
}

interface RecordedCall {
  path: string
  method: string
  headers: Record<string, string>
  body: unknown
}

async function mountOfflineApp(
  page: Page,
  opts: {
    forceRemoveOffline?: boolean
    hardwareEnabled?: boolean
    batchAutoDeploy?: boolean
    offlineRemoval?: OfflineRemovalView | null
    jobs?: Job[]
    quarantine?: boolean
    handlers?: Record<string, (route: Route, call: RecordedCall, setState: (s: DemoState) => void) => Promise<void> | void>
  } = {},
) {
  let currentState = makeState(opts)
  const calls: RecordedCall[] = []
  let planSeq = 0

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const sub = url.pathname.slice('/demo-api/'.length)
    const call: RecordedCall = {
      path: sub,
      method: req.method(),
      headers: req.headers(),
      body: req.method() === 'POST' ? req.postDataJSON() : undefined,
    }
    calls.push(call)

    if (opts.handlers?.[sub]) {
      return opts.handlers[sub]!(route, call, s => { currentState = s })
    }
    if (sub === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: currentState } })
    if (sub === 'state' || sub === 'refresh' || sub === 'images') return route.fulfill({ json: currentState })
    if (sub === 'batch-deploy/batches') return route.fulfill({ json: { batches: [], defaultTemplate: '#cloud-config\n' } })
    if (sub === 'offline-removal/plans') {
      planSeq++
      const body = (call.body ?? {}) as { releaseIp?: boolean; retryOf?: string }
      const id = `00000000-0000-4000-8000-${String(planSeq).padStart(12, '0')}`
      const releaseIp = body.releaseIp ?? false
      const plan: OfflineRemovalPlan = {
        id,
        action: 'force_remove',
        title: '離線強制退出',
        nodeUuid: NODE_A,
        nodeName: 'SYN-OFF-1',
        releaseIp,
        snapshot: makeEvidence(),
        snapshotDigest: String(planSeq).repeat(64).slice(0, 64),
        confirmation: `離線強制退出 ${NODE_A}${body.retryOf ? ` 重試 ${id}` : releaseIp ? ' 釋放' : ''}`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        warnings: DEFAULT_WARNINGS,
        ...(body.retryOf ? { retryOf: body.retryOf } : {}),
      }
      return route.fulfill({ json: plan })
    }
    if (sub === 'offline-removal/execute') {
      currentState = {
        ...currentState,
        jobs: [{
          id: JOB_DONE,
          action: 'force_remove',
          title: '離線強制退出',
          status: 'completed',
          createdAt: stamp(),
          finishedAt: stamp(),
          events: [],
          result: '離線退出完成。',
          offlineRemovalReceipt: makeReceipt(),
        }],
      }
      return route.fulfill({ status: 202, json: { jobId: JOB_DONE } })
    }
    return route.fulfill({ status: 404, json: { code: 'OFFLINE_STATE_UNAVAILABLE', error: 'Unexpected route: ' + sub } })
  })

  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return {
    calls,
    byPath: (p: string) => calls.filter(c => c.path === p),
    setState: (s: DemoState) => { currentState = s },
  }
}

async function selectAllTargets(page: Page) {
  await page.getByTestId('machine-targets-toggle').click()
  await page.getByTestId('machine-targets-all').click()
  await page.getByTestId('machine-targets-toggle').click()
}

test('entry visibility and disabled guards: flag off hides entry; unavailable shows localized reason; multi-target and read-only disable button', async ({ page }) => {
  // 1) Flag off -> no entry.
  await mountOfflineApp(page, { forceRemoveOffline: false })
  await expect(page.getByTestId('offline-remove-open')).toHaveCount(0)

  // 2) Flag on + available=false -> disabled with reason derived strictly from `reason` code (ignoring raw `message`).
  await mountOfflineApp(page, {
    forceRemoveOffline: true,
    batchAutoDeploy: true, // Also verifies entry is visible in Full Auto mode!
    offlineRemoval: {
      available: false,
      reason: 'OFFLINE_EVIDENCE_MISSING',
      message: 'RAW_SERVER_MESSAGE_MUST_NOT_DISPLAY',
      evidence: null,
    },
  })
  await expect(page.getByTestId('flow-mode-auto').locator('input[type="radio"]')).toBeChecked()
  await expect(page.getByTestId('offline-remove-open')).toBeVisible()
  await expect(page.getByTestId('offline-remove-open')).toBeDisabled()
  await expect(page.getByTestId('offline-remove-reason')).toHaveText('Ironic 未顯示電源故障或未知電源狀態，請走第 8、9 步。')
  await expect(page.getByTestId('offline-remove-reason')).not.toContainText('RAW_SERVER_MESSAGE_MUST_NOT_DISPLAY')

  // 3) Available + 2 machines selected -> disabled with single-machine notice.
  await mountOfflineApp(page, { forceRemoveOffline: true })
  await expect(page.getByTestId('offline-remove-open')).toBeEnabled()
  await selectAllTargets(page)
  await expect(page.getByTestId('offline-remove-open')).toBeDisabled()
  await expect(page.getByTestId('offline-remove-reason')).toHaveText('離線強制退出一次只能處理一台')

  // 4) Read-only (hardwareEnabled=false) -> disabled.
  await mountOfflineApp(page, { forceRemoveOffline: true, hardwareEnabled: false })
  await expect(page.getByTestId('offline-remove-open')).toBeDisabled()
})

test('full success flow: plans with releaseIp toggle, confirmation gates, expiry lock, exact execute payload, idempotencyKey reuse, archived reconcile receipt', async ({ page }) => {
  await page.clock.install()
  let failExecuteOnce = true
  let stateAfterExecuteCalls = 0
  let archived = false
  const runningDoneJob: Job = {
    id: JOB_DONE,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'running',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: '',
  }
  const api = await mountOfflineApp(page, {
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState() } })
        }
        return route.fulfill({
          json: {
            csrf: 'SYN-CSRF-2',
            state: makeState({
              onlyNodeB: true,
              offlineRemoval: { available: true, reason: null, message: null, evidence: makeEvidence() },
            }),
          },
        })
      },
      state: route => {
        if (stateAfterExecuteCalls === 1) {
          stateAfterExecuteCalls = 2
          return route.fulfill({ json: makeState({ jobs: [runningDoneJob] }) })
        }
        if (stateAfterExecuteCalls >= 2) {
          archived = true
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState() })
      },
      'offline-removal/execute': async route => {
        if (failExecuteOnce) {
          failExecuteOnce = false
          return route.fulfill({ status: 503, json: { code: 'OFFLINE_STATE_UNAVAILABLE', error: 'RAW_TRANSIENT' } })
        }
        stateAfterExecuteCalls = 1
        return route.fulfill({ status: 202, json: { jobId: JOB_DONE } })
      },
      'offline-removal/reconcile': route =>
        route.fulfill({ json: { jobId: JOB_DONE, status: 'completed', receipt: makeReceipt() } }),
    },
  })

  await page.getByTestId('offline-remove-open').click()
  const dlg = page.getByTestId('offline-remove-dialog')
  await expect(dlg).toBeVisible()
  await expect(dlg.getByTestId('offline-remove-power-state')).toHaveText('未知')
  await expect(dlg.getByTestId('offline-remove-fixed-port')).toContainText('10.89.10.42')
  await expect(dlg.getByTestId('offline-remove-orphan-count')).toHaveText('1')
  await expect(dlg.getByTestId('offline-remove-warnings').locator('li')).toHaveCount(3)

  // Opening dialog sends ONLY plans with { releaseIp: false }.
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(1)
  expect(api.byPath('offline-removal/plans')[0]!.body).toEqual({ releaseIp: false })
  expect(api.byPath('offline-removal/execute')).toHaveLength(0)

  const keepConfirmation = (await dlg.getByTestId('offline-remove-expected-confirmation').innerText()).trim()

  // Switch IP mode to "釋放部署 IP" -> re-requests plans with { releaseIp: true } & updates confirmation.
  await dlg.getByTestId('offline-remove-ip-release').click()
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(2)
  expect(api.byPath('offline-removal/plans')[1]!.body).toEqual({ releaseIp: true })
  const releaseConfirmation = (await dlg.getByTestId('offline-remove-expected-confirmation').innerText()).trim()
  expect(releaseConfirmation).not.toBe(keepConfirmation)

  const submit = dlg.getByTestId('offline-remove-submit')
  const input = dlg.getByTestId('offline-remove-confirm-input')

  // Gate 1: missing maintenance window checkbox -> disabled.
  await input.fill(releaseConfirmation)
  await expect(submit).toBeDisabled()

  // Gate 2: checkbox ticked but wrong confirmation text -> disabled.
  await dlg.getByTestId('offline-remove-confirm-window').click()
  await input.fill(releaseConfirmation + 'x')
  await expect(submit).toBeDisabled()

  // Gate 3: exact match enables submit.
  await input.fill(releaseConfirmation)
  await expect(submit).toBeEnabled()

  // First click hits transient 503 -> displays localized error, does NOT auto-retry.
  await submit.click()
  await expect(dlg.getByTestId('offline-remove-error')).toContainText('無法核對 Ironic 或 Neutron 狀態')
  await expect(dlg.getByTestId('offline-remove-error')).not.toContainText('RAW_TRANSIENT')
  await expect.poll(() => api.byPath('offline-removal/execute').length).toBe(1)

  // Second click on same plan reuses the EXACT same idempotencyKey and succeeds with 202.
  await submit.click()
  await expect(dlg).not.toBeVisible()
  await expect.poll(() => api.byPath('offline-removal/execute').length).toBe(2)
  const execCalls = api.byPath('offline-removal/execute')
  const firstBody = execCalls[0]!.body as Record<string, unknown>
  const secondBody = execCalls[1]!.body as Record<string, unknown>
  expect(secondBody).toEqual({
    planId: '00000000-0000-4000-8000-000000000002',
    confirmation: releaseConfirmation,
    exclusiveWindow: true,
    idempotencyKey: expect.stringMatching(UUID_RE),
  })
  expect(secondBody.idempotencyKey).toBe(firstBody.idempotencyKey)
  expect(execCalls[1]!.headers['x-demo-csrf']).toBe('SYN-CSRF')
  expect(execCalls[1]!.headers['x-demo-node']).toBe(NODE_A)

  // First /state returned running job -> advance 5s poll -> /state returns 409 archived -> UI fetches archived receipt via reconcile before bootstrap!
  await page.clock.fastForward(5_100)
  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)
  const recCall = api.byPath('offline-removal/reconcile')[0]!
  expect(recCall.headers['x-demo-node']).toBe(NODE_A)
  expect(recCall.body).toEqual({ jobId: JOB_DONE })

  // Archived receipt alert renders deleted node, deleted port count, reserved IP, and leftoverPorts warning on the fleet view.
  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-2')
  const receiptAlert = page.getByTestId('offline-remove-archived-receipt')
  await expect(receiptAlert).toBeVisible()
  await expect(receiptAlert).toContainText('已刪除節點')
  await expect(receiptAlert).toContainText('已刪除 port 數：1')
  await expect(receiptAlert).toContainText('10.89.10.42')
  await expect(page.getByTestId('offline-remove-archived-leftover')).toContainText('以下 port 因權限未清除，請管理員處理')
  await expect(page.getByTestId('offline-remove-archived-leftover')).toContainText('port-leftover-9')

  // Verify expiry disables submit on a newly opened plan.
  await page.getByTestId('offline-remove-open').click()
  await expect(dlg).toBeVisible()
  const expConfirm = (await dlg.getByTestId('offline-remove-expected-confirmation').innerText()).trim()
  await dlg.getByTestId('offline-remove-confirm-window').click()
  await dlg.getByTestId('offline-remove-confirm-input').fill(expConfirm)
  await expect(submit).toBeEnabled()
  await page.clock.fastForward(121_000)
  await expect(dlg.getByTestId('offline-remove-expired')).toBeVisible()
  await expect(submit).toBeDisabled()
})

test('execute 409 LIVE_STATE_DRIFTED never auto-retries and offers re-prepare button sending a new plans request', async ({ page }) => {
  const api = await mountOfflineApp(page, {
    handlers: {
      'offline-removal/execute': route =>
        route.fulfill({
          status: 409,
          json: { code: 'LIVE_STATE_DRIFTED', error: 'RAW_DRIFT_TEXT_MUST_NOT_LEAK' },
        }),
    },
  })

  await page.getByTestId('offline-remove-open').click()
  const dlg = page.getByTestId('offline-remove-dialog')
  const confirmation = (await dlg.getByTestId('offline-remove-expected-confirmation').innerText()).trim()
  await dlg.getByTestId('offline-remove-confirm-window').click()
  await dlg.getByTestId('offline-remove-confirm-input').fill(confirmation)
  await dlg.getByTestId('offline-remove-submit').click()

  await expect(dlg.getByTestId('offline-remove-error')).toHaveText('機器或網路狀態已變更，請重新準備計畫。')
  await expect(dlg.getByTestId('offline-remove-error')).not.toContainText('RAW_DRIFT_TEXT_MUST_NOT_LEAK')
  await expect.poll(() => api.byPath('offline-removal/execute').length).toBe(1)

  const reprepare = dlg.getByTestId('offline-remove-reprepare')
  await expect(reprepare).toBeVisible()
  await reprepare.click()
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(2)
  await expect(dlg.getByTestId('offline-remove-error')).toHaveCount(0)
})

test('retry mode re-prepare inherits original releaseIp (omits releaseIp after initial 409 unless operator toggles IP mode)', async ({ page }) => {
  let planSeq = 0
  const unknownJob: Job = {
    id: JOB_UNKNOWN,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'unknown',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: 'OFFLINE_RESULT_UNKNOWN',
    offlineRemovalRetryAllowed: true,
  }

  const api = await mountOfflineApp(page, {
    jobs: [unknownJob],
    handlers: {
      'offline-removal/plans': (route, call) => {
        planSeq++
        if (planSeq === 1) {
          return route.fulfill({ status: 409, json: { code: 'LIVE_STATE_DRIFTED', error: 'RAW_DRIFT' } })
        }
        const body = (call.body ?? {}) as { releaseIp?: boolean; retryOf?: string }
        const id = `00000000-0000-4000-8000-${String(planSeq).padStart(12, '0')}`
        // Simulate original job having releaseIp: true when omitted on retry.
        const releaseIp = body.releaseIp ?? true
        const plan: OfflineRemovalPlan = {
          id,
          action: 'force_remove',
          title: '離線強制退出',
          nodeUuid: NODE_A,
          nodeName: 'SYN-OFF-1',
          releaseIp,
          snapshot: makeEvidence(),
          snapshotDigest: String(planSeq).repeat(64).slice(0, 64),
          confirmation: `離線強制退出 ${NODE_A} 重試 ${id}`,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          warnings: DEFAULT_WARNINGS,
          ...(body.retryOf ? { retryOf: body.retryOf } : {}),
        }
        return route.fulfill({ json: plan })
      },
    },
  })

  await page.getByTestId(`offline-remove-retry-${JOB_UNKNOWN}`).click()
  const dlg = page.getByTestId('offline-remove-dialog')
  await expect(dlg).toBeVisible()
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(1)
  expect(api.byPath('offline-removal/plans')[0]!.body).toEqual({ retryOf: JOB_UNKNOWN })

  // First plans returned 409 -> re-prepare WITHOUT touching IP mode -> must still omit releaseIp!
  await expect(dlg.getByTestId('offline-remove-error')).toHaveText('機器或網路狀態已變更，請重新準備計畫。')
  await expect(dlg.getByTestId('offline-remove-reprepare')).toBeVisible()
  await dlg.getByTestId('offline-remove-reprepare').click()
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(2)
  const reprepareBody = api.byPath('offline-removal/plans')[1]!.body as Record<string, unknown>
  expect(reprepareBody).toEqual({ retryOf: JOB_UNKNOWN })
  expect('releaseIp' in reprepareBody).toBe(false)

  // Now explicitly toggle IP mode to keep -> sends explicit releaseIp: false.
  await dlg.getByTestId('offline-remove-ip-keep').click()
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(3)
  expect(api.byPath('offline-removal/plans')[2]!.body).toEqual({ retryOf: JOB_UNKNOWN, releaseIp: false })
})

test('unknown job recovery: reconcile retry/admin/resolve, readback disables submit, non-resolvable re-reconcile closes dialog, and followups', async ({ page }) => {
  await page.clock.install()
  let reconcileMode: 'retry' | 'resolve' | 'admin' = 'retry'
  let clockOffsetMs = 0
  let failResolveReadbackOnce = true
  const unknownJob: Job = {
    id: JOB_UNKNOWN,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'unknown',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: 'OFFLINE_RESULT_UNKNOWN',
    offlineRemovalRetryAllowed: false,
  }

  const api = await mountOfflineApp(page, {
    jobs: [unknownJob],
    handlers: {
      'offline-removal/reconcile': route => {
        if (reconcileMode === 'retry') {
          const res: OfflineRemovalReconcile = {
            jobId: JOB_UNKNOWN,
            status: 'unknown',
            differences: [{ code: 'NODE_DELETE_NOT_CONFIRMED', id: NODE_A }],
            retryAllowed: true,
            resolutionAllowed: false,
          }
          return route.fulfill({ json: res })
        }
        if (reconcileMode === 'admin') {
          const res: OfflineRemovalReconcile = {
            jobId: JOB_UNKNOWN,
            status: 'unknown',
            differences: [{ code: 'PORT_RESERVATION_NOT_CONFIRMED', id: 'port-fixed-1' }],
            retryAllowed: false,
            resolutionAllowed: false,
          }
          return route.fulfill({ json: res })
        }
        const res: OfflineRemovalReconcile = {
          jobId: JOB_UNKNOWN,
          status: 'unknown',
          differences: [{ code: 'NODE_DELETE_NOT_CONFIRMED', id: NODE_A }],
          retryAllowed: false,
          resolutionAllowed: true,
          resolutionConfirmation: `確認終結離線退出 ${JOB_UNKNOWN}`,
          resolutionExpiresAt: new Date(Date.now() + clockOffsetMs + 60_000).toISOString(),
          partialEffects: makePartialEffects(),
        }
        return route.fulfill({ json: res })
      },
      'offline-removal/resolve': (route, _call, setState) => {
        if (failResolveReadbackOnce) {
          failResolveReadbackOnce = false
          return route.fulfill({
            status: 409,
            json: { code: 'OFFLINE_RESOLUTION_REQUIRES_READBACK', error: 'RAW_READBACK_ERR' },
          })
        }
        setState(makeState({
          jobs: [{
            ...unknownJob,
            status: 'failed',
            finishedAt: stamp(),
            result: 'OFFLINE_CLOSED_PARTIAL',
            resolution: 'operator_closed_partial',
          }],
        }))
        return route.fulfill({
          json: {
            jobId: JOB_UNKNOWN,
            status: 'failed',
            resolution: 'operator_closed_partial',
            partialEffects: makePartialEffects(),
          },
        })
      },
    },
  })

  // 1) Reconcile -> retryAllowed -> click retry -> opens retry dialog sending plans { retryOf }.
  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await expect(page.getByTestId(`offline-remove-differences-${JOB_UNKNOWN}`)).toContainText('節點尚未確認刪除')
  await page.getByTestId(`offline-remove-retry-${JOB_UNKNOWN}`).click()

  const retryDlg = page.getByTestId('offline-remove-dialog')
  await expect(retryDlg).toBeVisible()
  await expect(retryDlg).toContainText('確認重試離線強制退出')
  await expect(retryDlg.getByTestId('offline-remove-retry-source')).toContainText(JOB_UNKNOWN)
  await expect.poll(() => api.byPath('offline-removal/plans').length).toBe(1)
  expect(api.byPath('offline-removal/plans')[0]!.body).toEqual({ retryOf: JOB_UNKNOWN })
  await retryDlg.getByRole('button', { name: '取消', exact: true }).click()
  await expect(retryDlg).not.toBeVisible()

  // 2) Reconcile -> neither retryAllowed nor resolutionAllowed -> admin hint + differences.
  reconcileMode = 'admin'
  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await expect(page.getByTestId(`offline-remove-admin-hint-${JOB_UNKNOWN}`)).toContainText('請管理員核對後再核對一次')
  await expect(page.getByTestId(`offline-remove-differences-${JOB_UNKNOWN}`)).toContainText('固定 IP port 保留標記尚未確認')

  // 3) Reconcile -> resolutionAllowed -> open resolve dialog -> test expiry lock -> re-reconcile -> readback lock -> close when no longer resolvable -> re-open & submit.
  reconcileMode = 'resolve'
  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await page.getByTestId(`offline-remove-resolve-${JOB_UNKNOWN}`).click()

  const resolveDlg = page.getByTestId('offline-remove-resolve-dialog')
  await expect(resolveDlg).toBeVisible()
  await expect(resolveDlg.getByTestId('offline-remove-partial-effects')).toContainText('port-fixed-1')
  await expect(resolveDlg.getByTestId('offline-remove-partial-effects')).toContainText('aidc-offline-reserved 2026-12-03')
  await expect(resolveDlg.getByTestId('offline-remove-partial-effects')).toContainText('port-orphan-1')

  const expectedResolveConfirm = `確認終結離線退出 ${JOB_UNKNOWN}`
  await expect(resolveDlg.getByTestId('offline-remove-resolve-expected')).toHaveText(expectedResolveConfirm)
  await resolveDlg.getByTestId('offline-remove-resolve-input').fill(expectedResolveConfirm)
  await expect(resolveDlg.getByTestId('offline-remove-resolve-submit')).toBeEnabled()

  // Fast-forward past resolutionExpiresAt -> submit disabled & expired alert visible.
  clockOffsetMs += 61_000
  await page.clock.fastForward(61_000)
  await expect(resolveDlg.getByTestId('offline-remove-resolve-expired')).toBeVisible()
  await expect(resolveDlg.getByTestId('offline-remove-resolve-submit')).toBeDisabled()

  // Re-reconcile from inside resolve dialog refreshes TTL and enables submit again.
  await resolveDlg.getByTestId('offline-remove-resolve-reconcile').click()
  await expect(resolveDlg.getByTestId('offline-remove-resolve-expired')).toHaveCount(0)
  await resolveDlg.getByTestId('offline-remove-resolve-input').fill(expectedResolveConfirm)
  await expect(resolveDlg.getByTestId('offline-remove-resolve-submit')).toBeEnabled()

  // First resolve returns OFFLINE_RESOLUTION_REQUIRES_READBACK -> shows localized error & disables submit until re-reconciled.
  await resolveDlg.getByTestId('offline-remove-resolve-submit').click()
  await expect(resolveDlg.getByTestId('offline-remove-resolve-error')).toHaveText('請重新唯讀核對，確認節點仍存在且已不符合離線條件。')
  await expect(resolveDlg.getByTestId('offline-remove-resolve-error')).not.toContainText('RAW_READBACK_ERR')
  await expect(resolveDlg.getByTestId('offline-remove-resolve-submit')).toBeDisabled()

  // If re-reconcile returns retryAllowed (no longer resolvable), resolve dialog closes to reveal the updated job card.
  reconcileMode = 'retry'
  await resolveDlg.getByTestId('offline-remove-resolve-reconcile').click()
  await expect(resolveDlg).not.toBeVisible()
  await expect(page.getByTestId(`offline-remove-retry-${JOB_UNKNOWN}`)).toBeVisible()

  // Reconcile back to resolvable, re-open resolve dialog, and submit exact payload.
  reconcileMode = 'resolve'
  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await page.getByTestId(`offline-remove-resolve-${JOB_UNKNOWN}`).click()
  await expect(resolveDlg).toBeVisible()
  await resolveDlg.getByTestId('offline-remove-resolve-input').fill(expectedResolveConfirm)
  await resolveDlg.getByTestId('offline-remove-resolve-submit').click()

  await expect.poll(() => api.byPath('offline-removal/resolve').length).toBe(2)
  expect(api.byPath('offline-removal/resolve')[1]!.body).toEqual({
    jobId: JOB_UNKNOWN,
    confirmation: expectedResolveConfirm,
  })

  // Follow-up checklist appears immediately with all 3 items.
  const followups = page.getByTestId('offline-remove-followups')
  await expect(followups).toBeVisible()
  await expect(followups).toContainText('在 Ironic 檢查並解除 maintenance。')
  await expect(followups).toContainText('若固定 port 為保留狀態，依需要刪除該 port 或改回 description。')
  await expect(followups).toContainText('之後依一般第 8／9 步辦理。')
})

test('archived node recovery on pollState: running force_remove archived (409) reads archived receipt via reconcile, switches back to fleet, never leaks raw 409, and stops polling', async ({ page }) => {
  await page.clock.install()
  let archived = false
  const runningForceRemove: Job = {
    id: JOB_RUNNING,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'running',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: '',
  }

  const api = await mountOfflineApp(page, {
    jobs: [runningForceRemove],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ jobs: [runningForceRemove] }) } })
        }
        return route.fulfill({ json: { csrf: 'SYN-CSRF-2', state: makeState({ onlyNodeB: true, jobs: [] }) } })
      },
      state: route => {
        if (archived) {
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState({ jobs: [runningForceRemove] }) })
      },
      'offline-removal/reconcile': route =>
        route.fulfill({ json: { jobId: JOB_RUNNING, status: 'completed', receipt: makeReceipt() } }),
    },
  })

  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-1')

  // Node completes force_remove and gets archived on backend before next 5s poll.
  archived = true
  await page.clock.fastForward(5_100)

  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)
  expect(api.byPath('offline-removal/reconcile')[0]!.headers['x-demo-node']).toBe(NODE_A)
  expect(api.byPath('offline-removal/reconcile')[0]!.body).toEqual({ jobId: JOB_RUNNING })

  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-2')
  await expect(page.locator('.el-message')).toContainText('機器已離線強制退出並刪除，歷史工作保留。')
  await expect(page.locator('body')).not.toContainText('找不到指定節點')

  const archivedReceipt = page.getByTestId('offline-remove-archived-receipt')
  await expect(archivedReceipt).toBeVisible()
  await expect(archivedReceipt).toContainText('已刪除節點')
  await expect(archivedReceipt).toContainText('已刪除 port 數：1')
  await expect(archivedReceipt).toContainText('10.89.10.42')
  await expect(page.getByTestId('offline-remove-archived-leftover')).toContainText('port-leftover-9')

  // Polling must stop cleanly across multiple 5s cycles once switched to idle SYN-OFF-2.
  const stateCallsAfterArchive = api.byPath('state').length
  for (let i = 0; i < 3; i++) {
    await page.clock.fastForward(5_100)
  }
  await expect.poll(() => api.byPath('state').length).toBe(stateCallsAfterArchive)
})

test('archived node recovery when archived reconcile returns 409 shows localized port-details fallback notice', async ({ page }) => {
  await page.clock.install()
  let archived = false
  const runningForceRemove: Job = {
    id: JOB_RUNNING,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'running',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: '',
  }

  const api = await mountOfflineApp(page, {
    jobs: [runningForceRemove],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ jobs: [runningForceRemove] }) } })
        }
        return route.fulfill({ json: { csrf: 'SYN-CSRF-2', state: makeState({ onlyNodeB: true, jobs: [] }) } })
      },
      state: route => {
        if (archived) {
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState({ jobs: [runningForceRemove] }) })
      },
      'offline-removal/reconcile': route =>
        route.fulfill({ status: 409, json: { code: 'OFFLINE_RECONCILE_UNAVAILABLE', error: 'RAW_ARCHIVE_READ_FAILED' } }),
    },
  })

  archived = true
  await page.clock.fastForward(5_100)
  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)

  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-2')
  await expect(page.getByTestId('offline-remove-archived-receipt')).toBeVisible()
  await expect(page.getByTestId('offline-remove-archived-receipt-missing')).toHaveText(
    '機器已刪除，但無法取得 port 明細；請到 OpenStack 或工作紀錄確認是否有需管理員清除的 port。',
  )
  await expect(page.locator('body')).not.toContainText('RAW_ARCHIVE_READ_FAILED')
  await expect(page.locator('body')).not.toContainText('找不到指定節點')
})

test('archived node recovery when bootstrap returns 500 clears stale state, stops polling /state, preserves saved receipt, and shows localized error', async ({ page }) => {
  await page.clock.install()
  let archived = false
  const runningForceRemove: Job = {
    id: JOB_RUNNING,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'running',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: '',
  }

  const api = await mountOfflineApp(page, {
    jobs: [runningForceRemove],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ jobs: [runningForceRemove] }) } })
        }
        return route.fulfill({ status: 500, json: { error: 'RAW_BOOTSTRAP_500' } })
      },
      state: route => {
        if (archived) {
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState({ jobs: [runningForceRemove] }) })
      },
      'offline-removal/reconcile': route =>
        route.fulfill({ json: { jobId: JOB_RUNNING, status: 'completed', receipt: makeReceipt() } }),
    },
  })

  // Switch to English so localized boot error and saved receipt are verified without Chinese.
  await page.getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  archived = true
  await page.clock.fastForward(5_100)

  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)
  await expect(page.getByTestId('boot-error-alert')).toBeVisible()
  await expect(page.getByTestId('boot-error-alert')).toContainText('Please refresh the page.')
  await expect(page.getByTestId('boot-error-alert')).not.toContainText('RAW_BOOTSTRAP_500')
  await expect(page.getByTestId('boot-error-alert')).not.toHaveText(noHan)

  // Receipt saved BEFORE bootstrap remains visible on the recovery screen.
  const savedReceipt = page.getByTestId('offline-remove-archived-receipt')
  await expect(savedReceipt).toBeVisible()
  await expect(savedReceipt).toContainText('Node deleted')
  await expect(savedReceipt).toContainText('10.89.10.42')
  await expect(savedReceipt).not.toHaveText(noHan)

  // Neither /state nor /refresh may ever poll the deleted node again, even past 30s autoRefresh.
  const stateCallsAfterError = api.byPath('state').length
  const refreshCallsAfterError = api.byPath('refresh').length
  for (let i = 0; i < 7; i++) {
    await page.clock.fastForward(5_100)
  }
  await expect.poll(() => api.byPath('state').length).toBe(stateCallsAfterError)
  await expect.poll(() => api.byPath('refresh').length).toBe(refreshCallsAfterError)
})

test('normal decommission: bootstrap 500 after the node is archived clears stale state, stops polling, and shows localized error', async ({ page }) => {
  await page.clock.install()
  let archived = false
  const runningDecommission: Job = {
    id: JOB_RUNNING,
    action: 'decommission',
    title: '退出並刪除',
    status: 'running',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: '',
  }

  const api = await mountOfflineApp(page, {
    jobs: [runningDecommission],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ jobs: [runningDecommission] }) } })
        }
        return route.fulfill({ status: 500, json: { error: 'RAW_BOOTSTRAP_500' } })
      },
      state: route => {
        if (archived) {
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState({ jobs: [runningDecommission] }) })
      },
    },
  })

  await page.getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  archived = true
  await page.clock.fastForward(5_100)

  await expect(page.getByTestId('boot-error-alert')).toBeVisible()
  await expect(page.getByTestId('boot-error-alert')).toContainText('Please refresh the page.')
  await expect(page.getByTestId('boot-error-alert')).not.toContainText('RAW_BOOTSTRAP_500')
  await expect(page.getByTestId('boot-error-alert')).not.toHaveText(noHan)
  // The decommission path never asks for an offline-removal receipt.
  expect(api.byPath('offline-removal/reconcile').length).toBe(0)

  const stateCallsAfterError = api.byPath('state').length
  const refreshCallsAfterError = api.byPath('refresh').length
  for (let i = 0; i < 7; i++) {
    await page.clock.fastForward(5_100)
  }
  await expect.poll(() => api.byPath('state').length).toBe(stateCallsAfterError)
  await expect.poll(() => api.byPath('refresh').length).toBe(refreshCallsAfterError)
})

test('archived node recovery on reconcile completed: directly archives without extra /state, shows archived receipt & leftover ports, and stops active polling', async ({ page }) => {
  await page.clock.install()
  let archived = false
  const unknownJob: Job = {
    id: JOB_UNKNOWN,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'unknown',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: 'OFFLINE_RESULT_UNKNOWN',
  }
  // Active fleetBlocker keeps the 5s /state poll loop running before reconcile so stopping it is genuinely tested.
  const activeBlockers: NonNullable<DemoState['fleetBlockers']> = [
    { nodeUuid: NODE_B, nodeName: 'SYN-OFF-2', jobId: 'blocker-run-1', action: 'inspect', status: 'running' },
  ]

  const api = await mountOfflineApp(page, {
    jobs: [unknownJob],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ jobs: [unknownJob], fleetBlockers: activeBlockers }) } })
        }
        return route.fulfill({ json: { csrf: 'SYN-CSRF-2', state: makeState({ onlyNodeB: true, jobs: [], fleetBlockers: [] }) } })
      },
      state: route => {
        if (archived) {
          return route.fulfill({ status: 409, json: { error: '找不到指定節點，不會改用其他機器' } })
        }
        return route.fulfill({ json: makeState({ jobs: [unknownJob], fleetBlockers: activeBlockers }) })
      },
      'offline-removal/reconcile': route => {
        archived = true
        return route.fulfill({ json: { jobId: JOB_UNKNOWN, status: 'completed', receipt: makeReceipt() } })
      },
    },
  })

  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-1')
  // Prove polling IS actively running before reconcile!
  await page.clock.fastForward(5_100)
  await expect.poll(() => api.byPath('state').length).toBeGreaterThanOrEqual(1)
  const stateCallsBeforeReconcile = api.byPath('state').length

  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)

  await expect(page.locator('.machine-name')).toHaveText('SYN-OFF-2')
  await expect(page.locator('.el-message')).toContainText('機器已離線強制退出並刪除，歷史工作保留。')
  await expect(page.locator('body')).not.toContainText('找不到指定節點')
  // Reconcile completed already returned receipt: must NOT re-call reconcile or /state!
  expect(api.byPath('offline-removal/reconcile')).toHaveLength(1)
  expect(api.byPath('state').length).toBe(stateCallsBeforeReconcile)

  const archivedReceipt = page.getByTestId('offline-remove-archived-receipt')
  await expect(archivedReceipt).toBeVisible()
  await expect(archivedReceipt).toContainText('SYN-OFF-1')
  await expect(archivedReceipt).toContainText('已刪除節點')
  await expect(archivedReceipt).toContainText('10.89.10.42')
  await expect(archivedReceipt).toContainText('port-fixed-1')
  await expect(page.getByTestId('offline-remove-archived-leftover')).toContainText('port-leftover-9')

  // Advance across multiple 5s cycles and verify polling truly stopped.
  for (let i = 0; i < 3; i++) {
    await page.clock.fastForward(5_100)
  }
  await expect.poll(() => api.byPath('state').length).toBe(stateCallsBeforeReconcile)
})

test('when forceRemoveOffline flag is off, unknown job can still be reconciled to completed receipt', async ({ page }) => {
  let archived = false
  const unknownJob: Job = {
    id: JOB_UNKNOWN,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'unknown',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: 'OFFLINE_RESULT_UNKNOWN',
  }
  const api = await mountOfflineApp(page, {
    forceRemoveOffline: false,
    jobs: [unknownJob],
    handlers: {
      bootstrap: route => {
        if (!archived) {
          return route.fulfill({ json: { csrf: 'SYN-CSRF', state: makeState({ forceRemoveOffline: false, jobs: [unknownJob] }) } })
        }
        return route.fulfill({ json: { csrf: 'SYN-CSRF-2', state: makeState({ forceRemoveOffline: false, onlyNodeB: true, jobs: [] }) } })
      },
      'offline-removal/reconcile': route => {
        archived = true
        const receipt = makeReceipt({ leftoverPorts: [] })
        return route.fulfill({ json: { jobId: JOB_UNKNOWN, status: 'completed', receipt } })
      },
    },
  })

  await expect(page.getByTestId('offline-remove-open')).toHaveCount(0)
  const reconcileBtn = page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`)
  await expect(reconcileBtn).toBeVisible()
  await expect(reconcileBtn).toBeEnabled()

  await reconcileBtn.click()
  await expect.poll(() => api.byPath('offline-removal/reconcile').length).toBe(1)
  expect(api.byPath('offline-removal/reconcile')[0]!.body).toEqual({ jobId: JOB_UNKNOWN })
  await expect(page.getByTestId('offline-remove-archived-receipt')).toContainText('已刪除節點')
})

test('failed OFFLINE_WRITE_REJECTED job shows localized no-write hint', async ({ page }) => {
  await mountOfflineApp(page, {
    jobs: [{
      id: JOB_FAILED,
      action: 'force_remove',
      title: '離線強制退出',
      status: 'failed',
      createdAt: stamp(),
      finishedAt: stamp(),
      events: [],
      result: 'OFFLINE_WRITE_REJECTED',
    }],
  })
  const failedAlert = page.getByTestId(`offline-remove-failed-${JOB_FAILED}`)
  await expect(failedAlert).toContainText('OpenStack 已明確拒絕寫入，可重新準備計畫。')
  await expect(failedAlert).toContainText('未發生任何寫入，可重新準備。')
})

test('English mode translates running force_remove title in banner, next-action, and quarantine description with zero Chinese', async ({ page }) => {
  await mountOfflineApp(page, {
    quarantine: true,
    jobs: [
      {
        id: JOB_RUNNING,
        action: 'force_remove',
        title: '離線強制退出',
        status: 'running',
        createdAt: stamp(),
        finishedAt: null,
        events: [],
        result: null,
      },
      {
        id: JOB_UNKNOWN,
        action: 'force_remove',
        title: '離線強制退出',
        status: 'unknown',
        createdAt: stamp(),
        finishedAt: null,
        events: [],
        result: 'OFFLINE_RESULT_UNKNOWN',
      },
    ],
  })
  await page.getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  await expect(page.locator('.running-banner')).toContainText('Force Remove Offline')
  await expect(page.locator('.running-banner')).not.toHaveText(noHan)
  await expect(page.getByTestId('next-action')).toContainText('Force Remove Offline')
  await expect(page.getByTestId('next-action')).not.toHaveText(noHan)
  const quarantineAlert = page.locator('.demo-alert.el-alert--warning').first()
  await expect(quarantineAlert).toContainText('Force Remove Offline')
  await expect(quarantineAlert).not.toHaveText(noHan)
})

test('English mode has zero Chinese outside confirmation <code> elements, and 390px viewport has zero horizontal overflow inside page and dialogs', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const unknownJob: Job = {
    id: JOB_UNKNOWN,
    action: 'force_remove',
    title: '離線強制退出',
    status: 'unknown',
    createdAt: stamp(),
    finishedAt: null,
    events: [],
    result: 'OFFLINE_RESULT_UNKNOWN',
  }

  await mountOfflineApp(page, {
    jobs: [unknownJob],
    handlers: {
      'offline-removal/execute': route =>
        route.fulfill({ status: 409, json: { code: 'LIVE_STATE_DRIFTED', error: '機器狀態已變更' } }),
      'offline-removal/reconcile': route =>
        route.fulfill({
          json: {
            jobId: JOB_UNKNOWN,
            status: 'unknown',
            differences: [{ code: 'NODE_DELETE_NOT_CONFIRMED', id: NODE_A }],
            retryAllowed: false,
            resolutionAllowed: true,
            resolutionConfirmation: `確認終結離線退出 ${JOB_UNKNOWN}`,
            resolutionExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            partialEffects: makePartialEffects(),
          },
        }),
      'offline-removal/resolve': (route, _call, setState) => {
        setState(makeState({
          jobs: [{
            ...unknownJob,
            status: 'failed',
            finishedAt: stamp(),
            result: 'OFFLINE_CLOSED_PARTIAL',
            resolution: 'operator_closed_partial',
          }],
        }))
        return route.fulfill({
          json: {
            jobId: JOB_UNKNOWN,
            status: 'failed',
            resolution: 'operator_closed_partial',
            partialEffects: makePartialEffects(),
          },
        })
      },
    },
  })

  await page.getByTestId('language-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')

  const checkEnglishAndFit390 = async (selector?: string) => {
    const text = await page.evaluate((sel) => {
      const root = (sel ? document.querySelector(sel) : document.body) as HTMLElement | null
      if (!root) return ''
      let rendered = root.innerText
      const exemptions = root.querySelectorAll(
        '[data-testid="language-toggle"], [data-testid="offline-remove-expected-confirmation"], [data-testid="offline-remove-resolve-expected"]',
      )
      exemptions.forEach(el => {
        const piece = (el as HTMLElement).innerText?.trim()
        if (piece) rendered = rendered.split(piece).join('')
      })
      return rendered
    }, selector)
    expect(text).not.toMatch(noHan)

    const fit = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
      const dialogs = Array.from(document.querySelectorAll('.el-dialog')).flatMap(el => {
        const h = el as HTMLElement
        const style = window.getComputedStyle(h)
        const rect = h.getBoundingClientRect()
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
          return []
        }
        return [{
          scrollOverflow: h.scrollWidth - h.clientWidth,
          left: rect.left,
          right: rect.right,
          innerWidth: window.innerWidth,
        }]
      })
      return { docOverflow, dialogs }
    })
    expect(fit.docOverflow).toBeLessThanOrEqual(0)
    for (const d of fit.dialogs) {
      expect(d.scrollOverflow).toBeLessThanOrEqual(1)
      expect(d.left).toBeGreaterThanOrEqual(0)
      expect(d.right).toBeLessThanOrEqual(d.innerWidth)
    }
  }

  // 1) Main page entry + unknown job card at 390px.
  await checkEnglishAndFit390()

  // 2) Confirm dialog + error message at 390px (including internal .el-dialog overflow check).
  await page.getByTestId('offline-remove-open').click()
  const dlg = page.getByTestId('offline-remove-dialog')
  await expect(dlg).toBeVisible()
  const confirmText = (await dlg.getByTestId('offline-remove-expected-confirmation').innerText()).trim()
  await dlg.getByTestId('offline-remove-confirm-window').click()
  await dlg.getByTestId('offline-remove-confirm-input').fill(confirmText)
  await dlg.getByTestId('offline-remove-submit').click()
  await expect(dlg.getByTestId('offline-remove-error')).toContainText('Machine or network state has changed')
  await checkEnglishAndFit390('[data-testid="offline-remove-dialog"]')
  await dlg.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dlg).not.toBeVisible()

  // 3) Reconcile -> Resolve dialog -> Follow-up checklist at 390px (including internal .el-dialog overflow check).
  await page.getByTestId(`offline-remove-reconcile-${JOB_UNKNOWN}`).click()
  await checkEnglishAndFit390(`[data-testid="offline-remove-job-${JOB_UNKNOWN}"]`)

  await page.getByTestId(`offline-remove-resolve-${JOB_UNKNOWN}`).click()
  const resolveDlg = page.getByTestId('offline-remove-resolve-dialog')
  await expect(resolveDlg).toBeVisible()
  await checkEnglishAndFit390('[data-testid="offline-remove-resolve-dialog"]')

  const resConfirm = (await resolveDlg.getByTestId('offline-remove-resolve-expected').innerText()).trim()
  await resolveDlg.getByTestId('offline-remove-resolve-input').fill(resConfirm)
  await resolveDlg.getByTestId('offline-remove-resolve-submit').click()
  await expect(page.getByTestId('offline-remove-followups')).toBeVisible()
  await checkEnglishAndFit390('[data-testid="offline-remove-resolve-dialog"]')
})
