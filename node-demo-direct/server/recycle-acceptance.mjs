import { batchDigest } from './batch-core.mjs'

const acceptanceChecks = ['boot', 'network', 'rootDisk', 'gpu', 'excludedDisk']

export function acceptanceDigest(store, nodeUuid, storageMode, now) {
  const accepted = store.get('acceptance')
  if (accepted?.nodeUuid !== nodeUuid || accepted.source !== 'operator-attestation'
      || !acceptanceChecks.every(check => accepted[check] === true)
      || (storageMode === 'raid1' && accepted.raid !== true) || typeof accepted.at !== 'string') return null
  const at = Date.parse(accepted.at), cycle = store.cycleNumber()
  if (Object.hasOwn(accepted, 'cycleNumber') && accepted.cycleNumber !== cycle) return null
  // The previous cycle closes atomically with the increment. For the first
  // cycle (or an imported store without that archive), use the current cycle's
  // successful deploy as a durable lower bound for when acceptance could occur.
  const prior = store.get('cycleArchives', []).find(entry => entry.number === cycle - 1)
  const deploy = store.db.prepare("SELECT created_at,finished_at FROM jobs WHERE cycle_number=? AND action='deploy' AND status='completed' ORDER BY rowid DESC LIMIT 1").get(cycle)
  const deployedAt = Date.parse(deploy?.finished_at ?? deploy?.created_at), closedAt = Date.parse(prior?.closedAt)
  if (!Number.isFinite(deployedAt) || !Number.isFinite(at) || at < deployedAt || (Number.isFinite(closedAt) && at < closedAt) || at > now) return null
  return batchDigest({ ...accepted, at: new Date(at).toISOString(), cycleNumber: cycle })
}

