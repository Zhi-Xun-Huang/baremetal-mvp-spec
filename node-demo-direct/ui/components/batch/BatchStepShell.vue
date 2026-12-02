<script
  setup
  lang="ts"
  generic="N extends BasePreflightNode, P extends BaseFrozenPlan"
>
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { tr, locale } from '../../i18n'
import { formatIssue as formatIssueShared } from '../../batch/labels'
import { fmtTime as fmtTimeShared, formatResultError } from '../../batch/format'
import { useBatchSelection } from '../../batch/useBatchSelection'
import { useBatchPreflight, type BasePreflightNode } from '../../batch/useBatchPreflight'
import { useFrozenPlan, type BaseFrozenPlan } from '../../batch/useFrozenPlan'
import { applyInitialSelection, writeBatchWorkset } from '../../batch/workset'
import '../../batch/batch.css'
import type { BatchPreflightIssue, DemoState } from '../../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    open: boolean
    assets: DemoState['assets']
    hardwareEnabled: boolean
    busy: boolean
    testidPrefix: string
    destructive?: boolean
    autoPreflight?: boolean
    keepStage1Mounted?: boolean
    dialogClass?: string
    recheckTestid?: string
    recheckDisabled?: boolean
    selectDisabled?: boolean
    selectedCountTestid?: string
    selectAllAlwaysVisible?: boolean
    selectAllText?: (count: number) => string
    nodeCardTestidPrefix?: string
    nodeCheckboxTestidPrefix?: string
    showSwitchButton?: boolean
    reviewTestid?: string
    expiredAlertTestid?: string
    reviewMemberTestidPrefix?: string
    backTestid?: string
    backButtonText?: string
    selectTitle: string
    reviewTitle: string
    hardwareDisabledTitle: string
    selectSubheadText: (counts: { count: number; total: number }) => string
    preflightLoadingText?: string
    ineligiblePlanMessage: string
    concurrencyLabel?: string
    concurrencyText?: (n: number) => string
    countdownText?: (seconds: number) => string
    expiredCountdownText?: string
    explainType?: 'info' | 'warning'
    explainTitle?: string
    explainDescription?: string
    reviewSubheadText?: (count: number) => string
    windowConsentText: (formattedExpiresAt: string) => string
    overwriteConsentText?: (count: number) => string
    createPlanButtonText: string
    confirmButtonText: string
    fetchPreflight: (nodeUuids: string[]) => Promise<{ eligible: boolean; nodes: N[] }>
    createPlan: (selectedNodeUuids: string[]) => Promise<{ eligible: boolean; nodes: N[]; plan: P | null }>
    extraCanCreate?: (selectedNodeUuids: string[]) => boolean
    warningItemClassFn?: (code: string) => Record<string, boolean>
    onReset?: (reason?: 'open' | 'close' | 'submitted' | 'unmount') => void
    onPreflightUpdated?: (nodes: Map<string, N>) => void
    initialSelection?: string[]
  }>(),
  {
    destructive: false,
    autoPreflight: true,
    keepStage1Mounted: false,
    dialogClass: '',
    recheckTestid: undefined,
    recheckDisabled: false,
    selectDisabled: false,
    selectedCountTestid: undefined,
    selectAllAlwaysVisible: false,
    selectAllText: undefined,
    nodeCardTestidPrefix: undefined,
    nodeCheckboxTestidPrefix: undefined,
    showSwitchButton: true,
    reviewTestid: undefined,
    expiredAlertTestid: undefined,
    reviewMemberTestidPrefix: undefined,
    backTestid: undefined,
    backButtonText: undefined,
    preflightLoadingText: '',
    concurrencyLabel: '',
    concurrencyText: undefined,
    countdownText: undefined,
    expiredCountdownText: undefined,
    explainType: 'info',
    explainTitle: undefined,
    explainDescription: undefined,
    reviewSubheadText: undefined,
    overwriteConsentText: undefined,
    extraCanCreate: undefined,
    warningItemClassFn: undefined,
    onReset: undefined,
    onPreflightUpdated: undefined,
    initialSelection: undefined,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', batchId: string): void
  (e: 'select-node', nodeUuid: string): void
}>()

