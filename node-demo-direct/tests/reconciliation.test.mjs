import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Store} from '../server/store.mjs'
import {pilot} from '../server/pilot-config.mjs'
import {reconcileActiveDeployment} from '../scripts/reconcile-active-deployment.mjs'

test('receipt-bound local reconciliation retains old errors and never accepts OS or repeats a completed repair',()=>{
  const store=new Store(join(mkdtempSync(join(tmpdir(),'aidc-reconcile-')),'test.sqlite'))
  try {
    const image=pilot.approvedImages[0],target={kind:'raid',memberWwns:pilot.disks.map(d=>d.wwn).sort()}
    const original={id:randomUUID(),action:'deploy',storageMode:'raid1',image,storageTarget:target}
    store.plan(original)
    const source=store.begin({id:randomUUID(),action:'deploy',title:'SYN',planId:original.id,idem:randomUUID()})
    store.status(source.id,'unknown','SYN-INTERRUPTED')
    const retry={...original,id:randomUUID(),retryOf:source.id};store.plan(retry)
    const failed=store.begin({id:randomUUID(),action:'deploy',title:'SYN',planId:retry.id,idem:randomUUID(),retryOf:source.id})
    store.status(failed.id,'failed','DEPLOY_ALREADY_ACTIVE_REQUIRES_ACCEPTANCE')
    const proof={sourceJobId:source.id,nodeUuid:pilot.nodeUuid,imageId:image.id,storageMode:'raid1',memberWwns:target.memberWwns,
      configDriveSha256:pilot.configDriveSha256,osAccepted:false,snapshot:{checkedAt:new Date().toISOString(),node:{uuid:pilot.nodeUuid,name:pilot.nodeName,provision_state:'active',power_state:'power on',image_source:image.id},vifs:[]}}
    assert.equal(reconcileActiveDeployment(store.db,failed.id,proof).result,'reconciliation-check-passed')
    assert.equal(store.jobs().length,2)
    assert.throws(()=>reconcileActiveDeployment(store.db,failed.id,{...proof,imageId:randomUUID()},{execute:true}),/映像/)
    assert.equal(store.jobs().length,2)
    const result=reconcileActiveDeployment(store.db,failed.id,proof,{execute:true})
    assert.equal(result.hardwareWrites,false);assert.equal(result.osAccepted,false)
    const jobs=store.jobs();assert.equal(jobs.length,3);assert.equal(jobs[0].status,'completed')
    assert.equal(store.getJob(source.id).status,'unknown');assert.equal(store.getJob(source.id).result,'SYN-INTERRUPTED')
    assert.equal(store.getJob(failed.id).status,'failed');assert.equal(store.getJob(failed.id).retried_by,result.jobId)
    assert.equal(store.get('acceptance'),null)
    assert.throws(()=>reconcileActiveDeployment(store.db,failed.id,proof,{execute:true}),/最新工作已變更/)
    assert.equal(store.jobs().length,3)
  } finally {store.close()}
})
