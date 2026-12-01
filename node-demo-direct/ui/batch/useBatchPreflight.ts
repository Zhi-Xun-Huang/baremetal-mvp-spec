import { ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import type { BatchPreflightIssue, DemoState } from '../../contracts/demo-api'

export interface BasePreflightNode {
  nodeUuid: string
  eligible: boolean
  reasons: BatchPreflightIssue[]
  warnings: BatchPreflightIssue[]
  provisionState?: string | null
  powerState?: string | null
}

export interface UseBatchPreflightOptions<N extends BasePreflightNode> {
  open: () => boolean
  assets: () => DemoState['assets']
  selectedNodeMap: Ref<Record<string, boolean>>
  dialogError: Ref<string>
  fetchPreflight: (nodeUuids: string[]) => Promise<{ eligible: boolean; nodes: N[] }>
  formatError: (err: unknown) => string
  withSuppressedInvalidate?: (fn: () => void) => void
  onUpdated?: (nodes: Map<string, N>) => void
}

export function useBatchPreflight<N extends BasePreflightNode>(options: UseBatchPreflightOptions<N>) {
  const preflightNodes: ShallowRef<Map<string, N>> = shallowRef(new Map<string, N>())
  const preflightLoading = ref(false)
  let preflightSeq = 0

  const runSilent = (fn: () => void) => {
    if (options.withSuppressedInvalidate) {
      options.withSuppressedInvalidate(fn)
    } else {
      fn()
    }
  }

  async function runPreflight() {
    const nodeUuids = options.assets().map(a => a.machine.id).filter(Boolean)
    if (!nodeUuids.length) {
      preflightNodes.value = new Map()
      return
    }
    const seq = ++preflightSeq
    preflightLoading.value = true
    options.dialogError.value = ''
    try {
      const res = await options.fetchPreflight(nodeUuids)
      if (seq !== preflightSeq || !options.open()) return
      runSilent(() => {
        const nextMap = new Map<string, N>()
        for (const row of res.nodes) {
          nextMap.set(row.nodeUuid, row)
          if (!row.eligible) {
            options.selectedNodeMap.value[row.nodeUuid] = false
          }
        }
        preflightNodes.value = nextMap
        options.onUpdated?.(nextMap)
      })
    } catch (err) {
      if (seq === preflightSeq) {
        options.dialogError.value = options.formatError(err)
        runSilent(() => {
          preflightNodes.value = new Map()
        })
      }
    } finally {
      if (seq === preflightSeq) {
        preflightLoading.value = false
      }
    }
  }

  function mergePreflightNodes(nodes: N[]) {
    runSilent(() => {
      const nextMap = new Map(preflightNodes.value)
      for (const node of nodes) {
        nextMap.set(node.nodeUuid, node)
        if (!node.eligible) {
          options.selectedNodeMap.value[node.nodeUuid] = false
        }
      }
      preflightNodes.value = nextMap
      options.onUpdated?.(nextMap)
    })
  }

  function resetPreflight() {
    preflightSeq++
    preflightNodes.value = new Map()
    preflightLoading.value = false
  }

  return {
    preflightNodes,
    preflightLoading,
    runPreflight,
    mergePreflightNodes,
    resetPreflight,
  }
}
