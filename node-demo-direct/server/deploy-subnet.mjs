import { networkInterfaces } from 'node:os'

const issue = (code,message) => ({code,message})
const busy = issue('NETWORK_WORK_IN_PROGRESS','有未結束或待核對的工作，請稍後修改')
const uncertain = issue('SUBNET_RESULT_UNCERTAIN','修改結果需核對，請重新讀取子網')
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
  }
  async invoke(action, body={}) {
    const machines=[...this.fleet.controllers.values()].map(({profile:p})=>({
      nodeUuid:p.nodeUuid,nodeName:p.nodeName,deployIp:p.ip,bmcAddress:managementHost(p),mac:p.mac
    }))
    const hostAddresses=Object.values(networkInterfaces()).flat().filter(n=>n?.family==='IPv4').map(n=>n.address)
    const reply=await this.fleet.legacy.bridge.invoke('deploy-subnet-'+action,{...body,machines,hostAddresses})
    if (!reply?.ok) throw new Error('部署子網無法讀取')
    return action==='read'?reply.view:reply.result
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
      if (Object.keys(body).some(k=>!['pools','expectedPoolsDigest','confirmed'].includes(k)) ||
          !Array.isArray(body.pools) || typeof body.expectedPoolsDigest!=='string' ||
          (write && body.confirmed!==true)) {
        result=reject(issue('INVALID_REQUEST','請核對分配範圍、版本與確認欄位'))
      } else {
        result=await this.invoke('preview',body)
        if (this.blocked()) result=reject(busy)
        if (write && !this.fleet.hardwareEnabled) result=reject(issue('WRITES_DISABLED','請先啟用操作服務'))
        if (write && result.ok) {
          this.fleet.claimed=true
          claimed=true
          this.db.prepare("UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,result='pending_readback' WHERE id=?")
            .run(JSON.stringify(result.before),JSON.stringify(result.after),audit)
          submitted=true
          result=await this.invoke('update',body)
        }
      }
    } catch {
      result=reject(submitted?uncertain:issue('SUBNET_READ_FAILED','無法讀取部署子網'))
    } finally {
      if (claimed) this.fleet.claimed=false
      if (audit) this.db.prepare('UPDATE deploy_subnet_audit SET before_pools=?,after_pools=?,result=? WHERE id=?')
        .run(JSON.stringify(result.before),JSON.stringify(result.after),
          // Keep the HTTP status Neutron returned (e.g. SUBNET_UPDATE_REJECTED:403); it holds no secret.
          result.ok?'verified':result.errors.map(e=>e.code+(/HTTP (\d{3})/.exec(e.message??'')?.[1]?':'+/HTTP (\d{3})/.exec(e.message)[1]:'')).join(','),audit)
    }
    return result
  }
}
