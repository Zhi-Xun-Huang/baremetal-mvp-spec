import { computed, ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import { demoApi, operationId } from '../client'
import { usePlanCountdown } from './usePlanCountdown'
import type { BatchConfirmRequest, BatchPreflightIssue } from '../../contracts/demo-api'

export interface BaseFrozenMember {
  nodeUuid: string
  nodeName: string
  warnings?: BatchPreflightIssue[]
}

export interface BaseFrozenPlan<M extends BaseFrozenMember = BaseFrozenMember> {
  id: string
  digest: string
  confirmation: string
  expiresAt: string
  concurrency: number
  members: M[]
}

export interface UseFrozenPlanOptions<P extends BaseFrozenPlan<M>, M extends BaseFrozenMember, N> {
  open: () => boolean
  hardwareEnabled: () => boolean
  externalBusy: () => boolean
  preflightLoading: () => boolean
  canCreate: () => boolean
  destructive: () => boolean
  dialogError: Ref<string>
  requestPlan: () => Promise<{ eligible: boolean; nodes: N[]; plan: P | null }>
  onIneligiblePlan: (nodes: N[]) => void
  ineligibleMessage: () => string
  expiredSubmitMessage: () => string
  formatError: (err: unknown) => string
  onSubmitted: (batchId: string) => void
  extraConfirmReady?: (plan: P) => boolean
  extraConfirmFields?: (plan: P) => Partial<Pick<BatchConfirmRequest, 'releaseNetwork'>>
  onResetExtraGates?: () => void
}

export function useFrozenPlan<
  P extends BaseFrozenPlan<M>,
  M extends BaseFrozenMember = P['members'][number],
  N = unknown,
>(options: UseFrozenPlanOptions<P, M, N>) {
  const frozenPlan: ShallowRef<P | null> = shallowRef(null)
  const confirmWindow = ref(false)
  const confirmOverwrite = ref(false)
  const planIdempotencyKey = ref('')
  const localBusy = ref(false)

  let requestSeq = 0
  let suppressInvalidate = false

  const { remainingSeconds, planExpired, startCountdown, stopCountdown } = usePlanCountdown(
    () => frozenPlan.value?.expiresAt,
  )

  const anyBusy = computed(() => options.externalBusy() || localBusy.value)

  function withSuppressedInvalidate(fn: () => void) {
    const prev = suppressInvalidate
    suppressInvalidate = true
    try {
      fn()
    } finally {
      suppressInvalidate = prev
    }
  }

  function resetConfirmationGates() {
    confirmWindow.value = false
    confirmOverwrite.value = false
    options.onResetExtraGates?.()
  }

  function invalidatePlan() {
    if (suppressInvalidate) return
    requestSeq++
    if (frozenPlan.value) {
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      stopCountdown()
    }
  }

  function resetPlanState() {
    requestSeq++
    stopCountdown()
    frozenPlan.value = null
    planIdempotencyKey.value = ''
    resetConfirmationGates()
    localBusy.value = false
  }

  const canCreatePlan = computed(() => {
    if (!options.hardwareEnabled() || anyBusy.value || options.preflightLoading()) return false
    return options.canCreate()
  })

  async function onCreatePlan() {
    if (!canCreatePlan.value) return
    const seq = ++requestSeq
    localBusy.value = true
    options.dialogError.value = ''
    try {
      const response = await options.requestPlan()
      if (seq !== requestSeq || !options.open()) return
      if (!response.eligible || !response.plan) {
        options.onIneligiblePlan(response.nodes)
        options.dialogError.value = options.ineligibleMessage()
        frozenPlan.value = null
        planIdempotencyKey.value = ''
        resetConfirmationGates()
        return
      }
      frozenPlan.value = response.plan
      planIdempotencyKey.value = operationId()
      resetConfirmationGates()
      startCountdown()
    } catch (err) {
      if (seq === requestSeq) {
        options.dialogError.value = options.formatError(err)
      }
    } finally {
      if (seq === requestSeq) {
        localBusy.value = false
      }
    }
  }

  function onBackToSelection() {
    if (localBusy.value) return
    invalidatePlan()
    options.dialogError.value = ''
  }

  const confirmSubmitReady = computed(() => {
    const plan = frozenPlan.value
    if (!plan || !options.hardwareEnabled() || anyBusy.value || planExpired.value) return false
    if (!confirmWindow.value) return false
    if (options.destructive() && !confirmOverwrite.value) return false
    if (options.extraConfirmReady && !options.extraConfirmReady(plan)) return false
    return true
  })

  async function onSubmitConfirm() {
    const plan = frozenPlan.value
    if (!plan || !confirmSubmitReady.value) return
    if (Date.parse(plan.expiresAt) <= Date.now()) {
      options.dialogError.value = options.expiredSubmitMessage()
      return
    }
    const idemKey = planIdempotencyKey.value || (planIdempotencyKey.value = operationId())
    localBusy.value = true
    options.dialogError.value = ''
    try {
      // Consent values come directly from the checkboxes; omit overwriteDisks on non-destructive steps.
      const payload: BatchConfirmRequest = {
        planId: plan.id,
        digest: plan.digest,
        confirmation: plan.confirmation,
        exclusiveWindow: confirmWindow.value,
        ...(options.destructive() ? { overwriteDisks: confirmOverwrite.value } : {}),
        ...(options.extraConfirmFields ? options.extraConfirmFields(plan) : {}),
        idempotencyKey: idemKey,
      }
      const res = await demoApi.batchConfirm(payload)
      options.onSubmitted(res.batchId)
    } catch (err) {
      // Keep frozenPlan and planIdempotencyKey intact so retrying the same confirmation reuses the key.
      options.dialogError.value = options.formatError(err)
    } finally {
      localBusy.value = false
    }
  }

  return {
    frozenPlan,
    confirmWindow,
    confirmOverwrite,
    planIdempotencyKey,
    localBusy,
    anyBusy,
    remainingSeconds,
    planExpired,
    canCreatePlan,
    confirmSubmitReady,
    withSuppressedInvalidate,
    resetConfirmationGates,
    invalidatePlan,
    resetPlanState,
    onCreatePlan,
    onBackToSelection,
    onSubmitConfirm,
  }
}
