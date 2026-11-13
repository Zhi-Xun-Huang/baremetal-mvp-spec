// Display enrichment only: never changes inventory bytes, disk approvals or
// whether GPU drivers/workloads have been validated. Numeric IDs remain intact.
import {readFileSync} from 'node:fs'
import {validateBurninReport} from './burnin_schema.mjs'
// Public PCI ID repository snapshot and source/hash receipt live beside this
// module. No online lookup or fixed list of GPU products at request time.
const vendors=new Map(),devices=new Map(),subsystems=new Map()
let vendor=null,device=null
for(const line of readFileSync(new URL('./data/pci.ids',import.meta.url),'utf8').split('\n')) {
  let match
  if((match=/^([0-9a-f]{4})  (.+)$/.exec(line))){vendor=match[1];device=null;vendors.set(vendor,match[2])}
  else if((match=/^\t([0-9a-f]{4})  (.+)$/.exec(line))&&vendor){device=match[1];devices.set(vendor+':'+device,match[2])}
  else if((match=/^\t\t([0-9a-f]{4}) ([0-9a-f]{4})  (.+)$/.exec(line))&&vendor&&device)subsystems.set(vendor+':'+device+':'+match[1]+':'+match[2],match[3])
  else if(line && !line.startsWith('#')&&!line.startsWith('\t')){vendor=null;device=null}
}
const hex=value=>typeof value==='string'&&/^(?:0x)?[0-9a-f]{4}$/i.test(value)?value.toLowerCase().replace(/^0x/,''):null
const label=value=>typeof value==='string'&&value.trim()&&!/[\x00-\x1f\x7f]/.test(value)?value.trim().slice(0,200):null
export function gpuModel(device) {
  const observed=label(device.nvidia?.model_name)||label(device.model_name)
  if(observed)return observed
  const vendor=hex(device.vendor_id),id=hex(device.device_id)
  const pciName=devices.get(vendor+':'+id)
  if(pciName){
    const sub=subsystems.get([vendor,id,hex(device.subsystem_vendor_id),hex(device.subsystem_device_id)].join(':'))
    const name=sub||pciName
    // pci.ids commonly carries chip codename followed by a marketing name.
    const marketing=name.match(/\[([^\]]+)\]/)?.[1]||name
    const manufacturer=vendor==='10de'?'NVIDIA':vendors.get(vendor)
    return `${manufacturer?manufacturer+' ':''}${marketing}`
  }
  const manufacturer=label(device.vendor_name)||(vendor==='10de'?'NVIDIA':vendor==='1002'?'AMD':vendor==='8086'?'Intel':null)
  return `${manufacturer?manufacturer+' GPU':'GPU 型號未識別'}（${vendor??'????'}:${id??'????'}）`
}
export function gpuDescription(device) {
  const bdf=typeof device.pci_bdf==='string'&&/^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(device.pci_bdf)?device.pci_bdf:null
  return gpuModel(device)+(bdf?` · PCI ${bdf}`:'')
}
export function gpuDetail(device) {
  const serial=observedSerial(device.nvidia?.serial)||observedSerial(device.serial)
  return {model:gpuModel(device),pciBdf:/^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(device.pci_bdf??'')?device.pci_bdf:null,
    serial,serialSource:serial&&hex(device.vendor_id)==='10de'?'ipa':null,uuid:label(device.nvidia?.uuid)||null}
}

function observedSerial(value) {
  const serial=label(value)
  return serial&&!/^(?:n\/?a|\[n\/?a\]|unknown|not supported|none)$/i.test(serial)?serial:null
}

function canonicalBdf(value) {
  const match=/^([0-9a-f]{4,8}):([0-9a-f]{2}:[0-9a-f]{2}\.[0-7])$/i.exec(value??'')
  if(!match)return null
  const domain=Number.parseInt(match[1],16).toString(16).padStart(4,'0')
  return `${domain}:${match[2].toLowerCase()}`
}

function canonicalModel(value) {
  // lspci may wrap the marketing name in brackets after the chip codename.
  const model=label(value)?.replace(/\s*\[[0-9a-f]{4}:[0-9a-f]{4}\]$/i,'')
  if(!model)return null
  const marketing=model.match(/\[([^\]]+)\]/)?.[1]??model
  return marketing.toLowerCase().replace(/^nvidia(?: corporation)?\s+/,'').trim().replace(/\s+/g,' ')
}

export function gpuDetailsWithBurnin(inventory, nodeUuid, summaries, savedRun) {
  const devices=inventory.gpus?.devices??[]
  const details=devices.map(gpuDetail)
  const captured=Date.parse(inventory.captured_at)
  if(inventory.node_uuid!==nodeUuid||!Number.isFinite(captured))return details

  const nvidia=new Map()
  for(const [index,device] of devices.entries()) {
    if(hex(device.vendor_id)!=='10de')continue
    const address=canonicalBdf(device.pci_bdf)
    if(!address||nvidia.has(address))return details
    nvidia.set(address,{index,model:canonicalModel(details[index].model)})
  }
  if(!nvidia.size)return details

  const trusted=[]
  const seenRuns=new Set()
  for(const summary of summaries) {
    const baseline=Date.parse(summary.inventoryAt)
    if(!Number.isFinite(baseline)||baseline<captured)continue
    const {report,runId}=savedRun(summary.jobId)
    if(!runId||seenRuns.has(runId)||report?.checkpoint!=='completed'||report.node_uuid!==nodeUuid||
        report.run_id!==runId||report.level!==summary.level||validateBurninReport(report))continue
    const observedAt=Date.parse(report.generated_at)
    if(!Number.isFinite(observedAt)||observedAt<baseline||report.gpus.length!==nvidia.size)continue

    const serials=new Map()
    for(const gpu of report.gpus) {
      const address=canonicalBdf(gpu.pci_bus_id)
      const expected=nvidia.get(address)
      const serial=observedSerial(gpu.serial)
      // A run only counts when every NVIDIA GPU reported a usable serial, so a
      // run without serials never masks an earlier one that had them.
      if(!serial||!expected?.model||expected.model!==canonicalModel(gpu.name)||serials.has(address))break
      serials.set(address,serial)
    }
    if(serials.size!==nvidia.size)continue
    trusted.push({serials,observedAt:new Date(observedAt).toISOString()})
    seenRuns.add(runId)
    if(trusted.length===2)break
  }

  const [latest,previous]=trusted
  if(!latest)return details
  for(const [address,{index}] of nvidia) {
    const serial=latest.serials.get(address)
    if(!serial)continue
    const detail=details[index]
    const previousSerial=previous?.serials.get(address)
    details[index]={...detail,serial:detail.serial??serial,serialSource:detail.serialSource??'burnin',
      serialObservedAt:detail.serial?inventory.captured_at:latest.observedAt,
      burninSerial:serial,burninSerialObservedAt:latest.observedAt,
      serialMismatch:Boolean(detail.serial&&detail.serial!==serial),serialChanged:Boolean(previousSerial&&previousSerial!==serial)}
  }
  return details
}
export function managementAddress(profile) {
  try {
    const url=new URL(profile.bmcAddress||profile.bmcUrl)
    if(url.protocol!=='https:'||url.username||url.password)return null
    return url.origin
  } catch {return null}
}
