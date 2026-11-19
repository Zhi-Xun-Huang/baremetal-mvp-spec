<script setup lang="ts">
// KVM panel. The BMC page forbids framing (X-Frame-Options DENY /
// frame-ancestors 'none'), so the console is drawn by noVNC over the Demo's
// same-origin RFB relay (contracts/demo-api.ts, KVM section). Behaviour:
//  - Never auto-connects. BMC credentials are typed per session, sent once in
//    POST /kvm/session and the password is cleared as soon as it returns.
//    Nothing is written to storage or the URL; tickets are one-use.
//  - Only the server retains the Redfish session. A ticket is obtained on
//    explicit connect, and disconnect closes only the stream.
//  - Keyboard/mouse go straight to the console once connected (Ctrl+Alt+Del
//    still confirms). Input is only paused while the KVM tab is hidden.
//  - powerState (Ironic) is shown when the host is off, so a black/"no signal"
//    console is not mistaken for a broken stream.
//    Held modifiers and the special-key menu cover keys the browser keeps for
//    itself (Win, Alt+Tab, Ctrl+Alt+Fn); held keys are released before input
//    is turned off or the session closes, so nothing stays stuck on the server.
//    (Client-side only: the relay forwards whatever RFB the browser sends.)
//  - Leaving the KVM tab keeps the session for KEEP_MS (input paused, held keys
//    released, restored on return); unmount and node changes disconnect at once.
//  - bmcUrl is only a display host here; preview-only nodes get no session form.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import type RFB from '@novnc/novnc'
import { tr } from '../i18n'
import { closeKvmSession, createKvmSession, streamUrl } from '../kvm-client'
import { logoutKvmSession, resumeKvmSession, retainedKvmStatus } from '../client'
import type { PowerTarget, PowerView } from '../../contracts/demo-api'

// power: Ironic power control for this node (a confirmed job via the parent; works with or
// without a KVM session). The parent confirms and sends; this panel only offers the targets.
const props = withDefaults(defineProps<{ bmcUrl: string; busy: boolean; active: boolean; operational?: boolean; nodeId?: string; powerState?: string; power?: PowerView; powerBusy?: boolean }>(), { operational: true, powerState: '', powerBusy: false })
const emit = defineEmits<{ power: [target: PowerTarget] }>()
const POWER_ITEMS: Array<{ id: PowerTarget; label: string; danger?: boolean; divided?: boolean }> = [
  { id: 'on', label: '開機' },
  { id: 'soft-reboot', label: '正常重新開機（ACPI）' },
  { id: 'soft-off', label: '正常關機（ACPI）' },
  { id: 'reboot', label: '強制重新開機', danger: true, divided: true },
  { id: 'off', label: '強制關機', danger: true },
]
const powerItems = computed(() => POWER_ITEMS.filter(i => props.power?.targets.includes(i.id)))
const canPower = computed(() => props.operational && !!props.power?.enabled && !props.powerBusy)
function sendPower(target: string | number | object) { if (canPower.value && typeof target === 'string') emit('power', target as PowerTarget) }
const poweredOff = computed(() => /^power off$/i.test(props.powerState.trim()))

type Phase = 'idle' | 'requesting' | 'connecting' | 'connected' | 'disconnected'
const phase = ref<Phase>('idle')
const username = ref('')
const password = ref('')
const retained = ref(false)
const idleMinutes = ref(15)
const checkingRetention = ref(false)
const loggingOut = ref(false)
const loginError = ref('')
const reason = ref('')
const bmcHost = ref('')
const allowInput = ref(false)
const screen = ref<HTMLDivElement | null>(null)
const stage = ref<HTMLDivElement | null>(null)
type ScaleMode = 'fit' | 'native'
const scaleKey = 'aidc-kvm-scale'
function savedScale(): ScaleMode {
  try { return localStorage.getItem(scaleKey) === 'native' ? 'native' : 'fit' } catch { return 'fit' }
}
const scaleMode = ref<ScaleMode>(savedScale())
watch(scaleMode, value => {
  if (rfb) { rfb.clipViewport = false; rfb.scaleViewport = value === 'fit' }
  try { localStorage.setItem(scaleKey, value) } catch { /* session preference still works */ }
})
const textDraft = ref('')
const textError = ref('')
const typing = ref(false)
const remoteClipboard = ref('')
const clipboardOpen = ref(false)
const clipboardError = ref('')
let typingToken = 0
let typeTimer: ReturnType<typeof setTimeout> | undefined
let wakeTyping: (() => void) | undefined
let rfb: RFB | null = null
let ticket = ''
let generation = 0   // bumped by every teardown; stale async results are discarded
let unmounted = false

