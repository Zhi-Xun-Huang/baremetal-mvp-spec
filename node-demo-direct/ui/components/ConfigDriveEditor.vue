<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {tr} from '../i18n'
import {demoApi} from '../client'
import type {DemoState,ConfigDriveVersion} from '../../contracts/demo-api'
import {checkCloudConfig} from '../../server/cloudconfig.mjs'
// baseVersionId: saved version to start from (default: the active one). Saving always
// creates a new version that becomes active; the base version itself never changes.
const props=defineProps<{open:boolean;baseVersionId?:string;activeVersionId?:string}>()
const emit=defineEmits<{close:[];saved:[state:DemoState]}>()
// user_data is cloud-config YAML stored as one JSON string; it is edited as plain
// multi-line text beside the meta_data/network_data JSON and reassembled on save.
const structure=ref(''),userData=ref(''),original=ref(''),split=ref(true)
const raw=ref(''),version=ref<ConfigDriveVersion|null>(null),error=ref(''),loading=ref(false),saving=ref(false),label=ref('')
let epoch=0

function load_(text:string) {
  original.value=text;raw.value=text
  try {
    const value=JSON.parse(text)
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('not an object')
    const {user_data:ud,...rest}=value
    if(ud!==undefined&&typeof ud!=='string')throw new Error('user_data not text')
    structure.value=JSON.stringify(rest,null,2);userData.value=ud??'';split.value=true
    // Compare later edits against the same reassembled form, so key order or
    // indentation in the stored document never counts as a content change.
    original.value=assemble()
  } catch {split.value=false}  // malformed: fall back to the raw document
}
function assemble():string {
  if(!split.value)return raw.value
  let rest:unknown
  try {rest=JSON.parse(structure.value)} catch {throw new Error(tr('meta_data／network_data 不是有效 JSON；未儲存'))}
  if(!rest||typeof rest!=='object'||Array.isArray(rest))throw new Error(tr('meta_data／network_data 必須是 JSON 物件；未儲存'))
  return JSON.stringify(userData.value?{...rest,user_data:userData.value}:rest,null,2)
}
const lint=computed(()=>split.value?checkCloudConfig(userData.value):{errors:[] as string[],warnings:[] as string[]})
const fromOther=computed(()=>!!version.value&&!!props.activeVersionId&&version.value.id!==props.activeVersionId)
// Content changes create a new version; a name-only change renames the version being edited.
const contentChanged=computed(()=>{try{return assemble()!==original.value}catch{return true}})
const saved=computed(()=>!!version.value&&!['unconfigured','baseline'].includes(version.value.id))
const labelChanged=computed(()=>saved.value&&label.value.trim()!==(version.value?.label??''))
const renameOnly=computed(()=>!contentChanged.value&&labelChanged.value)
const dirty=computed(()=>contentChanged.value||labelChanged.value)

