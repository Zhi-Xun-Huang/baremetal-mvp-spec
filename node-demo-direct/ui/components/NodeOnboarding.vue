<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { onboardingApi } from '../onboarding-client'
import { demoApi, type DeploySubnetSummary } from '../client'
import { findSubnetForIp, formatSubnetPoolsText, isIpv4InCidr, normalizePoolList } from '../deploy-subnet-utils'
import type { EnrollmentIdentity, EnrollmentInput, EnrollmentPlan, EnrollmentResult } from '../../contracts/onboarding'

const props = defineProps<{ busy: boolean; insecureLan: boolean }>()
const emit = defineEmits<{ registered: [nodeId: string]; cancel: [] }>()

const input = reactive<EnrollmentInput>({
  displayName: '', nodeName: '', bmcAddress: '', bmcUsername: '', bmcPassword: '',
  redfishSystemId: '/redfish/v1/Systems/system', bootInterface: 'ipxe', mac: '', ip: '', subnetId: '', verifyCa: true,
})
const availableSubnets = ref<DeploySubnetSummary[]>([])
const plan = ref<EnrollmentPlan | null>(null)
const result = ref<EnrollmentResult | null>(null)
const consent = ref(false)
const error = ref('')
const preparing = ref(false)
const executing = ref(false)
const resolving = ref(false)
const executionSent = ref(false)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
let revision = 0
let active = true

const working = computed(() => props.busy || preparing.value || executing.value || resolving.value)
const locked = computed(() => working.value || props.insecureLan || executionSent.value)
const selectedSubnet = computed<DeploySubnetSummary | null>(() =>
  availableSubnets.value.find(s => s.id === input.subnetId) ?? availableSubnets.value[0] ?? null,
)
const identity = computed<EnrollmentIdentity>(() => ({
  displayName: input.displayName.trim(), nodeName: input.nodeName.trim(),
  bmcAddress: input.bmcAddress.trim(), redfishSystemId: input.redfishSystemId.trim(),
  bootInterface: 'ipxe',
  mac: input.mac.trim().toLowerCase(), ip: input.ip.trim(),
  ...(input.subnetId?.trim() ? { subnetId: input.subnetId.trim() } : {}),
  verifyCa: input.verifyCa,
}))
const expired = computed(() => !plan.value || !Number.isFinite(Date.parse(plan.value.expiresAt)) || Date.parse(plan.value.expiresAt) <= now.value)

function setSkipCa(value: unknown) { input.verifyCa = value !== true }

function ipv4(value: string): boolean {
  const octets = value.split('.')
  return octets.length === 4 && octets.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

function validBmcAddress(value: string): boolean {
  try {
    const url = new URL(value)
    // Basic form validation only. The server validates destination and identity again.
    return url.protocol === 'https:' && ipv4(url.hostname) && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname === '/'
  } catch { return false }
}

function validate(): string {
  if (!identity.value.displayName || !identity.value.nodeName) return tr('請填寫顯示名稱及 Ironic 節點名稱。')
  if (!validBmcAddress(identity.value.bmcAddress)) return tr('BMC 位址請使用 HTTPS 與 IPv4 位址，不要附加帳密或其他路徑。')
  if (!input.bmcUsername.trim() || !input.bmcPassword) return tr('請填寫 BMC 帳號與密碼。')
  if (!/^\/redfish\/v1\/Systems\/[A-Za-z0-9._~-]+\/?$/.test(identity.value.redfishSystemId)) return tr('請填寫 Redfish 系統路徑，例如 /redfish/v1/Systems/system。')
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(identity.value.mac)) return tr('請填寫完整網卡 MAC，例如六組以冒號分隔的十六進位數字。')
  if (!ipv4(identity.value.ip)) return tr('請填寫此機器預定使用的 IPv4 位址。')
  if (selectedSubnet.value?.cidr && !isIpv4InCidr(identity.value.ip, selectedSubnet.value.cidr)) return tr('預定部署 IP 不在所選部署子網 CIDR 內。')
  return ''
}

watch(identity, () => {
  revision++
  if (executionSent.value) return
  plan.value = null
  consent.value = false
  error.value = ''
}, { deep: true })

async function prepare() {
  if (locked.value) return
  error.value = validate()
  if (error.value) return
  const preparedRevision = revision
  const preparedIdentity = { ...identity.value }
  plan.value = null
  consent.value = false
  preparing.value = true
  try {
    // Credentials stay in component memory until the operator confirms execution.
    const value = await onboardingApi.prepare(preparedIdentity)
    if (active && preparedRevision === revision) plan.value = value
  } catch (cause) {
    if (active && preparedRevision === revision) error.value = cause instanceof Error ? tr(cause.message) : tr('無法準備入庫計畫；尚未送出建立工作。請確認欄位與連線後重新準備。')
  } finally { if (active) preparing.value = false }
}

function recordResult(value: EnrollmentResult) {
  result.value = value
  if (value.status === 'registered' && value.nodeId) emit('registered', value.nodeId)
}

