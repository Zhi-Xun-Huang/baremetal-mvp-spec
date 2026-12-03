<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { tr } from '../i18n'
import { batchWorkset, sameProvisionStateIds, writeBatchWorkset } from '../batch/workset'
import type { DemoState } from '../../contracts/demo-api'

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

const targetsOpen = ref(false)
const targetsWrapEl = ref<HTMLElement | null>(null)
const targetsPanelEl = ref<HTMLElement | null>(null)

function onDocumentPointerDown(event: MouseEvent) {
  if (!targetsOpen.value) return
  const target = event.target as Node | null
  if (!target) return
  if (targetsWrapEl.value?.contains(target) || targetsPanelEl.value?.contains(target)) return
  targetsOpen.value = false
}

function onDocumentKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape' && targetsOpen.value) {
    targetsOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentPointerDown)
  document.addEventListener('keydown', onDocumentKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentPointerDown)
  document.removeEventListener('keydown', onDocumentKeyDown)
})
// Tracks an explicit clear / uncheck to 0 so clearing does not immediately snap
// back to the default current-machine highlight, while leaving sessionStorage
// untouched on fresh load until the operator actually modifies selection.
const userCleared = ref(false)

watch(batchWorkset, next => {
  if (next.length > 0) userCleared.value = false
})

const assetByIdMap = computed(() => {
  const map = new Map<string, DemoState['assets'][number]>()
  for (const asset of props.assets) {
    map.set(asset.machine.id, asset)
  }
  return map
})

const assetIdSet = computed(() => new Set(assetByIdMap.value.keys()))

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

const hasSameStateTarget = computed(() =>
  sameProvisionStateIds(props.assets, props.currentMachineId).length > 0,
)

