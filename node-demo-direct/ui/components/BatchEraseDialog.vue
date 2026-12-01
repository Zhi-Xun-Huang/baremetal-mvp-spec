<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import type {
  BatchErasePlan,
  BatchErasePlanRequest,
  BatchErasePreflightNode,
  BatchEraseRaidTarget,
  BatchPreflightIssue,
  DemoState,
  Disk,
  StorageMode,
} from '../../contracts/demo-api'

const props = defineProps<{
  open: boolean
  assets: DemoState['assets']
  hardwareEnabled: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', batchId: string): void
  (e: 'select-node', nodeUuid: string): void
}>()

const BATCH_REASON_LABELS: Record<string, string> = {
  BATCH_ERASE_FAILED: '擦除失敗；請到單機頁查看',
  ERASE_STAGE_UNAVAILABLE: '目前狀態不可執行擦除',
  ERASE_RETRY_SINGLE_NODE: '上次擦除未完成，請到單機頁重新嘗試',
  ERASE_DISKS_NOT_APPROVED: '請先到單機頁核定這台的磁碟',
  ERASE_REQUIRES_MANAGEABLE_OFF: '擦除需要 manageable、關機且非 maintenance 的機器',
  BATCH_STORAGE_TARGET_INVALID: '所選儲存目標無效或不相容',
  BATCH_PREPARE_FAILED: '回收失敗；請到單機頁查看',
  PREPARE_STAGE_UNAVAILABLE: '目前狀態不可執行回收',
  PREPARE_RETRY_SINGLE_NODE: '上次回收未完成，請到單機頁重新嘗試',
  ACTIVE_OS_WILL_STOP: '這台目前是 active，回收會結束現有 OS',
  POWER_ON_SHUTDOWN: '這台開機中，回收會先要求正常關機',
  BATCH_STOPPED_BEFORE_EXECUTE: '批次已停止，這台未送出',
  BATCH_READY_FAILED: '網路準備失敗；請到單機頁查看並重試',
  READY_STAGE_UNAVAILABLE: '目前狀態不可執行網路與部署準備',
  READY_RETRY_SINGLE_NODE: '上次網路準備未完成，請到單機頁重新嘗試',
  INVENTORY_EXPIRING: '盤點快過期，請盡快送出；過期的機器會在入場時被擋下',
  BATCH_INSPECT_FAILED: '盤點失敗；請到單機頁查看並重試',
  BATCH_ACTION_DISABLED: '此批次動作目前未啟用',
  INSPECT_STAGE_UNAVAILABLE: '目前狀態不可執行硬體盤點',
  INSPECT_RETRY_SINGLE_NODE: '上次盤點未完成，請到單機頁重新嘗試',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待批次結束或完成核對',
  ADMINISTRATIVE_PENDING: '行政工作進行中',
  NODE_NOT_FOUND: '找不到指定節點',
  NODE_NOT_ENROLLED: '請先完成機器入庫',
  INVENTORY_ONLY: '請先核定這台機器的儲存與部署設定',
  HARDWARE_DISABLED: '操作服務尚未啟用',
  JOB_UNKNOWN: '上次操作結果不明，請先逐台核對',
  JOB_IN_PROGRESS: '本機正在受理或執行工作',
  BURNIN_OPEN: '請先收尾 GPU 跑測',
  SNAPSHOT_REFRESH_REQUIRED: '需更新狀態',
  SNAPSHOT_IDENTITY_MISMATCH: '節點快照身分不符',
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
}

function formatIssue(issue: BatchPreflightIssue): string {
  if (issue.code.endsWith('_STAGE_UNAVAILABLE') && issue.message && issue.message !== issue.code) {
    return `${tr(issue.message)}（${issue.code}）`
  }
  const known = BATCH_REASON_LABELS[issue.code]
  if (known) return `${tr(known)}（${issue.code}）`
  if (issue.message && issue.message !== issue.code) return `${tr(issue.message)}（${issue.code}）`
  return issue.code
}

function fmtTime(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

/* ---------- Selection State ---------- */
const preflightNodes = ref<Map<string, BatchErasePreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
const selectedStorageModeMap = ref<Record<string, StorageMode | ''>>({})
const selectedRaidMembersMap = ref<Record<string, string[]>>({})

const eligibleIds = computed(() =>
  props.assets.map(asset => asset.machine.id).filter(id => preflightNodes.value.get(id)?.eligible === true),
)
const allSelected = computed(() =>
  eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true),
)
const someSelected = computed(() =>
  !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true),
)

function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}

const MAX_CONCURRENCY = 2

