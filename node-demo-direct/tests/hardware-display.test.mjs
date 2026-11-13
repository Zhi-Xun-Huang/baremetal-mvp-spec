import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gpuDescription,gpuModel,gpuDetail,gpuDetailsWithBurnin,managementAddress} from '../server/hardware-display.mjs'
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

const nodeUuid='10000000-0000-4000-8000-000000000001'
const captured='2026-11-06T02:00:00Z'
const observed='2026-11-06T02:30:00Z'
const gpu={vendor_id:'0x10DE',device_id:'2b85',pci_bdf:'0000:ab:00.0',model_name:'GB202 [GeForce RTX 5090] [10de:2b85]'}
const aspeed={vendor_id:'1a03',device_id:'2000',pci_bdf:'0000:02:00.0',serial:'SYN-BMC'}
const inventory={node_uuid:nodeUuid,captured_at:captured,cpu:{},memory:{},system:{},gpus:{devices:[gpu,aspeed]}}
const snapshot={ecc_uncorrected_volatile:null,ecc_uncorrected_aggregate:null,remap_failure:null,
  pcie_gen:null,pcie_width:null,pcie_gen_max:null,pcie_width_max:null}
function report(runId,serial,level=2) {
  return {schema:'aidc-burnin-report/v1',node_uuid:nodeUuid,run_id:runId,seq:4,checkpoint:'completed',generated_at:observed,level,
    image:{name:'synthetic',version:'1'},driver:{version:'synthetic',open_module:true,license:null,cuda_version:null},
    gpus:[{index:0,pci_bus_id:'00000000:AB:00.0',name:'NVIDIA GeForce RTX 5090',serial,ecc_mode:'unsupported',
      mig_mode:'unsupported',baseline:snapshot,after:level===0?null:snapshot}],
    xid:{baseline:[],after:[]},diag:{results:[],exit_code:level===0?null:0},
    timings:{booted_at:captured,diag_started_at:null,diag_finished_at:null}}
}

test('completed Level 0 report matches NVIDIA model and normalized BDF, leaving ASPEED unchanged',()=>{
  const details=gpuDetailsWithBurnin(inventory,nodeUuid,[{jobId:'manual',inventoryAt:captured,level:0}],
    ()=>({runId:'manual-run',report:report('manual-run','SYN-GPU',0)}))
  assert.equal(details[0].serial,'SYN-GPU')
  assert.equal(details[0].serialSource,'burnin')
  assert.equal(details[0].serialObservedAt,'2026-11-06T02:30:00.000Z')
  assert.deepEqual(details[1],gpuDetail(aspeed))
  assert.equal(gpuDetail(gpu).serial,null)
})

test('stale or unbound reports and mismatched GPU sets never fill serials',()=>{
  const valid=report('run','SYN-GPU')
  const variants=[
    {baseline:'2026-11-05T02:00:00Z'},{baseline:null},
    {data:{generated_at:'2026-11-05T02:30:00Z'}},{data:{generated_at:'invalid'}},
    {data:{checkpoint:'baseline'}},{data:{checkpoint:'failed'}},
    {data:{node_uuid:'other-node'}},{data:{run_id:'other-run'}},
    {data:{gpus:[{...valid.gpus[0],name:'NVIDIA GeForce RTX 4090'}]}},
    {data:{gpus:[{...valid.gpus[0],pci_bus_id:'0001:ab:00.0'}]}},
    {data:{gpus:[...valid.gpus,{...valid.gpus[0],index:1}]}},
    {devices:[gpu,{...gpu,pci_bdf:'0000:ac:00.0'}],data:{gpus:[...valid.gpus,{...valid.gpus[0],index:1}]}},
    {data:{gpus:[{...valid.gpus[0],serial:'[N/A]'}]}}
  ]
  for(const {baseline=captured,data,devices=inventory.gpus.devices} of variants) {
    const current={...inventory,gpus:{devices}}
    const details=gpuDetailsWithBurnin(current,nodeUuid,[{jobId:'job',inventoryAt:baseline,level:2}],
      ()=>({runId:'run',report:{...valid,...data}}))
    assert.equal(details[0].serial,null,JSON.stringify({baseline,data,devices}))
  }
})

test('a newer run without serials does not mask an earlier run that had them, nor count as the previous run',()=>{
  const runs={newer:report('run-newer',null),older:report('run-older','SYN-OLD'),oldest:report('run-oldest','SYN-OLDEST')}
  const summaries=[{jobId:'newer',inventoryAt:captured,level:2},{jobId:'older',inventoryAt:captured,level:2},{jobId:'oldest',inventoryAt:captured,level:2}]
  const details=gpuDetailsWithBurnin(inventory,nodeUuid,summaries,jobId=>({runId:'run-'+jobId,report:runs[jobId]}))
  assert.equal(details[0].serial,'SYN-OLD')
  assert.equal(details[0].serialSource,'burnin')
  assert.equal(details[0].serialChanged,true)
})

test('state preserves IPA serial, flags discrepancy and prior-run change, and projects only safe report fields',t=>{
  const store=new Store(':memory:')
  const controller=new Controller({store,profile:{nodeUuid,nodeName:'syn'},bridge:{close(){}},machine:{id:nodeUuid,gpus:[],disks:[]}})
  t.after(()=>{controller.shutdown();store.close()})
  const current={report:{...inventory,gpus:{devices:[{...gpu,serial:'SYN-IPA'},aspeed]}}}
  store.set('inventory',current)
  const skipped=[{test:'pcie',gpu_index:0}]
  const newer={jobId:'new',level:2,inventoryAt:'2026-11-06T02:05:00Z',skipped}
  store.set('burninLatest',newer)
  store.set('burninHistory',[newer,{...newer,jobId:'same-run'},{...newer,jobId:'invalid'},{...newer,jobId:'old',inventoryAt:captured}])
  for(const [id,runId,serial] of [['new','run-2','SYN-NEW'],['same-run','run-2','SYN-NEW'],['invalid','run-invalid','SYN-INVALID'],['old','run-1','SYN-OLD']]) {
    const raw=report(runId,serial)
    if(id==='invalid')raw.checkpoint='failed'
    raw.diag.raw='SYN-RAW-SECRET'
    raw.token='SYN-TOKEN-SECRET'
    raw.diag.results=[{test:'pcie',gpu_index:0,status:'not_supported',info:'SYN-INFO-SECRET'}]
    store.set('burninReport:'+id,raw)
    store.set('burninRun:'+id,runId)
  }
  const state=controller.state(), detail=state.machine.gpuDetails[0]
  assert.equal(detail.serial,'SYN-IPA')
  assert.equal(detail.serialSource,'ipa')
  assert.equal(detail.burninSerial,'SYN-NEW')
  assert.equal(detail.serialMismatch,true)
  assert.equal(detail.serialChanged,true)
  assert.deepEqual(state.assets[0].machine.gpuDetails,state.machine.gpuDetails)
  assert.deepEqual(state.burnin.latest.skipped,[{...skipped[0],reason:'not_supported'}])
  assert.deepEqual(store.get('burninLatest'),newer)
  assert.deepEqual(store.get('inventory'),current)
  assert.doesNotMatch(JSON.stringify(state),/SYN-(?:RAW|TOKEN|INFO)-SECRET/)
  store.set('burninLatest',{...newer,jobId:'invalid'})
  assert.equal(controller.state().machine.gpuDetails[0].burninSerial,'SYN-NEW')
})
