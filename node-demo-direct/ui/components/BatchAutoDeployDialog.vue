<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { tr, locale } from '../i18n'
import { BATCH_REASON_LABELS as labels, formatIssue as formatIssueShared } from '../batch/labels'
import { formatResultError as safeErrorMessageShared, fmtTime as fmtTimeShared } from '../batch/format'
import { demoApi, operationId, type DeploySubnetSummary } from '../client'
import BatchConfigDriveTemplatePicker from './BatchConfigDriveTemplatePicker.vue'
import ConsentGates from './shared/ConsentGates.vue'
import RaidMemberPicker from './shared/RaidMemberPicker.vue'
import StorageModeSelect from './shared/StorageModeSelect.vue'
import { isPrivateV4, parseIpv4 } from '../ip-utils'
import { batchWorkset } from '../batch/workset'
import { findSubnetForIp, formatSubnetPoolsText, isIpv4InCidr, normalizePoolList } from '../deploy-subnet-utils'
import type {
  BatchAutoDeployConfirmRequest,
  BatchAutoDeployMember,
  BatchAutoDeployPlan,
  BatchAutoDeployPreflightNode,
  BatchAutoDeployRequest,
  BatchNamingRule,
  BatchPreflightIssue,
  DemoState,
  Disk,
  OsImage,
  StorageMode,
  StorageTarget,
} from '../../contracts/demo-api'

type AutoDeployPlanView = Omit<BatchAutoDeployPlan, 'members'> & {
  members: Array<BatchAutoDeployMember & { startCycleRequired?: boolean }>
}

const props = withDefaults(
  defineProps<{
    open: boolean
    assets: DemoState['assets']
    catalog: DemoState['catalog']
    defaultTemplate: string
    hardwareEnabled: boolean
    batchIpEnabled?: boolean
    batchApproveEnabled?: boolean
    busy: boolean
    loadingImages: boolean
  }>(),
  {
    batchIpEnabled: false,
    batchApproveEnabled: false,
  },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', chainId: string): void
  (e: 'select-node', nodeUuid: string): void
  (e: 'refresh-images'): void
  (e: 'open-approve', nodeUuids: string[]): void
}>()

const BATCH_REASON_LABELS = labels

const formatIssue = (issue: BatchPreflightIssue) => formatIssueShared(issue, tr)
const safeErrorMessage = (err: unknown) => safeErrorMessageShared(err, tr)
const fmtTime = (value: string | null | undefined) => fmtTimeShared(value, tr, () => locale.value)

function formatSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return ''
  const giB = Math.round(sizeBytes / (1024 * 1024 * 1024))
  return giB >= 1000 ? `${(giB / 1024).toFixed(1)} TB` : `${giB} GiB`
}

/* ---------- Step State ---------- */
const step = ref<'select' | 'preflight' | 'confirm'>('select')
const MAX_CONCURRENCY = 4
const MAX_NODES = 8

/* ---------- Step 1: Selection & Parameters ---------- */
const concurrency = ref(2)
const selectedImageId = ref('')
const selectedNodeMap = ref<Record<string, boolean>>({})
const selectedStorageModeMap = ref<Record<string, StorageMode | ''>>({})
const selectedTargetMap = ref<Record<string, string>>({})
const selectedRaidMembersMap = ref<Record<string, string[]>>({})
const namingMode = ref<'rule' | 'per-node'>('rule')
const namingPrefix = ref('')
const namingStartIndex = ref(1)
const namingPadWidth = ref(2)
const nodeHostnameMap = ref<Record<string, string>>({})
// Never persist template to localStorage / sessionStorage / URL or log to console.
const templateText = ref('')
const templatePending = ref(false)

// Mandatory Deployment IP & Subnet (Section 2)
const startIp = ref('')
const startIpOverflow = ref(false)
const nodeIpMap = ref<Record<string, string>>({})
const nodeSubnetMap = ref<Record<string, string>>({})
const manuallyEditedIp = ref<Record<string, boolean>>({})
const availableSubnets = ref<DeploySubnetSummary[]>([])
const primarySubnetId = ref('')

/* ---------- Step 2: Preflight Results ---------- */
const preflightNodes = ref<Map<string, BatchAutoDeployPreflightNode>>(new Map())
const preflightEligible = ref(false)
const preflightCheckedUuids = ref<string[]>([])
const preflightLoading = ref(false)

/* ---------- Step 3: Frozen Plan & Confirmation ---------- */
const frozenPlan = ref<AutoDeployPlanView | null>(null)
const confirmWindow = ref(false)
const confirmOverwrite = ref(false)
const confirmRelease = ref(false)
const planIdempotencyKey = ref('')
const dialogError = ref('')
const localBusy = ref(false)
const nowMs = ref(Date.now())
let countdownTimer: number | null = null
let requestSeq = 0

const anyBusy = computed(() => props.busy || localBusy.value)
const images = computed<OsImage[]>(() => props.catalog.images ?? [])
const selectedImage = computed<OsImage | undefined>(() => images.value.find(img => img.id === selectedImageId.value))

const allAssetIds = computed(() => props.assets.map(a => a.machine.id).filter(Boolean))
const allSelected = computed(() =>
  allAssetIds.value.length > 0 && allAssetIds.value.every(id => selectedNodeMap.value[id] === true),
)
const someSelected = computed(() =>
  !allSelected.value && allAssetIds.value.some(id => selectedNodeMap.value[id] === true),
)

function onToggleAll(value: unknown) {
  const checked = value === true
  const next = { ...selectedNodeMap.value }
  for (const id of allAssetIds.value) {
    next[id] = checked
  }
  selectedNodeMap.value = next
}

const selectedNodeUuids = computed(() =>
  props.assets.map(a => a.machine.id).filter(id => selectedNodeMap.value[id] === true),
)

const selectedAssets = computed(() =>
  props.assets.filter(a => selectedNodeMap.value[a.machine.id] === true),
)

function currentNodeIp(asset: DemoState['assets'][number]): string {
  return asset.machine.deploymentIp || asset.machine.managementIp || ''
}

/* ---------- Storage Target Helpers ---------- */
function serializeTarget(target: StorageTarget): string {
  return `${target.kind}:${[...target.memberWwns].sort().join('+')}`
}

function directTargets(disks: Disk[]): StorageTarget[] {
  return disks
    .filter(d => typeof d.wwn === 'string' && d.wwn.trim())
    .map(d => ({ kind: 'disk' as const, memberWwns: [d.wwn] }))
}

function raidMemberWwns(disks: Disk[]): string[] {
  return [...new Set(disks.map(disk => disk.wwn).filter(wwn => typeof wwn === 'string' && wwn.trim()))]
}

function formatDiskShort(wwn: string, disks: Disk[]): string {
  const d = disks.find(x => x.wwn === wwn)
  const shortWwn = wwn.length > 10 ? `…${wwn.slice(-10)}` : wwn
  if (!d) return shortWwn
  const sizeText = formatSize(d.sizeBytes)
  return [d.model, d.serial, sizeText, shortWwn].filter(Boolean).join(' · ')
}

function resolveChosenTarget(nodeUuid: string, mode: StorageMode | '', disks: Disk[]): StorageTarget | null {
  if (mode === 'raid1') {
    const members = selectedRaidMembersMap.value[nodeUuid] ?? []
    if (members.length !== 2 || members[0] === members[1]) return null
    const candidates = raidMemberWwns(disks)
    if (!members.every(wwn => candidates.includes(wwn))) return null
    return { kind: 'raid', memberWwns: [...members].sort() }
  }
  if (mode !== 'direct') return null
  const options = directTargets(disks)
  if (options.length === 1) {
    return options[0]!
  }
  const key = selectedTargetMap.value[nodeUuid]
  if (!key) return null
  return options.find(t => serializeTarget(t) === key) ?? null
}

