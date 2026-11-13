import {test} from 'node:test'
import assert from 'node:assert/strict'
import {checkRaidDeploymentTopology} from '../server/storage-deployment-gate.mjs'

test('mixed-disk RAID topology cannot reach native implicit root selection',()=>{
  const disks=[{model:'SYN-SMALL',size_bytes:480e9},...Array.from({length:4},()=>({model:'SYN-LARGE',size_bytes:7680e9}))]
  assert.throws(()=>checkRaidDeploymentTopology('raid1',disks),/避免寫入非目標磁碟/)
  assert.doesNotThrow(()=>checkRaidDeploymentTopology('raid1',disks,'aidc-os-raid-target/v1'))
  assert.throws(()=>checkRaidDeploymentTopology('raid1',disks,'unverified-feature'),/避免寫入非目標磁碟/)
  assert.doesNotThrow(()=>checkRaidDeploymentTopology('direct',disks))
})

test('temporary containment preserves the earlier two-disk path without claiming runtime binding',()=>{
  assert.doesNotThrow(()=>checkRaidDeploymentTopology('raid1',[{},{}]))
  for(const disks of [undefined,[],[{}]])assert.throws(()=>checkRaidDeploymentTopology('raid1',disks))
})
