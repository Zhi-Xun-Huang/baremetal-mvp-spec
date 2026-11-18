import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import { join } from 'node:path'
import type { ActionId, DemoState, Stage } from '../../contracts/demo-api'

// Synthetic only: no real BMC, host or credential. The RFB server side is a
// minimal in-test handshake (RFB 3.8, security None) so noVNC reaches 'connected'.
const TICKET = 'a'.repeat(64)
const USER = 'synthetic-user', PASSWORD = 'synthetic-password-not-real'

function fixture(): DemoState {
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const machine: DemoState['machine'] = { id: 'SYN-UUID', name: 'SYN-NODE', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1', managementIp: '192.0.2.10', mac: '02:00:00:00:00:01', bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 64, memoryGiB: 512, gpus: [], disks: [{ model: 'Synthetic SSD', serial: 'SYN-DISK', wwn: 'eui.synthetic', sizeBytes: 1e12, role: 'OS' }], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'redfish', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } }
  return {
    fleetEnabled: true, machine, connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '合成' },
    stages: ids.map((id, i) => ({ id, title: id, buttonLabel: id, description: '合成測試步驟', reason: '', destructive: false, enabled: false, status: i < 3 ? 'completed' : 'pending' } as Stage)),
    jobs: [], evidence: [], quarantine: false, updatedAt: new Date().toISOString(),
    assets: [{ machine: structuredClone(machine), readOnly: false, note: '' }, { machine: { ...structuredClone(machine), id: 'SYN-OTHER', name: 'SYN-OTHER', bmcUrl: 'https://other.invalid/kvm' }, readOnly: true, note: '' }],
    catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
  }
}

function serverInit() {
  const b = Buffer.alloc(24 + 3)
  b.writeUInt16BE(640, 0); b.writeUInt16BE(480, 2)
  b.set([32, 24, 0, 1], 4); b.writeUInt16BE(255, 8); b.writeUInt16BE(255, 10); b.writeUInt16BE(255, 12); b.set([16, 8, 0], 14)
  b.writeUInt32BE(3, 20); b.write('SYN', 24)
  return b
}

async function fakeKvm(page: Page, options: { sessionStatus?: number; sessionBody?: string; echoNode?: string; jobs?: DemoState['jobs'] } = {}) {
  const state = fixture()
  if (options.jobs) state.jobs = options.jobs
  const sessions: Array<{ body: unknown; headers: Record<string, string> }> = [], closes: unknown[] = []
  const sockets: Array<{ url: string; closed: boolean; fromClient: Buffer[]; route: WebSocketRoute }> = []
  await page.route('**/demo-api/**', async route => {
    const path = new URL(route.request().url()).pathname.split('/').at(-1)!
    await route.fulfill({ json: path === 'bootstrap' ? { csrf: 'SYN-CSRF', state } : state })
  })
  await page.route('**/demo-api/kvm/session', async route => {
    sessions.push({ body: route.request().postDataJSON(), headers: route.request().headers() })
    if (options.sessionStatus) await route.fulfill({ status: options.sessionStatus, body: options.sessionBody ?? '', contentType: 'text/plain' })
    else await route.fulfill({ json: { ticket: TICKET, expiresAt: new Date(Date.now() + 60000).toISOString(), bmcHost: '192.0.2.44', nodeUuid: options.echoNode ?? route.request().headers()['x-demo-node'] } })
  })
  await page.route('**/demo-api/kvm/close', async route => { closes.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }) })
  await page.route('**/demo-api/kvm/status', route => route.fulfill({ json: { retained: false, idleMinutes: 15 } }))
  await page.routeWebSocket(/\/demo-api\/kvm\/stream/, ws => {
    const socket = { url: ws.url(), closed: false, fromClient: [] as Buffer[], route: ws }
    sockets.push(socket)
    ws.onClose(() => { socket.closed = true })
    ws.onMessage(message => {
      const data = typeof message === 'string' ? Buffer.from(message) : message
      socket.fromClient.push(data)
      const step = socket.fromClient.length
      if (step === 1) ws.send(Buffer.from([1, 1]))                 // after ProtocolVersion: one type, None
      else if (step === 2) ws.send(Buffer.from([0, 0, 0, 0]))      // SecurityResult OK
      else if (step === 3) ws.send(serverInit())                    // after ClientInit
    })
    ws.send(Buffer.from('RFB 003.008\n'))
  })
  return { sessions, closes, sockets }
}

