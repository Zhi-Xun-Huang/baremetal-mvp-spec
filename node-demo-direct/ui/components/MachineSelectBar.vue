<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { tr } from '../i18n'
import { batchWorkset, sameProvisionStateIds, writeBatchWorkset } from '../batch/workset'
import type { DemoState } from '../../contracts/demo-api'

const INITIAL_VISIBLE_LIMIT = 8

const props = withDefaults(
  defineProps<{
    assets: DemoState['assets']
    currentMachineId: string
    fleetBlockers?: DemoState['fleetBlockers']
    disabled?: boolean
  }>(),
  {
    fleetBlockers: () => [],
    disabled: false,
  },
)

const emit = defineEmits<{
  (e: 'select-node', nodeUuid: string): void
}>()

const showAll = ref(false)
// Tracks an explicit clear / uncheck to 0 so clearing does not immediately snap
// back to the default current-machine highlight, while leaving sessionStorage
// untouched on fresh load until the operator actually modifies selection.
const userCleared = ref(false)

watch(batchWorkset, next => {
  if (next.length > 0) userCleared.value = false
})

const assetIdSet = computed(() => new Set(props.assets.map(a => a.machine.id)))

const effectiveTargets = computed<string[]>(() => {
  const valid = batchWorkset.value.filter(id => assetIdSet.value.has(id))
  if (valid.length > 0) return valid
  if (userCleared.value) return []
  return props.currentMachineId && assetIdSet.value.has(props.currentMachineId)
    ? [props.currentMachineId]
    : []
})

const effectiveTargetSet = computed(() => new Set(effectiveTargets.value))

const blockerByNode = computed(() => {
  const map = new Map<string, NonNullable<DemoState['fleetBlockers']>[number]>()
  for (const blocker of props.fleetBlockers ?? []) {
    if (!map.has(blocker.nodeUuid)) {
      map.set(blocker.nodeUuid, blocker)
    }
  }
  return map
})

const hasOverflowAssets = computed(() => props.assets.length > INITIAL_VISIBLE_LIMIT)

const visibleAssets = computed(() => {
  if (!hasOverflowAssets.value || showAll.value) return props.assets
  const head = props.assets.slice(0, INITIAL_VISIBLE_LIMIT)
  if (!props.currentMachineId || head.some(a => a.machine.id === props.currentMachineId)) {
    return head
  }
  const current = props.assets.find(a => a.machine.id === props.currentMachineId)
  return current ? [...head.slice(0, INITIAL_VISIBLE_LIMIT - 1), current] : head
})

const hasSameStateTarget = computed(() =>
  sameProvisionStateIds(props.assets, props.currentMachineId).length > 0,
)

function onSelectView(nodeUuid: string) {
  if (props.disabled) return
  emit('select-node', nodeUuid)
}

function onToggleTarget(nodeUuid: string, checked: unknown) {
  const nextSet = new Set(effectiveTargets.value)
  if (checked === true) {
    nextSet.add(nodeUuid)
  } else {
    nextSet.delete(nodeUuid)
  }
  const next = props.assets.map(a => a.machine.id).filter(id => nextSet.has(id))
  userCleared.value = next.length === 0
  writeBatchWorkset(next)
}

function onSelectAll() {
  const allIds = props.assets.map(a => a.machine.id)
  userCleared.value = allIds.length === 0
  writeBatchWorkset(allIds)
}

function onSelectSameState() {
  const sameIds = sameProvisionStateIds(props.assets, props.currentMachineId)
  userCleared.value = sameIds.length === 0
  writeBatchWorkset(sameIds)
}

function onClearTargets() {
  userCleared.value = true
  writeBatchWorkset([])
}

function blockerLabel(nodeUuid: string): string | null {
  const blocker = blockerByNode.value.get(nodeUuid)
  if (!blocker) return null
  return blocker.status === 'unknown' ? tr('待核對') : tr('進行中')
}

function blockerTagType(nodeUuid: string): 'warning' | 'danger' {
  const blocker = blockerByNode.value.get(nodeUuid)
  return blocker?.status === 'unknown' ? 'danger' : 'warning'
}
</script>

