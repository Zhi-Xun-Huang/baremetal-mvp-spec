// Construct a pre-unification plan for legacy journal tests.
import { randomUUID } from 'node:crypto'
import { customerHoldActions, CUSTOMER_HOLD_INCONSISTENT, snapshotHash } from '../../server/domain.mjs'

export async function legacyHoldPlan(controller, action) {
  if (action !== 'hold_release') await controller.refresh()
  const hold = controller.store.customerHoldState()
  const view = controller.customerHoldView(hold)
  const kind = action.slice('hold_'.length)
  if (!view[kind+'Enabled']) throw new Error(hold.backupIssue && action === 'hold_restore'
    ? CUSTOMER_HOLD_INCONSISTENT + '（無法核對保存的部署資料）' : view[kind+'Reason'])
  const backup = controller.customerHoldBackup(hold)
  const snapshot = controller.store.get('snapshot'), spec = customerHoldActions[action]
  const latest = view.latestJob
  const retryOf = action === 'hold_restore' && latest?.action === action && latest.status === 'failed' && !latest.retriedBy
    && controller.store.getPlan(controller.store.getJob(latest.id).plan_id)?.holdId === hold.jobId ? latest.id : undefined
  const plan = {id:randomUUID(),action,title:spec.title,nodeName:controller.profile.nodeName,nodeUuid:controller.profile.nodeUuid,
    profileHash:controller.profileHash,cycleNumber:controller.store.cycleNumber(), expiresAt:new Date(Date.now()+120_000).toISOString(),
    confirmation:action === 'hold_release' ? '' : spec.title+' '+controller.profile.nodeName,
    destructive:false,disks:[],effects:spec.effects,shutdownMayBeNeeded:action === 'hold_start',
    savedSummary:action === 'hold_start' ? controller.customerHoldSummary(snapshot?.node,(snapshot?.vifs ?? []).map(vif => vif.ID ?? vif.id)) : view.savedSummary,
    snapshotHash:snapshotHash(snapshot),holdId:hold?.jobId ?? null,holdDigest:backup?.sha256 ?? null,...(retryOf ? {retryOf} : {})}
  controller.store.plan(plan)
  const {snapshotHash:_,holdId:__,holdDigest:___,...publicPlan} = plan
  return publicPlan
}