async function openKvm(page: Page) {
  await page.goto('/'); await page.getByTestId('tab-kvm').click()
  // Test harness only: Playwright's routeWebSocket mock is an empty subclass, and
  // noVNC checks send/close/... on the socket's own prototype. Copy them down.
  await page.evaluate(() => {
    const own = WebSocket.prototype, base = Object.getPrototypeOf(own)
    for (const key of Object.getOwnPropertyNames(base)) if (!(key in Object.getOwnPropertyDescriptors(own))) Object.defineProperty(own, key, Object.getOwnPropertyDescriptor(base, key)!)
  })
}
async function connect(page: Page) {
  await page.getByTestId('kvm-username').fill(USER)
  await page.getByTestId('kvm-password').fill(PASSWORD)
  await page.getByTestId('kvm-connect').click()
}
const keyEvents = (s: { fromClient: Buffer[] }) => s.fromClient.slice(3).filter(b => b[0] === 4).length
const typedKeys = (s: { fromClient: Buffer[] }) => s.fromClient.slice(3).filter(b => b[0] === 4 && b.length === 8).map(b => [b[1], b.readUInt32BE(4)])

test('console zoom changes the existing canvas immediately and persists without reconnecting',async({page})=>{
  await page.setViewportSize({width:500,height:900})
  const {sockets,sessions}=await fakeKvm(page)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  const canvas=page.getByTestId('kvm-screen').locator('canvas')
  const width=()=>canvas.evaluate(el=>parseFloat((el as HTMLElement).style.width))
  await expect.poll(width).toBeLessThan(640)
  await page.getByTestId('kvm-scale').selectOption('native')
  await expect.poll(width).toBe(640)
  await expect(page.getByTestId('kvm-screen')).toHaveClass(/kvm-native/)
  expect(sockets).toHaveLength(1);expect(sessions).toHaveLength(1)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-scale')).toHaveValue('native')
  await page.getByTestId('kvm-scale').selectOption('fit')
  await expect.poll(width).toBeLessThan(640)
})

test('inline text box types exact ASCII key pairs, optionally followed by Return, and never persists content',async({page})=>{
  const {sockets,sessions}=await fakeKvm(page)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  await expect(page.getByTestId('kvm-text-dialog')).toHaveCount(0)
  await page.getByTestId('kvm-text-input').fill('Ab !')
  await page.getByTestId('kvm-text-send-enter').click()
  const pair=(k:number)=>[[1,k],[0,k]],shifted=(k:number)=>[[1,0xffe1],...pair(k),[0,0xffe1]]
  const expected=[...shifted(65),...pair(98),...pair(32),...shifted(33),...pair(0xff0d)]
  await expect.poll(()=>typedKeys(sockets[0]!)).toEqual(expected)
  await expect(page.getByTestId('kvm-text-input')).toHaveValue('')
  await page.getByTestId('kvm-text-input').fill('z')
  await page.getByTestId('kvm-text-input').press('Enter')
  await expect.poll(()=>typedKeys(sockets[0]!).slice(expected.length)).toEqual([[1,122],[0,122]])
  // Shell metacharacters need Shift on the BMC; their unshifted neighbours must not get it.
  await page.getByTestId('kvm-text-input').fill(`|+:"-=;'\\`)
  await page.getByTestId('kvm-text-send').click()
  const shell=[...shifted(124),...shifted(43),...shifted(58),...shifted(34),...pair(45),...pair(61),...pair(59),...pair(39),...pair(92)]
  await expect.poll(()=>typedKeys(sockets[0]!).slice(expected.length+2)).toEqual(shell)
  const persisted=await page.evaluate(()=>JSON.stringify({...localStorage})+JSON.stringify({...sessionStorage})+location.href)
  expect(persisted).not.toContain('Ab !')
  expect(sessions).toHaveLength(1)
})

test('non-ASCII text rejects the whole input and held modifiers must be released',async({page})=>{
  const {sockets}=await fakeKvm(page)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  await page.getByTestId('kvm-text-input').fill('valid prefix 中文')
  await page.getByTestId('kvm-text-send').click()
  await expect(page.getByTestId('kvm-text-error')).toContainText('尚未傳送任何文字')
  expect(typedKeys(sockets[0]!)).toEqual([])
  // Hold keys sit in a bar under the console (not over it), aligned to its right edge.
  await expect(page.locator('.kvm-stage').getByTestId('kvm-hold-ctrl')).toBeVisible()
  const screen=(await page.getByTestId('kvm-screen').boundingBox())!, bar=(await page.getByTestId('kvm-hold').boundingBox())!
  const lastKey=(await page.getByTestId('kvm-hold-win').boundingBox())!
  expect(bar.y).toBeGreaterThanOrEqual(screen.y+screen.height-1)
  expect(Math.abs(lastKey.x+lastKey.width-(screen.x+screen.width))).toBeLessThanOrEqual(2)
  await page.getByTestId('kvm-hold-ctrl').click()
  await page.getByTestId('kvm-text-input').fill('abc')
  await page.getByTestId('kvm-text-send').click()
  await expect(page.getByTestId('kvm-text-error')).toContainText('請先放開')
  expect(typedKeys(sockets[0]!)).toEqual([[1,0xffe3]])
})

