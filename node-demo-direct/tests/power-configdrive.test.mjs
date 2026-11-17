// KVM power control jobs and multi-version ConfigDrive (synthetic data only).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { SshBridge } from '../server/bridge.mjs'
import { pilot } from '../server/pilot-config.mjs'

function rig(t, { power = 'power off', transport } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'aidc-power-')), 'test.sqlite'))
  const calls = []
  const snapshot = { node: { name: 'SYN-NODE', uuid: randomUUID(), provision_state: 'manageable', target_provision_state: null, power_state: power, target_power_state: null, last_error: null }, vifs: [] }
  const bridge = new SshBridge({ transport: async (a, p, event) => {
    calls.push([a, p])
    if (a === 'snapshot') return { ok: true, snapshot: structuredClone({ ...snapshot, checkedAt: new Date().toISOString() }) }
    if (a === 'catalog') return { ok: true, catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: 'SYN' } }
    return transport ? transport(a, p, event, snapshot) : { ok: true, result: {} }
  } })
  const ctl = new Controller({ store, bridge, hardwareEnabled: true })
  t.after(() => { ctl.shutdown(); store.close() })
  return { store, ctl, calls, snapshot }
}
async function settle(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 5)) }
  assert.fail('fake job did not settle')
}
const ok = (snapshot, state) => { snapshot.node.power_state = state; return { ok: true, writesStarted: true, result: { power: { powerState: state }, snapshot: { ...structuredClone(snapshot), checkedAt: new Date().toISOString() } } } }

test('power view offers only targets valid for the current power state', async t => {
  const { ctl, snapshot } = rig(t)
  await ctl.refresh()
  assert.deepEqual(ctl.state().power.targets, ['on'])
  snapshot.node.power_state = 'power on'; await ctl.refresh()
  assert.deepEqual(ctl.state().power.targets, ['soft-reboot', 'reboot', 'soft-off', 'off'])
  // disable_power_off no longer hides power off: the worker lifts and restores it.
  snapshot.node.disable_power_off = true; await ctl.refresh()
  assert.deepEqual(ctl.state().power.targets, ['soft-reboot', 'reboot', 'soft-off', 'off'])
  assert.match(ctl.state().power.reason, /暫時解除/)
  snapshot.node.provision_state = 'deploying'; snapshot.node.target_provision_state = 'active'; await ctl.refresh()
  assert.equal(ctl.state().power.enabled, false)
})

test('power runs as one confirmed job, sends the fixed target and records the readback', async t => {
  const { ctl, calls, store } = rig(t, { transport: async (a, p, e, s) => a === 'power' ? ok(s, 'power on') : { ok: true, result: {} } })
  await ctl.refresh()
  await assert.rejects(ctl.power({ target: 'off', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() }), /不允許/)
  await assert.rejects(ctl.power({ target: 'on', expectedPowerState: 'power on', confirmed: true, idempotencyKey: randomUUID() }), /已改變/)
  await assert.rejects(ctl.power({ target: 'on', expectedPowerState: 'power off', idempotencyKey: randomUUID() }), /確認/)
  await assert.rejects(ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID(), extra: 1 }), /欄位/)
  const key = randomUUID()
  const { jobId } = await ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: key })
  assert.deepEqual(await ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: key }), { jobId })
  await settle(() => store.getJob(jobId)?.status === 'completed')
  const sent = calls.filter(([a]) => a === 'power')
  assert.equal(sent.length, 1)
  assert.equal(sent[0][1].powerTarget, 'on'); assert.equal(sent[0][1].authorized, true)
  assert.equal(ctl.state().jobs[0].action, 'power')
  assert.match(store.getJob(jobId).result, /power on/)
})

test('an unknown power result blocks stages and is resolved only by a confirmed readback', async t => {
  let outcome = 'unknown'
  const { ctl, store, calls } = rig(t, { transport: async (a, p, e, s) => {
    if (a !== 'power') return { ok: true, result: {} }
    if (outcome === 'unknown') return { ok: false, reason: 'CLI_WRITE_RESULT_UNCERTAIN', writesStarted: true, jobStatus: 'unknown' }
    return ok(s, s.node.power_state)
  } })
  store.set('enrolled', true)
  await ctl.refresh()
  const first = await ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() })
  await settle(() => store.getJob(first.jobId)?.status === 'unknown')
  const state = ctl.state()
  assert.match(state.stages.find(s => s.id === 'prepare').reason, /核對電源狀態/)
  assert.deepEqual(state.power.targets, ['check', 'on'])
  assert.equal(state.power.retryOf, first.jobId)
  outcome = 'ok'
  const check = await ctl.power({ target: 'check', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() })
  await settle(() => store.getJob(check.jobId)?.status === 'completed')
  assert.equal(calls.filter(([a]) => a === 'power').at(-1)[1].retryOf, first.jobId)
  assert.equal(store.getJob(first.jobId).retried_by, check.jobId)
  assert.equal(store.unresolved(), null)
  assert.deepEqual(ctl.state().power.targets, ['on'])
  assert.equal(await ctl.resumeJob(first.jobId), null)
})

