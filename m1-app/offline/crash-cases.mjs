import { DomainError } from './policy.mjs'

// Synthetic model-only catalog. expected_* are validator comparisons, not run results
// or evidence of process-kill recovery, hardware qualification or shared acceptance.
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function scenario(id, cut, title, description, expected_calls, expected_state, expected_fence) {
  return { id, cut, title, description, expected_calls, expected_state, expected_fence }
}

export const crashCases = deepFreeze([
  scenario('C1', 'C1', 'Before admission commit',
    'Original calls are zero. With no restore or claim, a revoked old sender and valid approval/gates permit first admission and one send; correlated completion permits release.',
    1, 'succeeded', 'released'),
  scenario('C2', 'C2', 'Prepared before sending',
    'Never sending and never restored: actual old-sender revocation, valid approval/gates and no stop permit the first send and correlated completion/release.',
    1, 'succeeded', 'released'),
  scenario('C2-no-isolation', 'C2', 'Prepared without sender isolation',
    'Without actual old-sender revocation, do not send or release; quarantine for operator review.',
    0, 'awaiting_operator', 'quarantined'),
  scenario('C2-expired', 'C2', 'Prepared with expired approval',
    'With the old sender revoked and no prior sending, expired approval safely blocks without sending and releases the fence.',
    0, 'blocked', 'released'),
  scenario('C2-stopped', 'C2', 'Prepared with stop requested',
    'With the old sender revoked and no prior sending, stop safely cancels without sending and releases the fence.',
    0, 'cancelled', 'released'),
  scenario('C3', 'C3', 'Sending committed before socket',
    'Actual calls are zero but debug counts cannot justify redispatch. Recovery and replay do not send; unknown remains quarantined.',
    0, 'awaiting_operator', 'quarantined'),
  scenario('C4-zero', 'C4', 'In-flight response lost with zero calls',
    'The synthetic ledger has zero calls, but uncertain submission remains unknown; do not resend or release.',
    0, 'awaiting_operator', 'quarantined'),
  scenario('C4-one', 'C4', 'In-flight response lost after one call',
    'Remain unknown without resending. Read-only observation persists a correlated receipt; ack alone is insufficient. Persist completed-effect correlation and release evidence before release.',
    1, 'succeeded', 'released'),
  scenario('C5', 'C5', 'External acceptance before ack persistence',
    'Recover through the independent external ledger without resending. Persist correlated completion and release evidence; external acceptance alone is insufficient.',
    1, 'succeeded', 'released'),
  scenario('C6', 'C6', 'Ack persisted while effect works',
    'Ack and an idle string do not permit release. Persist correlated completed-effect proof and revoke the sender before releasing.',
    1, 'succeeded', 'released'),
  scenario('C7', 'C7', 'Restore to prepared checkpoint',
    'Restore platform only after one send; the independent ledger and restore-window flag survive. Deny new senders and redispatch; even reconciled completion cannot clear quarantine.',
    1, 'awaiting_operator', 'quarantined'),
  scenario('C7-empty', 'C7', 'Restore to checkpoint without job',
    'After one external send, restore platform without a job. Missing job or zero platform count is not idle; independent restore-window quarantine prevents redispatch and automatic release.',
    1, 'awaiting_operator', 'quarantined'),
  scenario('C7-late', 'C7', 'Old sender sends after restore',
    'Pause the old sender after sending commit and before socket. Restore denies a new sender but the old capability can still send its first call; actual revocation prevents further calls. Keep restore quarantine.',
    1, 'awaiting_operator', 'quarantined'),
  scenario('C8', 'C8', 'Completion persisted before release',
    'Revalidate persisted completion and node/domain correlation, revoked sender, idle and release evidence. Release without a second send or overwriting original succeeded.',
    1, 'succeeded', 'released'),
])

export function getCrashCase(id) {
  if (typeof id !== 'string') throw new DomainError('SCHEMA_INVALID')
  const record = crashCases.find(candidate => candidate.id === id)
  if (!record) throw new DomainError('SCHEMA_INVALID')
  return record
}
