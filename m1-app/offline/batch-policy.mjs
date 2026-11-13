// Public single-node endpoints must not bypass a batch's cohort/wave approval.
// Historical member work orders remain readable; mutations go through BatchCenter.
import { DomainError } from './policy.mjs'
export function assertNotBatchNode(engine, nodeId) {
  if (typeof nodeId !== 'string' || !/^sim-[A-Za-z0-9-]{1,116}$/.test(nodeId)) throw new DomainError('SCHEMA_INVALID')
  if (engine.all('batch_member').some(member => member.node_id === nodeId)) throw new DomainError('BATCH_ACTION_REQUIRED', 409)
}
export function assertNotBatchDeployment(engine, deploymentId) {
  if (engine.get('batch_member', deploymentId)) throw new DomainError('BATCH_ACTION_REQUIRED', 409)
}
