<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { demoApi, operationId } from '../client'
import BatchConfigDriveTemplatePicker from './BatchConfigDriveTemplatePicker.vue'
import type {
  BatchDeployPlan,
  BatchNamingRule,
  BatchPlanRequest,
  BatchPreflightIssue,
  BatchPreflightNode,
  DemoState,
  Disk,
  OsImage,
  StorageTarget,
} from '../../contracts/demo-api'

const props = defineProps<{
  open: boolean
  assets: DemoState['assets']
  catalog: DemoState['catalog']
  defaultTemplate: string
  hardwareEnabled: boolean
  busy: boolean
  loadingImages: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', batchId: string): void
  (e: 'select-node', nodeUuid: string): void
  (e: 'refresh-images'): void
}>()

const BATCH_REASON_LABELS: Record<string, string> = {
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
  NODE_NOT_READY: '需要閒置、關機且可部署的 available 節點',
  INVENTORY_STALE: '請重新取得本機硬體盤點',
  INVENTORY_IDENTITY_MISMATCH: '盤點報告不屬於這台機器',
  DEPLOY_STAGE_UNAVAILABLE: '請在單機頁完成部署前步驟或處理原部署工作',
  STORAGE_TARGET_UNAVAILABLE: '缺少可用的已核定儲存目標',
  RAID_TOPOLOGY_UNSUPPORTED: '目前 IPA 不支援此 RAID1 部署拓撲',
  IMAGE_CATALOG_UNAVAILABLE: '請先更新核准映像目錄',
  IMAGE_NOT_APPROVED: '所選映像不在本機目前的核准目錄',
  RAID_IMAGE_NOT_READY: '映像尚未核對 RAID1 開機需求',
  BURNIN_NONE: '尚無自動 GPU 跑測判定',
  BURNIN_MANUAL_ONLY: 'Level 0 手動模式沒有自動判定',
  BURNIN_WARN: '最近一次 GPU 跑測有警告',
  BURNIN_FAIL: '最近一次 GPU 跑測未通過',
  BURNIN_INCOMPLETE: '最近一次 GPU 跑測判定不完整',
  VIF_REQUIRED: '節點需要單一有效的部署 VIF',
  NETWORK_IDENTITY_UNAVAILABLE: '本機缺少有效的固定 IP 或部署網卡 MAC',
  DUPLICATE_NODE_UUID: '批次內有重複的節點 UUID',
  DUPLICATE_FIXED_IP: '所選節點使用相同的固定 IP',
  DUPLICATE_VIF: '所選節點使用相同的 VIF',
  DUPLICATE_MAC: '所選節點使用相同的部署網卡 MAC',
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

/* ---------- Selection & Parameters State ---------- */
const selectedImageId = ref('')
const preflightNodes = ref<Map<string, BatchPreflightNode>>(new Map())
const preflightLoading = ref(false)
const selectedNodeMap = ref<Record<string, boolean>>({})
// Select all only ever covers machines the latest preflight found eligible.
const eligibleIds = computed(() => props.assets.map(asset => asset.machine.id).filter(id => preflightNodes.value.get(id)?.eligible === true))
const allSelected = computed(() => eligibleIds.value.length > 0 && eligibleIds.value.every(id => selectedNodeMap.value[id] === true))
const someSelected = computed(() => !allSelected.value && eligibleIds.value.some(id => selectedNodeMap.value[id] === true))
function onToggleAll(value: unknown) {
  const next = { ...selectedNodeMap.value }
  for (const id of eligibleIds.value) next[id] = value === true
  selectedNodeMap.value = next
}
const selectedTargetMap = ref<Record<string, string>>({})
// Never persist template to localStorage / sessionStorage / URL or log to console.
const templateText = ref('')
const templatePending = ref(false)
const namingPrefix = ref('')
const namingStartIndex = ref(1)
const namingPadWidth = ref(2)
// el-input-number keeps a stale aria-disabled after it becomes enabled; remount on that change.
const namingNumberKey = computed(() => (anyBusy.value || !namingPrefix.value.trim()) ? 'naming-off' : 'naming-on')
// Two at once is what has been run on real machines; any further selection waits in line.
const MAX_CONCURRENCY = 2

/* ---------- Frozen Plan & Confirmation State ---------- */
const frozenPlan = ref<BatchDeployPlan | null>(null)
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
const images = computed<OsImage[]>(() => props.catalog.images ?? [])
const selectedImage = computed<OsImage | undefined>(() => images.value.find(img => img.id === selectedImageId.value))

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

function clearSensitiveAndReset() {
  requestSeq++
  preflightSeq++
  stopCountdown()
  templateText.value = ''
  selectedImageId.value = ''
  preflightNodes.value = new Map()
  selectedNodeMap.value = {}
  selectedTargetMap.value = {}
  namingPrefix.value = ''
  namingStartIndex.value = 1
  namingPadWidth.value = 2
  frozenPlan.value = null
  planIdempotencyKey.value = ''
  resetConfirmationGates()
  dialogError.value = ''
  localBusy.value = false
  preflightLoading.value = false
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    suppressInvalidate = true
    clearSensitiveAndReset()
    templateText.value = props.defaultTemplate || ''
    suppressInvalidate = false
  } else {
    clearSensitiveAndReset()
  }
}, { immediate: true })