function onModeChange(nodeUuid: string, newMode: StorageMode | '') {
  selectedTargetMap.value[nodeUuid] = ''
  selectedRaidMembersMap.value[nodeUuid] = []
  if (newMode === 'direct') {
    const asset = props.assets.find(a => a.machine.id === nodeUuid)
    const options = asset ? directTargets(asset.machine.disks) : []
    if (options.length === 1) {
      selectedTargetMap.value[nodeUuid] = serializeTarget(options[0]!)
    }
  }
}

/* ---------- Q2: apply one storage mode to the whole selection ---------- */
// Explicit operator action (plan §7 Q2): direct fills every selected machine and
// clears its target/members; raid1 only touches machines with ≥2 candidate
// disks and deliberately leaves member picking per machine (no auto-picking).
// Opening the dialog still defaults every machine to no mode.
function applyModeTargets(): string[] {
  return selectedNodeUuids.value.length ? selectedNodeUuids.value : [...allAssetIds.value]
}

function applyModeDirect() {
  const nextModes = { ...selectedStorageModeMap.value }
  const nextTargets = { ...selectedTargetMap.value }
  const nextMembers = { ...selectedRaidMembersMap.value }
  for (const nodeUuid of applyModeTargets()) {
    const asset = props.assets.find(a => a.machine.id === nodeUuid)
    if (!asset?.machine.disks.length) continue
    nextModes[nodeUuid] = 'direct'
    nextTargets[nodeUuid] = ''
    nextMembers[nodeUuid] = []
    const options = directTargets(asset.machine.disks)
    if (options.length === 1) {
      nextTargets[nodeUuid] = serializeTarget(options[0]!)
    }
  }
  selectedStorageModeMap.value = nextModes
  selectedTargetMap.value = nextTargets
  selectedRaidMembersMap.value = nextMembers
  invalidatePlan()
}

function applyModeRaid1() {
  const nextModes = { ...selectedStorageModeMap.value }
  const nextTargets = { ...selectedTargetMap.value }
  const nextMembers = { ...selectedRaidMembersMap.value }
  for (const nodeUuid of applyModeTargets()) {
    const asset = props.assets.find(a => a.machine.id === nodeUuid)
    // Only machines with ≥2 candidate disks become raid1; others stay untouched.
    if (!asset || raidMemberWwns(asset.machine.disks).length < 2) continue
    nextModes[nodeUuid] = 'raid1'
    nextTargets[nodeUuid] = ''
    // Stale member picks (picked under an older mode) reset with the mode change,
    // matching the per-node onModeChange behavior; the operator still picks 2
    // per machine — nothing is auto-selected.
    nextMembers[nodeUuid] = []
  }
  selectedStorageModeMap.value = nextModes
  selectedTargetMap.value = nextTargets
  selectedRaidMembersMap.value = nextMembers
  invalidatePlan()
}

function subnetById(id?: string | null): DeploySubnetSummary | null {
  if (!id) return null
  return availableSubnets.value.find(s => s.id === id) ?? null
}

function defaultSubnetIdForAsset(asset: DemoState['assets'][number]): string {
  if (asset.machine.subnetId && availableSubnets.value.some(s => s.id === asset.machine.subnetId)) {
    return asset.machine.subnetId
  }
  const curIp = currentNodeIp(asset)
  if (curIp && availableSubnets.value.length) {
    const matched = findSubnetForIp(curIp, availableSubnets.value)
    if (matched) return matched.id
  }
  return primarySubnetId.value || availableSubnets.value[0]?.id || ''
}

function seedNodeIpDefaults() {
  const nextIps = { ...nodeIpMap.value }
  for (const asset of props.assets) {
    const id = asset.machine.id
    if (nextIps[id] === undefined) {
      nextIps[id] = currentNodeIp(asset)
    }
  }
  nodeIpMap.value = nextIps
}

function resetNodeIp(asset: DemoState['assets'][number]) {
  const id = asset.machine.id
  nodeIpMap.value[id] = currentNodeIp(asset)
  manuallyEditedIp.value[id] = false
  if (availableSubnets.value.length) {
    nodeSubnetMap.value[id] = defaultSubnetIdForAsset(asset)
  }
}

function autoMatchSubnetForNode(uuid: string, ip: string) {
  if (!availableSubnets.value.length || !ip.trim()) return
  const matched = findSubnetForIp(ip, availableSubnets.value)
  if (matched) {
    nodeSubnetMap.value[uuid] = matched.id
  }
}

async function loadAvailableSubnets() {
  try {
    const res = await demoApi.deploySubnet()
    if (!props.open || !res || typeof res !== 'object') return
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
    primarySubnetId.value = res.primarySubnetId || list[0]?.id || ''
    for (const asset of props.assets) {
      const id = asset.machine.id
      if (!nodeSubnetMap.value[id]) {
        nodeSubnetMap.value[id] = defaultSubnetIdForAsset(asset)
      }
    }
  } catch {
    availableSubnets.value = []
    primarySubnetId.value = ''
  }
}

/* ---------- IP Increment Helpers ---------- */
function applyStartIp(force = true) {
  startIpOverflow.value = false
  const parsed = parseIpv4(startIp.value)
  if (!parsed) return
  const [a, b, c, d] = parsed
  const selected = props.assets.filter(asset => selectedNodeMap.value[asset.machine.id] === true)
  let offset = 0
  for (const asset of selected) {
    const uuid = asset.machine.id
    const nextLast = d + offset
    if (nextLast > 254) {
      startIpOverflow.value = true
      break
    }
    if (force || !manuallyEditedIp.value[uuid]) {
      const nextIp = `${a}.${b}.${c}.${nextLast}`
      nodeIpMap.value[uuid] = nextIp
      autoMatchSubnetForNode(uuid, nextIp)
    }
    offset++
  }
  if (force) {
    for (const asset of selected) {
      manuallyEditedIp.value[asset.machine.id] = false
    }
  }
}

function onStartIpInput() {
  if (parseIpv4(startIp.value)) {
    applyStartIp(false)
  }
}

function onNodeIpInput(uuid: string) {
  manuallyEditedIp.value[uuid] = true
  const raw = nodeIpMap.value[uuid]?.trim() ?? ''
  if (raw) {
    autoMatchSubnetForNode(uuid, raw)
  }
}

function isUnchangedIp(asset: DemoState['assets'][number]): boolean {
  const custom = nodeIpMap.value[asset.machine.id]?.trim() ?? ''
  const base = currentNodeIp(asset)
  const ipSame = Boolean(custom && custom === base)
  const chosenSubnet = nodeSubnetMap.value[asset.machine.id]?.trim() || ''
  const baseSubnet = defaultSubnetIdForAsset(asset)
  const subnetSame = !availableSubnets.value.length || !chosenSubnet || !baseSubnet || chosenSubnet === baseSubnet
  return ipSame && subnetSame
}

function isMissingNodeIp(nodeUuid: string): boolean {
  if (!props.batchIpEnabled) return false
  return !(nodeIpMap.value[nodeUuid]?.trim())
}

function isInvalidNodeIp(nodeUuid: string): boolean {
  if (!props.batchIpEnabled) return false
  const custom = nodeIpMap.value[nodeUuid]?.trim() ?? ''
  if (!custom) return false
  return !isPrivateV4(custom)
}

function isMissingNodeSubnet(nodeUuid: string): boolean {
  if (!props.batchIpEnabled || !availableSubnets.value.length) return false
  return !(nodeSubnetMap.value[nodeUuid]?.trim())
}

