import { batchDigest, batchError, publicBatchPlan } from './batch-plan.mjs'
import { actionsFor, failureOutcomeOf } from './batch-actions.mjs'

export class BatchDispatcher {
  constructor(fleet, { pollMs = 250, now = Date.now } = {}) {
    this.fleet = fleet
    this.db = fleet.batchDatabase()
    this.pollMs = pollMs
    this.now = now
    this.tasks = new Map()
    this.stopped = false
  }

  start(id, features = { deploy: this.fleet.batchDeployEnabled, dispatch: this.fleet.batchDispatchEnabled }) {
    if (this.stopped || !features.deploy || !features.dispatch || !this.fleet.hardwareEnabled || this.fleet.administrativePending()
        || this.fleet.executingNodes.size || [...this.fleet.controllers.values()].some(controller =>
          controller.store.unresolved() || controller.refreshPromise || controller.catalogPromise)) return false
    const stored=this.db.plan(this.db.get(id)?.planId)
    if(stored)actionsFor(this.fleet).requirePlan(stored.plan)
    if (!this.db.start(id)) return false
    this.batchId = id
    this.queue()
    return true
  }

  queue() {
    if (this.stopped || this.timer || !this.batchId) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.stopped) return
      try { this.tick() }
      catch {
        // The DB remains dispatching (and fenced) when local observation fails.
        // Retrying a local read never repeats a claim or a deployment.
      }
      this.queue()
    }, this.pollMs)
    this.timer.unref()
  }

  tick() {
    if (this.stopped || !this.batchId) return
    const id = this.batchId
    let batch = this.db.get(id)
    if (!batch || !['dispatching','draining'].includes(batch.status)) { this.batchId = null; return }
    let adapter
    try { adapter=actionsFor(this.fleet).requirePlan(this.db.plan(batch.planId).plan) }
    catch(error) { this.db.unknownAction(id);this.batchId=null;throw error }
    for (const member of batch.members.filter(member => member.status === 'running')) {
      const controller = this.fleet.controllers.get(member.nodeUuid)
      const job = controller?.store.getJob(member.jobId)
      if (!job || job.status === 'unknown') this.db.settle(id, member.memberId, 'unknown', 'BATCH_JOB_UNKNOWN', true)
      else if (job.status === 'completed') this.db.settle(id, member.memberId, 'succeeded', null)
      else if (job.status === 'failed') {
        const {code,unsafe}=failureOutcomeOf(adapter,controller,job)
        this.db.settle(id,member.memberId,'failed',code,unsafe)
      }
    }
    if (!this.localFailure && this.fleet.hardwareEnabled && !this.fleet.administrativePending()) {
      let member
      while ((member = this.db.claim(id, this.now()))) {
        const claimed = member
        const task = this.admit(id, claimed).catch(() => {
          this.localFailure = true
          if (!this.stopped) {
            try { this.db.settle(id, claimed.id, 'unknown', 'BATCH_LOCAL_RESULT_UNCERTAIN', true) } catch { /* Keep the durable admission fenced. */ }
          }
        }).finally(() => {
          this.tasks.delete(claimed.id)
          this.queue()
        })
        this.tasks.set(claimed.id, task)
      }
    }
    this.db.finish(id)
    batch = this.db.get(id)
    if (!['dispatching','draining'].includes(batch.status)) this.batchId = null
  }

  verifyMember(plan, frozen) {
    const {digest,...fields}=publicBatchPlan(plan,actionsFor(this.fleet))
    if(batchDigest(fields)!==digest)throw batchError(409,'BATCH_DIGEST_MISMATCH','批次計畫摘要不符')
    return actionsFor(this.fleet).requirePlan(plan)
  }

  checkAdmissionWindow(id) {
    const batch = this.db.get(id)
    const deadline = Math.min(Date.parse(batch.dispatchDeadlineAt), Date.parse(batch.confirmedAt) + 2 * 60 * 60_000)
    if (!Number.isFinite(deadline) || this.now() >= deadline) throw batchError(409, 'BATCH_DISPATCH_EXPIRED', '批次派發期限已過')
    if (!this.fleet.hardwareEnabled) throw batchError(409, 'BATCH_HARDWARE_DISABLED', '操作服務已停用')
  }

  async admit(id, member) {
    const controller = this.fleet.controllers.get(member.node_uuid)
    let executing = false
    let childPlanId = null
    let adapter
    try {
      const plan = this.db.plan(this.db.get(id).planId).plan
      adapter=actionsFor(this.fleet).requirePlan(plan)
      const frozen = plan.members[member.position]
      if (!controller || frozen.nodeUuid !== member.node_uuid) throw batchError(409, 'BATCH_MEMBER_MISSING', '找不到批次節點')
      await controller.refresh()
      if (this.stopped) return
      if (controller.connected !== true) throw batchError(503, 'BATCH_LIVE_READ_FAILED', '無法取得節點最新狀態')
      this.checkAdmissionWindow(id)
      this.fleet.autoDeployChain?.guard(id, controller)
      this.verifyMember(plan,frozen)
      const context={plan,frozen,controller,fleet:this.fleet,id,isStopped:()=>this.stopped}
      const child=await adapter.prepare(context)
      if(this.stopped)return
      childPlanId=child.id
      this.db.childPlan(member.id,child.id)
      if (!this.db.checkBeforeExecute(id, member.id)) return
      adapter.verify({...context,child})
      const childOptions = adapter.childExecuteOptions?.({...context,child})
      this.checkAdmissionWindow(id)
      if (!this.db.checkBeforeExecute(id, member.id)) return
      // After this boundary an uncertain admission is looked up by the durable
      // child idempotency key. It must never be classified as a pre-write block.
      executing = true
      const beforeBegin = (storedChild, liveState) => {
        if (this.stopped) throw batchError(409, 'BATCH_STOPPED_BEFORE_EXECUTE', '批次已停止，這台未送出')
        this.db.assertBeforeBegin(id, member.id)
        this.checkAdmissionWindow(id)
        this.fleet.autoDeployChain?.guard(id, controller)
        adapter.beforeBegin?.({ ...context, child: storedChild, liveState })
      }
      const value = { planId: child.id, confirmation: child.confirmation,
        ...adapter.executeFlags, ...(childOptions?.forceOffFallback !== undefined ? {forceOffFallback:childOptions.forceOffFallback} : {}),
        idempotencyKey: member.child_idem }
      const { jobId } = await (adapter.execute
        ? adapter.execute({ ...context, child }, value, beforeBegin)
        : controller.execute(value, { beforeBegin }))
      if (this.stopped) return
      const binding = controller.store.byIdempotency(member.child_idem)
      if (binding?.id !== jobId || binding.plan_id !== childPlanId) throw new Error('Batch child job binding mismatch')
      if (!this.db.running(member.id, jobId)) throw new Error('Batch admission binding lost')
    } catch (error) {
      if (this.stopped) return
      const submitted = executing && controller?.store.byIdempotency(member.child_idem)
      if (submitted && (submitted.plan_id !== childPlanId || controller.store.getJob(submitted.id)?.action !== adapter.jobAction)) {
        this.db.settle(id, member.id, 'unknown', 'BATCH_JOB_BINDING_MISMATCH', true)
      }
      else if (submitted) this.db.running(member.id, submitted.id)
      else if(error.code==='BATCH_ACTION_UNKNOWN') this.db.settle(id,member.id,'unknown',error.code,true)
      // store.begin commits the job, its idempotency key and the plan use together before any
      // worker call, so no record and an unused plan prove execute was refused before anything started.
      else if(executing && controller.store.getPlan(childPlanId)?.consumed) this.db.settle(id,member.id,'unknown','BATCH_LOCAL_RESULT_UNCERTAIN',true)
      else this.db.settle(id, member.id, 'blocked', error.status && /^[A-Z][A-Z0-9_]+$/.test(error.code)
        ? error.code : 'BATCH_CHILD_PRECHECK_FAILED')
    }
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.timer = null
  }
}
