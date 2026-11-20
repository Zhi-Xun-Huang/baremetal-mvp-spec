import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,openSync,writeFileSync,fsyncSync,closeSync,readFileSync,lstatSync,unlinkSync} from 'node:fs'
import {resolve} from 'node:path'
import {checkCloudConfig} from './cloudconfig.mjs'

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
// Network values the generated draft fills in; override per site in the service environment.
export function configDriveDefaults(env=process.env) {
  return {netmask:env.AIDC_CONFIGDRIVE_NETMASK||'255.255.255.0',gateway:env.AIDC_CONFIGDRIVE_GATEWAY||'192.168.2.254',
    dns:(env.AIDC_CONFIGDRIVE_DNS||'192.168.2.26').split(',').map(s=>s.trim()).filter(Boolean),mtu:Number(env.AIDC_CONFIGDRIVE_MTU)||1500}
}
const UNFILLED_USER='name: ""'
// First draft for a node without a saved ConfigDrive: hostname, IP, MAC, gateway and DNS
// are filled; the login user, keys and password hash stay blank for the operator.
export function defaultConfigDrive(profile,defaults=configDriveDefaults()) {
  const userData=['#cloud-config',
    'hostname: '+profile.nodeName,
    'prefer_fqdn_over_hostname: false',
    'preserve_hostname: false',
    'manage_etc_hosts: true',
    'users:',
    '  - default',
    '  # 自訂登入帳號：填 name，並提供 ssh_authorized_keys 或密碼雜湊；只用預設使用者（如 ubuntu）＋meta_data.public_keys 時，刪除這整段。',
    '  - '+UNFILLED_USER,
    '    groups: [sudo]',
    '    shell: /bin/bash',
    '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
    '    ssh_authorized_keys: []        # 例："ssh-ed25519 AAAA... user@host"',
    '    lock_passwd: true              # 要用密碼登入時改為 false 並填 passwd',
    '    passwd: ""                     # 用 openssl passwd -6 產生的 $6$ 雜湊，不要填明碼',
    'disable_root: true',
    'ssh_pwauth: false',''].join('\n')
  return JSON.stringify({
    meta_data:{uuid:profile.nodeUuid,name:profile.nodeName,hostname:profile.nodeName,public_keys:{}},
    network_data:{
      links:[{id:'provisioning',type:'phy',ethernet_mac_address:profile.mac,mtu:defaults.mtu}],
      networks:[{id:'provisioning_ipv4',type:'ipv4',link:'provisioning',ip_address:profile.ip,netmask:defaults.netmask,
        routes:defaults.gateway?[{network:'0.0.0.0',netmask:'0.0.0.0',gateway:defaults.gateway}]:[]}],
      services:defaults.dns.map(address=>({type:'dns',address}))},
    user_data:userData},null,2)
}
export function saveConfigDriveVersion(folder,text,nodeUuid) {
  const checked=validateConfigDrive(text,nodeUuid),id=randomUUID(),directory=resolve(folder,'configdrives')
  if(JSON.parse(text).user_data?.includes(UNFILLED_USER)) throw new Error('預設 ConfigDrive 的登入帳號仍是空白；請填寫 name（與公鑰或密碼雜湊），或刪除該使用者區塊後再儲存')
  const lint=checkCloudConfig(JSON.parse(text).user_data)
  if(lint.errors.length) throw new Error(lint.errors.join('；')+'；未儲存')
  mkdirSync(directory,{recursive:true,mode:0o700})
  if(lstatSync(directory).isSymbolicLink()) throw new Error('ConfigDrive 儲存目錄不符')
  const fd=openSync(resolve(directory,id+'.json'),'wx',0o600)
  try {writeFileSync(fd,text,'utf8');fsyncSync(fd)} finally {closeSync(fd)}
  return {id,sha256:checked.sha256,sizeBytes:checked.sizeBytes,savedAt:new Date().toISOString()}
}
// Removes one saved version file; the id is a UUID, so the path cannot leave the folder.
export function deleteConfigDriveVersion(folder,id) {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(id))) throw new Error('ConfigDrive 版本識別碼不符')
  const directory=resolve(folder,'configdrives'),path=resolve(directory,id+'.json')
  if(lstatSync(directory).isSymbolicLink()) throw new Error('ConfigDrive 儲存目錄不符')
  try { if(!lstatSync(path).isFile()) throw new Error('ConfigDrive 版本檔案不符'); unlinkSync(path) }
  catch(error) { if(error?.code!=='ENOENT') throw error }
}
export function readConfigDriveVersion(folder,version,nodeUuid) {
  if(!version||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(version.id)) throw new Error('ConfigDrive 版本識別碼不符')
  const path=resolve(folder,'configdrives',version.id+'.json'),info=lstatSync(path)
  if(lstatSync(resolve(folder,'configdrives')).isSymbolicLink()||!info.isFile()||info.isSymbolicLink()||info.size>configDriveLimit) throw new Error('ConfigDrive 版本檔案不符')
  const checked=validateConfigDrive(readFileSync(path,'utf8'),nodeUuid)
  if(checked.sha256!==version.sha256) throw new Error('ConfigDrive 版本內容已變更，停止部署')
  return checked.text
}