const formatIssue = (issue: BatchPreflightIssue) => formatIssueShared(issue, tr)
const fmtTime = (value: string | null | undefined) => fmtTimeShared(value, tr, () => locale.value)
const formatError = (err: unknown) => formatResultError(err, tr)

const dialogError = ref('')

// Temporary holder wired before useBatchSelection/useBatchPreflight circular ref
let suppressBridge: ((fn: () => void) => void) | undefined
let mergeBridge: ((nodes: N[]) => void) | undefined

const preflightNodesProxy = shallowRef(new Map<string, N>())
// S5: pre-tick (work set ∩ eligible) once, after the first preflight of each open.
let pendingInitialSelection = false
const {
  selectedNodeMap,
  eligibleIds,
  selectedNodeUuids,
  allSelected,
  someSelected,
  onToggleAll,
  resetSelection,
} = useBatchSelection<N>(() => props.assets, preflightNodesProxy)

const {
  preflightNodes,
  preflightLoading,
  runPreflight,
  mergePreflightNodes,
  resetPreflight,
} = useBatchPreflight<N>({
  open: () => props.open,
  assets: () => props.assets,
  selectedNodeMap,
  dialogError,
  fetchPreflight: props.fetchPreflight,
  formatError,
  withSuppressedInvalidate: fn => (suppressBridge ? suppressBridge(fn) : fn()),
  onUpdated: nextMap => {
    preflightNodesProxy.value = nextMap
    if (pendingInitialSelection) {
      pendingInitialSelection = false
      applyInitialSelection(selectedNodeMap, nextMap.values(), props.initialSelection)
    }
    props.onPreflightUpdated?.(nextMap)
  },
})

mergeBridge = mergePreflightNodes

const {
  frozenPlan,
  confirmWindow,
  confirmOverwrite,
  localBusy,
  anyBusy,
  remainingSeconds,
  planExpired,
  canCreatePlan,
  confirmSubmitReady,
  withSuppressedInvalidate,
  invalidatePlan,
  resetPlanState,
  onCreatePlan,
  onBackToSelection,
  onSubmitConfirm,
} = useFrozenPlan<P, P['members'][number], N>({
  open: () => props.open,
  hardwareEnabled: () => props.hardwareEnabled,
  externalBusy: () => props.busy,
  preflightLoading: () => preflightLoading.value,
  canCreate: () =>
    selectedNodeUuids.value.length > 0
    && (props.extraCanCreate ? props.extraCanCreate(selectedNodeUuids.value) : true),
  destructive: () => props.destructive,
  dialogError,
  requestPlan: () => props.createPlan(selectedNodeUuids.value),
  onIneligiblePlan: nodes => mergeBridge?.(nodes),
  ineligibleMessage: () => props.ineligiblePlanMessage,
  expiredSubmitMessage: () => tr('計畫已到期，請重新準備。'),
  formatError,
  onSubmitted: batchId => {
    writeBatchWorkset(selectedNodeUuids.value)
    resetAllState('submitted')
    emit('submitted', batchId)
  },
})

suppressBridge = withSuppressedInvalidate

watch(preflightNodes, next => {
  preflightNodesProxy.value = next
}, { flush: 'sync' })

function resetAllState(reason: 'open' | 'close' | 'submitted' | 'unmount' = 'close') {
  withSuppressedInvalidate(() => {
    resetPreflight()
    preflightNodesProxy.value = new Map()
    resetSelection()
    resetPlanState()
    dialogError.value = ''
    props.onReset?.(reason)
  })
}

watch(
  () => props.open,
  isOpen => {
    if (isOpen) {
      resetAllState('open')
      pendingInitialSelection = true
      if (props.autoPreflight) {
        void runPreflight()
      }
    } else {
      pendingInitialSelection = false
      resetAllState('close')
    }
  },
  { immediate: true },
)