/* ---------- Target serialization & resolution ---------- */
function serializeRaidTarget(target: BatchEraseRaidTarget): string {
  return [...target.memberWwns].sort().join('+')
}

function formatDiskShort(wwn: string, disks: Disk[]): string {
  const d = disks.find(x => x.wwn === wwn)
  const shortWwn = wwn.length > 8 ? `…${wwn.slice(-8)}` : wwn
  if (!d) return shortWwn
  const sizeGiB = d.sizeBytes ? Math.round(d.sizeBytes / (1024 * 1024 * 1024)) : 0
  const sizeText = sizeGiB >= 1000 ? `${(sizeGiB / 1024).toFixed(1)} TB` : sizeGiB > 0 ? `${sizeGiB} GiB` : ''
  return [d.model, sizeText, shortWwn].filter(Boolean).join(' · ')
}

// Per-disk option label for the RAID1 multi-select (same per-disk format as pair labels).
const raidMemberOptionsCache = computed(() => {
  const options = new Map<string, Array<{ value: string; label: string }>>()
  for (const asset of props.assets) {
    const pf = preflightNodes.value.get(asset.machine.id)
    if (!pf || !pf.raidTargets.length) continue
    const allowed = new Set(pf.raidTargets.flatMap(t => [...t.memberWwns]))
    const seen = new Set<string>()
    const entries: Array<{ value: string; label: string }> = []
    for (const disk of asset.machine.disks) {
      if (!allowed.has(disk.wwn) || seen.has(disk.wwn)) continue
      seen.add(disk.wwn)
      entries.push({ value: disk.wwn, label: formatDiskShort(disk.wwn, asset.machine.disks) })
    }
    options.set(asset.machine.id, entries)
  }
  return options
})

function raidMemberOptionsFor(nodeUuid: string): Array<{ value: string; label: string }> {
  return raidMemberOptionsCache.value.get(nodeUuid) ?? []
}

function resolveChosenRaidTarget(nodeUuid: string): BatchEraseRaidTarget | null {
  const pf = preflightNodes.value.get(nodeUuid)
  if (!pf || !pf.raidTargets.length) return null
  const members = selectedRaidMembersMap.value[nodeUuid]
  if (!members || members.length !== 2 || new Set(members).size !== 2) return null
  const key = [...members].sort().join('+')
  return pf.raidTargets.find(t => serializeRaidTarget(t) === key) ?? null
}

/* ---------- Frozen Plan & Confirmation State ---------- */
const frozenPlan = ref<BatchErasePlan | null>(null)
const confirmWindow = ref(false)
const confirmOverwrite = ref(false)
const planIdempotencyKey = ref('')
const dialogError = ref('')
const localBusy = ref(false)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null
let requestSeq = 0
let preflightSeq = 0
let suppressInvalidate = false

const anyBusy = computed(() => props.busy || localBusy.value)

function stopCountdown() {
  if (countdownTimer !== null) {
    window.clearInterval(countdownTimer)
    countdownTimer = null
  }
}

function startCountdown() {
  stopCountdown()
  nowMs.value = Date.now()
  countdownTimer = window.setInterval(() => {
    nowMs.value = Date.now()
  }, 1000)
}

const remainingSeconds = computed(() => {
  if (!frozenPlan.value) return 0
  const expires = Date.parse(frozenPlan.value.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(frozenPlan.value && remainingSeconds.value <= 0))

function resetConfirmationGates() {
  confirmWindow.value = false
  confirmOverwrite.value = false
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

function resetAllState() {
  requestSeq++
  preflightSeq++
  stopCountdown()
  preflightNodes.value = new Map()
  selectedNodeMap.value = {}
  selectedStorageModeMap.value = {}
  selectedRaidMembersMap.value = {}
  frozenPlan.value = null
  planIdempotencyKey.value = ''
  resetConfirmationGates()
  dialogError.value = ''
  localBusy.value = false
  preflightLoading.value = false
}

async function runPreflight() {
  const nodeUuids = props.assets.map(a => a.machine.id).filter(Boolean)
  if (!nodeUuids.length) {
    preflightNodes.value = new Map()
    return
  }
  const seq = ++preflightSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchErasePreflight({ nodeUuids })
    if (seq !== preflightSeq || !props.open) return
    const nextMap = new Map<string, BatchErasePreflightNode>()
    suppressInvalidate = true
    try {
      for (const row of res.nodes) {
        nextMap.set(row.nodeUuid, row)
        if (!row.eligible) {
          selectedNodeMap.value[row.nodeUuid] = false
        }
        // Verify current mode selection still exists in storageModes
        const currentMode = selectedStorageModeMap.value[row.nodeUuid]
        if (currentMode && !row.storageModes.includes(currentMode)) {
          selectedStorageModeMap.value[row.nodeUuid] = ''
          selectedRaidMembersMap.value[row.nodeUuid] = []
        }
        // Verify current member selection still forms a valid pair within raidTargets
        const currentMembers = selectedRaidMembersMap.value[row.nodeUuid]
        if (currentMembers?.length) {
          const stillValid = currentMembers.length === 2 && new Set(currentMembers).size === 2
            && row.raidTargets.some(t => serializeRaidTarget(t) === [...currentMembers].sort().join('+'))
          if (!stillValid) selectedRaidMembersMap.value[row.nodeUuid] = []
        }
      }
      preflightNodes.value = nextMap
    } finally {
      suppressInvalidate = false
    }
  } catch (err) {
    if (seq === preflightSeq) {
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
      preflightNodes.value = new Map()
    }
  } finally {
    if (seq === preflightSeq) preflightLoading.value = false
  }
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    suppressInvalidate = true
    resetAllState()
    suppressInvalidate = false
    void runPreflight()
  } else {
    resetAllState()
  }
}, { immediate: true })

