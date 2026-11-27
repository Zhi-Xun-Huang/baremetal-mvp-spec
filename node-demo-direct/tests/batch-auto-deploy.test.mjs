import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../server/store.mjs'
import { Controller } from '../server/controller.mjs'
import { Fleet } from '../server/fleet.mjs'
import { BatchAutoDeploy } from '../server/batch-auto-deploy.mjs'
import { BatchDispatcher } from '../server/batch-dispatch.mjs'
import { createApi } from '../server/server.mjs'
import { batchDigest } from '../server/batch-core.mjs'
import { renderBatchConfigDrives } from '../server/batch-configdrive.mjs'

const flags = { batchEnabled:true }
const operator = 'synthetic-operator'
const consent = plan => ({ planId:plan.id, digest:plan.digest, confirmation:plan.confirmation, idempotencyKey:randomUUID(),
  exclusiveWindow:true, overwriteDisks:true, ...(plan.releaseNetworkRequired ? { releaseNetwork:true } : {}) })
const terminal = new Set(['completed','partial','cancelled','closed_unresolved','needs_reconciliation'])
const when = async (read, drive = async () => {}) => {
  for (let i=0; i<300; i++) {
    const value = read()
    if (value) return value
    await drive()
    await delay(2)
  }
  assert.fail('Synthetic batch did not reach the expected state')
}
const record = (c, action, status = 'completed') => {
  const id = randomUUID(), planId = randomUUID()
  c.store.plan({ id:planId, action, cycleNumber:c.store.cycleNumber() })
  c.store.begin({ id, planId, action, title:action, idem:randomUUID() })
  c.store.status(id, status)
  return id
}
function fixture(t, { count=2, withIp=false, raid=false, leaveVif=false, available=[], options={}, subnets=null, primarySubnet } = {}) {
  const folder = mkdtempSync(join(tmpdir(),'aidc-t106-'))
  const image = { id:randomUUID(), name:'synthetic-os', sha512:'a'.repeat(128), raidImageReady:true }
  const snapshots = new Map(), edits = new Map(), failures = new Map(), catalog = new Map(), calls = []
  const gates = new Map()
  const ipOverrides = new Map()
  let root, fleet, offset = 0
  const time = () => Date.now()+offset
  const template = { nodeUuid:randomUUID(), nodeName:'synthetic-template', disks:[], ...(primarySubnet ? { subnet:primarySubnet } : {}) }
  const rows = Array.from({length:count}, (_, index) => {
    const nodeUuid = randomUUID(), nodeName = 'synthetic-' + index
    const disks = [0,1].map(d => ({ wwn:'eui.synthetic-'+index+'-'+d, serial:'SYN-'+index+'-'+d,
      model:'Synthetic SSD', transport:'nvme', size_bytes:1e12 }))
    const profile = { nodeUuid, nodeName, ip:'10.89.7.'+(20+index), mac:'02:00:00:00:00:0'+index, registeredNode:true, inventoryOnly:false,
      disks, storageApproval:{diskCount:disks.length,reportSha256:'b'.repeat(64)}, approvedImages:[image],
      ...(subnets ? { subnet:subnets[index] } : {}) }
    snapshots.set(nodeUuid, { node:{ uuid:nodeUuid, name:nodeName, provision_state:available.includes(index)?'available':'manageable',
      power_state:'power off', maintenance:false, automated_clean:false, deploy_interface:'direct',instanceInfoHash:batchDigest({}) },
      vifs:(leaveVif===true && index===0 || Array.isArray(leaveVif) && leaveVif.includes(index)) ? [{ ID:randomUUID() }] : [] })
    return { profile, displayName:nodeName }
  })
  const snapshot = id => ({ ...structuredClone(snapshots.get(id)), checkedAt:new Date().toISOString() })
  function inventory(profile) {
    const report = { schema_version:'aidc-hardware-inventory/v1', node_uuid:profile.nodeUuid, run_id:randomUUID(),
      captured_at:new Date().toISOString(), cpu:{architecture:'x86_64'}, memory:{total_bytes:32*1024**3},
      system:{manufacturer:'Synthetic',product_name:'Fixture',serial_number:'SYN'}, gpus:{devices:[]}, coverage:{disks:'complete'},
      disks:{status:'complete',devices:profile.disks.map(d=>({...d,status:'complete',removable:false,read_only:false}))} }
    edits.get(profile.nodeUuid)?.(report)
    return { report, report_sha256:batchDigest(report) }
  }
  const bridge = profile => ({ profile, async invoke(action, payload) {
    const id = profile.nodeUuid, state = snapshots.get(id)
    if (action === 'snapshot') return { ok:true, snapshot:snapshot(id) }
    if (action === 'catalog') return { ok:true, catalog:{ images:[catalog.get(id) ?? image], checkedAt:new Date().toISOString(), error:null } }
    if (action === 'ip-preview') {
      const override = ipOverrides.get(id)
      if (override?.reason) return {ok:false,reason:override.reason}
      const oldVif = state.vifs[0]?.ID ?? null
      const newSubnet = payload.newSubnetId ?? profile.subnet
      return { ok:true, observation:{ nodeUuid:id, oldIp:profile.ip, newIp:payload.newIp, state:state.node.provision_state,
        networkAttached:!!oldVif, oldVif, releaseNetwork:!!oldVif && (profile.ip !== payload.newIp || newSubnet !== profile.subnet),
        ...(payload.newSubnetId ? { oldSubnetId:profile.subnet, subnetId:payload.newSubnetId } : {}),
        subnetCidr:'10.89.7.0/24', gatewayIp:'10.89.7.1',
        allocationPools:[{start:'10.89.7.10',end:'10.89.7.100'}], physicalPortId:id, ...override } }
    }
    calls.push({ id, action, payload })
    await gates.get(action)?.promise
    const fault = failures.get(id)?.[action]
    if (fault==='verified-no-writes') {
      fleet.node(id).store.set('jobWriteOutcome:' + payload.jobId,{writesStarted:false})
      return {ok:false,jobStatus:'failed',writesStarted:false,reason:'SYNTHETIC_FAILURE'}
    }
    if (fault) return {ok:false,jobStatus:fault,writesStarted:fault==='unknown',reason:'SYNTHETIC_FAILURE'}
    if (action === 'prepare') {
      assert.equal(state.node.provision_state,'available')
      assert.equal(payload.forceOffFallback,undefined)
      state.node.provision_state='manageable'
      return {ok:true,result:{snapshot:snapshot(id)}}
    }
    if (action === 'inspect') {
      // Cleaning detaches the Ironic VIF reference before returning its snapshot.
      state.vifs=[]
      return { ok:true, result:{ inventory:inventory(profile), snapshot:snapshot(id),
        refreshInventory:payload.refreshInventory, storageMode:payload.storageMode } }
    }
    if (action === 'erase') return { ok:true, result:{ storageMode:payload.storageMode, raidCreated:payload.storageMode==='raid1',
      snapshot:snapshot(id), receiptDirectory:'synthetic' } }
    if (action === 'set_ip') {
      state.vifs = []
      return {ok:true, jobId:payload.jobId, expected:payload.expected, nodeUuid:id, ip:payload.expected.newIp}
    }
    if (action === 'ready') {
      state.vifs = [{ID:randomUUID()}]
      state.node.provision_state='available'
      return {ok:true,result:{snapshot:snapshot(id),vif:state.vifs[0].ID}}
    }
    if (action === 'deploy') {
      state.node.provision_state='active'
      return {ok:true,result:{snapshot:snapshot(id)}}
    }
    assert.fail('Unexpected synthetic bridge action: '+action)
  } })
  function open() {
    root = new Store(join(folder,'fleet.sqlite'))
    const legacy = new Controller({store:root,profile:template,bridge:bridge(template),
      machine:{disks:[],gpus:[]},assets:[],hardwareEnabled:true})
    const previous = process.env.AIDC_PILOT_NODE
    process.env.AIDC_PILOT_NODE='0'
    try { fleet = new Fleet({legacy,folder,bridgeFactory:bridge,hardwareEnabled:true,...flags,...options}) }
    finally { if(previous===undefined)delete process.env.AIDC_PILOT_NODE;else process.env.AIDC_PILOT_NODE=previous }
    fleet.autoDeployChain?.stop()
    fleet.autoDeployChain = new BatchAutoDeploy(fleet,{now:time,pollMs:60_000})
    fleet.dispatcher = new BatchDispatcher(fleet,{pollMs:60_000,now:time})
  }
  function close() { fleet.shutdown(); fleet.closeChildren(); root.close() }
  open()
  root.set('registeredNodes',rows)
  const node = index => fleet.node(rows[index].profile.nodeUuid)
  for (const [i,row] of rows.entries()) {
    fleet.attach(row)
    if (!available.includes(i)) record(node(i),'prepare')
  }
  const input = { imageId:image.id, template:'#cloud-config\n', namingRule:{prefix:'syn-',startIndex:8,padWidth:2},
    concurrency:2, members:rows.map(({profile}, index) => ({
      nodeUuid:profile.nodeUuid, storageMode:raid?'raid1':'direct',
      storageTarget:{kind:raid?'raid':'disk',memberWwns:profile.disks.slice(0,raid?2:1).map(d=>d.wwn)},
      ...(withIp && index===0 ? {ip:'10.89.7.55'} : {}),
    })) }
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve()
    fleet.autoDeployChain.stop()
    fleet.dispatcher.stop()
    await Promise.allSettled(fleet.dispatcher.tasks.values())
    await when(()=>[...fleet.controllers.values()].every(c=>!c.refreshPromise && !c.catalogPromise && c.timers.size===0))
    close()
    rmSync(folder,{recursive:true})
  })
  const chain = () => fleet.autoDeployChain
  const state = id => chain().get(id)
  async function make() {
    const result = await chain().plan(input,operator)
    assert.equal(result.eligible,true,JSON.stringify(result.nodes))
    return result.plan
  }
  async function begin(plan) { return (await chain().confirm(consent(plan ?? await make()),operator)).chainId }
  async function settle(id) {
    const { batchId } = state(id).steps.at(-1)
    await chain().advance()
    return when(()=> {
      const batch = fleet.batchGet(batchId)
      return terminal.has(batch.status) ? batch : null
    },()=>fleet.dispatcher.tick())
  }
  async function run(id, { restart=false, afterStep=()=>{} } = {}) {
    for(let i=0;i<7 && state(id).phase==='running';i++) {
      const stage = state(id).steps.at(-1).stage
      await settle(id)
      afterStep(stage)
      if(restart){close();open()}
      await Promise.all([chain().advance(),chain().advance(),chain().advance()])
    }
    assert.notEqual(state(id).phase,'running')
    return state(id)
  }
  return { input, rows, node, edits, calls, failures, snapshots, catalog, chain, state, make, begin, settle, run, gates, ipOverrides,
    get fleet(){return fleet}, jump(ms){offset=ms}, restart(){close();open()} }
}

