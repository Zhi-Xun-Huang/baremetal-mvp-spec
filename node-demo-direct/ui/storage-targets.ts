// Single source of UI deployment-target derivation (T178 S6). Mirrors
// server/batch-preflight.mjs checkStorage (lines 52-75) + domain.mjs
// storageTarget + storage-deployment-gate.mjs checkRaidDeploymentTopology so
// the batch deploy dialog and the single-node flow agree with the server on
// which storage targets an operator can pick.
//
// Inputs (all optional-safe):
// - disks: the approved disk set reported by the machine (profile.disks).
// - storageMode: 'direct' | 'raid1'.
// - storageReceipt: the erase/RAID receipt target ({kind, memberWwns}) — the
//   RAID member WWNs the last erase configured; server falls back to all disks
//   when the receipt is missing.
// - raidTargetBindingVersion: profile's binding version; raid1 is only offered
//   with the v1 binding or exactly two disks (server checkRaidDeploymentTopology).
//
// Output mirrors the server: for raid1 a single {kind:'raid', memberWwns}
// (sorted, from the receipt or both/all disks); for direct one
// {kind:'disk', memberWwns:[wwn]} per approved disk. Invalid inputs yield no
// candidates plus a reason code matching the server's issue codes.

export type StorageModeInput = 'direct' | 'raid1'

export interface StorageTargetView {
  kind: 'disk' | 'raid'
  memberWwns: string[]
}

export interface StorageDiskInput {
  wwn: string
  model?: string
  serial?: string
}

export interface StorageReceiptInput {
  target?: { kind?: string; memberWwns?: unknown } | null
}

export interface DeployTargetOptionsInput {
  disks: StorageDiskInput[] | null | undefined
  storageMode: StorageModeInput | string | null | undefined
  storageReceipt?: StorageReceiptInput | null
  raidTargetBindingVersion?: string | null
}

export interface DeployTargetOptionsResult {
  targets: StorageTargetView[]
  storageMode: StorageModeInput | null
  // Server parity: why no target is offered (same code strings as batch-preflight).
  reasonCode: 'STORAGE_TARGET_UNAVAILABLE' | 'RAID_TOPOLOGY_UNSUPPORTED' | null
}

export function isValidStorageMode(mode: unknown): mode is StorageModeInput {
  return mode === 'direct' || mode === 'raid1'
}

export function serializeStorageTarget(target: StorageTargetView): string {
  return `${target.kind}:${[...target.memberWwns].sort().join('+')}`
}

// Server parity (domain.mjs storageTarget): exact kind, exact member count,
// unique members, every member present in disks; returns sorted members.
function normalizeTarget(
  value: StorageTargetView,
  disks: StorageDiskInput[],
  mode: StorageModeInput,
): StorageTargetView | null {
  const expectedKind = mode === 'raid1' ? 'raid' : 'disk'
  const expectedCount = mode === 'raid1' ? 2 : 1
  if (value.kind !== expectedKind) return null
  if (!Array.isArray(value.memberWwns) || value.memberWwns.length !== expectedCount) return null
  const members = value.memberWwns.filter(w => typeof w === 'string' && w.trim())
  if (members.length !== expectedCount || new Set(members).size !== expectedCount) return null
  const known = new Set(disks.map(d => d.wwn))
  if (!members.every(w => known.has(w))) return null
  return { kind: expectedKind, memberWwns: [...members].sort() }
}

// Server parity (storage-deployment-gate.mjs checkRaidDeploymentTopology):
// without the v1 binding the IPA only supports a plain two-disk RAID1.
export function raidTopologySupported(
  mode: StorageModeInput,
  disks: StorageDiskInput[],
  raidTargetBindingVersion?: string | null,
): boolean {
  if (mode !== 'raid1') return true
  if (raidTargetBindingVersion === 'aidc-os-raid-target/v1') return true
  return Array.isArray(disks) && disks.length === 2
}

export function deployTargetOptions(input: DeployTargetOptionsInput): DeployTargetOptionsResult {
  const mode = isValidStorageMode(input.storageMode) ? input.storageMode : null
  const disks = Array.isArray(input.disks)
    ? input.disks.filter(d => d && typeof d.wwn === 'string' && d.wwn.trim())
    : []
  // Server parity: mode must be valid, disks non-empty, wwns unique.
  if (!mode || !disks.length
      || disks.some(d => typeof d.wwn !== 'string' || !d.wwn.trim())
      || new Set(disks.map(d => d.wwn)).size !== disks.length) {
    return { targets: [], storageMode: mode, reasonCode: 'STORAGE_TARGET_UNAVAILABLE' }
  }
  if (!raidTopologySupported(mode, disks, input.raidTargetBindingVersion)) {
    return { targets: [], storageMode: mode, reasonCode: 'RAID_TOPOLOGY_UNSUPPORTED' }
  }
  try {
    if (mode === 'raid1') {
      const receiptTarget = input.storageReceipt?.target
      const fallback: StorageTargetView = {
        kind: 'raid',
        memberWwns: disks.map(d => d.wwn),
      }
      const candidate = receiptTarget && typeof receiptTarget === 'object' && Array.isArray(receiptTarget.memberWwns)
        ? { kind: 'raid' as const, memberWwns: receiptTarget.memberWwns as string[] }
        : fallback
      const target = normalizeTarget(candidate, disks, 'raid1')
      if (!target) throw new Error('invalid target')
      return { targets: [target], storageMode: 'raid1', reasonCode: null }
    }
    const targets = disks
      .map(disk => normalizeTarget({ kind: 'disk', memberWwns: [disk.wwn] }, disks, 'direct'))
      .filter((t): t is StorageTargetView => t !== null)
    if (!targets.length) throw new Error('no valid direct targets')
    return { targets, storageMode: 'direct', reasonCode: null }
  } catch {
    return { targets: [], storageMode: mode, reasonCode: 'STORAGE_TARGET_UNAVAILABLE' }
  }
}

// Unified single-disk label shared with ui/batch/format.ts diskLabel:
// model · serial · full WWN (falls back to the wwn alone when the disk is unknown).
export function diskTargetLabel(
  wwn: string,
  disks: Array<{ wwn: string; model?: string; serial?: string }>,
): string {
  const disk = disks.find(d => d.wwn === wwn)
  if (!disk) return wwn
  return [disk.model, disk.serial, disk.wwn].filter(v => typeof v === 'string' && v.trim()).join(' · ')
}
