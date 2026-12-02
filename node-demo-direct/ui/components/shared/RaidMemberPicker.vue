<script setup lang="ts">
// Shared OS RAID1 member picker (T178 S6): pick exactly two physical disks.
// Labels use the unified disk label (model · serial · full WWN) so batch and
// single-node flows show the same identity per disk.
import { computed } from 'vue'
import { tr } from '../../i18n'
import { diskLabel } from '../../batch/format'
import type { Disk } from '../../../contracts/demo-api'

const props = withDefaults(
  defineProps<{
    disks: Disk[]
    candidateWwns?: string[]
    testId?: string
    disabled?: boolean
    placeholder?: string
    // 'full' (default) uses the unified label model · serial · full WWN;
    // 'compact' keeps the batch erase dialog's short format
    // model · capacity · trailing-WWN (existing spec asserts it).
    labelStyle?: 'full' | 'compact'
  }>(),
  {
    candidateWwns: undefined,
    testId: undefined,
    disabled: false,
    placeholder: undefined,
    labelStyle: 'full',
  },
)

const model = defineModel<string[]>({ default: () => [] })

function compactLabel(wwn: string, disks: Disk[]): string {
  const d = disks.find(x => x.wwn === wwn)
  const shortWwn = wwn.length > 8 ? `…${wwn.slice(-8)}` : wwn
  if (!d) return shortWwn
  const sizeGiB = d.sizeBytes ? Math.round(d.sizeBytes / (1024 * 1024 * 1024)) : 0
  const sizeText = sizeGiB >= 1000 ? `${(sizeGiB / 1024).toFixed(1)} TB` : sizeGiB > 0 ? `${sizeGiB} GiB` : ''
  return [d.model, sizeText, shortWwn].filter(Boolean).join(' · ')
}

function labelFor(wwn: string): string {
  return props.labelStyle === 'compact'
    ? compactLabel(wwn, props.disks)
    : diskLabel(wwn, props.disks)
}

const options = computed(() => {
  const candidates = props.candidateWwns?.length
    ? props.candidateWwns
    : [...new Set(props.disks.map(d => d.wwn))]
  const seen = new Set<string>()
  const entries: Array<{ value: string; label: string }> = []
  // Keep the caller's candidate order, then append any disk not listed so the
  // operator can still see the full approved set.
  for (const wwn of candidates) {
    if (!wwn || seen.has(wwn)) continue
    seen.add(wwn)
    entries.push({ value: wwn, label: labelFor(wwn) })
  }
  for (const disk of props.disks) {
    if (seen.has(disk.wwn)) continue
    seen.add(disk.wwn)
    entries.push({ value: disk.wwn, label: labelFor(disk.wwn) })
  }
  return entries
})
</script>

<template>
  <el-select
    v-model="model"
    multiple
    :multiple-limit="2"
    :data-testid="testId"
    size="small"
    :placeholder="placeholder ?? tr('選擇兩顆實體磁碟')"
    :disabled="disabled"
  >
    <el-option
      v-for="entry in options"
      :key="entry.value"
      :value="entry.value"
      :label="entry.label"
    />
  </el-select>
</template>
