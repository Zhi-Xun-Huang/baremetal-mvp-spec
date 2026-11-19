// T18: all fixtures are synthetic; HTTP servers bind ephemeral loopback ports.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import http from 'node:http'
import {Store} from '../server/store.mjs'
import {Controller} from '../server/controller.mjs'
import {stagesFor,burninEligibility} from '../server/domain.mjs'
import {createApi,createSquashfsHandler,loadBurninImage} from '../server/server.mjs'

const image={name:'synthetic-live',version:'1',kernelImageId:randomUUID(),kernelSha512:'a'.repeat(128),
  initrdImageId:randomUUID(),initrdSha512:'b'.repeat(128),squashfsPath:'/synthetic/not-read.squashfs',squashfsSha256:'c'.repeat(64)}
const verdict={verdict:'pass',reasons:[],gpus:[],skipped:[]}
function fixture(t,{outcome={ok:true,result:{burnin:{report:{checkpoint:'completed'},verdict,finished:true}}},configured=true,reportEndpoint='http://reports.invalid',reportCaSha256=''}={}) {
  const dir=mkdtempSync(join(tmpdir(),'aidc-burnin-test-')),store=new Store(join(dir,'demo.sqlite'))
  const profile={nodeUuid:randomUUID(),nodeName:'synthetic-node',inventoryOnly:false,registeredNode:true,disks:[]}
  const snapshot={checkedAt:new Date().toISOString(),node:{uuid:profile.nodeUuid,name:profile.nodeName,provision_state:'available',deploy_interface:'direct',power_state:'power off',automated_clean:false},vifs:[{id:randomUUID()}]}
  const calls=[],tokens=[],revoked=[]
  const reports={issue:options=>{tokens.push(options);return {token:'e'.repeat(64)}},revokeRun:(...args)=>revoked.push(args),read:()=>null}
  const ctl=new Controller({store,profile,hardwareEnabled:true,burninImage:configured?image:null,reportStore:reports,reportEndpoint,reportCaSha256,
    machine:{id:profile.nodeUuid,name:profile.nodeName,disks:[],gpus:[]},assets:[],evidence:[],bridge:{invoke:async(action,payload,onEvent)=>{
      calls.push({action,payload});if(action==='snapshot')return {ok:true,snapshot:structuredClone(snapshot)}
      onEvent?.({kind:'info',message:'GPU 跑測：booted'});return structuredClone(outcome)
    }}})
  store.set('enrolled',true)
  t.after(()=>{ctl.shutdown();store.close();rmSync(dir,{recursive:true,force:true})})
  return {ctl,store,snapshot,calls,tokens,revoked,reports,dir}
}
function job(store,action,status,extra={}) {
  const id=randomUUID(),planId=randomUUID();store.plan({id:planId,action,cycleNumber:store.cycleNumber(),...extra})
  store.begin({id,action,title:'synthetic',planId,idem:randomUUID()});store.status(id,status);return id
}
async function settle(fn){for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,5))}assert.fail('synthetic job did not settle')}

test('burnin eligibility denies every prerequisite with Chinese reasons',()=>{
  const base={node:{provision_state:'available',deploy_interface:'direct',power_state:'power off',automated_clean:false},vifs:[{}]}
  assert.equal(burninEligibility({snapshot:base,image}),'')
  for(const override of [{image:null},{inventoryOnly:true},{pending:{action:'prepare'}},{unfinished:true},
    ...['active','manageable'].map(provision_state=>({snapshot:{...base,node:{...base.node,provision_state}}})),
    {snapshot:{...base,node:{...base.node,deploy_interface:'ramdisk'}}},{snapshot:{...base,node:{...base.node,power_state:'power on'}}},
    {snapshot:{...base,vifs:[]}},{snapshot:{...base,vifs:[{},{}]}},
    ...['maintenance','reservation','target_provision_state','target_power_state','instance_uuid','allocation_uuid'].map(k=>({snapshot:{...base,node:{...base.node,[k]:'busy'}}})),
    {snapshot:{...base,node:{...base.node,automated_clean:true}}}]) {
    assert.match(burninEligibility({snapshot:base,image,...override}),/[\u4e00-\u9fff]/)
  }
})

