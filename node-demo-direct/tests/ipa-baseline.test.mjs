import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {currentIpa,previousRamdisks,withCurrentIpa} from '../server/ipa-baseline.mjs'
import {pilot} from '../server/pilot-config.mjs'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'
import {SshBridge} from '../server/bridge.mjs'
import {Fleet} from '../server/fleet.mjs'

test('one IPA baseline: the pilot and stale per-node copies all resolve to the current ramdisk',()=>{
  assert.equal(pilot.ramdisk,currentIpa.ramdisk);assert.equal(pilot.ramdiskSha512,currentIpa.ramdiskSha512)
  assert.equal(pilot.raidTargetBindingVersion,'aidc-os-raid-target/v1')
  const stale={nodeUuid:randomUUID(),ramdisk:'07cdad3d-594c-4c2d-9fb7-0f21b301332d',ramdiskSha512:'SYN-OLD',previousRamdisk:'58a7a4fb-2dfb-4c9f-964b-9cb8ad3ff3c4',disks:[{wwn:'SYN'}]}
  const p=withCurrentIpa(stale)
  assert.equal(p.ramdisk,currentIpa.ramdisk);assert.equal(p.previousRamdisk,undefined);assert.deepEqual(p.disks,stale.disks)
  assert.deepEqual(withCurrentIpa(p),p)
  // Every ramdisk ever assigned by this project can be upgraded; the current one is not listed as previous.
  for(const id of ['07cdad3d-594c-4c2d-9fb7-0f21b301332d','58a7a4fb-2dfb-4c9f-964b-9cb8ad3ff3c4','bb16c0aa-f947-4f0c-a8dd-3e9b8d5c3f24','1f5ad859-ce05-4bd0-b639-ef1304da19bf'])assert.ok(previousRamdisks.includes(id))
  assert.ok(!previousRamdisks.includes(currentIpa.ramdisk))
})

test('registered nodes stored with an older ramdisk run with the current baseline',t=>{
  const folder=mkdtempSync(join(tmpdir(),'aidc-ipa-')),store=new Store(join(folder,'demo.sqlite')),nodeUuid=randomUUID()
  store.set('registeredNodes',[{displayName:'SYN',profile:{...pilot,nodeUuid,nodeName:'syn-node',mac:'02:00:00:00:00:31',ip:'192.168.100.31',registeredNode:true,inventoryOnly:true,disks:[],
    ramdisk:'07cdad3d-594c-4c2d-9fb7-0f21b301332d',previousRamdisk:'58a7a4fb-2dfb-4c9f-964b-9cb8ad3ff3c4'}}])
  const seen=[]
  const fleet=new Fleet({legacy:new Controller({store,bridge:new SshBridge({profile:pilot}),hardwareEnabled:false}),folder,bridgeFactory:p=>{seen.push(p);return new SshBridge({profile:p})}})
  t.after(()=>{fleet.shutdown();fleet.closeChildren();store.close()})
  const c=fleet.controllers.get(nodeUuid)
  assert.equal(c.profile.ramdisk,currentIpa.ramdisk);assert.equal(seen[0].ramdisk,currentIpa.ramdisk)
  assert.ok(c.profile.previousRamdisks.includes('07cdad3d-594c-4c2d-9fb7-0f21b301332d'))
  assert.equal(c.state().ipa.expectedRamdisk,currentIpa.ramdisk)
})
