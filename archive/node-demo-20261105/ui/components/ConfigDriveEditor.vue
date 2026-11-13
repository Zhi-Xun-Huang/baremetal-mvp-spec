<script setup lang="ts">
import {ref,watch} from 'vue'
import {tr} from '../i18n'
import {demoApi} from '../client'
import type {DemoState,ConfigDriveVersion} from '../../contracts/demo-api'
const props=defineProps<{open:boolean}>()
const emit=defineEmits<{close:[];saved:[state:DemoState]}>()
const text=ref(''),original=ref(''),version=ref<ConfigDriveVersion|null>(null),error=ref(''),loading=ref(false),saving=ref(false)
let epoch=0
async function load() {
  const current=++epoch;loading.value=true;error.value=''
  try {
    const value=await demoApi.readConfigDrive()
    if(current!==epoch||!props.open)return
    text.value=value.text;original.value=value.text;version.value=value.version
  } catch(e) {if(current===epoch)error.value=e instanceof Error?e.message:tr('無法讀取 ConfigDrive')}
  finally {if(current===epoch)loading.value=false}
}
watch(()=>props.open,open=>{
  epoch++;text.value='';original.value='';version.value=null;error.value='';loading.value=false
  if(open)void load()
},{immediate:true})
async function save() {
  if(!version.value||saving.value||loading.value)return
  saving.value=true;error.value=''
  try {
    const state=await demoApi.saveConfigDrive(text.value,version.value.id)
    emit('saved',state);emit('close')
  } catch(e) {error.value=e instanceof Error?e.message:tr('儲存失敗；請保留草稿，先核對版本，不自動重送')}
  finally {saving.value=false}
}
</script>
<template>
  <el-dialog :model-value="open" :title="tr('第 5 步 · 編輯 ConfigDrive')" width="min(900px, 94vw)" :close-on-click-modal="false" :close-on-press-escape="!saving" :show-close="!saving" @close="emit('close')" data-testid="configdrive-editor">
    <p>{{ tr('可修改 meta_data、user_data（Cloud-init）與 network_data；meta_data.uuid 必須保持為目前節點。只影響下一次部署，不修改目前 OS 或 Neutron 固定 IP。此處檢查 JSON 與節點身分，不代表 Cloud-init 語法或網路設定已驗證。') }}</p>
    <el-alert type="warning" :closable="false" :title="tr('內容可能包含 SSH 金鑰或密碼；只在此編輯，不會加入一般工作日誌。')" />
    <p v-if="version" style="overflow-wrap:anywhere">{{ tr('目前版本：{id} · SHA256：{sha256}', { id: version.id, sha256: version.sha256 }) }}</p>
    <el-alert v-if="error" type="error" :title="error" :closable="false" data-testid="configdrive-error" />
    <el-input v-model="text" type="textarea" :rows="16" :disabled="loading||saving" aria-label="ConfigDrive JSON" data-testid="configdrive-text" style="margin-top:12px;font-family:monospace" />
    <template #footer>
      <el-button :disabled="saving||loading||text!==original" :loading="loading" @click="load">{{ tr('重新讀取') }}</el-button>
      <el-button :disabled="saving" @click="emit('close')">{{ tr('取消編輯') }}</el-button>
      <el-button type="primary" :disabled="!version||text===original||loading" :loading="saving" @click="save" data-testid="configdrive-save">{{ tr('儲存新版本（部署時使用）') }}</el-button>
    </template>
  </el-dialog>
</template>
