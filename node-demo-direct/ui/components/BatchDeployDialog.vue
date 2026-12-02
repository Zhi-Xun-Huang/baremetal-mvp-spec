<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import BatchConfigDriveTemplatePicker from './BatchConfigDriveTemplatePicker.vue'
import { diskTargetLabel, serializeStorageTarget } from '../storage-targets'
import type {
  BatchDeployPlan,
  BatchNamingRule,
  BatchPlanRequest,
  BatchPreflightNode,
  DemoState,
  Disk,
  OsImage,
  StorageTarget,
} from '../../contracts/demo-api'

type BatchDeployMember = BatchDeployPlan['members'][number]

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

// Two at once is what has been run on real machines; any further selection waits in line.
const MAX_CONCURRENCY = 2

const shellRef = ref<{
  invalidatePlan: () => void
  runPreflight: () => Promise<void>
  resetPreflight: () => void
  withSuppressedInvalidate: (fn: () => void) => void
  clearDialogError: () => void
  anyBusy: boolean
  frozenPlan: BatchDeployPlan | null
} | null>(null)

const selectedImageId = ref('')
const preflightMap = shallowRef<Map<string, BatchPreflightNode>>(new Map())
const selectedTargetMap = ref<Record<string, string>>({})
// Never persist template to localStorage / sessionStorage / URL or log to console.
const templateText = ref('')
const templatePending = ref(false)
const namingPrefix = ref('')
const namingStartIndex = ref(1)
const namingPadWidth = ref(2)

const images = computed<OsImage[]>(() => props.catalog.images ?? [])
const selectedImage = computed<OsImage | undefined>(() =>
  images.value.find(img => img.id === selectedImageId.value),
)

// el-input-number keeps a stale aria-disabled after it becomes enabled; remount on that change.
const namingNumberKey = computed(() =>
  ((shellRef.value?.anyBusy || props.busy) || !namingPrefix.value.trim()) ? 'naming-off' : 'naming-on',
)

// Target serialization shared with the server-parity helper in ui/storage-targets.ts.
function serializeTarget(target: StorageTarget): string {
  return serializeStorageTarget(target)
}

function formatTargetOption(target: StorageTarget, disks: Disk[]): string {
  if (target.kind === 'raid') {
    return `OS RAID1 · ${target.memberWwns.join(' + ')}`
  }
  return diskTargetLabel(target.memberWwns[0] ?? '', disks)
}

function resolveChosenTarget(nodeUuid: string): StorageTarget | null {
  const pf = preflightMap.value.get(nodeUuid)
  if (!pf || !pf.storageTargets.length) return null
  if (pf.storageTargets.length === 1) {
    return pf.storageTargets[0]!
  }
  const selectedKey = selectedTargetMap.value[nodeUuid]
  if (!selectedKey) return null
  return pf.storageTargets.find(t => serializeTarget(t) === selectedKey) ?? null
}

function extraCanCreate(selectedIds: string[]): boolean {
  if (templatePending.value) return false
  if (!selectedImageId.value || !selectedIds.length) return false
  if (!templateText.value.trim()) return false
  for (const nodeUuid of selectedIds) {
    if (!resolveChosenTarget(nodeUuid)) return false
  }
  return true
}

function onResetState(reason?: 'open' | 'close' | 'submitted' | 'unmount') {
  selectedImageId.value = ''
  preflightMap.value = new Map()
  selectedTargetMap.value = {}
  namingPrefix.value = ''
  namingStartIndex.value = 1
  namingPadWidth.value = 2
  templateText.value = reason === 'open' ? (props.defaultTemplate || '') : ''
}

watch(
  () => props.defaultTemplate,
  nextTpl => {
    if (props.open && !templateText.value && nextTpl && !shellRef.value?.frozenPlan) {
      if (shellRef.value) {
        shellRef.value.withSuppressedInvalidate(() => {
          templateText.value = nextTpl
        })
      } else {
        templateText.value = nextTpl
      }
    }
  },
)

watch(
  selectedImageId,
  newImageId => {
    shellRef.value?.invalidatePlan()
    shellRef.value?.clearDialogError()
    if (props.open && newImageId) {
      void shellRef.value?.runPreflight()
    } else {
      preflightMap.value = new Map()
      shellRef.value?.resetPreflight()
    }
  },
  { flush: 'sync' },
)

watch(
  [selectedTargetMap, templateText, namingPrefix, namingStartIndex, namingPadWidth],
  () => {
    shellRef.value?.invalidatePlan()
  },
  { deep: true, flush: 'sync' },
)