<template>
  <div
    class="machine-select-bar"
    data-testid="machine-select"
    role="region"
    :aria-label="tr('機器選擇列')"
  >
    <div class="machine-select-toolbar">
      <span class="machine-targets-count" data-testid="machine-targets-count">
        {{ tr('已勾選 {count} / {total} 台', { count: effectiveTargets.length, total: assets.length }) }}
      </span>
      <div class="machine-select-shortcuts">
        <el-button
          size="small"
          plain
          data-testid="machine-targets-all"
          :disabled="!assets.length"
          @click="onSelectAll"
        >
          {{ tr('全選') }}
        </el-button>
        <el-button
          size="small"
          plain
          data-testid="machine-targets-same"
          :disabled="!hasSameStateTarget"
          @click="onSelectSameState"
        >
          {{ tr('選取同狀態的機器') }}
        </el-button>
        <el-button
          size="small"
          plain
          data-testid="machine-targets-clear"
          :disabled="!effectiveTargets.length"
          @click="onClearTargets"
        >
          {{ tr('清除') }}
        </el-button>
      </div>
    </div>

    <div class="machine-select-list">
      <div
        v-for="asset in visibleAssets"
        :key="asset.machine.id"
        class="machine-select-item"
        :class="{
          'is-current': asset.machine.id === currentMachineId,
          'is-targeted': effectiveTargetSet.has(asset.machine.id),
        }"
      >
        <el-checkbox
          class="machine-target-check"
          :model-value="effectiveTargetSet.has(asset.machine.id)"
          :data-testid="`machine-target-${asset.machine.id}`"
          :aria-label="tr('勾選操作對象：{name}', { name: asset.machine.name })"
          @change="(val: unknown) => onToggleTarget(asset.machine.id, val)"
        />
        <button
          type="button"
          class="machine-view-btn"
          :class="{ 'is-current': asset.machine.id === currentMachineId }"
          :data-testid="`machine-view-${asset.machine.id}`"
          :aria-current="asset.machine.id === currentMachineId ? 'true' : undefined"
          :title="tr('切換檢視：{name}', { name: asset.machine.name })"
          :disabled="disabled"
          @click="onSelectView(asset.machine.id)"
        >
          <span class="machine-view-name">{{ asset.machine.name }}</span>
        </button>
        <div class="machine-item-tags">
          <el-tag size="small" type="primary" effect="light">
            {{ asset.machine.provisionState }}
          </el-tag>
          <el-tag size="small" type="info" effect="light">
            {{ asset.machine.powerState }}
          </el-tag>
          <el-tag
            v-if="blockerLabel(asset.machine.id)"
            size="small"
            :type="blockerTagType(asset.machine.id)"
            effect="dark"
            :data-testid="`machine-job-${asset.machine.id}`"
          >
            {{ blockerLabel(asset.machine.id) }}
          </el-tag>
          <el-tag
            v-if="asset.readOnly"
            size="small"
            type="info"
            effect="plain"
            :data-testid="`machine-readonly-${asset.machine.id}`"
          >
            {{ tr('唯讀') }}
          </el-tag>
        </div>
      </div>
    </div>

    <div v-if="hasOverflowAssets" class="machine-select-more">
      <el-button
        size="small"
        link
        type="primary"
        data-testid="machine-select-expand"
        @click="showAll = !showAll"
      >
        {{ showAll ? tr('收合清單') : tr('顯示全部（共 {count} 台）', { count: assets.length }) }}
      </el-button>
    </div>
  </div>
</template>

<style scoped>
.machine-select-bar.machine-select {
  flex: 1 1 240px;
  max-width: none;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

.machine-select-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.machine-targets-count {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--muted);
}

.machine-select-shortcuts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.machine-select-shortcuts .el-button {
  margin-left: 0;
}

.machine-select-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  max-width: 100%;
}

.machine-select-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  max-width: 100%;
  box-sizing: border-box;
  transition: border-color 0.15s, background-color 0.15s;
}

.machine-select-item.is-targeted {
  border-color: var(--teal-500, var(--el-color-primary));
}

.machine-select-item.is-current {
  border-color: var(--el-color-primary, #465fff);
  background: var(--surface-tint);
  box-shadow: 0 0 0 1px var(--el-color-primary, #465fff);
}

.machine-target-check {
  height: auto;
  margin-right: 0;
}

.machine-view-btn {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  cursor: pointer;
  text-align: left;
  overflow-wrap: anywhere;
  min-width: 0;
}

.machine-view-btn:hover:not(:disabled) {
  color: var(--el-color-primary, #465fff);
  text-decoration: underline;
}

.machine-view-btn.is-current {
  color: var(--el-color-primary, #465fff);
}

.machine-view-btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.machine-item-tags {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  max-width: 100%;
}

.machine-select-more {
  margin-top: 6px;
}

@media (max-width: 640px) {
  .machine-select-item {
    width: 100%;
  }
}
</style>
