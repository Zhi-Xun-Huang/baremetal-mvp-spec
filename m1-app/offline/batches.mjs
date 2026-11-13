// Local batch composition: pinned children, explicit canary release and independently reviewed waves.
// No parent hardware fence, automatic dispatch, or transaction around child execution.
import { randomUUID } from 'node:crypto'
import { digest } from './engine.mjs'
import { DomainError, requireRole, shape } from './policy.mjs'
import { deploymentScenarios } from './deployment-catalog.mjs'
import { RecipeService } from './recipes.mjs'
import { DeploymentCenter } from './deployments.mjs'
import { BatchAssets } from './batch-assets.mjs'
const newId = kind => 'sim-' + kind + '-' + randomUUID()
const simId = x => typeof x === 'string' && /^sim-[A-Za-z0-9-]{1,116}$/.test(x)
const keyOK = x => typeof x === 'string' && /^[A-Za-z0-9-]{8,100}$/.test(x)
const fail = (code, status = 409) => { throw new DomainError(code, status) }
const textOK = (x, max) => typeof x === 'string' && x.trim().length > 0 && x.length <= max && !/[<>\x00-\x1f\x7f-\x9f]/.test(x)
const idsOK = xs => Array.isArray(xs) && xs.length > 0 && xs.length <= 64 && xs.every(simId) && new Set(xs).size === xs.length
const source = v => ({ id: v.id, family_id: v.family_id, name: v.name, version: v.version, digest: v.digest })
const waveSemantic = w => ({ id: w.id, batch_id: w.batch_id, index: w.index, phase_index: w.phase_index, entries: w.entries.map(x => ({ deployment_id: x.deployment_id, node_id: x.node_id, plan_id: x.plan_id, plan_digest: x.plan_digest })) })
const batchSemantic = r => ({ title: r.title, customer: r.customer, recipe: r.recipe, choice: r.choice, refs: r.refs, members: r.members, canary_ids: r.canary_ids, limits: r.limits })
const terminal = ['succeeded','failed','blocked','cancelled']
function validateLimits(x) {
  shape(x,['global','per_rack','per_domain'],['global','per_rack','per_domain'])
  if (!Number.isSafeInteger(x.global) || x.global < 1 || x.global > 8 || !Number.isSafeInteger(x.per_rack) || x.per_rack < 1 || x.per_rack > 4 || x.per_domain !== 1) fail('SCHEMA_INVALID',422)
}
function validateInput(x) {
  shape(x,['title','customer','recipe_id','node_ids','canary_ids','limits','scenario','fault_node_id'],['title','customer','recipe_id','node_ids','canary_ids','limits','scenario'])
  if (!textOK(x.title,80) || !textOK(x.customer,40) || !simId(x.recipe_id) || !idsOK(x.node_ids) || !idsOK(x.canary_ids)) fail('SCHEMA_INVALID',422)
  validateLimits(x.limits)
  if (!deploymentScenarios.some(s => s.id === x.scenario) || !x.canary_ids.every(n => x.node_ids.includes(n))) fail('SCHEMA_INVALID',422)
  if (x.scenario === 'success' ? Object.hasOwn(x,'fault_node_id') : !simId(x.fault_node_id) || !x.node_ids.includes(x.fault_node_id)) fail('SCHEMA_INVALID',422)
  return { ...x, title:x.title.trim(), customer:x.customer.trim(), node_ids:[...x.node_ids].sort(), canary_ids:[...x.canary_ids].sort() }
}
function token(x, wave = false) {
  shape(x,wave ? ['wave_id','digest'] : ['digest'],wave ? ['wave_id','digest'] : ['digest'])
  if (typeof x.digest !== 'string' || !x.digest || (wave && !simId(x.wave_id))) fail('SCHEMA_INVALID',422)
}
export class BatchCenter {
  constructor(e) { this.e=e; this.assets=new BatchAssets(e); this.recipes=new RecipeService(e); this.d=new DeploymentCenter(e,{batchMode:true}) }
  record(id) {
    if (!simId(id)) fail('SCHEMA_INVALID',422)
    const r=this.e.must('batch',id)
    const fields=['id','title','customer','recipe','choice','refs','members','canary_ids','limits','digest','created_by','created_at','approved_by','released_by','stopped','wave_ids']
    if (Object.keys(r).length!==fields.length || fields.some(k=>!Object.hasOwn(r,k)) || r.id!==id || !textOK(r.title,80) || !textOK(r.customer,40) || !Array.isArray(r.members) || r.members.length<1 || r.members.length>64 || !idsOK(r.canary_ids) || !Array.isArray(r.wave_ids) || r.wave_ids.length>2048 || r.wave_ids.some(w=>!simId(w)) || new Set(r.wave_ids).size!==r.wave_ids.length || typeof r.stopped!=='boolean' || r.created_by!=='sim-operator' || ![null,'sim-approver'].includes(r.approved_by) || ![null,'sim-approver'].includes(r.released_by)) fail('BATCH_CHANGED')
    validateLimits(r.limits)
    if (r.digest!==digest(batchSemantic(r))) fail('BATCH_CHANGED')
    const v=this.recipes.version(r.recipe.id)
    if (digest(source(v))!==digest(r.recipe) || digest(v.choice)!==digest(r.choice) || digest(v.refs)!==digest(r.refs)) fail('BATCH_CHANGED')
    const positions=new Map(this.assets.list().items.map(a=>[a.node_id,a]))
    const seen=new Set(),racks=new Map()
    for(const m of r.members){
      if (!m || !simId(m.node_id) || !simId(m.deployment_id) || seen.has(m.node_id)) fail('BATCH_CHANGED')
      seen.add(m.node_id)
      const a=positions.get(m.node_id), member=this.e.get('batch_member',m.deployment_id),child=this.d.record(m.deployment_id)
      const expected={node_id:a?.node_id,node_name:a?.node_name,asset_id:a?.asset_id,domain_id:a?.domain_id,customer:a?.customer,rack:a?.rack,asset_digest:a?.digest,deployment_id:m.deployment_id,scenario:m.scenario}
      if (!a || a.customer!==r.customer || digest(expected)!==digest(m) || !member || digest(member)!==digest({batch_id:id,node_id:m.node_id,asset_digest:a.digest}) || child.node_id!==m.node_id || child.scenario.id!==m.scenario || digest(child.recipe)!==digest(r.recipe) || digest(child.input)!==digest(r.choice) || digest(child.refs)!==digest(r.refs)) fail('BATCH_CHANGED')
      racks.set(m.rack,(racks.get(m.rack)??0)+(r.canary_ids.includes(m.node_id)?1:0))
    }
    if (!r.canary_ids.every(n=>seen.has(n)) || [...racks.values()].some(n=>n!==1)) fail('BATCH_CHANGED')
    return r
  }
  wave(r,id) {
    if (!r.wave_ids.includes(id)) fail('NOT_FOUND',404)
    const w=this.e.must('batch_wave',id)
    if(w.id!==id || w.batch_id!==r.id || !Number.isSafeInteger(w.index) || r.wave_ids[w.index]!==id || !Number.isSafeInteger(w.phase_index) || w.phase_index<0 || w.phase_index>8 || !['prepared','approved','running','completed','superseded'].includes(w.state) || !Array.isArray(w.entries) || !w.entries.length || w.entries.length>r.limits.global || new Set(w.entries.map(x=>x.deployment_id)).size!==w.entries.length || w.digest!==digest(waveSemantic(w))) fail('WAVE_DIGEST_MISMATCH')
    const rackCount=new Map(),domains=new Set()
    const entries=w.entries.map(entry=>{
      const m=r.members.find(m=>m.deployment_id===entry.deployment_id && m.node_id===entry.node_id)
      if(!m)fail('WAVE_DIGEST_MISMATCH')
      rackCount.set(m.rack,(rackCount.get(m.rack)??0)+1)
      if(rackCount.get(m.rack)>r.limits.per_rack || domains.has(m.domain_id))fail('WAVE_DIGEST_MISMATCH')
      domains.add(m.domain_id)
      const child=this.d.record(entry.deployment_id),attempt=child.phases[w.phase_index].attempts.find(a=>a.plan_id===entry.plan_id)
      if(!attempt || this.e.must('plan',entry.plan_id).digest!==entry.plan_digest || (entry.approval_id && entry.approval_id!==attempt.approval_id) || (entry.job_id && entry.job_id!==attempt.job_id))fail('WAVE_DIGEST_MISMATCH')
      return {...entry,approval_id:attempt.approval_id,job_id:attempt.job_id}
    })
    const allTerminal=entries.every(x=>x.job_id && terminal.includes(this.e.must('job',x.job_id).state))
    if((w.state==='completed'&&!allTerminal)||(w.state==='superseded'&&entries.some(x=>x.job_id))||(w.state==='prepared'&&(w.approved_by!==null||entries.some(x=>x.approval_id||x.job_id)))||(['approved','running','completed'].includes(w.state)&&(w.approved_by!=='sim-approver'||entries.some(x=>!x.approval_id))))fail('WAVE_DIGEST_MISMATCH')
    return {...w,entries,state:w.state==='superseded'?'superseded':allTerminal?'completed':w.state}
  }
  latest(r) { return r.wave_ids.length ? this.wave(r,r.wave_ids.at(-1)) : null }
  cohort(r) { return r.members.filter(m=>r.released_by ? !r.canary_ids.includes(m.node_id) : r.canary_ids.includes(m.node_id)) }
  health(r) {
    const runtime=this.e.runtimeStatus();if(runtime.blocked)return runtime.reason
    try{this.recipes.checkRefs(r)}catch(error){if(!(error instanceof DomainError))throw error;return error.code}
    if(r.released_by && r.members.some(m=>r.canary_ids.includes(m.node_id) && !this.d.get(m.deployment_id).accepted))return 'BATCH_CANARY_CHANGED'
    return null
  }
  pause(r) {
    for(const m of this.cohort(r)){const v=this.d.get(m.deployment_id);if(v.state==='stopped' || (v.state==='needs_attention' && !v.can_prepare))return v.blocked_reason??'BATCH_MEMBER_STOPPED'}
    return null
  }
  choose(r) {
    const candidates=this.cohort(r).map(m=>({m,v:this.d.get(m.deployment_id)})).filter(x=>x.v.current_index!==null)
    if(!candidates.length)return []
    const phase=Math.min(...candidates.map(x=>x.v.current_index))
    const selected=[],racks=new Map(),domains=new Set()
    for(const x of candidates.sort((a,b)=>a.m.node_id.localeCompare(b.m.node_id))){
      if(x.v.current_index!==phase || this.e.owner(this.e.must('node',x.m.node_id)) || !(x.v.can_prepare || x.v.can_approve) || (racks.get(x.m.rack)??0)>=r.limits.per_rack || domains.has(x.m.domain_id))continue
      selected.push(x);racks.set(x.m.rack,(racks.get(x.m.rack)??0)+1);domains.add(x.m.domain_id)
      if(selected.length===r.limits.global)break
    }
    return selected
  }
  get(id) {
    const r=this.record(id),runtime=this.e.runtimeStatus(),w=this.latest(r),health=this.health(r),pause=this.pause(r)
    const eligible=Boolean(r.approved_by && !r.stopped && !health)
    const cohortIds=new Set(this.cohort(r).map(m=>m.node_id))
    const members=r.members.map(m=>{
      const deployment=this.d.get(m.deployment_id),active=eligible && cohortIds.has(m.node_id)
      if(!active){deployment.can_prepare=false;deployment.can_approve=false;deployment.can_run=false;deployment.can_retry_acceptance=false;deployment.can_prepare_recovery=false;if(deployment.recovery){deployment.recovery.can_prepare=false;deployment.recovery.can_approve=false;deployment.recovery.can_run=false}}
      return {node_id:m.node_id,node_name:m.node_name,rack:m.rack,domain_id:m.domain_id,canary:r.canary_ids.includes(m.node_id),deployment}
    })
    const accepted=members.every(m=>m.deployment.accepted),canaries=members.filter(m=>m.canary).every(m=>m.deployment.accepted)
    const unfinished=w && !['completed','superseded'].includes(w.state)
    let waveReason=null
    if(unfinished)for(const x of w.entries){
      if(x.job_id){const job=this.e.must('job',x.job_id);if(!terminal.includes(job.state) && !['queued','running'].includes(job.state))waveReason=job.reason??'SUBMISSION_OUTCOME_UNKNOWN'}
      else try{this.e.validatePlan(this.e.must('plan',x.plan_id))}catch(error){if(!(error instanceof DomainError))throw error;waveReason??=error.code}
    }
    const blocked=health??pause??waveReason
    const state=r.stopped?'stopped':health||pause||waveReason?'needs_attention':accepted?'delivered':!r.approved_by?'awaiting_approval':canaries&&!r.released_by?'awaiting_release':r.released_by?'deploying':'canary'
    return {id:r.id,title:r.title,customer:r.customer,recipe:r.recipe,digest:r.digest,limits:r.limits,approved:Boolean(r.approved_by),released:Boolean(r.released_by),stopped:r.stopped,state,blocked_reason:blocked,runtime,members,wave:w,
      can_approve:!r.approved_by&&!r.stopped&&!health,can_release:eligible&&canaries&&!r.released_by,
      can_prepare:eligible&&!pause&&!unfinished&&this.choose(r).length>0,
      can_approve_wave:eligible&&!blocked&&w?.state==='prepared',can_run:eligible&&!blocked&&Boolean(w&&['approved','running'].includes(w.state)),
      can_supersede:eligible&&Boolean(unfinished&&w.entries.every(x=>!x.job_id)),can_stop:!r.stopped&&!accepted,created_at:r.created_at}
  }
  list() {return {items:this.e.all('batch').slice(-20).reverse().map(r=>this.get(r.id)),runtime:this.e.runtimeStatus()}}
  create(actorName,input,key) {
    const actor=requireRole(actorName,'operator'),x=validateInput(input)
    if(!keyOK(key))fail('IDEMPOTENCY_KEY_REQUIRED',422)
    const hash=digest(x)
    return this.e.tx(()=>{
      const admission=actor.id+':'+key,prior=this.e.get('batch_admission',admission)
      if(prior){if(prior.hash!==hash)fail('IDEMPOTENCY_CONFLICT');return this.get(prior.batch_id)}
      const recipe=this.recipes.usableVersion(x.recipe_id),positions=new Map(this.assets.list().items.map(a=>[a.node_id,a]))
      const selected=x.node_ids.map(n=>positions.get(n))
      if(selected.some(a=>!a || a.customer!==x.customer))fail('BATCH_CUSTOMER_MISMATCH')
      for(const rack of new Set(selected.map(a=>a.rack)))if(selected.filter(a=>a.rack===rack&&x.canary_ids.includes(a.node_id)).length!==1)fail('CANARY_SELECTION_INVALID')
      const id=newId('batch'),members=[]
      for(const a of selected){
        const scenario=x.fault_node_id===a.node_id?x.scenario:'success'
        const child=this.d.create(actorName,{title:x.title,node_id:a.node_id,recipe_id:recipe.id,scenario},'batch-child-'+id.slice(10)+'-'+members.length)
        const m={node_id:a.node_id,node_name:a.node_name,asset_id:a.asset_id,domain_id:a.domain_id,customer:a.customer,rack:a.rack,asset_digest:a.digest,deployment_id:child.id,scenario}
        members.push(m);this.e.put('batch_member',child.id,{batch_id:id,node_id:a.node_id,asset_digest:a.digest})
      }
      const r={id,title:x.title,customer:x.customer,recipe:source(recipe),choice:structuredClone(recipe.choice),refs:structuredClone(recipe.refs),members,canary_ids:x.canary_ids,limits:x.limits,digest:'',created_by:actor.id,created_at:this.e.time(),approved_by:null,released_by:null,stopped:false,wave_ids:[]}
      r.digest=digest(batchSemantic(r));this.e.put('batch',id,r);this.e.put('batch_admission',admission,{hash,batch_id:id});this.e.audit(actor.id,'batch_create',id,r.digest)
      return this.get(id)
    })
  }
  approve(actorName,id,input) {
    const actor=requireRole(actorName,'approver');token(input)
    this.e.tx(()=>{const r=this.record(id);if(r.digest!==input.digest)fail('BATCH_CHANGED');if(r.approved_by)return;if(!this.get(id).can_approve)fail(this.get(id).blocked_reason??'STATE_NOT_ALLOWED');r.approved_by=actor.id;this.e.put('batch',id,r);this.e.audit(actor.id,'batch_approve',id,r.digest)})
    return this.get(id)
  }
  release(actorName,id,input) {
    const actor=requireRole(actorName,'approver');token(input)
    this.e.tx(()=>{const r=this.record(id);if(r.digest!==input.digest)fail('BATCH_CHANGED');if(r.released_by)return;if(!this.get(id).can_release)fail(this.get(id).blocked_reason??'BATCH_CANARY_NOT_ACCEPTED');r.released_by=actor.id;this.e.put('batch',id,r);this.e.audit(actor.id,'batch_release',id,r.digest)})
    return this.get(id)
  }
  prepare(actorName,id,key) {
    const actor=requireRole(actorName,'operator');if(!keyOK(key))fail('IDEMPOTENCY_KEY_REQUIRED',422)
    this.e.tx(()=>{
      const r=this.record(id),admission=actor.id+':'+id+':'+key,prior=this.e.get('batch_wave_admission',admission)
      if(prior)return
      const view=this.get(id)
      if(!r.approved_by||r.stopped||this.health(r))fail(view.blocked_reason??'STATE_NOT_ALLOWED')
      if(view.wave&&!['completed','superseded'].includes(view.wave.state)){this.e.put('batch_wave_admission',admission,{wave_id:view.wave.id});return}
      if(!view.can_prepare)fail(view.blocked_reason??'STATE_NOT_ALLOWED')
      const chosen=this.choose(r),entries=[]
      for(const {m,v} of chosen){
        const p=v.can_prepare?this.d.prepare(actorName,m.deployment_id):v
        const attempt=this.d.record(m.deployment_id).phases[p.current_index].attempts.at(-1),plan=this.e.must('plan',attempt.plan_id)
        this.e.validatePlan(plan)
        entries.push({deployment_id:m.deployment_id,node_id:m.node_id,plan_id:plan.id,plan_digest:plan.digest,approval_id:attempt.approval_id,job_id:null})
      }
      const w={id:newId('batch-wave'),batch_id:id,index:r.wave_ids.length,phase_index:chosen[0].v.current_index,digest:'',state:'prepared',entries,created_at:this.e.time(),approved_by:null}
      w.digest=digest(waveSemantic(w));this.e.put('batch_wave',w.id,w);r.wave_ids.push(w.id);this.e.put('batch',id,r);this.e.put('batch_wave_admission',admission,{wave_id:w.id});this.e.audit(actor.id,'batch_wave_prepare',w.id,w.digest)
    })
    return this.get(id)
  }
  checkedWave(id,input) {token(input,true);const r=this.record(id),w=this.wave(r,input.wave_id);if(w.digest!==input.digest)fail('WAVE_DIGEST_MISMATCH');return {r,w}}
  approveWave(actorName,id,input) {
    const actor=requireRole(actorName,'approver')
    this.e.tx(()=>{
      const {r,w}=this.checkedWave(id,input)
      if(w.id!==r.wave_ids.at(-1))fail('WAVE_STATE_NOT_ALLOWED')
      if(w.state==='approved'||w.state==='completed')return
      const view=this.get(id);if(!view.can_approve_wave)fail(view.blocked_reason??'WAVE_STATE_NOT_ALLOWED')
      for(const x of w.entries){const child=this.d.record(x.deployment_id),a=child.phases[w.phase_index].attempts.at(-1);if(a.plan_id!==x.plan_id||a.job_id)fail('WAVE_DIGEST_MISMATCH');this.e.validatePlan(this.e.must('plan',x.plan_id));if(!this.d.get(child.id).can_approve)fail('WAVE_STATE_NOT_ALLOWED')}
      for(const x of w.entries){this.d.approve(actorName,x.deployment_id);x.approval_id=this.d.record(x.deployment_id).phases[w.phase_index].attempts.at(-1).approval_id}
      w.state='approved';w.approved_by=actor.id;this.e.put('batch_wave',w.id,w);this.e.audit(actor.id,'batch_wave_approve',w.id,w.digest)
    })
    return this.get(id)
  }
  run(actorName,id,input) {
    const actor=requireRole(actorName,'operator'),{r,w}=this.checkedWave(id,input)
    if(w.state==='completed')return this.get(id)
    if(w.id!==r.wave_ids.at(-1)||!['approved','running'].includes(w.state))fail('WAVE_STATE_NOT_ALLOWED')
    const initial=this.get(id);if(!initial.can_run)fail(initial.blocked_reason??'APPROVAL_REQUIRED')
    for(const x of w.entries){
      const fresh=this.get(id);if(!fresh.can_run)break
      const binding=this.wave(this.record(id),w.id).entries.find(a=>a.plan_id===x.plan_id)
      if(binding.job_id && terminal.includes(this.e.must('job',binding.job_id).state))continue
      const child=this.d.record(x.deployment_id),v=this.d.get(child.id),a=child.phases[w.phase_index].attempts.at(-1)
      if(v.current_index!==w.phase_index||a?.plan_id!==x.plan_id||!a.approval_id||a.approval_id!==binding.approval_id)fail('WAVE_DIGEST_MISMATCH')
      this.d.run(actorName,child.id)
      this.e.tx(()=>{const current=this.wave(this.record(id),w.id);current.state=current.entries.every(a=>a.job_id&&terminal.includes(this.e.must('job',a.job_id).state))?'completed':'running';this.e.put('batch_wave',w.id,current);this.e.audit(actor.id,'batch_wave_run',w.id,x.node_id)})
    }
    return this.get(id)
  }
  supersedeWave(actorName,id,input) {
    const actor=requireRole(actorName,'operator')
    this.e.tx(()=>{const {r,w}=this.checkedWave(id,input);if(w.id!==r.wave_ids.at(-1)||!this.get(id).can_supersede||w.entries.some(x=>x.job_id||this.e.all('job').some(j=>j.plan_id===x.plan_id)))fail('WAVE_STATE_NOT_ALLOWED');w.state='superseded';this.e.put('batch_wave',w.id,w);this.e.audit(actor.id,'batch_wave_supersede',w.id,w.digest)})
    return this.get(id)
  }
  stop(actorName,id) {
    const actor=requireRole(actorName,'operator')
    this.e.tx(()=>{const r=this.record(id);if(r.stopped)return;for(const m of r.members){const v=this.d.get(m.deployment_id);if(v.current_index!==null&&!this.d.record(m.deployment_id).stopped)this.d.stop(actorName,m.deployment_id)}r.stopped=true;this.e.put('batch',id,r);this.e.audit(actor.id,'batch_stop',id)})
    return this.get(id)
  }
  childAction(actorName,id,input) {
    shape(input,['deployment_id','action','fault'],['deployment_id','action'])
    if(!simId(input.deployment_id)||!['recovery-prepare','recovery-approve','recovery-run','retry-acceptance'].includes(input.action)||(input.action==='recovery-prepare'?!['success','unknown-submit'].includes(input.fault):Object.hasOwn(input,'fault')))fail('SCHEMA_INVALID',422)
    requireRole(actorName,input.action==='recovery-approve'?'approver':'operator')
    const r=this.record(id),m=this.cohort(r).find(m=>m.deployment_id===input.deployment_id)
    if(!m||!r.approved_by||r.stopped)fail('BATCH_ACTION_REQUIRED')
    const health=this.health(r);if(health)fail(health)
    if(input.action==='recovery-prepare')this.d.prepareRecovery(actorName,m.deployment_id,{fault:input.fault})
    else if(input.action==='recovery-approve')this.d.approveRecovery(actorName,m.deployment_id)
    else if(input.action==='recovery-run')this.d.runRecovery(actorName,m.deployment_id)
    else this.d.prepare(actorName,m.deployment_id,true)
    return this.get(id)
  }
}