test('typing can be cancelled and disconnect stops it without leaving a pressed key',async({page})=>{
  const {sockets}=await fakeKvm(page)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  await page.getByTestId('kvm-text-input').fill('a'.repeat(512))
  await page.getByTestId('kvm-text-send').click()
  await page.getByTestId('kvm-text-cancel').click()
  const stopped=typedKeys(sockets[0]!).length
  expect(stopped).toBeGreaterThan(0);expect(stopped).toBeLessThan(1024);expect(stopped%2).toBe(0)
  await page.waitForTimeout(100)
  expect(typedKeys(sockets[0]!).length).toBe(stopped)
  await page.getByTestId('kvm-text-input').fill('b'.repeat(512))
  await page.getByTestId('kvm-text-send').click()
  await sockets[0]!.route.close({code:1000,reason:'synthetic'})
  await expect(page.getByTestId('kvm-status')).toHaveText('已中斷')
  await expect(page.getByTestId('kvm-text-input')).toHaveCount(0)
  const after=typedKeys(sockets[0]!).length
  await page.waitForTimeout(100)
  expect(typedKeys(sockets[0]!).length).toBe(after);expect(after%2).toBe(0)
})

test('server clipboard is displayed locally without sending keystrokes',async({page})=>{
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async(text:string)=>{
      (window as unknown as {__copied:string}).__copied=text
    }}})
  })
  const {sockets}=await fakeKvm(page)
  await openKvm(page);await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  const text=Buffer.from('SYN clipboard'),packet=Buffer.alloc(8+text.length)
  packet[0]=3;packet.writeUInt32BE(text.length,4);text.copy(packet,8)
  sockets[0]!.route.send(packet)
  await page.getByTestId('kvm-clipboard').click()
  await expect(page.getByTestId('kvm-clipboard-content')).toHaveValue('SYN clipboard')
  await page.getByTestId('kvm-clipboard-copy').click()
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {__copied:string}).__copied)).toBe('SYN clipboard')
  expect(typedKeys(sockets[0]!)).toEqual([])
})

test('KVM renders no iframe and never auto-connects', async ({ page }) => {
  const { sessions, sockets } = await fakeKvm(page)
  await openKvm(page)
  await expect(page.locator('iframe')).toHaveCount(0)
  await expect(page.getByTestId('kvm-status')).toHaveText('未連線')
  await expect(page.getByTestId('kvm-connect')).toBeDisabled()
  await expect(page.getByTestId('kvm-password')).toHaveAttribute('autocomplete', 'current-password')
  await expect(page.getByTestId('kvm-username')).toHaveAttribute('autocomplete', 'username')
  await page.getByTestId('tab-flow').click(); await page.getByTestId('tab-kvm').click()
  await page.waitForTimeout(300)
  expect(sessions).toHaveLength(0); expect(sockets).toHaveLength(0)
})

test('connect sends credentials once with CSRF and node headers, clears the password and opens the ticket stream', async ({ page }) => {
  const { sessions, sockets } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  await expect(page.locator('.kvm-head-status')).toContainText('192.0.2.44')
  await expect(page.getByTestId('kvm-status')).not.toContainText('192.0.2.44')
  expect(sessions).toHaveLength(1)
  expect(sessions[0]!.body).toEqual({ username: USER, password: PASSWORD })
  expect(sessions[0]!.headers['x-demo-csrf']).toBe('SYN-CSRF')
  expect(sessions[0]!.headers['x-demo-node']).toBe('SYN-UUID')
  expect(sockets).toHaveLength(1)
  const url = new URL('/demo-api/kvm/stream', page.url())
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('ticket', TICKET)
  expect(sockets[0]!.url).toBe(url.href)
  await expect(page.locator('iframe')).toHaveCount(0)
  await expect(page.getByTestId('kvm-screen').locator('canvas')).toHaveCount(1)
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href)
  expect(stored).not.toContain(PASSWORD); expect(stored).not.toContain(USER)
  await page.getByTestId('kvm-disconnect').click()
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
  await expect(page.getByTestId('kvm-connect')).toHaveText('重新連線')
  await expect(page.getByTestId('kvm-connect')).toBeDisabled()
})

