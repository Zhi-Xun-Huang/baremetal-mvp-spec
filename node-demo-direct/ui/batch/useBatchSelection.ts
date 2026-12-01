import { computed, ref, type Ref } from 'vue'
import type { DemoState } from '../../contracts/demo-api'

export interface SelectablePreflightNode {
  nodeUuid: string
  eligible: boolean
}

export function useBatchSelection<N extends SelectablePreflightNode>(
  assets: () => DemoState['assets'],
  preflightNodes: Ref<Map<string, N>>,
) {
  const selectedNodeMap = ref<Record<string, boolean>>({})

  // Select-all only ever covers machines the latest preflight found eligible.
  const eligibleIds = computed(() =>
    assets()
      .map(asset => asset.machine.id)
      .filter(id => preflightNodes.value.get(id)?.eligible === true),
  )

  const selectedNodeUuids = computed(() =>
    assets()
      .map(asset => asset.machine.id)
      .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
  )

  const allSelected = computed(() =>
    eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true),
  )

  const someSelected = computed(() =>
    !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true),
  )

  function onToggleAll(value: unknown) {
    const next = { ...selectedNodeMap.value }
    for (const id of eligibleIds.value) {
      next[id] = value === true
    }
    selectedNodeMap.value = next
  }

  function uncheckIneligible(nodes: Iterable<SelectablePreflightNode>) {
    for (const row of nodes) {
      if (!row.eligible) {
        selectedNodeMap.value[row.nodeUuid] = false
      }
    }
  }

  function resetSelection() {
    selectedNodeMap.value = {}
  }

  return {
    selectedNodeMap,
    eligibleIds,
    selectedNodeUuids,
    allSelected,
    someSelected,
    onToggleAll,
    uncheckIneligible,
    resetSelection,
  }
}
