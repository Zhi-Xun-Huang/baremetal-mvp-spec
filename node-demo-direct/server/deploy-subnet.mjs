import { networkInterfaces } from 'node:os'
import { isIPv4 } from 'node:net'
import { configDriveDefaults } from './configdrive.mjs'

const issue = (code,message) => ({code,message})
const busy = issue('NETWORK_WORK_IN_PROGRESS','有未結束或待核對的工作，請稍後修改')
const uncertain = issue('SYSTEM_PORT_PIN_UNCERTAIN','系統 port 固定結果需核對，請重新讀取子網')
const outsideAck = issue('OUTSIDE_RANGE_ACK_REQUIRED','請確認保留位於新分配範圍外的已使用位址')
function auditSettings(settings, result) {
  const outsideRangeIps = result.warnings?.find(warning=>warning.code==='USED_IP_OUTSIDE_RANGE')?.ips
  return JSON.stringify(result.systemIps || outsideRangeIps?.length ? {...settings,
    ...(result.systemIps ? {systemIps:result.systemIps} : {}),
    ...(outsideRangeIps?.length ? {outsideRangeIps} : {}),
  } : settings??null)
}
function auditResult(result) {
  if (result.ok) return 'verified'
  return result.errors.map(({code,message})=>{
    const status=/HTTP (\d{3})/.exec(message)?.[1]
    return status?code+':'+status:code
  }).join(',')
}
const empty = () => ({ok:false,errors:[],warnings:[],before:[],after:[],usage:{poolSize:0,used:0,free:0}})
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(x)
const failure = err => ({ok:false,errors:[err],warnings:[]})
const configKey = id => 'deploySubnetConfigDrive:'+id
const observedKey = id => 'deploySubnetObserved:'+id
const cidrKey = id => 'deploySubnetCidr:'+id
function ipv4Int(ip) {
  if (!isIPv4(ip)) return null
  const p=ip.split('.').map(Number)
  return (((p[0]<<24)|(p[1]<<16)|(p[2]<<8)|p[3])>>>0)
}
function ipInCidr(ip, cidr) {
  if (typeof cidr!=='string') return true
  const [net,bits]=cidr.split('/'), prefix=Number(bits), addr=ipv4Int(ip), base=ipv4Int(net)
  if (addr===null || base===null || !Number.isInteger(prefix) || prefix<0 || prefix>32) return true
  const mask=prefix===0?0:((0xffffffff<<(32-prefix))>>>0)
  return (addr&mask)===(base&mask)
}
// Every stored value becomes the gateway/DNS/netmask of later ConfigDrives (review T140).
const validNetwork = n => !!n && (n.gateway===null || isIPv4(n.gateway)) && Array.isArray(n.dns) &&
  n.dns.length<=3 && n.dns.every(isIPv4) && isIPv4(n.netmask)

function managementHost(profile) {
  const raw=profile.bmcAddress || profile.bmcUrl
  if (!raw) return ''
  return new URL(raw.includes('://')?raw:'https://'+raw).hostname
}

