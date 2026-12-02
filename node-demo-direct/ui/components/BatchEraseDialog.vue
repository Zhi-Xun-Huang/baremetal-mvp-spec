<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { tr } from '../i18n'
import { demoApi } from '../client'
import BatchStepShell from './batch/BatchStepShell.vue'
import type {
  BatchEraseMember,
  BatchErasePlan,
  BatchErasePlanRequest,
  BatchErasePreflightNode,
  BatchEraseRaidTarget,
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

const MAX_CONCURRENCY = 2
const shellRef = ref<{ invalidatePlan: () => void } | null>(null)
const preflightMap = shallowRef<Map<string, BatchErasePreflightNode>>(new Map())
const selectedStorageModeMap = ref<Record<string, StorageMode | ''>>({})
const selectedRaidMembersMap = ref<Record<string, string[]>>({})

function serializeRaidTarget(target: BatchEraseRaidTarget): string {
  return [...target.memberWwns].sort().join('+')
}

function allowedRaidMemberWwns(pf: BatchErasePreflightNode | undefined): string[] {
  if (!pf) return []
  if (pf.raidMemberWwns && pf.raidMemberWwns.length > 0) {
    return pf.raidMemberWwns
  }
  if (pf.raidTargets && pf.raidTargets.length > 0) {
    return [...new Set(pf.raidTargets.flatMap(t => [...t.memberWwns]))]
  }
  return []
}

function formatDiskShort(wwn: string, disks: Disk[]): string {
  const d = disks.find(x => x.wwn === wwn)
  const shortWwn = wwn.length > 8 ? `…${wwn.slice(-8)}` : wwn
  if (!d) return shortWwn
  const sizeGiB = d.sizeBytes ? Math.round(d.sizeBytes / (1024 * 1024 * 1024)) : 0
  const sizeText = sizeGiB >= 1000 ? `${(sizeGiB / 1024).toFixed(1)} TB` : sizeGiB > 0 ? `${sizeGiB} GiB` : ''
  return [d.model, sizeText, shortWwn].filter(Boolean).join(' · ')
}

// Per-disk option label for the RAID1 multi-select (supports S2 raidMemberWwns
// and remains backward-compatible with raidTargets).
const raidMemberOptionsCache = computed(() => {
  const options = new Map<string, Array<{ value: string; label: string }>>()
  for (const asset of props.assets) {
    const pf = preflightMap.value.get(asset.machine.id)
    const allowedList = allowedRaidMemberWwns(pf)
    if (!allowedList.length) continue
    const allowed = new Set(allowedList)
    const seen = new Set<string>()
    const entries: Array<{ value: string; label: string }> = []
    for (const disk of asset.machine.disks) {
      if (!allowed.has(disk.wwn) || seen.has(disk.wwn)) continue
      seen.add(disk.wwn)
      entries.push({ value: disk.wwn, label: formatDiskShort(disk.wwn, asset.machine.disks) })
    }
    for (const wwn of allowedList) {
      if (seen.has(wwn)) continue
      seen.add(wwn)
      entries.push({ value: wwn, label: formatDiskShort(wwn, asset.machine.disks) })
    }
    options.set(asset.machine.id, entries)
  }
  return options
})

function raidMemberOptionsFor(nodeUuid: string): Array<{ value: string; label: string }> {
  return raidMemberOptionsCache.value.get(nodeUuid) ?? []
}

function resolveChosenRaidTarget(nodeUuid: string): BatchEraseRaidTarget | null {
  const pf = preflightMap.value.get(nodeUuid)
  if (!pf) return null
  const members = selectedRaidMembersMap.value[nodeUuid]
  if (!members || members.length !== 2 || new Set(members).size !== 2) return null
  const sorted = [...members].sort() as [string, string]
  if (pf.raidMemberWwns && pf.raidMemberWwns.length > 0) {
    const allowed = new Set(pf.raidMemberWwns)
    if (allowed.has(sorted[0]) && allowed.has(sorted[1])) {
      return { kind: 'raid', memberWwns: sorted }
    }
    return null
  }
  if (pf.raidTargets && pf.raidTargets.length > 0) {
    const key = sorted.join('+')
    return pf.raidTargets.find(t => serializeRaidTarget(t) === key) ?? null
  }
  return null
}

function missingModeCount(selectedIds: string[]): number {
  return selectedIds.filter(id => !selectedStorageModeMap.value[id]).length
}

function missingTargetCount(selectedIds: string[]): number {
  return selectedIds.filter(
    id => selectedStorageModeMap.value[id] === 'raid1' && !resolveChosenRaidTarget(id),
  ).length
}

function extraCanCreate(selectedIds: string[]): boolean {
  return missingModeCount(selectedIds) === 0 && missingTargetCount(selectedIds) === 0
}

watch(
  [selectedStorageModeMap, selectedRaidMembersMap],
  () => {
    shellRef.value?.invalidatePlan()
  },
  { deep: true, flush: 'sync' },
)

function onModeChange(nodeUuid: string, mode: StorageMode | '') {
  if (mode !== 'raid1') {
    selectedRaidMembersMap.value[nodeUuid] = []
  }
}

function resetExtra() {
  preflightMap.value = new Map()
  selectedStorageModeMap.value = {}
  selectedRaidMembersMap.value = {}
}

function onPreflightUpdated(nextMap: Map<string, BatchErasePreflightNode>) {
  preflightMap.value = nextMap
  for (const row of nextMap.values()) {
    const currentMode = selectedStorageModeMap.value[row.nodeUuid]
    if (currentMode && !row.storageModes.includes(currentMode)) {
      selectedStorageModeMap.value[row.nodeUuid] = ''
      selectedRaidMembersMap.value[row.nodeUuid] = []
    }
    const currentMembers = selectedRaidMembersMap.value[row.nodeUuid]
    if (currentMembers?.length && !resolveChosenRaidTarget(row.nodeUuid)) {
      selectedRaidMembersMap.value[row.nodeUuid] = []
    }
  }
}

function fetchPreflight(nodeUuids: string[]) {
  return demoApi.batchErasePreflight({ nodeUuids })
}

function createPlan(selectedNodeUuids: string[]) {
  const members: BatchErasePlanRequest['members'] = selectedNodeUuids.map(nodeUuid => {
    const mode = selectedStorageModeMap.value[nodeUuid] as StorageMode
    if (mode === 'raid1') {
      const target = resolveChosenRaidTarget(nodeUuid)!
      return { nodeUuid, storageMode: 'raid1', storageTarget: target }
    }
    return { nodeUuid, storageMode: 'direct' }
  })
  return demoApi.batchErasePlan({
    concurrency: Math.min(members.length, MAX_CONCURRENCY),
    members,
  })
}

function warningItemClass(code: string): Record<string, boolean> {
  return {
    'warn-error': code === 'INVENTORY_EXPIRING',
  }
}
</script>

<template>
  <BatchStepShell
    ref="shellRef"
    :open="open"
    :assets="assets"
    :hardware-enabled="hardwareEnabled"
    :busy="busy"
    testid-prefix="batch-erase"
    review-member-testid-prefix="batch-erase-plan-member"
    dialog-class="batch-dialog-root"
    destructive
    :select-title="tr('批次磁碟擦除 · 選擇機器與儲存方式')"
    :review-title="tr('批次磁碟擦除 · 核對凍結計畫')"
    :hardware-disabled-title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與批次擦除建立動作已停用。')"
    :select-subhead-text="({ count, total }) => tr('勾選擦除機器（已選 {count} / {total} 台）', { count, total })"
    :preflight-loading-text="tr('正在檢查各台機器的擦除資格…')"
    :ineligible-plan-message="tr('部分所選機器未通過擦除前檢查，請檢視各台原因後重新準備。')"
    :concurrency-label="tr('同時擦除：')"
    explain-type="warning"
    :explain-title="tr('破壞性動作注意')"
    :explain-description="tr('這些機器上全部已核定磁碟的資料會被永久清除；選 RAID1 的機器會以兩顆成員建立 OS RAID1，其他磁碟仍會被擦除；任一台失敗或結果不明，其餘機器停止派發，需到看板核對後結案；不自動重試。')"
    :review-subhead-text="count => tr('逐台擦除明細（共 {count} 台）', { count })"
    :window-consent-text="time => tr('我了解此批次擦除在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time })"
    :overwrite-consent-text="count => tr('我了解這 {count} 台全部已核定磁碟的資料會被永久清除，無法復原。', { count })"
    :create-plan-button-text="tr('產生擦除計畫')"
    :confirm-button-text="tr('確認批次擦除')"
    :fetch-preflight="fetchPreflight"
    :create-plan="createPlan"
    :extra-can-create="extraCanCreate"
    :warning-item-class-fn="warningItemClass"
    :on-reset="resetExtra"
    :on-preflight-updated="onPreflightUpdated"
    @close="emit('close')"
    @submitted="batchId => emit('submitted', batchId)"
    @select-node="nodeUuid => emit('select-node', nodeUuid)"
  >
    <template #node-badges="{ asset, node }: { asset: DemoState['assets'][number]; node: BatchErasePreflightNode | undefined }">
      <el-tag size="small" type="info" effect="plain">
        {{ tr('{n} 顆核定磁碟', { n: node?.diskCount ?? asset.machine.disks.length }) }}
      </el-tag>
    </template>

    <template #member-config="{ asset, node, selected, disabled }: { asset: DemoState['assets'][number]; node: BatchErasePreflightNode | undefined; selected: boolean; disabled: boolean }">
      <div v-if="node?.eligible" class="batch-node-storage">
        <div class="batch-field-row">
          <label class="batch-field-label">{{ tr('儲存方式：') }}</label>
          <el-select
            v-model="selectedStorageModeMap[asset.machine.id]"
            :data-testid="`batch-erase-mode-${asset.machine.id}`"
            size="small"
            class="batch-mode-select"
            :placeholder="tr('請選擇儲存方式')"
            :disabled="disabled || !selected"
            @change="(val: StorageMode | '') => onModeChange(asset.machine.id, val)"
          >
            <el-option value="direct" :label="tr('只擦除（單碟部署）')" />
            <el-option
              v-if="node.storageModes?.includes('raid1')"
              value="raid1"
              :label="tr('擦除並建立 OS RAID1')"
            />
          </el-select>
          <span
            v-if="!node.storageModes?.includes('raid1') && node.raidReason"
            class="batch-raid-reason op-note"
          >
            （{{ tr(node.raidReason) }}）
          </span>
        </div>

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
            :disabled="disabled || !selected"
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
    </template>

    <template #after-nodes="{ selectedNodeUuids }">
      <p
        v-if="selectedNodeUuids.length && missingModeCount(selectedNodeUuids)"
        class="op-note is-warning"
        data-testid="batch-erase-mode-missing"
        style="margin-top: 10px"
      >
        {{ tr('請為每台選擇儲存方式') }}
      </p>
      <p
        v-else-if="selectedNodeUuids.length && missingTargetCount(selectedNodeUuids)"
        class="op-note is-warning"
        data-testid="batch-erase-target-missing"
        style="margin-top: 10px"
      >
        {{ tr('請為選擇 RAID1 的機器指定成員磁碟') }}
      </p>
    </template>

    <template #review-member="{ member }: { member: BatchEraseMember }">
      <strong>{{ member.nodeName }}</strong>
      <span class="mono">（{{ member.nodeUuid }}）</span>
      <el-tag size="small" type="primary" effect="light">
        {{ member.storageMode === 'raid1' ? tr('OS RAID1') : tr('只擦除（單碟部署）') }}
      </el-tag>
      <el-tag size="small" type="info" effect="light">
        {{ tr('{n} 顆核定磁碟', { n: member.diskCount }) }}
      </el-tag>
      <div
        v-if="member.storageMode === 'raid1' && member.storageTarget"
        class="batch-member-details"
        style="width: 100%; margin-top: 4px"
      >
        <span>{{ tr('RAID1 成員：') }}<strong class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</strong></span>
      </div>
    </template>
  </BatchStepShell>
</template>

<style scoped>
.is-warning {
  color: var(--color-warning-500, #f79009);
}
</style>