watch(() => props.defaultTemplate, nextTpl => {
  if (props.open && !templateText.value && nextTpl && !frozenPlan.value) {
    suppressInvalidate = true
    templateText.value = nextTpl
    suppressInvalidate = false
  }
})

function serializeTarget(target: StorageTarget): string {
  return `${target.kind}:${[...target.memberWwns].sort().join('+')}`
}

function formatTargetOption(target: StorageTarget, disks: Disk[]): string {
  if (target.kind === 'raid') {
    return `OS RAID1 · ${target.memberWwns.join(' + ')}`
  }
  const wwn = target.memberWwns[0] ?? ''
  const disk = disks.find(d => d.wwn === wwn)
  return disk ? `${disk.model} · ${disk.serial} · ${disk.wwn}` : wwn
}

function resolveChosenTarget(nodeUuid: string): StorageTarget | null {
  const pf = preflightNodes.value.get(nodeUuid)
  if (!pf || !pf.storageTargets.length) return null
  if (pf.storageTargets.length === 1) {
    return pf.storageTargets[0]!
  }
  const selectedKey = selectedTargetMap.value[nodeUuid]
  if (!selectedKey) return null
  return pf.storageTargets.find(t => serializeTarget(t) === selectedKey) ?? null
}

async function runPreflight(imageId: string) {
  const nodeUuids = props.assets.map(a => a.machine.id).filter(Boolean)
  if (!imageId || !nodeUuids.length) {
    preflightNodes.value = new Map()
    return
  }
  const seq = ++preflightSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchPreflight({ nodeUuids, imageId })
    if (seq !== preflightSeq || !props.open || selectedImageId.value !== imageId) return
    const nextMap = new Map<string, BatchPreflightNode>()
    suppressInvalidate = true
    try {
      for (const row of res.nodes) {
        nextMap.set(row.nodeUuid, row)
        if (!row.eligible) {
          selectedNodeMap.value[row.nodeUuid] = false
        }
        // Only auto-populate target when there is strictly 1 storageTarget.
        // When > 1, operator must explicitly pick (do not default to first disk).
        if (row.storageTargets.length === 1) {
          selectedTargetMap.value[row.nodeUuid] = serializeTarget(row.storageTargets[0]!)
        } else {
          const current = selectedTargetMap.value[row.nodeUuid]
          if (current && !row.storageTargets.some(t => serializeTarget(t) === current)) {
            selectedTargetMap.value[row.nodeUuid] = ''
          }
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

watch(selectedImageId, newImageId => {
  invalidatePlan()
  dialogError.value = ''
  if (props.open && newImageId) {
    void runPreflight(newImageId)
  } else {
    preflightNodes.value = new Map()
  }
}, { flush: 'sync' })

watch([selectedNodeMap, selectedTargetMap, templateText, namingPrefix, namingStartIndex, namingPadWidth], () => {
  invalidatePlan()
}, { deep: true, flush: 'sync' })

const selectedNodeUuids = computed(() =>
  props.assets
    .map(a => a.machine.id)
    .filter(id => selectedNodeMap.value[id] === true && preflightNodes.value.get(id)?.eligible === true),
)

const canCreatePlan = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value || templatePending.value) return false
  if (!selectedImageId.value || !selectedNodeUuids.value.length) return false
  if (!templateText.value.trim()) return false
  for (const nodeUuid of selectedNodeUuids.value) {
    if (!resolveChosenTarget(nodeUuid)) return false
  }
  return true
})

function buildNamingRule(): BatchNamingRule | undefined {
  const prefix = namingPrefix.value.trim()
  if (!prefix) return undefined
  return {
    prefix,
    startIndex: Number.isInteger(namingStartIndex.value) && namingStartIndex.value >= 0 ? namingStartIndex.value : 1,
    padWidth: Number.isInteger(namingPadWidth.value) && namingPadWidth.value >= 1 ? namingPadWidth.value : 2,
  }
}

async function onCreatePlan() {
  if (!canCreatePlan.value) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const members: BatchPlanRequest['members'] = []
    for (const nodeUuid of selectedNodeUuids.value) {
      const target = resolveChosenTarget(nodeUuid)
      if (!target) {
        dialogError.value = tr('請為每台勾選的機器明確選擇 OS 目標碟。')
        return
      }
      members.push({ nodeUuid, storageTarget: target })
    }
    const namingRule = buildNamingRule()
    const payload: BatchPlanRequest = {
      imageId: selectedImageId.value,
      template: templateText.value,
      concurrency: Math.min(members.length, MAX_CONCURRENCY),
      ...(namingRule ? { namingRule } : {}),
      members,
    }
    const response = await demoApi.batchPlan(payload)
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
      dialogError.value = tr('部分所選機器未通過部署前檢查，請檢視各台原因後重新準備。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }
    frozenPlan.value = response.plan
    // New plan gets a fresh idempotencyKey; retrying the same confirmation after a network error reuses it.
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
      // The operator no longer types the code; the frozen plan's own code is sent.
      confirmation: plan.confirmation,
      exclusiveWindow: confirmWindow.value,
      overwriteDisks: confirmOverwrite.value,
      idempotencyKey: idemKey,
    })
    // Clear template & close dialog immediately after POST /execute succeeds
    clearSensitiveAndReset()
    emit('submitted', res.batchId)
  } catch (err) {
    // Keep frozenPlan and planIdempotencyKey intact so a retry of the same confirmation reuses the same key
    dialogError.value = err instanceof Error ? tr(err.message) : String(err)
  } finally {
    localBusy.value = false
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  clearSensitiveAndReset()
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  clearSensitiveAndReset()
  emit('select-node', nodeUuid)
}