for (const matches of [true,false]) test('T121 auto execute tracks only a confirmed exact saved template, match='+matches, async t => {
  const f=fixture(t,{count:1}), templates=f.fleet.batchConfigDriveTemplates()
  const marker='SYN_AUTO_TEMPLATE_801'
  let leakedToLog=false
  for (const method of ['log','info','warn','error']) t.mock.method(console,method,(...args)=>{
    leakedToLog ||= args.some(value=>String(value).includes(marker))
  })
  f.input.template='#cloud-config\n# '+marker+'\n'
  const saved=templates.mutate('create',undefined,{name:'Synthetic',text:f.input.template+(matches?'':'# changed\n')})
  const plan=await f.make(), value=consent(plan)
  assert.equal(templates.list().lastUsedId,null)
  await assert.rejects(f.chain().confirm({...value,overwriteDisks:false},operator),{code:'BATCH_CONSENT_REQUIRED'})
  assert.equal(templates.list().lastUsedId,null)
  const {chainId}=await f.chain().confirm(value,operator)
  assert.equal(templates.list().lastUsedId,matches?saved.id:null)
  const result=await f.run(chainId)
  assert.equal(result.phase,'completed')
  assert.equal(JSON.stringify({result,jobs:f.node(0).store.jobs()}).includes(marker),false)
  assert.equal(leakedToLog,false)
  assert.equal(templates.list().lastUsedId,matches?saved.id:null)
})

for (const withIp of [false,true]) test('native chain completes across every stage restart, IP='+withIp, async t => {
  const f=fixture(t,{withIp,leaveVif:withIp,raid:withIp}), id=await f.begin()
  const result=await f.run(id,{restart:true,afterStep(stage){
    if(withIp && stage==='erase'){
      const c=f.node(0), old=c.store.get('inventory')
      old.report.captured_at=new Date(Date.now()-31*60_000).toISOString()
      c.store.set('inventory',old)
    }
  }})
  assert.equal(result.phase,'completed',JSON.stringify(result.members))
  assert.deepEqual(result.steps.map(s=>s.stage),['prepare','inspect','erase','reinspect','ip','ready','deploy'])
  assert.equal(result.steps[0].status,'skipped')
  assert.equal(result.steps[3].status,withIp?'completed':'skipped')
  assert.equal(result.steps[4].status,withIp?'completed':'skipped')
  assert.equal(new Set(result.steps.flatMap(s=>s.batchId?[s.batchId]:[])).size,withIp?6:4)
  assert.equal(f.calls.filter(c=>c.action==='deploy').length,2)
  assert.equal(f.calls.filter(c=>c.action==='set_ip').length,withIp?1:0)
  assert.equal(f.fleet.batchAutoReserved(f.rows[0].profile.nodeUuid),false)
})