watch(selectedNodeMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

watch(selectedStorageModeMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

watch(selectedRaidMembersMap, () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

const selectedNodeUuids = computed(() =>
  props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
)

const missingModeCount = computed(() =>
  selectedNodeUuids.value.filter(id => !selectedStorageModeMap.value[id]).length,
)

const missingTargetCount = computed(() =>
  selectedNodeUuids.value.filter(
    id => selectedStorageModeMap.value[id] === 'raid1' && !resolveChosenRaidTarget(id),
  ).length,
)

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length) return false
  if (missingModeCount.value > 0) return false
  if (missingTargetCount.value > 0) return false
  return true
})

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const members: BatchErasePlanRequest['members'] = selectedNodeUuids.value.map(nodeUuid => {
      const mode = selectedStorageModeMap.value[nodeUuid] as StorageMode
      if (mode === 'raid1') {
        const target = resolveChosenRaidTarget(nodeUuid)!
        return { nodeUuid, storageMode: 'raid1', storageTarget: target }
      }
      return { nodeUuid, storageMode: 'direct' }
    })
    const payload: BatchErasePlanRequest = {
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      members,
    }
    const response = await demoApi.batchErasePlan(payload)
    if (seq !== requestSeq || !props.open) return
    if (!response.eligible || !response.plan) {
      suppressInvalidate = true
      try {
        const nextMap = new Map(preflightNodes.value)
        for (const node of response.nodes) {
          nextMap.set(node.nodeUuid, node)
          if (!node.eligible) selectedNodeMap.value[node.nodeUuid] = false
        }
        preflightNodes.value = nextMap
      } finally {
        suppressInvalidate = false
      }
      dialogError.value = tr('部分所選機器未通過擦除前檢查，請檢視各台原因後重新準備。')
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
      dialogError.value = err instanceof Error ? tr(err.message) : String(err)
    }
  } finally {
    if (seq === requestSeq) localBusy.value = false
  }
}

function onBackToSelection() {
  if (localBusy.value) return
  invalidatePlan()
  dialogError.value = ''
}

const confirmSubmitReady = computed(() => {
  const plan = frozenPlan.value
  if (!plan || !props.hardwareEnabled || anyBusy.value || planExpired.value) return false
  if (!confirmWindow.value || !confirmOverwrite.value) return false
  return true
})

