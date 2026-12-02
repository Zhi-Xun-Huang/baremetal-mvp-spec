import test from 'node:test'
import assert from 'node:assert/strict'
import { deployTargetOptions, diskTargetLabel, raidTopologySupported, serializeStorageTarget } from '../ui/storage-targets.ts'

// Server parity reference: server/batch-preflight.mjs checkStorage (52-75) +
// server/domain.mjs storageTarget + storage-deployment-gate.mjs topology gate.
// The same fixture goes through both implementations; results must be equal.

const disks1 = [{ wwn: 'eui.a1', model: 'M1', serial: 'S1' }]
const disks2 = [{ wwn: 'eui.b1', model: 'M2', serial: 'S2' }, { wwn: 'eui.b2', model: 'M3', serial: 'S3' }]
const disks3 = [{ wwn: 'eui.c1', model: 'M4', serial: 'S4' }, { wwn: 'eui.c2', model: 'M5', serial: 'S5' }, { wwn: 'eui.c3', model: 'M6', serial: 'S6' }]

function serverStorageTarget(value, disks, mode) {
  // Mirror of domain.mjs storageTarget (kept local to avoid importing server code here).
  if (!value || value.kind !== (mode === 'raid1' ? 'raid' : 'disk')
    || !Array.isArray(value.memberWwns) || value.memberWwns.length !== (mode === 'raid1' ? 2 : 1)
    || new Set(value.memberWwns).size !== value.memberWwns.length
    || value.memberWwns.some(w => !disks.some(d => d.wwn === w))) throw new Error('invalid')
  return { kind: value.kind, memberWwns: [...value.memberWwns].sort() }
}

function serverCheckStorage(disks, mode, receipt, bindingVersion) {
  // Mirror of batch-preflight.mjs checkStorage.
  if (!['direct', 'raid1'].includes(mode) || !Array.isArray(disks) || !disks.length
      || disks.some(disk => typeof disk?.wwn !== 'string' || !disk.wwn.trim())
      || new Set(disks.map(disk => disk.wwn)).size !== disks.length) {
    return { storageTargets: [], reason: 'STORAGE_TARGET_UNAVAILABLE' }
  }
  if (mode === 'raid1' && bindingVersion !== 'aidc-os-raid-target/v1' && disks.length !== 2) {
    return { storageTargets: [], reason: 'RAID_TOPOLOGY_UNSUPPORTED' }
  }
  try {
    return {
      storageTargets: mode === 'raid1'
        ? [serverStorageTarget(receipt?.target ?? { kind: 'raid', memberWwns: disks.map(d => d.wwn) }, disks, mode)]
        : disks.map(disk => serverStorageTarget({ kind: 'disk', memberWwns: [disk.wwn] }, disks, mode)),
      reason: null,
    }
  } catch {
    return { storageTargets: [], reason: 'STORAGE_TARGET_UNAVAILABLE' }
  }
}

function expectParity(name, disks, mode, receipt, bindingVersion) {
  const server = serverCheckStorage(disks, mode, receipt, bindingVersion)
  const ui = deployTargetOptions({ disks, storageMode: mode, storageReceipt: receipt, raidTargetBindingVersion: bindingVersion })
  assert.deepEqual(ui.targets, server.storageTargets, name)
  assert.equal(ui.reasonCode, server.reason, name)
  assert.equal(ui.storageMode, ['direct', 'raid1'].includes(mode) ? mode : null, name)
}

test('single disk direct yields one disk target per approved disk (server parity)', () => {
  expectParity('single disk direct', disks1, 'direct')
  expectParity('multi disk direct', disks2, 'direct')
  expectParity('three disk direct', disks3, 'direct')
  const ui = deployTargetOptions({ disks: disks3, storageMode: 'direct' })
  assert.equal(ui.targets.length, 3)
  assert.deepEqual(ui.targets.map(t => t.memberWwns[0]), disks3.map(d => d.wwn))
  for (const t of ui.targets) assert.equal(t.kind, 'disk')
})

test('raid1 yields exactly one raid target from the receipt (server parity)', () => {
  const receipt = { target: { kind: 'raid', memberWwns: ['eui.b2', 'eui.b1'] } }
  expectParity('raid1 with receipt', disks2, 'raid1', receipt)
  const ui = deployTargetOptions({ disks: disks2, storageMode: 'raid1', storageReceipt: receipt })
  assert.deepEqual(ui.targets, [{ kind: 'raid', memberWwns: ['eui.b1', 'eui.b2'] }])
})

test('raid1 without receipt falls back to all disks sorted (server parity)', () => {
  expectParity('raid1 fallback two disks', disks2, 'raid1')
  const ui = deployTargetOptions({ disks: disks2, storageMode: 'raid1' })
  assert.deepEqual(ui.targets, [{ kind: 'raid', memberWwns: ['eui.b1', 'eui.b2'] }])
})

test('raid1 with v1 binding allows 3 disks and uses receipt members (server parity)', () => {
  const receipt = { target: { kind: 'raid', memberWwns: ['eui.c1', 'eui.c3'] } }
  expectParity('raid1 v1 binding 3 disks', disks3, 'raid1', receipt, 'aidc-os-raid-target/v1')
})

test('raid1 with 3 disks and no v1 binding is rejected like the server (RAID_TOPOLOGY_UNSUPPORTED)', () => {
  expectParity('raid1 3 disks no binding', disks3, 'raid1')
  const ui = deployTargetOptions({ disks: disks3, storageMode: 'raid1' })
  assert.deepEqual(ui.targets, [])
  assert.equal(ui.reasonCode, 'RAID_TOPOLOGY_UNSUPPORTED')
  assert.equal(raidTopologySupported('raid1', disks3, 'legacy'), false)
  assert.equal(raidTopologySupported('raid1', disks2, 'legacy'), true)
  assert.equal(raidTopologySupported('direct', disks3, 'legacy'), true)
})

test('unapproved or malformed disk sets produce STORAGE_TARGET_UNAVAILABLE (server parity)', () => {
  expectParity('empty disks', [], 'direct')
  expectParity('invalid mode', disks1, 'unsupported')
  expectParity('null mode', disks1, null)
  expectParity('duplicate wwns', [{ wwn: 'eui.x' }, { wwn: 'eui.x' }], 'direct')
  expectParity('blank wwn', [{ wwn: '   ' }], 'direct')
  // Receipt naming a disk outside the approved set fails target normalization.
  expectParity('receipt outside disks', disks2, 'raid1', { target: { kind: 'raid', memberWwns: ['eui.b1', 'eui.z9'] } })
  const ui = deployTargetOptions({ disks: disks2, storageMode: 'raid1', storageReceipt: { target: { kind: 'raid', memberWwns: ['eui.b1', 'eui.z9'] } } })
  assert.deepEqual(ui.targets, [])
  assert.equal(ui.reasonCode, 'STORAGE_TARGET_UNAVAILABLE')
})

test('serialization and disk labels are stable and sorted', () => {
  assert.equal(serializeStorageTarget({ kind: 'raid', memberWwns: ['eui.b2', 'eui.b1'] }), 'raid:eui.b1+eui.b2')
  assert.equal(serializeStorageTarget({ kind: 'disk', memberWwns: ['eui.a1'] }), 'disk:eui.a1')
  assert.equal(diskTargetLabel('eui.a1', disks1), 'M1 · S1 · eui.a1')
  assert.equal(diskTargetLabel('eui.unknown', disks1), 'eui.unknown')
})
