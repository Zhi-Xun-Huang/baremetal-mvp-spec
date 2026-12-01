import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { rig } from './helpers/batch-rig.mjs'
import { deployBatchAction } from '../server/batch-deploy.mjs'
import { batchInspectPreflight } from '../server/batch-inspect.mjs'
import { batchReadyPreflight } from '../server/batch-ready.mjs'
import { batchPreparePreflight } from '../server/batch-prepare.mjs'
import { batchErasePreflight } from '../server/batch-erase.mjs'
import { batchRecyclePreflight } from '../server/batch-recycle.mjs'
import { batchIpPreflight } from '../server/batch-ip.mjs'

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const imageId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const keys = [
  'ADMINISTRATIVE_PENDING', 'NODE_NOT_FOUND', 'CUSTOMER_HOLD', 'NODE_NOT_ENROLLED', 'HARDWARE_DISABLED',
  'JOB_UNKNOWN', 'JOB_IN_PROGRESS', 'BURNIN_OPEN', 'SNAPSHOT_REFRESH_REQUIRED', 'SNAPSHOT_IDENTITY_MISMATCH',
]
// Reference vectors captured against the individual preflights before extraction.
const msg = [
  '行政工作進行中', '找不到指定節點', '跑測進行中，暫停會寫入磁碟的步驟；請先結束跑測', '請先完成機器入庫',
  '操作服務尚未啟用', '上次操作結果不明，請先逐台核對', '本機正在受理或執行工作',
  '跑測進行中，暫停會寫入磁碟的步驟；請先結束跑測', '需更新狀態', '節點快照身分不符',
]
const reasons = indices => indices.map(i => ({ code: keys[i], message: msg[i] }))

function fixture() {
  const now = Date.now(), at = new Date(now).toISOString()
  const disk = { wwn: 'synthetic-wwn' }
  const snapshot = { node: { uuid: id, name: 'synthetic', provision_state: 'available', power_state: 'power off',
    maintenance: false, automated_clean: false, deploy_interface: 'direct' }, checkedAt: at, vifs: [{ ID: imageId }] }
  const values = { snapshot, enrolled: true, inventory: { report: { node_uuid: id, captured_at: at } } }
  const flags = { pending: null, hold: false, admin: false, reserved: false }
  const store = { get: (key, fallback) => values[key] ?? fallback, unresolved: () => flags.pending, jobs: () => [],
    customerHoldState: () => ({ blocked: flags.hold }), cycleNumber: () => 1 }
  const controller = {
    store, profile: { nodeUuid: id, nodeName: 'synthetic', ip: '192.0.2.30', mac: '02:00:00:00:00:01',
      disks: [disk], registeredNode: true, approvedImages: [] },
    connected: true, hardwareEnabled: true, checkedAt: at,
    state: () => ({
      stages: ['erase', 'recycle', 'prepare'].map(stage => ({ id: stage, enabled: true, earlyRecycle: true })),
      machine: { disks: [disk] }, storageApproval: { approved: true },
      capabilities: { raidEnabled: true, storageMode: 'direct' },
    }),
    bridge: { invoke: async () => ({ ok: false, reason: 'IP_NETWORK_READ_FAILED' }) },
  }
  const fleet = { controllers: new Map([[id, controller]]), executingNodes: new Set(),
    administrativePending: () => flags.admin, batchNodeReserved: () => flags.reserved }
  return { values, flags, controller, fleet, now }
}

const preflights = {
  inspect: batchInspectPreflight, ready: batchReadyPreflight, prepare: batchPreparePreflight,
  erase: batchErasePreflight, recycle: batchRecyclePreflight, ip: batchIpPreflight,
  deploy: (input, fleet, options) => deployBatchAction.preflight({ ...input, imageId }, fleet, options),
}
const change = [
  r => { r.flags.admin = true },
  r => { r.fleet.controllers.delete(id) },
  r => { r.flags.hold = true },
  r => { r.values.enrolled = false },
  r => { r.controller.hardwareEnabled = false },
  r => { r.flags.pending = { status: 'unknown' } },
  r => { r.fleet.executingNodes.add(id) },
  r => { r.values.burninOpen = true },
  r => { r.controller.connected = false },
  r => { r.values.snapshot.node.name = 'changed' },
]