async function execute() {
  const frozenPlan = plan.value
  if (locked.value || !frozenPlan || expired.value || !consent.value) return
  error.value = validate()
  if (error.value) return
  executionSent.value = true
  executing.value = true
  const payload: EnrollmentInput = { ...identity.value, bmcUsername: input.bmcUsername.trim(), bmcPassword: input.bmcPassword }
  input.bmcPassword = ''
  try {
    const value = await onboardingApi.execute(frozenPlan.id, payload, frozenPlan.confirmation)
    if (active) recordResult(value)
  } catch {
    if (active) result.value = {
      status: 'unknown', operationId: frozenPlan.id,
      reason: tr('尚未確認本次入庫結果。請查詢本次工作，不要重新送出建立要求。'),
    }
  } finally {
    input.bmcPassword = ''
    payload.bmcPassword = ''
    if (active) executing.value = false
  }
}

async function resolve() {
  if (working.value || props.insecureLan || result.value?.status !== 'unknown') return
  resolving.value = true
  error.value = ''
  try {
    const value = await onboardingApi.resolve(result.value.operationId)
    if (active) recordResult(value)
  } catch {
    if (active) error.value = tr('目前無法查詢本次入庫結果；原工作紀錄仍保留，沒有重新送出建立要求。')
  } finally { if (active) resolving.value = false }
}

function fmtTime(value: string): string {
  const tag = locale.value === 'en' ? 'en-US' : 'zh-TW'
  return new Date(value).toLocaleString(tag, { timeZone: 'Asia/Taipei', hour12: false })
}

function close() {
  if (working.value) return
  input.bmcPassword = ''
  input.bmcUsername = ''
  emit('cancel')
}

watch(() => input.ip, val => {
  if (availableSubnets.value.length > 1 && val) {
    const matched = findSubnetForIp(val, availableSubnets.value)
    if (matched && matched.id !== input.subnetId) {
      input.subnetId = matched.id
    }
  }
})

onMounted(async () => {
  timer = setInterval(() => { now.value = Date.now() }, 1000)
  try {
    const res = await demoApi.deploySubnet()
    if (!active || !res || typeof res !== 'object') return
    const list: DeploySubnetSummary[] = Array.isArray(res.subnets) && res.subnets.length
      ? res.subnets
      : res.subnet
        ? [{
            ...res.subnet,
            netmask: res.configDrive?.netmask ?? '',
            allocationPools: normalizePoolList(res.subnet.allocationPools),
            usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
            machineCount: res.machines?.length ?? 0,
            portCount: res.ports?.length ?? 0,
            isPrimary: true,
            deletable: false,
            deleteBlockReason: null,
          }]
        : []
    availableSubnets.value = list
    if (!input.subnetId && list.length) {
      input.subnetId = res.primarySubnetId || list[0]!.id
    }
  } catch {
    // Graceful fallback when deploy-subnet endpoint is unavailable.
  }
})
onBeforeUnmount(() => {
  active = false
  revision++
  input.bmcPassword = ''
  input.bmcUsername = ''
  if (timer) clearInterval(timer)
})
</script>

