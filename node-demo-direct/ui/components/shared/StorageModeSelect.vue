<script setup lang="ts">
// Shared storage-mode dropdown (T178 S6): 'direct' single-disk / 'raid1' OS RAID1.
// Works for both the batch dialogs and the single-node App.vue erase block
// (which uses the erase-storage-select testid) — the mode options keep the
// original batch wording, and callers can override labels for other flows.
import { tr } from '../../i18n'
import type { StorageMode } from '../../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    raidEnabled?: boolean
    testId?: string
    disabled?: boolean
    placeholder?: string
    directLabel?: string
    raidLabel?: string
  }>(),
  {
    raidEnabled: true,
    testId: undefined,
    disabled: false,
    placeholder: undefined,
    directLabel: undefined,
    raidLabel: undefined,
  },
)

const model = defineModel<StorageMode | ''>({ default: '' })
</script>

<template>
  <el-select
    v-model="model"
    :data-testid="testId"
    size="small"
    :placeholder="placeholder ?? tr('請選擇儲存方式')"
    :disabled="disabled"
  >
    <el-option value="direct" :label="directLabel ?? tr('單碟部署（direct）')" />
    <el-option
      v-if="raidEnabled"
      value="raid1"
      :label="raidLabel ?? tr('建立 OS RAID1')"
    />
  </el-select>
</template>