test('native chain deploys with an existing ConfigDrive that matches its frozen SHA',async t=>{
  const f=fixture(t,{count:1}), controller=f.node(0), plan=await f.make()
  const {nodeUuid,nodeName,hostname,expectedIp,mac,configDriveSha256}=plan.members[0]
  const rendered=renderBatchConfigDrives({templateUserData:f.input.template,
    nodes:[{nodeUuid,nodeName,ip:expectedIp,mac}],hostnames:[hostname]})
  assert.equal(rendered.ok,true)
  const {text,sha256}=rendered.items[0]
  assert.equal(sha256,configDriveSha256)
  const saved=controller.saveConfigDrive({text,expectedVersionId:controller.configDriveVersion().id,label:'keep'}).configDrive
  const replaced=controller.saveConfigDrive({text:text+'\n',expectedVersionId:saved.id,label:'batch:old'}).configDrive
  assert.notEqual(replaced.sha256,saved.sha256)
  const id=await f.begin(plan), result=await f.run(id)
  assert.equal(result.phase,'completed',JSON.stringify(result.members))
  const deploys=f.calls.filter(call=>call.action==='deploy')
  assert.equal(deploys.length,1)
  assert.equal(deploys[0].payload.configDriveSelection.id,saved.id)
  assert.equal(deploys[0].payload.configDriveSelection.sha256,configDriveSha256)
  assert.deepEqual(controller.configDriveVersions().map(version=>version.id),[saved.id])
})

test('single draft and automatic deployment use the same verified fleet network',async t=>{
  const f=fixture(t,{count:1})
  const c=f.node(0)
  const network={gateway:'10.0.0.248',dns:['10.0.0.45'],netmask:'255.255.252.0'}
  f.fleet.store.set(f.fleet.deploySubnet.networkKey,network)
  const single=JSON.parse((await c.readConfigDrive()).text).network_data
  assert.equal(single.networks[0].routes[0].gateway,network.gateway)
  assert.equal(single.networks[0].netmask,network.netmask)
  assert.deepEqual(single.services,[{type:'dns',address:network.dns[0]}])
  const plan=await f.make()
  const {nodeUuid,nodeName,hostname,expectedIp,mac,configDriveSha256}=plan.members[0]
  const expected=renderBatchConfigDrives({templateUserData:f.input.template,defaults:network,
    nodes:[{nodeUuid,nodeName,ip:expectedIp,mac}],hostnames:[hostname]})
  assert.equal(expected.items[0].sha256,configDriveSha256)
  assert.equal((await f.run(await f.begin(plan))).phase,'completed')
})