test('confirmed non-stage plan issues bounded token, judges inventory and revokes on success',async t=>{
  const {ctl,store,calls,tokens,revoked}=fixture(t)
  store.set('inventory',{report:{cpu:{},memory:{},system:{},captured_at:'2026-01-01T00:00:00Z',gpus:{devices:[{vendor_id:'10de',pci_bdf:'0000:11:00.0',nvidia:{serial:'SYNTHETIC-SN',model_name:'Synthetic GPU'}},{vendor_id:'1a03',pci_bdf:'0000:02:00.0',model_name:'Synthetic BMC display'}]}}})
  const plan=await ctl.prepare('burnin',undefined,undefined,undefined,3)
  assert.equal(plan.level,3);assert.equal(plan.image.name,image.name);assert.equal(plan.image.squashfsPath,undefined)
  assert.equal(plan.snapshotHash,undefined)
  const request={planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()}
  const {jobId}=await ctl.execute(request)
  await settle(()=>store.getJob(jobId).status==='completed')
  assert.deepEqual(await ctl.execute(request),{jobId})
  const sent=calls.filter(c=>c.action==='burnin');assert.equal(sent.length,1)
  assert.deepEqual(sent[0].payload.expected_gpus,[{pci_bus_id:'0000:11:00.0',serial:'SYNTHETIC-SN',name:'Synthetic GPU'}])
  assert.equal(tokens[0].kind,'burnin');assert.equal(tokens[0].ttlMs,(9000+1800)*1000)
  assert.equal(revoked.length,1);assert.equal(ctl.state().burnin.latest.verdict,'pass')
  assert.equal(ctl.state().burnin.latest.inventoryAt,'2026-01-01T00:00:00Z')
  assert.equal(JSON.stringify(store.jobs()).includes('e'.repeat(64)),false)
})