const safeUrl = computed(() => {
  try {
    const url = new URL(props.bmcUrl)
    return url.protocol === 'https:' && !url.username && !url.password ? props.bmcUrl : ''
  } catch { return '' }
})
const hasUrl = computed(() => Boolean(safeUrl.value))
const displayHost = computed(() => { try { return safeUrl.value ? new URL(safeUrl.value).hostname : '' } catch { return '' } })
const live = computed(() => phase.value === 'connecting' || phase.value === 'connected')
const pending = computed(() => phase.value === 'requesting' || live.value)
// busy covers a node switch in flight: never send credentials while the header node may differ from the screen.
const canUseKvm = computed(() => props.operational && !props.busy && !!props.nodeId && hasUrl.value && props.active)
const canConnect = computed(() => canUseKvm.value && !pending.value && !checkingRetention.value && !loggingOut.value &&
  (retained.value || (!!username.value.trim() && !!password.value)))
const statusText = computed(() => ({
  idle: tr('未連線'),
  requesting: tr('連線中'),
  connecting: tr('連線中'),
  connected: tr('已連線'),
  disconnected: tr('已中斷'),
} as Record<Phase, string>)[phase.value])

// X11 keysyms and DOM codes (noVNC's keysym table is not exported by the package).
const KEYS = {
  ctrl: [0xffe3, 'ControlLeft'], alt: [0xffe9, 'AltLeft'], shift: [0xffe1, 'ShiftLeft'], win: [0xffeb, 'MetaLeft'],
  tab: [0xff09, 'Tab'], esc: [0xff1b, 'Escape'], print: [0xff61, 'PrintScreen'],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, [0xffbe + i, `F${i + 1}`]])),
} as Record<string, readonly [number, string]>
type Mod = 'ctrl' | 'alt' | 'shift' | 'win'
const MODS: Array<[Mod, string]> = [['ctrl', 'Ctrl'], ['alt', 'Alt'], ['shift', 'Shift'], ['win', 'Win']]
const COMBOS: Array<{ id: string; label: string; keys: string[]; divided?: boolean }> = [
  ...Array.from({ length: 7 }, (_, i) => ({ id: `ctrl-alt-f${i + 1}`, label: `Ctrl+Alt+F${i + 1}${i === 0 ? '（Linux 主控台切換）' : ''}`, keys: ['ctrl', 'alt', `f${i + 1}`] })),
  { id: 'alt-tab', label: 'Alt+Tab', keys: ['alt', 'tab'], divided: true }, { id: 'alt-f4', label: 'Alt+F4', keys: ['alt', 'f4'] },
  { id: 'win', label: 'Win', keys: ['win'] }, { id: 'esc', label: 'Esc', keys: ['esc'], divided: true }, { id: 'tab', label: 'Tab', keys: ['tab'] },
  { id: 'print', label: 'Print Screen', keys: ['print'] },
  ...Array.from({ length: 12 }, (_, i) => ({ id: `f${i + 1}`, label: `F${i + 1}`, keys: [`f${i + 1}`], divided: i === 0 })),
]
// Characters that need Shift on the US layout BMC consoles assume.
const SHIFTED_CHARS = /[A-Z~!@#$%^&*()_+{}|:"<>?]/
const held = ref<Mod[]>([])
const inputReady = computed(() => allowInput.value && phase.value === 'connected')
function toggleHold(mod: Mod) {
  if (!inputReady.value || !rfb || typing.value) return
  const down = !held.value.includes(mod), [keysym, code] = KEYS[mod]!
  rfb.sendKey(keysym, code, down)
  held.value = down ? [...held.value, mod] : held.value.filter(m => m !== mod)
}
function releaseHeld(target: RFB | null = rfb) {
  for (const mod of [...held.value].reverse()) { try { const [keysym, code] = KEYS[mod]!; target?.sendKey(keysym, code, false) } catch { /* socket gone */ } }
  held.value = []
}
// Presses in order, releases in reverse; held modifiers stay down around it.
function sendCombo(id: string) {
  const combo = COMBOS.find(c => c.id === id)
  if (!combo || !inputReady.value || !rfb || typing.value) return
  const keys = combo.keys.filter(k => !held.value.includes(k as Mod)).map(k => KEYS[k]!)
  for (const [keysym, code] of keys) rfb.sendKey(keysym, code, true)
  for (const [keysym, code] of [...keys].reverse()) rfb.sendKey(keysym, code, false)
}

function cancelTyping() {
  ++typingToken
  clearTimeout(typeTimer); typeTimer = undefined
  const wake = wakeTyping; wakeTyping = undefined; wake?.()
  typing.value = false; textDraft.value = ''
}
function closeText() { cancelTyping(); textError.value = '' }
// withEnter appends Return after the text, e.g. to submit a typed command.
async function typeText(withEnter = false) {
  if (typing.value || !inputReady.value || !props.active || !rfb) return
  textError.value = ''
  if (held.value.length) { textError.value = tr('請先放開所有按住的修飾鍵。'); return }
  const text = textDraft.value + (withEnter ? '\n' : '')
  if (!textDraft.value.length || textDraft.value.length > 512 || /[^\x20-\x7e\n\t]/.test(text)) {
    textError.value = tr('僅可傳送 ASCII 可列印字元、換行與 Tab，最多 512 字；尚未傳送任何文字。'); return
  }
  const target = rfb, run = generation, token = ++typingToken
  typing.value = true
  try {
    for (const char of text) {
      if (token !== typingToken || run !== generation || rfb !== target || !inputReady.value || !props.active) break
      const key = char === '\n' ? 0xff0d : char === '\t' ? 0xff09 : char.charCodeAt(0)
      // BMC consoles translate keysyms to scan codes and drop the implied Shift, so press it
      // explicitly, as a real keyboard does. One synchronous block: never leaves Shift held.
      const shifted = SHIFTED_CHARS.test(char), [shiftKey, shiftCode] = KEYS.shift!
      if (shifted) target.sendKey(shiftKey, shiftCode, true)
      target.sendKey(key, null, true)
      target.sendKey(key, null, false)
      if (shifted) target.sendKey(shiftKey, shiftCode, false)
      await new Promise<void>(resolve => {
        wakeTyping = resolve
        typeTimer = setTimeout(() => { typeTimer = undefined; wakeTyping = undefined; resolve() }, 10)
      })
    }
  } catch {
    if (token === typingToken) textError.value = tr('傳送已停止；請核對主控台目前內容，不會自動重送。')
  } finally {
    if (token === typingToken) { typing.value = false; textDraft.value = '' }
  }
}
async function copyClipboard() {
  clipboardError.value = ''
  try { await navigator.clipboard.writeText(remoteClipboard.value) }
  catch { clipboardError.value = tr('無法自動複製；請選取文字後手動複製。') }
}

// One teardown path for user disconnect, tab switch, node change and unmount.
function teardown(why: string, socketClosed = false) {
  generation++
  closeText(); remoteClipboard.value = ''; clipboardOpen.value = false; clipboardError.value = ''
  const current = rfb, used = ticket
  if (current && !socketClosed) releaseHeld(current); else held.value = []
  rfb = null; ticket = ''; allowInput.value = false
  if (current && !socketClosed) { try { current.disconnect() } catch { /* already closed */ } }
  if (used) void closeKvmSession(used)
  if (phase.value !== 'idle' && !unmounted) { phase.value = 'disconnected'; reason.value = why }
}

// "admin" or "admin@<this BMC host>" (as saved by the browser). A saved entry for
// another BMC is refused instead of sending its password to this one.
function accountFor(value: string): string | null {
  const text = value.trim(), at = text.lastIndexOf('@')
  if (at < 0) return text
  return text.slice(at + 1) === displayHost.value && at > 0 ? text.slice(0, at) : null
}
// Operators rely on the browser password manager for BMC passwords. Chromium only;
// elsewhere the standard form fields let the browser offer to save.
async function rememberCredential(id: string, secret: string) {
  const Credential = (window as unknown as { PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential }).PasswordCredential
  if (!Credential || !navigator.credentials?.store) return
  try { await navigator.credentials.store(new Credential({ id, password: secret, name: `BMC ${displayHost.value}` })) } catch { /* user declined or unsupported */ }
}
let statusRevision = 0
let retentionTimer: ReturnType<typeof setTimeout> | undefined
async function refreshRetention() {
  clearTimeout(retentionTimer)
  const revision = ++statusRevision
  if (!canUseKvm.value || pending.value || loggingOut.value) {
    checkingRetention.value = false
    return
  }
  checkingRetention.value = true
  try {
    const result = await retainedKvmStatus(props.nodeId!)
    if (revision === statusRevision && !unmounted) {
      retained.value = result.retained
      idleMinutes.value = result.idleMinutes
      if (result.retained && typeof result.idleRemainingMs === 'number')
        retentionTimer = setTimeout(() => { void refreshRetention() }, result.idleRemainingMs + 100)
    }
  } catch {
    if (revision === statusRevision && !unmounted) retained.value = false
  } finally {
    if (revision === statusRevision && !unmounted) checkingRetention.value = false
  }
}

async function connect() {
  if (!canConnect.value) return
  const reuse = retained.value
  const user = reuse ? null : accountFor(username.value)
  if (!reuse && !user) { loginError.value = tr('這組儲存的帳密屬於其他 BMC，不會送到 {host}', { host: displayHost.value }); password.value = ''; return }
  const run = ++generation
  clearTimeout(retentionTimer)
  const secret = password.value
  password.value = ''
  phase.value = 'requesting'; loginError.value = ''; reason.value = ''
  const library = import('@novnc/novnc')   // fetched in parallel with the session
  library.catch(() => {})                  // surfaced below only if a session exists
  let session
  try { session = reuse ? await resumeKvmSession(props.nodeId!) : await createKvmSession(user!, secret, props.nodeId!) }
  catch (error) {
    if (run === generation) { phase.value = 'idle'; loginError.value = error instanceof Error ? tr(error.message) : tr('KVM 登入失敗') }
    return
  }
  if (run !== generation || unmounted) { if (session) void closeKvmSession(session.ticket); return }
  if (!session) {
    retained.value = false
    phase.value = 'idle'
    loginError.value = tr('BMC 工作階段已失效，請重新登入。')
    return
  }
  retained.value = true
  if (!reuse && user) {
    // Only credentials the BMC accepted are offered to the password manager.
    username.value = `${user}@${displayHost.value}`
    void rememberCredential(username.value, secret)
  }
  ticket = session.ticket; bmcHost.value = session.bmcHost
  phase.value = 'connecting'
  try {
    const { default: RfbClient } = await library
    if (run !== generation || unmounted || !screen.value) { if (run === generation) teardown(tr('畫面已關閉')); return }
    const instance = new RfbClient(screen.value, streamUrl(session.ticket), { shared: true })
    instance.viewOnly = true
    instance.clipViewport = false
    instance.scaleViewport = scaleMode.value === 'fit'
    instance.resizeSession = false
    instance.background = '#0c2140'
    rfb = instance
    instance.addEventListener('clipboard', event => {
      if (rfb !== instance || unmounted) return
      const text = (event as CustomEvent<{ text?: string }>).detail?.text
      if (typeof text === 'string') remoteClipboard.value = text
    })
    let failure = ''
    instance.addEventListener('connect', () => { if (rfb !== instance) return; phase.value = 'connected'; allowInput.value = props.active })
    instance.addEventListener('securityfailure', event => {
      const detail = (event as CustomEvent<{ status?: number; reason?: string }>).detail
      failure = tr('安全驗證失敗：{reason}', { reason: detail?.reason || detail?.status || tr('未知原因') })
    })
    instance.addEventListener('credentialsrequired', () => { failure = tr('BMC 要求額外的 VNC 認證，本主控台不支援'); instance.disconnect() })
    instance.addEventListener('disconnect', event => {
      if (rfb !== instance) return
      const clean = (event as CustomEvent<{ clean?: boolean }>).detail?.clean
      teardown(failure || (clean ? tr('BMC 已關閉連線') : tr('連線異常中斷')), true)
      // The browser cannot read the HTTP status of a rejected WebSocket upgrade.
      // The relay has already invalidated the session on BMC 401/403.
      void refreshRetention()
    })
  } catch (error) {
    if (run === generation) teardown(error instanceof Error ? tr('主控台初始化失敗：{message}', { message: error.message }) : tr('主控台初始化失敗'))
  }
}

function disconnect() { teardown(tr('使用者中斷')); void refreshRetention() }

async function logout() {
  if (!canUseKvm.value || !retained.value || loggingOut.value) return
  ++statusRevision
  clearTimeout(retentionTimer)
  checkingRetention.value = false
  loggingOut.value = true
  teardown('')
  const run = generation
  loginError.value = ''
  password.value = ''
  try {
    await logoutKvmSession(props.nodeId!)
    if (run !== generation || unmounted) return
    retained.value = false
    phase.value = 'idle'
  } catch {
    if (run === generation && !unmounted) loginError.value = tr('無法處理 BMC 保留工作階段。')
  } finally {
    if (run === generation && !unmounted) loggingOut.value = false
  }
}

watch(allowInput, value => { if (!value) { closeText(); releaseHeld() } if (rfb) { rfb.viewOnly = !value; if (value) rfb.focus() } })

async function sendCtrlAltDel() {
  if (!allowInput.value || phase.value !== 'connected' || typing.value) return
  try {
    await ElMessageBox.confirm(tr('Ctrl+Alt+Del 會直接送到伺服器主控台，可能立即重新開機。確定傳送？'), tr('傳送 Ctrl+Alt+Del'),
      { confirmButtonText: tr('傳送'), cancelButtonText: tr('取消'), type: 'warning' })
  } catch { return }
  if (allowInput.value && phase.value === 'connected') rfb?.sendCtrlAltDel()
}

// Fullscreen the stage so the hold-key bar under the console stays available.
function fullscreen() { void (stage.value ?? screen.value)?.requestFullscreen?.().catch(() => {}) }

// Grace period after leaving the tab: the stream stays open, input is paused
// and comes back on return.
const KEEP_MS = 10 * 60_000
let keepTimer: ReturnType<typeof setTimeout> | undefined
watch(() => props.active, active => {
  clearTimeout(keepTimer); keepTimer = undefined
  if (active) { if (phase.value === 'connected') allowInput.value = true; return }
  if (!pending.value) return
  allowInput.value = false
  keepTimer = setTimeout(() => { keepTimer = undefined; if (!props.active && pending.value) teardown(tr('離開 KVM 分頁超過 10 分鐘，連線已關閉')) }, KEEP_MS)
})
watch([() => props.bmcUrl, () => props.operational, () => props.nodeId], () => {
  if (pending.value) teardown(tr('機器已切換，連線已關閉'))
  ++generation; ++statusRevision
  retained.value = false; loggingOut.value = false; checkingRetention.value = false
  username.value = ''; password.value = ''; loginError.value = ''
  void refreshRetention()
})
watch(canUseKvm, () => { void refreshRetention() }, { immediate: true })
onBeforeUnmount(() => { clearTimeout(keepTimer); clearTimeout(retentionTimer); unmounted = true; ++statusRevision; password.value = ''; teardown('') })
</script>

<template>
  <section class="panel-card">
    <div class="panel-head">
      <h3>{{ tr('BMC KVM 遠端主控台') }}</h3>
      <div class="kvm-head-status">
        <el-tag v-if="hasUrl" type="info" size="small" effect="plain" class="mono">{{ bmcHost || displayHost }}</el-tag>
        <el-tag v-if="hasUrl" data-testid="kvm-status" :type="phase === 'connected' ? 'success' : phase === 'disconnected' ? 'danger' : 'info'" size="small">{{ statusText }}</el-tag>
      </div>
    </div>

    <div v-if="operational && power" class="kvm-power" data-testid="kvm-power">
      <span class="kvm-power-label">{{ tr('電源') }}</span>
      <el-tag :type="power.powerState === 'power on' ? 'success' : power.powerState === 'power off' ? 'info' : 'warning'" size="small" effect="plain" class="mono" data-testid="kvm-power-state">{{ power.powerState ?? tr('未知') }}</el-tag>
      <span class="kvm-power-spacer" />
      <el-button v-if="power.retryOf && power.targets.includes('check')" size="small" type="warning" plain :disabled="!canPower" data-testid="kvm-power-check" @click="sendPower('check')">{{ tr('核對電源狀態') }}</el-button>
      <el-dropdown trigger="click" :disabled="!canPower || !powerItems.length" @command="sendPower">
        <el-button size="small" type="primary" plain :disabled="!canPower || !powerItems.length" data-testid="kvm-power-menu">{{ tr('電源操作 ▾') }}</el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item v-for="i in powerItems" :key="i.id" :command="i.id" :divided="i.divided" :class="{ 'kvm-power-danger': i.danger }" :data-testid="`kvm-power-${i.id}`">{{ tr(i.label) }}</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
    <p v-if="operational && power?.reason" class="kvm-note" data-testid="kvm-power-reason">{{ tr(power.reason) }}</p>

    <template v-if="hasUrl">
      <p v-if="phase === 'requesting'" class="kvm-note">{{ tr('連線中（建立 BMC 工作階段）') }}</p>
      <p v-if="phase === 'disconnected'" class="kvm-note is-error" data-testid="kvm-disconnect-reason">{{ reason ? tr(reason) : tr('連線已關閉') }}</p>

      <p v-if="!operational" class="kvm-note">{{ tr('目前預覽的機器不是操作節點；請先切換到此機器，再開啟內嵌主控台。') }}</p>
      <div v-else-if="!live && retained" class="kvm-login kvm-retained-row" data-testid="kvm-retained-row">
        <span class="kvm-retained-text" data-testid="kvm-retained">{{ tr('BMC 已登入（保留中，{minutes} 分鐘未使用會自動登出）', { minutes: idleMinutes }) }}</span>
        <div class="kvm-retained-actions">
          <el-button type="primary" :disabled="!canConnect" :loading="phase === 'requesting'" data-testid="kvm-resume" @click="connect">{{ tr('連線') }}</el-button>
          <el-button type="danger" plain :disabled="!canUseKvm || checkingRetention || pending || loggingOut" data-testid="kvm-logout" @click="logout">{{ tr('登出') }}</el-button>
        </div>
      </div>
      <form v-else-if="!live" class="kvm-login" data-testid="kvm-login" @submit.prevent="connect">
        <el-input v-model="username" class="kvm-field" name="username" :placeholder="tr('BMC 帳號')" :aria-label="tr('BMC 帳號')" autocomplete="username" :disabled="phase === 'requesting'" data-testid="kvm-username" />
        <el-input v-model="password" class="kvm-field" type="password" name="password" :placeholder="tr('BMC 密碼')" :aria-label="tr('BMC 密碼')" autocomplete="current-password" :disabled="phase === 'requesting'" data-testid="kvm-password" />
        <el-button type="primary" native-type="submit" :loading="phase === 'requesting'" :disabled="!canConnect" data-testid="kvm-connect">
          {{ phase === 'disconnected' ? tr('重新連線') : tr('連線') }}
        </el-button>
      </form>
      <p v-if="loginError" class="kvm-note is-error" data-testid="kvm-error">{{ loginError }}</p>

      <div v-if="live" class="kvm-toolbar">
        <select v-model="scaleMode" data-testid="kvm-scale" :aria-label="tr('主控台縮放')" class="kvm-scale">
          <option value="fit">{{ tr('適應視窗') }}</option>
          <option value="native">{{ tr('原始大小 100%') }}</option>
        </select>
        <el-button v-if="remoteClipboard" size="small" data-testid="kvm-clipboard" @click="clipboardOpen=true">{{ tr('主控台剪貼簿') }}</el-button>
        <el-button size="small" :disabled="!allowInput || phase !== 'connected' || typing" data-testid="kvm-cad" @click="sendCtrlAltDel">{{ tr('傳送 Ctrl+Alt+Del') }}</el-button>
        <el-dropdown trigger="click" :disabled="!inputReady || typing" max-height="320px" @command="sendCombo">
          <el-button size="small" :disabled="!inputReady || typing" data-testid="kvm-keys">{{ tr('特殊按鍵 ▾') }}</el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item v-for="c in COMBOS" :key="c.id" :command="c.id" :divided="c.divided" :data-testid="`kvm-key-${c.id}`">{{ tr(c.label) }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button size="small" :disabled="phase !== 'connected'" data-testid="kvm-fullscreen" @click="fullscreen">{{ tr('全螢幕') }}</el-button>
        <el-button size="small" type="danger" plain data-testid="kvm-disconnect" @click="disconnect">{{ tr('中斷連線') }}</el-button>
        <el-button size="small" type="danger" plain :disabled="!canUseKvm || loggingOut" data-testid="kvm-logout" @click="logout">{{ tr('登出') }}</el-button>
      </div>
      <div v-if="live" class="kvm-text-row" data-testid="kvm-text-row">
        <el-input v-model="textDraft" class="kvm-text-input" size="small" maxlength="512" show-word-limit clearable :disabled="!inputReady || typing"
          :placeholder="tr('輸入要模擬鍵入主控台的文字（ASCII，最多 512 字）')" :aria-label="tr('待傳送文字')" data-testid="kvm-text-input" @keydown.enter.prevent="typeText(false)" />
        <el-button v-if="typing" size="small" data-testid="kvm-text-cancel" @click="cancelTyping">{{ tr('停止傳送') }}</el-button>
        <template v-else>
          <el-button size="small" :disabled="!inputReady || !textDraft" data-testid="kvm-text-send" @click="typeText(false)">{{ tr('傳送') }}</el-button>
          <el-button size="small" :disabled="!inputReady || !textDraft" data-testid="kvm-text-send-enter" @click="typeText(true)">{{ tr('傳送並按 Enter') }}</el-button>
        </template>
      </div>
      <p v-if="live && textError" class="kvm-note is-error" role="alert" data-testid="kvm-text-error">{{ textError }}</p>
      <div v-show="live" ref="stage" class="kvm-stage">
        <div ref="screen" class="kvm-frame-wrap kvm-screen" :class="{ 'kvm-native': scaleMode === 'native' }" data-testid="kvm-screen">
          <div v-if="poweredOff" class="kvm-off-overlay" data-testid="kvm-power-overlay" aria-live="polite">
            <span class="kvm-off-title">System is power off</span>
            <span class="kvm-off-sub">{{ tr('機器目前關機；開機後畫面會自動出現，不需要重新連線。') }}</span>
          </div>
        </div>
        <!-- Hold keys sit in a bar right under the console, aligned bottom-right (kept in fullscreen). -->
        <div v-if="live" class="kvm-hold kvm-hold-bar" data-testid="kvm-hold">
          <el-button v-for="[mod, label] in MODS" :key="mod" size="small" :type="held.includes(mod) ? 'warning' : 'default'" :disabled="!inputReady || typing"
            :aria-pressed="held.includes(mod)" :data-testid="`kvm-hold-${mod}`" @click="toggleHold(mod)">{{ held.includes(mod) ? tr('放開 {key}', { key: label }) : tr('按住 {key}', { key: label }) }}</el-button>
        </div>
      </div>
      <div v-if="!live" class="kvm-placeholder">{{ operational ? tr(retained ? '按「連線」開啟主控台。' : '輸入 BMC 帳密後按「連線」，主控台會顯示在這裡。') : tr('預覽中，不建立 KVM 連線。') }}</div>

    </template>
    <div v-else class="kvm-actions">
      <span class="kvm-none">{{ tr('目前狀態未提供 BMC 位址，無法載入 KVM。') }}</span>
    </div>
    <el-dialog v-model="clipboardOpen" :title="tr('主控台剪貼簿')" width="min(560px, 94vw)" append-to-body data-testid="kvm-clipboard-dialog">
      <el-input :model-value="remoteClipboard" type="textarea" :rows="6" readonly :aria-label="tr('主控台剪貼簿')" data-testid="kvm-clipboard-content" />
      <p v-if="clipboardError" class="kvm-note is-error">{{ clipboardError }}</p>
      <template #footer><el-button @click="clipboardOpen=false">{{ tr('關閉') }}</el-button><el-button data-testid="kvm-clipboard-copy" @click="copyClipboard">{{ tr('複製') }}</el-button></template>
    </el-dialog>
  </section>
</template>

<style scoped>
.kvm-head-status { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.kvm-power { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 10px; }
.kvm-power-label { font-size: 13px; font-weight: 600; }
.kvm-power-spacer { flex: 1 1 auto; }
.kvm-power .el-button + .el-dropdown, .kvm-power .el-button { margin-left: 0; }
:global(.kvm-power-danger) { color: var(--el-color-danger) !important; }
.kvm-scale { max-width: 100%; padding: 4px 8px; border: 1px solid var(--el-border-color); border-radius: 4px; color: var(--el-text-color-primary); background: var(--el-bg-color); }
.kvm-login { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 10px; }
.kvm-retained-text { font-size: 13px; color: var(--text); }
.kvm-retained-actions { display: inline-flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.kvm-field { width: 200px; max-width: 100%; }
.kvm-toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 10px; }
.kvm-toolbar .el-button, .kvm-login .el-button { margin-left: 0; }
.kvm-screen { position: relative; }
.kvm-screen.kvm-native { overflow: auto; }
.kvm-screen:fullscreen { height: 100vh; border-radius: 0; }
.kvm-stage { position: relative; }
.kvm-stage:fullscreen { background: #000; display: flex; flex-direction: column; }
.kvm-stage:fullscreen .kvm-screen { flex: 1 1 auto; height: auto; min-height: 0; border-radius: 0; }
.kvm-hold-bar { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-top: 8px; }
.kvm-stage:fullscreen .kvm-hold-bar { margin: 0; padding: 8px 12px; background: #0c2140; }
.kvm-hold-bar .el-button { margin-left: 0; }
.kvm-text-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 10px; }
.kvm-text-row .el-button { margin-left: 0; }
.kvm-text-input { flex: 1 1 280px; min-width: 0; }
.kvm-off-overlay { position: absolute; inset: 0; z-index: 2; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: #000; color: #fff; pointer-events: none; text-align: center; padding: 16px; }
.kvm-off-title { font-family: Georgia, 'Times New Roman', serif; font-size: clamp(22px, 4vw, 40px); }
.kvm-off-sub { font-size: 13px; color: #b5b5b5; }
.kvm-note { margin: 0 0 10px; font-size: 12.5px; color: var(--muted); }
.kvm-note.is-error { color: var(--danger); font-weight: 600; }
</style>