async function load() {
  const current=++epoch;loading.value=true;error.value=''
  try {
    const value=await demoApi.readConfigDrive(props.baseVersionId)
    if(current!==epoch||!props.open)return
    load_(value.text);version.value=value.version;label.value=value.version.label??''
  } catch(e) {if(current===epoch)error.value=e instanceof Error?e.message:tr('無法讀取 ConfigDrive')}
  finally {if(current===epoch)loading.value=false}
}
watch(()=>props.open,open=>{
  epoch++;structure.value='';userData.value='';raw.value='';original.value='';version.value=null;error.value='';loading.value=false;label.value=''
  if(open)void load()
},{immediate:true})
async function save() {
  if(!version.value||saving.value||loading.value)return
  saving.value=true;error.value=''
  try {
    const state=renameOnly.value
      ? await demoApi.renameConfigDrive(version.value.id,label.value.trim())
      : await demoApi.saveConfigDrive(assemble(),props.activeVersionId??version.value.id,label.value.trim()||undefined)
    emit('saved',state);emit('close')
  } catch(e) {error.value=e instanceof Error?e.message:tr('儲存失敗；請保留草稿，先核對版本，不自動重送')}
  finally {saving.value=false}
}
</script>
<template>
  <el-dialog :model-value="open" :title="tr('第 5 步 · 編輯 ConfigDrive')" width="min(900px, 94vw)" :close-on-click-modal="false" :close-on-press-escape="!saving" :show-close="!saving" @close="emit('close')" data-testid="configdrive-editor">
    <p>{{ tr('可修改 meta_data、user_data（Cloud-init）與 network_data；meta_data.uuid 必須保持為目前節點。只影響下一次部署，不修改目前 OS 或 Neutron 固定 IP。此處檢查 JSON 與節點身分，不代表 Cloud-init 語法或網路設定已驗證。') }}</p>
    <el-alert type="warning" :closable="false" :title="tr('內容可能包含 SSH 金鑰或密碼；只在此編輯，不會加入一般工作日誌。')" />
    <el-alert v-if="version?.id==='unconfigured'" type="info" :closable="false" data-testid="configdrive-generated" :title="tr('已依入庫資料自動產生預設內容：hostname、IP、MAC、閘道與 DNS 已填好；請在 user_data 填寫登入帳號（name）與公鑰或密碼雜湊後儲存。')" style="margin-top:8px" />
    <p v-if="version" style="overflow-wrap:anywhere">{{ tr(fromOther?'編輯基礎：{id} · SHA256：{sha256}':'目前版本：{id} · SHA256：{sha256}', { id: version.label ? version.label + '（' + version.id.slice(0,8) + '）' : version.id, sha256: version.sha256 }) }}</p>
    <el-input v-model="label" maxlength="60" show-word-limit :disabled="loading||saving" :placeholder="tr('新版本名稱（選填），例如：daniel 帳號＋金鑰')" :aria-label="tr('ConfigDrive 版本名稱')" data-testid="configdrive-label" style="margin-top:4px" />
    <el-alert v-if="error" type="error" :title="error" :closable="false" data-testid="configdrive-error" />
    <template v-if="split">
      <p class="configdrive-label">{{ tr('meta_data／network_data（JSON）') }}</p>
      <el-input v-model="structure" type="textarea" :rows="12" :disabled="loading||saving" aria-label="ConfigDrive meta_data network_data JSON" data-testid="configdrive-structure" class="configdrive-code" />
      <p class="configdrive-label">{{ tr('user_data（cloud-config，直接以多行 YAML 編輯）') }}</p>
      <el-input v-model="userData" type="textarea" :rows="14" :disabled="loading||saving" aria-label="ConfigDrive user_data" data-testid="configdrive-userdata" class="configdrive-code" />
      <el-alert v-for="m in lint.errors" :key="'e'+m" type="error" :closable="false" :title="m" data-testid="configdrive-userdata-error" style="margin-top:6px" />
      <el-alert v-for="m in lint.warnings" :key="'w'+m" type="warning" :closable="false" :title="m" data-testid="configdrive-userdata-warning" style="margin-top:6px" />
      <p class="op-note">{{ tr('密碼雜湊可用 openssl passwd -6 產生（輸出以 $6$ 開頭），不要填明碼。') }}</p>
    </template>
    <el-input v-else v-model="raw" type="textarea" :rows="16" :disabled="loading||saving" aria-label="ConfigDrive JSON" data-testid="configdrive-text" class="configdrive-code" style="margin-top:12px" />
    <template #footer>
      <el-button :disabled="saving||loading||dirty" :loading="loading" @click="load">{{ tr('重新讀取') }}</el-button>
      <el-button :disabled="saving" @click="emit('close')">{{ tr('取消編輯') }}</el-button>
      <el-button type="primary" :disabled="!version||!dirty||loading||lint.errors.length>0" :loading="saving" @click="save" data-testid="configdrive-save">{{ renameOnly ? tr('只儲存名稱（內容不變）') : tr('儲存新版本（部署時使用）') }}</el-button>
    </template>
  </el-dialog>
</template>
<style scoped>
.configdrive-label { margin: 12px 0 4px; font-weight: 600; }
.configdrive-code :deep(textarea) { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
</style>