watch(
  selectedNodeMap,
  () => {
    invalidatePlan()
  },
  { deep: true, flush: 'sync' },
)

function warningItemClass(code: string): Record<string, boolean> {
  if (props.warningItemClassFn) {
    return props.warningItemClassFn(code)
  }
  return {
    'warn-error': code === 'ACTIVE_OS_WILL_STOP',
    'warn-warning': code === 'POWER_ON_SHUTDOWN',
  }
}

function clearDialogError() {
  dialogError.value = ''
}

function onCloseDialog() {
  if (localBusy.value) return
  resetAllState('close')
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  resetAllState('close')
  emit('select-node', nodeUuid)
}

onBeforeUnmount(() => {
  resetAllState('unmount')
})

defineExpose({
  invalidatePlan,
  runPreflight,
  resetPreflight,
  withSuppressedInvalidate,
  clearDialogError,
  anyBusy,
  selectedNodeUuids,
  preflightNodes,
  frozenPlan,
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="frozenPlan ? reviewTitle : selectTitle"
    width="min(980px, 95vw)"
    :class="dialogClass"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    :data-testid="`${testidPrefix}-dialog`"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :data-testid="`${testidPrefix}-hardware-disabled`"
      :title="hardwareDisabledTitle"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      :data-testid="`${testidPrefix}-dialog-error`"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div
      v-if="keepStage1Mounted || !frozenPlan"
      v-show="!frozenPlan"
      class="batch-stage-select"
    >
      <slot
        name="before-select-head"
        :disabled="anyBusy || preflightLoading"
        :any-busy="anyBusy"
        :preflight-loading="preflightLoading"
      />

      <div class="batch-subhead-row">
        <div class="confirm-subhead" :data-testid="selectedCountTestid">
          {{ selectSubheadText({ count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          :data-testid="recheckTestid ?? `${testidPrefix}-recheck`"
          :loading="preflightLoading"
          :disabled="anyBusy || recheckDisabled"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>

      <p v-if="preflightLoading && preflightLoadingText" class="op-note">
        {{ preflightLoadingText }}
      </p>

      <slot
        name="batch-config"
        :disabled="anyBusy || preflightLoading"
        :any-busy="anyBusy"
        :preflight-loading="preflightLoading"
      />

      <el-checkbox
        v-if="selectAllAlwaysVisible || eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        :data-testid="`${testidPrefix}-select-all`"
        :disabled="!eligibleIds.length || anyBusy || preflightLoading"
        @change="onToggleAll"
      >
        {{ selectAllText ? selectAllText(eligibleIds.length) : tr('全部勾選（可執行的 {count} 台）', { count: eligibleIds.length }) }}
      </el-checkbox>

      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-node-card"
          :class="{
            'is-selected': selectedNodeMap[asset.machine.id] && preflightNodes.get(asset.machine.id)?.eligible,
            'is-ineligible': preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`${nodeCardTestidPrefix ?? `${testidPrefix}-node`}-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :data-testid="nodeCheckboxTestidPrefix ? `${nodeCheckboxTestidPrefix}-${asset.machine.id}` : undefined"
              :disabled="anyBusy || preflightLoading || selectDisabled || !preflightNodes.get(asset.machine.id)?.eligible"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <slot name="node-badges" :asset="asset" :node="preflightNodes.get(asset.machine.id)" />
              <el-tag size="small" type="primary" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag size="small" type="info" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.powerState ?? asset.machine.powerState }}
              </el-tag>
              <el-button
                v-if="showSwitchButton"
                size="small"
                link
                type="primary"
                :disabled="anyBusy"
                @click="onSwitchToNode(asset.machine.id)"
              >
                {{ tr('切換至此機') }}
              </el-button>
            </div>
          </div>

          <slot
            name="node-meta"
            :asset="asset"
            :node="preflightNodes.get(asset.machine.id)"
          />

          <slot
            name="member-config"
            :asset="asset"
            :node="preflightNodes.get(asset.machine.id)"
            :selected="Boolean(selectedNodeMap[asset.machine.id] && preflightNodes.get(asset.machine.id)?.eligible)"
            :disabled="anyBusy || preflightLoading || selectDisabled || !preflightNodes.get(asset.machine.id)?.eligible"
            :any-busy="anyBusy"
            :preflight-loading="preflightLoading"
          />

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`${testidPrefix}-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
            <slot name="reasons-extra" :asset="asset" :node="preflightNodes.get(asset.machine.id)" />
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
            :data-testid="`${testidPrefix}-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">
              {{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}
            </div>
            <ul>
              <li
                v-for="warn in preflightNodes.get(asset.machine.id)!.warnings"
                :key="warn.code"
                :class="warningItemClass(warn.code)"
              >
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>

      <slot
        name="after-nodes"
        :disabled="anyBusy || preflightLoading"
        :any-busy="anyBusy"
        :selected-node-uuids="selectedNodeUuids"
      />
    </div>

    <!-- Stage 2: Frozen Plan Confirmation -->
    <div v-if="frozenPlan" class="batch-stage-confirm" :data-testid="reviewTestid ?? `${testidPrefix}-review`">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <template v-if="concurrencyText">
            {{ concurrencyText(frozenPlan.concurrency) }}
          </template>
          <template v-else>
            <strong>{{ concurrencyLabel }}</strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}
          </template>
          <template v-if="$slots['plan-header-extra']">
            <span class="batch-plan-sep">·</span>
            <slot name="plan-header-extra" :plan="frozenPlan" />
          </template>
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          :data-testid="`${testidPrefix}-countdown`"
        >
          {{
            planExpired
              ? (expiredCountdownText ?? tr('計畫已到期，請重新準備'))
              : (countdownText ? countdownText(remainingSeconds) : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }))
          }}
        </el-tag>
      </div>

      <el-alert
        v-if="planExpired"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        :data-testid="expiredAlertTestid ?? `${testidPrefix}-expired-alert`"
        :title="tr('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')"
      />

      <el-alert
        v-if="explainTitle"
        class="demo-alert"
        :type="explainType"
        :closable="false"
        show-icon
        :title="explainTitle"
        :description="explainDescription"
      />

      <slot name="review-extra" :plan="frozenPlan" />

      <div v-if="reviewSubheadText" class="confirm-subhead">
        {{ reviewSubheadText(frozenPlan.members.length) }}
      </div>
      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="reviewMemberTestidPrefix ? `${reviewMemberTestidPrefix}-${member.nodeUuid}` : undefined"
        >
          <div class="batch-plan-member-chain">
            <slot name="review-member" :member="(member as P['members'][number])" />
          </div>
          <div v-if="member.warnings?.length" class="batch-node-issues is-warning">
            <ul>
              <li
                v-for="warn in member.warnings"
                :key="warn.code"
                :class="warningItemClass(warn.code)"
              >
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>

      <div class="batch-confirm-gates">
        <el-checkbox
          v-model="confirmWindow"
          :data-testid="`${testidPrefix}-confirm-window`"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ windowConsentText(fmtTime(frozenPlan.expiresAt)) }}
        </el-checkbox>

        <el-checkbox
          v-if="destructive && overwriteConsentText"
          v-model="confirmOverwrite"
          :data-testid="`${testidPrefix}-confirm-overwrite`"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          <span class="overwrite-label">
            {{ overwriteConsentText(frozenPlan.members.length) }}
          </span>
        </el-checkbox>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button
          :data-testid="`${testidPrefix}-cancel`"
          :disabled="localBusy"
          @click="onCloseDialog"
        >
          {{ tr('取消') }}
        </el-button>
        <template v-if="frozenPlan">
          <el-button
            :data-testid="backTestid ?? `${testidPrefix}-back`"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ backButtonText ?? tr('回上一步') }}
          </el-button>
          <el-button
            :type="destructive ? 'danger' : 'primary'"
            :data-testid="`${testidPrefix}-confirm-submit`"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ confirmButtonText }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            :data-testid="`${testidPrefix}-plan-create`"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ createPlanButtonText }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>