test('level 0 keeps manual session open with no verdict until an explicit finish plan',async t=>{
  const outcome={ok:true,result:{burnin:{report:{checkpoint:'completed',level:0},verdict:null,finished:false}}}
  const {ctl,store,calls,tokens,revoked}=fixture(t,{outcome})
  const inventory={report:{cpu:{},memory:{},system:{},captured_at:'2026-01-01T00:00:00Z'}}
  store.set('inventory',inventory)
  const plan=await ctl.prepare('burnin',undefined,undefined,undefined,0)
  assert.equal(plan.level,0)
  const {jobId}=await ctl.execute({planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
  await settle(()=>store.getJob(jobId).status==='completed')
  assert.equal(calls.find(c=>c.action==='burnin').payload.level,0)
  assert.equal(tokens[0].ttlMs,3600000)
  assert.equal(revoked.length,1)
  assert.equal(ctl.state().burnin.latest.level,0)
  assert.equal(ctl.state().burnin.latest.verdict,'incomplete')
  assert.equal(ctl.state().burnin.finishEnabled,true)
  assert.equal(ctl.state().burnin.enabled,false)
  assert.equal(store.get('burninOpen').level,0)
  assert.match(store.getJob(jobId).result,/手動模式已就緒/)
  // Stale status keeps the finish entry visible (pending) but disabled, with the reason.
  const checkedAt=ctl.checkedAt
  ctl.checkedAt=new Date(Date.now()-120000).toISOString()
  assert.equal(ctl.state().burnin.finishPending,true)
  assert.equal(ctl.state().burnin.finishEnabled,false)
  assert.match(ctl.state().burnin.finishReason,/請先更新機器狀態/)
  ctl.checkedAt=checkedAt
  assert.equal(ctl.state().burnin.finishEnabled,true)
  store.set('inventory',{report:{...inventory.report,captured_at:'2026-01-02T00:00:00Z'}})
  outcome.result.burnin.finished=true
  const finish=await ctl.prepare('burnin_finish')
  assert.equal(finish.level,0)
  const done=await ctl.execute({planId:finish.id,confirmation:finish.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
  await settle(()=>store.getJob(done.jobId).status==='completed')
  assert.equal(ctl.state().burnin.finishEnabled,false)
  assert.equal(store.get('burninOpen'),null)
  assert.equal(ctl.state().burnin.finishPending,false)
  assert.equal(ctl.state().burnin.latest.inventoryAt,inventory.report.captured_at)
  assert.match(store.getJob(done.jobId).result,/無自動判定/)
})

test('burnin plans reject level 5, -1 and string zero; default remains level 2',async t=>{
  const {ctl,calls}=fixture(t)
  for (const level of [5,-1,'0'])await assert.rejects(ctl.prepare('burnin',undefined,undefined,undefined,level),/跑測等級必須為 0 至 4/)
  assert.equal((await ctl.prepare('burnin')).level,2)
  assert.equal(calls.filter(c=>c.action==='burnin').length,0)
})

test('unknown retains ownership, enables confirmed finish and revokes token',async t=>{
  const {ctl,store,revoked}=fixture(t,{outcome:{ok:false,writesStarted:true,outcome:'unknown',reason:'BURNIN_REPORT_TIMEOUT'}})
  const plan=await ctl.prepare('burnin'),value={planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()}
  const {jobId}=await ctl.execute(value);await settle(()=>store.getJob(jobId).status==='unknown')
  assert.equal(revoked.length,1);assert.equal(ctl.state().burnin.enabled,false);assert.equal(ctl.state().burnin.finishEnabled,true)
  const finish=await ctl.prepare('burnin_finish')
  assert.equal(finish.burninSourceJobId,jobId)
  await ctl.execute({planId:finish.id,confirmation:finish.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
  await settle(()=>store.jobs().filter(j=>j.action==='burnin_finish').some(j=>j.status==='unknown'))
  assert.equal(ctl.state().burnin.finishEnabled,true)
})

test('known no-write rejection releases tool ownership; no image disables tool',async t=>{
  const {ctl,store}=fixture(t,{outcome:{ok:false,writesStarted:false,outcome:'failed',reason:'BURNIN_INTERFACE_POLICY_DENIED'}})
  const p=await ctl.prepare('burnin'),{jobId}=await ctl.execute({planId:p.id,confirmation:p.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
  await settle(()=>store.getJob(jobId).status==='failed');assert.equal(ctl.state().burnin.enabled,true);assert.equal(ctl.state().burnin.finishEnabled,false)
  const second=fixture(t,{configured:false});await second.ctl.refresh()
  assert.equal(second.ctl.state().burnin.configured,false);assert.equal(second.ctl.state().burnin.reason,'尚未設定跑測映像')
})

test('pre-dispatch token issuance failure releases the lock without hardware dispatch',async t=>{
  const {ctl,store,reports,calls}=fixture(t);reports.issue=()=>{throw new Error('synthetic issuance failure')}
  const p=await ctl.prepare('burnin'),{jobId}=await ctl.execute({planId:p.id,confirmation:p.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
  await settle(()=>store.getJob(jobId).status==='failed')
  assert.equal(store.unresolved(),null);assert.equal(store.get('burninOpen'),null)
  assert.equal(calls.filter(c=>c.action==='burnin').length,0)
})

test('non-stage jobs never change lifecycle stages or cycle completion',async t=>{
  const {ctl,store}=fixture(t);await ctl.refresh()
  job(store,'recycle','completed')
  const before=ctl.state(),cycle=store.cycleCompletion()
  const id=job(store,'burnin','unknown')
  store.set('burninOpen',{jobId:id,runId:randomUUID(),level:2})
  assert.deepEqual(ctl.state().stages,before.stages);assert.deepEqual(store.cycleCompletion(),cycle)
  const args={enrolled:true,snapshot:null,hardwareEnabled:true,jobs:[]}
  assert.deepEqual(stagesFor({...args,jobs:[{id,action:'burnin',status:'unknown'}]}),stagesFor(args))
})

test('report lookup is bound to the requested job and cannot fall back to another run',async t=>{
  const {ctl,store,reports}=fixture(t)
  const id=job(store,'burnin','failed'),other=job(store,'burnin','failed'),run=randomUUID()
  store.set('burninRun:'+id,run);store.set('burninOpen',{jobId:other,runId:randomUUID()})
  const queries=[];reports.read=(...q)=>{queries.push(q);return {report:{run_id:run}}}
  assert.deepEqual(ctl.burninReport(id),{run_id:run});assert.equal(queries[0][1],run)
  assert.equal(ctl.burninReport(other),null);assert.equal(ctl.burninReport(randomUUID()),null)
})

async function serve(t,handler) {
  const server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(()=>new Promise(r=>server.close(r)));return 'http://127.0.0.1:'+server.address().port
}
test('only configured squashfs bytes: GET, HEAD, ranges, wrong sha/path and mutation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'aidc-squash-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'image.squashfs'),body=Buffer.from('synthetic squashfs bytes');writeFileSync(path,body)
  const sha=createHash('sha256').update(body).digest('hex'),base=await serve(t,createSquashfsHandler({...image,squashfsPath:path,squashfsSha256:sha}))
  const url=base+'/burnin-images/'+sha+'.squashfs'
  assert.equal(await (await fetch(url)).text(),body.toString())
  const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'')
  const partial=await fetch(url,{headers:{Range:'bytes=2-6'}});assert.equal(partial.status,206);assert.equal(await partial.text(),body.subarray(2,7).toString())
  assert.equal((await fetch(url,{headers:{Range:'bytes=999-'}})).status,416)
  assert.equal(await (await fetch(url,{headers:{Range:'bytes=-5'}})).text(),body.subarray(-5).toString())
  assert.equal((await fetch(url.replace(sha,'f'.repeat(64)))).status,404)
  assert.equal((await fetch(base+'/burnin-images/other')).status,404)
  assert.equal((await fetch(url+'?other=1')).status,404)
  writeFileSync(path,'changed');assert.equal((await fetch(url)).status,404)
})

test('authenticated report download and shared-listener squashfs wiring',async t=>{
  const {ctl,store}=fixture(t),id=job(store,'burnin','completed')
  store.set('burninReport:'+id,{checkpoint:'completed'})
  const api=createApi(ctl,{auth:{getSessionFromRequest:req=>req.headers.cookie?{username:'synthetic',csrf:'test'}:null},kvm:{},port:0})
  await new Promise(r=>api.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>api.close(r)))
  const base='http://127.0.0.1:'+api.address().port
  assert.equal((await fetch(base+'/api/burnin/'+id+'/report')).status,401)
  const r=await fetch(base+'/api/burnin/'+id+'/report',{headers:{Cookie:'synthetic'}})
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{checkpoint:'completed'})
  assert.equal((await fetch(base+'/api/burnin/'+randomUUID()+'/report',{headers:{Cookie:'synthetic'}})).status,404)
})

test('report download finds the report on a node other than the default one',async t=>{
  // A browser download link sends no X-Demo-Node header (seen 2026-11-19).
  const id=randomUUID(),other=randomUUID()
  const nodeA={burninReport:()=>null},nodeB={burninReport:jobId=>jobId===id?{checkpoint:'completed',node:'B'}:null}
  const fleet={controllers:new Map([['A',nodeA],['B',nodeB]]),defaultNode:()=>'A',forNode:()=>nodeA,state:()=>({})}
  const api=createApi(fleet,{auth:{getSessionFromRequest:req=>req.headers.cookie?{username:'synthetic',csrf:'test'}:null},kvm:{},port:0})
  await new Promise(r=>api.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>api.close(r)))
  const base='http://127.0.0.1:'+api.address().port
  const r=await fetch(base+'/api/burnin/'+id+'/report',{headers:{Cookie:'synthetic'}})
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{checkpoint:'completed',node:'B'})
  assert.equal((await fetch(base+'/api/burnin/'+other+'/report',{headers:{Cookie:'synthetic'}})).status,404)
  assert.equal((await fetch(base+'/api/burnin/'+id+'/report')).status,401)
})

test('report download works under /demo-api, the only prefix the public gateway forwards',async t=>{
  // Seen 2026-11-19: the /api/ link never reached the API through the gateway (404).
  const id=randomUUID()
  const node={burninReport:jobId=>jobId===id?{checkpoint:'completed'}:null}
  const fleet={controllers:new Map([['A',node]]),defaultNode:()=>'A',forNode:()=>node,state:()=>({})}
  const api=createApi(fleet,{auth:{getSessionFromRequest:req=>req.headers.cookie?{username:'synthetic',csrf:'test'}:null},kvm:{},port:0})
  await new Promise(r=>api.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>api.close(r)))
  const base='http://127.0.0.1:'+api.address().port
  const r=await fetch(base+'/demo-api/burnin/'+id+'/report',{headers:{Cookie:'synthetic'}})
  assert.equal(r.status,200);assert.match(r.headers.get('content-disposition')??'',/attachment/)
  assert.equal((await fetch(base+'/demo-api/burnin/'+id+'/report')).status,401)
})

test('image JSON loading validates only named fields and inherits into Fleet children',t=>{
  const {dir,store,ctl}=fixture(t),path=join(dir,'config.json');writeFileSync(path,JSON.stringify({...image,ignored:'not forwarded'}))
  const configured=loadBurninImage(path);assert.equal(configured.ignored,undefined);assert.ok(Object.isFrozen(configured))
  assert.equal(loadBurninImage(''),null)
  const previous=Controller.burninImage
  try {Controller.burninImage=configured;assert.equal(new Controller({store,profile:ctl.profile,bridge:ctl.bridge}).burninImage,configured)}
  finally {Controller.burninImage=previous}
  writeFileSync(path,JSON.stringify({...image,kernelSha512:'bad'}));assert.throws(()=>loadBurninImage(path),/SHA512/)
})

test('squashfsUrl is optional, must be http(s) and end with the configured sha256',t=>{
  const {dir}=fixture(t),path=join(dir,'config.json'),url='http://conductor.invalid:8089/aidc-burnin/'+image.squashfsSha256+'.squashfs'
  writeFileSync(path,JSON.stringify(image));assert.equal(loadBurninImage(path).squashfsUrl,undefined)
  writeFileSync(path,JSON.stringify({...image,squashfsUrl:url}));assert.equal(loadBurninImage(path).squashfsUrl,url)
  for(const bad of ['ftp://c.invalid/'+image.squashfsSha256+'.squashfs','http://c.invalid/other.squashfs','http://u:p@c.invalid/'+image.squashfsSha256+'.squashfs',
    url+'?x=1','not a url',42]){
    writeFileSync(path,JSON.stringify({...image,squashfsUrl:bad}));assert.throws(()=>loadBurninImage(path),/squashfsUrl/,String(bad))
  }
})

test('report certificate pin is forwarded to the burn-in worker only when configured',async t=>{
  for(const pin of ['','d'.repeat(64)]){
    const {ctl,store,calls}=fixture(t,{reportEndpoint:'https://reports.invalid',reportCaSha256:pin})
    const plan=await ctl.prepare('burnin',undefined,undefined,undefined,1)
    const {jobId}=await ctl.execute({planId:plan.id,confirmation:plan.confirmation,exclusiveWindow:true,idempotencyKey:randomUUID()})
    await settle(()=>store.getJob(jobId).status==='completed')
    const sent=calls.find(c=>c.action==='burnin').payload.reportUpload
    if(pin)assert.equal(sent.ca_sha256,pin);else assert.equal('ca_sha256' in sent,false)
  }
})

test('bootDebug is an optional boolean that is forwarded with the image',t=>{
  const {dir}=fixture(t),path=join(dir,'config.json')
  writeFileSync(path,JSON.stringify({...image,bootDebug:true}));assert.equal(loadBurninImage(path).bootDebug,true)
  writeFileSync(path,JSON.stringify(image));assert.equal('bootDebug' in loadBurninImage(path),false)
  writeFileSync(path,JSON.stringify({...image,bootDebug:'yes'}));assert.throws(()=>loadBurninImage(path),/bootDebug/)
})