test('keyboard and mouse work directly after connecting with no input switch; Ctrl+Alt+Del still confirms', async ({ page }) => {
  const { sockets } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  await expect(page.getByTestId('kvm-input-toggle')).toHaveCount(0)
  await expect(page.getByTestId('kvm-mode')).toHaveCount(0)
  await page.getByTestId('kvm-screen').locator('canvas').click(); await page.keyboard.press('a')
  await expect.poll(() => keyEvents(sockets[0]!)).toBe(2)
  const box = page.locator('.el-message-box')
  await page.getByTestId('kvm-cad').click()
  await expect(box).toContainText('Ctrl+Alt+Del')
  await box.getByRole('button', { name: '取消' }).click()
  await page.waitForTimeout(200)
  expect(keyEvents(sockets[0]!)).toBe(2)
  await page.getByTestId('kvm-cad').click()
  await box.getByRole('button', { name: '傳送' }).click()
  await expect.poll(() => keyEvents(sockets[0]!)).toBeGreaterThan(2)
})

test('a powered-off host is called out so a blank console is not mistaken for a fault', async ({ page }) => {
  await fakeKvm(page)
  await openKvm(page)
  await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  const overlay = page.getByTestId('kvm-screen').getByTestId('kvm-power-overlay')
  await expect(overlay).toBeVisible()
  await expect(overlay).toContainText('System is power off')
})

test('a powered-on host shows no power notice', async ({ page }) => {
  await page.route('**/demo-api/**', async route => {
    const state = fixture(); state.machine.powerState = 'power on'; state.assets[0]!.machine.powerState = 'power on'
    const path = new URL(route.request().url()).pathname.split('/').at(-1)!
    await route.fulfill({ json: path === 'bootstrap' ? { csrf: 'SYN-CSRF', state } : state })
  })
  await page.goto('/'); await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-connect')).toBeVisible()
  await expect(page.getByTestId('kvm-power-overlay')).toHaveCount(0)
})

test('中斷連線 closes the socket and POSTs close for the ticket', async ({ page }) => {
  const { sockets, closes } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  await page.getByTestId('kvm-disconnect').click()
  await expect.poll(() => sockets[0]!.closed).toBe(true)
  await expect.poll(() => closes).toEqual([{ ticket: TICKET }])
  await expect(page.getByTestId('kvm-status')).toHaveText('已中斷')
  await expect(page.getByTestId('kvm-disconnect-reason')).toHaveText('使用者中斷')
})

test('server-side close shows the reason and requires credentials when no retained session exists', async ({ page }) => {
  const { sockets, sessions } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  await sockets[0]!.route.close({ code: 1000, reason: 'synthetic' })
  await expect(page.getByTestId('kvm-status')).toHaveText('已中斷')
  await expect(page.getByTestId('kvm-connect')).toHaveText('重新連線')
  await page.getByTestId('kvm-password').fill(PASSWORD); await page.getByTestId('kvm-connect').click()
  await expect.poll(() => sessions.length).toBe(2)
})

test('a 403 from a LAN peer shows the loopback-only message and opens no stream', async ({ page }) => {
  const { sockets } = await fakeKvm(page, { sessionStatus: 403, sessionBody: 'LAN access only' })
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-error')).toContainText('KVM 登入只允許在 Demo 主機本機的瀏覽器進行。')
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
  await expect(page.getByTestId('kvm-status')).toHaveText('未連線')
  expect(sockets).toHaveLength(0)
})

