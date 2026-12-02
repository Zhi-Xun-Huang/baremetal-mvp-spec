<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { locale, tr } from '../i18n'
import OpenStackEndpointCard from './OpenStackEndpointCard.vue'
import {
  demoApi,
  DeploySubnetApiError,
  type DeploySubnetConfigDriveSource,
  type DeploySubnetCreateRequest,
  type DeploySubnetCreateResult,
  type DeploySubnetMachine,
  type DeploySubnetPool,
  type DeploySubnetOutsideRangeRow,
  type DeploySubnetPoolIssue,
  type DeploySubnetPoolsPreviewResponse,
  type DeploySubnetPoolsRequest,
  type DeploySubnetSystemIps,
  type DeploySubnetPort,
  type DeploySubnetResponse,
  type DeploySubnetSummary,
  type DeploySubnetUsage,
} from '../client'
import {
  arraysEqual,
  compareIps,
  hasDigestMismatchIssue,
  isDigestMismatchText,
  normalizePoolList,
  normalizePreviewSnapshot,
  parseIpv4,
  validateCreateSubnetDrafts,
  validateDnsDrafts,
  validateGatewayDraft,
  validatePoolDrafts,
  validateSubnetNameDraft,
} from '../deploy-subnet-utils'

const MAX_DNS_SERVERS = 3

const props = defineProps<{
  active?: boolean
  busy?: boolean
}>()

// T188 system-port pinning types (backend may land them in contracts later;
// defined locally per the T188 interface spec so this component is self-contained).
export interface SystemPortView {
  role: 'dhcp' | 'metadata'
  portId: string
  ip: string | null
  expectedIp: string
  pinned: boolean
}

export type SystemIpsView = DeploySubnetSystemIps

export interface DeploySubnetPinRequest {
  subnetId: string
  expectedPoolsDigest: string
  confirmed: true
}

export interface DeploySubnetPinPreviewResponse {
  ok: boolean
  errors: DeploySubnetPoolIssue[]
  warnings: DeploySubnetPoolIssue[]
  before: DeploySubnetPoolsPreviewResponse['before']
  after: DeploySubnetPoolsPreviewResponse['after']
  afterOperatorPools?: DeploySubnetPool[]
  systemIps?: SystemIpsView | null
  usage: DeploySubnetUsage
}

export type DeploySubnetPinResponse = DeploySubnetPinPreviewResponse

const data = ref<DeploySubnetResponse | null>(null)
const selectedSubnetId = ref('')
const loading = ref(false)
const loadError = ref('')
let loadSeq = 0