onBeforeUnmount(() => {
  clearSensitiveAndReset()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="frozenPlan ? tr('批次部署作業系統 · 核對凍結計畫') : tr('批次部署作業系統 · 選機與參數')"
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      data-testid="batch-hardware-disabled"
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次部署建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- Stage 1: Selection & Parameters -->
    <div v-show="!frozenPlan" class="batch-stage-select">
      <div class="confirm-subhead">{{ tr('1. 選擇共用核准映像') }}</div>
      <div class="deploy-toolbar">
        <el-select
          v-model="selectedImageId"
          data-testid="batch-image-select"
          :placeholder="tr('選擇核准清單內的作業系統映像')"
          class="deploy-select"
          :disabled="anyBusy || loadingImages"
        >
          <el-option v-for="img in images" :key="img.id" :value="img.id" :label="img.name" />
        </el-select>
        <el-button
          data-testid="batch-images-refresh"
          :loading="loadingImages"
          :disabled="anyBusy"
          @click="emit('refresh-images')"
        >
          {{ tr('重新讀取映像目錄') }}
        </el-button>
      </div>
      <div v-if="selectedImage" class="selected-image-detail" data-testid="batch-selected-image">
        <strong>{{ selectedImage.name }}</strong> · {{ selectedImage.architecture }} · {{ selectedImage.variant }}
        <span class="mono">（{{ selectedImage.id }}）</span>
      </div>

      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('2. 勾選部署機器與 OS 目標碟（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
        <el-button
          size="small"
          data-testid="batch-preflight-refresh"
          :loading="preflightLoading"
          :disabled="anyBusy || !selectedImageId"
          @click="runPreflight(selectedImageId)"
        >
          {{ tr('重新檢查機器狀態') }}
        </el-button>
      </div>
      <p v-if="!selectedImageId" class="op-note" data-testid="batch-select-image-hint">
        {{ tr('請先選擇核准映像，系統將自動預檢每台機器的部署資格與可用目標碟。') }}
      </p>

      <el-checkbox
        v-if="eligibleIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-select-all"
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
            'is-ineligible': selectedImageId && preflightNodes.get(asset.machine.id) && !preflightNodes.get(asset.machine.id)?.eligible,
          }"
          :data-testid="`batch-node-row-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :data-testid="`batch-node-${asset.machine.id}`"
              :disabled="anyBusy || preflightLoading || !selectedImageId || !preflightNodes.get(asset.machine.id)?.eligible"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag size="small" type="primary" effect="light">{{ asset.machine.provisionState }}</el-tag>
              <el-tag size="small" type="info" effect="light">{{ asset.machine.powerState }}</el-tag>
              <el-tag
                v-if="preflightNodes.get(asset.machine.id)?.storageMode"
                size="small"
                type="info"
                effect="plain"
              >
                {{ preflightNodes.get(asset.machine.id)?.storageMode }}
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

          <div class="batch-node-meta">
            <span>{{ tr('部署 IP') }}：<span class="mono">{{ asset.machine.deploymentIp || asset.machine.managementIp || tr('未取得') }}</span></span>
            <span>PXE MAC：<span class="mono">{{ asset.machine.pxeMac || asset.machine.mac || tr('未取得') }}</span></span>
          </div>

          <!-- Ineligible reasons -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-reasons-${asset.machine.id}`"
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
            :data-testid="`batch-warnings-${asset.machine.id}`"
          >
            <div class="batch-issue-title">{{ preflightNodes.get(asset.machine.id)?.eligible ? tr('提醒事項（仍可勾選）：') : tr('提醒事項：') }}</div>
            <ul>
              <li v-for="warn in preflightNodes.get(asset.machine.id)!.warnings" :key="warn.code">
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>

          <!-- Storage Target Selector -->
          <div
            v-if="preflightNodes.get(asset.machine.id)?.storageTargets?.length"
            class="batch-node-target"
          >
            <label class="batch-field-label">{{ tr('OS 目標碟：') }}</label>
            <el-select
              v-model="selectedTargetMap[asset.machine.id]"
              :data-testid="`batch-target-${asset.machine.id}`"
              :placeholder="tr('請明確選擇 OS 目標碟')"
              :disabled="anyBusy || preflightLoading || preflightNodes.get(asset.machine.id)!.storageTargets.length === 1"
              style="width: 100%"
            >
              <el-option
                v-for="target in preflightNodes.get(asset.machine.id)!.storageTargets"
                :key="serializeTarget(target)"
                :value="serializeTarget(target)"
                :label="formatTargetOption(target, asset.machine.disks)"
              />
            </el-select>
          </div>
        </div>
      </div>

      <div class="confirm-subhead">{{ tr('3. 主機命名規則（選填，留空則沿用各機節點名稱）') }}</div>
      <div class="batch-naming-grid">
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('主機名稱前綴（例如 worker-）') }}</label>
          <el-input
            v-model="namingPrefix"
            data-testid="batch-naming-prefix"
            maxlength="48"
            :placeholder="tr('留空則使用各機原名稱')"
            :disabled="anyBusy"
          />
        </div>
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('起始編號') }}</label>
          <el-input-number
            v-model="namingStartIndex"
            data-testid="batch-naming-start"
            :key="namingNumberKey"
            :min="0"
            :max="99999"
            :disabled="anyBusy || !namingPrefix.trim()"
            style="width: 100%"
          />
        </div>
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('編號位數（補零）') }}</label>
          <el-input-number
            v-model="namingPadWidth"
            data-testid="batch-naming-pad"
            :key="namingNumberKey"
            :min="1"
            :max="10"
            :disabled="anyBusy || !namingPrefix.trim()"
            style="width: 100%"
          />
        </div>
      </div>

      <div class="confirm-subhead">{{ tr('4. 共用 ConfigDrive 範本（user_data / #cloud-config）') }}</div>
      <p class="op-note">
        {{ tr('系統會依此共用範本為每台自動注入專屬 hostname、固定 IP 與 MAC。範本不會寫入瀏覽器儲存空間或日誌。') }}
      </p>
      <BatchConfigDriveTemplatePicker v-model="templateText" :open="open" :default-template="defaultTemplate"
        input-id="batch-template" :rows="10" :disabled="anyBusy" @busy="templatePending = $event" />
    </div>

    <!-- Stage 2: Frozen Plan Confirmation -->
    <div v-if="frozenPlan" class="batch-stage-confirm" data-testid="batch-plan-review">
      <div class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('部署映像：') }}</strong>{{ frozenPlan.image.name }}
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('同時部署：') }}</strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        v-if="planExpired"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        :title="tr('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')"
      />

      <div class="confirm-subhead">{{ tr('逐台部署明細（共 {count} 台）', { count: frozenPlan.members.length }) }}</div>
      <div class="batch-plan-members">
        <div
          v-for="member in frozenPlan.members"
          :key="member.nodeUuid"
          class="batch-plan-member-card"
          :data-testid="`batch-plan-member-${member.nodeUuid}`"
        >
          <div class="batch-plan-member-chain">
            <strong>{{ member.nodeName }}</strong>
            <span>→</span>
            <span class="mono">{{ member.hostname }}</span>
            <span>→</span>
            <span class="mono">{{ member.ip }}</span>
            <span>→</span>
            <span class="mono">{{ member.mac }}</span>
            <span>→</span>
            <span class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</span>
            <span>→</span>
            <span class="mono">sha256:{{ member.configDrive.sha256.slice(0, 12) }}</span>
          </div>
          <div v-if="member.warnings?.length" class="batch-node-issues is-warning">
            <ul>
              <li v-for="warn in member.warnings" :key="warn.code">{{ formatIssue(warn) }}</li>
            </ul>
          </div>
        </div>
      </div>

      <div class="batch-confirm-gates">
        <el-checkbox
          v-model="confirmWindow"
          data-testid="batch-confirm-window"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          {{ tr('我了解此批次部署在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) }) }}
        </el-checkbox>

        <el-checkbox
          v-model="confirmOverwrite"
          data-testid="batch-confirm-overwrite"
          class="confirm-check"
          :disabled="anyBusy || planExpired"
        >
          <span class="overwrite-label">
            {{ tr('我同意覆寫上述 {count} 台機器的指定系統碟／OS RAID1；資料覆寫後無法復原。', { count: frozenPlan.members.length }) }}
          </span>
        </el-checkbox>

      </div>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>
        <template v-if="frozenPlan">
          <el-button
            data-testid="batch-back-select"
            :disabled="localBusy"
            @click="onBackToSelection"
          >
            {{ tr('返回修改（作廢此計畫）') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="batch-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認批次部署') }}
          </el-button>
        </template>
        <template v-else>
          <el-button
            type="primary"
            data-testid="batch-plan-create"
            :disabled="!canCreatePlan"
            :loading="localBusy || preflightLoading"
            @click="onCreatePlan"
          >
            {{ tr('產生凍結部署計畫') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-stage-select .deploy-toolbar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 10px;
}
.batch-stage-select .deploy-select {
  flex: 1 1 0;
  min-width: 0;
}
.batch-stage-select .deploy-toolbar .el-button {
  flex: none;
}
.batch-subhead-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 8px 0 14px;
}
.batch-node-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--card);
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
.batch-node-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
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
.batch-node-target {
  margin-top: 8px;
}
.batch-field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
  margin-bottom: 4px;
}
.batch-naming-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 12px;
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
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
}
.batch-select-all {
  margin-bottom: 8px;
}
@media (max-width: 680px) {
  .batch-naming-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
