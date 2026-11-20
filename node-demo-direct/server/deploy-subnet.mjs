import { networkInterfaces } from 'node:os'
import { isIPv4 } from 'node:net'
import { configDriveDefaults } from './configdrive.mjs'

const issue = (code,message) => ({code,message})
const busy = issue('NETWORK_WORK_IN_PROGRESS','有未結束或待核對的工作，請稍後修改')
const uncertain = issue('SUBNET_RESULT_UNCERTAIN','修改結果需核對，請重新讀取子網')
function auditResult(result) {
  if (result.ok) return 'verified'
  return result.errors.map(({code,message})=>{
    const status=/HTTP (\d{3})/.exec(message)?.[1]
    return status?code+':'+status:code
  }).join(',')
}
const empty = () => ({ok:false,errors:[],warnings:[],before:[],after:[],usage:{poolSize:0,used:0,free:0}})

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
    this.networkKey='deploySubnetConfigDrive:'+fleet.legacy.profile.subnet
  }
  defaults() {
    const saved=this.fleet.store.get(this.networkKey)
    return {...configDriveDefaults(),...saved,source:saved?'database':'environment'}
  }
  async invoke(action, body={}) {
    const machines=[...this.fleet.controllers.values()].map(({profile:p})=>({
      nodeUuid:p.nodeUuid,nodeName:p.nodeName,deployIp:p.ip,bmcAddress:managementHost(p),mac:p.mac
    }))
    const hostAddresses=Object.values(networkInterfaces()).flat().filter(n=>n?.family==='IPv4').map(n=>n.address)
    const reply=await this.fleet.legacy.bridge.invoke('deploy-subnet-'+action,{...body,machines,hostAddresses})
    if (!reply?.ok) throw new Error('部署子網無法讀取')
    if (action!=='read') return reply.result
    const {mtu,...configDrive}=this.defaults()
    const {netmask,...view}=reply.view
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
  async check(body,who,write) {
    let result=empty(), audit, claimed=false, submitted=false
    const reject=error=>({...result,ok:false,errors:[...result.errors,error]})
    try {
      if (write) {
        audit=this.db.prepare(`INSERT INTO deploy_subnet_audit(who,at,subnet_id,result)
          VALUES(?,?,?,'checking')`).run(who,new Date().toISOString(),this.fleet.legacy.profile.subnet).lastInsertRowid
      }
      if (Object.keys(body).some(k=>!['pools','gatewayIp','dnsNameservers','expectedPoolsDigest','confirmed'].includes(k)) ||
          !['pools','gatewayIp','dnsNameservers'].some(k=>Object.hasOwn(body,k)) || typeof body.expectedPoolsDigest!=='string' ||
          (write && body.confirmed!==true)) {
        result=reject(issue('INVALID_REQUEST','請核對分配範圍、版本與確認欄位'))
      } else {
        result=await this.invoke('preview',body)
        if (this.blocked()) result=reject(busy)
        if (write && !this.fleet.hardwareEnabled) result=reject(issue('WRITES_DISABLED','請先啟用操作服務'))
        if (write && result.ok) {
          this.fleet.claimed=true
          claimed=true
          this.db.prepare("UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,before_settings=?,after_settings=?,result='pending_readback' WHERE id=?")
            .run(JSON.stringify(result.before),JSON.stringify(result.after),JSON.stringify(result.beforeSettings??null),JSON.stringify(result.afterSettings??null),audit)
          submitted=true
          result=await this.invoke('update',body)
          if (result.ok && !result.unchanged) {
            const network=result.verifiedNetwork
            // This value becomes the default gateway/DNS of every later ConfigDrive (review T140).
            if (!network || !(network.gateway===null || isIPv4(network.gateway)) || !Array.isArray(network.dns) ||
                network.dns.length>3 || !network.dns.every(isIPv4) || !isIPv4(network.netmask)) throw Error('Missing readback')
            this.fleet.store.set(this.networkKey,network)
            delete result.verifiedNetwork
          }
        }
      }
    } catch {
      result=reject(submitted?uncertain:issue('SUBNET_READ_FAILED','無法讀取部署子網'))
    } finally {
      if (claimed) this.fleet.claimed=false
      if (audit) this.db.prepare('UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,before_settings=?,after_settings=?,result=? WHERE id=?')
        .run(JSON.stringify(result.before),JSON.stringify(result.after),JSON.stringify(result.beforeSettings??null),JSON.stringify(result.afterSettings??null),
          // Keep the HTTP status Neutron returned (e.g. SUBNET_UPDATE_REJECTED:403); it holds no secret.
          auditResult(result),audit)
    }
    if (('gatewayIp' in body || 'dnsNameservers' in body) && result.beforeSettings) {
      return {...result,before:{pools:result.before,...result.beforeSettings},after:{pools:result.after,...result.afterSettings}}
    }
    return result
  }
  async deletePort(portId,body,who) {
    const failure=err=>({ok:false,errors:[err],warnings:[]})
    const ip=body.expectedIp
    const audit=this.db.prepare("INSERT INTO deploy_subnet_audit(who,at,subnet_id,port_id,expected_ip,result) VALUES(?,?,?,?,?,'checking')")
      .run(who,new Date().toISOString(),this.fleet.legacy.profile.subnet,portId,isIPv4(ip)?ip:null).lastInsertRowid
    let result,claimed=false
    try {
      if (Object.keys(body).some(k=>!['expectedIp','confirmed'].includes(k)) || !isIPv4(ip) || body.confirmed!==true)
        result=failure(issue('INVALID_REQUEST','請核對固定 IP 並確認刪除'))
      else if (this.blocked()) result=failure(busy)
      else if (!this.fleet.hardwareEnabled) result=failure(issue('WRITES_DISABLED','請先啟用操作服務'))
      else {
        this.fleet.claimed=true
        claimed=true
        this.db.prepare("UPDATE deploy_subnet_audit SET result='pending_delete' WHERE id=?").run(audit)
        result=await this.invoke('delete',{portId,expectedIp:ip,confirmed:true})
      }
    } catch {
      result=failure(issue('PORT_DELETE_UNCERTAIN','刪除結果需核對，請重新讀取 port'))
    } finally {
      if (claimed) this.fleet.claimed=false
      this.db.prepare('UPDATE deploy_subnet_audit SET result=? WHERE id=?').run(auditResult(result),audit)
    }
    return result
  }
}
