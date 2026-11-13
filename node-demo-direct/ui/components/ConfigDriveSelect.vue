<script setup lang="ts">
import { computed } from 'vue'
import type { ConfigDriveVersion } from '../../contracts/demo-api'
import { tr, locale } from '../i18n'

const props=defineProps<{
  modelValue:string
  version?:(ConfigDriveVersion&{editable:boolean;versions?:ConfigDriveVersion[]})|null
  busy:boolean
}>()
const emit=defineEmits<{'update:modelValue':[id:string];edit:[id?:string]}>()
function onChange(id:string){emit('update:modelValue',id)}
// Some existing installations have a baseline without a versions array.
const versions=computed(()=>{
  const rows=[...(props.version?.versions??[])].reverse()
  if(props.version && props.version.id!=='unconfigured' && !rows.some(v=>v.id===props.version!.id))rows.unshift(props.version)
  return rows
})
function optionLabel(row:ConfigDriveVersion){
  const time=row.savedAt?new Date(row.savedAt).toLocaleString(locale.value==='en'?'en-US':'zh-TW',{timeZone:'Asia/Taipei',hour12:false}):tr('未提供儲存時間')
  return `${row.label||row.id.slice(0,8)} · ${time}${row.id===props.version?.id?' · '+tr('部署使用中'):''}`
}
</script>

<template>
  <section class="configdrive-choice" data-testid="configdrive-choice">
    <div class="confirm-subhead">{{ tr('選擇 ConfigDrive 版本') }}</div>
    <el-select :model-value="modelValue" @update:model-value="onChange"
      data-testid="configdrive-version-select" :aria-label="tr('選擇 ConfigDrive 版本')"
      :placeholder="tr('請選擇已儲存的版本')" :disabled="busy || !versions.length" style="width:100%">
      <el-option v-for="row in versions" :key="row.id" :value="row.id" :label="optionLabel(row)" />
    </el-select>
    <div class="configdrive-choice-actions">
      <el-button data-testid="configdrive-choice-edit" :disabled="busy || !version?.editable || !modelValue" @click="emit('edit',modelValue)">{{ tr('以此版本編輯') }}</el-button>
      <el-button data-testid="configdrive-choice-create" :disabled="busy || !version?.editable" @click="emit('edit')">{{ tr('建立新版本') }}</el-button>
    </div>
    <p v-if="!versions.length" data-testid="configdrive-choice-empty" class="op-note">{{ tr('尚無已儲存的 ConfigDrive 版本；可繼續第 5 階段，部署作業系統前必須先建立版本。') }}</p>
    <p v-else class="op-note">{{ tr('下一步會啟用所選版本，再準備計畫；更換版本後需重新準備。') }}</p>
  </section>
</template>

<style scoped>
.configdrive-choice { margin:16px 0; }
.configdrive-choice-actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
.configdrive-choice-actions .el-button { margin-left:0; }
</style>