async function loadSubnet(targetSubnetId?: string) {
  const seq = ++loadSeq
  const requestedId = typeof targetSubnetId === 'string'
    ? targetSubnetId.trim()
    : selectedSubnetId.value.trim()
  loading.value = true
  loadError.value = ''
  try {
    const res = await demoApi.deploySubnet(requestedId || undefined)
    if (seq !== loadSeq) return
    if (!res || typeof res !== 'object' || !res.subnet || !res.usage) {
      throw new Error('無法讀取部署網路狀態，請稍後重試。')
    }
    const rawCd = res.configDrive
    const configDrive = rawCd && typeof rawCd === 'object'
      ? {
          gateway: typeof rawCd.gateway === 'string' && rawCd.gateway.trim() ? rawCd.gateway.trim() : null,
          dns: Array.isArray(rawCd.dns) ? rawCd.dns.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean) : [],
          netmask: typeof rawCd.netmask === 'string' && rawCd.netmask.trim() ? rawCd.netmask.trim() : null,
          source: (rawCd.source === 'database' ? 'database' : 'environment') as DeploySubnetConfigDriveSource,
        }
      : null
    const normalizedSubnets = Array.isArray(res.subnets)
      ? res.subnets.map(sub => ({
          ...sub,
          dnsNameservers: Array.isArray(sub.dnsNameservers) ? sub.dnsNameservers : [],
          allocationPools: normalizePoolList(sub.allocationPools),
          usage: {
            poolSize: Number(sub.usage?.poolSize ?? 0),
            used: Number(sub.usage?.used ?? 0),
            free: Number(sub.usage?.free ?? 0),
          },
          machineCount: Number(sub.machineCount ?? 0),
          portCount: Number(sub.portCount ?? 0),
          isPrimary: sub.isPrimary === true,
          deletable: sub.deletable === true,
          deleteBlockReason: sub.deleteBlockReason ?? null,
        }))
      : undefined
    data.value = {
      primarySubnetId: res.primarySubnetId,
      subnets: normalizedSubnets,
      subnet: {
        ...res.subnet,
        dnsNameservers: Array.isArray(res.subnet.dnsNameservers) ? res.subnet.dnsNameservers : [],
        allocationPools: normalizePoolList(res.subnet.allocationPools),
      },
      poolsDigest: String(res.poolsDigest ?? ''),
      usage: {
        poolSize: Number(res.usage.poolSize ?? 0),
        used: Number(res.usage.used ?? 0),
        free: Number(res.usage.free ?? 0),
      },
      ports: Array.isArray(res.ports) ? res.ports : [],
      machines: Array.isArray(res.machines) ? res.machines : [],
      configDrive,
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
    }
    selectedSubnetId.value = res.subnet.id
  } catch (err) {
    if (seq === loadSeq) {
      loadError.value = err instanceof Error ? tr(err.message) : tr('無法讀取部署網路狀態，請稍後重試。')
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const hasMultiSubnetPayload = computed(() =>
  Boolean(data.value?.subnets && data.value.subnets.length > 0),
)

/* ---------- System ports (DHCP / metadata) — T188 ---------- */
// The backend's read view carries operatorPools, systemPorts and systemPinned.
// Until it lands, missing fields degrade gracefully: the section hides and the
// pools editor keeps using allocationPools.
const rawSubnetView = computed<Record<string, unknown> | null>(() => {
  const s = data.value?.subnet as unknown
  return s && typeof s === 'object' ? (s as Record<string, unknown>) : null
})

function normalizeSystemPorts(value: unknown): SystemPortView[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(row => {
    if (!row || typeof row !== 'object') return []
    const obj = row as Record<string, unknown>
    const role = obj.role === 'metadata' ? 'metadata' : obj.role === 'dhcp' ? 'dhcp' : null
    if (!role) return []
    return [{
      role,
      portId: typeof obj.portId === 'string' ? obj.portId : '',
      ip: typeof obj.ip === 'string' && obj.ip ? obj.ip : null,
      expectedIp: typeof obj.expectedIp === 'string' ? obj.expectedIp : '',
      pinned: obj.pinned === true,
    }]
  })
}

const systemPorts = computed<SystemPortView[]>(() => normalizeSystemPorts(rawSubnetView.value?.systemPorts))

// T196: the controller VIP (current auth_url host). IPv4 only; hostname is
// reported as-is and the pool guard skips it server-side.
const controllerVip = computed<string | null>(() => {
  const raw = rawSubnetView.value?.controllerVip
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
})

const systemPinned = computed<boolean>(() => rawSubnetView.value?.systemPinned === true)

const operatorPools = computed<DeploySubnetPool[]>(() => {
  const raw = rawSubnetView.value?.operatorPools
  const list = normalizePoolList(raw)
  return list.length ? list : normalizePoolList(data.value?.subnet.allocationPools)
})

function systemPortRoleLabel(role: SystemPortView['role']): string {
  return role === 'dhcp' ? tr('DHCP') : tr('metadata')
}

function systemPortStatusText(port: SystemPortView): string {
  if (port.pinned) return tr('已固定')
  if (!port.ip) return tr('未固定')
  return tr('未固定（位置不符）')
}

// Front-end hint of the two reserved addresses for the current operator input.
// Server preview remains the source of truth; this only drives the live hint.
function lastSegmentReserved(pools: DeploySubnetPool[]): { dhcp: string | null; metadata: string | null } {
  const valid = pools.filter(p => parseIpv4(p.start) !== null && parseIpv4(p.end) !== null
    && (parseIpv4(p.end)! >= parseIpv4(p.start)!))
  if (!valid.length) return { dhcp: null, metadata: null }
  const highest = valid.reduce((a, b) => (parseIpv4(b.start)! > parseIpv4(a.start)! ? b : a))
  const end = parseIpv4(highest.end)!
  const start = parseIpv4(highest.start)!
  if (end - start + 1 < 3) return { dhcp: null, metadata: null }
  const step = (n: number) => {
    // IPv4 only for the hint; non-IPv4 drafts are blocked by validation anyway.
    const parts = highest.end.split('.').map(Number)
    parts[3] = parts[3]! + n
    return parts.join('.')
  }
  return { dhcp: step(-1), metadata: highest.end }
}

// Reserved-address hint for the pools editor (operator ranges). Empty rows or
// rows failing IP validation yield nulls; the hint simply hides.
const draftReserved = computed(() => lastSegmentReserved(
  draftPools.value.map(row => ({ start: row.start.trim(), end: row.end.trim() })),
))
const createReserved = computed(() => lastSegmentReserved(
  createPools.value.map(row => ({ start: row.start.trim(), end: row.end.trim() })),
))

const subnetList = computed<DeploySubnetSummary[]>(() => {
  const s = data.value
  if (!s) return []
  if (s.subnets && s.subnets.length > 0) return s.subnets
  return [{
    id: s.subnet.id,
    name: s.subnet.name,
    cidr: s.subnet.cidr,
    netmask: s.configDrive?.netmask ?? '',
    gatewayIp: s.subnet.gatewayIp,
    dnsNameservers: s.subnet.dnsNameservers,
    ipVersion: s.subnet.ipVersion,
    allocationPools: s.subnet.allocationPools,
    usage: s.usage,
    machineCount: s.machines.length,
    portCount: s.ports.length,
    isPrimary: true,
    deletable: false,
    deleteBlockReason: null,
  }]
})

const selectedSubnetSummary = computed<DeploySubnetSummary | null>(() => {
  const id = data.value?.subnet.id
  if (!id) return null
  return subnetList.value.find(item => item.id === id) ?? null
})

const isSelectedPrimary = computed(() => {
  const s = data.value
  if (!s) return true
  if (s.subnet.isPrimary === true) return true
  if (selectedSubnetSummary.value?.isPrimary === true) return true
  if (s.primarySubnetId && s.subnet.id === s.primarySubnetId) return true
  return !hasMultiSubnetPayload.value
})

const primarySubnetId = computed(() => {
  const s = data.value
  if (!s) return ''
  if (s.primarySubnetId) return s.primarySubnetId
  const found = subnetList.value.find(item => item.isPrimary)
  return found?.id ?? s.subnet.id
})

function selectSubnet(subnetId: string) {
  if (!subnetId || loading.value || deletingPort.value || deletingSubnet.value) return
  if (data.value?.subnet.id === subnetId) return
  selectedSubnetId.value = subnetId
  void loadSubnet(subnetId)
}

watch(
  () => props.active,
  isActive => {
    if (isActive) {
      void loadSubnet()
    }
  },
  { immediate: true },
)

const gatewayMismatch = computed(() => {
  const s = data.value
  if (!s?.configDrive) return false
  return (s.configDrive.gateway ?? '').trim() !== (s.subnet.gatewayIp ?? '').trim()
})

const dnsMismatch = computed(() => {
  const s = data.value
  if (!s?.configDrive) return false
  return !arraysEqual(
    s.configDrive.dns.map(v => v.trim()),
    s.subnet.dnsNameservers.map(v => v.trim()),
  )
})

const summaryWarnings = computed<DeploySubnetPoolIssue[]>(() => {
  const s = data.value
  if (!s) return []
  if (s.warnings && s.warnings.length > 0) return s.warnings
  if (gatewayMismatch.value || dnsMismatch.value) {
    return [{ code: 'CONFIGDRIVE_SUBNET_MISMATCH', message: 'ConfigDrive 與 Neutron 子網設定不一致，請核對閘道或 DNS 設定。' }]
  }
  return []
})

function configDriveSourceLabel(source: DeploySubnetConfigDriveSource): string {
  return source === 'database' ? tr('資料庫') : tr('環境變數')
}

function usagePercent(usage?: DeploySubnetUsage | null): number {
  if (!usage || usage.poolSize <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((usage.used / usage.poolSize) * 100)))
}

function usageProgressStatus(usage?: DeploySubnetUsage | null): '' | 'warning' | 'exception' {
  const pct = usagePercent(usage)
  if (pct >= 90) return 'exception'
  if (pct >= 75) return 'warning'
  return ''
}

function sortPortsByIp(a: DeploySubnetPort, b: DeploySubnetPort): number {
  return compareIps(a.ip ?? '', b.ip ?? '')
}

function portOwnerText(row: DeploySubnetPort): string {
  // System ports (DHCP / OVN metadata) are owned by the network itself; label
  // them 系統使用 so operators do not mistake them for stale machine ports.
  if (['network:dhcp', 'network:distributed', 'network:ovn_distributed'].includes(row.deviceOwner ?? '')) {
    return tr('系統使用（{owner}）', { owner: row.deviceOwner })
  }
  if (row.machine?.nodeName) return row.machine.nodeName
  return row.deviceOwner ? tr('其他（{owner}）', { owner: row.deviceOwner }) : tr('其他')
}

function portStatusTagType(status: string): 'success' | 'warning' | 'danger' | 'info' {
  const upper = (status ?? '').toUpperCase()
  if (upper === 'ACTIVE') return 'success'
  if (upper === 'ERROR') return 'danger'
  if (upper === 'BUILD' || upper === 'PENDING') return 'warning'
  return 'info'
}

function machineRowClassName({ row }: { row: DeploySubnetMachine }): string {
  return row.deployIpInPool === false ? 'subnet-row-out-of-pool' : ''
}

function portRowClassName({ row }: { row: DeploySubnetPort }): string {
  return row.inPool === false ? 'subnet-row-out-of-pool' : ''
}

function formatPool(pool: DeploySubnetPool): string {
  return `${pool.start} – ${pool.end}`
}

function formatIssueLine(issue: DeploySubnetPoolIssue): string {
  if (isDigestMismatchText(issue.code, issue.message)) {
    return tr('範圍已被其他人修改，請重新載入')
  }
  // T196: the controller VIP must stay out of every allocation pool.
  if (issue.code === 'CONTROLLER_VIP_IN_POOL') {
    const vip = controllerVip.value ? tr('控制節點 VIP：{vip}。', { vip: controllerVip.value }) : ''
    const base = tr('分配範圍不可包含控制節點 VIP；請調整範圍，把 VIP 留在範圍外')
    return locale.value === 'en' ? `${base} (${issue.code})` : `${vip}${base}（${issue.code}）`
  }
  const msg = issue.message ? tr(issue.message) : issue.code
  if (issue.code && issue.message && issue.message !== issue.code) {
    return locale.value === 'en' ? `${msg} (${issue.code})` : `${msg}（${issue.code}）`
  }
  return msg
}

function formatRowErrors(errors: string[]): string {
  const sep = locale.value === 'en' ? '; ' : '；'
  return errors.map(msg => tr(msg)).join(sep)
}

/* ---------- Edit Deploy Network Dialog ---------- */
interface DraftPoolRow {
  key: number
  start: string
  end: string
}

interface DraftDnsRow {
  key: number
  value: string
}

let draftRowSeq = 0
let dnsRowSeq = 0
const editOpen = ref(false)
const draftName = ref('')
const initialName = ref('')
const draftPools = ref<DraftPoolRow[]>([])
const draftGateway = ref('')
const draftDns = ref<DraftDnsRow[]>([])
const initialGatewayIp = ref<string | null>(null)
const initialDnsNameservers = ref<string[]>([])
const expectedPoolsDigest = ref('')
const preview = ref<(DeploySubnetPoolsPreviewResponse & { afterOperatorPools?: DeploySubnetPool[]; systemIps?: SystemIpsView | null }) | null>(null)
const previewing = ref(false)
const submitting = ref(false)
const dialogError = ref('')
const dialogErrorTitle = ref('')
const digestStale = ref(false)
const confirmed = ref(false)
// T199: outside-range acknowledgement — shown when the preview warns
// USED_IP_OUTSIDE_RANGE; required before submit, sent as literal true.
const outsideAck = ref(false)

const ipVersion = computed(() => data.value?.subnet.ipVersion ?? 4)
const nameValidationError = computed(() =>
  validateSubnetNameDraft(draftName.value, initialName.value),
)
const draftValidation = computed(() =>
  validatePoolDrafts(
    draftPools.value.map(row => ({ start: row.start, end: row.end })),
    ipVersion.value,
  ),
)
const gatewayValidationError = computed(() =>
  validateGatewayDraft(draftGateway.value, initialGatewayIp.value, ipVersion.value),
)
const dnsValidation = computed(() =>
  validateDnsDrafts(
    draftDns.value.map(row => row.value),
    ipVersion.value,
    MAX_DNS_SERVERS,
  ),
)
const allDraftsValid = computed(() =>
  !nameValidationError.value && draftValidation.value.valid && !gatewayValidationError.value && dnsValidation.value.valid,
)

const previewBefore = computed(() => normalizePreviewSnapshot(preview.value?.before, preview.value?.beforeSettings))
const previewAfter = computed(() => normalizePreviewSnapshot(preview.value?.after, preview.value?.afterSettings))
const previewNameChanged = computed(() =>
  (previewBefore.value.hasName || previewAfter.value.hasName) && previewBefore.value.name !== previewAfter.value.name,
)
const showPreviewName = computed(() => previewNameChanged.value)
const showPreviewGateway = computed(() => previewBefore.value.hasGateway || previewAfter.value.hasGateway)
const showPreviewDns = computed(() => previewBefore.value.hasDns || previewAfter.value.hasDns)
const previewGatewayChanged = computed(() =>
  showPreviewGateway.value && (previewBefore.value.gatewayIp ?? '') !== (previewAfter.value.gatewayIp ?? ''),
)
const previewDnsChanged = computed(() =>
  showPreviewDns.value && !arraysEqual(previewBefore.value.dnsNameservers, previewAfter.value.dnsNameservers),
)

const previewErrors = computed(() => preview.value?.errors ?? [])
const previewWarnings = computed(() => preview.value?.warnings ?? [])
const previewAfterOperatorPools = computed<DeploySubnetPool[]>(() => {
  const raw = preview.value?.afterOperatorPools
  return Array.isArray(raw) && raw.length ? raw : []
})
const previewSystemIps = computed<SystemIpsView | null>(() => preview.value?.systemIps ?? null)
const previewHasErrors = computed(() =>
  Boolean(preview.value && (!preview.value.ok || previewErrors.value.length > 0)),
)
const previewHasDigestError = computed(() => hasDigestMismatchIssue(previewErrors.value))
const canConfirmPreview = computed(() =>
  Boolean(preview.value && preview.value.ok && previewErrors.value.length === 0 && !digestStale.value),
)
const requiresOutsideAck = computed(() => preview.value?.requiresOutsideAck === true)

// T199: the USED_IP_OUTSIDE_RANGE warning rows (ip + machine name) for display.
const outsideRangeRows = computed<DeploySubnetOutsideRangeRow[]>(() => {
  if (!requiresOutsideAck.value) return []
  const rows: DeploySubnetOutsideRangeRow[] = []
  for (const warning of previewWarnings.value) {
    if (warning.code !== 'USED_IP_OUTSIDE_RANGE') continue
    if (Array.isArray(warning.machines) && warning.machines.length) {
      rows.push(...warning.machines)
      continue
    }
    // Older servers may only carry ips without machines; fall back to ip-only rows.
    for (const ip of warning.ips ?? []) rows.push({ ip, nodeName: null })
  }
  return rows
})

const outsideRangeText = computed(() =>
  tr('這些機器的 IP 將位於新範圍外。Neutron 會保留其 port 與 DHCP 位址，已部署的 OS 不受影響；之後替這些機器改 IP 或重做網路準備時，需改選新範圍內的位址。'),
)

const canSubmit = computed(() =>
  canConfirmPreview.value
  && confirmed.value
  && (!requiresOutsideAck.value || outsideAck.value)
  && !previewing.value
  && !submitting.value,
)

function invalidatePreview() {
  preview.value = null
  confirmed.value = false
  outsideAck.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
}

function openEditDialog() {
  if (!data.value || props.busy || loading.value) return
  const existing = operatorPools.value
  initialName.value = data.value.subnet.name ?? ''
  draftName.value = data.value.subnet.name ?? ''
  draftPools.value = existing.length
    ? existing.map(pool => ({ key: ++draftRowSeq, start: pool.start, end: pool.end }))
    : [{ key: ++draftRowSeq, start: '', end: '' }]
  initialGatewayIp.value = data.value.subnet.gatewayIp ?? null
  draftGateway.value = data.value.subnet.gatewayIp ?? ''
  initialDnsNameservers.value = [...data.value.subnet.dnsNameservers]
  draftDns.value = data.value.subnet.dnsNameservers.map(ip => ({ key: ++dnsRowSeq, value: ip }))
  expectedPoolsDigest.value = data.value.poolsDigest
  preview.value = null
  confirmed.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
  editOpen.value = true
}

function closeEditDialog() {
  if (previewing.value || submitting.value) return
  editOpen.value = false
}

function onEditDialogClosed() {
  draftName.value = ''
  initialName.value = ''
  draftPools.value = []
  draftGateway.value = ''
  draftDns.value = []
  initialGatewayIp.value = null
  initialDnsNameservers.value = []
  expectedPoolsDigest.value = ''
  preview.value = null
  confirmed.value = false
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
}

function addPoolRow() {
  if (previewing.value || submitting.value) return
  draftPools.value.push({ key: ++draftRowSeq, start: '', end: '' })
  invalidatePreview()
}

function removePoolRow(index: number) {
  if (previewing.value || submitting.value || draftPools.value.length <= 1) return
  draftPools.value.splice(index, 1)
  invalidatePreview()
}

function addDnsRow() {
  if (previewing.value || submitting.value || draftDns.value.length >= MAX_DNS_SERVERS) return
  draftDns.value.push({ key: ++dnsRowSeq, value: '' })
  invalidatePreview()
}

function removeDnsRow(index: number) {
  if (previewing.value || submitting.value) return
  draftDns.value.splice(index, 1)
  invalidatePreview()
}

function onDraftInput() {
  invalidatePreview()
  // The reserved-address hint recomputes from the live draft (draftReserved);
  // nothing else to do — the computed reacts to draftPools changes.
}

function buildUpdateRequest(): DeploySubnetPoolsRequest {
  const req: DeploySubnetPoolsRequest = {
    ...(hasMultiSubnetPayload.value && data.value?.subnet.id ? { subnetId: data.value.subnet.id } : {}),
    pools: draftPools.value.map(row => ({ start: row.start.trim(), end: row.end.trim() })),
    expectedPoolsDigest: expectedPoolsDigest.value,
    confirmed: true,
    // T199: literal true only when the preview warned USED_IP_OUTSIDE_RANGE and
    // the operator ticked the acknowledgement; the field is absent otherwise.
    ...(requiresOutsideAck.value && outsideAck.value ? { acknowledgeOutsideRange: true as const } : {}),
  }
  const origName = initialName.value.trim()
  const nextName = draftName.value.trim()
  if (nextName !== origName) {
    req.name = nextName
  }
  const origGateway = (initialGatewayIp.value ?? '').trim()
  const nextGateway = draftGateway.value.trim()
  if (nextGateway !== origGateway) {
    req.gatewayIp = nextGateway || null
  }
  const origDns = initialDnsNameservers.value.map(v => v.trim())
  const nextDns = draftDns.value.map(row => row.value.trim())
  if (!arraysEqual(nextDns, origDns)) {
    req.dnsNameservers = nextDns
  }
  return req
}

function handleApiError(err: unknown, titleKey: string) {
  dialogErrorTitle.value = tr(titleKey)
  if (err instanceof DeploySubnetApiError) {
    if (isDigestMismatchText(err.code, err.message) || hasDigestMismatchIssue(err.issues)) {
      digestStale.value = true
      dialogError.value = tr('範圍已被其他人修改，請重新載入')
      return
    }
    if (err.code === 'OUTSIDE_RANGE_ACK_REQUIRED') {
      dialogError.value = tr('請先勾選「我了解上列機器 IP 將位於範圍外」再送出')
      return
    }
    dialogError.value = tr(err.message)
    return
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (isDigestMismatchText(undefined, msg)) {
    digestStale.value = true
    dialogError.value = tr('範圍已被其他人修改，請重新載入')
    return
  }
  if (msg.includes('OUTSIDE_RANGE_ACK_REQUIRED')) {
    dialogError.value = tr('請先勾選「我了解上列機器 IP 將位於範圍外」再送出')
    return
  }
  dialogError.value = tr(msg)
}

async function onPreviewPools() {
  if (!allDraftsValid.value || previewing.value || submitting.value) return
  previewing.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  digestStale.value = false
  confirmed.value = false
  outsideAck.value = false
  try {
    const res = await demoApi.previewDeploySubnetPools(buildUpdateRequest())
    preview.value = {
      ok: res.ok === true,
      errors: Array.isArray(res.errors) ? res.errors : [],
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      before: res.before ?? [],
      after: res.after ?? [],
      beforeSettings: res.beforeSettings,
      afterSettings: res.afterSettings,
      afterOperatorPools: Array.isArray(res.afterOperatorPools) ? res.afterOperatorPools : undefined,
      systemIps: res.systemIps ?? undefined,
      requiresOutsideAck: res.requiresOutsideAck === true,
      usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
    }
    if (hasDigestMismatchIssue(preview.value.errors)) {
      digestStale.value = true
    }
  } catch (err) {
    preview.value = null
    handleApiError(err, '預覽失敗')
  } finally {
    previewing.value = false
  }
}

async function onSubmitPools() {
  if (!canSubmit.value) return
  submitting.value = true
  dialogError.value = ''
  dialogErrorTitle.value = ''
  try {
    const res = await demoApi.applyDeploySubnetPools(buildUpdateRequest())
    if (res && res.ok === false) {
      preview.value = {
        ok: false,
        errors: Array.isArray(res.errors) ? res.errors : [],
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        before: res.before ?? preview.value?.before ?? [],
        after: res.after ?? preview.value?.after ?? [],
        beforeSettings: res.beforeSettings ?? preview.value?.beforeSettings,
        afterSettings: res.afterSettings ?? preview.value?.afterSettings,
        afterOperatorPools: Array.isArray(res.afterOperatorPools) ? res.afterOperatorPools : preview.value?.afterOperatorPools,
        systemIps: res.systemIps ?? preview.value?.systemIps,
        requiresOutsideAck: res.requiresOutsideAck === true || preview.value?.requiresOutsideAck === true,
        usage: res.usage ?? preview.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
      }
      confirmed.value = false
      outsideAck.value = false
      if (hasDigestMismatchIssue(preview.value.errors)) {
        digestStale.value = true
        dialogErrorTitle.value = tr('送出失敗')
        dialogError.value = tr('範圍已被其他人修改，請重新載入')
      }
      return
    }
    editOpen.value = false
    ElMessage.success(tr('已更新部署網路設定。'))
    await loadSubnet()
  } catch (err) {
    handleApiError(err, '送出失敗')
  } finally {
    submitting.value = false
  }
}

async function onReloadAfterStale() {
  if (previewing.value || submitting.value) return
  editOpen.value = false
  await loadSubnet()
}

/* ---------- Delete Stale Port Dialog ---------- */
const deleteOpen = ref(false)
const deleteTarget = ref<DeploySubnetPort | null>(null)
const deleteConfirmed = ref(false)
const deletingPort = ref(false)
const deleteErrors = ref<DeploySubnetPoolIssue[]>([])
const deleteWarnings = ref<DeploySubnetPoolIssue[]>([])
const deleteErrorMessage = ref('')

function openDeleteDialog(port: DeploySubnetPort) {
  if (port.deletable !== true || props.busy || loading.value || deletingPort.value) return
  deleteTarget.value = port
  deleteConfirmed.value = false
  deleteErrors.value = []
  deleteWarnings.value = []
  deleteErrorMessage.value = ''
  deleteOpen.value = true
}

function closeDeleteDialog() {
  if (deletingPort.value) return
  deleteOpen.value = false
}

function onDeleteDialogClosed() {
  deleteTarget.value = null
  deleteConfirmed.value = false
  deleteErrors.value = []
  deleteWarnings.value = []
  deleteErrorMessage.value = ''
}

async function onConfirmDeletePort() {
  const target = deleteTarget.value
  if (!target || !deleteConfirmed.value || deletingPort.value) return
  deletingPort.value = true
  deleteErrors.value = []
  deleteWarnings.value = []
  deleteErrorMessage.value = ''
  try {
    const res = await demoApi.deleteDeploySubnetPort(target.portId, {
      expectedIp: target.ip,
      ...(hasMultiSubnetPayload.value && data.value?.subnet.id ? { subnetId: data.value.subnet.id } : {}),
      confirmed: true,
    })
    if (res && res.ok === false) {
      deleteErrors.value = Array.isArray(res.errors) ? res.errors : []
      deleteWarnings.value = Array.isArray(res.warnings) ? res.warnings : []
      if (!deleteErrors.value.length) {
        deleteErrorMessage.value = tr('無法刪除殘留 Port，請查看目前狀態後再試。')
      }
      deleteConfirmed.value = false
      return
    }
    deleteOpen.value = false
    ElMessage.success(tr('已刪除殘留 Port（{ip}）。', { ip: target.ip }))
    await loadSubnet()
  } catch (err) {
    deleteConfirmed.value = false
    if (err instanceof DeploySubnetApiError && err.issues?.length) {
      deleteErrors.value = err.issues
    } else {
      deleteErrorMessage.value = err instanceof Error ? tr(err.message) : tr('無法刪除殘留 Port，請查看目前狀態後再試。')
    }
  } finally {
    deletingPort.value = false
  }
}

/* ---------- Create New Deploy Subnet Dialog ---------- */
const createOpen = ref(false)
const createName = ref('')
const createCidr = ref('')
const createPools = ref<DraftPoolRow[]>([])
const createGateway = ref('')
const createDns = ref<DraftDnsRow[]>([])
const createPreview = ref<DeploySubnetCreateResult | null>(null)
const createPreviewing = ref(false)
const createSubmitting = ref(false)
const createDialogError = ref('')
const createConfirmed = ref(false)
// T199: outside-range acknowledgement for the create flow.
const createOutsideAck = ref(false)

const createValidation = computed(() =>
  validateCreateSubnetDrafts(
    createName.value,
    createCidr.value,
    createPools.value.map(r => ({ start: r.start, end: r.end })),
    createGateway.value,
    createDns.value.map(r => r.value),
    MAX_DNS_SERVERS,
  ),
)

const createPreviewErrors = computed(() => createPreview.value?.errors ?? [])
const createPreviewWarnings = computed(() => createPreview.value?.warnings ?? [])
const createPreviewHasErrors = computed(() =>
  Boolean(createPreview.value && (!createPreview.value.ok || createPreviewErrors.value.length > 0)),
)
const canConfirmCreate = computed(() =>
  Boolean(createPreview.value && createPreview.value.ok && createPreviewErrors.value.length === 0),
)
// T199: rows and gate for the create-flow outside-range warning.
const createRequiresOutsideAck = computed(() => createPreview.value?.requiresOutsideAck === true)
const createOutsideRangeRows = computed<DeploySubnetOutsideRangeRow[]>(() => {
  if (!createRequiresOutsideAck.value) return []
  const rows: DeploySubnetOutsideRangeRow[] = []
  for (const warning of createPreviewWarnings.value) {
    if (warning.code !== 'USED_IP_OUTSIDE_RANGE') continue
    if (Array.isArray(warning.machines) && warning.machines.length) {
      rows.push(...warning.machines)
      continue
    }
    for (const ip of warning.ips ?? []) rows.push({ ip, nodeName: null })
  }
  return rows
})

const canSubmitCreate = computed(() =>
  canConfirmCreate.value
  && createConfirmed.value
  && (!createRequiresOutsideAck.value || createOutsideAck.value)
  && !createPreviewing.value
  && !createSubmitting.value,
)

function invalidateCreatePreview() {
  createPreview.value = null
  createConfirmed.value = false
  createOutsideAck.value = false
  createDialogError.value = ''
}

function openCreateDialog() {
  if (props.busy || loading.value || deletingPort.value || deletingSubnet.value) return
  createName.value = ''
  createCidr.value = ''
  createPools.value = [{ key: ++draftRowSeq, start: '', end: '' }]
  createGateway.value = ''
  createDns.value = []
  createPreview.value = null
  createConfirmed.value = false
  createDialogError.value = ''
  createOpen.value = true
}

function closeCreateDialog() {
  if (createPreviewing.value || createSubmitting.value) return
  createOpen.value = false
}

function onCreateDialogClosed() {
  createName.value = ''
  createCidr.value = ''
  createPools.value = []
  createGateway.value = ''
  createDns.value = []
  createPreview.value = null
  createConfirmed.value = false
  createDialogError.value = ''
}

function addCreatePoolRow() {
  if (createPreviewing.value || createSubmitting.value) return
  createPools.value.push({ key: ++draftRowSeq, start: '', end: '' })
  invalidateCreatePreview()
}

function removeCreatePoolRow(index: number) {
  if (createPreviewing.value || createSubmitting.value || createPools.value.length <= 1) return
  createPools.value.splice(index, 1)
  invalidateCreatePreview()
}

function addCreateDnsRow() {
  if (createPreviewing.value || createSubmitting.value || createDns.value.length >= MAX_DNS_SERVERS) return
  createDns.value.push({ key: ++dnsRowSeq, value: '' })
  invalidateCreatePreview()
}

function removeCreateDnsRow(index: number) {
  if (createPreviewing.value || createSubmitting.value) return
  createDns.value.splice(index, 1)
  invalidateCreatePreview()
}

function buildCreateRequest(): Omit<DeploySubnetCreateRequest, 'confirmed'> {
  const gw = createGateway.value.trim()
  const dns = createDns.value.map(r => r.value.trim()).filter(Boolean)
  return {
    name: createName.value.trim(),
    cidr: createCidr.value.trim(),
    pools: createPools.value.map(r => ({ start: r.start.trim(), end: r.end.trim() })),
    gatewayIp: gw || null,
    dnsNameservers: dns,
  }
}

async function onPreviewCreateSubnet() {
  if (!createValidation.value.valid || createPreviewing.value || createSubmitting.value) return
  createPreviewing.value = true
  createDialogError.value = ''
  createConfirmed.value = false
  createOutsideAck.value = false
  try {
    const res = await demoApi.previewCreateDeploySubnet(buildCreateRequest())
    createPreview.value = {
      ok: res.ok === true,
      errors: Array.isArray(res.errors) ? res.errors : [],
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      subnet: res.subnet,
      netmask: res.netmask,
      usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
      poolsDigest: res.poolsDigest,
      requiresOutsideAck: res.requiresOutsideAck === true,
    }
  } catch (err) {
    createPreview.value = null
    createDialogError.value = err instanceof Error ? tr(err.message) : tr('無法預覽新增部署子網，請稍後重試。')
  } finally {
    createPreviewing.value = false
  }
}

async function onSubmitCreateSubnet() {
  if (!canSubmitCreate.value) return
  createSubmitting.value = true
  createDialogError.value = ''
  try {
    const res = await demoApi.createDeploySubnet({
      ...buildCreateRequest(),
      confirmed: true,
      // T199: literal true only when the create preview warned and the
      // operator ticked the acknowledgement; absent otherwise.
      ...(createRequiresOutsideAck.value && createOutsideAck.value ? { acknowledgeOutsideRange: true as const } : {}),
    })
    if (res && res.ok === false) {
      createPreview.value = {
        ok: false,
        errors: Array.isArray(res.errors) ? res.errors : [],
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        subnet: res.subnet ?? createPreview.value?.subnet,
        netmask: res.netmask ?? createPreview.value?.netmask,
        usage: res.usage ?? createPreview.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
        requiresOutsideAck: res.requiresOutsideAck === true || createPreview.value?.requiresOutsideAck === true,
      }
      createConfirmed.value = false
      createOutsideAck.value = false
      return
    }
    const createdId = res.subnet?.id
    const createdName = res.subnet?.name || createName.value.trim()
    createOpen.value = false
    ElMessage.success(tr('已建立部署子網（{name}）。', { name: createdName }))
    await loadSubnet(createdId || undefined)
  } catch (err) {
    createConfirmed.value = false
    if (err instanceof DeploySubnetApiError && err.issues?.length) {
      createPreview.value = {
        ok: false,
        errors: err.issues,
        warnings: createPreview.value?.warnings ?? [],
        subnet: createPreview.value?.subnet,
        netmask: createPreview.value?.netmask,
        usage: createPreview.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
      }
    } else {
      createDialogError.value = err instanceof Error ? tr(err.message) : tr('無法建立部署子網，請查看目前狀態後再試。')
    }
  } finally {
    createSubmitting.value = false
  }
}

/* ---------- Pin System Ports (T188): preview → confirm → pin ---------- */
const pinPreviewOpen = ref(false)
const pinPreviewData = ref<DeploySubnetPinPreviewResponse | null>(null)
const pinPreviewing = ref(false)
const pinSubmitting = ref(false)
const pinDialogError = ref('')
const pinConfirmed = ref(false)

const pinPreviewBefore = computed(() => normalizePreviewSnapshot(pinPreviewData.value?.before))
const pinPreviewAfter = computed(() => normalizePreviewSnapshot(pinPreviewData.value?.after))
// Neutron pools for the pin preview: the server's `after` is the Neutron pool,
// while afterOperatorPools carries the operator view when provided.
const pinPreviewAfterNeutronPools = computed<DeploySubnetPool[]>(() => {
  if (Array.isArray(pinPreviewData.value?.afterOperatorPools) && pinPreviewData.value!.afterOperatorPools!.length) {
    return normalizePoolList(pinPreviewData.value!.after)
  }
  return pinPreviewAfter.value.pools
})
const pinPreviewAfterOperatorPools = computed<DeploySubnetPool[]>(() => {
  const raw = pinPreviewData.value?.afterOperatorPools
  return Array.isArray(raw) && raw.length ? raw : pinPreviewAfter.value.pools
})
const pinPreviewSystemIps = computed<SystemIpsView | null>(() => pinPreviewData.value?.systemIps ?? null)
const pinPreviewErrors = computed(() => pinPreviewData.value?.errors ?? [])
const pinPreviewWarnings = computed(() => pinPreviewData.value?.warnings ?? [])
const pinPreviewHasErrors = computed(() =>
  Boolean(pinPreviewData.value && (!pinPreviewData.value.ok || pinPreviewErrors.value.length > 0)),
)
const pinHasDigestError = computed(() => hasDigestMismatchIssue(pinPreviewErrors.value))
const canConfirmPin = computed(() =>
  Boolean(pinPreviewData.value && pinPreviewData.value.ok && pinPreviewErrors.value.length === 0),
)
const canSubmitPin = computed(() =>
  canConfirmPin.value && pinConfirmed.value && !pinPreviewing.value && !pinSubmitting.value,
)

function resetPinState() {
  pinPreviewData.value = null
  pinPreviewing.value = false
  pinSubmitting.value = false
  pinDialogError.value = ''
  pinConfirmed.value = false
}

function openPinPreviewDialog() {
  if (!data.value || props.busy || loading.value || deletingPort.value || deletingSubnet.value) return
  resetPinState()
  pinPreviewOpen.value = true
  void runPinPreview()
}

function closePinPreviewDialog() {
  if (pinPreviewing.value || pinSubmitting.value) return
  pinPreviewOpen.value = false
}

function onPinDialogClosed() {
  resetPinState()
}

async function runPinPreview() {
  if (!data.value?.subnet.id || pinPreviewing.value || pinSubmitting.value) return
  pinPreviewing.value = true
  pinDialogError.value = ''
  pinConfirmed.value = false
  try {
    const res = await demoApi.pinDeploySubnetPreview({
      subnetId: data.value.subnet.id,
      expectedPoolsDigest: data.value.poolsDigest,
    })
    pinPreviewData.value = {
      ok: res.ok === true,
      errors: Array.isArray(res.errors) ? res.errors : [],
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      before: res.before ?? [],
      after: res.after ?? [],
      afterOperatorPools: Array.isArray(res.afterOperatorPools) ? res.afterOperatorPools : undefined,
      systemIps: res.systemIps ?? undefined,
      usage: res.usage ?? { poolSize: 0, used: 0, free: 0 },
    }
    if (hasDigestMismatchIssue(pinPreviewData.value.errors)) {
      pinDialogError.value = tr('範圍已被其他人修改，請重新載入')
    }
  } catch (err) {
    pinPreviewData.value = null
    if (err instanceof DeploySubnetApiError && isDigestMismatchText(err.code, err.message)) {
      pinDialogError.value = tr('範圍已被其他人修改，請重新載入')
    } else {
      pinDialogError.value = err instanceof Error ? tr(err.message) : tr('無法預覽部署網路變更，請稍後重試。')
    }
  } finally {
    pinPreviewing.value = false
  }
}

async function onConfirmPin() {
  const target = data.value?.subnet.id
  if (!target || !canSubmitPin.value) return
  pinSubmitting.value = true
  pinDialogError.value = ''
  try {
    const res = await demoApi.pinDeploySubnet({
      subnetId: target,
      expectedPoolsDigest: data.value!.poolsDigest,
      confirmed: true,
    })
    if (res && res.ok === false) {
      pinPreviewData.value = {
        ok: false,
        errors: Array.isArray(res.errors) ? res.errors : [],
        warnings: Array.isArray(res.warnings) ? res.warnings : [],
        before: res.before ?? pinPreviewData.value?.before ?? [],
        after: res.after ?? pinPreviewData.value?.after ?? [],
        afterOperatorPools: Array.isArray(res.afterOperatorPools) ? res.afterOperatorPools : pinPreviewData.value?.afterOperatorPools,
        systemIps: res.systemIps ?? pinPreviewData.value?.systemIps,
        usage: res.usage ?? pinPreviewData.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
      }
      pinConfirmed.value = false
      return
    }
    pinPreviewOpen.value = false
    ElMessage.success(tr('系統 port 位址已完成固定。'))
    await loadSubnet(target)
  } catch (err) {
    pinConfirmed.value = false
    if (err instanceof DeploySubnetApiError && err.issues?.length) {
      pinPreviewData.value = {
        ok: false,
        errors: err.issues,
        warnings: pinPreviewData.value?.warnings ?? [],
        before: pinPreviewData.value?.before ?? [],
        after: pinPreviewData.value?.after ?? [],
        usage: pinPreviewData.value?.usage ?? { poolSize: 0, used: 0, free: 0 },
      }
    } else {
      pinDialogError.value = err instanceof Error ? tr(err.message) : tr('無法完成固定系統 port 位址，請查看目前狀態後再試。')
    }
  } finally {
    pinSubmitting.value = false
  }
}

/* ---------- Delete Secondary Subnet Dialog ---------- */
const deleteSubnetOpen = ref(false)
const deleteSubnetConfirmed = ref(false)
const deletingSubnet = ref(false)
const deleteSubnetErrors = ref<DeploySubnetPoolIssue[]>([])
const deleteSubnetWarnings = ref<DeploySubnetPoolIssue[]>([])
const deleteSubnetErrorMessage = ref('')

const canOpenDeleteSubnet = computed(() =>
  Boolean(
    data.value
    && !isSelectedPrimary.value
    && selectedSubnetSummary.value?.deletable === true
    && !props.busy
    && !loading.value
    && !deletingPort.value
    && !deletingSubnet.value,
  ),
)

const deleteSubnetDisabledTooltip = computed(() => {
  if (props.busy) return tr('目前有工作進行中，請稍後再操作。')
  if (selectedSubnetSummary.value && !selectedSubnetSummary.value.deletable) {
    return tr(selectedSubnetSummary.value.deleteBlockReason || '目前不可刪除此子網')
  }
  return ''
})

function openDeleteSubnetDialog() {
  if (!canOpenDeleteSubnet.value) return
  deleteSubnetConfirmed.value = false
  deleteSubnetErrors.value = []
  deleteSubnetWarnings.value = []
  deleteSubnetErrorMessage.value = ''
  deleteSubnetOpen.value = true
}

function closeDeleteSubnetDialog() {
  if (deletingSubnet.value) return
  deleteSubnetOpen.value = false
}

function onDeleteSubnetDialogClosed() {
  deleteSubnetConfirmed.value = false
  deleteSubnetErrors.value = []
  deleteSubnetWarnings.value = []
  deleteSubnetErrorMessage.value = ''
}

async function onConfirmDeleteSubnet() {
  const current = data.value?.subnet
  if (!current || isSelectedPrimary.value || !deleteSubnetConfirmed.value || deletingSubnet.value) return
  deletingSubnet.value = true
  deleteSubnetErrors.value = []
  deleteSubnetWarnings.value = []
  deleteSubnetErrorMessage.value = ''
  try {
    const res = await demoApi.deleteDeploySubnet(current.id, {
      expectedCidr: current.cidr,
      confirmed: true,
    })
    if (res && res.ok === false) {
      deleteSubnetErrors.value = Array.isArray(res.errors) ? res.errors : []
      deleteSubnetWarnings.value = Array.isArray(res.warnings) ? res.warnings : []
      if (!deleteSubnetErrors.value.length) {
        deleteSubnetErrorMessage.value = tr('無法刪除部署子網，請查看目前狀態後再試。')
      }
      deleteSubnetConfirmed.value = false
      return
    }
    const targetPrimary = primarySubnetId.value
    deleteSubnetOpen.value = false
    ElMessage.success(tr('已刪除部署子網（{name}）。', { name: current.name || current.cidr }))
    selectedSubnetId.value = targetPrimary
    await loadSubnet(targetPrimary || undefined)
  } catch (err) {
    deleteSubnetConfirmed.value = false
    if (err instanceof DeploySubnetApiError && err.issues?.length) {
      deleteSubnetErrors.value = err.issues
    } else {
      deleteSubnetErrorMessage.value = err instanceof Error ? tr(err.message) : tr('無法刪除部署子網，請查看目前狀態後再試。')
    }
  } finally {
    deletingSubnet.value = false
  }
}
</script>

<template>
  <div class="deploy-subnet-root" data-testid="deploy-subnet-panel">
    <!-- T197: OpenStack endpoint card at the top of the deploy network page -->
    <OpenStackEndpointCard :active="active" :busy="busy" @changed="loadSubnet()" />

    <!-- Top Summary Card -->
    <section class="panel-card" data-testid="deploy-subnet-summary-card">
      <div class="panel-head subnet-panel-head">
        <div class="subnet-head-title">
          <strong>{{ tr('部署網路') }}</strong>
          <span v-if="data?.subnet.name" class="subnet-head-sub mono">{{ data.subnet.name }}</span>
        </div>
        <div class="head-actions">
          <el-button
            size="small"
            data-testid="deploy-subnet-refresh"
            :loading="loading"
            :disabled="busy || loading || deletingPort || deletingSubnet"
            @click="loadSubnet()"
          >
            {{ tr('重新整理') }}
          </el-button>
          <el-tooltip
            :disabled="!busy"
            :content="tr('目前有工作進行中，請稍後再操作。')"
            placement="top"
          >
            <span>
              <el-button
                size="small"
                data-testid="deploy-subnet-create-open"
                :disabled="busy || loading || deletingPort || deletingSubnet"
                @click="openCreateDialog"
              >
                {{ tr('新增子網') }}
              </el-button>
            </span>
          </el-tooltip>
          <el-button
            type="primary"
            size="small"
            data-testid="deploy-subnet-edit-open"
            :disabled="busy || loading || deletingPort || deletingSubnet || !data"
            @click="openEditDialog"
          >
            {{ tr('修改部署網路') }}
          </el-button>
          <el-tooltip
            v-if="data && !isSelectedPrimary"
            :disabled="!deleteSubnetDisabledTooltip"
            :content="deleteSubnetDisabledTooltip"
            placement="top"
          >
            <span>
              <el-button
                type="danger"
                plain
                size="small"
                data-testid="deploy-subnet-delete-open"
                :disabled="!canOpenDeleteSubnet"
                @click="openDeleteSubnetDialog"
              >
                {{ tr('刪除此子網') }}
              </el-button>
            </span>
          </el-tooltip>
        </div>
      </div>

      <!-- Multi-Subnet Switcher Bar -->
      <div
        v-if="data && subnetList.length"
        class="subnet-switcher"
        data-testid="deploy-subnet-switcher"
      >
        <button
          v-for="sub in subnetList"
          :key="sub.id"
          type="button"
          class="subnet-tab-card"
          :class="{ 'is-active': sub.id === data.subnet.id }"
          :disabled="loading || deletingPort || deletingSubnet"
          :data-testid="`subnet-tab-${sub.id}`"
          @click="selectSubnet(sub.id)"
        >
          <div class="subnet-tab-top">
            <span class="subnet-tab-name">{{ sub.name || sub.id }}</span>
            <el-tag
              v-if="sub.isPrimary"
              size="small"
              type="primary"
              effect="light"
              :data-testid="`subnet-tab-primary-${sub.id}`"
            >
              {{ tr('主子網') }}
            </el-tag>
          </div>
          <div class="subnet-tab-cidr mono">{{ sub.cidr }}</div>
          <div class="subnet-tab-meta">
            <span>{{ tr('已用 {used} / {total}', { used: sub.usage.used, total: sub.usage.poolSize }) }}</span>
            <span>·</span>
            <span>{{ tr('{count} 台機器', { count: sub.machineCount }) }}</span>
          </div>
        </button>
      </div>

      <el-alert
        v-if="loadError"
        type="error"
        show-icon
        :closable="false"
        :title="tr('無法讀取部署網路資訊')"
        :description="loadError"
        data-testid="deploy-subnet-error"
        style="margin-bottom: 12px"
      />

      <div v-if="loading && !data" class="subnet-loading" data-testid="deploy-subnet-loading">
        {{ tr('正在讀取部署網路資訊…') }}
      </div>

      <template v-else-if="data">
        <div
          v-if="summaryWarnings.length"
          class="subnet-issue-box is-warning subnet-summary-warnings"
          data-testid="deploy-subnet-warnings"
        >
          <div class="subnet-issue-title">{{ tr('設定不一致警告') }}</div>
          <ul class="subnet-issue-list">
            <li v-for="(warn, idx) in summaryWarnings" :key="`sw-${idx}`">
              <div>{{ formatIssueLine(warn) }}</div>
              <div v-if="warn.ips?.length" class="subnet-issue-ips mono">
                {{ tr('相關 IP：{ips}', { ips: warn.ips.join(', ') }) }}
              </div>
            </li>
          </ul>
        </div>

        <div class="subnet-summary-grid" data-testid="deploy-subnet-summary">
          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('子網名稱') }}</div>
            <div class="subnet-stat-value" data-testid="subnet-name">{{ data.subnet.name || data.subnet.id || '—' }}</div>
          </div>

          <div class="subnet-stat">
            <div class="subnet-stat-label">{{ tr('CIDR') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-cidr">{{ data.subnet.cidr || '—' }}</div>
          </div>

          <div class="subnet-stat" :class="{ 'is-mismatch-card': gatewayMismatch }">
            <div class="subnet-stat-label">{{ tr('閘道（Gateway）') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-gateway">{{ data.subnet.gatewayIp || '—' }}</div>
            <div
              v-if="data.configDrive"
              class="subnet-cd-meta"
              :class="{ 'is-mismatch': gatewayMismatch }"
              data-testid="subnet-gateway-configdrive"
            >
              <span class="mono">
                {{ tr('ConfigDrive 使用：{value}（來源：{source}）', {
                  value: data.configDrive.gateway || '—',
                  source: configDriveSourceLabel(data.configDrive.source),
                }) }}
              </span>
              <el-tag
                v-if="gatewayMismatch"
                type="warning"
                effect="light"
                size="small"
                data-testid="subnet-gateway-mismatch"
              >
                {{ tr('與子網不一致') }}
              </el-tag>
            </div>
          </div>

          <div class="subnet-stat" :class="{ 'is-mismatch-card': dnsMismatch }">
            <div class="subnet-stat-label">{{ tr('DNS') }}</div>
            <div class="subnet-stat-value mono" data-testid="subnet-dns">
              {{ data.subnet.dnsNameservers.length ? data.subnet.dnsNameservers.join(', ') : '—' }}
            </div>
            <div
              v-if="data.configDrive"
              class="subnet-cd-meta"
              :class="{ 'is-mismatch': dnsMismatch }"
              data-testid="subnet-dns-configdrive"
            >
              <span class="mono">
                {{ tr('ConfigDrive 使用：{value}（來源：{source}）', {
                  value: data.configDrive.dns.length ? data.configDrive.dns.join(', ') : '—',
                  source: configDriveSourceLabel(data.configDrive.source),
                }) }}
              </span>
              <el-tag
                v-if="dnsMismatch"
                type="warning"
                effect="light"
                size="small"
                data-testid="subnet-dns-mismatch"
              >
                {{ tr('與子網不一致') }}
              </el-tag>
            </div>
          </div>

          <div class="subnet-stat subnet-stat-wide">
            <div class="subnet-stat-label">{{ tr('目前分配範圍') }}</div>
            <div class="subnet-pool-tags" data-testid="subnet-pools">
              <span
                v-for="(pool, idx) in data.subnet.allocationPools"
                :key="`${pool.start}-${pool.end}-${idx}`"
                class="subnet-pool-chip mono"
                :data-testid="`subnet-pool-${idx}`"
              >
                {{ formatPool(pool) }}
              </span>
              <span v-if="!data.subnet.allocationPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
            </div>
            <div v-if="controllerVip" class="subnet-cd-meta" data-testid="subnet-controller-vip">
              <span class="mono">
                {{ tr('控制節點 VIP：{vip}（保留給 OpenStack 控制節點，不可放進分配範圍）', { vip: controllerVip }) }}
              </span>
            </div>
          </div>

          <div class="subnet-stat subnet-stat-wide">
            <div class="subnet-stat-label">{{ tr('使用量') }}</div>
            <div class="subnet-usage-text" data-testid="subnet-usage">
              {{ tr('已用 {used} / {total}（可用 {free}）', { used: data.usage.used, total: data.usage.poolSize, free: data.usage.free }) }}
            </div>
            <el-progress
              class="subnet-usage-bar"
              data-testid="subnet-usage-bar"
              :percentage="usagePercent(data.usage)"
              :status="usageProgressStatus(data.usage)"
              :stroke-width="10"
            />
          </div>

          <div v-if="systemPorts.length" class="subnet-stat subnet-stat-wide" data-testid="subnet-system-ports">
            <div class="subnet-stat-label">{{ tr('系統 port（DHCP／metadata）') }}</div>
            <div
              v-for="port in systemPorts"
              :key="port.role"
              class="system-port-row"
              :data-testid="`system-port-${port.role}`"
            >
              <el-tag
                size="small"
                :type="port.pinned ? 'success' : 'warning'"
                effect="plain"
                class="system-port-role"
              >
                {{ systemPortRoleLabel(port.role) }}
              </el-tag>
              <span class="mono system-port-ip">{{ port.ip ?? '—' }}</span>
              <span class="system-port-arrow" aria-hidden="true">→</span>
              <span class="mono system-port-expected">{{ port.expectedIp }}</span>
              <el-tag
                size="small"
                :type="port.pinned ? 'success' : 'warning'"
                :effect="port.pinned ? 'light' : 'plain'"
                :data-testid="`system-port-status-${port.role}`"
              >
                {{ systemPortStatusText(port) }}
              </el-tag>
            </div>
            <div class="system-port-meta">
              <span v-if="systemPinned" data-testid="system-ports-pinned">{{ tr('兩個系統 port 位址皆已固定') }}</span>
              <el-button
                v-else
                size="small"
                type="primary"
                plain
                data-testid="deploy-subnet-pin-open"
                :disabled="busy || loading || deletingPort || deletingSubnet"
                @click="openPinPreviewDialog"
              >
                {{ tr('固定系統 port 位址') }}
              </el-button>
            </div>
          </div>
        </div>
      </template>
    </section>

    <!-- Table 1: Demo Machines -->
    <section v-if="data" class="panel-card" data-testid="deploy-subnet-machines-card">
      <div class="panel-head">
        <strong>{{ tr('Demo 機器（{count} 台）', { count: data.machines.length }) }}</strong>
      </div>
      <div class="subnet-table-wrap">
        <el-table
          :data="data.machines"
          size="small"
          border
          :row-class-name="machineRowClassName"
          :empty-text="tr('尚無 Demo 機器紀錄')"
          data-testid="deploy-subnet-machines-table"
        >
          <el-table-column prop="nodeName" :label="tr('名稱')" min-width="150" />
          <el-table-column :label="tr('部署 IP')" min-width="140">
            <template #default="{ row }">
              <span class="mono">{{ row.deployIp || '—' }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('是否在分配範圍內')" width="150">
            <template #default="{ row }">
              <el-tag v-if="row.deployIpInPool" type="success" effect="plain" size="small" data-testid="machine-in-pool-yes">
                {{ tr('範圍內') }}
              </el-tag>
              <el-tag v-else type="warning" effect="light" size="small" data-testid="machine-in-pool-no">
                {{ tr('範圍外') }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="tr('BMC 位址')" min-width="190">
            <template #default="{ row }">
              <span class="mono">{{ row.bmcAddress || '—' }}</span>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </section>

    <!-- Table 2: Used IPs on the Network -->
    <section v-if="data" class="panel-card" data-testid="deploy-subnet-ports-card">
      <div class="panel-head">
        <strong>{{ tr('網路上已使用的 IP（{count} 筆）', { count: data.ports.length }) }}</strong>
      </div>
      <div class="subnet-table-wrap">
        <el-table
          :data="data.ports"
          size="small"
          border
          :default-sort="{ prop: 'ip', order: 'ascending' }"
          :row-class-name="portRowClassName"
          :empty-text="tr('目前沒有已使用的 IP')"
          data-testid="deploy-subnet-ports-table"
        >
          <el-table-column
            prop="ip"
            :label="tr('IP')"
            min-width="135"
            sortable
            :sort-method="sortPortsByIp"
          >
            <template #default="{ row }">
              <span class="mono" data-testid="port-ip-cell">{{ row.ip }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('所屬')" min-width="190">
            <template #default="{ row }">
              <span :class="{ 'subnet-port-machine': Boolean(row.machine?.nodeName) }" data-testid="port-owner-cell">
                {{ portOwnerText(row) }}
              </span>
            </template>
          </el-table-column>
          <el-table-column :label="tr('狀態')" width="105">
            <template #default="{ row }">
              <el-tag :type="portStatusTagType(row.status)" effect="plain" size="small">
                {{ row.status || '—' }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="tr('是否在分配範圍內')" width="145">
            <template #default="{ row }">
              <el-tag v-if="row.inPool" type="success" effect="plain" size="small" data-testid="port-in-pool-yes">
                {{ tr('範圍內') }}
              </el-tag>
              <el-tag v-else type="warning" effect="light" size="small" data-testid="port-in-pool-no">
                {{ tr('範圍外') }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="tr('操作')" min-width="140">
            <template #default="{ row }">
              <el-button
                v-if="row.deletable === true"
                type="danger"
                plain
                size="small"
                :disabled="busy || loading || deletingPort"
                :data-testid="`port-delete-${row.portId}`"
                @click="openDeleteDialog(row)"
              >
                {{ tr('刪除') }}
              </el-button>
              <el-tooltip
                v-else-if="row.deleteBlockReason"
                :content="tr(row.deleteBlockReason)"
                placement="top"
              >
                <details class="port-block-details" :data-testid="`port-block-reason-${row.portId}`">
                  <summary class="port-block-summary">{{ tr('不可刪除') }}</summary>
                  <div class="port-block-text">{{ tr(row.deleteBlockReason) }}</div>
                </details>
              </el-tooltip>
              <span v-else class="subnet-muted">—</span>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </section>

    <!-- Edit Deploy Network Dialog -->
    <el-dialog
      v-model="editOpen"
      :title="tr('修改部署網路')"
      width="min(680px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!previewing && !submitting"
      :show-close="!previewing && !submitting"
      data-testid="deploy-subnet-edit-dialog"
      @closed="onEditDialogClosed"
    >
      <div v-if="data" class="subnet-dialog-body">
        <div class="subnet-dialog-meta">
          {{ tr('子網：{name}（{cidr}）', { name: data.subnet.name || data.subnet.id, cidr: data.subnet.cidr }) }}
        </div>

        <el-alert
          v-if="dialogError"
          type="error"
          show-icon
          :closable="false"
          :title="dialogErrorTitle || tr('操作失敗')"
          data-testid="deploy-subnet-dialog-error"
        >
          <div :class="{ 'subnet-stale-action': digestStale }">
            <span>{{ dialogError }}</span>
            <el-button
              v-if="digestStale"
              size="small"
              type="primary"
              data-testid="deploy-subnet-stale-reload"
              @click="onReloadAfterStale"
            >
              {{ tr('重新載入') }}
            </el-button>
          </div>
        </el-alert>

        <!-- Subnet Name -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <label class="subnet-editor-label" for="subnet-name-field">{{ tr('子網名稱') }}</label>
          </div>
          <el-input
            id="subnet-name-field"
            v-model="draftName"
            :placeholder="tr('例如 tenant-a-subnet')"
            :aria-label="tr('子網名稱')"
            maxlength="64"
            :disabled="previewing || submitting"
            data-testid="subnet-name-input"
            @input="onDraftInput"
          />
          <div v-if="nameValidationError" class="subnet-inline-error" data-testid="subnet-name-error">
            {{ tr(nameValidationError) }}
          </div>
        </div>

        <!-- Allocation Pools -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <span class="subnet-editor-label">{{ tr('分配範圍區段') }}</span>
            <el-button
              size="small"
              data-testid="pool-add"
              :disabled="previewing || submitting"
              @click="addPoolRow"
            >
              {{ tr('新增區段') }}
            </el-button>
          </div>

          <div v-if="draftValidation.globalError" class="subnet-inline-error" data-testid="pool-global-error">
            {{ tr(draftValidation.globalError) }}
          </div>

          <div
            v-for="(row, idx) in draftPools"
            :key="row.key"
            class="subnet-pool-editor-item"
            :data-testid="`pool-row-${idx}`"
          >
            <div class="subnet-pool-row">
              <el-input
                v-model="row.start"
                :placeholder="tr('起始 IP')"
                :aria-label="tr('起始 IP')"
                :disabled="previewing || submitting"
                :data-testid="`pool-start-${idx}`"
                @input="onDraftInput"
              />
              <span class="subnet-pool-sep" aria-hidden="true">–</span>
              <el-input
                v-model="row.end"
                :placeholder="tr('結束 IP')"
                :aria-label="tr('結束 IP')"
                :disabled="previewing || submitting"
                :data-testid="`pool-end-${idx}`"
                @input="onDraftInput"
              />
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="draftPools.length <= 1 || previewing || submitting"
                :data-testid="`pool-remove-${idx}`"
                @click="removePoolRow(idx)"
              >
                {{ tr('刪除區段') }}
              </el-button>
            </div>
            <div
              v-if="draftValidation.rowErrors[idx]?.length"
              class="subnet-inline-error"
              :data-testid="`pool-row-error-${idx}`"
            >
              {{ formatRowErrors(draftValidation.rowErrors[idx]!) }}
            </div>
          </div>

          <p
            v-if="draftReserved.dhcp && draftReserved.metadata"
            class="op-note subnet-system-hint"
            data-testid="pool-system-hint"
          >
            {{ tr('最後兩個位址 {dhcp}、{metadata} 將固定給 DHCP 與 metadata，不分配給機器', { dhcp: draftReserved.dhcp, metadata: draftReserved.metadata }) }}
          </p>
          <p v-else class="op-note subnet-system-hint" data-testid="pool-system-hint-empty">
            {{ tr('每一段範圍的最後兩個位址會保留給 DHCP 與 metadata 系統 port，不分配給機器；最高一段至少需要 3 個位址。') }}
          </p>
        </div>

        <!-- Gateway Field -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <label class="subnet-editor-label" for="subnet-gateway-field">{{ tr('閘道（Gateway）') }}</label>
          </div>
          <el-input
            id="subnet-gateway-field"
            v-model="draftGateway"
            :placeholder="tr('閘道 IP')"
            :aria-label="tr('閘道（Gateway）')"
            :disabled="previewing || submitting"
            data-testid="subnet-gateway-input"
            @input="onDraftInput"
          />
          <div v-if="gatewayValidationError" class="subnet-inline-error" data-testid="subnet-gateway-error">
            {{ tr(gatewayValidationError) }}
          </div>
        </div>

        <!-- DNS Fields (max 3) -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <span class="subnet-editor-label">{{ tr('DNS 伺服器（最多 3 個）') }}</span>
            <el-button
              size="small"
              data-testid="dns-add"
              :disabled="draftDns.length >= MAX_DNS_SERVERS || previewing || submitting"
              @click="addDnsRow"
            >
              {{ tr('新增 DNS') }}
            </el-button>
          </div>

          <div v-if="dnsValidation.globalError" class="subnet-inline-error" data-testid="dns-global-error">
            {{ tr(dnsValidation.globalError) }}
          </div>

          <div v-if="!draftDns.length" class="subnet-muted" data-testid="dns-empty-hint">
            {{ tr('未設定 DNS 伺服器；可按「新增 DNS」加入。') }}
          </div>

          <div
            v-for="(row, idx) in draftDns"
            :key="row.key"
            class="subnet-pool-editor-item"
            :data-testid="`dns-row-${idx}`"
          >
            <div class="subnet-dns-row">
              <el-input
                v-model="row.value"
                :placeholder="tr('DNS IP，例如 8.8.8.8')"
                :aria-label="tr('DNS')"
                :disabled="previewing || submitting"
                :data-testid="`dns-input-${idx}`"
                @input="onDraftInput"
              />
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="previewing || submitting"
                :data-testid="`dns-remove-${idx}`"
                @click="removeDnsRow(idx)"
              >
                {{ tr('刪除') }}
              </el-button>
            </div>
            <div
              v-if="dnsValidation.rowErrors[idx]"
              class="subnet-inline-error"
              :data-testid="`dns-row-error-${idx}`"
            >
              {{ tr(dnsValidation.rowErrors[idx]!) }}
            </div>
          </div>

          <p v-if="!allDraftsValid" class="op-note" data-testid="pool-format-hint">
            {{ tr('請先修正格式錯誤再預覽。') }}
          </p>
        </div>

        <!-- Preview Result -->
        <div v-if="preview" class="subnet-preview-section" data-testid="deploy-subnet-preview-result">
          <div class="subnet-preview-title">{{ tr('預覽結果') }}</div>

          <div class="subnet-preview-diff">
            <div class="subnet-diff-card" data-testid="preview-before">
              <div class="subnet-diff-label">{{ tr('修改前') }}</div>
              <div v-if="showPreviewName" class="subnet-diff-group" data-testid="preview-before-name">
                <div class="subnet-diff-sublabel">{{ tr('子網名稱') }}</div>
                <div class="subnet-diff-val mono">{{ previewBefore.name || '—' }}</div>
              </div>
              <div class="subnet-diff-group">
                <div class="subnet-diff-sublabel">{{ tr('操作者範圍（修改前）') }}</div>
                <div class="subnet-pool-tags" data-testid="preview-before-operator-pools">
                  <span
                    v-for="(pool, idx) in previewBefore.pools"
                    :key="`b-${idx}`"
                    class="subnet-pool-chip mono"
                  >
                    {{ formatPool(pool) }}
                  </span>
                  <span v-if="!previewBefore.pools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                </div>
              </div>
              <div v-if="showPreviewGateway" class="subnet-diff-group" data-testid="preview-before-gateway">
                <div class="subnet-diff-sublabel">{{ tr('閘道（Gateway）') }}</div>
                <div class="subnet-diff-val mono">{{ previewBefore.gatewayIp || '—' }}</div>
              </div>
              <div v-if="showPreviewDns" class="subnet-diff-group" data-testid="preview-before-dns">
                <div class="subnet-diff-sublabel">{{ tr('DNS') }}</div>
                <div class="subnet-diff-val mono">
                  {{ previewBefore.dnsNameservers.length ? previewBefore.dnsNameservers.join(', ') : '—' }}
                </div>
              </div>
            </div>

            <div class="subnet-diff-card is-after" data-testid="preview-after">
              <div class="subnet-diff-label">{{ tr('修改後') }}</div>
              <div
                v-if="showPreviewName"
                class="subnet-diff-group"
                :class="{ 'is-changed': previewNameChanged }"
                data-testid="preview-after-name"
              >
                <div class="subnet-diff-sublabel">{{ tr('子網名稱') }}</div>
                <div class="subnet-diff-val mono">{{ previewAfter.name || '—' }}</div>
              </div>
              <div class="subnet-diff-group">
                <div class="subnet-diff-sublabel">{{ tr('操作者範圍') }}</div>
                <div class="subnet-pool-tags" data-testid="preview-after-operator-pools">
                  <span
                    v-for="(pool, idx) in previewAfterOperatorPools"
                    :key="`ao-${idx}`"
                    class="subnet-pool-chip mono"
                  >
                    {{ formatPool(pool) }}
                  </span>
                  <span v-if="!previewAfterOperatorPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                </div>
              </div>
              <div class="subnet-diff-group">
                <div class="subnet-diff-sublabel">{{ tr('Neutron 分配範圍') }}</div>
                <div class="subnet-pool-tags" data-testid="preview-after-neutron-pools">
                  <span
                    v-for="(pool, idx) in previewAfter.pools"
                    :key="`a-${idx}`"
                    class="subnet-pool-chip mono"
                  >
                    {{ formatPool(pool) }}
                  </span>
                  <span v-if="!previewAfter.pools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                </div>
              </div>
              <div v-if="previewSystemIps" class="subnet-diff-group" data-testid="preview-system-ips">
                <div class="subnet-diff-sublabel">{{ tr('系統 port 位址') }}</div>
                <div class="subnet-diff-val mono">
                  {{ tr('DHCP：{dhcp}　·　metadata：{metadata}', { dhcp: previewSystemIps.dhcp, metadata: previewSystemIps.metadata }) }}
                </div>
              </div>
              <div
                v-if="showPreviewGateway"
                class="subnet-diff-group"
                :class="{ 'is-changed': previewGatewayChanged }"
                data-testid="preview-after-gateway"
              >
                <div class="subnet-diff-sublabel">{{ tr('閘道（Gateway）') }}</div>
                <div class="subnet-diff-val mono">{{ previewAfter.gatewayIp || '—' }}</div>
              </div>
              <div
                v-if="showPreviewDns"
                class="subnet-diff-group"
                :class="{ 'is-changed': previewDnsChanged }"
                data-testid="preview-after-dns"
              >
                <div class="subnet-diff-sublabel">{{ tr('DNS') }}</div>
                <div class="subnet-diff-val mono">
                  {{ previewAfter.dnsNameservers.length ? previewAfter.dnsNameservers.join(', ') : '—' }}
                </div>
              </div>
            </div>
          </div>

          <div class="subnet-preview-usage" data-testid="preview-usage">
            <div class="subnet-diff-label">{{ tr('新的使用量') }}</div>
            <div class="subnet-usage-text">
              {{ tr('已用 {used} / {total}（可用 {free}）', { used: preview.usage.used, total: preview.usage.poolSize, free: preview.usage.free }) }}
            </div>
            <el-progress
              :percentage="usagePercent(preview.usage)"
              :status="usageProgressStatus(preview.usage)"
              :stroke-width="8"
            />
          </div>

          <!-- Errors (Red, with IPs) -->
          <div v-if="previewHasErrors" class="subnet-issue-box is-error" data-testid="preview-errors">
            <div class="subnet-issue-title">{{ tr('無法送出：請先排除以下錯誤') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in previewErrors" :key="`err-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                  {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                </div>
              </li>
            </ul>
            <div v-if="previewHasDigestError" class="subnet-stale-action">
              <el-button
                size="small"
                type="primary"
                data-testid="deploy-subnet-stale-reload"
                @click="onReloadAfterStale"
              >
                {{ tr('重新載入') }}
              </el-button>
            </div>
          </div>

          <!-- Warnings (Yellow, with IPs) -->
          <div v-if="previewWarnings.length" class="subnet-issue-box is-warning" data-testid="preview-warnings">
            <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in previewWarnings" :key="`warn-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                  {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                </div>
                <div
                  v-if="issue.code === 'USED_IP_OUTSIDE_RANGE'"
                  class="subnet-outside-range-note"
                  data-testid="preview-outside-range-note"
                >
                  {{ outsideRangeText }}
                </div>
              </li>
            </ul>
            <ul v-if="outsideRangeRows.length" class="subnet-issue-list" data-testid="preview-outside-range-rows">
              <li v-for="row in outsideRangeRows" :key="`outside-${row.ip}`" class="subnet-issue-ips mono">
                {{ row.ip }}（{{ row.nodeName || tr('其他') }}）
              </li>
            </ul>
          </div>

          <!-- Confirmation Checkbox (only when preview passed without errors) -->
          <div v-if="canConfirmPreview" class="subnet-confirm-box">
            <el-checkbox
              v-model="confirmed"
              :disabled="submitting"
              data-testid="deploy-subnet-confirm-checkbox"
            >
              <span class="subnet-confirm-text">
                {{ tr('我了解這會改變之後部署使用的網路設定，已部署的機器不會自動更新') }}
              </span>
            </el-checkbox>
            <el-checkbox
              v-if="requiresOutsideAck"
              v-model="outsideAck"
              :disabled="submitting"
              data-testid="deploy-subnet-outside-ack"
              class="subnet-outside-ack"
            >
              <span class="subnet-confirm-text">{{ tr('我了解上列機器 IP 將位於範圍外') }}</span>
            </el-checkbox>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="deploy-subnet-cancel"
            :disabled="previewing || submitting"
            @click="closeEditDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            data-testid="deploy-subnet-preview"
            :loading="previewing"
            :disabled="!allDraftsValid || previewing || submitting"
            @click="onPreviewPools"
          >
            {{ tr('預覽') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="deploy-subnet-submit"
            :loading="submitting"
            :disabled="!canSubmit"
            @click="onSubmitPools"
          >
            {{ tr('確認送出') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- Delete Stale Port Confirmation Dialog -->
    <el-dialog
      v-model="deleteOpen"
      :title="tr('刪除殘留 Port')"
      width="min(520px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!deletingPort"
      :show-close="!deletingPort"
      data-testid="port-delete-dialog"
      @closed="onDeleteDialogClosed"
    >
      <div v-if="deleteTarget" class="subnet-dialog-body">
        <div class="subnet-delete-summary" data-testid="port-delete-summary">
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('IP') }}</span>
            <span class="mono subnet-delete-val" data-testid="port-delete-ip">{{ deleteTarget.ip }}</span>
          </div>
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('Port ID') }}</span>
            <span class="mono subnet-delete-val" data-testid="port-delete-id">{{ deleteTarget.portId }}</span>
          </div>
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('所屬') }}</span>
            <span class="subnet-delete-val">{{ portOwnerText(deleteTarget) }}</span>
          </div>
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('狀態') }}</span>
            <span class="subnet-delete-val">{{ deleteTarget.status || '—' }}</span>
          </div>
        </div>

        <div v-if="deleteErrors.length" class="subnet-issue-box is-error" data-testid="port-delete-error">
          <div class="subnet-issue-title">{{ tr('刪除失敗') }}</div>
          <ul class="subnet-issue-list">
            <li v-for="(issue, idx) in deleteErrors" :key="`derr-${idx}`">
              <div>{{ formatIssueLine(issue) }}</div>
              <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
              </div>
            </li>
          </ul>
        </div>

        <el-alert
          v-else-if="deleteErrorMessage"
          type="error"
          show-icon
          :closable="false"
          :title="tr('刪除失敗')"
          :description="deleteErrorMessage"
          data-testid="port-delete-error"
        />

        <div v-if="deleteWarnings.length" class="subnet-issue-box is-warning" data-testid="port-delete-warnings">
          <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
          <ul class="subnet-issue-list">
            <li v-for="(issue, idx) in deleteWarnings" :key="`dwarn-${idx}`">
              <div>{{ formatIssueLine(issue) }}</div>
              <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
              </div>
            </li>
          </ul>
        </div>

        <div class="subnet-confirm-box">
          <el-checkbox
            v-model="deleteConfirmed"
            :disabled="deletingPort"
            data-testid="port-delete-confirm-checkbox"
          >
            <span class="subnet-confirm-text">
              {{ tr('我了解此 port 將從 Neutron 刪除') }}
            </span>
          </el-checkbox>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="port-delete-cancel"
            :disabled="deletingPort"
            @click="closeDeleteDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="port-delete-submit"
            :loading="deletingPort"
            :disabled="!deleteConfirmed || deletingPort"
            @click="onConfirmDeletePort"
          >
            {{ tr('確認刪除') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- Create New Deploy Subnet Dialog -->
    <el-dialog
      v-model="createOpen"
      :title="tr('新增部署子網')"
      width="min(680px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!createPreviewing && !createSubmitting"
      :show-close="!createPreviewing && !createSubmitting"
      data-testid="deploy-subnet-create-dialog"
      @closed="onCreateDialogClosed"
    >
      <div class="subnet-dialog-body">
        <el-alert
          v-if="createDialogError"
          type="error"
          show-icon
          :closable="false"
          :title="tr('操作失敗')"
          :description="createDialogError"
          data-testid="create-subnet-dialog-error"
        />

        <div class="subnet-create-grid">
          <div class="subnet-editor-section">
            <label class="subnet-editor-label" for="create-subnet-name-input">{{ tr('子網名稱') }}</label>
            <el-input
              id="create-subnet-name-input"
              v-model="createName"
              maxlength="64"
              :placeholder="tr('例如 tenant-a-subnet')"
              :disabled="createPreviewing || createSubmitting"
              data-testid="create-subnet-name"
              @input="invalidateCreatePreview"
            />
            <div v-if="createValidation.nameError" class="subnet-inline-error" data-testid="create-subnet-name-error">
              {{ tr(createValidation.nameError) }}
            </div>
          </div>

          <div class="subnet-editor-section">
            <label class="subnet-editor-label" for="create-subnet-cidr-input">{{ tr('子網 CIDR') }}</label>
            <el-input
              id="create-subnet-cidr-input"
              v-model="createCidr"
              placeholder="10.20.30.0/24"
              :disabled="createPreviewing || createSubmitting"
              data-testid="create-subnet-cidr"
              @input="invalidateCreatePreview"
            />
            <div v-if="createValidation.cidrError" class="subnet-inline-error" data-testid="create-subnet-cidr-error">
              {{ tr(createValidation.cidrError) }}
            </div>
          </div>
        </div>

        <!-- Allocation Pools -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <span class="subnet-editor-label">{{ tr('分配範圍') }}</span>
            <el-button
              size="small"
              data-testid="create-pool-add"
              :disabled="createPreviewing || createSubmitting"
              @click="addCreatePoolRow"
            >
              {{ tr('新增區段') }}
            </el-button>
          </div>

          <div v-if="createValidation.poolsGlobalError" class="subnet-inline-error">
            {{ tr(createValidation.poolsGlobalError) }}
          </div>

          <div
            v-for="(row, idx) in createPools"
            :key="row.key"
            class="subnet-pool-editor-item"
            :data-testid="`create-pool-row-${idx}`"
          >
            <div class="subnet-pool-row">
              <el-input
                v-model="row.start"
                :placeholder="tr('起始 IP')"
                :aria-label="tr('起始 IP')"
                :disabled="createPreviewing || createSubmitting"
                :data-testid="`create-pool-start-${idx}`"
                @input="invalidateCreatePreview"
              />
              <span class="subnet-pool-sep" aria-hidden="true">–</span>
              <el-input
                v-model="row.end"
                :placeholder="tr('結束 IP')"
                :aria-label="tr('結束 IP')"
                :disabled="createPreviewing || createSubmitting"
                :data-testid="`create-pool-end-${idx}`"
                @input="invalidateCreatePreview"
              />
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="createPools.length <= 1 || createPreviewing || createSubmitting"
                :data-testid="`create-pool-remove-${idx}`"
                @click="removeCreatePoolRow(idx)"
              >
                {{ tr('刪除區段') }}
              </el-button>
            </div>
            <div
              v-if="createValidation.poolRowErrors[idx]?.length"
              class="subnet-inline-error"
              :data-testid="`create-pool-row-error-${idx}`"
            >
              {{ formatRowErrors(createValidation.poolRowErrors[idx]!) }}
            </div>
          </div>

          <p
            v-if="createReserved.dhcp && createReserved.metadata"
            class="op-note subnet-system-hint"
            data-testid="create-pool-system-hint"
          >
            {{ tr('最後兩個位址 {dhcp}、{metadata} 將固定給 DHCP 與 metadata，不分配給機器', { dhcp: createReserved.dhcp, metadata: createReserved.metadata }) }}
          </p>
          <p v-else class="op-note subnet-system-hint" data-testid="create-pool-system-hint-empty">
            {{ tr('每一段範圍的最後兩個位址會保留給 DHCP 與 metadata 系統 port，不分配給機器；最高一段至少需要 3 個位址。') }}
          </p>
        </div>

        <!-- Gateway -->
        <div class="subnet-editor-section">
          <label class="subnet-editor-label" for="create-subnet-gateway-input">{{ tr('閘道（Gateway）') }}</label>
          <el-input
            id="create-subnet-gateway-input"
            v-model="createGateway"
            placeholder="10.20.30.254"
            :disabled="createPreviewing || createSubmitting"
            data-testid="create-subnet-gateway"
            @input="invalidateCreatePreview"
          />
          <div v-if="createValidation.gatewayError" class="subnet-inline-error" data-testid="create-subnet-gateway-error">
            {{ tr(createValidation.gatewayError) }}
          </div>
        </div>

        <!-- DNS Servers -->
        <div class="subnet-editor-section">
          <div class="subnet-editor-head">
            <span class="subnet-editor-label">{{ tr('DNS 伺服器（最多 3 個）') }}</span>
            <el-button
              size="small"
              data-testid="create-dns-add"
              :disabled="createDns.length >= MAX_DNS_SERVERS || createPreviewing || createSubmitting"
              @click="addCreateDnsRow"
            >
              {{ tr('新增 DNS') }}
            </el-button>
          </div>
          <div v-if="createValidation.dnsGlobalError" class="subnet-inline-error">
            {{ tr(createValidation.dnsGlobalError) }}
          </div>
          <div v-if="!createDns.length" class="subnet-muted">
            {{ tr('未設定 DNS 伺服器；可按「新增 DNS」加入。') }}
          </div>
          <div
            v-for="(row, idx) in createDns"
            :key="row.key"
            class="subnet-pool-editor-item"
            :data-testid="`create-dns-row-${idx}`"
          >
            <div class="subnet-dns-row">
              <el-input
                v-model="row.value"
                :placeholder="tr('DNS IP，例如 8.8.8.8')"
                :aria-label="tr('DNS')"
                :disabled="createPreviewing || createSubmitting"
                :data-testid="`create-dns-input-${idx}`"
                @input="invalidateCreatePreview"
              />
              <el-button
                size="small"
                type="danger"
                plain
                :disabled="createPreviewing || createSubmitting"
                :data-testid="`create-dns-remove-${idx}`"
                @click="removeCreateDnsRow(idx)"
              >
                {{ tr('刪除') }}
              </el-button>
            </div>
            <div v-if="createValidation.dnsRowErrors[idx]" class="subnet-inline-error">
              {{ tr(createValidation.dnsRowErrors[idx]!) }}
            </div>
          </div>
        </div>

        <!-- Create Preview Result -->
        <div v-if="createPreview" class="subnet-preview-section" data-testid="create-subnet-preview-result">
          <div class="subnet-preview-title">{{ tr('預覽結果') }}</div>
          <div v-if="createPreview.subnet" class="subnet-delete-summary" data-testid="create-subnet-preview-summary">
            <div class="subnet-delete-row">
              <span class="subnet-delete-label">{{ tr('子網名稱') }}</span>
              <span class="subnet-delete-val">{{ createPreview.subnet.name }}</span>
            </div>
            <div class="subnet-delete-row">
              <span class="subnet-delete-label">{{ tr('CIDR') }}</span>
              <span class="mono subnet-delete-val">{{ createPreview.subnet.cidr }}</span>
            </div>
            <div class="subnet-delete-row">
              <span class="subnet-delete-label">{{ tr('閘道（Gateway）') }}</span>
              <span class="mono subnet-delete-val">{{ createPreview.subnet.gatewayIp || '—' }}</span>
            </div>
            <div class="subnet-delete-row">
              <span class="subnet-delete-label">{{ tr('DNS') }}</span>
              <span class="mono subnet-delete-val">
                {{ createPreview.subnet.dnsNameservers?.length ? createPreview.subnet.dnsNameservers.join(', ') : '—' }}
              </span>
            </div>
            <div class="subnet-delete-row">
              <span class="subnet-delete-label">{{ tr('預估可配置 IP 數') }}</span>
              <span class="mono subnet-delete-val" data-testid="create-subnet-preview-pool-size">
                {{ createPreview.usage.poolSize }}
              </span>
            </div>
          </div>

          <div v-if="createPreviewHasErrors" class="subnet-issue-box is-error" data-testid="create-subnet-preview-errors">
            <div class="subnet-issue-title">{{ tr('無法送出：請先排除以下錯誤') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in createPreviewErrors" :key="`cerr-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                  {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                </div>
              </li>
            </ul>
          </div>

          <div v-if="createPreviewWarnings.length" class="subnet-issue-box is-warning" data-testid="create-subnet-preview-warnings">
            <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
            <ul class="subnet-issue-list">
              <li v-for="(issue, idx) in createPreviewWarnings" :key="`cwarn-${idx}`">
                <div>{{ formatIssueLine(issue) }}</div>
                <div
                  v-if="issue.code === 'USED_IP_OUTSIDE_RANGE'"
                  class="subnet-outside-range-note"
                  data-testid="create-subnet-outside-range-note"
                >
                  {{ outsideRangeText }}
                </div>
              </li>
            </ul>
            <ul v-if="createOutsideRangeRows.length" class="subnet-issue-list" data-testid="create-subnet-outside-range-rows">
              <li v-for="row in createOutsideRangeRows" :key="`coutside-${row.ip}`" class="subnet-issue-ips mono">
                {{ row.ip }}（{{ row.nodeName || tr('其他') }}）
              </li>
            </ul>
          </div>

          <div v-if="canConfirmCreate" class="subnet-confirm-box">
            <el-checkbox
              v-model="createConfirmed"
              :disabled="createSubmitting"
              data-testid="create-subnet-confirm-checkbox"
            >
              <span class="subnet-confirm-text">
                {{ tr('我了解新增子網將在佈建網路建立新的 L3 網段，請確認交換器與閘道已配置對應路由') }}
              </span>
            </el-checkbox>
            <el-checkbox
              v-if="createRequiresOutsideAck"
              v-model="createOutsideAck"
              :disabled="createSubmitting"
              data-testid="create-subnet-outside-ack"
              class="subnet-outside-ack"
            >
              <span class="subnet-confirm-text">{{ tr('我了解上列機器 IP 將位於範圍外') }}</span>
            </el-checkbox>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="create-subnet-cancel"
            :disabled="createPreviewing || createSubmitting"
            @click="closeCreateDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            data-testid="create-subnet-preview"
            :loading="createPreviewing"
            :disabled="!createValidation.valid || createPreviewing || createSubmitting"
            @click="onPreviewCreateSubnet"
          >
            {{ tr('預覽新增子網') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="create-subnet-submit"
            :loading="createSubmitting"
            :disabled="!canSubmitCreate"
            @click="onSubmitCreateSubnet"
          >
            {{ tr('確認建立子網') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- Pin System Ports Dialog (T188): preview → confirm → pin -->
    <el-dialog
      v-model="pinPreviewOpen"
      :title="tr('固定系統 port 位址')"
      width="min(680px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!pinPreviewing && !pinSubmitting"
      :show-close="!pinPreviewing && !pinSubmitting"
      data-testid="deploy-subnet-pin-dialog"
      @closed="onPinDialogClosed"
    >
      <div class="subnet-dialog-body">
        <div class="subnet-dialog-meta">
          {{ tr('把 DHCP 與 metadata 系統 port 固定到操作者範圍最高一段的最後兩個位址；這兩個位址會移出 Neutron 分配範圍。') }}
        </div>

        <el-alert
          v-if="pinDialogError"
          type="error"
          show-icon
          :closable="false"
          :title="tr('操作失敗')"
          :description="pinDialogError"
          data-testid="deploy-subnet-pin-dialog-error"
        />

        <div v-if="pinPreviewing" class="subnet-loading" data-testid="deploy-subnet-pin-loading">
          {{ tr('正在計算系統 port 位址…') }}
        </div>

        <template v-if="pinPreviewData">
          <div class="subnet-preview-section" data-testid="deploy-subnet-pin-preview-result">
            <div class="subnet-preview-title">{{ tr('預覽結果') }}</div>

            <div class="subnet-preview-diff">
              <div class="subnet-diff-card" data-testid="pin-preview-before">
                <div class="subnet-diff-label">{{ tr('修改前') }}</div>
                <div class="subnet-diff-group">
                  <div class="subnet-diff-sublabel">{{ tr('操作者範圍（修改前）') }}</div>
                  <div class="subnet-pool-tags">
                    <span
                      v-for="(pool, idx) in pinPreviewBefore.pools"
                      :key="`pb-${idx}`"
                      class="subnet-pool-chip mono"
                    >
                      {{ formatPool(pool) }}
                    </span>
                    <span v-if="!pinPreviewBefore.pools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                  </div>
                </div>
              </div>

              <div class="subnet-diff-card is-after" data-testid="pin-preview-after">
                <div class="subnet-diff-label">{{ tr('修改後') }}</div>
                <div class="subnet-diff-group">
                  <div class="subnet-diff-sublabel">{{ tr('操作者範圍') }}</div>
                  <div class="subnet-pool-tags" data-testid="pin-preview-after-operator-pools">
                    <span
                      v-for="(pool, idx) in pinPreviewAfterOperatorPools"
                      :key="`pa-${idx}`"
                      class="subnet-pool-chip mono"
                    >
                      {{ formatPool(pool) }}
                    </span>
                    <span v-if="!pinPreviewAfterOperatorPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                  </div>
                </div>
                <div class="subnet-diff-group">
                  <div class="subnet-diff-sublabel">{{ tr('Neutron 分配範圍') }}</div>
                  <div class="subnet-pool-tags" data-testid="pin-preview-after-neutron-pools">
                    <span
                      v-for="(pool, idx) in pinPreviewAfterNeutronPools"
                      :key="`pn-${idx}`"
                      class="subnet-pool-chip mono"
                    >
                      {{ formatPool(pool) }}
                    </span>
                    <span v-if="!pinPreviewAfterNeutronPools.length" class="subnet-muted">{{ tr('未設定') }}</span>
                  </div>
                </div>
                <div v-if="pinPreviewSystemIps" class="subnet-diff-group" data-testid="pin-preview-system-ips">
                  <div class="subnet-diff-sublabel">{{ tr('系統 port 位址') }}</div>
                  <div class="subnet-diff-val mono">
                    {{ tr('DHCP：{dhcp}　·　metadata：{metadata}', { dhcp: pinPreviewSystemIps.dhcp, metadata: pinPreviewSystemIps.metadata }) }}
                  </div>
                </div>
              </div>
            </div>

            <div v-if="pinPreviewErrors.length" class="subnet-issue-box is-error" data-testid="pin-preview-errors">
              <div class="subnet-issue-title">{{ tr('無法送出：請先排除以下錯誤') }}</div>
              <ul class="subnet-issue-list">
                <li v-for="(issue, idx) in pinPreviewErrors" :key="`pinerr-${idx}`">
                  <div>{{ formatIssueLine(issue) }}</div>
                  <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                    {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                  </div>
                </li>
              </ul>
            </div>

            <div v-if="pinPreviewWarnings.length" class="subnet-issue-box is-warning" data-testid="pin-preview-warnings">
              <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
              <ul class="subnet-issue-list">
                <li v-for="(issue, idx) in pinPreviewWarnings" :key="`pinwarn-${idx}`">
                  <div>{{ formatIssueLine(issue) }}</div>
                  <div v-if="issue.ips?.length" class="subnet-issue-ips mono">
                    {{ tr('相關 IP：{ips}', { ips: issue.ips.join(', ') }) }}
                  </div>
                </li>
              </ul>
            </div>

            <div v-if="canConfirmPin" class="subnet-confirm-box">
              <el-checkbox
                v-model="pinConfirmed"
                :disabled="pinSubmitting"
                data-testid="deploy-subnet-pin-confirm-checkbox"
              >
                <span class="subnet-confirm-text">
                  {{ tr('我了解系統 port 位址會改為上述保留位址，並從 Neutron 分配範圍移出') }}
                </span>
              </el-checkbox>
            </div>
          </div>
        </template>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="deploy-subnet-pin-cancel"
            :disabled="pinPreviewing || pinSubmitting"
            @click="closePinPreviewDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="deploy-subnet-pin-submit"
            :loading="pinSubmitting"
            :disabled="!canSubmitPin"
            @click="onConfirmPin"
          >
            {{ tr('確認固定') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- Delete Secondary Subnet Dialog -->
    <el-dialog
      v-model="deleteSubnetOpen"
      :title="tr('刪除子網')"
      width="min(520px, 94vw)"
      :close-on-click-modal="false"
      :close-on-press-escape="!deletingSubnet"
      :show-close="!deletingSubnet"
      data-testid="subnet-delete-dialog"
      @closed="onDeleteSubnetDialogClosed"
    >
      <div v-if="data" class="subnet-dialog-body">
        <div class="subnet-delete-summary" data-testid="subnet-delete-summary">
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('子網名稱') }}</span>
            <span class="subnet-delete-val" data-testid="subnet-delete-name">{{ data.subnet.name || data.subnet.id }}</span>
          </div>
          <div class="subnet-delete-row">
            <span class="subnet-delete-label">{{ tr('CIDR') }}</span>
            <span class="mono subnet-delete-val" data-testid="subnet-delete-cidr">{{ data.subnet.cidr }}</span>
          </div>
        </div>

        <div v-if="deleteSubnetErrors.length" class="subnet-issue-box is-error" data-testid="subnet-delete-error">
          <div class="subnet-issue-title">{{ tr('刪除失敗') }}</div>
          <ul class="subnet-issue-list">
            <li v-for="(issue, idx) in deleteSubnetErrors" :key="`dserr-${idx}`">
              <div>{{ formatIssueLine(issue) }}</div>
            </li>
          </ul>
        </div>

        <el-alert
          v-else-if="deleteSubnetErrorMessage"
          type="error"
          show-icon
          :closable="false"
          :title="tr('刪除失敗')"
          :description="deleteSubnetErrorMessage"
          data-testid="subnet-delete-error"
        />

        <div v-if="deleteSubnetWarnings.length" class="subnet-issue-box is-warning">
          <div class="subnet-issue-title">{{ tr('注意事項（警告）') }}</div>
          <ul class="subnet-issue-list">
            <li v-for="(issue, idx) in deleteSubnetWarnings" :key="`dswarn-${idx}`">
              <div>{{ formatIssueLine(issue) }}</div>
            </li>
          </ul>
        </div>

        <div class="subnet-confirm-box">
          <el-checkbox
            v-model="deleteSubnetConfirmed"
            :disabled="deletingSubnet"
            data-testid="subnet-delete-confirm-checkbox"
          >
            <span class="subnet-confirm-text">
              {{ tr('我了解此子網將從 Neutron 永久刪除') }}
            </span>
          </el-checkbox>
        </div>
      </div>

      <template #footer>
        <div class="dialog-foot">
          <el-button
            data-testid="subnet-delete-cancel"
            :disabled="deletingSubnet"
            @click="closeDeleteSubnetDialog"
          >
            {{ tr('取消') }}
          </el-button>
          <el-button
            type="danger"
            data-testid="subnet-delete-submit"
            :loading="deletingSubnet"
            :disabled="!deleteSubnetConfirmed || deletingSubnet"
            @click="onConfirmDeleteSubnet"
          >
            {{ tr('確認刪除子網') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.deploy-subnet-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  max-width: 100%;
}
.deploy-subnet-root > .panel-card {
  margin-bottom: 0;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}
.subnet-panel-head {
  gap: 10px;
  flex-wrap: wrap;
}
.subnet-head-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.subnet-head-sub {
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.head-actions .el-button {
  margin-left: 0;
}
.subnet-loading {
  padding: 16px 0;
  font-size: 13px;
  color: var(--muted);
}
.subnet-summary-warnings {
  margin-bottom: 12px;
}
.subnet-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
  min-width: 0;
}
.subnet-stat {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  min-width: 0;
}
.subnet-stat.is-mismatch-card {
  border-color: var(--warn-fg);
  background: var(--warn-bg);
}
.subnet-stat-wide {
  grid-column: span 2;
}
.subnet-stat-label {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 4px;
}
.subnet-stat-value {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-cd-meta {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.subnet-cd-meta.is-mismatch {
  color: var(--warn-fg);
}
.subnet-pool-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.subnet-pool-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.subnet-muted {
  color: var(--muted);
  font-size: 13px;
}
.subnet-usage-text {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 6px;
}
.subnet-usage-bar {
  width: 100%;
}
.subnet-table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
}
.subnet-port-machine {
  font-weight: 600;
}
:deep(.subnet-row-out-of-pool > td.el-table__cell) {
  background-color: var(--warn-bg) !important;
}
.port-block-details {
  font-size: 12px;
  color: var(--muted);
}
.port-block-summary {
  cursor: pointer;
  color: var(--muted);
  user-select: none;
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}
.port-block-summary::-webkit-details-marker {
  display: none;
}
.port-block-text {
  margin-top: 4px;
  color: var(--text);
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
}
.subnet-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.subnet-dialog-meta {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-stale-action {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.subnet-editor-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.subnet-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.subnet-editor-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.subnet-pool-editor-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.subnet-pool-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.subnet-dns-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.subnet-pool-sep {
  color: var(--muted);
  font-weight: 600;
  text-align: center;
}
.subnet-inline-error {
  font-size: 12px;
  color: var(--err-fg);
  line-height: 1.4;
}
.subnet-preview-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.subnet-preview-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text);
}
.subnet-preview-diff {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.subnet-diff-card {
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.subnet-diff-card.is-after {
  background: var(--surface-tint);
}
.subnet-diff-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--muted);
}
.subnet-diff-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.subnet-diff-group.is-changed .subnet-diff-val {
  color: var(--active-fg);
  font-weight: 700;
}
.subnet-diff-sublabel {
  font-size: 11.5px;
  color: var(--muted);
}
.subnet-diff-val {
  font-size: 13px;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-preview-usage {
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.subnet-issue-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  font-size: 12.5px;
  line-height: 1.5;
}
.subnet-issue-box.is-error {
  background: var(--err-bg);
  border-color: var(--err-fg);
  color: var(--err-fg);
}
.subnet-issue-box.is-warning {
  background: var(--warn-bg);
  border-color: var(--warn-fg);
  color: var(--warn-fg);
}
.subnet-issue-title {
  font-weight: 700;
  margin-bottom: 4px;
}
.subnet-issue-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.subnet-issue-ips {
  font-size: 12px;
  overflow-wrap: anywhere;
}
.subnet-confirm-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.subnet-confirm-box :deep(.el-checkbox) {
  height: auto;
  align-items: flex-start;
  white-space: normal;
}
.subnet-confirm-box :deep(.el-checkbox__input) {
  margin-top: 3px;
}
.subnet-confirm-box :deep(.el-checkbox__label) {
  white-space: normal;
  line-height: 1.45;
  color: var(--text);
}
.subnet-outside-ack {
  margin-top: 4px;
}
.subnet-outside-range-note {
  margin-top: 4px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.subnet-delete-summary {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
}
.subnet-delete-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.subnet-delete-label {
  font-size: 12px;
  color: var(--muted);
}
.subnet-delete-val {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.dialog-foot {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.dialog-foot .el-button {
  margin-left: 0;
}
.subnet-switcher {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}
.subnet-tab-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  min-width: 190px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.subnet-tab-card:hover:not(:disabled) {
  border-color: var(--active-fg);
}
.subnet-tab-card.is-active {
  border-color: var(--active-fg);
  background: var(--surface-tint);
  box-shadow: 0 0 0 1px var(--active-fg);
}
.subnet-tab-card:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.subnet-tab-top {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  flex-wrap: wrap;
}
.subnet-tab-name {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text);
  overflow-wrap: anywhere;
}
.subnet-tab-cidr {
  font-size: 12.5px;
  color: var(--text);
}
.subnet-tab-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}
.subnet-create-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.system-port-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 0;
  min-width: 0;
  font-size: 12.5px;
}
.system-port-row :deep(.el-tag) {
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
}
.system-port-ip,
.system-port-expected {
  overflow-wrap: anywhere;
}
.system-port-arrow {
  color: var(--muted);
}
.system-port-expected {
  font-weight: 600;
}
.system-port-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
  font-size: 12.5px;
  color: var(--muted);
}
.subnet-system-hint {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
}

@media (max-width: 640px) {
  .subnet-create-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .subnet-summary-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .subnet-stat-wide {
    grid-column: span 1;
  }
  .subnet-preview-diff {
    grid-template-columns: minmax(0, 1fr);
  }
  .subnet-pool-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .subnet-pool-sep {
    display: none;
  }
}
</style>
