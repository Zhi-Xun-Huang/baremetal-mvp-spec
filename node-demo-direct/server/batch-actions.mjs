import { deployBatchAction } from './batch-deploy.mjs'
import { inspectBatchAction } from './batch-inspect.mjs'
import { readyBatchAction } from './batch-ready.mjs'
import { prepareBatchAction } from './batch-prepare.mjs'
import { eraseBatchAction } from './batch-erase.mjs'
import { ipBatchAction } from './batch-ip.mjs'
import { recycleBatchAction } from './batch-recycle.mjs'
import { batchError } from './batch-core.mjs'

// Immutable registry; alternative adapters are supplied explicitly by tests or
// a future composition root. Production registers only implemented actions.
export function createBatchActionRegistry(adapters = [deployBatchAction, inspectBatchAction, readyBatchAction, prepareBatchAction, eraseBatchAction, ipBatchAction, recycleBatchAction]) {
  const ids = new Map(), plans = new Map()
  for (const adapter of adapters) {
    if (!adapter || !adapter.id || !adapter.planAction || !adapter.jobAction || ids.has(adapter.id) || plans.has(adapter.planAction)
        || !['parse','preflight','capture','confirmation','prepare','verify','matchesChild','failureOutcome','memberMessage','batchFields'].every(key => typeof adapter[key] === 'function')
        || (adapter.driftView !== undefined && typeof adapter.driftView !== 'function')
        || (adapter.childExecuteOptions !== undefined && typeof adapter.childExecuteOptions !== 'function')
        || !Array.isArray(adapter.consent) || !Array.isArray(adapter.privateFields)
        || new Set(adapter.consent).size !== adapter.consent.length
        || adapter.consent.some(key => typeof key !== 'string' || ['planId','confirmation','digest','idempotencyKey'].includes(key))
        || Object.entries(adapter.executeFlags ?? {}).some(([key,value]) => !adapter.consent.includes(key) || value !== true)
        || adapter.privateFields.some(key => ['id','action','digest','createdBy','createdAt','expiresAt','confirmation','members','request'].includes(key))) throw new Error('Invalid batch action adapter')
    const value=Object.freeze({...adapter, consent:Object.freeze([...adapter.consent]), privateFields:Object.freeze([...adapter.privateFields]), executeFlags:Object.freeze({...adapter.executeFlags})})
    ids.set(value.id,value); plans.set(value.planAction,value)
  }
  const missing=()=>{throw batchError(409,'BATCH_ACTION_UNKNOWN','批次動作未註冊，請核對原批次')}
  return Object.freeze({
    byId: id => ids.get(id), byPlan: plan => plans.get(plan?.action),
    requireId: id => ids.get(id) ?? missing(), requirePlan: plan => plans.get(plan?.action) ?? missing(),
    consentFields: Object.freeze([...new Set([...ids.values()].flatMap(a=>[...a.consent, ...(a.optionalConsent ?? [])]))]),
  })
}
export const defaultBatchActions=createBatchActionRegistry()
// A failed job must always settle, or the batch never finishes. No usable answer means the outcome is unproven.
export function failureOutcomeOf(adapter,controller,job) {
  try {
    const outcome=adapter.failureOutcome(controller,job)
    if(/^[A-Z][A-Z0-9_]+$/.test(outcome?.code)&&typeof outcome.unsafe==='boolean')return outcome
  } catch { /* Fall through to the unproven outcome. */ }
  return {code:'BATCH_JOB_FAILED_WRITES_UNCERTAIN',unsafe:true}
}
export const actionsFor=fleet=>fleet?.batchActionRegistry ?? defaultBatchActions
