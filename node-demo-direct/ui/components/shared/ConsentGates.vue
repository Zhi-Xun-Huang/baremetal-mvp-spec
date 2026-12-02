<script setup lang="ts">
// Shared confirmation-window consent gates (T178 S6): the exclusive maintenance
// window checkbox, the destructive-overwrite checkbox and the optional force-off
// fallback checkbox. All texts are props so the batch auto-deploy dialog and the
// single-node App.vue confirm dialog keep their existing wording and testids.
// testIds is a single object prop (avoids kebab/camel ambiguity on multiple
// *-testid attributes) with per-gate defaults matching the single-node dialog.
import { tr } from '../../i18n'

export interface ConsentGateTestIds {
  window?: string
  overwrite?: string
  forceOff?: string
}

const props = withDefaults(
  defineProps<{
    showWindow?: boolean
    windowText: string
    showOverwrite?: boolean
    overwriteText: string
    showForceOff?: boolean
    forceOffText?: string
    disabled?: boolean
    testIds?: ConsentGateTestIds
  }>(),
  {
    showWindow: true,
    showOverwrite: false,
    showForceOff: false,
    forceOffText: undefined,
    disabled: false,
    testIds: () => ({}),
  },
)

const windowChecked = defineModel<boolean>('window', { default: false })
const overwriteChecked = defineModel<boolean>('overwrite', { default: false })
const forceOffChecked = defineModel<boolean>('forceOff', { default: false })

const windowTestId = () => props.testIds.window ?? 'confirm-window'
const overwriteTestId = () => props.testIds.overwrite ?? 'confirm-overwrite'
const forceOffTestId = () => props.testIds.forceOff ?? 'confirm-force-off'
</script>

<template>
  <div class="consent-gates">
    <el-checkbox
      v-if="showWindow"
      v-model="windowChecked"
      :disabled="disabled"
      class="confirm-check"
      :data-testid="windowTestId()"
    >
      {{ windowText }}
    </el-checkbox>

    <el-checkbox
      v-if="showOverwrite"
      v-model="overwriteChecked"
      :disabled="disabled"
      class="confirm-check"
      :data-testid="overwriteTestId()"
    >
      <span class="overwrite-label">{{ overwriteText }}</span>
    </el-checkbox>

    <el-checkbox
      v-if="showForceOff"
      v-model="forceOffChecked"
      :disabled="disabled"
      class="confirm-check"
      :data-testid="forceOffTestId()"
    >
      <span class="overwrite-label">{{ forceOffText }}</span>
    </el-checkbox>
  </div>
</template>

<style scoped>
.consent-gates {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.consent-gates :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.consent-gates :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.overwrite-label {
  color: var(--color-error-500, #f04438);
  font-weight: 600;
}
</style>