test('power is refused while another job is running or unresolved', async t => {
  const { ctl, store } = rig(t)
  await ctl.refresh()
  const plan = { id: randomUUID(), action: 'inspect' }; store.plan(plan)
  const job = store.begin({ id: randomUUID(), action: 'inspect', title: 'SYN', planId: plan.id, idem: randomUUID() })
  store.status(job.id, 'running')
  await assert.rejects(ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() }), /執行中/)
  store.status(job.id, 'unknown')
  await assert.rejects(ctl.power({ target: 'on', expectedPowerState: 'power off', confirmed: true, idempotencyKey: randomUUID() }), /結果未知/)
})

const NODE = pilot.nodeUuid
const doc = (host) => JSON.stringify({ meta_data: { uuid: NODE }, user_data: `#cloud-config\nhostname: ${host}\n` })
function editable(store) {
  for (const action of ['prepare', 'inspect', 'erase']) {
    const plan = { id: randomUUID(), action }; store.plan(plan)
    const j = store.begin({ id: randomUUID(), action, title: action, planId: plan.id, idem: randomUUID() }); store.status(j.id, 'completed')
  }
}

test('ConfigDrive keeps every saved version; activating one switches the deploy version', async t => {
  const { ctl, store } = rig(t)
  editable(store)
  const first = ctl.saveConfigDrive({ text: doc('SYN-A'), expectedVersionId: ctl.configDriveVersion().id, label: 'SYN first' }).configDrive
  const second = ctl.saveConfigDrive({ text: doc('SYN-B'), expectedVersionId: first.id }).configDrive
  assert.deepEqual(second.versions.map(v => v.label ?? ''), ['SYN first', ''])
  assert.equal(second.id, second.versions[1].id)
  // Reading a non-active version returns that version's own bytes.
  const old = await ctl.readConfigDrive({ versionId: first.id })
  assert.match(old.text, /SYN-A/); assert.equal(old.version.id, first.id)
  assert.throws(() => ctl.activateConfigDrive({ versionId: first.id, expectedVersionId: first.id }), /已變更/)
  const switched = ctl.activateConfigDrive({ versionId: first.id, expectedVersionId: second.id }).configDrive
  assert.equal(switched.id, first.id); assert.equal(switched.versions.length, 2)
  assert.match((await ctl.readConfigDrive()).text, /SYN-A/)
  assert.throws(() => ctl.activateConfigDrive({ versionId: randomUUID(), expectedVersionId: first.id }), /找不到/)
  assert.throws(() => ctl.saveConfigDrive({ text: doc('SYN-C'), expectedVersionId: first.id, label: 'x'.repeat(61) }), /60/)
  await assert.rejects(ctl.readConfigDrive({ versionId: randomUUID() }), /找不到/)
  await assert.rejects(ctl.readConfigDrive({ path: '/etc/passwd' }), /不接受/)
})

test('ConfigDrive versions can be switched at any time, also after a deploy', async t => {
  const { ctl, store } = rig(t)
  editable(store)
  const a = ctl.saveConfigDrive({ text: doc('SYN-A'), expectedVersionId: ctl.configDriveVersion().id }).configDrive
  const b = ctl.saveConfigDrive({ text: doc('SYN-B'), expectedVersionId: a.id }).configDrive
  const plan = { id: randomUUID(), action: 'deploy' }; store.plan(plan)
  const j = store.begin({ id: randomUUID(), action: 'deploy', title: 'deploy', planId: plan.id, idem: randomUUID() }); store.status(j.id, 'completed')
  assert.equal(ctl.activateConfigDrive({ versionId: a.id, expectedVersionId: b.id }).configDrive.id, a.id)
})