for (const [action, preflight] of Object.entries(preflights)) {
  const run = async r => (await preflight({ nodeUuids: [id] }, r.fleet, { now: r.now })).nodes[0].reasons
  for (const [index, mutate] of change.entries()) {
    test(action + ' gate preserves ' + keys[index], async () => {
      const r = fixture()
      mutate(r)
      assert.deepEqual((await run(r)).filter(reason => keys.includes(reason.code)), reasons([index]))
    })
  }
  test(action + ' gate preserves order with simultaneous blockers', async () => {
    const r = fixture()
    for (const i of [2, 3, 4, 5, 6, 7, 8, 9]) change[i](r)
    const order = action === 'recycle' ? [2, 7, 3, 4, 5, 8]
      : action === 'ip' ? [3, 4, 5, 2, 7, 8] : [2, 3, 4, 5, 7, 8]
    assert.deepEqual((await run(r)).filter(reason => keys.includes(reason.code)), reasons(order))
    change[0](r)
    assert.deepEqual((await run(r)).filter(reason => keys.includes(reason.code)),
      reasons(['ip', 'recycle'].includes(action) ? [0, ...order] : [0]))
    change[1](r)
    assert.deepEqual((await run(r)).filter(reason => keys.includes(reason.code)),
      reasons(['ip', 'recycle'].includes(action) ? [1] : [0]))
  })
}

// Old gate passes verified before Q5. All of these cases now fail freshness
// for every action, regardless of its later stage or business checks.
const tightenedFreshness = [
  { name: 'controller over 60s old', controllerOffset: -60_001, legacyPass: ['deploy'] },
  { name: 'controller over 60s in future', controllerOffset: 60_001, legacyPass: ['deploy', 'inspect', 'ready', 'prepare'] },
  { name: 'missing controller timestamp', controllerTime: undefined, legacyPass: ['deploy'] },
  { name: 'invalid controller timestamp', controllerTime: 'invalid', legacyPass: ['deploy'] },
  { name: 'truthy non-boolean connection', connected: 'true', legacyPass: ['ip', 'recycle'] },
]
const unchangedFreshness = [
  { name: 'snapshot over 60s old', snapshotOffset: -60_001, blocked: true },
  { name: 'snapshot over 60s in future', snapshotOffset: 60_001, blocked: true },
  { name: 'timestamps at opposite inclusive boundaries', snapshotOffset: -60_000, controllerOffset: 60_000, blocked: false },
  { name: 'timestamps at reversed inclusive boundaries', snapshotOffset: 60_000, controllerOffset: -60_000, blocked: false },
]
for (const [action, preflight] of Object.entries(preflights)) {
  for (const sample of [...tightenedFreshness, ...unchangedFreshness]) {
    const description = sample.legacyPass?.includes(action) ? 'now rejects' : sample.blocked === false ? 'still accepts' : 'still rejects'
    test(`${action} freshness ${description} ${sample.name}`, async t => {
      const r = fixture()
      t.mock.method(Date, 'now', () => r.now)
      const at = offset => new Date(r.now + offset).toISOString()
      if (sample.controllerOffset !== undefined) r.controller.checkedAt = at(sample.controllerOffset)
      if (Object.hasOwn(sample, 'controllerTime')) r.controller.checkedAt = sample.controllerTime
      if (sample.snapshotOffset !== undefined) r.values.snapshot.checkedAt = at(sample.snapshotOffset)
      if (sample.connected !== undefined) r.controller.connected = sample.connected
      const { nodes: [row] } = await preflight({ nodeUuids: [id] }, r.fleet, { now: r.now })
      assert.deepEqual(row.reasons.filter(reason => reason.code === 'SNAPSHOT_REFRESH_REQUIRED'),
        sample.blocked === false ? [] : reasons([8]))
    })
  }
}