export class DeploySubnet {
  constructor(fleet) {
    this.fleet=fleet
    this.db=fleet.store.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS deploy_subnet_audit (
      id INTEGER PRIMARY KEY, who TEXT NOT NULL, at TEXT NOT NULL, subnet_id TEXT NOT NULL,
      before_pools TEXT, after_pools TEXT, result TEXT NOT NULL)`)
    const columns=this.db.prepare('PRAGMA table_info(deploy_subnet_audit)').all().map(c=>c.name)
    for (const name of ['before_settings','after_settings','port_id','expected_ip']) {
      if (!columns.includes(name)) this.db.exec('ALTER TABLE deploy_subnet_audit ADD COLUMN '+name+' TEXT')
    }
    this.primarySubnetId=fleet.legacy.profile.subnet
    this.networkKey=configKey(this.primarySubnetId)
  }
  // ConfigDrive network for one subnet: a verified write wins; a secondary subnet
  // otherwise follows its last Neutron read; the primary keeps the environment default.
  defaultsFor(subnetId=this.primarySubnetId) {
    const id=subnetId ?? this.primarySubnetId
    const saved=this.fleet.store.get(configKey(id))
    if (saved) return {...configDriveDefaults(),...saved,source:'database'}
    const observed=id!==this.primarySubnetId && this.fleet.store.get(observedKey(id))
    if (observed) return {...configDriveDefaults(),...observed,source:'database'}
    return {...configDriveDefaults(),source:'environment'}
  }
  defaults() { return this.defaultsFor(this.primarySubnetId) }
  // The primary subnet, or a subnet this Demo has read or created on the provisioning network.
  knownSubnet(subnetId) {
    return subnetId===this.primarySubnetId ||
      (uuid(subnetId) && !!(this.fleet.store.get(configKey(subnetId)) || this.fleet.store.get(observedKey(subnetId))))
  }
  ipInKnownSubnet(subnetId, ip) {
    const id=(subnetId ?? this.primarySubnetId)?.toLowerCase?.()
    if (!id || !isIPv4(ip)) return true
    return ipInCidr(ip, this.fleet.store.get(cidrKey(id)))
  }
  // Optional subnetId in a request: absent selects the primary subnet; otherwise a UUID.
  target(subnetId) {
    if (subnetId===undefined) return this.primarySubnetId
    if (!uuid(subnetId)) throw new TypeError('subnetId')
    return subnetId.toLowerCase()
  }
  async invoke(action, body={}) {
    if (action==='read') {
      if (Object.keys(body).some(k=>k!=='subnetId')) throw new TypeError('read')
      body=body.subnetId===undefined?{}:{subnetId:this.target(body.subnetId)}
    }
    const machines=[...this.fleet.controllers.values()].map(({profile:p})=>({
      nodeUuid:p.nodeUuid,nodeName:p.nodeName,deployIp:p.ip,subnetId:p.subnet,bmcAddress:managementHost(p),mac:p.mac
    }))
    const hostAddresses=Object.values(networkInterfaces()).flat().filter(n=>n?.family==='IPv4').map(n=>n.address)
    const reply=await this.fleet.legacy.bridge.invoke('deploy-subnet-'+action,{...body,machines,hostAddresses})
    if (!reply?.ok) throw new Error('部署子網無法讀取')
    if (action!=='read') return reply.result
    const {netmask,...view}=reply.view
    for (const s of view.subnets ?? []) {
      const observed={gateway:s.gatewayIp,dns:s.dnsNameservers,netmask:s.netmask}
      if (uuid(s.id) && validNetwork(observed)) {
        const sid=s.id.toLowerCase()
        this.fleet.store.set(observedKey(sid),observed)
        if (typeof s.cidr==='string' && s.cidr.includes('/')) this.fleet.store.set(cidrKey(sid),s.cidr)
      }
    }
    const {mtu,source,...rest}=this.defaultsFor(view.subnet?.id ? view.subnet.id.toLowerCase() : this.primarySubnetId)
    const configDrive={...rest,source}
    const drift=configDrive.netmask!==netmask || configDrive.gateway!==view.subnet.gatewayIp ||
      JSON.stringify(configDrive.dns)!==JSON.stringify(view.subnet.dnsNameservers)
    const ports=this.blocked()?view.ports.map(p=>({...p,deletable:false,deleteBlockReason:p.deleteBlockReason??busy.message})):view.ports
    return {...view,ports,configDrive,warnings:drift?[issue('CONFIGDRIVE_NETWORK_MISMATCH','ConfigDrive 網路設定與部署子網不一致')]:[]}
  }
  blocked() {
    const db=this.fleet.batchStore?.db ?? this.db
    const exists=name=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
    if (exists('batch_runs') && db.prepare("SELECT 1 FROM batch_runs WHERE status NOT IN ('completed','partial','cancelled','closed_unresolved') LIMIT 1").get()) return true
    if (exists('batch_auto_chains') && db.prepare("SELECT 1 FROM batch_auto_chains WHERE phase='running' LIMIT 1").get()) return true
    return this.fleet.administrativePending() || this.fleet.executingNodes.size ||
      [...this.fleet.controllers.values()].some(c=>c.store.unresolved())
  }
  async check(body,who,write,pin=false) {
    let result=empty(), audit, claimed=false, submitted=false
    const reject=error=>({...result,ok:false,errors:[...result.errors,error]})
    // Optional subnetId selects a secondary subnet; absent keeps the primary one.
    const targetSubnetId=body.subnetId===undefined?this.primarySubnetId:uuid(body.subnetId)?body.subnetId.toLowerCase():null
    if (body.subnetId!==undefined && targetSubnetId) body={...body,subnetId:targetSubnetId}
    try {
      if (write) {
        audit=this.db.prepare(`INSERT INTO deploy_subnet_audit(who,at,subnet_id,result)
          VALUES(?,?,?,'checking')`).run(who,new Date().toISOString(),targetSubnetId ?? 'invalid').lastInsertRowid
      }
      const settings=['name','pools','gatewayIp','dnsNameservers']
      const keys=['subnetId','expectedPoolsDigest','confirmed','acknowledgeOutsideRange',...(pin?[]:settings)]
      if (Object.keys(body).some(k=>!keys.includes(k)) ||
          !targetSubnetId || (pin && !uuid(body.subnetId)) ||
          (Object.hasOwn(body,'name') && typeof body.name!=='string') ||
          (!pin && !settings.some(k=>Object.hasOwn(body,k))) || typeof body.expectedPoolsDigest!=='string' ||
          (write && body.confirmed!==true)) {
        result=reject(issue('INVALID_REQUEST','請核對分配範圍、版本與確認欄位'))
      } else {
        result=await this.invoke(pin?'pin-preview':'preview',body)
        if (this.blocked()) result=reject(busy)
        if (write && !this.fleet.hardwareEnabled) result=reject(issue('WRITES_DISABLED','請先啟用操作服務'))
        if (write && result.ok && result.requiresOutsideAck && body.acknowledgeOutsideRange!==true) result=reject(outsideAck)
        if (write && result.ok) {
          this.fleet.claimed=true
          claimed=true
          this.db.prepare("UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,before_settings=?,after_settings=?,result='pending_readback' WHERE id=?")
            .run(JSON.stringify(result.before),JSON.stringify(result.after),JSON.stringify(result.beforeSettings??null),auditSettings(result.afterSettings,result),audit)
          submitted=true
          const written=await this.invoke(pin?'pin':'update',body)
          if (typeof written?.ok!=='boolean' || !Array.isArray(written.errors)) throw Error('Missing write result')
          result={...result,...written}
          if (result.ok && !result.unchanged) {
            const network=result.verifiedNetwork
            // This value becomes the default gateway/DNS of every later ConfigDrive (review T140).
            if (!validNetwork(network)) throw Error('Missing readback')
            this.fleet.store.set(configKey(targetSubnetId),network)
            delete result.verifiedNetwork
          }
        }
      }
    } catch {
      result=reject(submitted?uncertain:issue('SUBNET_READ_FAILED','無法讀取部署子網'))
    } finally {
      if (claimed) this.fleet.claimed=false
      if (audit) this.db.prepare('UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,before_settings=?,after_settings=?,result=? WHERE id=?')
        .run(JSON.stringify(result.before),JSON.stringify(result.after),JSON.stringify(result.beforeSettings??null),auditSettings(result.afterSettings,result),
          // Keep the HTTP status Neutron returned in the audit.
          auditResult(result),audit)
    }
    if (('name' in body || 'gatewayIp' in body || 'dnsNameservers' in body) && result.beforeSettings) {
      return {...result,before:{pools:result.before,...result.beforeSettings},after:{pools:result.after,...result.afterSettings}}
    }
    return result
  }
  async deletePort(portId,body,who) {
    const ip=body.expectedIp
    const targetSubnetId=body.subnetId===undefined?this.primarySubnetId:uuid(body.subnetId)?body.subnetId.toLowerCase():null
    const audit=this.db.prepare("INSERT INTO deploy_subnet_audit(who,at,subnet_id,port_id,expected_ip,result) VALUES(?,?,?,?,?,'checking')")
      .run(who,new Date().toISOString(),targetSubnetId ?? 'invalid',portId,isIPv4(ip)?ip:null).lastInsertRowid
    let result,claimed=false
    try {
      if (Object.keys(body).some(k=>!['expectedIp','subnetId','confirmed'].includes(k)) || !isIPv4(ip) || !targetSubnetId || body.confirmed!==true)
        result=failure(issue('INVALID_REQUEST','請核對固定 IP 並確認刪除'))
      else if (this.blocked()) result=failure(busy)
      else if (!this.fleet.hardwareEnabled) result=failure(issue('WRITES_DISABLED','請先啟用操作服務'))
      else {
        this.fleet.claimed=true
        claimed=true
        this.db.prepare("UPDATE deploy_subnet_audit SET result='pending_delete' WHERE id=?").run(audit)
        result=await this.invoke('delete',{portId,expectedIp:ip,...(body.subnetId===undefined?{}:{subnetId:targetSubnetId}),confirmed:true})
      }
    } catch {
      result=failure(issue('PORT_DELETE_UNCERTAIN','刪除結果需核對，請重新讀取 port'))
    } finally {
      if (claimed) this.fleet.claimed=false
      this.db.prepare('UPDATE deploy_subnet_audit SET result=? WHERE id=?').run(auditResult(result),audit)
    }
    return result
  }
  // New secondary IPv4 subnet on the same provisioning network (T162 create-preview / create).
  async createSubnet(body,who,write) {
    let result={...empty(),subnet:undefined}, audit, claimed=false, submitted=false
    const reject=error=>({...result,ok:false,errors:[...(result.errors??[]),error]})
    const keys=['name','cidr','pools','gatewayIp','dnsNameservers','confirmed','acknowledgeOutsideRange']
    try {
      if (write) {
        audit=this.db.prepare("INSERT INTO deploy_subnet_audit(who,at,subnet_id,result) VALUES(?,?,'creating','checking')")
          .run(who,new Date().toISOString()).lastInsertRowid
      }
      if (!body || Object.keys(body).some(k=>!keys.includes(k)) || typeof body.name!=='string' || typeof body.cidr!=='string' ||
          !Array.isArray(body.pools) || (write && body.confirmed!==true)) {
        result=reject(issue('INVALID_REQUEST','請核對子網名稱、CIDR、分配範圍與確認欄位'))
      } else {
        const {confirmed:_,...request}=body
        result=await this.invoke('create-preview',request)
        if (this.blocked()) result=reject(busy)
        if (write && !this.fleet.hardwareEnabled) result=reject(issue('WRITES_DISABLED','請先啟用操作服務'))
        if (write && result.ok && result.requiresOutsideAck && body.acknowledgeOutsideRange!==true) result=reject(outsideAck)
        if (write && result.ok) {
          this.fleet.claimed=true
          claimed=true
          this.db.prepare("UPDATE deploy_subnet_audit SET after_pools=?,after_settings=?,result='pending_create' WHERE id=?")
            .run(JSON.stringify(result.after??body.pools),auditSettings({name:body.name,cidr:body.cidr,gatewayIp:body.gatewayIp??null,dnsNameservers:body.dnsNameservers??[]},result),audit)
          submitted=true
          result=await this.invoke('create',{...request,confirmed:true})
          if (result.ok && result.subnet?.id && result.verifiedNetwork) {
            if (!uuid(result.subnet.id) || !validNetwork(result.verifiedNetwork)) throw Error('Missing readback')
            const sid=result.subnet.id.toLowerCase()
            this.fleet.store.set(configKey(sid),result.verifiedNetwork)
            if (typeof result.subnet.cidr==='string' && result.subnet.cidr.includes('/')) this.fleet.store.set(cidrKey(sid),result.subnet.cidr)
          }
        }
      }
    } catch {
      result=reject(submitted?uncertain:issue('SUBNET_READ_FAILED','無法讀取部署子網'))
    } finally {
      if (claimed) this.fleet.claimed=false
      if (audit) this.db.prepare('UPDATE deploy_subnet_audit SET subnet_id=?,result=? WHERE id=?')
        .run(uuid(result.subnet?.id) ? result.subnet.id.toLowerCase() : 'create_failed',auditResult(result),audit)
    }
    delete result.verifiedNetwork
    return result
  }
  // Delete one empty secondary subnet (T162 subnet-delete). The primary subnet and any
  // subnet still assigned to an enrolled machine stay protected here as well as in Python.
  async deleteSubnet(subnetId,body,who) {
    const id=uuid(subnetId)?subnetId.toLowerCase():null
    const audit=this.db.prepare("INSERT INTO deploy_subnet_audit(who,at,subnet_id,result) VALUES(?,?,?,'checking')")
      .run(who,new Date().toISOString(),id ?? 'invalid').lastInsertRowid
    let result,claimed=false
    try {
      if (!id || !body || Object.keys(body).some(k=>!['expectedCidr','confirmed'].includes(k)) ||
          typeof body.expectedCidr!=='string' || !body.expectedCidr.trim() || body.confirmed!==true)
        result=failure(issue('INVALID_REQUEST','請核對子網 CIDR 並確認刪除'))
      else if (id===String(this.primarySubnetId).toLowerCase()) result=failure(issue('PRIMARY_SUBNET_PROTECTED','主佈建子網不可刪除'))
      else if (this.blocked()) result=failure(busy)
      else if (!this.fleet.hardwareEnabled) result=failure(issue('WRITES_DISABLED','請先啟用操作服務'))
      else if ([...this.fleet.controllers.values()].some(c=>String(c.profile?.subnet).toLowerCase()===id))
        result=failure(issue('SUBNET_IN_USE','仍有已登錄機器使用此子網'))
      else {
        this.fleet.claimed=true
        claimed=true
        this.db.prepare("UPDATE deploy_subnet_audit SET result='pending_delete' WHERE id=?").run(audit)
        result=await this.invoke('subnet-delete',{subnetId:id,expectedCidr:body.expectedCidr.trim(),confirmed:true})
        if (typeof result?.ok!=='boolean' || !Array.isArray(result.errors)) throw Error('Missing result')
        if (result?.ok) {
          // A later subnet never inherits ConfigDrive values cached for this one.
          this.fleet.store.set(configKey(id),null)
          this.fleet.store.set(observedKey(id),null)
          this.fleet.store.set(cidrKey(id),null)
        }
      }
    } catch {
      result=failure(issue('SUBNET_DELETE_UNCERTAIN','刪除結果需核對，請重新讀取子網'))
    } finally {
      if (claimed) this.fleet.claimed=false
      this.db.prepare('UPDATE deploy_subnet_audit SET result=? WHERE id=?').run(auditResult(result),audit)
    }
    return result
  }
}
