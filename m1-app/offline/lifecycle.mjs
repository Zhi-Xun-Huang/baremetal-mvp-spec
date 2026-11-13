// Guided lifecycle for the local simulator. Each operation retains Engine approval/fence semantics.
// This service has no host connection or hardware adapter; a run advances only its one approved job.
import { randomUUID } from 'node:crypto'
import { digest } from './engine.mjs'
import { requireRole, shape, DomainError } from './policy.mjs'
import { RecipeService } from './recipes.mjs'
import { DeploymentCenter } from './deployments.mjs'
import { assertNotBatchNode } from './batch-policy.mjs'
import { NotificationQueue } from './notifications.mjs'

export const lifecycleStages = Object.freeze([
  { id: 'enroll', label: '入庫建檔', description: '選擇已登記機器與配方，建立生命週期紀錄。', operations: [] },
  { id: 'prepare', label: '回收至可管理', description: '結束現有部署，將機器轉回可管理狀態。', operations: ['deployment_release', 'node_manage'] },
  { id: 'inspect', label: '硬體盤點', description: '採集目前硬體與磁碟盤點。', operations: ['inventory_inspect'] },
  { id: 'storage', label: '磁碟擦除與 OS 儲存配置', description: '完整擦除、重新盤點，再依既有配方建立儲存配置。', operations: ['native_erase', 'inventory_inspect', 'raid_build'] },
  { id: 'network', label: '網路與部署準備', description: '轉為可供部署，並綁定部署網路。', operations: ['node_provide', 'vif_bind'] },
  { id: 'deploy', label: '部署作業系統', description: '依已核准的配方部署映像並開機。', operations: ['os_deploy'] },
  { id: 'accept', label: '開機與交付驗收', description: '核對固定驗收矩陣，不將開機視為驗收完成。', operations: ['acceptance_check'] },
  { id: 'recycle', label: '退役與回收入池', description: '結束部署、重新盤點與完整擦除，回到乾淨可管理狀態。', operations: ['deployment_release', 'node_manage', 'inventory_inspect', 'native_erase', 'inventory_inspect'] },
])
const active = job => ['queued', 'running'].includes(job?.state)
const destructive = operation => ['deployment_release', 'native_erase', 'raid_build', 'os_deploy'].includes(operation)
const simId = id => typeof id === 'string' && /^sim-[A-Za-z0-9-]{1,116}$/.test(id)
const changed = () => new DomainError('LIFECYCLE_CHANGED', 409)
const provenance = source => Object.fromEntries(['id', 'family_id', 'name', 'version', 'digest'].map(k => [k, source[k]]))
const semantic = r => ({ id: r.id, title: r.title, node_id: r.node_id, input: r.input, refs: r.refs, recipe: r.recipe })
const cycleSemantic = c => ({ cycle: c.cycle, stages: c.stages, refreshes: c.refreshes, created_at: c.created_at })