function stageFixture(t) {
  const { fleet, ids } = rig(t)
  const controller = fleet.controllers.get(ids[1])
  const { profile, store } = controller
  const nodeUuid = profile.nodeUuid
  const checkedAt = new Date().toISOString()
  Object.assign(profile, { inventoryOnly: false, disks: [{ wwn: 'eui.synthetic' }],
    approvedImages: [{ id: imageId, sha512: 'a'.repeat(128) }] })
  Object.assign(controller, { connected: true, checkedAt })
  const snapshot = { node: { uuid: nodeUuid, name: profile.nodeName, provision_state: 'manageable',
    power_state: 'power off', maintenance: false, automated_clean: false, deploy_interface: 'direct' },
  vifs: [{ ID: randomUUID() }], checkedAt }
  store.set('snapshot', snapshot)
  store.set('inventory', { report: { node_uuid: nodeUuid, run_id: randomUUID(), captured_at: checkedAt,
    cpu: { model_name: 'Synthetic CPU', count: 8 }, memory: { total_bytes: 32 * 1024 ** 3 },
    system: {}, gpus: { devices: [] }, disks: { devices: [] } } })
  store.set('catalog', { images: profile.approvedImages, checkedAt, error: null })
  const record = (action, extra = {}) => {
    const planId = randomUUID(), jobId = randomUUID()
    store.plan({ id: planId, action, cycleNumber: store.cycleNumber(), ...extra })
    store.begin({ id: jobId, planId, action, title: 'Synthetic ' + action, idem: randomUUID() })
    store.status(jobId, 'completed')
  }
  const stage = action => controller.state().stages.find(row => row.id === action)
  const row = action => preflights[action]({ nodeUuids: [nodeUuid] }, fleet).nodes[0]
  return { fleet, nodeUuid, snapshot, store, record, stage, row }
}

for (const action of ['inspect', 'ready', 'deploy']) {
  test(action + ' projects the same stage as Controller.state with and without predecessors', t => {
    const r = stageFixture(t)
    if (action === 'deploy') {
      r.snapshot.node.provision_state = 'available'
      r.store.set('snapshot', r.snapshot)
    }
    const projected = () => !r.row(action).reasons.some(reason => reason.code === action.toUpperCase() + '_STAGE_UNAVAILABLE')
    assert.equal(r.stage(action).enabled, false)
    assert.equal(projected(), r.stage(action).enabled)
    for (const predecessor of ['prepare', 'inspect', 'erase', 'ready']) {
      if (predecessor === action) break
      r.record(predecessor)
    }
    assert.equal(r.stage(action).enabled, true)
    assert.equal(projected(), r.stage(action).enabled)
  })
}

test('existing stage divergence: inspect and ready use the customer-hold preflight reason instead of projecting the hold', t => {
  const r = stageFixture(t)
  for (const action of ['prepare', 'inspect', 'erase']) r.record(action)
  t.mock.method(r.store, 'customerHoldState', () => ({ blocked: true }))
  for (const action of ['inspect', 'ready']) {
    assert.equal(r.stage(action).enabled, false)
    const row = r.row(action)
    assert.deepEqual(row.reasons.map(reason => reason.code), ['CUSTOMER_HOLD'])
    assert.equal(row.eligible, false)
  }
})

test('existing stage divergence: deploy adapter sees old ready, Fleet preflight applies IP invalidation', t => {
  const r = stageFixture(t)
  r.snapshot.node.provision_state = 'available'
  r.store.set('snapshot', r.snapshot)
  for (const action of ['prepare', 'inspect', 'erase', 'ready']) r.record(action)
  r.record('set_ip', { expected: { oldIp: '192.0.2.31', newIp: '192.0.2.32' } })
  assert.equal(r.stage('deploy').enabled, false)
  assert.equal(r.row('deploy').eligible, true)
  assert.equal(r.fleet.batchPreflight({ nodeUuids: [r.nodeUuid], imageId }).nodes[0].eligible, false)
})

