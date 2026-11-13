<script setup lang="ts">
// Images tab: approved OS images from the live Glance catalog, and the IPA baseline
// the selected machine is expected to boot versus what Ironic reports.
import {computed} from 'vue'
import {tr} from '../i18n'
import type {ImageCatalog,DemoState} from '../../contracts/demo-api'

const props=defineProps<{catalog?:ImageCatalog|null;ipa?:DemoState['ipa'];loading:boolean;busy:boolean}>()
const emit=defineEmits<{refresh:[]}>()

const images=computed(()=>props.catalog?.images??[])
const gib=(bytes:number)=>bytes>0?(bytes/1024**3).toFixed(1)+' GiB':'—'
const short=(value:string|null|undefined)=>value?value.slice(0,12)+'…':'—'
const ipaRows=computed(()=>{
  const i=props.ipa
  if(!i)return []
  return [
    {role:tr('Deploy kernel'),expected:i.expectedKernel,actual:i.kernel??null},
    {role:tr('Deploy ramdisk（IPA）'),expected:i.expectedRamdisk,actual:i.ramdisk??null},
  ].map(r=>({...r,match:r.actual==null?null:r.actual===r.expected}))
})
</script>

<template>
  <section class="panel-card" data-testid="image-panel">
    <div class="panel-head">
      <strong>{{ tr('核准 OS 映像') }}</strong>
      <el-button size="small" data-testid="image-refresh" :loading="loading" :disabled="busy" @click="emit('refresh')">{{ tr('重新讀取映像') }}</el-button>
    </div>
    <p v-if="catalog?.checkedAt" class="op-note">{{ tr('讀取時間：{time}',{time:catalog.checkedAt}) }}</p>
    <el-alert v-if="catalog?.error" type="error" :title="catalog.error" :closable="false" />
    <p v-if="catalog?.notice" class="op-note">{{ catalog.notice }}</p>
    <el-table :data="images" size="small" border data-testid="image-table" :empty-text="tr('沒有可部署的核准映像')">
      <el-table-column prop="name" :label="tr('名稱')" min-width="220" />
      <el-table-column :label="tr('發行版')" width="150"><template #default="{ row }">{{ row.distro }} {{ row.variant }}</template></el-table-column>
      <el-table-column prop="architecture" :label="tr('架構')" width="90" />
      <el-table-column :label="tr('大小／最小磁碟')" width="150"><template #default="{ row }">{{ gib(row.virtualSizeBytes) }} / {{ row.minDiskGiB }} GiB</template></el-table-column>
      <el-table-column :label="tr('OS RAID1')" width="110">
        <template #default="{ row }">
          <el-tooltip v-if="row.raidImageReady===false" :content="row.raidImageReason||tr('不支援')" placement="top"><el-tag type="info" effect="plain">{{ tr('不支援') }}</el-tag></el-tooltip>
          <el-tag v-else-if="row.raidImageReady" type="success" effect="plain">{{ tr('可用') }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column label="SHA512" min-width="140"><template #default="{ row }"><el-tooltip :content="row.sha512" placement="top"><span class="mono">{{ short(row.sha512) }}</span></el-tooltip></template></el-table-column>
      <el-table-column prop="approvalSource" :label="tr('核准來源')" min-width="140" />
    </el-table>
  </section>

  <section class="panel-card" data-testid="ipa-panel">
    <div class="panel-head"><strong>{{ tr('IPA 開機映像（盤點、擦除、部署時使用）') }}</strong></div>
    <el-table :data="ipaRows" size="small" border :empty-text="tr('未取得 IPA 設定')">
      <el-table-column prop="role" :label="tr('項目')" width="180" />
      <el-table-column :label="tr('服務基準')" min-width="200"><template #default="{ row }"><span class="mono">{{ row.expected }}</span></template></el-table-column>
      <el-table-column :label="tr('節點目前設定')" min-width="200"><template #default="{ row }"><span class="mono">{{ row.actual ?? tr('未設定') }}</span></template></el-table-column>
      <el-table-column :label="tr('狀態')" width="130">
        <template #default="{ row }">
          <el-tag v-if="row.match" type="success" effect="plain">{{ tr('一致') }}</el-tag>
          <el-tag v-else-if="row.match===false" type="warning" effect="plain" data-testid="ipa-pending-update">{{ tr('下次工作更新') }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
    </el-table>
    <p class="op-note">{{ tr('節點的 IPA 只在你確認的下一個工作中更新到服務基準，不會自動改寫。') }}</p>
  </section>
</template>