function isIpOutsideSubnet(nodeUuid: string): boolean {
  if (!props.batchIpEnabled || !availableSubnets.value.length) return false
  const custom = nodeIpMap.value[nodeUuid]?.trim() ?? ''
  if (!custom || !isPrivateV4(custom)) return false
  const sub = subnetById(nodeSubnetMap.value[nodeUuid])
  if (!sub?.cidr) return false
  return !isIpv4InCidr(custom, sub.cidr)
}

function isDuplicateNodeIp(nodeUuid: string): boolean {
  if (!props.batchIpEnabled) return false
  if (!selectedNodeMap.value[nodeUuid]) return false
  const myIp = nodeIpMap.value[nodeUuid]?.trim() ?? ''
  if (!myIp) return false
  return selectedNodeUuids.value.some(otherId => {
    if (otherId === nodeUuid) return false
    return (nodeIpMap.value[otherId]?.trim() ?? '') === myIp
  })
}

function nodeIpValidationError(nodeUuid: string): string {
  if (!props.batchIpEnabled) return ''
  if (isMissingNodeIp(nodeUuid)) return tr('請填寫部署 IP')
  if (isInvalidNodeIp(nodeUuid)) return tr('請輸入私有 IPv4 位址')
  if (isDuplicateNodeIp(nodeUuid)) return tr('批次內重複 IP')
  if (isMissingNodeSubnet(nodeUuid)) return tr('請選擇部署子網')
  if (isIpOutsideSubnet(nodeUuid)) return tr('預定部署 IP 不在所選部署子網 CIDR 內。')
  return ''
}

const hasIpValidationErrors = computed(() =>
  props.batchIpEnabled && selectedNodeUuids.value.some(id => Boolean(nodeIpValidationError(id))),
)

const tooManySelected = computed(() => selectedNodeUuids.value.length > MAX_NODES)

const missingStorageSelection = computed(() => {
  for (const id of selectedNodeUuids.value) {
    const asset = props.assets.find(a => a.machine.id === id)
    if (!asset) return true
    const mode = selectedStorageModeMap.value[id]
    if (!mode) return true
    if (!resolveChosenTarget(id, mode, asset.machine.disks)) return true
  }
  return false
})

const canRunPreflight = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value || templatePending.value) return false
  if (!selectedNodeUuids.value.length || tooManySelected.value) return false
  if (!selectedImageId.value || !templateText.value.trim()) return false
  if (missingStorageSelection.value) return false
  if (hasIpValidationErrors.value) return false
  return true
})

const unapprovedPreflightUuids = computed(() =>
  preflightCheckedUuids.value.filter(uuid =>
    preflightNodes.value.get(uuid)?.reasons?.some(r => r.code === 'AUTO_DISKS_NOT_APPROVED'),
  ),
)

function onGotoApprove(fallbackUuid: string) {
  const targets = unapprovedPreflightUuids.value.length ? [...unapprovedPreflightUuids.value] : [fallbackUuid]
  emit('open-approve', targets)
}

/* ---------- Countdown & Confirmation ---------- */
function stopCountdown() {
  if (countdownTimer !== null) {
    window.clearInterval(countdownTimer)
    countdownTimer = null
  }
}

function startCountdown() {
  stopCountdown()
  nowMs.value = Date.now()
  countdownTimer = window.setInterval(() => {
    nowMs.value = Date.now()
  }, 1000)
}

const remainingSeconds = computed(() => {
  if (!frozenPlan.value) return 0
  const expires = Date.parse(frozenPlan.value.expiresAt)
  if (!Number.isFinite(expires)) return 0
  return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
})

const planExpired = computed(() => Boolean(frozenPlan.value && remainingSeconds.value <= 0))

function resetConfirmationGates() {
  confirmWindow.value = false
  confirmOverwrite.value = false
  confirmRelease.value = false
}

function invalidatePlan() {
  requestSeq++
  if (frozenPlan.value) {
    frozenPlan.value = null
    planIdempotencyKey.value = ''
    resetConfirmationGates()
    stopCountdown()
  }
}

function clearSensitiveAndReset() {
  requestSeq++
  stopCountdown()
  step.value = 'select'
  concurrency.value = 2
  selectedImageId.value = ''
  selectedNodeMap.value = {}
  selectedStorageModeMap.value = {}
  selectedTargetMap.value = {}
  selectedRaidMembersMap.value = {}
  namingMode.value = 'rule'
  namingPrefix.value = ''
  namingStartIndex.value = 1
  namingPadWidth.value = 2
  nodeHostnameMap.value = {}
  templateText.value = ''
  startIp.value = ''
  startIpOverflow.value = false
  nodeIpMap.value = {}
  nodeSubnetMap.value = {}
  manuallyEditedIp.value = {}
  availableSubnets.value = []
  primarySubnetId.value = ''
  preflightNodes.value = new Map()
  preflightEligible.value = false
  preflightCheckedUuids.value = []
  preflightLoading.value = false
  frozenPlan.value = null
  planIdempotencyKey.value = ''
  resetConfirmationGates()
  dialogError.value = ''
  localBusy.value = false
}

watch(() => props.open, isOpen => {
  if (isOpen) {
    clearSensitiveAndReset()
    // D3 run-all: pre-tick the operator's targets (work set ∩ known assets).
    // Only the selection is carried; preflight, frozen plan and confirmation
    // gates all start over as before.
    const known = new Set(props.assets.map(a => a.machine.id))
    const preset: Record<string, boolean> = {}
    for (const id of batchWorkset.value) if (known.has(id)) preset[id] = true
    selectedNodeMap.value = preset
    seedNodeIpDefaults()
    templateText.value = props.defaultTemplate || ''
    if (props.batchIpEnabled) {
      void loadAvailableSubnets()
    }
  } else {
    clearSensitiveAndReset()
  }
}, { immediate: true })

watch(() => props.assets, () => {
  if (props.open) {
    seedNodeIpDefaults()
  }
})

watch(() => props.defaultTemplate, nextTpl => {
  if (props.open && !templateText.value && nextTpl && step.value === 'select') {
    templateText.value = nextTpl
  }
})

/* ---------- Request Payload Builder ---------- */
function buildNamingRule(): BatchNamingRule | undefined {
  if (namingMode.value !== 'rule') return undefined
  const prefix = namingPrefix.value.trim()
  if (!prefix) return undefined
  return {
    prefix,
    startIndex: Number.isInteger(namingStartIndex.value) && namingStartIndex.value >= 0 ? namingStartIndex.value : 1,
    padWidth: Number.isInteger(namingPadWidth.value) && namingPadWidth.value >= 1 ? namingPadWidth.value : 2,
  }
}

function buildRequestPayload(): BatchAutoDeployRequest | null {
  if (!selectedImageId.value || !selectedNodeUuids.value.length) return null
  const members: BatchAutoDeployRequest['members'] = []
  for (const nodeUuid of selectedNodeUuids.value) {
    const asset = props.assets.find(a => a.machine.id === nodeUuid)
    if (!asset) return null
    const mode = selectedStorageModeMap.value[nodeUuid] as StorageMode | ''
    if (!mode) return null
    const target = resolveChosenTarget(nodeUuid, mode, asset.machine.disks)
    if (!target) return null
    const customHostname = namingMode.value === 'per-node' ? nodeHostnameMap.value[nodeUuid]?.trim() : ''
    const customIp = props.batchIpEnabled ? (nodeIpMap.value[nodeUuid]?.trim() ?? '') : ''
    const baseIp = currentNodeIp(asset)
    const ipChanged = Boolean(customIp && customIp !== baseIp)
    const chosenSubnetId = props.batchIpEnabled ? (nodeSubnetMap.value[nodeUuid]?.trim() || '') : ''
    const baseSubnetId = defaultSubnetIdForAsset(asset)
    const subnetChanged = Boolean(chosenSubnetId && baseSubnetId && chosenSubnetId !== baseSubnetId)
    const includeSubnet = Boolean(chosenSubnetId && (subnetChanged || ipChanged))
    members.push({
      nodeUuid,
      storageMode: mode,
      storageTarget: target,
      ...(customHostname ? { hostname: customHostname } : {}),
      ...(ipChanged || subnetChanged ? { ip: customIp || baseIp } : {}),
      ...(includeSubnet ? { subnetId: chosenSubnetId } : {}),
    })
  }
  const namingRule = buildNamingRule()
  const safeConcurrency = Math.min(Math.max(1, Math.trunc(concurrency.value || 1)), MAX_CONCURRENCY)
  return {
    imageId: selectedImageId.value,
    template: templateText.value,
    concurrency: safeConcurrency,
    ...(namingRule ? { namingRule } : {}),
    members,
  }
}