function cleanText(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function assetById(id: string): DemoState['assets'][number] | undefined {
  return assetByIdMap.value.get(id)
}

function stateSummary(asset: DemoState['assets'][number] | undefined): string {
  if (!asset) return ''
  const parts = [cleanText(asset.machine.provisionState), cleanText(asset.machine.powerState)].filter(Boolean)
  return parts.join(' · ')
}

function viewOptionLabel(asset: DemoState['assets'][number]): string {
  const summary = stateSummary(asset)
  return summary ? `${asset.machine.name} (${summary})` : asset.machine.name
}

function onSelectView(nodeUuid: string) {
  if (props.disabled || !nodeUuid || nodeUuid === props.currentMachineId) return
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
    <!-- 1. Viewed machine single-select dropdown -->
    <el-select
      class="machine-view-select"
      data-testid="machine-view-select"
      :model-value="currentMachineId"
      :disabled="disabled || !assets.length"
      :aria-label="tr('檢視機器')"
      placeholder="—"
      popper-class="machine-view-popper"
      @update:model-value="(val: string) => onSelectView(val)"
    >
      <template #label="{ value }">
        <span class="machine-view-selected">
          <span class="machine-view-prefix">{{ tr('檢視：') }}</span>
          <span class="machine-view-selected-name">{{ assetById(String(value))?.machine.name ?? value }}</span>
          <span v-if="stateSummary(assetById(String(value)))" class="machine-view-selected-meta">
            {{ stateSummary(assetById(String(value))) }}
          </span>
        </span>
      </template>

      <el-option
        v-for="asset in assets"
        :key="asset.machine.id"
        :value="asset.machine.id"
        :label="viewOptionLabel(asset)"
        :data-testid="`machine-view-${asset.machine.id}`"
      >
        <div class="machine-view-option">
          <span class="machine-opt-name">{{ asset.machine.name }}</span>
          <span class="machine-item-tags">
            <el-tag
              v-if="cleanText(asset.machine.provisionState)"
              size="small"
              type="primary"
              effect="light"
            >
              {{ cleanText(asset.machine.provisionState) }}
            </el-tag>
            <el-tag
              v-if="cleanText(asset.machine.powerState)"
              size="small"
              type="info"
              effect="light"
            >
              {{ cleanText(asset.machine.powerState) }}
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
          </span>
        </div>
      </el-option>
    </el-select>

    <!-- 2. Operation targets multi-select popover -->
    <div ref="targetsWrapEl" class="machine-targets-wrap">
      <el-button
        class="machine-targets-trigger"
        :class="{ 'is-open': targetsOpen }"
        data-testid="machine-targets-toggle"
        :aria-expanded="targetsOpen ? 'true' : 'false'"
        aria-haspopup="dialog"
        :disabled="!assets.length"
        @click="targetsOpen = !targetsOpen"
      >
        <span class="machine-targets-count" data-testid="machine-targets-count">
          {{ tr('操作對象：{count} / {total} 台', { count: effectiveTargets.length, total: assets.length }) }}
        </span>
        <span class="machine-targets-caret" aria-hidden="true">▾</span>
      </el-button>

      <div
        v-if="targetsOpen"
        ref="targetsPanelEl"
        class="machine-targets-panel"
        data-testid="machine-targets-panel"
        role="dialog"
        :aria-label="tr('機器選擇列')"
      >
        <div class="machine-select-shortcuts">
          <el-button
            size="small"
            plain
            data-testid="machine-targets-all"
            :disabled="!assets.length"
            @click="() => onSelectAll()"
          >
            {{ tr('全選') }}
          </el-button>
          <el-button
            size="small"
            plain
            data-testid="machine-targets-same"
            :disabled="!hasSameStateTarget"
            @click="() => onSelectSameState()"
          >
            {{ tr('選取同狀態的機器') }}
          </el-button>
          <el-button
            size="small"
            plain
            data-testid="machine-targets-clear"
            :disabled="!effectiveTargets.length"
            @click="() => onClearTargets()"
          >
            {{ tr('清除') }}
          </el-button>
        </div>

        <div class="machine-targets-list" data-testid="machine-targets-list">
          <div
            v-for="asset in assets"
            :key="asset.machine.id"
            class="machine-target-row"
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
            <span class="machine-target-name">{{ asset.machine.name }}</span>
            <div class="machine-item-tags">
              <el-tag
                v-if="asset.machine.id === currentMachineId"
                size="small"
                type="success"
                effect="plain"
                :data-testid="`machine-viewing-badge-${asset.machine.id}`"
              >
                {{ tr('檢視中') }}
              </el-tag>
              <el-tag
                v-if="cleanText(asset.machine.provisionState)"
                size="small"
                type="primary"
                effect="light"
              >
                {{ cleanText(asset.machine.provisionState) }}
              </el-tag>
              <el-tag
                v-if="cleanText(asset.machine.powerState)"
                size="small"
                type="info"
                effect="light"
              >
                {{ cleanText(asset.machine.powerState) }}
              </el-tag>
              <el-tag
                v-if="blockerLabel(asset.machine.id)"
                size="small"
                :type="blockerTagType(asset.machine.id)"
                effect="dark"
                :data-testid="`machine-target-job-${asset.machine.id}`"
              >
                {{ blockerLabel(asset.machine.id) }}
              </el-tag>
              <el-tag
                v-if="asset.readOnly"
                size="small"
                type="info"
                effect="plain"
                :data-testid="`machine-target-readonly-${asset.machine.id}`"
              >
                {{ tr('唯讀') }}
              </el-tag>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.machine-select-bar {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.machine-view-select {
  width: 320px;
  max-width: 100%;
  min-width: 0;
}

.machine-view-selected {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
}

.machine-view-prefix {
  color: var(--muted);
  font-size: 12.5px;
  flex-shrink: 0;
}

.machine-view-selected-name {
  font-weight: 600;
  color: var(--text);
  flex-shrink: 0;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.machine-view-selected-meta {
  font-size: 12px;
  color: var(--muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.machine-view-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
}

.machine-opt-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.machine-targets-wrap {
  position: relative;
  display: inline-flex;
  max-width: 100%;
}

.machine-targets-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  max-width: 100%;
}

.machine-targets-count {
  font-weight: 600;
}

.machine-targets-caret {
  font-size: 11px;
  color: var(--muted);
  margin-left: 2px;
  transition: transform 0.15s ease;
}

.machine-targets-trigger.is-open .machine-targets-caret {
  transform: rotate(180deg);
}

.machine-targets-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 2000;
  width: 380px;
  max-width: min(380px, calc(100vw - 24px));
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--el-border-color-light, var(--line));
  background: var(--el-bg-color-overlay, var(--surface));
  box-shadow: var(--el-box-shadow-light, 0 12px 28px rgba(16, 24, 40, 0.14));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.machine-select-shortcuts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}

.machine-select-shortcuts .el-button {
  margin-left: 0;
}

.machine-targets-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 296px;
  overflow-y: auto;
  padding-right: 2px;
}

.machine-target-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: var(--surface-subtle);
  box-sizing: border-box;
  min-width: 0;
}

.machine-target-row.is-targeted {
  border-color: var(--teal-500, var(--el-color-primary));
}

.machine-target-row.is-current {
  background: var(--surface-tint);
}

.machine-target-check {
  height: auto;
  margin-right: 0;
  flex-shrink: 0;
}

.machine-target-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.machine-item-tags {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-left: auto;
  flex-shrink: 0;
}

@media (max-width: 640px) {
  .machine-select-bar {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    width: 100%;
  }

  .machine-view-select {
    width: 100%;
  }

  .machine-targets-wrap,
  .machine-targets-trigger {
    width: 100%;
  }

  .machine-targets-trigger :deep(> span) {
    width: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
  }

  .machine-targets-panel {
    width: 100%;
    max-width: 100%;
    left: 0;
  }

  .machine-target-row {
    flex-wrap: wrap;
    row-gap: 4px;
  }

  .machine-target-name {
    flex: 1 1 auto;
  }
}
</style>