function onPreflightUpdated(nextMap: Map<string, BatchPreflightNode>) {
  preflightMap.value = nextMap
  for (const row of nextMap.values()) {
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
}

async function fetchPreflight(nodeUuids: string[]) {
  const imageId = selectedImageId.value
  if (!imageId) {
    return { eligible: false, nodes: [] }
  }
  return demoApi.batchPreflight({ nodeUuids, imageId })
}

function buildNamingRule(): BatchNamingRule | undefined {
  const prefix = namingPrefix.value.trim()
  if (!prefix) return undefined
  return {
    prefix,
    startIndex: Number.isInteger(namingStartIndex.value) && namingStartIndex.value >= 0 ? namingStartIndex.value : 1,
    padWidth: Number.isInteger(namingPadWidth.value) && namingPadWidth.value >= 1 ? namingPadWidth.value : 2,
  }
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchPlanRequest['members'] = selectedNodeUuids.map(nodeUuid => ({
    nodeUuid,
    storageTarget: resolveChosenTarget(nodeUuid)!,
  }))
  const namingRule = buildNamingRule()
  return demoApi.batchPlan({
    imageId: selectedImageId.value,
    template: templateText.value,
    concurrency: Math.min(members.length, MAX_CONCURRENCY),
    ...(namingRule ? { namingRule } : {}),
    members,
  })
}
</script>

<template>
  <BatchStepShell
    ref="shellRef"
    :open="open"
    :assets="assets"
    :hardware-enabled="hardwareEnabled"
    :busy="busy"
    testid-prefix="batch"
    recheck-testid="batch-preflight-refresh"
    :recheck-disabled="!selectedImageId"
    :select-disabled="!selectedImageId"
    node-card-testid-prefix="batch-node-row"
    node-checkbox-testid-prefix="batch-node"
    review-testid="batch-plan-review"
    review-member-testid-prefix="batch-plan-member"
    back-testid="batch-back-select"
    :back-button-text="tr('返回修改（作廢此計畫）')"
    dialog-class="batch-dialog-root"
    destructive
    :auto-preflight="false"
    keep-stage1-mounted
    :select-title="tr('批次部署作業系統 · 選機與參數')"
    :review-title="tr('批次部署作業系統 · 核對凍結計畫')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次部署建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('2. 勾選部署機器與 OS 目標碟（已選 {count} / {total} 台）', { count, total })"
    :ineligible-plan-message="tr('部分所選機器未通過部署前檢查，請檢視各台原因後重新準備。')"
    :concurrency-label="tr('同時部署：')"
    :review-subhead-text="count => tr('逐台部署明細（共 {count} 台）', { count })"
    :window-consent-text="time => tr('我了解此批次部署在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time })"
    :overwrite-consent-text="count => tr('我同意覆寫上述 {count} 台機器的指定系統碟／OS RAID1；資料覆寫後無法復原。', { count })"
    :create-plan-button-text="tr('產生凍結部署計畫')"
    :confirm-button-text="tr('確認批次部署')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    :extra-can-create="extraCanCreate"
    :on-reset="onResetState"
    :on-preflight-updated="onPreflightUpdated"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #before-select-head="{ anyBusy }">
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
    </template>

    <template #batch-config>
      <p v-if="!selectedImageId" class="op-note" data-testid="batch-select-image-hint">
        {{ tr('請先選擇核准映像，系統將自動預檢每台機器的部署資格與可用目標碟。') }}
      </p>
    </template>

    <template #node-badges="{ node }: { node: BatchPreflightNode | undefined }">
      <el-tag v-if="node?.storageMode" size="small" type="info" effect="plain">
        {{ node.storageMode }}
      </el-tag>
    </template>

    <template #node-meta="{ asset }">
      <div class="batch-node-meta">
        <span>{{ tr('部署 IP') }}：<span class="mono">{{ asset.machine.deploymentIp || asset.machine.managementIp || tr('未取得') }}</span></span>
        <span>PXE MAC：<span class="mono">{{ asset.machine.pxeMac || asset.machine.mac || tr('未取得') }}</span></span>
      </div>
    </template>

    <template #member-config="{ asset, node, anyBusy, preflightLoading }: { asset: DemoState['assets'][number]; node: BatchPreflightNode | undefined; anyBusy: boolean; preflightLoading: boolean }">
      <div v-if="node?.storageTargets?.length" class="batch-node-target">
        <label class="batch-field-label">{{ tr('OS 目標碟：') }}</label>
        <el-select
          v-model="selectedTargetMap[asset.machine.id]"
          :data-testid="`batch-target-${asset.machine.id}`"
          :placeholder="tr('請明確選擇 OS 目標碟')"
          :disabled="anyBusy || preflightLoading || node.storageTargets.length === 1"
          style="width: 100%"
        >
          <el-option
            v-for="target in node.storageTargets"
            :key="serializeTarget(target)"
            :value="serializeTarget(target)"
            :label="formatTargetOption(target, asset.machine.disks)"
          />
        </el-select>
      </div>
    </template>

    <template #after-nodes="{ anyBusy }">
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
      <BatchConfigDriveTemplatePicker
        v-model="templateText"
        :open="open"
        :default-template="defaultTemplate"
        input-id="batch-template"
        :rows="10"
        :disabled="anyBusy"
        @busy="templatePending = $event"
      />
    </template>

    <template #plan-header-extra="{ plan }: { plan: BatchDeployPlan }">
      <span><strong>{{ tr('部署映像：') }}</strong>{{ plan.image.name }}</span>
    </template>

    <template #review-member="{ member }: { member: BatchDeployMember }">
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
    </template>
  </BatchStepShell>
</template>

<style scoped>
.batch-field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
  margin-bottom: 4px;
}
</style>