test('leaving the KVM tab keeps the session (input paused) and closes it only after the grace period', async ({ page }) => {
  await page.clock.install()
  const { sockets, closes } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  const events = () => sockets[0]!.fromClient.slice(3).filter(b => b[0] === 4 && b.length === 8).map(b => [b[1], b.readUInt32BE(4)])
  await page.getByTestId('kvm-hold-alt').click()
  await expect.poll(events).toEqual([[1, 0xffe9]])
  await page.getByTestId('tab-flow').click()
  await page.clock.runFor(9 * 60_000)
  await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  expect(sockets[0]!.closed).toBe(false); expect(closes).toEqual([])
  // The held Alt was released on leaving; input comes back on return.
  expect(events()).toEqual([[1, 0xffe9], [0, 0xffe9]])
  await expect(page.getByTestId('kvm-hold-alt')).toHaveText('按住 Alt')
  await expect(page.getByTestId('kvm-hold-alt')).toBeEnabled()
  await page.getByTestId('tab-flow').click()
  await page.clock.runFor(10 * 60_000 + 1000)
  await expect.poll(() => sockets[0]!.closed).toBe(true)
  await expect.poll(() => closes).toEqual([{ ticket: TICKET }])
  await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-disconnect-reason')).toContainText('離開 KVM 分頁超過 10 分鐘')
  expect(sockets).toHaveLength(1)
})

test('changing the selected node on the KVM tab disconnects; a preview node gets no session form', async ({ page }) => {
  const { sockets, closes, sessions } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  await page.locator('.machine-select .el-select__wrapper').click()
  await page.getByRole('option', { name: 'SYN-OTHER', exact: true }).click()
  await expect.poll(() => sockets[0]!.closed).toBe(true)
  await expect.poll(() => closes).toEqual([{ ticket: TICKET }])
  await expect(page.getByTestId('kvm-status')).toHaveText('未連線')
  await expect(page.getByTestId('kvm-login')).toHaveCount(0)
  await expect(page.getByText('目前預覽的機器不是操作節點', { exact: false })).toBeVisible()
  expect(sessions).toHaveLength(1)
})

test('a session bound to a different node than the one on screen is closed and never streamed', async ({ page }) => {
  const { sessions, closes, sockets } = await fakeKvm(page, { echoNode: 'SYN-OTHER' })
  await openKvm(page); await connect(page)
  await expect(page.getByText('KVM 工作階段不屬於畫面上的節點，已關閉')).toBeVisible()
  expect(sessions[0]!.headers['x-demo-node']).toBe('SYN-UUID')
  await expect.poll(() => closes.length).toBe(1)
  expect(closes[0]).toEqual({ ticket: TICKET })
  expect(sockets).toHaveLength(0)
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
})

test('browser-saved account@host credentials: own host is stripped and remembered, another BMC entry is refused', async ({ page }) => {
  await page.addInitScript(() => {
    const stored: unknown[] = [];(window as unknown as { __stored: unknown[] }).__stored = stored
    ;(window as unknown as { PasswordCredential: unknown }).PasswordCredential = class { constructor(public data: { id: string; password: string; name?: string }) {} }
    Object.defineProperty(navigator, 'credentials', { value: { store: async (c: { data: unknown }) => { stored.push(c.data) } } })
  })
  const { sessions } = await fakeKvm(page)
  await openKvm(page)
  await page.getByTestId('kvm-username').fill('admin@other.invalid')
  await page.getByTestId('kvm-password').fill(PASSWORD)
  await page.getByTestId('kvm-connect').click()
  await expect(page.getByTestId('kvm-error')).toContainText('屬於其他 BMC')
  expect(sessions).toHaveLength(0)
  await expect(page.getByTestId('kvm-password')).toHaveValue('')
  await page.getByTestId('kvm-username').fill(`${USER}@console.invalid`)
  await page.getByTestId('kvm-password').fill(PASSWORD)
  await page.getByTestId('kvm-connect').click()
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  expect(sessions[0]!.body).toEqual({ username: USER, password: PASSWORD })
  const stored = await page.evaluate(() => (window as unknown as { __stored: unknown[] }).__stored)
  expect(stored).toEqual([{ id: `${USER}@console.invalid`, password: PASSWORD, name: 'BMC console.invalid' }])
  const persisted = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href)
  expect(persisted).not.toContain(PASSWORD)
})

test('held modifiers and the special-key menu send RFB key events, and held keys are released on disconnect', async ({ page }) => {
  const { sockets } = await fakeKvm(page)
  await openKvm(page); await connect(page)
  await expect(page.getByTestId('kvm-status')).toContainText('已連線')
  const events = () => sockets[0]!.fromClient.slice(3).filter(b => b[0] === 4 && b.length === 8).map(b => [b[1], b.readUInt32BE(4)])
  await page.getByTestId('kvm-hold-ctrl').click()
  await expect(page.getByTestId('kvm-hold-ctrl')).toHaveText('放開 Ctrl')
  await expect.poll(events).toEqual([[1, 0xffe3]])
  // Ctrl is already held, so Ctrl+Alt+F2 only adds Alt and F2.
  await page.getByTestId('kvm-keys').click()
  await page.getByTestId('kvm-key-ctrl-alt-f2').click()
  await expect.poll(events).toEqual([[1, 0xffe3], [1, 0xffe9], [1, 0xffbf], [0, 0xffbf], [0, 0xffe9]])
  // Disconnecting releases the held Ctrl before the socket closes.
  await page.getByTestId('kvm-disconnect').click()
  await expect.poll(events).toEqual([[1, 0xffe3], [1, 0xffe9], [1, 0xffbf], [0, 0xffbf], [0, 0xffe9], [0, 0xffe3]])
})

