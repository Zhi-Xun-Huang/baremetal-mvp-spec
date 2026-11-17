<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { demoApi } from '../client'
import { tr } from '../i18n'
import type { BatchConfigDriveTemplateSummary } from '../../contracts/demo-api'

const props = defineProps<{
  open: boolean
  defaultTemplate: string
  disabled: boolean
  inputId: string
  rows: number
}>()
const text = defineModel<string>({ required: true })
const emit = defineEmits<{ (e: 'busy', value: boolean): void }>()
const templates = ref<BatchConfigDriveTemplateSummary[]>([])
const system = 'system'
const selectedId = ref(system)
const savedText = ref('')
const pending = ref(false)
const error = ref('')
const selected = computed(() => templates.value.find(row => row.id === selectedId.value))
const modified = computed(() => text.value !== (selected.value ? savedText.value : props.defaultTemplate))
let revision = 0

function setPending(value: boolean) {
  pending.value = value
  emit('busy', value)
}

async function run(work: (current: () => boolean) => Promise<void>) {
  if (pending.value || !props.open) return
  const opened = revision
  const current = () => opened === revision && props.open
  setPending(true)
  error.value = ''
  try { await work(current) }
  catch (failure) {
    if (current() && failure !== 'cancel' && failure !== 'close') {
      error.value = failure instanceof Error ? tr(failure.message) : tr('無法處理 ConfigDrive 範本，請重新讀取清單。')
    }
  } finally {
    if (current()) setPending(false)
  }
}

async function load(id: string, current: () => boolean) {
  if (id === system) {
    selectedId.value = system
    savedText.value = ''
    text.value = props.defaultTemplate
    return
  }
  const record = await demoApi.batchTemplate(id)
  if (!current()) return
  selectedId.value = record.id
  savedText.value = record.text
  text.value = record.text
  replaceSummary(record)
}

watch(() => props.open, open => {
  ++revision
  templates.value = []
  selectedId.value = system
  savedText.value = ''
  error.value = ''
  setPending(false)
  if (open) void run(async current => {
    const list = await demoApi.batchTemplates()
    if (!current()) return
    if (!Array.isArray(list.templates)) throw new Error('無法處理 ConfigDrive 範本，請重新讀取清單。')
    templates.value = list.templates
    if (list.lastUsedId && templates.value.some(row => row.id === list.lastUsedId))
      await load(list.lastUsedId, current)
  })
}, { immediate: true })
onBeforeUnmount(() => { ++revision })

function replaceSummary(summary: BatchConfigDriveTemplateSummary) {
  // Keep only metadata in the list, even when the source is a detail response.
  const { id, name, sha256, createdAt, updatedAt } = summary
  templates.value = [...templates.value.filter(row => row.id !== id), { id, name, sha256, createdAt, updatedAt }]
    .sort((a, b) => a.name.localeCompare(b.name))
}

const promptOptions = () => ({
  confirmButtonText: tr('確認'), cancelButtonText: tr('取消'),
  customStyle: { maxWidth: 'calc(100vw - 32px)' },
})
async function askName(title: string, initial = '') {
  const result = await ElMessageBox.prompt(tr('範本名稱（1 至 60 字）'), tr(title), {
    ...promptOptions(), inputValue: initial,
    inputValidator: (value: string) => Boolean(value?.trim() && [...value.trim()].length <= 60) ||
      tr('範本名稱（1 至 60 字）'),
  })
  return result.value.trim()
}
function choose(id: string) { return run(current => load(id, current)) }
function saveAs() {
  return run(async current => {
    const name = await askName('另存為範本…')
    if (!current()) return
    const draft = text.value
    const record = await demoApi.createBatchTemplate(name, draft)
    if (!current()) return
    replaceSummary(record)
    selectedId.value = record.id
    savedText.value = draft
  })
}
function rename() {
  const record = selected.value
  if (!record) return
  return run(async current => {
    const name = await askName('改名', record.name)
    if (!current()) return
    const updated = await demoApi.renameBatchTemplate(record.id, name)
    if (current()) replaceSummary(updated)
  })
}
function update() {
  const record = selected.value
  if (!record) return
  return run(async current => {
    await ElMessageBox.confirm(tr('確定以目前內容覆寫所選範本？'), tr('更新此範本'), promptOptions())
    if (!current()) return
    const draft = text.value
    const updated = await demoApi.updateBatchTemplate(record.id, draft, record.sha256)
    if (!current()) return
    replaceSummary(updated)
    savedText.value = draft
  })
}
function remove() {
  const record = selected.value
  if (!record) return
  return run(async current => {
    await ElMessageBox.confirm(tr('確定刪除所選範本？'), tr('刪除'), { ...promptOptions(), type: 'warning' })
    if (!current()) return
    await demoApi.deleteBatchTemplate(record.id)
    if (!current()) return
    templates.value = templates.value.filter(row => row.id !== record.id)
    await load(system, current)
  })
}
</script>

<template>
  <div class="template-picker">
    <div class="template-toolbar">
      <el-select :model-value="selectedId" :disabled="disabled || pending" :loading="pending"
        :aria-label="tr('選擇 ConfigDrive 範本')" data-testid="batch-template-select" @change="choose">
        <el-option :label="tr('系統預設範本')" :value="system" />
        <el-option v-for="row in templates" :key="row.id" :label="row.name" :value="row.id" />
      </el-select>
      <el-tag v-if="modified" type="warning" data-testid="batch-template-modified">{{ tr('已修改（未存）') }}</el-tag>
    </div>
    <div class="template-actions">
      <el-button size="small" :disabled="disabled || pending || !text.trim()" @click="saveAs">{{ tr('另存為範本…') }}</el-button>
      <el-button v-if="selected" size="small" :disabled="disabled || pending || !modified || !text.trim()" @click="update">{{ tr('更新此範本') }}</el-button>
      <el-button v-if="selected" size="small" :disabled="disabled || pending" @click="rename">{{ tr('改名') }}</el-button>
      <el-button v-if="selected" size="small" type="danger" plain :disabled="disabled || pending" @click="remove">{{ tr('刪除') }}</el-button>
    </div>
    <el-alert v-if="error" :title="error" type="error" :closable="false" data-testid="batch-template-error" />
    <el-input v-model="text" type="textarea" :rows="rows" :data-testid="inputId" class="batch-template-input"
      :disabled="disabled || pending" :placeholder="tr('請輸入 #cloud-config 共用範本')" />
  </div>
</template>

<style scoped>
.template-picker { display: grid; gap: 8px; min-width: 0; }
.template-toolbar, .template-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.template-toolbar :deep(.el-select) { width: min(100%, 320px); }
.template-actions :deep(.el-button) { margin: 0; }
.batch-template-input :deep(textarea) {
  font-family: ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace;
  font-size: 12.5px;
}
</style>
