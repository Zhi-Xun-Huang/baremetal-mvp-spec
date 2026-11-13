// Deployment work orders group independently approved jobs. They never own a parent resource fence.
import { randomUUID } from 'node:crypto'
import { digest } from './engine.mjs'
import { requireRole, shape, DomainError } from './policy.mjs'
import { deploymentStages, deploymentScenarios } from './deployment-catalog.mjs'
import { NotificationQueue } from './notifications.mjs'
import { RecipeService } from './recipes.mjs'
import { assertNotBatchNode, assertNotBatchDeployment } from './batch-policy.mjs'
import { assertNotLifecycleNode } from './lifecycle-policy.mjs'
const activeStates = ['queued', 'running']
const badAcceptance = ['OS_ACCEPTANCE_FAILED', 'OS_ACCEPTANCE_UNKNOWN', 'STORAGE_SYNC_PENDING']
export class DeploymentCenter {
  constructor(engine, { batchMode = false } = {}) { this.e = engine; this.batchMode = batchMode; this.notifications = new NotificationQueue(engine); this.recipes = new RecipeService(engine) }
  mutationGuard(id) { if (!this.batchMode) assertNotBatchDeployment(this.e, id); assertNotLifecycleNode(this.e, this.e.must('deployment', id).node_id) }
  recordDigest(record) {
    return digest({ input: record.input, scenario: record.scenario, node_id: record.node_id, refs: record.refs, ...(record.recipe ? { recipe: record.recipe } : {}) })
  }
  recoveryAttempts(record) { return record.boot_recovery_attempts ?? [] }
  recovered(record) {
    const last = this.recoveryAttempts(record).at(-1)
    const job = last?.job_id ? this.e.must('job', last.job_id) : null
    return Boolean(job?.state === 'succeeded' && job.fence === 'released' && job.steps.length === 1 && job.steps[0].name === 'power_on' &&
      job.steps.every(s => s.status === 'succeeded' && s.completed_at && s.submission_count === 1 && s.intent !== 'outcome_unknown'))
  }
  jobIds(record) {
    return new Set([...record.phases.flatMap(p => p.attempts), ...this.recoveryAttempts(record)].map(a => a.job_id).filter(Boolean))
  }
  bootOriginal(record) {
    const a = record.phases[7].attempts.at(-1)
    return a?.job_id ? this.e.must('job', a.job_id) : null
  }
  bootProof(record) {
    const job = this.bootOriginal(record), node = this.e.must('node', record.node_id)
    if (!job || job.operation !== 'os_deploy' || job.state !== 'failed' || job.original_result !== 'failed' ||
      job.reason !== 'BOOT_FAILED_AFTER_WRITE' || job.fence !== 'released' || !node.write_completed || !node.raid ||
      node.recipe?.write_job_id !== job.id || node.recipe.plan_digest !== job.plan_digest ||
      node.recipe.generation !== node.generation || node.recipe.image_id !== record.refs.image.id || node.recipe.image_digest !== record.refs.image.digest ||
      job.steps.some(s => !s.completed_at || s.submission_count !== 1 || s.intent === 'outcome_unknown') ||
      job.steps.find(s => s.name === 'write_image')?.status !== 'succeeded' ||
      job.steps.find(s => s.name === 'boot_instance')?.status !== 'failed') return false
    const plan = this.e.must('plan', job.plan_id)
    if (plan.generation + 1 !== node.generation) return false
    return this.e.details(job.id).artifacts.some(a => a.kind === 'boot-after-write' && a.node_id === node.id && a.plan_digest === job.plan_digest &&
      a.digest === digest(a.payload) && a.payload.generation === node.generation && a.payload.write_completed === true &&
      a.payload.boot === 'failed' && a.payload.hardware_idle === true && a.payload.sender_stopped === true)
  }
  recoveryProjection(record, { runtime, at, inputsChanged }) {
    const attempts = this.recoveryAttempts(record), last = attempts.at(-1)
    const original = this.bootOriginal(record), plan = last ? this.e.must('plan', last.plan_id) : null
    const job = last?.job_id ? this.e.must('job', last.job_id) : null
    const approval = last?.approval_id ? this.e.must('approval', last.approval_id) : null
    const node = this.e.must('node', record.node_id), owner = this.e.owner(node)
    const proof = this.bootProof(record), degraded = this.notifications.mode() !== 'healthy'
    const base = at === 7 && !record.stopped && !runtime.blocked && !inputsChanged && proof && (!owner || owner === job?.id)
    let reason = runtime.reason ?? (inputsChanged ? 'DEPLOYMENT_INPUT_CHANGED' : !proof && original?.reason === 'BOOT_FAILED_AFTER_WRITE' ? 'RECOVERY_EVIDENCE_REQUIRED' : null)
    if (owner && owner !== job?.id) reason = 'NODE_BUSY'
    let validPlan = false
    if (plan && !job) {
      try { this.e.validatePlan(plan); validPlan = true }
      catch (error) { if (!(error instanceof DomainError)) throw error; reason ??= error.code }
    }
    const finishing = at === 7 && !runtime.blocked && proof && owner === job?.id && job?.state === 'running' && job.steps[job.index]?.status === 'running'
    if (degraded && !finishing && at === 7 && original?.reason === 'BOOT_FAILED_AFTER_WRITE') reason = 'NOTIFICATION_DEGRADED'
    reason ??= job?.reason ?? (['reconciling', 'awaiting_operator'].includes(job?.state) ? 'SUBMISSION_OUTCOME_UNKNOWN' : plan?.reasons[0] ?? null)
    if (attempts.length >= 10 && !job && !validPlan) reason = 'DEPLOYMENT_ATTEMPT_LIMIT'
    const canPrepare = Boolean(base && attempts.length < 10 && !owner && !job && !degraded && (!plan || !validPlan))
    return { canPrepare, value: plan ? {
      original_job_id: original.id, plan, approval, job,
      state: job?.state ?? (approval ? 'approved' : plan.state === 'blocked' ? 'blocked' : 'awaiting_approval'),
      blocked_reason: reason, can_prepare: canPrepare,
      can_approve: Boolean(base && !owner && !job && validPlan && !approval && !degraded),
      can_run: Boolean(finishing || (base && !degraded && (job ? activeStates.includes(job.state) : validPlan && approval))),
      attempts: attempts.map(a => { const j = a.job_id ? this.e.must('job', a.job_id) : null, p = this.e.must('plan', a.plan_id); return { plan_id: a.plan_id, job_id: a.job_id, state: j?.state ?? p.state, reason: j?.reason ?? p.reasons[0] ?? null } }),
    } : null, reason }
  }
  current(record) {
    return record.phases.findIndex(phase => {
      const a = phase.attempts.at(-1)
      if (phase.id === 'install' && this.recovered(record)) return false
      return !a?.job_id || this.e.must('job', a.job_id).state !== 'succeeded'
    })
  }
  validate(record) {
    if (record.phases.length !== deploymentStages.length || this.recordDigest(record) !== record.digest) throw new DomainError('DEPLOYMENT_CHANGED', 409)
    if (record.recipe) {
      const source = this.recipes.version(record.recipe.id)
      const provenance = { id: source.id, family_id: source.family_id, name: source.name, version: source.version, digest: source.digest }
      if (digest(provenance) !== digest(record.recipe) || digest(source.choice) !== digest(record.input) || digest(source.refs) !== digest(record.refs)) throw new DomainError('DEPLOYMENT_CHANGED', 409)
    }
    for (let i = 0; i < record.phases.length; i++) {
      const phase = record.phases[i], stage = deploymentStages[i]
      if (phase.id !== stage.id) throw new DomainError('DEPLOYMENT_CHANGED', 409)
      for (const [n, a] of phase.attempts.entries()) {
        const p = this.e.must('plan', a.plan_id)
        const expectedFault = n > 0 && stage.id === 'acceptance' ? 'success' : record.scenario.fault_stage === stage.id ? record.scenario.fault : 'success'
        if (p.node_id !== record.node_id || p.operation !== stage.operation || p.fault !== expectedFault || digest(p.refs) !== digest(record.refs)) throw new DomainError('DEPLOYMENT_CHANGED', 409)
        if (a.approval_id && this.e.must('approval', a.approval_id).plan_id !== p.id) throw new DomainError('DEPLOYMENT_CHANGED', 409)
        if (a.job_id) {
          const j = this.e.must('job', a.job_id)
          if (j.node_id !== record.node_id || j.plan_id !== p.id || j.plan_digest !== p.digest || j.operation !== stage.operation) throw new DomainError('DEPLOYMENT_CHANGED', 409)
        }
      }
    }
    const original = this.bootOriginal(record)
    if (!Array.isArray(this.recoveryAttempts(record)) || this.recoveryAttempts(record).length > 10) throw new DomainError('DEPLOYMENT_CHANGED', 409)
    for (const a of this.recoveryAttempts(record)) {
      const plan = this.e.must('plan', a.plan_id)
      if (!original || original.reason !== 'BOOT_FAILED_AFTER_WRITE' || original.state !== 'failed' ||
        plan.operation !== 'power_on' || plan.node_id !== record.node_id || plan.original_job_id !== original.id ||
        !['success', 'unknown-submit'].includes(a.fault) || plan.fault !== a.fault || digest(plan.refs) !== digest(record.refs)) throw new DomainError('DEPLOYMENT_CHANGED', 409)
      const frozen = Object.fromEntries(['node_id', 'node_revision', 'generation', 'operation', 'fault', 'refs', 'original_job_id', 'actor', 'mode'].map(key => [key, plan[key]]))
      if (digest(frozen) !== plan.digest || JSON.stringify(plan.steps) !== JSON.stringify(['power_on']) ||
        plan.generation !== this.e.must('plan', original.plan_id).generation + 1) throw new DomainError('DEPLOYMENT_CHANGED', 409)
      if (a.approval_id && this.e.must('approval', a.approval_id).plan_id !== plan.id) throw new DomainError('DEPLOYMENT_CHANGED', 409)
      if (a.job_id) {
        const job = this.e.must('job', a.job_id)
        if (job.node_id !== record.node_id || job.plan_id !== plan.id || job.plan_digest !== plan.digest || job.operation !== 'power_on' || job.original_job_id !== original.id ||
          job.approval_id !== a.approval_id || job.fault !== a.fault || job.steps.length !== 1 || job.steps[0].name !== 'power_on' ||
          !original.recovery_job_ids.includes(job.id)) throw new DomainError('DEPLOYMENT_CHANGED', 409)
      }
    }
    return record
  }
  record(id) { return this.validate(this.e.must('deployment', id)) }
  unchangedRefs(record) {
    if (digest(this.e.refs(record.input)) !== digest(record.refs)) throw new DomainError('DEPLOYMENT_INPUT_CHANGED', 409)
  }
  degraded(stage) { return stage?.destructive && this.notifications.mode() !== 'healthy' }
  touch(record, action) {
    record.updated_at = this.e.time(); this.e.put('deployment', record.id, record)
    this.e.audit('sim-operator', action, record.id)
  }
  get(id) {
    const record = this.record(id), node = this.e.must('node', record.node_id)
    const runtime = this.e.runtimeStatus(), at = this.current(record)
    const phases = record.phases.map((phase, i) => {
      const a = phase.attempts.at(-1), plan = a ? this.e.must('plan', a.plan_id) : null
      const approval = a?.approval_id ? this.e.must('approval', a.approval_id) : null
      const job = a?.job_id ? this.e.must('job', a.job_id) : null
      const resolved = phase.id === 'install' && this.recovered(record)
      return { ...deploymentStages[i], plan, approval, job,
        resolved_by_recovery: resolved,
        state: resolved ? 'recovered' : job?.state ?? (plan?.state === 'blocked' ? 'blocked' : approval ? 'approved' : plan ? 'awaiting_approval' : 'not_started'),
        attempts: phase.attempts.map(a => {
          const j = a.job_id ? this.e.must('job', a.job_id) : null
          const p = this.e.must('plan', a.plan_id)
          return { plan_id: a.plan_id, job_id: a.job_id, state: j?.state ?? p.state, reason: j?.reason ?? p.reasons[0] ?? null }
        }) }
    })
    const phase = at >= 0 ? phases[at] : null, phaseJob = phase?.job
    const recoveryAttempt = this.recoveryAttempts(record).at(-1)
    const recoveryProofOk = !recoveryAttempt || this.bootProof(record)
    const recovering = at === 7 && Boolean(recoveryAttempt)
    const job = recovering ? recoveryAttempt.job_id ? this.e.must('job', recoveryAttempt.job_id) : null : phaseJob
    const owner = this.e.owner(node), otherOwner = owner && owner !== job?.id
    let blocked = runtime.reason ?? job?.reason ?? (recovering ? null : phase?.plan?.reasons[0]) ?? null
    if (otherOwner) blocked = 'NODE_BUSY'
    let inputsChanged = false
    try { this.unchangedRefs(record) }
    catch (error) { if (!(error instanceof DomainError)) throw error; inputsChanged = true; blocked = error.code }
    if (!recoveryProofOk && !blocked) blocked = 'RECOVERY_EVIDENCE_REQUIRED'
    let validPlan = false
    if (phase?.plan && !phaseJob && !recovering) {
      try { this.unchangedRefs(record); this.e.validatePlan(phase.plan); validPlan = true }
      catch (error) { if (!(error instanceof DomainError)) throw error; blocked = error.code }
    }
    const canStart = !runtime.blocked && !record.stopped
    const canFinishStopped = !runtime.blocked && record.stopped && job?.state === 'running' && job.steps[job.index]?.status === 'running'
    const canFinishCurrent = !runtime.blocked && !otherOwner && job?.state === 'running' && job.steps[job.index]?.status === 'running'
    const canRetry = canStart && !inputsChanged && phase?.id === 'acceptance' && job?.state === 'failed' && job.fence === 'released' && !this.e.owner(node) && badAcceptance.includes(job.reason) && job.steps.every(step => step.status === 'succeeded' && step.completed_at && step.intent !== 'outcome_unknown')
    const isDegraded = this.degraded(phase)
    if (isDegraded && (!job || job.steps[job.index]?.status !== 'running')) blocked = 'NOTIFICATION_DEGRADED'
    const accepted = !runtime.blocked && !inputsChanged && recoveryProofOk && at < 0 && phases.at(-1).plan?.generation === node.generation && node.workload_ready === true && node.checks?.length === 12 &&
      node.checks.every(c => c.required === true && c.result === 'pass' && c.deployment_generation === node.generation) && !this.e.owner(node)
    if (at < 0 && !accepted) blocked = 'DELIVERY_READINESS_CHANGED'
    const recovery = this.recoveryProjection(record, { runtime, at, inputsChanged })
    if (at === 7 && recovery.reason) blocked = recovery.reason
    const effectiveApproval = recovering ? recovery.value.approval : phase?.approval
    const effectivePlan = recovering ? recovery.value.plan : phase?.plan
    const state = record.stopped ? 'stopped' : at < 0 ? accepted ? 'delivered' : 'needs_attention'
      : blocked ? 'needs_attention' : job ? activeStates.includes(job.state) ? 'running' : 'needs_attention'
      : effectiveApproval ? 'approved' : effectivePlan ? 'awaiting_approval' : 'ready'
    const jobIds = this.jobIds(record)
    const batchMember = this.e.get('batch_member', id)
    const batchControlled = Boolean(batchMember && !this.batchMode)
    if (batchControlled && recovery.value) { recovery.value.can_prepare = false; recovery.value.can_approve = false; recovery.value.can_run = false }
    return { id: record.id, title: record.title, node_id: node.id, node_name: node.name, scenario: record.scenario.id,
      batch_id: batchMember?.batch_id ?? null,
      state, blocked_reason: blocked, current_index: at < 0 ? null : at, completed_count: phases.filter(p => p.job?.state === 'succeeded' || p.resolved_by_recovery).length,
      phases, node, runtime, alerts: this.e.all('alert').filter(a => jobIds.has(a.job_id)).map(a => this.notifications.projection(a)),
      sink_mode: this.notifications.mode(), accepted: !record.stopped && accepted,
      can_prepare: Boolean(!batchControlled && recoveryProofOk && !recovering && canStart && phase && !phaseJob && !otherOwner && !inputsChanged && !isDegraded && (!phase.plan || !validPlan)),
      can_approve: Boolean(!batchControlled && recoveryProofOk && canStart && validPlan && !phase.approval && !otherOwner && !isDegraded),
      can_run: Boolean(!batchControlled && recoveryProofOk && !recovering && (canFinishStopped || canFinishCurrent || (canStart && phase && !otherOwner && !isDegraded && (job ? activeStates.includes(job.state) : validPlan && phase.approval)))),
      can_stop: !batchControlled && !record.stopped && at >= 0, can_retry_acceptance: Boolean(!batchControlled && canRetry),
      recovery: recovery.value, can_prepare_recovery: !batchControlled && recovery.canPrepare,
      recipe: record.recipe ?? null,
      created_at: record.created_at, updated_at: record.updated_at }
  }
  list() {
    return { items: this.e.all('deployment').slice(-50).reverse().map(d => this.get(d.id)), stages: deploymentStages, scenarios: deploymentScenarios, sink_mode: this.notifications.mode() }
  }
  create(actorName, input, key) {
    const actor = requireRole(actorName, 'operator')
    const recipeMode = Object.hasOwn(input ?? {}, 'recipe_id')
    shape(input, recipeMode ? ['title', 'node_id', 'scenario', 'recipe_id'] : ['title', 'node_id', 'image_id', 'template_ids', 'scenario', 'timeout_profile_id', 'acceptance_profile_id'],
      recipeMode ? ['title', 'node_id', 'scenario', 'recipe_id'] : ['title', 'node_id', 'image_id', 'template_ids', 'scenario'])
    if (recipeMode && (typeof input.recipe_id !== 'string' || !/^sim-[A-Za-z0-9-]{1,116}$/.test(input.recipe_id))) throw new DomainError('SCHEMA_INVALID')
    if (typeof input.node_id !== 'string' || !/^sim-[A-Za-z0-9-]{1,116}$/.test(input.node_id)) throw new DomainError('SCHEMA_INVALID')
    if (!recipeMode) {
      const validId = value => typeof value === 'string' && /^sim-[A-Za-z0-9-]{1,116}$/.test(value)
      if (!validId(input.image_id) || !Array.isArray(input.template_ids) || input.template_ids.length !== 4 ||
        input.template_ids.some(id => !validId(id)) || new Set(input.template_ids).size !== 4 ||
        ['timeout_profile_id', 'acceptance_profile_id'].some(k => Object.hasOwn(input, k) && !validId(input[k]))) throw new DomainError('SCHEMA_INVALID')
    }
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 80 || /[<>\x00-\x1f]/.test(input.title)) throw new DomainError('SCHEMA_INVALID')
    if (typeof key !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED')
    const scenario = deploymentScenarios.find(s => s.id === input.scenario)
    if (!scenario) throw new DomainError('SCHEMA_INVALID')
    const id = this.e.tx(() => {
      const hash = digest(input), admissionKey = actor.id + ':' + key
      const prior = this.e.get('deployment_admission', admissionKey)
      if (prior) {
        if (prior.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 409)
        return prior.deployment_id
      }
      if (!this.batchMode) assertNotBatchNode(this.e, input.node_id)
      assertNotLifecycleNode(this.e, input.node_id)
      const node = this.e.must('node', input.node_id)
      if (this.e.owner(node)) throw new DomainError('NODE_BUSY', 409)
      if (this.e.all('deployment').some(d => d.node_id === node.id && !d.stopped && this.current(d) >= 0)) throw new DomainError('DEPLOYMENT_EXISTS', 409)
      const source = recipeMode ? this.recipes.usableVersion(input.recipe_id) : null
      const choice = source ? source.choice : { image_id: input.image_id, template_ids: input.template_ids,
        timeout_profile_id: input.timeout_profile_id ?? 'sim-timeout-default-v1', acceptance_profile_id: input.acceptance_profile_id ?? 'sim-acceptance-basic-v1' }
      const refs = this.e.refs(choice)
      if (source && digest(refs) !== digest(source.refs)) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
      const record = { id: 'sim-deployment-' + randomUUID(), title: input.title.trim(), node_id: node.id, input: choice, refs, scenario,
        phases: deploymentStages.map(s => ({ id: s.id, attempts: [] })), stopped: false, created_at: this.e.time(), updated_at: this.e.time() }
      if (source) record.recipe = { id: source.id, family_id: source.family_id, name: source.name, version: source.version, digest: source.digest }
      record.digest = this.recordDigest(record)
      this.e.put('deployment', record.id, record)
      this.e.put('deployment_admission', admissionKey, { hash, deployment_id: record.id })
      this.e.audit(actor.id, 'deployment_create', record.id)
      return record.id
    })
    return this.get(id)
  }
  prepare(actor, id, retry = false) {
    this.mutationGuard(id)
    requireRole(actor, 'operator')
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (retry ? !view.can_retry_acceptance : !view.can_prepare) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      const index = view.current_index, stage = deploymentStages[index], phase = record.phases[index]
      if (this.degraded(stage)) throw new DomainError('NOTIFICATION_DEGRADED', 409)
      this.unchangedRefs(record)
      if (phase.attempts.length >= 10) throw new DomainError('DEPLOYMENT_ATTEMPT_LIMIT', 409)
      const fault = retry ? 'success' : record.scenario.fault_stage === stage.id ? record.scenario.fault : 'success'
      const plan = this.e.plan(actor, { ...record.input, node_id: record.node_id, operation: stage.operation, fault })
      phase.attempts.push({ plan_id: plan.id, approval_id: null, job_id: null })
      this.touch(record, retry ? 'deployment_recheck' : 'deployment_prepare')
    })
    return this.get(id)
  }
  approve(actor, id) {
    this.mutationGuard(id)
    requireRole(actor, 'approver')
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (!view.can_approve) throw new DomainError(view.blocked_reason ?? 'STATE_NOT_ALLOWED', 409)
      const attempt = record.phases[view.current_index].attempts.at(-1)
      const plan = this.e.must('plan', attempt.plan_id)
      const approval = this.e.approve(actor, plan.id, { digest: plan.digest })
      attempt.approval_id = approval.id; this.touch(record, 'deployment_approve')
    })
    return this.get(id)
  }
  run(actor, id) {
    this.mutationGuard(id)
    requireRole(actor, 'operator')
    let jobId
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (view.current_index === 7 && view.recovery) throw new DomainError('RECOVERY_ACTION_REQUIRED', 409)
      if (view.current_index === 8 && this.recoveryAttempts(record).length && !this.bootProof(record)) throw new DomainError('RECOVERY_EVIDENCE_REQUIRED', 409)
      if (view.current_index === null || (record.stopped && !view.can_run)) throw new DomainError('STATE_NOT_ALLOWED', 409)
      const stage = deploymentStages[view.current_index], attempt = record.phases[view.current_index].attempts.at(-1)
      if (attempt?.job_id) {
        jobId = attempt.job_id
        const job = this.e.must('job', jobId)
        if (!activeStates.includes(job.state)) return
        if (this.degraded(stage) && job.steps[job.index]?.status !== 'running') throw new DomainError('NOTIFICATION_DEGRADED', 409)
      } else {
        if (!view.can_run) throw new DomainError(view.blocked_reason ?? 'APPROVAL_REQUIRED', 409)
        this.unchangedRefs(record)
        const job = this.e.submit(actor, { plan_id: attempt.plan_id, approval_id: attempt.approval_id }, 'deployment-' + attempt.plan_id)
        attempt.job_id = job.id; jobId = job.id; this.touch(record, 'deployment_run')
      }
    })
    // Never hold the work-order/admission transaction across step execution.
    for (let tick = 0; tick < 40; tick++) {
      const job = this.e.must('job', jobId)
      if (!activeStates.includes(job.state)) break
      const stage = deploymentStages.find(s => s.operation === job.operation)
      if (this.degraded(stage) && job.steps[job.index]?.status !== 'running') break
      this.e.advance(actor, jobId)
      if (this.e.must('deployment', id).stopped) break
    }
    return this.get(id)
  }
  prepareRecovery(actor, id, input) {
    this.mutationGuard(id)
    requireRole(actor, 'operator'); shape(input, ['fault'], ['fault'])
    if (!['success', 'unknown-submit'].includes(input.fault)) throw new DomainError('SCHEMA_INVALID')
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (!view.can_prepare_recovery) throw new DomainError(view.blocked_reason ?? 'RECOVERY_NOT_ALLOWED', 409)
      this.unchangedRefs(record)
      if (!this.bootProof(record)) throw new DomainError('RECOVERY_EVIDENCE_REQUIRED', 409)
      if (this.notifications.mode() !== 'healthy') throw new DomainError('NOTIFICATION_DEGRADED', 409)
      record.boot_recovery_attempts ??= []
      if (record.boot_recovery_attempts.length >= 10) throw new DomainError('DEPLOYMENT_ATTEMPT_LIMIT', 409)
      const original = this.bootOriginal(record)
      const plan = this.e.recoverPlan(actor, original.id, { ...record.input, fault: input.fault })
      record.boot_recovery_attempts.push({ plan_id: plan.id, approval_id: null, job_id: null, fault: input.fault })
      this.touch(record, 'deployment_recovery_prepare')
    })
    return this.get(id)
  }
  approveRecovery(actor, id) {
    this.mutationGuard(id)
    requireRole(actor, 'approver')
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (!view.recovery?.can_approve) throw new DomainError(view.recovery?.blocked_reason ?? view.blocked_reason ?? 'RECOVERY_NOT_ALLOWED', 409)
      this.unchangedRefs(record)
      const attempt = this.recoveryAttempts(record).at(-1), plan = this.e.must('plan', attempt.plan_id)
      const approval = this.e.approve(actor, plan.id, { digest: plan.digest })
      attempt.approval_id = approval.id; this.touch(record, 'deployment_recovery_approve')
    })
    return this.get(id)
  }
  runRecovery(actor, id) {
    this.mutationGuard(id)
    requireRole(actor, 'operator')
    let jobId
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (!view.recovery?.can_run) throw new DomainError(view.recovery?.blocked_reason ?? view.blocked_reason ?? 'APPROVAL_REQUIRED', 409)
      const attempt = this.recoveryAttempts(record).at(-1)
      if (attempt.job_id) jobId = attempt.job_id
      else {
        this.unchangedRefs(record)
        if (!this.bootProof(record)) throw new DomainError('RECOVERY_EVIDENCE_REQUIRED', 409)
        const job = this.e.submit(actor, { plan_id: attempt.plan_id, approval_id: attempt.approval_id }, 'deployment-recovery-' + attempt.plan_id)
        attempt.job_id = job.id; jobId = job.id; this.touch(record, 'deployment_recovery_run')
      }
    })
    // Like phase run, each advance commits separately; do not start acceptance from this loop.
    for (let tick = 0; tick < 40; tick++) {
      const job = this.e.must('job', jobId)
      if (!activeStates.includes(job.state)) break
      if (this.notifications.mode() !== 'healthy' && job.steps[job.index]?.status !== 'running') break
      this.e.advance(actor, jobId)
      if (this.e.must('deployment', id).stopped) break
    }
    return this.get(id)
  }
  stop(actor, id) {
    this.mutationGuard(id)
    requireRole(actor, 'operator')
    this.e.tx(() => {
      const record = this.record(id), view = this.get(id)
      if (record.stopped) return
      if (view.current_index === null) throw new DomainError('STATE_NOT_ALLOWED', 409)
      const job = view.current_index === 7 && view.recovery ? view.recovery.job : view.phases[view.current_index]?.job
      if (job && !['succeeded', 'failed', 'blocked', 'cancelled'].includes(job.state)) this.e.stop(actor, job.id)
      record.stopped = true; this.touch(record, 'deployment_stop')
    })
    return this.get(id)
  }
  alert(id, alertId) {
    const record = this.record(id), jobs = this.jobIds(record)
    const alert = typeof alertId === 'string' ? this.e.get('alert', alertId) : null
    if (!alert || !jobs.has(alert.job_id)) throw new DomainError('NOT_FOUND', 404)
    return alert
  }
  alertAction(actor, id, action, input) {
    requireRole(actor, 'operator'); shape(input, ['alert_id'], ['alert_id'])
    const alert = this.alert(id, input.alert_id)
    if (action === 'send-alert') this.notifications.send(actor, alert)
    else if (action === 'reconcile-alert') this.notifications.reconcile(actor, alert)
    else if (action === 'ack-alert') this.notifications.acknowledge(actor, alert)
    else throw new DomainError('NOT_FOUND', 404)
    return this.get(id)
  }
}
