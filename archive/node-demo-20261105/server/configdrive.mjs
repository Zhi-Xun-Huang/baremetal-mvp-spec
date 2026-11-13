import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,openSync,writeFileSync,fsyncSync,closeSync,readFileSync,lstatSync} from 'node:fs'
import {resolve} from 'node:path'

export const configDriveLimit=256*1024
export function validateConfigDrive(text,nodeUuid) {
  if(typeof text!=='string'||Buffer.byteLength(text)>configDriveLimit) throw new Error('ConfigDrive 超過 256 KiB 或格式不符')
  let value
  try {value=JSON.parse(text)} catch {throw new Error('ConfigDrive 必須是有效 JSON；未儲存')}
  if(!value || typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['meta_data','user_data','network_data'].includes(k))
    || !value.meta_data || typeof value.meta_data!=='object'||Array.isArray(value.meta_data)||value.meta_data.uuid!==nodeUuid
    || (value.user_data!==undefined && typeof value.user_data!=='string')
    || (value.network_data!==undefined && (!value.network_data||typeof value.network_data!=='object'||Array.isArray(value.network_data)))) throw new Error('ConfigDrive 欄位不符；meta_data.uuid 必須保持為目前節點')
  return {text,sha256:createHash('sha256').update(text).digest('hex'),sizeBytes:Buffer.byteLength(text)}
}
export function saveConfigDriveVersion(folder,text,nodeUuid) {
  const checked=validateConfigDrive(text,nodeUuid),id=randomUUID(),directory=resolve(folder,'configdrives')
  mkdirSync(directory,{recursive:true,mode:0o700})
  if(lstatSync(directory).isSymbolicLink()) throw new Error('ConfigDrive 儲存目錄不符')
  const fd=openSync(resolve(directory,id+'.json'),'wx',0o600)
  try {writeFileSync(fd,text,'utf8');fsyncSync(fd)} finally {closeSync(fd)}
  return {id,sha256:checked.sha256,sizeBytes:checked.sizeBytes,savedAt:new Date().toISOString()}
}
export function readConfigDriveVersion(folder,version,nodeUuid) {
  if(!version||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(version.id)) throw new Error('ConfigDrive 版本識別碼不符')
  const path=resolve(folder,'configdrives',version.id+'.json'),info=lstatSync(path)
  if(lstatSync(resolve(folder,'configdrives')).isSymbolicLink()||!info.isFile()||info.isSymbolicLink()||info.size>configDriveLimit) throw new Error('ConfigDrive 版本檔案不符')
  const checked=validateConfigDrive(readFileSync(path,'utf8'),nodeUuid)
  if(checked.sha256!==version.sha256) throw new Error('ConfigDrive 版本內容已變更，停止部署')
  return checked.text
}