<template>
  <el-dialog
    :model-value="true"
    :title="tr('新增機器入庫')"
    width="min(860px, 94vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!working"
    :show-close="!working"
    data-testid="onboarding-form"
    @close="close"
  >
    <el-alert
      v-if="insecureLan"
      type="warning"
      :closable="false"
      :title="tr('請在執行 Demo 的電腦，以 localhost 開啟入庫表單。')"
      :description="tr('目前 LAN 使用 HTTP，不能安全傳送 BMC 帳密，因此暫停入庫。其他 LAN 畫面仍可照常瀏覽。')"
      data-testid="onboarding-insecure-lan"
    />
    <p>{{ tr('建立 Ironic 節點與網卡紀錄，完成後再由你啟動盤點。不會自動開機、擦除磁碟或部署系統。') }}</p>
    <el-alert v-if="error" type="error" :closable="false" :title="error" data-testid="enrollment-error" />

    <el-form label-position="top" :disabled="locked" autocomplete="off" @submit.prevent>
      <div class="onboarding-grid">
        <el-form-item :label="tr('顯示名稱')" required>
          <el-input v-model="input.displayName" maxlength="80" autocomplete="off" data-testid="display-name" />
        </el-form-item>
        <el-form-item :label="tr('Ironic 節點名稱')" required>
          <el-input v-model="input.nodeName" maxlength="80" autocomplete="off" data-testid="ironic-name" />
          <div class="field-help">{{ tr('若舊紀錄已使用同名，可使用不同的 Ironic 名稱；平台仍以顯示名稱呈現。') }}</div>
        </el-form-item>
        <el-form-item :label="tr('BMC HTTPS 位址')" required>
          <el-input v-model="input.bmcAddress" placeholder="https://BMC_IP" autocomplete="off" data-testid="bmc-address" />
        </el-form-item>
        <el-form-item :label="tr('Redfish 系統路徑')" required>
          <el-input v-model="input.redfishSystemId" autocomplete="off" data-testid="redfish-system-id" />
        </el-form-item>
        <el-form-item :label="tr('開機方式')">
          <span class="mono" data-testid="enrollment-boot-interface">{{ tr('iPXE 網路開機（ipxe）') }}</span>
          <div class="field-help">{{ tr('開機方式固定為 iPXE；仍需在確認入庫後手動啟動盤點。') }}</div>
        </el-form-item>
        <el-form-item :label="tr('BMC 帳號')" required>
          <el-input v-model="input.bmcUsername" autocomplete="off" data-testid="bmc-user" />
        </el-form-item>
        <el-form-item :label="tr('BMC 密碼')" required>
          <el-input v-model="input.bmcPassword" type="password" autocomplete="new-password" data-testid="bmc-password" />
        </el-form-item>
        <el-form-item :label="tr('部署網卡 MAC')" required>
          <el-input v-model="input.mac" autocomplete="off" data-testid="enrollment-mac" />
        </el-form-item>
        <el-form-item v-if="availableSubnets.length" :label="tr('部署子網')">
          <el-select v-model="input.subnetId" style="width: 100%" data-testid="enrollment-subnet">
            <el-option
              v-for="sub in availableSubnets"
              :key="sub.id"
              :value="sub.id"
              :label="`${sub.name} (${sub.cidr})`"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="tr('預定部署 IPv4')" required>
          <el-input v-model="input.ip" autocomplete="off" data-testid="enrollment-ip" />
          <div v-if="selectedSubnet" class="field-help mono" data-testid="enrollment-subnet-hint">
            {{ tr('子網 CIDR：{cidr} · 分配範圍：{pools}', {
              cidr: selectedSubnet.cidr,
              pools: formatSubnetPoolsText(selectedSubnet.allocationPools),
            }) }}
          </div>
        </el-form-item>
      </div>
      <el-checkbox :model-value="!input.verifyCa" @update:model-value="setSkipCa" data-testid="enrollment-skip-ca">{{ tr('此 BMC 使用自簽憑證，略過 CA 驗證') }}</el-checkbox>
      <p class="field-help">{{ tr('預設驗證 BMC 憑證。帳密只於本次確認入庫時送出，不會放入預覽計畫或瀏覽器儲存空間。') }}</p>
      <el-button type="primary" :disabled="locked" :loading="preparing" data-testid="enrollment-prepare" @click="prepare">{{ tr('準備入庫計畫') }}</el-button>
    </el-form>

    <section v-if="plan && !result" class="enrollment-plan" data-testid="enrollment-plan">
      <h3>{{ tr('確認入庫內容') }}</h3>
      <p>{{ plan.displayName }} · Ironic：{{ plan.nodeName }}</p>
      <p class="mono">{{ tr('節點 UUID：{uuid}', { uuid: plan.nodeUuid }) }}</p>
      <ul><li v-for="(item, index) in plan.summary" :key="index">{{ item }}</li></ul>
      <p>{{ tr('計畫到期：{time}（UTC+8）', { time: fmtTime(plan.expiresAt) }) }}</p>
      <el-alert v-if="expired" type="warning" :closable="false" :title="tr('計畫已到期；請重新準備，尚未送出入庫工作。')" />
      <el-checkbox v-model="consent" :disabled="working || expired || insecureLan || executionSent" class="enrollment-consent" data-testid="enrollment-consent">{{ tr('只建立 Ironic 節點與網卡，不會開機或擦除') }}</el-checkbox>
      <el-button type="primary" :loading="executing" :disabled="working || expired || insecureLan || executionSent || !consent" data-testid="enrollment-execute" @click="execute">{{ tr('確認入庫') }}</el-button>
    </section>

    <section v-if="result" class="enrollment-plan" data-testid="enrollment-result">
      <el-alert
        :type="result.status === 'registered' ? 'success' : result.status === 'unknown' ? 'warning' : 'error'"
        :closable="false"
        :title="result.status === 'registered' ? tr('入庫完成') : result.status === 'unknown' ? tr('本次入庫結果尚未確認') : tr('本次入庫未完成')"
        :description="result.reason ? tr(result.reason) : undefined"
      />
      <p class="mono">{{ tr('工作 ID：{id}', { id: result.operationId }) }}</p>
      <p v-if="result.status === 'unknown'">{{ tr('保留本次工作，不會重新建立節點。請先查詢結果，勿另開入庫工作重送。') }}</p>
      <el-button v-if="result.status === 'unknown'" :loading="resolving" :disabled="working || insecureLan" data-testid="enrollment-resolve" @click="resolve">{{ tr('查詢本次入庫結果') }}</el-button>
    </section>

    <template #footer>
      <el-button :disabled="working" @click="close">{{ executionSent ? tr('關閉（保留本次紀錄）') : tr('取消') }}</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.onboarding-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 20px; }
.field-help { color: var(--el-text-color-secondary); font-size: 12px; line-height: 1.6; margin: 5px 0 12px; }
.enrollment-plan { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.enrollment-plan h3 { margin: 0 0 12px; }
.enrollment-plan p, .enrollment-plan li { line-height: 1.7; overflow-wrap: anywhere; }
.enrollment-consent { display: block; height: auto; white-space: normal; margin: 14px 0; }
.mono { font-family: monospace; overflow-wrap: anywhere; }
@media (max-width: 600px) { .onboarding-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
