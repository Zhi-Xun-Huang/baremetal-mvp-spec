import { DomainError } from './policy.mjs'

// A lifecycle owns its node across the gaps between independently approved jobs.
// Public legacy routes must not change that node behind the guided workflow.
export function assertNotLifecycleNode(engine, nodeId) {
  if (engine.all('lifecycle').some(record => record.node_id === nodeId)) {
    throw new DomainError('LIFECYCLE_ACTION_REQUIRED', 409)
  }
}
