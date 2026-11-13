// Display enrichment only: never changes inventory bytes, disk approvals or
// whether GPU drivers/workloads have been validated. Numeric IDs remain intact.
import {readFileSync} from 'node:fs'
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
  const serial=label(device.nvidia?.serial)||label(device.serial)
  const unavailable=value=>!value||/^(?:n\/?a|\[n\/?a\]|unknown|not supported|none)$/i.test(value)
  return {model:gpuModel(device),pciBdf:/^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(device.pci_bdf??'')?device.pci_bdf:null,
    serial:unavailable(serial)?null:serial,uuid:label(device.nvidia?.uuid)||null}
}
export function managementAddress(profile) {
  try {
    const url=new URL(profile.bmcAddress||profile.bmcUrl)
    if(url.protocol!=='https:'||url.username||url.password)return null
    return url.origin
  } catch {return null}
}
