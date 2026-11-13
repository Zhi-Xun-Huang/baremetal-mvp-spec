<script setup lang="ts">
import {onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {tr} from '../i18n'
import {registrationApi} from '../onboarding-client'
import {demoApi} from '../client'
import type {EnrollmentIdentity} from '../../contracts/onboarding'
const props=defineProps<{pending?:boolean}>()
const emit=defineEmits<{cancel:[];saved:[]}>()
const input=ref<EnrollmentIdentity>({displayName:'',nodeName:'',bmcAddress:'',redfishSystemId:'',bootInterface:'redfish-virtual-media',mac:'',ip:'',verifyCa:true}),loaded=ref(false),username=ref(''),password=ref(''),error=ref(''),busy=ref(false)
const plan=ref<{id:string;confirmation:string;expiresAt:string}>(),sent=ref(false)
let active=true
watch(input,()=>{if(!sent.value){plan.value=undefined}},{deep:true})
onMounted(async()=>{busy.value=true;try{const r=await registrationApi.read();if(active){input.value={...r,bootInterface:r.bootInterface??'redfish-virtual-media'};loaded.value=true}}catch(e){if(active)error.value=e instanceof Error?tr(e.message):tr('讀取失敗')}finally{busy.value=false}})
onBeforeUnmount(()=>{active=false;username.value='';password.value=''})
// Same basic form rules as NodeOnboarding.vue; the server validates again.
function ipv4(value:string):boolean{
  const octets=value.split('.')
  return octets.length===4&&octets.every(part=>/^(0|[1-9]\d{0,2})$/.test(part)&&Number(part)<=255)
}
function validBmcAddress(value:string):boolean{
  try{
    const url=new URL(value)
    return url.protocol==='https:'&&ipv4(url.hostname)&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/'
  }catch{return false}
}
function normalized(value:EnrollmentIdentity):EnrollmentIdentity{
  return {...value,bmcAddress:value.bmcAddress.trim(),mac:value.mac.trim().toLowerCase(),ip:value.ip.trim()}
}
function validate(value:EnrollmentIdentity):string{
  if(!validBmcAddress(value.bmcAddress))return tr('BMC 位址請使用 HTTPS 與 IPv4 位址，不要附加帳密或其他路徑。')
  if(!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(value.mac))return tr('請填寫完整網卡 MAC，例如六組以冒號分隔的十六進位數字。')
  if(!ipv4(value.ip))return tr('請填寫此機器預定使用的 IPv4 位址。')
  return ''
}
async function prepare(){
  if(!loaded.value||busy.value)return
  const payload=normalized(input.value)
  error.value=validate(payload)
  if(error.value)return
  busy.value=true
  try{plan.value=await registrationApi.prepare(payload)}catch(e){error.value=e instanceof Error?tr(e.message):tr('準備失敗')}finally{busy.value=false}
}
async function save(){
  if(!plan.value||busy.value||sent.value)return
  if(Date.parse(plan.value.expiresAt)<=Date.now()){error.value=tr('計畫已過期，請重新準備');plan.value=undefined;return}
  if(Boolean(username.value)!==Boolean(password.value)){error.value=tr('更新帳密時請同時填寫帳號與密碼');return}
  busy.value=true;sent.value=true;error.value=''
  const credentials=password.value?{bmcUsername:username.value,bmcPassword:password.value}:undefined
  username.value='';password.value=''
  try{await registrationApi.execute(plan.value.id,plan.value.confirmation,credentials);if(active)emit('saved')}
  catch(e){
    error.value=e instanceof Error?tr(e.message):tr('更新結果待確認，請查詢原更新工作')
    try{const state=await demoApi.state();if(!state.onboardingStatus?.editPending){sent.value=false;plan.value=undefined}}catch{/* Unknown response: retain the original operation, never resend. */}
  }
  finally{if(credentials){credentials.bmcUsername='';credentials.bmcPassword=''}busy.value=false}
}
async function resolve(){busy.value=true;error.value='';try{await registrationApi.resolve();if(active)emit('saved')}catch(e){error.value=e instanceof Error?tr(e.message):tr('尚無法確認')}finally{busy.value=false}}
</script>
<template>
  <el-dialog :model-value="true" :title="tr('編輯入庫設定')" width="min(680px,94vw)" :close-on-click-modal="false" :show-close="!busy" :close-on-press-escape="!busy" @close="emit('cancel')" data-testid="registration-editor">
    <el-alert v-if="error" :title="error" type="error" :closable="false" data-testid="registration-error" />
    <p>{{ tr('以下連線欄位讀自目前 Ironic 設定；若已在 CLI 修正，核對後儲存即可同步。儲存不會自動重跑原工作。') }}</p>
    <el-form v-if="loaded" label-position="top" :disabled="busy||sent||pending" autocomplete="off" @submit.prevent>
      <el-form-item :label="tr('顯示名稱')"><el-input v-model="input.displayName" /></el-form-item>
      <p>{{ tr('Ironic 節點名稱：') }}<span class="mono">{{input.nodeName}}</span></p>
      <el-form-item :label="tr('BMC HTTPS 位址')"><el-input v-model="input.bmcAddress" placeholder="https://BMC_IP" autocomplete="off" data-testid="registration-bmc-address" /></el-form-item>
      <el-form-item :label="tr('Redfish System ID')"><el-input v-model="input.redfishSystemId" data-testid="registration-system-id" /></el-form-item>
      <el-form-item :label="tr('開機介面（boot-interface）')">
        <el-select v-model="input.bootInterface" data-testid="registration-boot-interface" :aria-label="tr('編輯開機介面')">
          <el-option :label="tr('Redfish 虛擬媒體（redfish-virtual-media）')" value="redfish-virtual-media" />
          <el-option :label="tr('iPXE 網路開機（ipxe）')" value="ipxe" />
          <el-option :label="tr('PXE 網路開機（pxe）')" value="pxe" />
        </el-select>
      </el-form-item>
      <el-form-item :label="tr('部署網卡 MAC（expected MAC）')"><el-input v-model="input.mac" autocomplete="off" data-testid="registration-mac" /></el-form-item>
      <el-form-item :label="tr('預定部署 IPv4（Neutron 固定 IP）')"><el-input v-model="input.ip" autocomplete="off" data-testid="registration-ip" /></el-form-item>
      <el-checkbox v-model="input.verifyCa">{{ tr('驗證 BMC HTTPS 憑證') }}</el-checkbox>
      <p>{{ tr('帳密留白保留原值；更換時請同時填寫。變更 BMC 位址、MAC 或部署 IP 後，原盤點與磁碟核定失效，需重新盤點並重新核定磁碟。節點名稱不在此更換。') }}</p>
      <el-form-item :label="tr('BMC 帳號')"><el-input v-model="username" autocomplete="off" /></el-form-item>
      <el-form-item :label="tr('BMC 密碼')"><el-input v-model="password" type="password" autocomplete="new-password" show-password /></el-form-item>
    </el-form>
    <div v-if="plan&&!sent"><p>{{ tr('只更新登錄設定，不開關機、不擦除。按「確認儲存」後送出。') }}</p></div>
    <template #footer>
      <el-button :disabled="busy" @click="emit('cancel')">{{ tr('關閉') }}</el-button>
      <el-button v-if="sent||pending" :disabled="busy" @click="resolve">{{ tr('查詢更新結果') }}</el-button>
      <el-button v-if="!sent&&!pending" :disabled="busy||!loaded" @click="prepare">{{ tr('準備更新') }}</el-button>
      <el-button v-if="plan&&!sent&&!pending" type="primary" :disabled="busy" @click="save">{{ tr('確認儲存') }}</el-button>
    </template>
  </el-dialog>
</template>
