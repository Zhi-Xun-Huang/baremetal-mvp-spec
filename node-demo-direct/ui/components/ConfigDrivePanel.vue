<script setup lang="ts">
// ConfigDrive tab: the selected machine's deploy-time ConfigDrive at a glance, with a
// read-only preview of its network values. Editing reuses ConfigDriveEditor.
import {computed,ref,watch} from 'vue'
import {tr} from '../i18n'
import {demoApi} from '../client'
import {ElMessageBox} from 'element-plus'
import type {ConfigDriveVersion,DemoState} from '../../contracts/demo-api'

const props=defineProps<{version?:(ConfigDriveVersion&{editable:boolean;versions?:ConfigDriveVersion[]})|null;nodeId:string;busy:boolean;active:boolean}>()
const emit=defineEmits<{edit:[versionId?:string];activated:[state:DemoState]}>()
// Newest first; every saved version stays available, the active one is used by the next deploy.
const versions=computed(()=>[...(props.version?.versions??[])].reverse())
const switching=ref('')
const fmt=(v?:string)=>v?new Date(v).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false}):'—'
async function rename(row:ConfigDriveVersion) {
  if(switching.value||props.busy)return
  let label:string
  try {
    const answer=await ElMessageBox.prompt(tr('只修改版本名稱，內容與 SHA256 不變；最多 60 字，可留空。'),tr('重新命名 ConfigDrive 版本'),
      {confirmButtonText:tr('儲存名稱'),cancelButtonText:tr('取消'),inputValue:row.label??'',inputValidator:(v:string)=>(v??'').length<=60||tr('最多 60 字')}) as {value:string}
    label=(answer.value??'').trim()
  } catch {return}
  switching.value=row.id;error.value=''
  try {emit('activated',await demoApi.renameConfigDrive(row.id,label))}
  catch(e) {error.value=e instanceof Error?e.message:tr('改名失敗；請重新讀取狀態')}
  finally {switching.value=''}
}
async function remove(row:ConfigDriveVersion) {
  const current=props.version
  if(!current||switching.value||props.busy||row.id===current.id)return
  try {
    await ElMessageBox.confirm(tr('永久刪除版本「{name}」（SHA256 {sha}…）。刪除後無法復原；部署使用中的版本不受影響。',{name:row.label||row.id.slice(0,8),sha:row.sha256.slice(0,12)}),
      tr('刪除 ConfigDrive 版本'),{confirmButtonText:tr('刪除'),cancelButtonText:tr('取消'),type:'warning',confirmButtonClass:'el-button--danger'})
  } catch {return}
  switching.value=row.id;error.value=''
  try {emit('activated',await demoApi.deleteConfigDrive(row.id,current.id))}
  catch(e) {error.value=e instanceof Error?e.message:tr('刪除失敗；請重新讀取狀態')}
  finally {switching.value=''}
}
async function activate(row:ConfigDriveVersion) {
  const current=props.version
  if(!current||switching.value||props.busy||row.id===current.id)return
  try {
    await ElMessageBox.confirm(tr('下一次部署改用版本「{name}」。已準備的部署計畫會失效，需要重新準備；不會修改目前 OS。',{name:row.label||row.id.slice(0,8)}),
      tr('切換 ConfigDrive 版本'),{confirmButtonText:tr('切換'),cancelButtonText:tr('取消'),type:'info'})
  } catch {return}
  switching.value=row.id;error.value=''
  try {emit('activated',await demoApi.activateConfigDrive(row.id,current.id))}
  catch(e) {error.value=e instanceof Error?e.message:tr('切換失敗；請重新讀取狀態')}
  finally {switching.value=''}
}

interface NetworkView {hostname:string;ip:string;netmask:string;gateway:string;dns:string[];mac:string;loginFilled:boolean|null}
const preview=ref<NetworkView|null>(null),error=ref(''),loading=ref(false)
let epoch=0

const state=computed(()=>{
  const v=props.version
  if(!v)return {label:tr('未取得'),type:'info' as const}
  if(v.id==='unconfigured')return {label:tr('尚未建立（可自動產生預設內容）'),type:'warning' as const}
  if(v.id==='baseline')return {label:tr('沿用原始 ConfigDrive'),type:'info' as const}
  return {label:tr('已儲存版本'),type:'success' as const}
})

function summarize(text:string):NetworkView {
  const d=JSON.parse(text),net=d.network_data?.networks?.[0]??{},user=String(d.user_data??'')
  return {hostname:d.meta_data?.hostname??d.meta_data?.name??'',ip:net.ip_address??'',netmask:net.netmask??'',
    gateway:net.routes?.find((r:{network?:string})=>r.network==='0.0.0.0')?.gateway??'',
    dns:(d.network_data?.services??[]).filter((s:{type?:string})=>s.type==='dns').map((s:{address:string})=>s.address),
    mac:d.network_data?.links?.[0]?.ethernet_mac_address??'',
    loginFilled:user.includes('name: ""')?false:/^\s*-\s*name:\s*\S/m.test(user)?true:null}
}

async function load() {
  const current=++epoch;preview.value=null;error.value=''
  if(!props.active||!props.version?.editable)return
  loading.value=true
  try {
    const doc=await demoApi.readConfigDrive()
    if(current===epoch)preview.value=summarize(doc.text)
  } catch(e) {if(current===epoch)error.value=e instanceof Error?e.message:tr('無法讀取 ConfigDrive')}
  finally {if(current===epoch)loading.value=false}
}
watch(()=>[props.active,props.nodeId,props.version?.id,props.version?.sha256,props.version?.editable],()=>void load(),{immediate:true})
</script>