test('all seven actions pass preflight after Fleet.batchRefresh updates a stale node', async t => {
  const predecessors = {
    prepare: [], inspect: ['prepare'], erase: ['prepare', 'inspect'], ready: ['prepare', 'inspect', 'erase'],
    deploy: ['prepare', 'inspect', 'erase', 'ready'], recycle: [], ip: [],
  }
  for (const [action, completed] of Object.entries(predecessors)) {
    await t.test(action, async t => {
      const { fleet, nodeUuid, snapshot, store, record } = stageFixture(t)
      const controller = fleet.controllers.get(nodeUuid)
      const disk = { wwn: 'eui.synthetic', model: 'Synthetic SSD', serial: 'SYN', transport: 'nvme', size_bytes: 1e12 }
      controller.profile.disks = [disk]
      controller.profile.storageApproval = { reportSha256: 'a'.repeat(64), diskCount: 1 }
      controller.baseMachine.disks = [{ wwn: disk.wwn }]
      if (action === 'deploy') snapshot.node.provision_state = 'available'
      const old = new Date(Date.now() - 61_000).toISOString()
      store.set('snapshot', { ...snapshot, checkedAt: old })
      controller.checkedAt = old
      for (const job of completed) record(job)

      const preflight = () => fleet.batchPreflight({ nodeUuids: [nodeUuid], ...(action === 'deploy' ? { imageId } : {}) }, action)
      const invoked = t.mock.method(controller.bridge, 'invoke', async workerAction => {
        if (workerAction === 'snapshot') return { ok: true, snapshot: { ...snapshot, checkedAt: new Date().toISOString() } }
        assert.equal(workerAction, 'ip-preview')
        assert.equal(action, 'ip')
        const { ip } = controller.profile
        return { ok: true, observation: {
          nodeUuid, oldIp: ip, newIp: ip, state: snapshot.node.provision_state, releaseNetwork: false,
          networkAttached: true, oldVif: snapshot.vifs[0].ID, subnetCidr: '192.168.100.0/24',
          allocationPools: [{ start: ip, end: ip }], gatewayIp: '192.168.100.1',
        } }
      })

      const before = await preflight()
      assert.equal(before.eligible, false)
      assert.ok(before.nodes[0].reasons.some(reason => reason.code === 'SNAPSHOT_REFRESH_REQUIRED'))
      await fleet.batchRefresh([nodeUuid])
      assert.equal(controller.connected, true)
      assert.equal(store.get('snapshot').checkedAt, controller.checkedAt)
      assert.notEqual(controller.checkedAt, old)
      const after = await preflight()
      assert.equal(after.eligible, true, JSON.stringify(after.nodes[0].reasons))
      assert.deepEqual(invoked.mock.calls.map(call => call.arguments[0]), action === 'ip' ? ['snapshot', 'ip-preview'] : ['snapshot'])
    })
  }
})

test('Fleet batchBlocked follows the existing global stage block', t => {
  const { fleet, nodeUuid, store } = stageFixture(t)
  assert.equal(fleet.state(nodeUuid).batchBlocked, false)
  t.mock.method(fleet, 'batchBlocker', () => ({ phase: 'needs_reconciliation' }))
  const blocked = fleet.state(nodeUuid)
  assert.equal(blocked.batchBlocked, true)
  assert.ok(blocked.stages.every(stage => !stage.enabled && stage.reason.includes('批次進行中或待核對')))
  t.mock.method(store, 'customerHoldState', () => ({ blocked: true, inconsistent: true }))
  assert.equal(fleet.state(nodeUuid).batchBlocked, false)
})