async function onSubmitConfirm() {
  const plan = frozenPlan.value
  if (!plan || !confirmSubmitReady.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  const idemKey = planIdempotencyKey.value || (planIdempotencyKey.value = operationId())
  localBusy.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchConfirm({
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      exclusiveWindow: confirmWindow.value,
      overwriteDisks: confirmOverwrite.value,
      idempotencyKey: idemKey,
    })
    resetAllState()
    emit('submitted', res.batchId)
  } catch (err) {
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  resetAllState()
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  resetAllState()
  emit('select-node', nodeUuid)
}

function onModeChange(nodeUuid: string, newMode: StorageMode | '') {
  if (newMode !== 'raid1') {
    selectedRaidMembersMap.value[nodeUuid] = []
  }
}

onBeforeUnmount(() => {
  resetAllState()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="frozenPlan ? tr('批次磁碟擦除 · 核對凍結計畫') : tr('批次磁碟擦除 · 選擇機器與儲存方式')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-erase-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次擦除建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-erase-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection -->
    <div v-if="!frozenPlan" class="batch-stage-select">
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('勾選擦除機器（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          plain
          data-testid="batch-erase-recheck"
          :loading="preflightLoading"
          :disabled="anyBusy"
          @click="runPreflight"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>

      <p v-if="preflightLoading" class="op-note">
        {{ tr('正在檢查各台機器的擦除資格…') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-erase-select-all"
        :disabled="anyBusy || preflightLoading"
        @change="onToggleAll"
      >
        {{ tr('全部勾選（可執行的 {count} 台）', { count: eligibleIds.length }) }}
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
          :data-testid="`batch-erase-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :disabled="anyBusy || preflightLoading || !preflightNodes.get(asset.machine.id)?.eligible"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag size="small" type="primary" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.provisionState ?? asset.machine.provisionState }}
              </el-tag>
              <el-tag size="small" type="info" effect="light">
                {{ preflightNodes.get(asset.machine.id)?.powerState ?? asset.machine.powerState }}
              </el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ tr('{n} 顆核定磁碟', { n: preflightNodes.get(asset.machine.id)?.diskCount ?? asset.machine.disks.length }) }}
              </el-tag>
              <el-button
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

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-erase-reasons-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ tr('不可勾選原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(asset.machine.id)!.reasons" :key="reason.code">
                {{ formatIssue(reason) }}
              </li>
            </ul>
          </div>

          <!-- Warnings (eligible or not) -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.warnings?.length"
            class="batch-node-issues is-warning"
            :data-testid="`batch-erase-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <ul>
              <li
                v-for="warn in preflightNodes.get(asset.machine.id)!.warnings"
                :key="warn.code"
                :class="{
                  'warn-error': warn.code === 'INVENTORY_EXPIRING',
                }"
              >
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>

          <!-- Storage Mode Selection -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.eligible"
            class="batch-node-storage"
          >
            <div class="batch-field-row">
              <label class="batch-field-label">{{ tr('儲存方式：') }}</label>
              <el-select
                v-model="selectedStorageModeMap[asset.machine.id]"
                :data-testid="`batch-erase-mode-${asset.machine.id}`"
                size="small"
                class="batch-mode-select"
                :placeholder="tr('請選擇儲存方式')"
                :disabled="anyBusy || !selectedNodeMap[asset.machine.id] || !preflightNodes.get(asset.machine.id)?.eligible"
                @change="(val: StorageMode | '') => onModeChange(asset.machine.id, val)"
              >
                <el-option
                  value="direct"
                  :label="tr('只擦除（單碟部署）')"
                />
                <el-option
                  v-if="preflightNodes.get(asset.machine.id)?.storageModes?.includes('raid1')"
                  value="raid1"
                  :label="tr('擦除並建立 OS RAID1')"
                />
              </el-select>
              <span
                v-if="!preflightNodes.get(asset.machine.id)?.storageModes?.includes('raid1') && preflightNodes.get(asset.machine.id)?.raidReason"
                class="batch-raid-reason op-note"
              >
                （{{ tr(preflightNodes.get(asset.machine.id)!.raidReason!) }}）
              </span>
            </div>

            <!-- RAID1 Target Selection (shown only when raid1 is selected) -->
            <div
              v-if="selectedStorageModeMap[asset.machine.id] === 'raid1'"
              class="batch-field-row"
              style="margin-top: 6px"
            >
              <label class="batch-field-label">{{ tr('RAID1 成員：') }}</label>
              <el-select
                v-model="selectedRaidMembersMap[asset.machine.id]"
                multiple
                :multiple-limit="2"
                :data-testid="`batch-erase-target-${asset.machine.id}`"
                size="small"
                class="batch-target-select"
                :placeholder="tr('選擇兩顆實體磁碟')"
                :disabled="anyBusy || !selectedNodeMap[asset.machine.id] || !preflightNodes.get(asset.machine.id)?.eligible"
              >
                <el-option
                  v-for="entry in raidMemberOptionsFor(asset.machine.id)"
                  :key="entry.value"
                  :value="entry.value"
                  :label="entry.label"
                />
              </el-select>
            </div>
          </div>
        </div>
      </div>

      <!-- Mode / Target selection hint -->
      <p
        v-if="selectedNodeUuids.length && missingModeCount"
        class="op-note is-warning"
        data-testid="batch-erase-mode-missing"
        style="margin-top: 10px"
      >
        {{ tr('請為每台選擇儲存方式') }}
      </p>
      <p
        v-else-if="selectedNodeUuids.length && missingTargetCount"
        class="op-note is-warning"
        data-testid="batch-erase-target-missing"
        style="margin-top: 10px"
      >
        {{ tr('請為選擇 RAID1 的機器指定成員磁碟') }}
      </p>
    </div>

    <!-- Stage 2: Review Frozen Plan -->
    <div v-else class="batch-stage-confirm" data-testid="batch-erase-review">
      <div class="batch-plan-header">
        <div>
          <span>{{ tr('計畫 ID：') }}<strong class="mono">{{ frozenPlan.id }}</strong></span>
          <span class="batch-plan-sep">|</span>
          <span>{{ tr('同時擦除：') }}<strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}</strong></span>
        </div>
        <el-tag
          :type="remainingSeconds > 60 ? 'info' : 'danger'"
          effect="dark"
          data-testid="batch-erase-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        type="warning"
        :closable="false"
        show-icon
        class="batch-explain-alert"
        :title="tr('破壞性動作注意')"
        :description="tr('這些機器上全部已核定磁碟的資料會被永久清除；選 RAID1 的機器會以兩顆成員建立 OS RAID1，其他磁碟仍會被擦除；任一台失敗或結果不明，其餘機器停止派發，需到看板核對後結案；不自動重試。')"
      />

      <div class="batch-subhead-row" style="margin-top: 14px">
        <div class="confirm-subhead">
          {{ tr('逐台擦除明細（共 {count} 台）', { count: frozenPlan.members.length }) }}
        </div>
      </div>

      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="`batch-erase-plan-member-${member.nodeUuid}`"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span class="mono">（{{ member.nodeUuid }}）</span>
            <el-tag size="small" type="primary" effect="light">
              {{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('只擦除（單碟部署）') }}
            </el-tag>
            <el-tag size="small" type="info" effect="light">
              {{ tr('{n} 顆核定磁碟', { n: member.diskCount }) }}
            </el-tag>
          </div>

          <div
            v-if="member.storageMode === 'raid1' && member.storageTarget"
            class="batch-member-details"
            style="margin-top: 6px"
          >
            <span>{{ tr('RAID1 成員：') }}<strong class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</strong></span>
          </div>

          <div v-if="member.warnings?.length" class="batch-node-issues is-warning" style="margin-top: 8px">
            <div class="batch-issue-title">{{ tr('提醒事項：') }}</div>
            <ul>
              <li
                v-for="warn in member.warnings"
                :key="warn.code"
                :class="{
                  'warn-error': warn.code === 'INVENTORY_EXPIRING',
                }"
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
          data-testid="batch-erase-confirm-window"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次擦除在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <el-checkbox
          v-model="confirmOverwrite"
          data-testid="batch-erase-confirm-overwrite"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          <span class="overwrite-label">
            {{ tr('我了解這 {count} 台全部已核定磁碟的資料會被永久清除，無法復原。', { count: frozenPlan.members.length }) }}
          </span>
        </el-checkbox>
      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button data-testid="batch-erase-cancel" :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-erase-back"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('回上一步') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="batch-erase-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次擦除') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-erase-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy"
            @click="onCreatePlan"
          >
            {{ tr('產生擦除計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-subhead-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.confirm-subhead {
  font-weight: 600;
  font-size: 14px;
}
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 52vh;
  overflow-y: auto;
  padding-right: 4px;
}
.batch-node-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  transition: border-color 0.2s, background 0.2s;
  overflow-wrap: anywhere;
}
.batch-node-card.is-selected {
  border-color: var(--teal-500);
  background: var(--surface-tint);
}
.batch-node-card.is-ineligible {
  opacity: 0.85;
  background: var(--surface-subtle);
}
.batch-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-node-uuid {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
}
.batch-node-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.batch-node-issues {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.batch-node-issues.is-error {
  border: 1px solid var(--danger);
  color: var(--danger);
  background: var(--surface-subtle);
}
.batch-node-issues.is-warning {
  border: 1px solid var(--asset-dirty-warning);
  color: var(--ink);
  background: var(--surface-subtle);
}
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.warn-error {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.batch-node-storage {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
.batch-field-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-field-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--navy-800);
  min-width: 80px;
}
.batch-mode-select {
  width: 220px;
}
.batch-target-select {
  flex: 1;
  min-width: 260px;
}
.batch-raid-reason {
  font-size: 12px;
  color: var(--muted);
}
.batch-explain-alert {
  margin-bottom: 10px;
}
.batch-plan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}
.batch-plan-sep {
  margin: 0 6px;
  color: var(--muted);
}
.batch-plan-members {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}
.batch-plan-member-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  overflow-wrap: anywhere;
}
.batch-plan-member-chain {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.batch-member-details {
  font-size: 12.5px;
  color: var(--muted);
}
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.overwrite-label {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
.batch-select-all {
  margin-bottom: 8px;
}
.is-warning {
  color: var(--color-warning-500, #f79009);
}
</style>