for (const [name,change] of Object.entries({
  extra:r=>r.disks.devices.push({...r.disks.devices[0],wwn:'extra',serial:'extra'}),
  missing:r=>r.disks.devices.pop(),
  serial:r=>r.disks.devices[0].serial='different',
  wwn:r=>r.disks.devices[0].wwn='different',
  incomplete:r=>r.coverage.disks='partial',
  wrongNode:r=>r.node_uuid=randomUUID(),
})) test('does not erase mismatched inspection '+name,async t=>{
  const f=fixture(t), rejected=f.rows[0].profile.nodeUuid
  f.edits.set(rejected,change)
  const id=await f.begin(), result=await f.run(id)
  assert.equal(result.phase,'partial')
  assert.deepEqual(result.members[0].exclusion,{nodeUuid:rejected,stage:'inspect',code:'AUTO_DISKS_MISMATCH',
    message:'本次盤點與核定的磁碟 WWN、序號或顆數不符'})
  assert.deepEqual(f.calls.filter(c=>c.action==='erase').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})

test('preflight excludes an unapproved new machine',async t=>{
  const f=fixture(t), c=f.node(0)
  c.profile={...c.profile,inventoryOnly:true,storageApproval:undefined}
  const res=await f.chain().preflight(f.input)
  assert.equal(res.nodes[0].eligible,false)
  assert.ok(res.nodes[0].reasons.some(r=>r.code==='AUTO_DISKS_NOT_APPROVED'))
  assert.equal(res.nodes[1].eligible,true)
})

test('parallel confirmation is idempotent, reserves members and rejects another chain',async t=>{
  const f=fixture(t), plan=await f.make(), other=await f.make(), value=consent(plan)
  const results=await Promise.all(Array.from({length:5},()=>f.chain().confirm(value,operator)))
  assert.deepEqual(results,Array(5).fill({chainId:plan.id}))
  assert.equal(f.fleet.batchDatabase().list(20).length,1)
  assert.equal(f.fleet.batchNodeReserved(f.rows[0].profile.nodeUuid),true)
  assert.throws(()=>f.fleet.assertBatchWritable(),{code:'BATCH_IN_PROGRESS'})
  await assert.rejects(f.chain().confirm(consent(other),operator),{code:'BATCH_IN_PROGRESS'})
})

for (const status of ['failed','unknown']) test('inspection '+status+' preserves native outcome semantics',async t=>{
  const f=fixture(t)
  f.failures.set(f.rows[0].profile.nodeUuid,{inspect:status})
  const id=await f.begin(), res=await f.run(id)
  assert.equal(res.phase,status==='unknown'?'stopped':'partial')
  assert.equal(f.calls.filter(c=>c.action==='erase').length,status==='unknown'?0:1)
  if(status==='unknown') {
    assert.equal(res.reason,'AUTO_RECONCILIATION_REQUIRED')
    assert.equal(f.fleet.batchNodeReserved(f.rows[0].profile.nodeUuid),true)
  }
})

for (const [minutes,reason] of [[31,'AUTO_STAGE_EXPIRED'],[721,'AUTO_CHAIN_EXPIRED']]) test('expires before new stage at '+minutes+' minutes',async t=>{
  const f=fixture(t), id=await f.begin()
  await f.settle(id)
  f.jump(minutes*60_000)
  await f.chain().advance()
  assert.equal(f.state(id).reason,reason)
  assert.equal(f.fleet.batchDatabase().list(20).length,1)
})

test('cancel between stages survives restart',async t=>{
  const f=fixture(t), id=await f.begin()
  await f.settle(id)
  assert.equal(f.chain().cancel(id,{}).phase,'cancelled')
  f.restart()
  await f.chain().advance()
  assert.equal(f.state(id).phase,'cancelled')
  assert.equal(f.fleet.batchDatabase().list(20).length,1)
})

test('frozen target drift excludes a machine before erase',async t=>{
  const f=fixture(t), id=await f.begin()
  await f.settle(id)
  const c=f.node(0)
  c.profile={...c.profile,storageApproval:{...c.profile.storageApproval,reportSha256:'c'.repeat(64)}}
  await f.chain().advance()
  const result=await f.run(id)
  assert.equal(result.members[0].exclusion.code,'BATCH_MEMBER_DRIFT')
  assert.deepEqual(f.calls.filter(c=>c.action==='erase').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})

test('catalogue changes after inspection exclude the member before erase',async t=>{
  const f=fixture(t), id=await f.begin(), nodeUuid=f.rows[0].profile.nodeUuid
  await f.settle(id)
  f.catalog.set(nodeUuid,{...f.rows[0].profile.approvedImages[0],name:'changed'})
  await f.chain().advance()
  const result=await f.run(id)
  assert.equal(result.members[0].exclusion.code,'BATCH_MEMBER_DRIFT')
  assert.equal(f.calls.some(c=>c.id===nodeUuid && c.action==='erase'),false)
})

test('T117 available members with VIFs change IP after inspection detaches both VIFs',async t=>{
  const f=fixture(t,{available:[0,1],withIp:true,leaveVif:[0,1]})
  f.input.members[1].ip='10.89.7.56'
  const plan=await f.make(), id=await f.begin(plan)
  const result=await f.run(id,{afterStep(stage){
    if(stage==='inspect') assert.ok([...f.snapshots.values()].every(snapshot=>snapshot.vifs.length===0))
  }})
  assert.equal(result.phase,'completed',JSON.stringify(result.members.map(m=>m.exclusion)))
  assert.equal(plan.releaseNetworkRequired,false)
  assert.ok(plan.members.every(m=>!m.releaseNetwork))
  const ipWrites=f.calls.filter(c=>c.action==='set_ip')
  assert.deepEqual(ipWrites.map(c=>c.payload.expected.newIp).sort(),['10.89.7.55','10.89.7.56'])
  for(const {payload} of ipWrites) {
    assert.equal(payload.releaseNetwork,false)
    assert.equal(payload.expected.state,'manageable')
    assert.equal(payload.expected.networkAttached,false)
    assert.equal(payload.expected.oldVif,null)
  }
  assert.equal(f.calls.filter(c=>c.action==='deploy').length,2)
})

test('T117 a VIF attached after inspection is outside the frozen IP observation',async t=>{
  const f=fixture(t,{withIp:true,leaveVif:true}), id=await f.begin(), nodeUuid=f.rows[0].profile.nodeUuid
  const result=await f.run(id,{afterStep(stage){
    if(stage==='erase')f.snapshots.get(nodeUuid).vifs=[{ID:randomUUID()}]
  }})
  assert.equal(result.members[0].exclusion.stage,'ip')
  assert.equal(result.members[0].exclusion.code,'BATCH_MEMBER_DRIFT')
  assert.equal(f.calls.some(c=>c.action==='set_ip'),false)
  assert.deepEqual(f.calls.filter(c=>c.action==='deploy').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})

for (const [label,override,code] of [
  ['subnet',{subnetCidr:'10.89.7.0/25'},'BATCH_MEMBER_DRIFT'],
  ['allocation pool',{allocationPools:[{start:'10.89.7.11',end:'10.89.7.100'}]},'BATCH_MEMBER_DRIFT'],
  ['gateway',{gatewayIp:'10.89.7.2'},'BATCH_MEMBER_DRIFT'],
  ['IP conflict',{reason:'IP_IN_USE_BY_PORT'},'IP_IN_USE_BY_PORT'],
]) test(`T117 rejects ${label} drift after inspection`,async t=>{
  const f=fixture(t,{count:1,withIp:true,leaveVif:true}), id=await f.begin()
  const result=await f.run(id,{afterStep(stage){
    if(stage==='erase')f.ipOverrides.set(f.rows[0].profile.nodeUuid,override)
  }})
  assert.equal(result.members[0].exclusion.stage,'ip')
  assert.equal(result.members[0].exclusion.code,code)
  assert.equal(f.calls.some(c=>['set_ip','ready','deploy'].includes(c.action)),false)
})

for (const withIp of [true,false]) test(`T117 initially detached node keeps IP behavior, IP change=${withIp}`,async t=>{
  const f=fixture(t,{count:1,available:[0],withIp}), plan=await f.make()
  assert.equal(plan.releaseNetworkRequired,false)
  const result=await f.run(await f.begin(plan))
  assert.equal(result.phase,'completed',JSON.stringify(result.members))
  assert.equal(result.steps.find(s=>s.stage==='ip').status,withIp?'completed':'skipped')
  assert.equal(f.calls.filter(c=>c.action==='set_ip').length,Number(withIp))
})

test('T117 a VIF replacement before auto confirmation still causes plan drift',async t=>{
  const f=fixture(t,{count:1,available:[0],withIp:true,leaveVif:true}), plan=await f.make()
  f.snapshots.get(f.rows[0].profile.nodeUuid).vifs=[{ID:randomUUID()}]
  await assert.rejects(f.begin(plan),{code:'BATCH_PLAN_DRIFT'})
  assert.deepEqual(f.calls,[])
})

test('mismatched second inspection excludes the member from ready and deploy',async t=>{
  const f=fixture(t), id=await f.begin(), nodeUuid=f.rows[0].profile.nodeUuid
  const result=await f.run(id,{afterStep(stage){
    if(stage!=='erase')return
    const c=f.node(0), old=c.store.get('inventory')
    old.report.captured_at=new Date(Date.now()-22*60_000).toISOString()
    c.store.set('inventory',old)
    f.edits.set(nodeUuid,report=>{report.disks.devices[0].serial='changed'})
  }})
  assert.equal(result.steps.find(step=>step.stage==='reinspect').status,'completed')
  assert.equal(result.members[0].exclusion.stage,'reinspect')
  assert.equal(result.members[0].exclusion.code,'AUTO_DISKS_MISMATCH')
  assert.equal(f.calls.some(c=>c.id===nodeUuid && ['ready','deploy'].includes(c.action)),false)
})

test('restart retires all unfinished W-20 phases once and admits the next auto deployment',async t=>{
  const f=fixture(t)
  const phases=['ip_running','ip_done','ready_running','completed']
  const insert=f.fleet.batchDatabase().db.prepare('INSERT INTO batch_chains(id,plan,phase) VALUES(?,?,?)')
  for (const phase of phases) insert.run(phase,'{}',phase)
  const warning=t.mock.method(console,'warn',()=>{})
  f.restart()
  const rows=f.fleet.batchDatabase().db.prepare('SELECT id,phase,reason FROM batch_chains ORDER BY rowid').all()
  assert.deepEqual(rows.map(row=>[row.id,row.phase,row.reason]),phases.map(phase=>phase==='completed'
    ? [phase,phase,null] : [phase,'stopped','W20_RETIRED']))
  f.restart()
  assert.equal(warning.mock.calls.filter(call=>String(call.arguments[0]).includes('W-20')).length,1)
  assert.equal(f.calls.length,0)
  const plan=await f.make()
  assert.ok((await f.chain().confirm(consent(plan),operator)).chainId)
})

test('report replacement after erase confirmation is caught at native admission',async t=>{
  const f=fixture(t), id=await f.begin()
  await f.settle(id)
  await f.chain().advance()
  const c=f.node(0), report=c.store.get('inventory')
  report.report.disks.devices[0].serial='replacement'
  c.store.set('inventory',report)
  const result=await f.run(id)
  assert.equal(result.members[0].exclusion.code,'AUTO_DISKS_MISMATCH')
  assert.deepEqual(f.calls.filter(c=>c.action==='erase').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})

test('master batch switch disables auto deployment with IP',async t=>{
  const f=fixture(t,{withIp:true,options:{batchEnabled:false}})
  await assert.rejects(f.chain().preflight(f.input),{status:404,code:'BATCH_ACTION_DISABLED'})
  f.fleet.batchEnabled=false
  await assert.rejects(f.chain().plan(f.input,operator),{status:404,code:'BATCH_ACTION_DISABLED'})
})

test('HTTP contracts, private plan input, feature gating and exception masking',async t=>{
  const f=fixture(t)
  const csrf='synthetic-csrf'
  const auth={getSessionFromRequest:req=>req.headers.cookie?{username:operator,csrf}:null}
  const server=createApi(f.fleet,{port:0,auth})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const call=(route,value,method='POST',token=csrf)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:'/demo-api/batch/auto-deploy/'+route,method,
      headers:{Cookie:'synthetic','Content-Type':'application/json','X-Demo-CSRF':token}},res=>{
      const chunks=[]
      res.on('data',chunk=>chunks.push(chunk))
      res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}))
    })
    req.on('error',reject)
    req.end(value===undefined?undefined:JSON.stringify(value))
  })
  assert.equal((await call('preflight',f.input,'POST','wrong')).status,403)
  assert.equal((await call('preflight',f.input)).body.eligible,true)
  const result=await call('plans',f.input)
  assert.equal(result.status,200)
  assert.equal(result.body.plan.template,undefined)
  assert.equal(result.body.plan.request,undefined)
  assert.equal((await call('execute',{...consent(result.body.plan),overwriteDisks:false})).status,400)
  const exec=await call('execute',consent(result.body.plan))
  assert.equal(exec.status,202)
  const {chainId}=exec.body
  assert.equal((await call(chainId,undefined,'GET')).body.steps.at(-1).stage,'inspect')
  assert.equal((await call(chainId+'/cancel',{})).body.phase,'cancelled')
  assert.equal(f.calls.length,0)
  t.mock.method(f.chain(),'plan',()=>{throw new Error('SYN_INTERNAL')})
  const fault=await call('plans',f.input)
  assert.equal(fault.status,500)
  assert.doesNotMatch(JSON.stringify(fault.body),/SYN_INTERNAL/)
  f.fleet.batchEnabled=false
  assert.equal((await call('preflight',f.input)).status,404)
  assert.equal((await call(chainId,undefined,'GET')).status,404)
})

