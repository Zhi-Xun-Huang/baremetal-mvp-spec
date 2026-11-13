import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { SshBridge } from '../server/bridge.mjs'
import { Fleet } from '../server/fleet.mjs'
import { pilot } from '../server/pilot-config.mjs'

// Re-enrolling the machine the pilot used to describe must be possible: same name, MAC and IP.
const identity = () => ({ displayName: 'Synthetic re-enrolled', nodeName: pilot.nodeName, bmcAddress: 'https://192.168.100.243',
  redfishSystemId: '/redfish/v1/Systems/system', mac: pilot.mac, ip: pilot.ip, verifyCa: false, bootInterface: 'ipxe' })

function rig(t) {
  const previous = process.env.AIDC_PILOT_NODE
  process.env.AIDC_PILOT_NODE = '0'
  const folder = mkdtempSync(join(tmpdir(), 'aidc-blank-fleet-')), store = new Store(join(folder, 'demo.sqlite')), calls = []
  const factory = profile => new SshBridge({ profile, transport: async (action, payload) => {
    calls.push({ action, node: profile.nodeUuid })
    if (action === 'enroll-node') return { ok: true, registered: true, nodeUuid: payload.identity.nodeUuid, nodeName: payload.identity.nodeName, mac: payload.identity.mac }
    if (action === 'snapshot') return { ok: true, writesStarted: false, snapshot: { node: { uuid: profile.nodeUuid, name: profile.nodeName, provision_state: 'enroll', power_state: 'power off', maintenance: false, last_error: null }, vifs: [], checkedAt: new Date().toISOString() } }
    return { ok: false, writesStarted: false, reason: 'SYN_UNSUPPORTED' }
  } })
  const legacy = new Controller({ store, bridge: factory(pilot), hardwareEnabled: true })
  const fleet = new Fleet({ legacy, folder, hardwareEnabled: true, bridgeFactory: factory })
  t.after(() => {
    fleet.shutdown(); fleet.closeChildren(); store.close()
    if (previous === undefined) delete process.env.AIDC_PILOT_NODE; else process.env.AIDC_PILOT_NODE = previous
  })
  return { fleet, calls }
}

test('blank fleet: no pilot node, placeholder only offers enrollment and never touches hardware', async t => {
  const { fleet, calls } = rig(t)
  const state = fleet.state()
  assert.equal(state.noNodes, true)
  assert.equal(state.machine.id, '')
  assert.deepEqual(state.assets, [])
  assert.ok(state.stages.every(s => !s.enabled))
  assert.equal(JSON.stringify(state).includes(pilot.nodeUuid), false)
  const target = fleet.forNode()
  assert.equal((await target.refresh()).noNodes, true)
  await assert.rejects(target.prepare('inspect'), /首次入庫/)
  await assert.rejects(target.execute({}), /首次入庫/)
  assert.throws(() => fleet.forNode(pilot.nodeUuid), /試點設定不是節點/)
  assert.throws(() => fleet.state(pilot.nodeUuid), /試點設定不是節點/)
  assert.equal(calls.length, 0)
})

test('blank fleet: the pilot machine re-enrolls with its old name/MAC/IP and becomes the default', async t => {
  const { fleet } = rig(t)
  const input = identity()
  const plan = fleet.planEnrollment(input)
  const result = await fleet.executeEnrollment({ planId: plan.id, input: { ...input, bmcUsername: 'synthetic-user', bmcPassword: 'SECRET-NEVER-STORE' }, confirmation: plan.confirmation })
  assert.equal(result.status, 'registered')
  assert.notEqual(result.nodeId, pilot.nodeUuid)
  const state = fleet.state()
  assert.equal(state.machine.id, result.nodeId)
  assert.equal(state.assets.length, 1)
  const profile = fleet.controllers.get(result.nodeId).profile
  assert.equal(profile.nodeUuid, result.nodeId)
  assert.deepEqual(profile.disks, [])
  assert.equal(profile.inventoryOnly, true)
  assert.equal(profile.configDrive, undefined)
  assert.equal(profile.bootInterface, 'ipxe')
  // Service settings come from the template; the identity comes from the operator input.
  for (const key of ['network', 'subnet', 'project', 'remoteKit', 'approvedImages']) assert.deepEqual(profile[key], pilot[key])
  assert.equal(JSON.stringify(profile).includes('SECRET-NEVER-STORE'), false)
})

test('unset AIDC_PILOT_NODE keeps the historical pilot node', t => {
  const previous = process.env.AIDC_PILOT_NODE
  delete process.env.AIDC_PILOT_NODE
  const folder = mkdtempSync(join(tmpdir(), 'aidc-pilot-fleet-')), store = new Store(join(folder, 'demo.sqlite'))
  const factory = profile => new SshBridge({ profile, transport: async () => ({ ok: false }) })
  const legacy = new Controller({ store, bridge: factory(pilot), hardwareEnabled: false })
  const fleet = new Fleet({ legacy, folder, bridgeFactory: factory })
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); store.close(); if (previous !== undefined) process.env.AIDC_PILOT_NODE = previous })
  assert.equal(fleet.state().machine.id, pilot.nodeUuid)
})

test('blank fleet placeholder leaks none of the template machine identity', t => {
  const { fleet } = rig(t)
  const flat = JSON.stringify(fleet.state())
  for (const value of [pilot.ip, pilot.mac, pilot.nodeUuid, pilot.nodeName, new URL(pilot.bmcAddress || pilot.bmcUrl).hostname])
    assert.equal(flat.includes(value), false, 'template value leaked into placeholder')
  const s = fleet.state()
  assert.ok(s.stages.every(x => x.status === 'pending' && !x.enabled))
  assert.equal(s.machine.disablePowerOff, false)
  assert.equal(s.configDrive.id, 'unconfigured')
})
