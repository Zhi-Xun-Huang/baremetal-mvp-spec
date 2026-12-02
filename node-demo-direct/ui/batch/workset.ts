import { ref, type Ref } from 'vue'

// T178 §5 S5: the batch work set only decides which eligible machines a batch
// dialog pre-ticks the next time it opens. It never carries a frozen plan,
// consent or confirmation code; every dialog still re-runs its own preflight.
export const BATCH_WORKSET_KEY = 'aidc_batch_workset'

function parse(raw: string | null): string[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) return []
    return [...new Set(value as string[])]
  } catch {
    return []
  }
}

export function readBatchWorkset(): string[] {
  try {
    return parse(sessionStorage.getItem(BATCH_WORKSET_KEY))
  } catch {
    return []
  }
}

export const batchWorkset = ref<string[]>(readBatchWorkset())

export function writeBatchWorkset(nodeUuids: readonly string[]) {
  const next = [...new Set(nodeUuids.filter(id => typeof id === 'string' && id))]
  batchWorkset.value = next
  try {
    sessionStorage.setItem(BATCH_WORKSET_KEY, JSON.stringify(next))
  } catch { /* storage unavailable: the in-memory set still works */ }
}

export interface WorksetNode {
  nodeUuid: string
  eligible: boolean
}

// Ticks (initial ∩ eligible) once, after the first preflight of an open.
// Ineligible machines stay unticked and keep showing their reasons.
export function applyInitialSelection(
  selectedNodeMap: Ref<Record<string, boolean>>,
  nodes: Iterable<WorksetNode>,
  initial: readonly string[] | undefined,
) {
  const wanted = new Set(initial && initial.length ? initial : batchWorkset.value)
  if (!wanted.size) return
  const next = { ...selectedNodeMap.value }
  for (const node of nodes) {
    if (wanted.has(node.nodeUuid) && node.eligible) next[node.nodeUuid] = true
  }
  selectedNodeMap.value = next
}

// D1 MachineSelectBar helper: returns the IDs of all fleet assets sharing the
// currently viewed machine's provisionState (fleet state has no per-machine
// stage breakdown).
export function sameProvisionStateIds(
  assets: ReadonlyArray<{ machine: { id: string; provisionState: string } }>,
  currentMachineId: string,
): string[] {
  const current = assets.find(a => a.machine.id === currentMachineId)
  if (!current) return []
  return assets
    .filter(a => a.machine.provisionState === current.machine.provisionState)
    .map(a => a.machine.id)
}