/* ---------- Step 2: Run Preflight ---------- */
async function executePreflight(advanceStep: boolean) {
  const payload = buildRequestPayload()
  if (!payload) return
  const seq = ++requestSeq
  preflightLoading.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchAutoDeployPreflight(payload)
    if (seq !== requestSeq || !props.open) return
    const nextMap = new Map<string, BatchAutoDeployPreflightNode>()
    for (const row of res.nodes) {
      nextMap.set(row.nodeUuid, row)
    }
    preflightNodes.value = nextMap
    preflightEligible.value = res.eligible
    preflightCheckedUuids.value = payload.members.map(m => m.nodeUuid)
    if (advanceStep) {
      step.value = 'preflight'
    }
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = safeErrorMessage(err)
    }
  } finally {
    if (seq === requestSeq) preflightLoading.value = false
  }
}

async function onGoToPreflight() {
  if (!canRunPreflight.value) return
  await executePreflight(true)
}

async function onRetryPreflight() {
  if (!selectedNodeUuids.value.length || anyBusy.value || preflightLoading.value) return
  await executePreflight(false)
}

function onBackToSelect() {
  if (anyBusy.value || preflightLoading.value) return
  invalidatePlan()
  dialogError.value = ''
  step.value = 'select'
}

const selectionChangedSincePreflight = computed(() => {
  if (selectedNodeUuids.value.length !== preflightCheckedUuids.value.length) return true
  return selectedNodeUuids.value.some((id, idx) => preflightCheckedUuids.value[idx] !== id)
})

const canCreatePlanFromPreflight = computed(() => {
  if (!props.hardwareEnabled || anyBusy.value || preflightLoading.value) return false
  if (!selectedNodeUuids.value.length || tooManySelected.value) return false
  if (selectionChangedSincePreflight.value) return false
  if (!preflightEligible.value) return false
  return selectedNodeUuids.value.every(id => preflightNodes.value.get(id)?.eligible === true)
})

/* ---------- Step 3: Create Plan & Confirm ---------- */
async function onCreatePlan() {
  if (!canCreatePlanFromPreflight.value) return
  const payload = buildRequestPayload()
  if (!payload) return
  const seq = ++requestSeq
  localBusy.value = true
  dialogError.value = ''
  try {
    const res = await demoApi.batchAutoDeployPlan(payload)
    if (seq !== requestSeq || !props.open) return
    if (!res.eligible || !res.plan) {
      const nextMap = new Map<string, BatchAutoDeployPreflightNode>()
      for (const row of res.nodes) {
        nextMap.set(row.nodeUuid, row)
      }
      preflightNodes.value = nextMap
      preflightEligible.value = res.eligible
      preflightCheckedUuids.value = payload.members.map(m => m.nodeUuid)
      dialogError.value = tr('部分所選機器未通過預檢，請檢視原因後取消勾選或修改設定並重試。')
      frozenPlan.value = null
      planIdempotencyKey.value = ''
      resetConfirmationGates()
      return
    }
    frozenPlan.value = res.plan
    planIdempotencyKey.value = operationId()
    resetConfirmationGates()
    startCountdown()
    step.value = 'confirm'
  } catch (err) {
    if (seq === requestSeq) {
      dialogError.value = safeErrorMessage(err)
    }
  } finally {
    if (seq === requestSeq) localBusy.value = false
  }
}

function onBackToPreflight() {
  if (localBusy.value) return
  invalidatePlan()
  dialogError.value = ''
  step.value = 'preflight'
}

const confirmSubmitReady = computed(() => {
  const plan = frozenPlan.value
  if (!plan || !props.hardwareEnabled || anyBusy.value || planExpired.value) return false
  if (!confirmWindow.value || !confirmOverwrite.value) return false
  if (plan.releaseNetworkRequired && !confirmRelease.value) return false
  return true
})

async function onSubmitConfirm() {
  const plan = frozenPlan.value
  if (!plan || !confirmSubmitReady.value) return
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    dialogError.value = tr('計畫已到期，請重新準備。')
    return
  }
  const idemKey = planIdempotencyKey.value || (planIdempotencyKey.value = operationId())
  localBusy.value = true
  dialogError.value = ''
  try {
    const payload: BatchAutoDeployConfirmRequest = {
      planId: plan.id,
      digest: plan.digest,
      confirmation: plan.confirmation,
      idempotencyKey: idemKey,
      exclusiveWindow: true,
      overwriteDisks: true,
      ...(plan.releaseNetworkRequired ? { releaseNetwork: true } : {}),
    }
    const res = await demoApi.batchAutoDeployConfirm(payload)
    clearSensitiveAndReset()
    emit('submitted', res.chainId)
  } catch (err) {
    dialogError.value = safeErrorMessage(err)
  } finally {
    localBusy.value = false
  }
}

function onCloseDialog() {
  if (localBusy.value) return
  clearSensitiveAndReset()
  emit('close')
}

function onSwitchToNode(nodeUuid: string) {
  if (localBusy.value) return
  clearSensitiveAndReset()
  emit('select-node', nodeUuid)
}

function machineName(nodeUuid: string): string {
  return props.assets.find(a => a.machine.id === nodeUuid)?.machine.name ?? nodeUuid
}

onBeforeUnmount(() => {
  clearSensitiveAndReset()
})
</script>