export class LifecycleCenter {
  constructor(engine) { this.e = engine; this.recipes = new RecipeService(engine); this.deployments = new DeploymentCenter(engine); this.notifications = new NotificationQueue(engine) }
  stagesFor(node) {
    return lifecycleStages.map(s => ({ id: s.id, operations: (s.id === 'prepare'
      ? node.provision === 'manageable' ? [] : node.provision === 'active' ? ['deployment_release', 'node_manage'] : ['node_manage']
      : s.operations).map(operation => ({ operation, attempts: [] })) }))
  }
  guard(r) {
    assertNotBatchNode(this.e, r.node_id)
    if (this.e.all('deployment').some(d => d.node_id === r.node_id && !d.stopped && this.deployments.current(d) >= 0)) throw new DomainError('DEPLOYMENT_EXISTS', 409)
  }
  validateCycle(r, cycle) {
    if (!Number.isSafeInteger(cycle.cycle) || cycle.cycle < 1 || !Array.isArray(cycle.stages) || cycle.stages.length !== lifecycleStages.length) throw changed()
    for (const [i, stage] of cycle.stages.entries()) {
      const expected = lifecycleStages[i]
      if (stage.id !== expected.id || !Array.isArray(stage.operations)) throw changed()
      const names = stage.operations.map(o => o.operation)
      if (stage.id === 'prepare' ? ![[], ['node_manage'], ['deployment_release', 'node_manage']].some(a => digest(a) === digest(names)) : digest(names) !== digest(expected.operations)) throw changed()
      for (const operation of stage.operations) {
        if (!Array.isArray(operation.attempts)) throw changed()
        for (const a of operation.attempts) {
          const p = this.e.must('plan', a.plan_id)
          if (p.node_id !== r.node_id || p.operation !== operation.operation || p.fault !== 'success' || digest(p.refs) !== digest(r.refs)) throw changed()
          const binding = this.e.get('lifecycle_plan', p.id)
          if (!binding || binding.lifecycle_id !== r.id || binding.cycle !== cycle.cycle || binding.stage_id !== stage.id || binding.operation_index !== stage.operations.indexOf(operation) || binding.plan_digest !== p.digest) throw changed()
          if (a.approval_id) {
            const approval = this.e.must('approval', a.approval_id)
            if (approval.plan_id !== p.id || approval.plan_digest !== p.digest || approval.scope !== r.node_id) throw changed()
          }
          if (a.job_id) {
            const j = this.e.must('job', a.job_id)
            if (!a.approval_id || j.plan_id !== p.id || j.plan_digest !== p.digest || j.node_id !== r.node_id || j.operation !== operation.operation || j.approval_id !== a.approval_id) throw changed()
          }
        }
      }
    }
    if (!Array.isArray(cycle.refreshes)) throw changed()
    for (const [index, a] of cycle.refreshes.entries()) {
      const p = this.e.must('plan', a.plan_id), binding = this.e.get('lifecycle_plan', a.plan_id)
      if (p.node_id !== r.node_id || p.operation !== 'inventory_inspect' || p.fault !== 'success' || digest(p.refs) !== digest(r.refs) ||
        !binding || binding.lifecycle_id !== r.id || binding.cycle !== cycle.cycle || binding.stage_id !== 'refresh-inventory' || binding.operation_index !== index || binding.plan_digest !== p.digest) throw changed()
      if (a.approval_id) {
        const approval = this.e.must('approval', a.approval_id)
        if (approval.plan_id !== p.id || approval.plan_digest !== p.digest || approval.scope !== r.node_id) throw changed()
      }
      if (a.job_id) {
        const j = this.e.must('job', a.job_id)
        if (!a.approval_id || j.plan_id !== p.id || j.plan_digest !== p.digest || j.node_id !== r.node_id || j.operation !== 'inventory_inspect' || j.approval_id !== a.approval_id) throw changed()
      }
    }
  }
  record(id) {
    const r = this.e.must('lifecycle', id)
    if (r.id !== id || digest(semantic(r)) !== r.digest || !Number.isSafeInteger(r.cycle) || r.cycle < 1 || !Array.isArray(r.archives) || r.archives.length !== r.cycle - 1) throw changed()
    const source = this.recipes.version(r.recipe.id)
    if (digest(provenance(source)) !== digest(r.recipe) || digest(source.choice) !== digest(r.input) || digest(source.refs) !== digest(r.refs)) throw changed()
    this.validateCycle(r, r)
    for (const [i, archive] of r.archives.entries()) {
      if (archive.cycle !== i + 1 || archive.digest !== digest(cycleSemantic(archive))) throw changed()
      this.validateCycle(r, archive)
      if (this.position(archive) !== null) throw changed()
    }
    // No plan can be relabelled into another operation or cycle, even if its refs happen to match.
    const ids = [r, ...r.archives].flatMap(c => [...c.refreshes.map(a => a.plan_id), ...c.stages.flatMap(s => s.operations.flatMap(o => o.attempts.map(a => a.plan_id)))])
    if (new Set(ids).size !== ids.length) throw changed()
    return r
  }
  position(r) {
    for (let s = 0; s < r.stages.length; s++) for (let o = 0; o < r.stages[s].operations.length; o++) {
      const a = r.stages[s].operations[o].attempts.at(-1)
      if (!a?.job_id || this.e.must('job', a.job_id).state !== 'succeeded') return { s, o }
    }
    return null
  }
  refreshAttempt(r) {
    const latest = r.refreshes.at(-1)
    return latest && (!latest.job_id || this.e.must('job', latest.job_id).state !== 'succeeded') ? latest : null
  }
  attempt(r, at) { return this.refreshAttempt(r) ?? (at ? r.stages[at.s].operations[at.o].attempts.at(-1) : null) }
  touch(r, actor, action) { r.updated_at = this.e.time(); this.e.put('lifecycle', r.id, r); this.e.audit(actor.id, action, r.id) }
  get(id) {
    const r = this.record(id), node = this.e.must('node', r.node_id), runtime = this.e.runtimeStatus(), at = this.position(r)
    const operation = at ? r.stages[at.s].operations[at.o] : null, refreshing = this.refreshAttempt(r), attempt = this.attempt(r, at)
    const plan = attempt ? this.e.must('plan', attempt.plan_id) : null
    const job = attempt?.job_id ? this.e.must('job', attempt.job_id) : null
    const approval = attempt?.approval_id ? this.e.must('approval', attempt.approval_id) : null
    let reason = runtime.reason, validPlan = false
    try { this.guard(r); this.recipes.checkRefs({ choice: r.input, refs: r.refs }) }
    catch (error) { if (!(error instanceof DomainError)) throw error; reason ??= error.code }
    if (!refreshing && at && ['storage', 'network', 'deploy'].includes(r.stages[at.s].id) && operation.operation !== 'inventory_inspect' && !active(job)) {
      try { if (!this.e.freshInventory(node, this.e.profileContent(r.refs.profiles.timeout, 'timeout'))) reason ??= 'INVENTORY_STALE' }
      catch (error) { if (!(error instanceof DomainError)) throw error; reason ??= error.code }
    }
    const owner = this.e.owner(node)
    if (owner && owner !== job?.id) reason ??= 'NODE_BUSY'
    const finishing = job?.state === 'running' && job.steps[job.index]?.status === 'running'
    if (destructive(operation?.operation) && this.notifications.mode() !== 'healthy' && !finishing) reason ??= 'NOTIFICATION_DEGRADED'
    if (job && !active(job)) reason ??= job.reason ?? 'LIFECYCLE_JOB_NOT_SUCCEEDED'
    if (!at) {
      const final = r.stages.at(-1).operations.at(-1).attempts.at(-1)
      const finalPlan = final ? this.e.must('plan', final.plan_id) : null
      if (node.provision !== 'manageable' || node.power !== 'off' || node.raid !== null || node.write_completed ||
        !node.erase_proof || node.erase_proof.generation !== node.generation || node.erase_proof.completed !== 6 ||
        node.inventory?.generation !== node.generation || node.inventory.node_revision <= node.erase_proof.node_revision || finalPlan?.generation !== node.generation) reason ??= 'RECYCLE_READINESS_CHANGED'
    }
    if (plan && !job) {
      try { this.e.validatePlan(plan); validPlan = true }
      catch (error) { if (!(error instanceof DomainError)) throw error; reason ??= error.code }
    }
    const runnable = Boolean(at && !reason && (!owner || owner === job?.id))
    const history = [ ...r.archives, r ].flatMap(c => [...c.stages, { id: 'refresh-inventory', operations: [{ operation: 'inventory_inspect', attempts: c.refreshes }] }].flatMap(stage => stage.operations.flatMap(o => o.attempts.map(a => {
      const p = this.e.must('plan', a.plan_id), j = a.job_id ? this.e.must('job', a.job_id) : null
      return { cycle: c.cycle, stage_id: stage.id, operation: o.operation, ...a, plan: p, approval: a.approval_id ? this.e.must('approval', a.approval_id) : null, job: j,
        state: j?.state ?? (a.approval_id ? 'approved' : p.state), created_at: p.created_at }
    }))))
    return { id: r.id, title: r.title, node_id: r.node_id, node_name: node.name, cycle: r.cycle,
      state: reason ? 'needs_attention' : !at ? 'completed' : job ? 'running' : approval ? 'approved' : plan ? 'awaiting_approval' : 'ready',
      blocked_reason: reason ?? null, current_stage: at ? r.stages[at.s].id : null,
      stages: r.stages.map((s, i) => ({ ...lifecycleStages[i], operations: s.operations.map(o => o.operation), state: !at || i < at.s ? 'completed' : i === at.s ? 'current' : 'pending' })),
      can_prepare: Boolean(!refreshing && at && !job && !owner && !runtime.blocked && (!plan || !validPlan) && !['BATCH_ACTION_REQUIRED', 'DEPLOYMENT_EXISTS', 'RECIPE_INPUT_CHANGED', 'NOTIFICATION_DEGRADED', 'INVENTORY_STALE'].includes(reason)),
      can_approve: Boolean(runnable && plan && validPlan && !job && !approval),
      can_run: Boolean(runnable && (active(job) || (!job && validPlan && approval))),
      can_refresh_inventory: Boolean(at && ['storage', 'network', 'deploy'].includes(r.stages[at.s].id) && (!refreshing || (!job && !validPlan)) && !job && !owner && !runtime.blocked &&
        node.power === 'off' && !node.maintenance && ['manageable', 'available'].includes(node.provision) && (!plan || !validPlan || reason === 'INVENTORY_STALE') && this.notifications.mode() === 'healthy' &&
        !['BATCH_ACTION_REQUIRED', 'DEPLOYMENT_EXISTS', 'RECIPE_INPUT_CHANGED'].includes(reason)),
      refreshing_inventory: Boolean(refreshing),
      can_next_cycle: Boolean(!at && !reason && !owner), current_plan: plan, current_job: job, current_approval: approval,
      history, runtime, node, recipe: r.recipe, created_at: r.created_at, updated_at: r.updated_at }
  }
  list() { return { items: this.e.all('lifecycle').reverse().map(r => this.get(r.id)), stages: lifecycleStages, runtime: this.e.runtimeStatus() } }
  create(actorName, input, key) {
    const actor = requireRole(actorName, 'operator')
    shape(input, ['title', 'node_id', 'recipe_id'], ['title', 'node_id', 'recipe_id'])
    if (!simId(input.node_id) || !simId(input.recipe_id) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 80 || /[<>\x00-\x1f]/.test(input.title)) throw new DomainError('SCHEMA_INVALID')
    if (typeof key !== 'string' || !/^[A-Za-z0-9-]{8,100}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED')
    const id = this.e.tx(() => {
      const admission = actor.id + ':' + key, hash = digest(input), prior = this.e.get('lifecycle_admission', admission)
      if (prior) { if (prior.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 409); return prior.lifecycle_id }
      this.guard(input)
      const node = this.e.must('node', input.node_id)
      if (this.e.owner(node)) throw new DomainError('NODE_BUSY', 409)
      if (this.e.all('lifecycle').some(r => r.node_id === node.id)) throw new DomainError('LIFECYCLE_EXISTS', 409)
      const source = this.recipes.usableVersion(input.recipe_id)
      const r = { id: 'sim-lifecycle-' + randomUUID(), title: input.title.trim(), node_id: node.id, input: structuredClone(source.choice), refs: structuredClone(source.refs), recipe: provenance(source),
        cycle: 1, stages: this.stagesFor(node), refreshes: [], archives: [], created_at: this.e.time(), updated_at: this.e.time() }
      r.digest = digest(semantic(r)); this.e.put('lifecycle', r.id, r)
      this.e.put('lifecycle_admission', admission, { hash, lifecycle_id: r.id }); this.e.audit(actor.id, 'lifecycle_create', r.id)
      return r.id
    })
    return this.get(id)
  }
  prepare(actorName, id) {
    const actor = requireRole(actorName, 'operator')
    this.e.tx(() => {
      const r = this.record(id), view = this.get(id); this.guard(r)
      if (!view.can_prepare) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      this.recipes.checkRefs({ choice: r.input, refs: r.refs })
      const at = this.position(r), o = r.stages[at.s].operations[at.o]
      if (o.attempts.length >= 10) throw new DomainError('LIFECYCLE_ATTEMPT_LIMIT', 409)
      const p = this.e.plan(actorName, { ...r.input, node_id: r.node_id, operation: o.operation, fault: 'success' })
      this.e.put('lifecycle_plan', p.id, { lifecycle_id: r.id, cycle: r.cycle, stage_id: r.stages[at.s].id, operation_index: at.o, plan_digest: p.digest })
      o.attempts.push({ plan_id: p.id, approval_id: null, job_id: null }); this.touch(r, actor, 'lifecycle_prepare')
    })
    return this.get(id)
  }
  approve(actorName, id) {
    const actor = requireRole(actorName, 'approver')
    this.e.tx(() => {
      const r = this.record(id), view = this.get(id); this.guard(r)
      if (!view.can_approve) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      const at = this.position(r), a = this.attempt(r, at)
      a.approval_id = this.e.approve(actorName, a.plan_id, { digest: view.current_plan.digest }).id
      this.touch(r, actor, 'lifecycle_approve')
    })
    return this.get(id)
  }
  run(actorName, id) {
    const actor = requireRole(actorName, 'operator')
    let jobId
    this.e.tx(() => {
      const r = this.record(id), view = this.get(id); this.guard(r)
      if (!view.can_run) throw new DomainError(view.blocked_reason ?? 'APPROVAL_REQUIRED', 409)
      const at = this.position(r), a = this.attempt(r, at)
      if (!a.job_id) {
        a.job_id = this.e.submit(actorName, { plan_id: a.plan_id, approval_id: a.approval_id }, 'lifecycle-' + a.plan_id).id
        this.touch(r, actor, 'lifecycle_submit')
      }
      jobId = a.job_id
    })
    // Match the existing simulator's bounded run convenience, only for this one approved job.
    // There is no next-operation admission, retry, or separate acceptance in this loop.
    for (let tick = 0; tick < 40; tick++) {
      const job = this.e.must('job', jobId)
      if (!active(job)) break
      if (destructive(job.operation) && this.notifications.mode() !== 'healthy' && job.steps[job.index]?.status !== 'running') break
      this.e.advance(actorName, jobId)
    }
    return this.get(id)
  }
  nextCycle(actorName, id, input) {
    const actor = requireRole(actorName, 'operator'); shape(input, ['expected_cycle'], ['expected_cycle'])
    if (!Number.isSafeInteger(input.expected_cycle) || input.expected_cycle < 1) throw new DomainError('SCHEMA_INVALID')
    this.e.tx(() => {
      const r = this.record(id), view = this.get(id); this.guard(r)
      if (input.expected_cycle !== r.cycle) throw new DomainError('LIFECYCLE_CYCLE_CHANGED', 409)
      if (!view.can_next_cycle) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      const archive = { cycle: r.cycle, stages: structuredClone(r.stages), refreshes: structuredClone(r.refreshes), created_at: r.created_at }
      archive.digest = digest(cycleSemantic(archive)); r.archives.push(archive)
      r.cycle++; r.stages = this.stagesFor(this.e.must('node', r.node_id)); r.refreshes = []; this.touch(r, actor, 'lifecycle_next_cycle')
    })
    return this.get(id)
  }
  refreshInventory(actorName, id) {
    const actor = requireRole(actorName, 'operator')
    this.e.tx(() => {
      const r = this.record(id), view = this.get(id); this.guard(r)
      if (!view.can_refresh_inventory) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      this.recipes.checkRefs({ choice: r.input, refs: r.refs })
      if (r.refreshes.length >= 50) throw new DomainError('LIFECYCLE_ATTEMPT_LIMIT', 409)
      const p = this.e.plan(actorName, { ...r.input, node_id: r.node_id, operation: 'inventory_inspect', fault: 'success' })
      this.e.put('lifecycle_plan', p.id, { lifecycle_id: r.id, cycle: r.cycle, stage_id: 'refresh-inventory', operation_index: r.refreshes.length, plan_digest: p.digest })
      r.refreshes.push({ plan_id: p.id, approval_id: null, job_id: null }); this.touch(r, actor, 'lifecycle_inventory_refresh')
    })
    return this.get(id)
  }
}
