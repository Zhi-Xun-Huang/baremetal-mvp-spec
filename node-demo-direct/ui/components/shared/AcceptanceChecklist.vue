<script setup lang="ts">
// Shared human acceptance checklist (T178 S6): five base hardware/network/
// root-disk/GPU/non-root-disk checks, the optional RAID1 check, an optional
// attested-each gate and an optional notes box. testidPrefix lets the batch
// dialog keep `batch-accept-*` testids while the single-node flow can use its
// own prefix (e.g. `accept-`) without duplicating the list.
import { tr } from '../../i18n'

const checks = defineModel<{
  boot: boolean
  network: boolean
  rootDisk: boolean
  gpu: boolean
  excludedDisk: boolean
  raid: boolean
  attestedEach?: boolean
}>({ required: true })

const props = withDefaults(
  defineProps<{
    showRaid?: boolean
    showAttestedEach?: boolean
    showNotes?: boolean
    notesMaxlength?: number | null
    notesPlaceholder?: string
    testidPrefix?: string
    disabled?: boolean
    notesSuffixText?: string
  }>(),
  {
    showRaid: false,
    showAttestedEach: false,
    showNotes: false,
    notesMaxlength: null,
    notesPlaceholder: undefined,
    testidPrefix: 'accept-check',
    disabled: false,
    notesSuffixText: undefined,
  },
)

const notes = defineModel<string>('notes', { default: '' })
</script>

<template>
  <div>
    <div class="acceptance-checklist-items">
      <el-checkbox v-model="checks.boot" :disabled="disabled" :data-testid="`${testidPrefix}-boot`">
        {{ tr('開機：節點可完成開機自我測試並進入預期狀態，無致命錯誤。') }}
      </el-checkbox>
      <el-checkbox v-model="checks.network" :disabled="disabled" :data-testid="`${testidPrefix}-network`">
        {{ tr('網路：管理網路與部署網路連線正常，可達預期端點。') }}
      </el-checkbox>
      <el-checkbox v-model="checks.rootDisk" :disabled="disabled" :data-testid="`${testidPrefix}-root-disk`">
        {{ tr('系統碟：由預期的系統碟（root disk）開機，非其他磁碟。') }}
      </el-checkbox>
      <el-checkbox v-model="checks.gpu" :disabled="disabled" :data-testid="`${testidPrefix}-gpu`">
        {{ tr('GPU：所有預期 GPU 已被作業系統列舉且無錯誤。') }}
      </el-checkbox>
      <el-checkbox
        v-model="checks.excludedDisk"
        :disabled="disabled"
        :data-testid="`${testidPrefix}-excluded-disk`"
      >
        {{ showRaid
          ? tr('磁碟角色（RAID1）：所選兩顆為預期的 OS RAID1 成員，沒有任何資料碟或 data RAID。')
          : tr('排除磁碟：另一顆盤仍可列舉，但沒有被當成根磁碟，也沒有被本次 OS 部署寫入。') }}
      </el-checkbox>
      <el-checkbox v-if="showRaid" v-model="checks.raid" :disabled="disabled" :data-testid="`${testidPrefix}-raid`">
        {{ tr('RAID1：已人工確認 md 成員正確、陣列非降級、同步已完成，且重啟後仍維持；相關證據已記錄於備註。') }}
      </el-checkbox>
    </div>

    <div v-if="showAttestedEach" class="acceptance-attestation">
      <el-checkbox v-model="checks.attestedEach" :disabled="disabled" :data-testid="`${testidPrefix}-attested`">
        <strong>{{ tr('我已逐台確認以上項目') }}</strong>
      </el-checkbox>
    </div>

    <div v-if="showNotes" class="acceptance-notes">
      <el-input
        v-model="notes"
        type="textarea"
        :rows="3"
        :maxlength="notesMaxlength ?? undefined"
        :placeholder="notesPlaceholder ?? tr('必填（至少 3 字）：請記錄觀察到的現象及證據')"
        :disabled="disabled"
        :data-testid="`${testidPrefix}-notes`"
      />
      <div v-if="notesSuffixText" class="acceptance-notes-hint" :data-testid="`${testidPrefix}-notes-suffix`">
        {{ notesSuffixText }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.acceptance-checklist-items {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.acceptance-checklist-items :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.acceptance-checklist-items :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.acceptance-attestation {
  margin-top: 10px;
  padding: 8px 10px;
  background: var(--surface-subtle);
  border-radius: 6px;
  border: 1px solid var(--line);
}
.acceptance-attestation :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.acceptance-attestation :deep(.el-checkbox__label) {
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.acceptance-notes {
  margin-top: 8px;
}
.acceptance-notes-hint {
  font-size: 12px;
  color: var(--muted);
  margin-top: 4px;
  line-height: 1.4;
}
</style>