<template>
  <el-dialog
    :model-value="open"
    :title="
      step === 'confirm'
        ? tr('全自動批次部署 · 核對凍結計畫')
        : step === 'preflight'
          ? tr('全自動批次部署 · 預檢結果')
          : tr('全自動批次部署 · 選擇機器與參數')
    "
    width="min(980px, 95vw)"
    :close-on-click-modal="false"
    :close-on-press-escape="!localBusy"
    :show-close="!localBusy"
    data-testid="batch-auto-deploy-dialog"
    @close="onCloseDialog"
  >
    <el-alert
      v-if="!hardwareEnabled"
      class="demo-alert"
      type="warning"
      :closable="false"
      show-icon
      data-testid="batch-auto-deploy-hardware-disabled"
      :title="tr('操作服務尚未啟用（唯讀模式）：所有寫入與全自動部署建立動作已停用。')"
    />

    <el-alert
      v-if="dialogError"
      class="demo-alert"
      type="error"
      :closable="false"
      show-icon
      data-testid="batch-auto-deploy-dialog-error"
      :title="tr('操作未完成')"
      :description="dialogError"
    />

    <!-- STEP 1: Selection & Parameters -->
    <div v-show="step === 'select'" class="batch-stage-select" data-testid="batch-auto-deploy-step-select">
      <div class="auto-param-row">
        <div class="auto-param-field">
          <div class="confirm-subhead">{{ tr('1. 選擇共用核准映像') }}</div>
          <div class="deploy-toolbar">
            <el-select
              v-model="selectedImageId"
              data-testid="batch-auto-deploy-image-select"
              :placeholder="tr('選擇核准清單內的作業系統映像')"
              class="deploy-select"
              :disabled="anyBusy || loadingImages"
            >
              <el-option v-for="img in images" :key="img.id" :value="img.id" :label="img.name" />
            </el-select>
            <el-button
              data-testid="batch-auto-deploy-images-refresh"
              :loading="loadingImages"
              :disabled="anyBusy"
              @click="emit('refresh-images')"
            >
              {{ tr('重新讀取映像目錄') }}
            </el-button>
          </div>
          <div v-if="selectedImage" class="selected-image-detail" data-testid="batch-auto-deploy-selected-image">
            <strong>{{ selectedImage.name }}</strong> · {{ selectedImage.architecture }} · {{ selectedImage.variant }}
            <span class="mono">（{{ selectedImage.id }}）</span>
          </div>
        </div>

        <div class="auto-concurrency-field">
          <div class="confirm-subhead">{{ tr('同時執行台數') }}</div>
          <el-input-number
            v-model="concurrency"
            data-testid="batch-auto-deploy-concurrency"
            :min="1"
            :max="MAX_CONCURRENCY"
            :disabled="anyBusy"
          />
        </div>
      </div>

      <!-- 2. Mandatory Deployment IP Section -->
      <div class="auto-ip-section" data-testid="batch-auto-deploy-ip-section">
        <div class="confirm-subhead">{{ tr('2. 設定部署 IP（必做）') }}</div>

        <template v-if="batchIpEnabled">
          <div class="batch-ip-start-box">
            <div class="batch-field-label">{{ tr('起始 IP（自動遞增配置）') }}</div>
            <div class="batch-ip-start-row">
              <el-input
                v-model="startIp"
                data-testid="batch-auto-deploy-ip-start"
                placeholder="10.0.0.10"
                :disabled="anyBusy"
                class="start-ip-input"
                @input="onStartIpInput"
              />
              <el-button
                data-testid="batch-auto-deploy-ip-apply-start"
                :disabled="anyBusy || !parseIpv4(startIp) || !selectedAssets.length"
                @click="applyStartIp(true)"
              >
                {{ tr('重新套用起始 IP') }}
              </el-button>
            </div>
            <div v-if="startIpOverflow" class="batch-ip-overflow-warn">
              {{ tr('IP 末碼超過 254，部分機器未能自動配置，請手動調整。') }}
            </div>
          </div>

          <p v-if="!selectedAssets.length" class="op-note auto-ip-empty" data-testid="batch-auto-deploy-ip-empty">
            {{ tr('請先在第 4 段勾選機器') }}
          </p>
          <div v-else class="auto-ip-rows">
            <div
              v-for="asset in selectedAssets"
              :key="asset.machine.id"
              class="auto-ip-row"
              :class="{ 'is-invalid': Boolean(nodeIpValidationError(asset.machine.id)) }"
              :data-testid="`batch-auto-deploy-ip-row-${asset.machine.id}`"
            >
              <div class="auto-ip-row-head">
                <strong>{{ asset.machine.name }}</strong>
                <span class="auto-ip-current mono">{{ tr('目前 IP：') }}{{ currentNodeIp(asset) || tr('未取得') }}</span>
              </div>

              <div v-if="availableSubnets.length" class="batch-field-row">
                <label class="batch-field-label">{{ tr('部署子網：') }}</label>
                <el-select
                  v-model="nodeSubnetMap[asset.machine.id]"
                  :data-testid="`batch-auto-deploy-subnet-${asset.machine.id}`"
                  size="small"
                  class="batch-mode-select"
                  :placeholder="tr('選擇部署子網')"
                  :disabled="anyBusy"
                >
                  <el-option
                    v-for="sub in availableSubnets"
                    :key="sub.id"
                    :value="sub.id"
                    :label="`${sub.name} (${sub.cidr})`"
                  />
                </el-select>
                <span
                  v-if="subnetById(nodeSubnetMap[asset.machine.id])"
                  class="mono batch-subnet-hint"
                  :data-testid="`batch-auto-deploy-subnet-hint-${asset.machine.id}`"
                >
                  {{ tr('分配範圍：{pools}', {
                    pools: formatSubnetPoolsText(subnetById(nodeSubnetMap[asset.machine.id])!.allocationPools),
                  }) }}
                </span>
              </div>

              <div class="batch-field-row">
                <label class="batch-field-label">{{ tr('部署 IP：') }}</label>
                <el-input
                  v-model="nodeIpMap[asset.machine.id]"
                  :data-testid="`batch-auto-deploy-ip-value-${asset.machine.id}`"
                  size="small"
                  class="node-ip-field"
                  :placeholder="currentNodeIp(asset) || '10.0.0.10'"
                  :disabled="anyBusy"
                  @input="onNodeIpInput(asset.machine.id)"
                />
                <el-tag
                  v-if="nodeIpValidationError(asset.machine.id)"
                  size="small"
                  type="danger"
                  effect="plain"
                  :data-testid="`batch-auto-deploy-ip-error-${asset.machine.id}`"
                >
                  {{ nodeIpValidationError(asset.machine.id) }}
                </el-tag>
                <el-tag
                  v-else-if="isUnchangedIp(asset)"
                  size="small"
                  type="info"
                  effect="plain"
                >
                  {{ tr('沿用原 IP') }}
                </el-tag>
                <el-tag
                  v-else
                  size="small"
                  type="primary"
                  effect="plain"
                >
                  {{ tr('變更 IP') }}
                </el-tag>
                <el-button
                  v-if="!isUnchangedIp(asset) && currentNodeIp(asset)"
                  size="small"
                  link
                  type="primary"
                  :data-testid="`batch-auto-deploy-ip-keep-${asset.machine.id}`"
                  :disabled="anyBusy"
                  @click="resetNodeIp(asset)"
                >
                  {{ tr('沿用原 IP') }}
                </el-button>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <el-alert
            type="info"
            :closable="false"
            show-icon
            class="auto-ip-readonly-alert"
            data-testid="batch-auto-deploy-ip-disabled-note"
            :title="tr('部署 IP 修改功能未啟用，將沿用目前 IP')"
          />
          <p v-if="!selectedAssets.length" class="op-note auto-ip-empty" data-testid="batch-auto-deploy-ip-empty">
            {{ tr('請先在第 4 段勾選機器') }}
          </p>
          <div v-else class="auto-ip-rows">
            <div
              v-for="asset in selectedAssets"
              :key="asset.machine.id"
              class="auto-ip-row is-readonly"
              :data-testid="`batch-auto-deploy-ip-row-${asset.machine.id}`"
            >
              <div class="auto-ip-row-head">
                <strong>{{ asset.machine.name }}</strong>
                <span class="mono">{{ currentNodeIp(asset) || tr('未取得') }}</span>
                <el-tag size="small" type="info" effect="plain">{{ tr('沿用原 IP') }}</el-tag>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- 3. Naming Mode Selection -->
      <div class="confirm-subhead">{{ tr('3. 主機命名方式（擇一）') }}</div>
      <div class="auto-naming-mode-row">
        <el-radio-group
          v-model="namingMode"
          data-testid="batch-auto-deploy-naming-mode"
          :disabled="anyBusy"
        >
          <el-radio value="rule">{{ tr('主機命名規則（留空則沿用各機原名稱）') }}</el-radio>
          <el-radio value="per-node">{{ tr('逐台指定 Hostname') }}</el-radio>
        </el-radio-group>
      </div>
      <div v-if="namingMode === 'rule'" class="batch-naming-grid">
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('主機名稱前綴（例如 worker-）') }}</label>
          <el-input
            v-model="namingPrefix"
            data-testid="batch-auto-deploy-naming-prefix"
            maxlength="48"
            :placeholder="tr('留空則使用各機原名稱')"
            :disabled="anyBusy"
          />
        </div>
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('起始編號') }}</label>
          <el-input-number
            v-model="namingStartIndex"
            data-testid="batch-auto-deploy-naming-start"
            :min="0"
            :max="99999"
            :disabled="anyBusy || !namingPrefix.trim()"
            style="width: 100%"
          />
        </div>
        <div class="batch-naming-field">
          <label class="batch-field-label">{{ tr('編號位數（補零）') }}</label>
          <el-input-number
            v-model="namingPadWidth"
            data-testid="batch-auto-deploy-naming-pad"
            :min="1"
            :max="10"
            :disabled="anyBusy || !namingPrefix.trim()"
            style="width: 100%"
          />
        </div>
      </div>

      <!-- 4. Machine List & Storage Mode/Target Selection -->
      <div class="batch-subhead-row">
        <div class="confirm-subhead">
          {{ tr('4. 勾選機器與每台儲存模式（已選 {count} / {total} 台）', { count: selectedNodeUuids.length, total: assets.length }) }}
        </div>
      </div>
      <p v-if="tooManySelected" class="op-note is-warning">
        {{ tr('單批最多僅能選取 {max} 台機器。', { max: MAX_NODES }) }}
      </p>

      <el-checkbox
        v-if="allAssetIds.length"
        class="batch-select-all"
        :model-value="allSelected"
        :indeterminate="someSelected"
        data-testid="batch-auto-deploy-select-all"
        :disabled="anyBusy"
        @change="onToggleAll"
      >
        {{ tr('全部勾選（{count} 台）', { count: allAssetIds.length }) }}
      </el-checkbox>

      <!-- Q2: apply one storage mode to the whole selection (explicit operator action) -->
      <div class="apply-mode-row" data-testid="batch-auto-deploy-apply-mode-group">
        <span class="apply-mode-label">{{ tr('整批套用儲存方式：') }}</span>
        <el-button
          size="small"
          data-testid="batch-auto-deploy-apply-mode-direct"
          :disabled="anyBusy"
          @click="applyModeDirect"
        >
          {{ tr('整批套用：單碟直裝') }}
        </el-button>
        <el-button
          size="small"
          data-testid="batch-auto-deploy-apply-mode-raid1"
          :disabled="anyBusy"
          @click="applyModeRaid1"
        >
          {{ tr('整批套用：建立 OS RAID1') }}
        </el-button>
        <span class="apply-mode-hint">{{ tr('RAID1 成員仍須逐台選滿 2 顆，不會自動挑碟。') }}</span>
      </div>

      <div class="batch-node-list">
        <div
          v-for="asset in assets"
          :key="asset.machine.id"
          class="batch-node-card"
          :class="{ 'is-selected': selectedNodeMap[asset.machine.id] }"
          :data-testid="`batch-auto-deploy-node-${asset.machine.id}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[asset.machine.id]"
              :data-testid="`batch-auto-deploy-check-${asset.machine.id}`"
              :disabled="anyBusy"
            >
              <strong>{{ asset.machine.name }}</strong>
              <span class="mono batch-node-uuid">（{{ asset.machine.id }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag size="small" type="primary" effect="light">{{ asset.machine.provisionState }}</el-tag>
              <el-tag size="small" type="info" effect="light">{{ asset.machine.powerState }}</el-tag>
              <el-tag size="small" type="info" effect="plain">
                {{ tr('{n} 顆磁碟', { n: asset.machine.disks.length }) }}
              </el-tag>
              <el-button
                size="small"
                link
                type="primary"
                :disabled="anyBusy"
                @click="onSwitchToNode(asset.machine.id)"
              >
                {{ tr('切換至此機') }}
              </el-button>
            </div>
          </div>

          <div class="batch-node-meta">
            <span>{{ tr('目前 IP：') }}<span class="mono">{{ currentNodeIp(asset) || tr('未取得') }}</span></span>
            <span>PXE MAC：<span class="mono">{{ asset.machine.pxeMac || asset.machine.mac || tr('未取得') }}</span></span>
          </div>

          <!-- Storage Mode & Target -->
          <div class="batch-node-storage">
            <div class="batch-field-row">
              <label class="batch-field-label">{{ tr('儲存方式：') }}</label>
              <StorageModeSelect
                v-model="selectedStorageModeMap[asset.machine.id]"
                :test-id="`batch-auto-deploy-mode-${asset.machine.id}`"
                :disabled="anyBusy || !selectedNodeMap[asset.machine.id]"
                :raid-enabled="asset.machine.disks.length >= 2"
                @update:model-value="(val: StorageMode | '') => onModeChange(asset.machine.id, val)"
              />
            </div>

            <div
              v-if="selectedStorageModeMap[asset.machine.id]"
              class="batch-field-row"
              style="margin-top: 6px"
            >
              <label class="batch-field-label">
                {{ selectedStorageModeMap[asset.machine.id] === 'raid1' ? tr('RAID1 成員：') : tr('OS 目標碟：') }}
              </label>
              <RaidMemberPicker
                v-if="selectedStorageModeMap[asset.machine.id] === 'raid1'"
                v-model="selectedRaidMembersMap[asset.machine.id]"
                :disks="asset.machine.disks"
                :candidate-wwns="raidMemberWwns(asset.machine.disks)"
                :test-id="`batch-auto-deploy-target-${asset.machine.id}`"
                :disabled="anyBusy || !selectedNodeMap[asset.machine.id]"
              />
              <el-select
                v-else
                v-model="selectedTargetMap[asset.machine.id]"
                :data-testid="`batch-auto-deploy-target-${asset.machine.id}`"
                size="small"
                class="batch-target-select"
                :placeholder="tr('請明確選擇 OS 目標碟')"
                :disabled="anyBusy || !selectedNodeMap[asset.machine.id] || directTargets(asset.machine.disks).length === 1"
              >
                <el-option
                  v-for="target in directTargets(asset.machine.disks)"
                  :key="serializeTarget(target)"
                  :value="serializeTarget(target)"
                  :label="formatDiskShort(target.memberWwns[0] ?? '', asset.machine.disks)"
                />
              </el-select>
            </div>
            <small v-if="selectedNodeMap[asset.machine.id] && selectedStorageModeMap[asset.machine.id] === 'raid1'
                         && selectedRaidMembersMap[asset.machine.id]?.length === 1">
              {{ tr('請選擇 RAID1 成員磁碟') }}
            </small>

            <!-- Per-node Hostname (when namingMode === 'per-node') -->
            <div
              v-if="namingMode === 'per-node' && selectedNodeMap[asset.machine.id]"
              class="batch-field-row"
              style="margin-top: 6px"
            >
              <label class="batch-field-label">{{ tr('主機名稱：') }}</label>
              <el-input
                v-model="nodeHostnameMap[asset.machine.id]"
                :data-testid="`batch-auto-deploy-hostname-${asset.machine.id}`"
                size="small"
                maxlength="63"
                class="batch-hostname-input"
                :placeholder="asset.machine.name"
                :disabled="anyBusy"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- 5. ConfigDrive Template -->
      <div class="confirm-subhead">{{ tr('5. 共用 ConfigDrive 範本（user_data / #cloud-config）') }}</div>
      <BatchConfigDriveTemplatePicker v-model="templateText" :open="open" :default-template="defaultTemplate"
        input-id="batch-auto-deploy-template" :rows="8" :disabled="anyBusy" @busy="templatePending = $event" />
    </div>

    <!-- STEP 2: Preflight Results -->
    <div v-if="step === 'preflight'" class="batch-stage-preflight" data-testid="batch-auto-deploy-preflight">
      <el-alert
        class="demo-alert"
        :type="!selectionChangedSincePreflight && preflightEligible ? 'success' : 'warning'"
        :closable="false"
        show-icon
        :title="
          selectionChangedSincePreflight
            ? tr('已變更勾選機器，請點擊「重新預檢」更新資格。')
            : preflightEligible
              ? tr('所有已選機器均通過全自動部署預檢，可產生凍結計畫。')
              : tr('部分所選機器未通過預檢，請取消勾選不合格機器後按「重新預檢」，或返回修改設定。')
        "
      />

      <div class="batch-node-list">
        <div
          v-for="uuid in preflightCheckedUuids"
          :key="uuid"
          class="batch-node-card"
          :class="{
            'is-selected': selectedNodeMap[uuid] && preflightNodes.get(uuid)?.eligible,
            'is-ineligible': preflightNodes.get(uuid) && !preflightNodes.get(uuid)?.eligible,
          }"
          :data-testid="`batch-auto-deploy-preflight-node-${uuid}`"
        >
          <div class="batch-node-head">
            <el-checkbox
              v-model="selectedNodeMap[uuid]"
              :disabled="anyBusy || preflightLoading"
            >
              <strong>{{ machineName(uuid) }}</strong>
              <span class="mono batch-node-uuid">（{{ uuid }}）</span>
            </el-checkbox>
            <div class="batch-node-badges">
              <el-tag
                size="small"
                :type="preflightNodes.get(uuid)?.eligible ? 'success' : 'danger'"
                effect="dark"
              >
                {{ preflightNodes.get(uuid)?.eligible ? tr('可進入流程') : tr('不符合資格') }}
              </el-tag>
              <el-tag v-if="preflightNodes.get(uuid)?.provisionState" size="small" type="primary" effect="light">
                {{ preflightNodes.get(uuid)!.provisionState }}
              </el-tag>
              <el-tag v-if="preflightNodes.get(uuid)?.powerState" size="small" type="info" effect="light">
                {{ preflightNodes.get(uuid)!.powerState }}
              </el-tag>
              <el-tag v-if="preflightNodes.get(uuid)?.diskCount !== undefined" size="small" type="info" effect="plain">
                {{ tr('{n} 顆核定磁碟', { n: preflightNodes.get(uuid)!.diskCount ?? 0 }) }}
              </el-tag>
            </div>
          </div>

          <div v-if="preflightNodes.get(uuid)" class="batch-node-meta">
            <span>
              IP：<span class="mono">{{ preflightNodes.get(uuid)!.originalIp || '—' }}</span>
              <template v-if="preflightNodes.get(uuid)!.expectedIp && preflightNodes.get(uuid)!.expectedIp !== preflightNodes.get(uuid)!.originalIp">
                → <span class="mono">{{ preflightNodes.get(uuid)!.expectedIp }}</span>
                <el-tag v-if="preflightNodes.get(uuid)!.releaseNetwork" size="small" type="warning" effect="plain" style="margin-left: 4px">
                  {{ tr('需釋放舊網路') }}
                </el-tag>
              </template>
            </span>
            <span v-if="preflightNodes.get(uuid)!.expectedSubnetId && subnetById(preflightNodes.get(uuid)!.expectedSubnetId)">
              {{ tr('目標子網：') }}
              <span class="mono">
                {{ subnetById(preflightNodes.get(uuid)!.expectedSubnetId)!.name }} ({{ subnetById(preflightNodes.get(uuid)!.expectedSubnetId)!.cidr }})
              </span>
            </span>
          </div>

          <div
            v-if="preflightNodes.get(uuid)?.reasons?.length"
            class="batch-node-issues is-error"
            :data-testid="`batch-auto-deploy-preflight-reasons-${uuid}`"
          >
            <div class="batch-issue-title">{{ tr('不可進入原因：') }}</div>
            <ul>
              <li v-for="reason in preflightNodes.get(uuid)!.reasons" :key="reason.code" class="batch-issue-row">
                <span>{{ formatIssue(reason) }}</span>
                <el-button
                  v-if="reason.code === 'AUTO_DISKS_NOT_APPROVED' && batchApproveEnabled"
                  size="small"
                  type="primary"
                  plain
                  class="goto-approve-btn"
                  :data-testid="`batch-auto-deploy-goto-approve-${uuid}`"
                  :disabled="anyBusy || !hardwareEnabled"
                  @click="onGotoApprove(uuid)"
                >
                  {{ tr('3b 磁碟核定') }}
                </el-button>
              </li>
            </ul>
          </div>

          <div
            v-if="preflightNodes.get(uuid)?.warnings?.length"
            class="batch-node-issues is-warning"
          >
            <div class="batch-issue-title">{{ tr('提醒事項：') }}</div>
            <ul>
              <li v-for="warn in preflightNodes.get(uuid)!.warnings" :key="warn.code">
                {{ formatIssue(warn) }}
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <!-- STEP 3: Frozen Plan Confirmation -->
    <div v-if="step === 'confirm'" class="batch-stage-confirm" data-testid="batch-auto-deploy-review">
      <div v-if="frozenPlan" class="batch-plan-header">
        <div>
          <strong>{{ tr('凍結計畫 ID：') }}</strong><span class="mono">{{ frozenPlan.id }}</span>
          <span class="batch-plan-sep">·</span>
          <strong>{{ tr('同時執行：') }}</strong>{{ tr('{n} 台', { n: frozenPlan.concurrency }) }}
        </div>
        <el-tag
          :type="planExpired ? 'danger' : 'warning'"
          effect="dark"
          data-testid="batch-auto-deploy-countdown"
        >
          {{ planExpired ? tr('計畫已到期，請重新準備') : tr('剩餘 {seconds} 秒到期', { seconds: remainingSeconds }) }}
        </el-tag>
      </div>

      <el-alert
        v-if="planExpired"
        class="demo-alert"
        type="error"
        :closable="false"
        show-icon
        data-testid="batch-auto-deploy-expired-alert"
        :title="tr('此凍結計畫已超過 120 秒有效期限，請返回上一步重新產生計畫。')"
      />

      <template v-if="frozenPlan">
        <div class="confirm-subhead">
          {{ tr('逐台全自動部署明細（共 {count} 台）', { count: frozenPlan.members.length }) }}
        </div>
        <div class="batch-plan-members">
          <div
            v-for="member in frozenPlan.members"
            :key="member.nodeUuid"
            class="batch-plan-member-card"
            :data-testid="`batch-auto-deploy-plan-member-${member.nodeUuid}`"
          >
            <div class="batch-plan-member-chain">
              <strong>{{ member.nodeName }}</strong>
              <span>·</span>
              <span>Hostname: <strong class="mono">{{ member.hostname }}</strong></span>
              <span>·</span>
              <span>
                IP:
                <span class="mono">{{ member.originalIp }}</span>
                <template v-if="member.originalIp !== member.expectedIp">
                  → <strong class="mono">{{ member.expectedIp }}</strong>
                  <el-tag size="small" :type="member.releaseNetwork ? 'warning' : 'info'" style="margin-left: 4px">
                    {{ member.releaseNetwork ? tr('釋放舊網路') : tr('保留舊網路') }}
                  </el-tag>
                </template>
                <template v-else>
                  <el-tag size="small" type="info" effect="plain" style="margin-left: 4px">
                    {{ tr('沿用原 IP') }}
                  </el-tag>
                </template>
              </span>
            </div>

            <div class="batch-plan-member-sub">
              <el-tag
                v-if="member.startCycleRequired === true"
                size="small"
                type="warning"
                :data-testid="`batch-auto-deploy-start-cycle-${member.nodeUuid}`"
              >
                {{ tr('會先開始新一輪') }}
              </el-tag>
              <el-tag size="small" :type="member.prepareRequired ? 'warning' : 'info'">
                {{ member.prepareRequired ? tr('會先轉回 manageable') : tr('已是 manageable') }}
              </el-tag>
              <span>{{ tr('映像：') }}<strong>{{ member.image.name }}</strong></span>
              <span>·</span>
              <span>
                {{ tr('儲存模式：') }}<strong>{{ member.storageMode === 'raid1' ? 'OS RAID1' : tr('單碟部署') }}</strong>
                （<span class="mono">{{ member.storageTarget.memberWwns.join(' + ') }}</span>）
              </span>
            </div>

            <div class="approved-disks-box">
              <div class="approved-disks-title">
                {{ tr('已核定磁碟（共 {count} 顆）：', { count: member.disks.length }) }}
              </div>
              <ul class="approved-disks-list">
                <li v-for="disk in member.disks" :key="disk.wwn">
                  <span class="disk-model">{{ disk.model }}</span>
                  <span class="batch-plan-sep">·</span>
                  <span class="mono">{{ tr('序號：') }}{{ disk.serial }}</span>
                  <span v-if="disk.size_bytes" class="batch-plan-sep">·</span>
                  <span v-if="disk.size_bytes">{{ formatSize(disk.size_bytes) }}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <div class="batch-confirm-gates">
          <ConsentGates
            v-model:window="confirmWindow"
            v-model:overwrite="confirmOverwrite"
            v-model:force-off="confirmRelease"
            show-overwrite
            :show-force-off="Boolean(frozenPlan.releaseNetworkRequired)"
            :test-ids="{
              window: 'batch-auto-deploy-confirm-window',
              overwrite: 'batch-auto-deploy-confirm-overwrite',
              forceOff: 'batch-auto-deploy-confirm-release',
            }"
            :window-text="tr('我了解此全自動批次部署在獨佔維護時段內執行，期間其他寫入操作將暫停（到期：{time}）。', { time: fmtTime(frozenPlan.expiresAt) })"
            :overwrite-text="tr('我了解這些磁碟會被擦除並覆寫')"
            :force-off-text="tr('我確認釋放舊 Neutron port 與解除舊 VIF（此動作不可逆）。')"
            :disabled="anyBusy || planExpired"
          />
        </div>
      </template>
    </div>

    <template #footer>
      <div class="dialog-foot">
        <el-button :disabled="localBusy" @click="onCloseDialog">{{ tr('取消') }}</el-button>

        <template v-if="step === 'select'">
          <el-button
            type="primary"
            data-testid="batch-auto-deploy-preflight-btn"
            :disabled="!canRunPreflight"
            :loading="preflightLoading"
            @click="onGoToPreflight"
          >
            {{ tr('下一步：預檢資格') }}
          </el-button>
        </template>

        <template v-else-if="step === 'preflight'">
          <el-button
            data-testid="batch-auto-deploy-back-select"
            :disabled="anyBusy || preflightLoading"
            @click="onBackToSelect"
          >
            {{ tr('返回設定') }}
          </el-button>
          <el-button
            data-testid="batch-auto-deploy-recheck"
            :disabled="anyBusy || !selectedNodeUuids.length"
            :loading="preflightLoading"
            @click="onRetryPreflight"
          >
            {{ tr('重新預檢') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-auto-deploy-plan-create"
            :disabled="!canCreatePlanFromPreflight"
            :loading="localBusy"
            @click="onCreatePlan"
          >
            {{ tr('產生凍結計畫') }}
          </el-button>
        </template>

        <template v-else>
          <el-button
            data-testid="batch-auto-deploy-back-preflight"
            :disabled="localBusy"
            @click="onBackToPreflight"
          >
            {{ tr('返回預檢') }}
          </el-button>
          <el-button
            type="primary"
            data-testid="batch-auto-deploy-confirm-submit"
            :disabled="!confirmSubmitReady"
            :loading="localBusy"
            @click="onSubmitConfirm"
          >
            {{ tr('確認並啟動全自動部署') }}
          </el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.auto-param-row {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: flex-start;
  margin-bottom: 12px;
}
.auto-param-field {
  flex: 1;
  min-width: 240px;
}
.auto-concurrency-field {
  min-width: 150px;
}
.deploy-toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.deploy-select {
  flex: 1;
  min-width: 200px;
  max-width: 100%;
}
.selected-image-detail {
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.auto-ip-section {
  margin-bottom: 14px;
  padding: 12px 14px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-sizing: border-box;
  max-width: 100%;
}
.batch-ip-start-box {
  margin-bottom: 10px;
}
.auto-ip-readonly-alert {
  margin-bottom: 10px;
}
.auto-ip-empty {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--muted);
}
.auto-ip-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.auto-ip-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--card);
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
}
.auto-ip-row.is-invalid {
  border-color: var(--danger);
}
.auto-ip-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
}
.auto-ip-current {
  font-size: 12px;
  color: var(--muted);
}
.batch-ip-start-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.start-ip-input,
.node-ip-field,
.batch-hostname-input {
  max-width: 220px;
  width: 100%;
}
.batch-ip-overflow-warn {
  margin-top: 6px;
  font-size: 12px;
  color: var(--danger);
}
.auto-naming-mode-row {
  margin-bottom: 8px;
}
.batch-naming-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.batch-subhead-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.batch-select-all {
  margin-bottom: 8px;
}
.batch-node-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 8px 0 14px;
}
.batch-node-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--card);
}
.batch-node-card.is-selected {
  border-color: var(--teal-500);
  background: var(--surface-tint);
}
.batch-node-card.is-ineligible {
  opacity: 0.85;
  background: var(--surface-subtle);
}
.batch-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-node-uuid {
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
}
.batch-node-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.batch-node-meta {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.batch-node-storage {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
.batch-field-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.batch-field-label {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-900);
}
.batch-mode-select {
  max-width: 240px;
  width: 100%;
}
.batch-target-select {
  flex: 1;
  min-width: 200px;
  max-width: 100%;
}
.batch-node-issues {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.batch-node-issues.is-error {
  border: 1px solid var(--danger);
  color: var(--danger);
  background: var(--surface-subtle);
}
.batch-node-issues.is-warning {
  border: 1px solid var(--asset-dirty-warning);
  color: var(--ink);
  background: var(--surface-subtle);
}
.batch-issue-title {
  font-weight: 600;
  margin-bottom: 4px;
}
.batch-node-issues ul {
  margin: 0;
  padding-left: 18px;
}
.batch-plan-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--surface-tint);
  border: 1px solid var(--line);
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}
.batch-plan-sep {
  margin: 0 6px;
  color: var(--muted);
}
.batch-plan-members {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}
.batch-plan-member-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface-subtle);
  overflow-wrap: anywhere;
}
.batch-plan-member-chain {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.batch-plan-member-sub {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  color: var(--muted);
}
.approved-disks-box {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
  font-size: 12.5px;
}
.approved-disks-title {
  font-weight: 600;
  color: var(--navy-900);
  margin-bottom: 4px;
}
.approved-disks-list {
  margin: 0;
  padding-left: 18px;
}
.batch-confirm-gates {
  border-top: 1px dashed var(--line);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.batch-confirm-gates :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
  align-items: flex-start;
}
.batch-confirm-gates :deep(.el-checkbox__label) {
  white-space: normal;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.dialog-foot {
  flex-wrap: wrap;
}
.batch-subnet-hint {
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .batch-node-head :deep(.el-checkbox),
  .auto-naming-mode-row :deep(.el-radio) {
    max-width: 100%;
    height: auto;
    white-space: normal;
  }
  .batch-node-head :deep(.el-checkbox__label),
  .auto-naming-mode-row :deep(.el-radio__label) {
    min-width: 0;
    overflow-wrap: anywhere;
  }
}
.apply-mode-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
  min-width: 0;
}
.apply-mode-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--navy-800);
}
.apply-mode-hint {
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.batch-issue-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}
.goto-approve-btn {
  margin-left: 0;
  max-width: 100%;
  white-space: normal;
  height: auto;
}
</style>