test('a store with one legacy saved ConfigDrive lists it as its only version', async t => {
  const { ctl, store } = rig(t)
  editable(store)
  const saved = ctl.saveConfigDrive({ text: doc('SYN-A'), expectedVersionId: ctl.configDriveVersion().id }).configDrive
  store.db.prepare("DELETE FROM kv WHERE key='configDriveVersions'").run()
  assert.deepEqual(ctl.state().configDrive.versions.map(v => v.id), [saved.id])
})

function saveNamed(ctl, name, label) {
  return ctl.saveConfigDrive({ text:doc(name), expectedVersionId:ctl.configDriveVersion().id, label }).configDrive
}

for (const change of ['save','activate']) test(`ConfigDrive ${change} prunes only replaced batch versions and files`, async t => {
  const { ctl, store }=rig(t)
  const manual=saveNamed(ctl,'SYN-MANUAL','manual')
  const renamed=saveNamed(ctl,'SYN-KEEP','batch:preserved')
  ctl.renameConfigDrive({ versionId:renamed.id, label:'preserved' })
  const old=saveNamed(ctl,'SYN-OLD','batch:old')
  const active=change==='save' ? saveNamed(ctl,'SYN-NEW','batch:new') :
    ctl.activateConfigDrive({ versionId:manual.id, expectedVersionId:old.id }).configDrive
  assert.deepEqual(active.versions.map(v=>v.id), [manual.id,renamed.id,...(change==='save'?[active.id]:[])])
  assert.equal(active.id,change==='save'?active.versions.at(-1).id:manual.id)
  assert.equal(active.pruneWarning,undefined)
  for (const version of active.versions) assert.ok(existsSync(join(store.folder,'configdrives',version.id+'.json')))
  assert.equal(existsSync(join(store.folder,'configdrives',old.id+'.json')),false)
})

for (const change of ['save','activate']) test(`ConfigDrive ${change} stays active when pruning a file fails`, async t => {
  const { ctl, store }=rig(t)
  const manual=saveNamed(ctl,'SYN-MANUAL','manual')
  const old=saveNamed(ctl,'SYN-OLD','batch:old')
  const path=join(store.folder,'configdrives',old.id+'.json')
  renameSync(path,path+'.original')
  mkdirSync(path)
  const result=change==='save' ? saveNamed(ctl,'SYN-NEW','manual-new') :
    ctl.activateConfigDrive({versionId:manual.id,expectedVersionId:old.id}).configDrive
  assert.notEqual(result.id,old.id)
  assert.equal(ctl.configDriveVersion().id,result.id)
  assert.equal((await ctl.readConfigDrive()).text,doc(change==='save'?'SYN-NEW':'SYN-MANUAL'))
  assert.ok(result.versions.some(v=>v.id===old.id))
  assert.match(result.pruneWarning,/1/)
  assert.equal(ctl.state().configDrive.pruneWarning,result.pruneWarning)
})

test('renaming keeps id, content and prepared deploy plans; deleting removes only non-active versions', async t => {
  const { ctl, store } = rig(t)
  editable(store)
  const a = ctl.saveConfigDrive({ text: doc('SYN-A'), expectedVersionId: ctl.configDriveVersion().id, label: 'SYN old' }).configDrive
  const b = ctl.saveConfigDrive({ text: doc('SYN-B'), expectedVersionId: a.id }).configDrive
  const renamed = ctl.renameConfigDrive({ versionId: b.id, label: 'SYN active name' }).configDrive
  assert.equal(renamed.id, b.id); assert.equal(renamed.sha256, b.sha256); assert.equal(renamed.label, 'SYN active name')
  assert.equal(ctl.configDriveVersion().label, 'SYN active name')
  assert.equal(ctl.renameConfigDrive({ versionId: a.id, label: '' }).configDrive.versions[0].label, undefined)
  assert.throws(() => ctl.renameConfigDrive({ versionId: randomUUID(), label: 'x' }), /找不到/)
  assert.throws(() => ctl.renameConfigDrive({ versionId: a.id, label: 'x'.repeat(61) }), /60/)
  assert.throws(() => ctl.deleteConfigDrive({ versionId: b.id, expectedVersionId: b.id }), /部署使用中/)
  assert.throws(() => ctl.deleteConfigDrive({ versionId: a.id, expectedVersionId: a.id }), /已變更/)
  const left = ctl.deleteConfigDrive({ versionId: a.id, expectedVersionId: b.id }).configDrive
  assert.deepEqual(left.versions.map(v => v.id), [b.id])
  await assert.rejects(ctl.readConfigDrive({ versionId: a.id }), /找不到/)
  assert.match((await ctl.readConfigDrive()).text, /SYN-B/)
})
