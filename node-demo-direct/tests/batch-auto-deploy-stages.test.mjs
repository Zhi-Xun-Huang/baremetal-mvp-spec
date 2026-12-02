import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STAGE_SPECS } from '../server/batch-auto-deploy.mjs'

test('stage descriptions preserve order and native action mapping', () => {
  assert.deepEqual(Object.entries(STAGE_SPECS).map(([stage, spec]) => [stage, spec.action]), [
    ['prepare', 'prepare'], ['inspect', 'inspect'], ['erase', 'erase'], ['reinspect', 'inspect'],
    ['ip', 'ip'], ['ready', 'ready'], ['deploy', 'deploy'],
  ])
  for (const spec of Object.values(STAGE_SPECS)) assert.equal(typeof spec.toNativeMember, 'function')
  assert.deepEqual(Object.keys(STAGE_SPECS).filter(stage => STAGE_SPECS[stage].selectMember), ['prepare', 'ip'])
  assert.deepEqual(Object.keys(STAGE_SPECS).filter(stage => STAGE_SPECS[stage].shouldSkip), ['reinspect'])
  assert.deepEqual(Object.keys(STAGE_SPECS).filter(stage => STAGE_SPECS[stage].observeIpAfter), ['erase', 'reinspect'])
  assert.deepEqual(Object.keys(STAGE_SPECS).filter(stage => STAGE_SPECS[stage].usesDesiredNetwork), ['ready', 'deploy'])
})

test('prepare selects available machines and IP selects address or subnet changes', () => {
  const { prepare, ip } = STAGE_SPECS
  assert.deepEqual(prepare.toNativeInput(), { forceOffFallback: false })
  assert.deepEqual([{ prepareRequired: true }, { prepareRequired: false }].filter(prepare.selectMember),
    [{ prepareRequired: true }])
  const nodeUuid = 'synthetic-node'
  const original = { nodeUuid, originalIp: '192.0.2.25', expectedIp: '192.0.2.25', originalSubnetId: 'a' }
  assert.equal(ip.selectMember(original), false)
  assert.equal(ip.selectMember({ ...original, expectedSubnetId: 'a' }), false)
  const address = { ...original, expectedIp: '192.0.2.26' }
  const subnet = { ...original, expectedSubnetId: 'b' }
  assert.deepEqual([original, address, subnet].filter(ip.selectMember).map(ip.toNativeMember), [
    { nodeUuid, ip: '192.0.2.26' }, { nodeUuid, ip: '192.0.2.25', subnetId: 'b' },
  ])
})

test('reinspection skips only when every candidate keeps verified disk identity and more than ten minutes', () => {
  const now = Date.now()
  const nodeUuid = 'synthetic-node'
  const disk = { model: 'Synthetic NVMe', serial: 'SYN-1', wwn: 'eui.synthetic', transport: 'nvme', size_bytes: 1000 }
  const member = { nodeUuid, disks: [disk] }
  const inventory = {
    report_sha256: 'a'.repeat(64),
    report: {
      schema_version: 'aidc-hardware-inventory/v1', node_uuid: nodeUuid,
      run_id: '00000000-0000-4000-8000-000000000193', cpu: { architecture: 'x86_64' },
      coverage: { disks: 'complete' },
      disks: { status: 'complete', devices: [{ ...disk, status: 'complete', read_only: false, removable: false }] },
    },
  }
  const controller = { profile: { disks: [disk], storageApproval: { diskCount: 1 } },
    store: { get: () => inventory } }
  const fleet = { controllers: new Map([[nodeUuid, controller]]) }
  const skip = candidates => STAGE_SPECS.reinspect.shouldSkip(candidates, fleet, () => now)
  inventory.report.captured_at = new Date(now - 19 * 60_000).toISOString()
  assert.equal(skip([member]), true)
  assert.equal(skip([member, { ...member, nodeUuid: 'missing-node' }]), false)
  assert.equal(skip([{ ...member, disks: [{ ...disk, serial: 'changed' }] }]), false)
  inventory.report.captured_at = new Date(now - 20 * 60_000).toISOString()
  assert.equal(skip([member]), false)
})