for (const value of [null,'invalid']) test('invalid child timestamp stops without reporting expiry: '+value,async t=>{
  const f=fixture(t,{count:1}), id=await f.begin(), batch=await f.settle(id)
  f.fleet.batchDatabase().db.prepare('UPDATE batch_members SET finished_at=? WHERE batch_id=?').run(value,batch.batchId)
  await f.chain().advance()
  assert.equal(f.state(id).phase,'stopped')
  assert.equal(f.state(id).reason,'AUTO_STAGE_FAILED')
  assert.equal(f.state(id).steps.filter(step=>step.batchId).length,1)
})

async function runningStage(t,{count=1,phase='inspect'}={}) {
  const f=fixture(t,{count,available:phase==='prepare'?[0]:[]}), gate=Promise.withResolvers()
  f.gates.set(phase,gate)
  const id=await f.begin(), {batchId}=f.state(id).steps.at(-1)
  await f.chain().advance()
  await when(()=>f.fleet.batchGet(batchId).counts.running===count,()=>f.fleet.dispatcher.tick())
  return { f,id,batchId,gate }
}

test('overall expiry cancels a running native batch and prevents any later stage',async t=>{
  const {f,id,batchId,gate}=await runningStage(t)
  f.jump(721*60_000)
  await f.chain().advance()
  assert.equal(f.state(id).phase,'stopped')
  assert.equal(f.state(id).reason,'AUTO_CHAIN_EXPIRED')
  assert.equal(f.fleet.batchGet(batchId).status,'draining')
  assert.ok(f.fleet.batchGet(batchId).cancelledAt)
  assert.equal(f.fleet.batchNodeReserved(f.rows[0].profile.nodeUuid),true)
  gate.resolve()
  await f.settle(id)
  await f.chain().advance()
  assert.equal(f.state(id).steps.filter(step=>step.batchId).length,1)
  assert.deepEqual(f.calls.map(c=>c.action),['inspect'])
})

test('tick stops on unknown while another admitted member is still draining',async t=>{
  // Disable the immediate notification to exercise the tick's fallback.
  const {f,id,batchId,gate}=await runningStage(t,{count:2})
  const store=f.fleet.batchDatabase(), first=f.fleet.batchGet(batchId).members[0]
  t.mock.method(store,'stopAutoChain',()=>{})
  store.settle(batchId,first.memberId,'unknown','BATCH_JOB_UNKNOWN',true)
  assert.equal(f.fleet.batchGet(batchId).status,'draining')
  assert.equal(f.state(id).phase,'running')
  await f.chain().advance()
  assert.equal(f.state(id).reason,'AUTO_RECONCILIATION_REQUIRED')
  assert.equal(f.fleet.batchNodeReserved(first.nodeUuid),true)
  gate.resolve()
  await f.settle(id)
  await f.chain().advance()
  assert.equal(f.state(id).steps.filter(step=>step.batchId).length,1)
})

for (const [stage,action] of [['ip','set_ip'],['ready','ready'],['deploy','deploy']]) {
  test(stage+' unknown fences the node and stops the chain end-to-end',async t=>{
    const f=fixture(t,{count:1,withIp:stage==='ip'}), nodeUuid=f.rows[0].profile.nodeUuid
    f.failures.set(nodeUuid,{[action]:'unknown'})
    const id=await f.begin(), result=await f.run(id)
    const native=result.steps.at(-1)
    assert.equal(native.stage,stage)
    assert.equal(native.batch.status,'needs_reconciliation')
    assert.equal(native.batch.members[0].status,'unknown')
    assert.equal(result.phase,'stopped')
    assert.equal(result.reason,'AUTO_RECONCILIATION_REQUIRED')
    assert.equal(f.fleet.batchNodeReserved(nodeUuid),true)
    assert.equal(f.fleet.batchDatabase().recoveryMembers(native.batchId)[0].reserved,1)
    await f.chain().advance()
    assert.deepEqual(f.state(id).steps,result.steps)
  })
}

