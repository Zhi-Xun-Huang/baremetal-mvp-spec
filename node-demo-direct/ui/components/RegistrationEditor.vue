<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {tr} from '../i18n'
import {registrationApi} from '../onboarding-client'
import {demoApi, type DeploySubnetSummary} from '../client'
import {findSubnetForIp, formatSubnetPoolsText, isIpv4InCidr, normalizePoolList} from '../deploy-subnet-utils'
import type {EnrollmentIdentity} from '../../contracts/onboarding'
const props=defineProps<{pending?:boolean}>()
const emit=defineEmits<{cancel:[];saved:[]}>()
const input=ref<EnrollmentIdentity>({displayName:'',nodeName:'',bmcAddress:'',redfishSystemId:'',bootInterface:'ipxe',mac:'',ip:'',verifyCa:true}),loaded=ref(false),username=ref(''),password=ref(''),error=ref(''),busy=ref(false)
const availableSubnets=ref<DeploySubnetSummary[]>([])
const currentBoot=ref('ipxe')
const plan=ref<{id:string;confirmation:string;expiresAt:string}>(),sent=ref(false)
let active=true
const selectedSubnet=computed<DeploySubnetSummary|null>(()=>availableSubnets.value.find(s=>s.id===input.value.subnetId)??availableSubnets.value[0]??null)
watch(input,()=>{if(!sent.value){plan.value=undefined}},{deep:true})
watch(()=>input.value.ip,val=>{
  if(availableSubnets.value.length>1&&val){
    const matched=findSubnetForIp(val,availableSubnets.value)
    if(matched&&matched.id!==input.value.subnetId)input.value.subnetId=matched.id
  }
})
onMounted(async()=>{
  busy.value=true
  try{
    const [r,subRes]=await Promise.all([
      registrationApi.read(),
      demoApi.deploySubnet().catch(()=>null),
    ])
    if(!active)return
    if(subRes&&typeof subRes==='object'){
      const list=Array.isArray(subRes.subnets)&&subRes.subnets.length
        ?subRes.subnets
        :subRes.subnet
          ?[{...subRes.subnet,netmask:subRes.configDrive?.netmask??'',allocationPools:normalizePoolList(subRes.subnet.allocationPools),usage:subRes.usage??{poolSize:0,used:0,free:0},machineCount:subRes.machines?.length??0,portCount:subRes.ports?.length??0,isPrimary:true,deletable:false,deleteBlockReason:null}]
          :[]
      availableSubnets.value=list
    }
    currentBoot.value=r.bootInterface??'redfish-virtual-media'
    const fallbackSubnet=r.subnetId||subRes?.primarySubnetId||availableSubnets.value[0]?.id||undefined
    input.value={...r,bootInterface:'ipxe',...(fallbackSubnet?{subnetId:fallbackSubnet}:{})}
    loaded.value=true
  }catch(e){if(active)error.value=e instanceof Error?tr(e.message):tr('讀取失敗')}finally{busy.value=false}
})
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
  const trimmedSubnet=value.subnetId?.trim()
  const base:EnrollmentIdentity={...value,bmcAddress:value.bmcAddress.trim(),mac:value.mac.trim().toLowerCase(),ip:value.ip.trim()}
  if(trimmedSubnet)base.subnetId=trimmedSubnet
  else delete base.subnetId
  return base
}
function validate(value:EnrollmentIdentity):string{
  if(!validBmcAddress(value.bmcAddress))return tr('BMC 位址請使用 HTTPS 與 IPv4 位址，不要附加帳密或其他路徑。')
  if(!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(value.mac))return tr('請填寫完整網卡 MAC，例如六組以冒號分隔的十六進位數字。')
  if(!ipv4(value.ip))return tr('請填寫此機器預定使用的 IPv4 位址。')
  if(selectedSubnet.value?.cidr&&!isIpv4InCidr(value.ip,selectedSubnet.value.cidr))return tr('預定部署 IP 不在所選部署子網 CIDR 內。')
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
      <el-form-item :label="tr('開機方式')">
        <span class="mono" data-testid="registration-boot-interface">{{ tr('iPXE 網路開機（ipxe）') }}</span>
        <div v-if="currentBoot!=='ipxe'" class="field-help" data-testid="registration-boot-legacy">{{ tr('目前 Ironic 設定為 ')+currentBoot+tr('；儲存時會改為固定的 iPXE。') }}</div>
      </el-form-item>
      <el-form-item :label="tr('部署網卡 MAC（expected MAC）')"><el-input v-model="input.mac" autocomplete="off" data-testid="registration-mac" /></el-form-item>
      <el-form-item v-if="availableSubnets.length" :label="tr('部署子網')">
        <el-select v-model="input.subnetId" style="width: 100%" data-testid="registration-subnet">
          <el-option
            v-for="sub in availableSubnets"
            :key="sub.id"
            :value="sub.id"
            :label="`${sub.name} (${sub.cidr})`"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="tr('預定部署 IPv4（Neutron 固定 IP）')">
        <el-input v-model="input.ip" autocomplete="off" data-testid="registration-ip" />
        <div v-if="selectedSubnet" class="field-help mono" data-testid="registration-subnet-hint">
          {{ tr('子網 CIDR：{cidr} · 分配範圍：{pools}', {
            cidr: selectedSubnet.cidr,
            pools: formatSubnetPoolsText(selectedSubnet.allocationPools),
          }) }}
        </div>
      </el-form-item>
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
