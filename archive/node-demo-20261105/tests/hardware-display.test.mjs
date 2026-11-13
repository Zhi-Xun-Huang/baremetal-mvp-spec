import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gpuDescription,gpuModel,gpuDetail,managementAddress} from '../server/hardware-display.mjs'
import {Controller} from '../server/controller.mjs'
import {Store} from '../server/store.mjs'

test('GPU names prefer actual observed names then local ID lookup without pretending the driver works',()=>{
  const device={vendor_id:'0x10DE',device_id:'2B85',pci_bdf:'0000:a8:00.0',status:'partial'}
  assert.equal(gpuDescription(device),'NVIDIA GeForce RTX 5090 · PCI 0000:a8:00.0')
  assert.equal(device.status,'partial')
  assert.equal(gpuModel({...device,model_name:'NVIDIA read-only PCI name'}),'NVIDIA read-only PCI name')
  assert.equal(gpuModel({...device,model_name:'PCI name',nvidia:{model_name:'Observed NVIDIA GPU'}}),'Observed NVIDIA GPU')
  assert.match(gpuModel({...device,device_id:'2bb5'}),/NVIDIA.*RTX PRO 6000 Blackwell/)
  assert.match(gpuModel({...device,device_id:'2684'}),/4090/)
  assert.match(gpuModel({...device,vendor_id:'1a03',device_id:'2000'}),/ASPEED/)
  assert.match(gpuModel({...device,device_id:'ffff'}),/NVIDIA GPU.*10de:ffff/)
  assert.doesNotMatch(gpuModel({...device,vendor_id:'1002'}),/5090/)
})

test('BMC address never falls back to the OS IP or exposes URL credentials',()=>{
  assert.equal(managementAddress({ip:'192.0.2.31',bmcUrl:'https://192.0.2.244/#/console/kvm'}),'https://192.0.2.244')
  assert.equal(managementAddress({ip:'192.0.2.31'}),null)
  assert.equal(managementAddress({bmcAddress:'https://user:secret@example.test'}),null)
})

test('display keeps inventory bytes unchanged and separates BMC from deployment identity',async t=>{
  const store=new Store(join(mkdtempSync(join(tmpdir(),'aidc-display-')),'demo.sqlite'))
  const profile={nodeUuid:'10000000-0000-4000-8000-000000000001',nodeName:'syn',ip:'192.0.2.31',mac:'02:00:00:00:00:31',bmcAddress:'https://192.0.2.244'}
  const controller=new Controller({store,profile,bridge:{close(){}},machine:{id:profile.nodeUuid,gpus:[],disks:[]}})
  t.after(()=>{controller.shutdown();store.close()})
  const inventory={report:{captured_at:'2026-10-29T01:00:00Z',cpu:{model_name:'Synthetic CPU',count:8},memory:{total_bytes:1132.53*1024**3},
    system:{},gpus:{devices:[{vendor_id:'10de',device_id:'2b85',pci_bdf:'0000:01:00.0',status:'partial'}]}}}
  store.set('inventory',inventory)
  const state=controller.state()
  assert.match(state.machine.gpus[0],/RTX 5090/)
  assert.equal(state.machine.bmcAddress,profile.bmcAddress);assert.equal(Object.hasOwn(state.machine,'bmcMac'),false)
  assert.equal(state.machine.deploymentIp,profile.ip);assert.equal(state.machine.pxeMac,profile.mac)
  assert.deepEqual(store.get('inventory'),inventory)
  assert.equal(state.machine.gpuDetails[0].serial,null)
})

test('GPU serial comes from observations only, never PCI ID, BDF or UUID',()=>{
  const device={vendor_id:'10de',device_id:'2b85',pci_bdf:'0000:01:00.0'}
  assert.equal(gpuDetail(device).serial,null)
  assert.equal(gpuDetail({...device,nvidia:{serial:'SYN-GPU-SERIAL',uuid:'SYN-UUID'}}).serial,'SYN-GPU-SERIAL')
  for(const serial of ['N/A','[N/A]','unknown','Not Supported',''])assert.equal(gpuDetail({...device,nvidia:{serial}}).serial,null)
})