for (const phase of ['inspect','prepare']) test('restart during running '+phase+' stops the chain even after successful reconciliation',async t=>{
  const {f,id,batchId}=await runningStage(t,{phase})
  const {jobId,nodeUuid}=f.fleet.batchGet(batchId).members[0]
  // A process restart drops the old worker response. Leave its synthetic
  // promise pending and out of teardown's gate release list.
  f.gates.delete(phase)
  f.restart()
  assert.equal(f.fleet.batchGet(batchId).status,'paused_restart')
  assert.equal(f.state(id).phase,'stopped')
  assert.equal(f.state(id).reason,'AUTO_RECONCILIATION_REQUIRED')
  assert.equal(f.fleet.batchNodeReserved(nodeUuid),true)

  const recovered=f.node(0)
  const resume=t.mock.method(recovered,'resumeJob',async persistedId=>{
    assert.equal(persistedId,jobId)
    recovered.store.status(persistedId,'completed','Synthetic receipt verified')
  })
  await f.fleet.batchReconcile(batchId)
  assert.equal(resume.mock.callCount(),1)
  assert.equal(f.fleet.batchGet(batchId).status,'completed')
  assert.equal(f.fleet.batchNodeReserved(nodeUuid),false)
  await f.chain().advance()
  assert.equal(f.state(id).phase,'stopped')
  assert.equal(f.state(id).steps.filter(step=>step.batchId).length,1)
  assert.deepEqual(f.calls.map(c=>c.action),[phase])
})


for (const available of [[0,1],[0]]) test('available members prepare before inspect, selection '+available.join(','),async t=>{
  const f=fixture(t,{available,withIp:true,leaveVif:true})
  const preflight=await f.chain().preflight(f.input)
  assert.ok(preflight.eligible,JSON.stringify(preflight.nodes))
  assert.deepEqual(preflight.nodes.map(m=>m.prepareRequired),[available.includes(0),available.includes(1)])
  const plan=await f.make()
  assert.deepEqual(plan.members.map(m=>[m.initialProvisionState,m.initialPowerState]),
    [0,1].map(i=>[available.includes(i)?'available':'manageable','power off']))
  const id=await f.begin(plan)
  const first=f.state(id)
  assert.equal(first.steps[0].stage,'prepare')
  assert.equal(first.steps[0].batch.forceOffFallback,false)
  assert.deepEqual(first.steps[0].batch.members.map(m=>m.nodeUuid),available.map(i=>f.rows[i].profile.nodeUuid))
  const completed=await f.run(id,{restart:true})
  assert.equal(completed.phase,'completed',JSON.stringify(completed.members))
  assert.deepEqual(f.calls.slice(0,available.length).map(c=>c.action),available.map(()=> 'prepare'))
  assert.equal(f.calls.filter(c=>c.action==='inspect').length,2)
  assert.equal(f.calls.filter(c=>c.action==='deploy').length,2)
  assert.equal(f.calls.filter(c=>c.action==='set_ip').length,1)
  assert.deepEqual(completed.members.map(m=>m.prepareStatus),[0,1].map(i=>available.includes(i)?undefined:'skipped'))
})

test('preflight excludes unsafe starting states and residual deployment metadata',async t=>{
  const f=fixture(t,{count:2,available:[0]})
  const candidate=f.snapshots.get(f.rows[0].profile.nodeUuid).node
  const good={...candidate}
  for(const fields of [
    {provision_state:'active'},{power_state:'power on'},{maintenance:true},
    {provision_state:'deploying'},{provision_state:'cleaning'},{provision_state:'deploy failed'},
    {instance_uuid:randomUUID()},{allocation_uuid:randomUUID()},{instanceInfoHash:undefined},
    {instanceInfoHash:batchDigest({configdrive:'synthetic data'})},{target_provision_state:'manageable'},
    {deploy_step:{step:'deploy'}},
  ]){
    Object.assign(candidate,good,fields)
    const result=await f.chain().preflight(f.input)
    assert.equal(result.nodes[0].eligible,false,JSON.stringify(fields))
    assert.ok(result.nodes[0].reasons.some(r=>r.code==='AUTO_REQUIRES_MANAGEABLE_OFF'),JSON.stringify(result.nodes[0]))
    assert.equal(result.nodes[1].eligible,true)
    for(const key of Object.keys(fields)) if(!Object.hasOwn(good,key))delete candidate[key]
  }
  assert.equal(f.calls.length,0)
})

test('available member requires native prepare stage eligibility',async t=>{
  const f=fixture(t,{available:[0]})
  record(f.node(0),'prepare')
  const result=await f.chain().preflight(f.input)
  assert.ok(result.nodes[0].reasons.some(r=>r.code==='PREPARE_STAGE_UNAVAILABLE'))
  assert.equal(result.nodes[0].eligible,false)
})

for(const [outcome,phase] of [['verified-no-writes','partial'],['unknown','stopped'],['failed','stopped']]) {
  test('prepare '+outcome+' follows the native outcome rules',async t=>{
    const f=fixture(t,{available:[0]})
    const nodeUuid=f.rows[0].profile.nodeUuid
    f.failures.set(nodeUuid,{prepare:outcome})
    const id=await f.begin(), result=await f.run(id)
    assert.equal(result.phase,phase)
    assert.equal(result.steps[0].stage,'prepare')
    if(phase==='partial'){
      assert.equal(result.members[0].exclusion.stage,'prepare')
      assert.equal(result.members[0].exclusion.code,'BATCH_PREPARE_FAILED')
      assert.deepEqual(f.calls.filter(c=>c.action==='deploy').map(c=>c.id),[f.rows[1].profile.nodeUuid])
    } else {
      assert.equal(result.reason,'AUTO_RECONCILIATION_REQUIRED')
      assert.equal(f.fleet.batchNodeReserved(nodeUuid),true)
      assert.equal(result.steps.length,1)
    }
    assert.equal(f.calls.some(c=>c.id===nodeUuid && c.action==='inspect'),false)
  })
}

