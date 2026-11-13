// Local audit-only repair. NEVER invokes Controller.execute or hardware writes.
import {DatabaseSync} from 'node:sqlite'
import {randomUUID,createHash} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {pilot,appRoot} from '../server/pilot-config.mjs'
import {SshBridge} from '../server/bridge.mjs'

const require=(condition,message)=>{if(!condition)throw new Error(message)}
function context(db,expected) {
  const get=key=>{const row=db.prepare('SELECT value FROM kv WHERE key=?').get(key);return row?JSON.parse(row.value):null}
  const cycle=get('cycleNumber')??1
  require(!db.prepare("SELECT id FROM jobs WHERE status IN ('queued','running') OR (status='unknown' AND retried_by IS NULL) LIMIT 1").get(),'有執行中或尚未處理的未知工作；停止同步')
  const latest=db.prepare("SELECT * FROM jobs WHERE cycle_number=? AND action='deploy' ORDER BY rowid DESC LIMIT 1").get(cycle)
  require(latest?.id===expected && latest.status==='failed' && latest.result==='DEPLOY_ALREADY_ACTIVE_REQUIRES_ACCEPTANCE' && !latest.retried_by,'最新工作已變更或不屬於本次已在運行的部署錯誤')
  const source=db.prepare('SELECT * FROM jobs WHERE id=?').get(latest.retry_of)
  require(source?.action==='deploy' && source.cycle_number===cycle && source.status==='unknown' && source.retried_by===latest.id && !source.retry_of,'原始部署關聯不符；不自動修補')
  const plan=id=>JSON.parse(db.prepare('SELECT value FROM plans WHERE id=?').get(id).value)
  return {cycle,latest,source,original:plan(source.plan_id),retry:plan(latest.plan_id),get}
}
function validate(c,proof) {
  require(proof?.sourceJobId===c.source.id && proof.nodeUuid===pilot.nodeUuid && proof.storageMode==='raid1' && proof.osAccepted===false,'遠端部署證據不符')
  const n=proof.snapshot?.node,at=Date.parse(proof.snapshot?.checkedAt)
  require(Number.isFinite(at) && Date.now()-at>=-60000 && Date.now()-at<=120000,'部署證據已過期')
  require(n?.uuid===pilot.nodeUuid && n.name===pilot.nodeName && n.provision_state==='active' && n.power_state==='power on'
    && !n.last_error && !n.maintenance && !n.reservation && !n.target_power_state && !n.target_provision_state,'節點不是已確認閒置的 active／開機狀態')
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  require(c.original.storageMode==='raid1' && c.retry.storageMode==='raid1' && c.original.image?.id===proof.imageId
    && c.retry.image?.id===proof.imageId && n.image_source===proof.imageId,'原部署／重試／實機的映像或模式不一致')
  require(c.original.storageTarget?.kind==='raid' && same([...c.original.storageTarget.memberWwns].sort(),proof.memberWwns)
    && same(c.original.storageTarget,c.retry.storageTarget),'原部署／重試／實機的 RAID 成員不一致')
  const config=c.original.configDrive ?? {id:'baseline',sha256:pilot.configDriveSha256}
  require(config.sha256===proof.configDriveSha256,'原部署 ConfigDrive 與執行證據不一致')
  return config
}

export function reconcileActiveDeployment(db,expected,proof,{execute=false}={}) {
  let c=context(db,expected),config=validate(c,proof)
  if(!execute)return {result:'reconciliation-check-passed',sourceJobId:c.source.id,failedJobId:c.latest.id,cycle:c.cycle,hardwareWrites:false,osAccepted:false}
  db.exec('BEGIN IMMEDIATE')
  try {
    c=context(db,expected);config=validate(c,proof)
    const jobId=randomUUID(),planId=randomUUID(),at=new Date().toISOString()
    const plan={...c.original,id:planId,cycleNumber:c.cycle,action:'deploy',title:'部署狀態同步',retryOf:c.latest.id,configDrive:config,
      reconciliation:{sourceJobId:c.source.id,observedAt:proof.snapshot.checkedAt,proofSha256:createHash('sha256').update(JSON.stringify(proof)).digest('hex'),scope:'ironic-active-only',operatorRequested:true,hardwareWrites:false,osAccepted:false}}
    db.prepare('INSERT INTO plans(id,value,consumed) VALUES(?,?,1)').run(planId,JSON.stringify(plan))
    db.prepare("INSERT INTO jobs(id,action,title,status,created_at,finished_at,result,idem,plan_id,retry_of,cycle_number) VALUES(?,'deploy','部署狀態同步','completed',?,?,?, ?,?,?,?)")
      .run(jobId,at,at,'已核對原部署 receipt、映像與 OS RAID1，Ironic active；等待人工開機／RAID 驗收。未重送部署。',randomUUID(),planId,c.latest.id,c.cycle)
    require(db.prepare('UPDATE jobs SET retried_by=? WHERE id=? AND retried_by IS NULL').run(jobId,c.latest.id).changes===1,'同步來源已改變')
    const event=db.prepare('INSERT INTO events(job_id,at,kind,message) VALUES(?,?,?,?)')
    event.run(c.latest.id,at,'info','操作者要求核對已完成的部署，另建立狀態同步紀錄：'+jobId+'；本失敗結果保留。')
    event.run(jobId,at,'success','核對原始工作 '+c.source.id+' 的已接受部署 receipt；映像與兩顆 RAID 成員符合目前 active 節點。未執行部署、擦除、電源或網路修改。')
    event.run(jobId,at,'info','原部署 ConfigDrive：'+config.id+'；SHA256：'+config.sha256+'。未自動核准 OS、GPU 或 RAID 同步驗收。')
    const set=(key,value)=>db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value))
    set('snapshot',proof.snapshot);set('deployTarget',c.original.storageTarget)
    db.exec('COMMIT')
    return {result:'deployment-state-reconciled',jobId,sourceJobId:c.source.id,cycle:c.cycle,hardwareWrites:false,osAccepted:false}
  } catch(error){db.exec('ROLLBACK');throw error}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  let db,bridge
  try {
    const expected=process.argv[process.argv.indexOf('--expected-job')+1]
    require(/^[0-9a-f-]{36}$/.test(expected??''),'必須指定 --expected-job')
    db=new DatabaseSync(resolve(appRoot,'.state/demo.sqlite'));db.exec('PRAGMA busy_timeout=5000')
    const c=context(db,expected)
    bridge=new SshBridge()
    const reply=await bridge.invoke('deployment-proof',{sourceJobId:c.source.id})
    require(reply.ok && reply.writesStarted===false,'未取得唯讀部署證據，不修改台帳：'+(/^[A-Za-z_]{1,100}$/.test(reply.reason??'')?reply.reason:'UNKNOWN'))
    const checked=reconcileActiveDeployment(db,expected,reply.deploymentProof)
    if(!process.argv.includes('--execute'))console.log(JSON.stringify(checked,null,2))
    else {
      const folder=resolve(appRoot,'.state/reconciliation-backups');mkdirSync(folder,{recursive:true})
      const backup=resolve(folder,randomUUID()+'.sqlite');db.prepare('VACUUM INTO ?').run(backup)
      console.log(JSON.stringify({...reconcileActiveDeployment(db,expected,reply.deploymentProof,{execute:true}),backup},null,2))
    }
  } catch(error){console.error(error.message);process.exitCode=1}
  finally{bridge?.close();db?.close()}
}