<template>
  <section class="panel-card" data-testid="configdrive-panel">
    <div class="panel-head">
      <strong>{{ tr('ConfigDrive（部署時寫入的 cloud-init 設定）') }}</strong>
      <el-tag :type="state.type" effect="plain" round data-testid="configdrive-state">{{ state.label }}</el-tag>
    </div>
    <p v-if="version && !['unconfigured','baseline'].includes(version.id)" class="mono" style="overflow-wrap:anywhere" data-testid="configdrive-version">
      {{ tr('版本 {id} · SHA256 {sha}',{id:version.id,sha:version.sha256}) }}<template v-if="version.savedAt"> · {{ version.savedAt }}</template>
    </p>
    <p v-if="!version?.editable" class="op-note">{{ tr('目前沒有可編輯的 ConfigDrive，請確認已選取機器並重新讀取狀態。') }}</p>
    <el-alert v-if="error" type="error" :title="error" :closable="false" />
    <el-skeleton v-if="loading" :rows="3" animated />
    <el-descriptions v-else-if="preview" :column="2" border size="small" data-testid="configdrive-preview">
      <el-descriptions-item :label="tr('Hostname')">{{ preview.hostname || '—' }}</el-descriptions-item>
      <el-descriptions-item label="MAC"><span class="mono">{{ preview.mac || '—' }}</span></el-descriptions-item>
      <el-descriptions-item label="IP"><span class="mono">{{ preview.ip || '—' }}</span></el-descriptions-item>
      <el-descriptions-item label="Netmask"><span class="mono">{{ preview.netmask || '—' }}</span></el-descriptions-item>
      <el-descriptions-item :label="tr('預設閘道')"><span class="mono">{{ preview.gateway || '—' }}</span></el-descriptions-item>
      <el-descriptions-item label="DNS"><span class="mono">{{ preview.dns.join(', ') || '—' }}</span></el-descriptions-item>
      <el-descriptions-item :label="tr('登入帳號')" :span="2">
        <el-tag v-if="preview.loginFilled===false" type="warning" effect="plain" data-testid="configdrive-login-missing">{{ tr('尚未填寫') }}</el-tag>
        <el-tag v-else-if="preview.loginFilled" type="success" effect="plain">{{ tr('已填寫') }}</el-tag>
        <span v-else>{{ tr('僅預設使用者') }}</span>
      </el-descriptions-item>
    </el-descriptions>
    <div class="configdrive-actions">
      <el-button type="primary" data-testid="configdrive-tab-edit" :disabled="busy || !version?.editable" @click="emit('edit')">
        {{ version?.id==='unconfigured' ? tr('建立 ConfigDrive（自動帶入預設值）') : tr('編輯 ConfigDrive') }}
      </el-button>
    </div>
    <template v-if="versions.length">
      <div class="panel-head" style="margin-top:16px"><strong>{{ tr('已儲存版本') }}</strong>
        <el-tag type="info" size="small" effect="plain">{{ tr('{count} 個', {count:versions.length}) }}</el-tag></div>
      <p class="op-note">{{ tr('批次部署產生的版本（名稱以 batch: 開頭）在被新的版本取代後會自動刪除；改名即可保留。') }}</p>
      <el-table :data="versions" size="small" border data-testid="configdrive-versions">
        <el-table-column :label="tr('名稱')" min-width="180">
          <template #default="{ row }">
            <span>{{ row.label || tr('（未命名）') }}</span>
            <el-tag v-if="row.id===version?.id" type="success" size="small" effect="plain" style="margin-left:6px" data-testid="configdrive-version-active">{{ tr('部署使用中') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="tr('儲存時間（UTC+8）')" width="180"><template #default="{ row }">{{ fmt(row.savedAt) }}</template></el-table-column>
        <el-table-column label="SHA256" min-width="120"><template #default="{ row }"><el-tooltip :content="row.sha256" placement="top"><span class="mono">{{ row.sha256.slice(0,12) }}…</span></el-tooltip></template></el-table-column>
        <el-table-column :label="tr('操作')" width="330" align="right">
          <template #default="{ row }">
            <el-button size="small" :disabled="busy || !version?.editable" data-testid="configdrive-version-edit" @click="emit('edit', row.id)">{{ tr('以此版本編輯') }}</el-button>
            <el-button v-if="row.id!==version?.id" size="small" type="primary" plain :loading="switching===row.id" :disabled="busy || !version?.editable || !!switching" data-testid="configdrive-version-activate" @click="activate(row)">{{ tr('改用此版本') }}</el-button>
            <el-button size="small" :disabled="busy || !version?.editable || !!switching" data-testid="configdrive-version-rename" @click="rename(row)">{{ tr('改名') }}</el-button>
            <el-button v-if="row.id!==version?.id" size="small" type="danger" plain :disabled="busy || !version?.editable || !!switching" data-testid="configdrive-version-delete" @click="remove(row)">{{ tr('刪除') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <p class="op-note">{{ tr('版本儲存後不可修改；「以此版本編輯」會另存成新版本並改為部署使用中。') }}</p>
    </template>
    <p class="op-note">{{ tr('只影響下一次部署，不修改目前 OS。金鑰與密碼雜湊只在編輯視窗中顯示，不會寫入工作日誌。') }}</p>
  </section>
</template>
<style scoped>
.configdrive-actions { margin-top: 12px; display: flex; justify-content: flex-end; }
</style>
