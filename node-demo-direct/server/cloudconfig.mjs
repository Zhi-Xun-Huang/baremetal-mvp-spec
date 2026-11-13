// Static check of ConfigDrive user_data before it is saved. cloud-init silently drops a
// cloud-config that does not parse as YAML (only meta_data/network_data then apply), so
// syntax errors and users with no way to log in are refused here; this is a lint, not a
// full cloud-init schema validation. Shared by the server (save) and the UI (live check).
import {parseDocument,isMap,isSeq} from 'yaml'

const login=user=>{
  const keys=user.get?.('ssh_authorized_keys')
  const hasKeys=isSeq(keys)?keys.items.length>0:typeof keys==='string'?keys.trim()!=='':false
  const hash=user.get?.('hashed_passwd')??user.get?.('passwd')
  return {hasKeys,hash:typeof hash==='string'?hash:'',locked:user.get?.('lock_passwd')!==false}
}

export function checkCloudConfig(text) {
  const errors=[],warnings=[]
  if(typeof text!=='string'||text.trim()==='')return {errors,warnings}
  if(text.startsWith('#!'))return {errors,warnings}  // shell script user_data: not YAML
  if(!/^#cloud-config[ \t]*(\r?\n|$)/.test(text)) {
    errors.push('user_data 第一行必須是 #cloud-config（或以 #! 開頭的腳本）')
    return {errors,warnings}
  }
  const doc=parseDocument(text,{uniqueKeys:true})
  if(doc.errors.length) {
    for(const e of doc.errors.slice(0,3)) {
      const at=e.linePos?.[0]
      const line=at?text.split(/\r?\n/)[at.line-1]?.trim()??'':''
      // Never echo a password hash back in an error message.
      const shown=line.replace(/\$[0-9a-z]+\$\S*/gi,'<hash>').slice(0,80)
      errors.push(`user_data 不是有效的 YAML${at?`（第 ${at.line} 行第 ${at.col} 欄${shown?`：${shown}`:''}）`:''}；常見原因是冒號後少了空格，例如 passwd: "$6$..."。cloud-init 會整份忽略無效的 user_data。`)
    }
    return {errors,warnings}
  }
  const root=doc.contents
  if(root!=null&&!isMap(root)) {errors.push('user_data 的 cloud-config 必須是 key: value 的設定');return {errors,warnings}}
  const users=root?.get?.('users')
  if(users!=null&&!isSeq(users))errors.push('users 必須是清單（每項以 "- " 開頭）')
  const pwauth=root?.get?.('ssh_pwauth')
  for(const user of isSeq(users)?users.items:[]) {
    if(!isMap(user))continue  // "- default" and other plain entries
    const name=user.get('name')
    if(typeof name!=='string'||!name.trim()){errors.push('users 中有帳號沒有填 name');continue}
    const {hasKeys,hash,locked}=login(user)
    if(hash&&!/^\$(1|5|6|y|2[aby])\$/.test(hash))errors.push(`帳號 ${name} 的密碼必須是雜湊（openssl passwd -6 產生，$6$ 開頭），不要填明碼`)
    if(!hasKeys&&(locked||!hash))errors.push(`帳號 ${name} 沒有可用的登入方式：請填 ssh_authorized_keys，或填密碼雜湊並把 lock_passwd 改為 false`)
    else if(hash&&locked)warnings.push(`帳號 ${name} 的 lock_passwd 是 true，密碼不會生效`)
    if(!hasKeys&&hash&&!locked&&pwauth===false)warnings.push(`帳號 ${name} 只有密碼，但 ssh_pwauth 是 false：只能從主控台／KVM 登入，SSH 不接受密碼`)
  }
  return {errors,warnings}
}