test('prepare entry rejects a changed starting state after confirmation',async t=>{
  const f=fixture(t,{available:[0]})
  const id=await f.begin(), nodeUuid=f.rows[0].profile.nodeUuid
  f.snapshots.get(nodeUuid).node.power_state='power on'
  const result=await f.run(id)
  assert.equal(result.members[0].exclusion.code,'BATCH_MEMBER_DRIFT')
  assert.equal(result.members[0].exclusion.stage,'prepare')
  assert.deepEqual(f.calls.filter(c=>c.id===nodeUuid),[])
  assert.deepEqual(f.calls.filter(c=>c.action==='deploy').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})

test('prior-version auto chain advances by stored stage, not obsolete index',async t=>{
  const f=fixture(t,{count:1}), id=await f.begin()
  await f.settle(id)
  const old=f.chain().read(id), {digest,...fields}=old.plan
  const members=fields.members.map(({initialProvisionState,initialPowerState,prepareRequired,...legacy})=>legacy)
  const plan={...fields,members}
  const state={...old.state,index:0,steps:old.state.steps.slice(1)}
  f.fleet.batchDatabase().db.prepare('UPDATE batch_auto_chains SET plan=?,state=? WHERE id=?')
    .run(JSON.stringify({...plan,digest:batchDigest(plan)}),JSON.stringify(state),id)
  f.restart()
  await f.chain().advance()
  const result=await f.run(id)
  assert.equal(result.phase,'completed')
  assert.equal(f.calls.filter(c=>c.action==='inspect').length,1)
  assert.equal(result.steps[1].stage,'erase')
})


function recycled(f, indexes) {
  return indexes.map(i=>{
    const c=f.node(i)
    record(c,'prepare')
    return record(c,'recycle')
  })
}

test('T141 auto deployment starts a fresh cycle after an early recycle without delivery',async t=>{
  const f=fixture(t,{count:1,available:[0]}), c=f.node(0)
  const planId=randomUUID(), jobId=randomUUID()
  c.store.plan({id:planId,action:'recycle',cycleNumber:1,earlyRecycle:true})
  c.store.begin({id:jobId,planId,action:'recycle',title:'recycle',idem:randomUUID()})
  c.store.status(jobId,'completed')
  const plan=await f.make()
  assert.equal(plan.members[0].startCycleRequired,true)
  const {chainId}=await f.chain().confirm(consent(plan),operator)
  assert.equal(c.store.cycleNumber(),2)
  assert.equal(c.store.get('cycleArchives')[0].recycleJobId,jobId)
  assert.equal((await f.run(chainId)).phase,'completed')
})

function assertNoAdmission(f, plan) {
  assert.equal(f.chain().read(plan.id).phase,null)
  const store=f.fleet.batchDatabase()
  assert.equal(store.list(20).length,0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM batch_auto_reservations').get().count,0)
  assert.deepEqual(f.calls,[])
}

for (const completed of [[0,1],[0]]) test('recycled nodes start a cycle before native prepare, members '+completed.join(','),async t=>{
  const f=fixture(t,{available:[0,1]}), recycleJobs=recycled(f,[0,1])
  const currentCycles=[0,1].map(i=>completed.includes(i)?1:2)
  for (const i of [0,1]) if (currentCycles[i] === 2)
    f.node(i).startCycle({expectedCycleNumber:1,confirmed:true})
  f.node(0).store.set('storageReceipt',{mode:'direct',marker:'previous receipt'})
  assert.equal(f.node(0).state().stages.find(s=>s.id==='prepare').status,'completed')
  const result=await f.chain().preflight(f.input)
  assert.equal(result.eligible,true,JSON.stringify(result.nodes))
  assert.deepEqual(result.nodes.map(n=>n.startCycleRequired),[0,1].map(i=>completed.includes(i)))
  assert.deepEqual([0,1].map(i=>f.node(i).store.cycleNumber()),currentCycles)
  assert.deepEqual(f.node(0).store.get('cycleArchives',[]),[])
  assert.equal(f.node(0).store.get('storageReceipt').marker,'previous receipt')
  const plan=await f.make()
  assert.deepEqual(plan.members.map(m=>[m.startCycleRequired,m.expectedCycleNumber,m.cycleNumber]),
    [0,1].map(i=>[completed.includes(i),currentCycles[i],2]))

  const confirmation=consent(plan)
  const confirmed=await Promise.all([f.chain().confirm(confirmation,operator),f.chain().confirm(confirmation,operator)])
  const {chainId}=confirmed[0]
  assert.deepEqual(confirmed,[{chainId},{chainId}])
  const prepare=f.state(chainId).steps[0].batch
  assert.equal(prepare.action,'batch_prepare')
  for(const i of [0,1]){
    const c=f.node(i), archive=c.store.get('cycleArchives',[])
    assert.equal(c.store.cycleNumber(),2)
    assert.equal(prepare.members[i].cycleNumber,2)
    assert.equal(archive.length,1)
    assert.equal(archive[0].recycleJobId,recycleJobs[i])
  }
  assert.equal(f.node(0).store.get('cycleArchives')[0].storageReceipt.marker,'previous receipt')
  assert.equal(f.node(0).store.get('storageReceipt'),null)
  const done=await f.run(chainId,{restart:true})
  assert.equal(done.phase,'completed',JSON.stringify(done.members))
  assert.equal(f.calls.filter(c=>c.action==='deploy').length,2)
  assert.deepEqual(await f.chain().confirm(confirmation,operator),{chainId})
  assert.equal(f.node(0).store.cycleNumber(),2)
})

for(const change of ['cycle','unknown','running']) test('confirmation is all or none after '+change+' drift on one member',async t=>{
  const f=fixture(t,{available:[0,1]})
  recycled(f,[0,1])
  const plan=await f.make()
  const chain=f.chain(), observe=chain.observe.bind(chain)
  t.mock.method(chain,'observe',async request=>{
    const observations=await observe(request)
    if(change==='cycle')f.node(1).startCycle({expectedCycleNumber:1,confirmed:true})
    else record(f.node(1),'prepare',change)
    return observations
  })
  await assert.rejects(chain.confirm(consent(plan),operator),{code:'BATCH_PLAN_DRIFT'})
  assert.deepEqual([0,1].map(i=>f.node(i).store.cycleNumber()),[1,change==='cycle'?2:1])
  assert.deepEqual(f.node(0).store.get('cycleArchives',[]),[])
  assertNoAdmission(f,plan)
})

test('native prepare confirmation error rolls back every cycle and the batch admission',async t=>{
  const f=fixture(t,{available:[0,1]})
  recycled(f,[0,1])
  const plan=await f.make(), value=consent(plan), store=f.fleet.batchDatabase()
  const confirm=store.confirmInTransaction.bind(store)
  const fault=t.mock.method(store,'confirmInTransaction',(...args)=>{
    const admitted=confirm(...args)
    assert.equal(store.get(admitted.batchId).action,'batch_prepare')
    assert.deepEqual(store.get(admitted.batchId).members.map(m=>m.cycleNumber),[2,2])
    throw new Error('Synthetic fault after native confirmation')
  })
  await assert.rejects(f.chain().confirm(value,operator),/Synthetic fault after native confirmation/)
  assertNoAdmission(f,plan)
  for(const i of [0,1]){
    assert.equal(f.node(i).store.cycleNumber(),1)
    assert.deepEqual(f.node(i).store.get('cycleArchives',[]),[])
    assert.equal(f.node(i).store.cycleCompletion().canStartNext,true)
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM batch_plans').get().count,0)
  fault.mock.restore()
  const result=await f.chain().confirm(value,operator)
  assert.equal(f.state(result.chainId).steps[0].stage,'prepare')
  assert.deepEqual([0,1].map(i=>f.node(i).store.cycleNumber()),[2,2])
})

test('unknown in prepare keeps the newly committed cycle intact',async t=>{
  const f=fixture(t,{count:1,available:[0]})
  recycled(f,[0])
  f.failures.set(f.rows[0].profile.nodeUuid,{prepare:'unknown'})
  const id=await f.begin(), result=await f.run(id)
  assert.equal(result.phase,'stopped')
  assert.equal(f.node(0).store.cycleNumber(),2)
  assert.equal(f.node(0).store.get('cycleArchives').length,1)
})

for (const status of ['running','completed','failed']) test('decommission '+status+' denies automatic cycle rollover',async t=>{
  const f=fixture(t,{count:1,available:[0]})
  recycled(f,[0])
  record(f.node(0),'decommission',status)
  const result=await f.chain().preflight(f.input)
  assert.equal(result.eligible,false)
  assert.deepEqual(result.nodes[0].reasons[0],{
    code:'AUTO_CYCLE_DECOMMISSIONED',message:'這台機器已退出或正在退出，不能開始新一輪',
  })
  assert.equal(result.nodes[0].startCycleRequired,false)
  assert.equal(f.node(0).store.cycleNumber(),1)
})


test('a database approval reaches auto deployment, native batch and single-node execution',async t=>{
  const f=fixture(t,{count:1})
  const image={id:randomUUID(),name:'synthetic database OS',sha512:'c'.repeat(128),approvalSource:'Demo 操作者核准'}
  const candidate={...image,status:'active',containerFormat:'bare',diskFormat:'qcow2',hashAlgo:'sha512',
    architecture:'x86_64',osDistro:'rocky',wholeDiskCompatible:true,rootfsUuid:null}
  const approvals=f.fleet.imageApprovals
  const loader=t.mock.method(f.fleet.legacy.bridge,'invoke',async()=>({ok:true,images:[candidate]}))
  f.input.imageId=image.id
  f.catalog.set(f.node(0).profile.nodeUuid,image)
  assert.equal((await f.chain().preflight(f.input)).eligible,false)
  await approvals.list('session')
  await approvals.approve({imageId:image.id,distro:'rocky',variant:'base',raid1:false},operator,'session')
  loader.mock.restore()
  const node=f.node(0)
  node.store.set('catalog',{images:[],checkedAt:null})
  await f.fleet.batchRefresh([node.profile.nodeUuid],image.id)
  assert.ok(node.state().catalog.images.some(i=>i.id===image.id))
  const id=await f.begin()
  assert.throws(()=>approvals.revoke(image.id),/批次部署/)
  assert.equal((await f.run(id)).phase,'completed')
  assert.equal(f.calls.filter(c=>c.action==='deploy').length,1)
  approvals.revoke(image.id)
  assert.ok(!f.node(0).state().catalog.images.some(i=>i.id===image.id))
  await assert.rejects(f.node(0).prepare('deploy',image.id),/白名單|目前不可|已完成|上一/)
})

test('T163 auto chain moves one member to a secondary subnet and deploys each with its own subnet ConfigDrive',async t=>{
  const A='aaaaaaaa-0000-4000-8000-00000000000a', B='bbbbbbbb-0000-4000-8000-00000000000b'
  const netA={gateway:'10.89.7.1',dns:['10.89.7.53'],netmask:'255.255.255.0'}
  const netB={gateway:'10.89.8.1',dns:['10.89.8.53'],netmask:'255.255.255.128'}
  const f=fixture(t,{subnets:[A,A],primarySubnet:A})
  f.fleet.store.set(f.fleet.deploySubnet.networkKey,netA)
  f.fleet.store.set('deploySubnetObserved:'+B,netB)
  f.input.members[0].ip='10.89.8.55'
  f.input.members[0].subnetId=B.toUpperCase()
  const preflight=await f.chain().preflight(f.input)
  assert.equal(preflight.eligible,true,JSON.stringify(preflight.nodes.map(n=>n.reasons)))
  assert.deepEqual(preflight.nodes.map(n=>[n.originalSubnetId,n.expectedSubnetId]),[[A,B],[A,A]])
  const plan=await f.make()
  assert.deepEqual(plan.members.map(m=>[m.originalSubnetId,m.expectedSubnetId]),[[A,B],[A,A]])
  const expected=plan.members.map((m,i)=>renderBatchConfigDrives({templateUserData:f.input.template,defaults:i?netA:netB,
    nodes:[{nodeUuid:m.nodeUuid,nodeName:m.nodeName,ip:m.expectedIp,mac:m.mac}],hostnames:[m.hostname]}).items[0].sha256)
  assert.deepEqual(plan.members.map(m=>m.configDriveSha256),expected)
  const result=await f.run(await f.begin(plan))
  assert.equal(result.phase,'completed',JSON.stringify(result.members.map(m=>m.exclusion)))
  assert.equal(result.steps.find(s=>s.stage==='ip').status,'completed')
  const ipWrites=f.calls.filter(c=>c.action==='set_ip')
  assert.deepEqual(ipWrites.map(c=>[c.id,c.payload.expected.subnetId]),[[f.rows[0].profile.nodeUuid,B]])
  assert.deepEqual([0,1].map(i=>f.node(i).profile.subnet),[B,A])
  const deploys=f.calls.filter(c=>c.action==='deploy')
  assert.equal(deploys.length,2)
  for (const [i,m] of plan.members.entries())
    assert.equal(deploys.find(c=>c.id===m.nodeUuid).payload.configDriveSelection.sha256,expected[i])
})

test('T163 a subnet-only change still runs the IP stage and a foreign subnet move is excluded',async t=>{
  const A='aaaaaaaa-0000-4000-8000-00000000000a', B='bbbbbbbb-0000-4000-8000-00000000000b'
  const f=fixture(t,{subnets:[A,A],primarySubnet:A})
  f.fleet.store.set('deploySubnetObserved:'+B,{gateway:'10.89.8.1',dns:[],netmask:'255.255.255.128'})
  f.input.members[0].subnetId=B
  const plan=await f.make()
  assert.equal(plan.members[0].expectedIp,plan.members[0].originalIp)
  assert.equal(plan.members[0].expectedSubnetId,B)
  const id=await f.begin(plan)
  // The node moved off its original subnet outside the chain before the IP stage.
  const result=await f.run(id,{afterStep(stage){ if(stage==='inspect') f.node(0).profile={...f.node(0).profile,subnet:'cccccccc-0000-4000-8000-00000000000c'} }})
  assert.equal(result.members.find(m=>m.nodeUuid===f.rows[0].profile.nodeUuid).exclusion.code,'BATCH_MEMBER_DRIFT')
  assert.deepEqual(f.calls.filter(c=>c.action==='deploy').map(c=>c.id),[f.rows[1].profile.nodeUuid])
})