function longKvmLog(): DemoState['jobs'] {
  const at = '2026-11-11T03:20:00Z'
  return [{
    id: 'SYN-KVM-LAYOUT-JOB',
    action: 'inspect',
    title: '硬體盤點',
    status: 'completed',
    createdAt: at,
    finishedAt: at,
    result: '合成盤點完成',
    events: Array.from({ length: 32 }, (_, index) => ({
      at,
      kind: 'info',
      message: `合成盤點事件 ${index + 1} · ${'synthetic-event-detail-'.repeat(8)}`,
    })),
  }]
}

test('the KVM job log sits above the console, scrolls internally and keeps its collapse state', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await fakeKvm(page, { jobs: longKvmLog() })
  await openKvm(page)
  await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  const machine = page.getByTestId('machine-card')
  const log = page.getByTestId('kvm-job-log')
  const content = page.getByTestId('kvm-log-content')
  const toggle = page.getByTestId('kvm-log-toggle')
  const main = page.locator('.kvm-main')
  const screen = page.getByTestId('kvm-screen')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle).toHaveAttribute('title', '收合工作日誌，讓主控台往上移')
  await expect(content).toContainText('合成盤點事件 32')
  await page.evaluate(() => window.scrollTo(0, 0))
  const [machineBox, logBox, expanded, screenBox] = await Promise.all([
    machine.boundingBox(), log.boundingBox(), main.boundingBox(), screen.boundingBox(),
  ])
  expect(machineBox!.y + machineBox!.height).toBeLessThanOrEqual(logBox!.y)
  expect(logBox!.y + logBox!.height).toBeLessThanOrEqual(expanded!.y)
  expect(Math.abs(logBox!.width - expanded!.width)).toBeLessThan(4)
  expect(screenBox!.y).toBeGreaterThanOrEqual(0)
  expect(screenBox!.y).toBeLessThan(900)

  const logSize = await content.evaluate(el => ({ visible: el.clientHeight, total: el.scrollHeight }))
  expect(logSize.visible).toBeLessThanOrEqual(240)
  expect(logSize.total).toBeGreaterThan(logSize.visible)
  await content.press('End')
  await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  await content.press('Home')
  await expect.poll(() => content.evaluate(el => el.scrollTop)).toBe(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  const screenshotDir = process.env.AIDC_T73_SCREENSHOTS
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'kvm-log-expanded.png'), animations: 'disabled' })

  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(log.getByRole('heading', { name: '工作日誌' })).toBeVisible()
  await expect(toggle).toHaveText('工作日誌')
  await expect(content).toHaveCount(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  const collapsed = (await main.boundingBox())!
  expect(collapsed.y).toBeLessThan(expanded!.y)
  expect((await screen.boundingBox())!.y).toBeLessThan(screenBox!.y)
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'kvm-log-collapsed.png'), animations: 'disabled' })

  await page.reload()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(content).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(content).toContainText('合成盤點事件 32')
  await page.evaluate(() => window.scrollTo(0, 0))
  expect(Math.abs((await main.boundingBox())!.y - expanded!.y)).toBeLessThan(4)
  await page.getByTestId('language-toggle').click()
  await expect(toggle).toHaveAttribute('title', 'Collapse the job log to move the console up')
})

test('the KVM job log and console fit a 390px viewport in both log states', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await fakeKvm(page, { jobs: longKvmLog() })
  await openKvm(page)
  await connect(page)
  await expect(page.getByTestId('kvm-status')).toHaveText('已連線')
  const toggle = page.getByTestId('kvm-log-toggle')
  const content = page.getByTestId('kvm-log-content')
  const pageWidth = () => page.evaluate(() => document.documentElement.scrollWidth)
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(content).toBeVisible()
  expect(await pageWidth()).toBeLessThanOrEqual(390)
  expect(await content.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(await pageWidth()).toBeLessThanOrEqual(390)
})
