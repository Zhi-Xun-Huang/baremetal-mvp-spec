import { actionsFor, failureOutcomeOf } from './batch-actions.mjs'
import { randomUUID } from 'node:crypto'
import { batchError } from './batch-plan.mjs'

const unknown = code => ({ status: 'unknown', code, reserved: true })
const admissionInterrupted = member => member.status === 'admitting'
  || (member.status === 'unknown' && member.result_code === 'BATCH_ADMISSION_INTERRUPTED')
  // A member only gets job_id on reaching running, so a read failure recorded without one is still
  // an interrupted admission. project() separately requires no job, plan use or idempotency record.
  || (member.status === 'unknown' && ['BATCH_RECOVERY_READ_FAILED', 'BATCH_LOCAL_RESULT_UNCERTAIN'].includes(member.result_code) && !member.job_id)

export class BatchRecovery {
  constructor(fleet) {
    this.fleet = fleet
    this.db = fleet.batchDatabase()
    this.flights = new Map()
    this.stopped = false
  }

  lookup(member) {
    const controller = this.fleet.controllers.get(member.node_uuid)
    if (!controller || controller.profile.nodeUuid !== member.node_uuid) throw new Error('Missing node store')
    const adapter=actionsFor(this.fleet).requirePlan(this.db.plan(this.db.get(member.batch_id).planId).plan)
    const binding = controller.store.byIdempotency(member.child_idem)
    if (!binding) {
      const job = member.job_id ? controller.store.getJob(member.job_id)
        : member.child_plan_id ? controller.store.jobByPlan(member.child_plan_id) : null
      return { controller, job, valid: false }
    }
    const job = controller.store.getJob(binding.id)
    const valid = Boolean(job && member.child_plan_id && binding.plan_id === member.child_plan_id
      && job.plan_id === member.child_plan_id && job.idem === member.child_idem && job.action === adapter.jobAction
      && (!member.job_id || member.job_id === job.id) && this.matchesFrozen(member, job, controller))
    return { controller, job, valid }
  }

  matchesFrozen(member, job, controller) {
    const plan=this.db.plan(this.db.get(member.batch_id).planId).plan
    const adapter=actionsFor(this.fleet).requirePlan(plan)
    const frozen=plan.members[member.position],child=controller.store.getPlan(member.child_plan_id)
    return Boolean(frozen && frozen.nodeUuid===member.node_uuid && adapter.matchesChild(frozen,child,job))
  }

  project(member) {
    const { controller, job, valid } = this.lookup(member)
    const planConsumed = member.child_plan_id && controller.store.getPlan(member.child_plan_id)?.consumed
    if (!job && admissionInterrupted(member) && !planConsumed && !controller.store.byIdempotency(member.child_idem)) {
      return { status: 'blocked', code: 'BATCH_ADMISSION_NOT_STARTED', reserved: false }
    }
    if (!valid) return unknown('BATCH_JOB_BINDING_MISMATCH')
    if (job.status === 'completed') return { status: 'succeeded', code: null, jobId: job.id, reserved: false }
    if (job.status === 'failed') {
      const adapter=actionsFor(this.fleet).requirePlan(this.db.plan(this.db.get(member.batch_id).planId).plan)
      const {code,unsafe}=failureOutcomeOf(adapter,controller,job)
      return {status:'failed',code,jobId:job.id,reserved:unsafe}
    }
    return { ...unknown('BATCH_JOB_STILL_UNRESOLVED'), jobId: job.id }
  }

  reconcile(id) {
    if (this.stopped) throw batchError(409, 'BATCH_RECOVERY_STOPPED', '核對服務已停止')
    if (this.flights.has(id)) return this.flights.get(id)
    const batch=this.db.get(id)
    if(batch) {
      const plan=this.db.plan(batch.planId).plan
      // Nothing can advance these members without their adapter, so leave close able to hand them off.
      if(!actionsFor(this.fleet).byPlan(plan)&&['paused_restart','needs_reconciliation'].includes(batch.status))this.db.unknownAction(id)
      actionsFor(this.fleet).requirePlan(plan)
    }
    const token = randomUUID(), members = this.db.beginReconcile(id, token)
    const promise = Promise.resolve().then(async () => {
      const results = []
      for (const member of members.filter(item => ['admitting','running','unknown'].includes(item.status))) {
        let forcedUnknown = null
        try {
          const { controller, job, valid } = this.lookup(member)
          if (valid && job.status === 'unknown' && this.fleet.hardwareEnabled) {
            try {
              const plan = this.db.plan(batch.planId).plan
              const adapter = actionsFor(this.fleet).requirePlan(plan)
              if (adapter.resume) {
                await adapter.resume({ controller, fleet: this.fleet, frozen: plan.members[member.position],
                  child: controller.store.getPlan(member.child_plan_id), isStopped: () => this.stopped }, job.id)
              } else await controller.resumeJob(job.id)
            }
            catch { forcedUnknown = 'BATCH_RESUME_FAILED' }
          }
        } catch { forcedUnknown = 'BATCH_RECOVERY_READ_FAILED' }
        if (this.stopped) return null
        results.push({ memberId: member.id, forcedUnknown })
      }
      if (this.stopped) return null
      return this.db.completeReconcile(id, token, results, (result, member) => {
        if (result.forcedUnknown) return unknown(result.forcedUnknown)
        try { return this.project(member) }
        catch { return unknown('BATCH_RECOVERY_READ_FAILED') }
      })
    }).finally(() => {
      this.flights.delete(id)
      if (!this.stopped) this.db.endReconcile(id, token)
    })
    this.flights.set(id, promise)
    return promise
  }

  close(id, input) {
    if (this.stopped || this.flights.has(id)) throw batchError(409, 'BATCH_CLOSE_BUSY', '請等待本次核對結束')
    return this.db.closeUnresolved(id, input, member => {
      try { return this.releasable(member) }
      catch { return false }
    })
  }

  releasable(member) {
    const plan = this.db.plan(this.db.get(member.batch_id).planId).plan
    const held = (controller, job) => ['unknown','running','queued'].includes(job.status) && controller.store.unresolved()?.id === job.id
    if (actionsFor(this.fleet).byPlan(plan)) {
      const { controller, job, valid } = this.lookup(member)
      return valid && held(controller, job)
    }
    // The adapter is gone (for example after a rollback), so only the generic binding can be proven.
    const controller = this.fleet.controllers.get(member.node_uuid)
    const binding = controller.store.byIdempotency(member.child_idem)
    if (!binding) return !member.job_id && !(member.child_plan_id && controller.store.getPlan(member.child_plan_id)?.consumed)
    const job = controller.store.getJob(binding.id)
    return Boolean(job && binding.plan_id === member.child_plan_id && (!member.job_id || member.job_id === job.id)
      && (['completed','failed'].includes(job.status) || held(controller, job)))
  }

  stop() { this.stopped = true }
}
