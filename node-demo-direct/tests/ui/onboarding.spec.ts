import { test, expect, type Page } from '@playwright/test'
import type { ActionId, ApprovalDisk, DemoState, Stage, StorageApprovalPlan, StorageApprovalView } from '../../contracts/demo-api'
import type { EnrollmentIdentity, EnrollmentInput, EnrollmentPlan } from '../../contracts/onboarding'

// All identities, addresses, hardware and credentials below are synthetic.
const CURRENT_ID = '10000000-0000-4000-8000-000000000001'
const NEW_ID = '20000000-0000-4000-8000-000000000002'
const PLAN_ID = '30000000-0000-4000-8000-000000000003'
const CONFIRMATION = '確認入庫 SYN-NEW-HOST'
const enrollment: EnrollmentInput = {
  displayName: 'SYN-NEW-HOST', nodeName: 'syn-new-ironic',
  bmcAddress: 'https://192.168.100.20', bmcUsername: 'synthetic-user', bmcPassword: 'synthetic-password-not-real',
  redfishSystemId: '/redfish/v1/Systems/1', bootInterface: 'ipxe', mac: '02:00:00:00:00:22', ip: '192.168.100.30', verifyCa: true,
}

function fixture(isNew = false): DemoState {
  const existing: DemoState['machine'] = {
    id: CURRENT_ID, name: 'SYN-EXISTING', vendor: 'Synthetic', model: 'Prior fixture', serial: 'SYN-PRIOR-SERIAL',
    managementIp: '192.168.100.10', mac: '02:00:00:00:00:11', bmcUrl: '', cpu: 'SYN PRIOR CPU', cpuThreads: 64,
    memoryGiB: 512, gpus: ['SYN PRIOR GPU'],
    disks: [{ model: 'SYN PRIOR DISK', serial: 'SYN-PRIOR-DISK', wwn: 'eui.synthetic-prior', sizeBytes: 1e12, role: 'OS' }],
    provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'agent',
    disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  const added: DemoState['machine'] = {
    ...structuredClone(existing), id: NEW_ID, name: enrollment.displayName, vendor: '', model: '', serial: '',
    managementIp: enrollment.ip, mac: enrollment.mac, cpu: '', cpuThreads: null, memoryGiB: null, gpus: [], disks: [],
    provisionState: 'enroll', powerState: 'None',
  }
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const names = ['入庫建檔', '準備機器', '硬體盤點', '磁碟擦除', '網路與部署準備', '部署作業系統', '開機與交付驗收', '退役回收']
  return {
    fleetEnabled: true,
    onboardingStatus: { pendingOperations: [], oldRemovalPending: null },
    machine: isNew ? added : existing,
    assets: isNew ? [
      { machine: existing, readOnly: false, note: '' }, { machine: added, readOnly: false, note: '' },
    ] : [{ machine: existing, readOnly: false, note: '' }],
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: '請先盤點新機器。' },
    stages: ids.map((id, index) => ({
      id, title: names[index]!, buttonLabel: names[index]!, description: '合成生命週期', reason: '',
      destructive: ['erase', 'deploy', 'recycle'].includes(id), enabled: id === 'prepare',
      status: id === 'enroll' ? 'completed' : id === 'prepare' ? 'ready' : 'pending',
    } as Stage)),
    jobs: [], evidence: [], catalog: { images: [], checkedAt: new Date().toISOString(), error: null, notice: '' },
    quarantine: false, updatedAt: new Date().toISOString(),
  }
}

const APPROVAL_PLAN_ID = '40000000-0000-4000-8000-000000000004'
const APPROVAL_CONFIRMATION = '核定磁碟 SYN-EXISTING'
const approvalDisks: ApprovalDisk[] = [
  { wwn: 'eui.synthetic-a', serial: 'SYN-DISK-A', model: 'SYN NVME A', transport: 'nvme', sizeBytes: 3.84e12 },
  { wwn: 'eui.synthetic-b', serial: 'SYN-DISK-B', model: 'SYN NVME B', transport: 'nvme', sizeBytes: 3.84e12 },
  { wwn: 'naa.synthetic-c', serial: 'SYN-DISK-C', model: 'SYN SATA C', transport: 'sata', sizeBytes: 480e9 },
]
function pendingApproval(eligible = true): StorageApprovalView {
  return { required: true, approved: false, approvedAt: null, inventoryCapturedAt: '2026-10-27T01:00:00Z', eligible,
    reason: eligible ? '' : 'SYN 盤點報告已過期，請重新盤點後再核定。', disks: approvalDisks }
}

type CapturedRequest = { method: string; path: string; node: string | undefined; body: Record<string, unknown> }
async function fakeOnboardingApi(page: Page, execution: 'registered' | 'unknown' | 'abort' = 'registered') {
  const requests: CapturedRequest[] = []
  const control = { registered: false, resolveRegistered: false, editRejected:false, registrationBoot: undefined as EnrollmentIdentity['bootInterface'], approval: undefined as StorageApprovalView | undefined, exitEnabled: false }
  const withExit = (state: DemoState): DemoState => control.exitEnabled ? { ...state, stages: [
    ...state.stages.map(x => ({ ...x, enabled: false, status: ['enroll', 'prepare', 'inspect'].includes(x.id) ? 'completed' : 'pending' } as Stage)),
    { id: 'decommission', title: '退出並刪除機器', buttonLabel: '整理並刪除機器', description: '合成', reason: '', destructive: true, enabled: true, status: 'ready' } as Stage] } : state
  const withApproval = (state: DemoState): DemoState => withExit(control.approval ? { ...state, storageApproval: control.approval } : state)
  await page.route('**/demo-api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.slice('/demo-api'.length)
    const method = request.method()
    const body = method === 'POST' ? request.postDataJSON() ?? {} : {}
    const node = request.headers()['x-demo-node']
    requests.push({ method, path, node, body })
    let data: unknown
    if (path === '/bootstrap') data = { csrf: 'synthetic-csrf', state: withApproval(fixture()) }
    else if (path === '/state' || path === '/images') data = withApproval(fixture(control.registered && node === NEW_ID))
    else if (path === '/storage-approval/prepare') data = {
      id: APPROVAL_PLAN_ID, confirmation: APPROVAL_CONFIRMATION, expiresAt: new Date(Date.now() + 120000).toISOString(),
      disks: approvalDisks, summary: ['SYN 核定本次盤點回報的完整磁碟集合。'],
    } satisfies StorageApprovalPlan
    else if (path === '/storage-approval/execute') {
      control.approval = { ...pendingApproval(), required: false, approved: true, approvedAt: new Date().toISOString() }
      data = withApproval({ ...fixture(), updatedAt: new Date(Date.now() + 1000).toISOString() })
    }
    else if (path === '/storage-approval/revoke') {
      control.approval = pendingApproval()
      data = withApproval({ ...fixture(), updatedAt: new Date(Date.now() + 1000).toISOString() })
    }
    else if (path === '/onboarding/registration/read') {const {bmcUsername:_,bmcPassword:__,bootInterface:___,...identity}=enrollment;data={...identity,...(control.registrationBoot?{bootInterface:control.registrationBoot}:{})}}
    else if (path === '/onboarding/registration/prepare') data={id:PLAN_ID,confirmation:'更新合成機器',expiresAt:new Date(Date.now()+120000).toISOString()}
    else if (path === '/onboarding/registration/execute' && control.editRejected){await route.fulfill({status:409,json:{error:'SYN_PREVIEW_CHANGED_NO_WRITE'}});return}
    else if (path === '/onboarding/registration/execute' || path === '/onboarding/registration/resolve') data={saved:true}
    else if (path === '/onboarding/machine/prepare') data={id:PLAN_ID,nodeUuid:CURRENT_ID,nodeName:'SYN-EXISTING',confirmation:'刪除合成機器'}
    else if (path === '/onboarding/machine/execute') data={deleted:true}
    else if (path === '/onboarding/prepare') {
      const identity = body as unknown as EnrollmentIdentity
      data = {
        id: PLAN_ID, nodeUuid: NEW_ID, nodeName: identity.nodeName, displayName: identity.displayName,
        confirmation: CONFIRMATION, expiresAt: new Date(Date.now() + 120000).toISOString(),
        summary: ['建立合成 Ironic 節點與網卡，不啟動硬體操作。'],
      } satisfies EnrollmentPlan
    } else if (path === '/onboarding/execute') {
      if (execution === 'abort') { await route.abort(); return }
      control.registered = execution === 'registered'
      data = control.registered
        ? { status: 'registered', nodeId: NEW_ID, operationId: PLAN_ID }
        : { status: 'unknown', operationId: PLAN_ID, reason: '合成回應尚未確認。' }
    } else if (path === '/onboarding/resolve') {
      control.registered = control.resolveRegistered
      data = control.registered
        ? { status: 'registered', nodeId: NEW_ID, operationId: PLAN_ID }
        : { status: 'unknown', operationId: PLAN_ID, reason: '合成工作尚待確認；未重新建立。' }
    } else {
      await route.fulfill({ status: 400, json: { error: `Unexpected synthetic request: ${path}` } })
      return
    }
    await route.fulfill({ json: data })
  })
  return { requests, control }
}

async function fillEnrollment(page: Page) {
  await page.getByTestId('tab-asset').click();await page.getByTestId('onboarding-open').click()
  await expect(page.getByTestId('display-name')).toHaveValue('')
  await expect(page.getByTestId('ironic-name')).toHaveValue('')
  await expect(page.getByTestId('redfish-system-id')).toHaveValue('/redfish/v1/Systems/system')
  const fields: Array<[string, string]> = [
    ['display-name', enrollment.displayName], ['ironic-name', enrollment.nodeName],
    ['bmc-address', enrollment.bmcAddress], ['bmc-user', enrollment.bmcUsername], ['bmc-password', enrollment.bmcPassword],
    ['redfish-system-id', enrollment.redfishSystemId], ['enrollment-mac', enrollment.mac], ['enrollment-ip', enrollment.ip],
  ]
  for (const [id, value] of fields) await page.getByTestId(id).fill(value)
}

test('edit registration corrects system ID with blank credentials and requires a fresh explicit confirmation',async({page})=>{
  const {requests}=await fakeOnboardingApi(page)
  await page.goto('/')
  await page.getByTestId('tab-asset').click();await page.getByTestId('edit-registration').click()
  const dialog=page.getByTestId('registration-editor')
  await expect(page.getByTestId('registration-system-id')).toHaveValue(enrollment.redfishSystemId)
  await page.getByTestId('registration-system-id').fill('/redfish/v1/Systems/Corrected')
  await dialog.getByRole('button',{name:'準備更新',exact:true}).click()
  await dialog.getByRole('button',{name:'確認儲存',exact:true}).click()
  await expect(dialog).not.toBeVisible()
  const prepare=requests.find(r=>r.path==='/onboarding/registration/prepare')!
  expect(prepare.body.redfishSystemId).toBe('/redfish/v1/Systems/Corrected')
  expect(prepare.body.bootInterface).toBe('ipxe')
  expect(prepare.node).toBe(CURRENT_ID)
  expect(requests.filter(r=>r.path==='/onboarding/registration/execute')).toHaveLength(1)
  expect(requests.find(r=>r.path==='/onboarding/registration/execute')!.body).not.toHaveProperty('credentials')
  expect(requests.filter(r=>['/execute','/plans'].includes(r.path))).toHaveLength(0)
})

test('registration shows the fixed iPXE boot method without a selector',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.registrationBoot='ipxe'
  await page.goto('/');await page.getByTestId('tab-asset').click();await page.getByTestId('edit-registration').click()
  const dialog=page.getByTestId('registration-editor')
  await expect(page.getByTestId('registration-boot-interface')).toContainText('iPXE 網路開機')
  await expect(dialog.locator('.el-select')).toHaveCount(0)
  await expect(page.getByTestId('registration-boot-legacy')).toHaveCount(0)
  await dialog.getByRole('button',{name:'準備更新',exact:true}).click()
  expect(requests.filter(r=>r.path==='/onboarding/registration/prepare').at(-1)!.body.bootInterface).toBe('ipxe')
  expect(requests.filter(r=>r.path==='/onboarding/registration/execute')).toHaveLength(0)
})

test('a legacy non-iPXE registration is shown and saved as iPXE',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.registrationBoot='pxe'
  await page.goto('/');await page.getByTestId('tab-asset').click();await page.getByTestId('edit-registration').click()
  const dialog=page.getByTestId('registration-editor')
  await expect(page.getByTestId('registration-boot-legacy')).toContainText('pxe')
  await dialog.getByRole('button',{name:'準備更新',exact:true}).click()
  expect(requests.filter(r=>r.path==='/onboarding/registration/prepare').at(-1)!.body.bootInterface).toBe('ipxe')
})

test('machine deletion lives in stage 9: no standalone delete button unless an old deletion is pending',async({page})=>{
  const {requests}=await fakeOnboardingApi(page)
  await page.goto('/')
  await page.getByTestId('tab-asset').click()
  await expect(page.getByTestId('onboarding-open')).toBeVisible()
  await expect(page.getByText('移除舊 aidchulk03 的 Ironic 紀錄',{exact:true})).toHaveCount(0)
  await expect(page.getByTestId('delete-machine')).toHaveCount(0)
  expect(requests.filter(r=>r.path.startsWith('/onboarding/machine'))).toHaveLength(0)
})

test('known no-write edit rejection allows a new preparation without closing the editor',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page);control.editRejected=true
  await page.goto('/');await page.getByTestId('tab-asset').click();await page.getByTestId('edit-registration').click()
  const dialog=page.getByTestId('registration-editor')
  await page.getByTestId('registration-system-id').fill('/redfish/v1/Systems/Corrected')
  await dialog.getByRole('button',{name:'準備更新',exact:true}).click()
  await dialog.getByRole('button',{name:'確認儲存',exact:true}).click()
  await expect(dialog).toContainText('SYN_PREVIEW_CHANGED_NO_WRITE')
  await expect(dialog.getByRole('button',{name:'準備更新',exact:true})).toBeEnabled()
  await expect(dialog.getByRole('button',{name:'查詢更新結果',exact:true})).toHaveCount(0)
  await dialog.getByRole('button',{name:'準備更新',exact:true}).click()
  await expect(dialog.getByRole('button',{name:'確認儲存',exact:true})).toBeEnabled()
  expect(requests.filter(r=>r.path==='/onboarding/registration/execute')).toHaveLength(1)
  expect(requests.filter(r=>r.path==='/onboarding/registration/prepare')).toHaveLength(2)
})

test('enrollment buttons live only on the asset tab; the machine card keeps selector and toggle on one row',async({page})=>{
  await fakeOnboardingApi(page)
  await page.goto('/')
  await expect(page.getByTestId('edit-registration')).toBeHidden()
  await expect(page.getByTestId('onboarding-open')).toBeHidden()
  const cardHead=page.getByTestId('machine-card').locator('.machine-card-head')
  const [title,select,toggle]=await Promise.all([cardHead.locator('h3'),cardHead.locator('.machine-select'),page.getByTestId('machine-card-toggle')].map(l=>l.boundingBox()))
  for(const box of [select,toggle]) expect(Math.abs(box!.y+box!.height/2-(title!.y+title!.height/2))).toBeLessThan(8)
  expect(title!.x).toBeLessThan(select!.x);expect(select!.x).toBeLessThan(toggle!.x)
  await page.getByTestId('tab-asset').click()
  const head=page.locator('.panel-head').filter({has:page.getByTestId('onboarding-open')})
  await expect(head.getByTestId('edit-registration')).toHaveText('編輯入庫設定')
  await expect(head.getByTestId('delete-machine')).toHaveCount(0)
  await expect(head.getByRole('combobox')).toHaveCount(0)
  const [edit,add]=await Promise.all(['edit-registration','onboarding-open'].map(id=>page.getByTestId(id).boundingBox()))
  expect(Math.abs(edit!.y-add!.y)).toBeLessThan(4)
  expect(edit!.x).toBeLessThan(add!.x)
  await page.setViewportSize({width:390,height:844})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  await page.getByTestId('tab-flow').click()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
})

test('registration editor edits BMC, MAC and IP with client validation and normalized payload',async({page})=>{
  const {requests}=await fakeOnboardingApi(page)
  await page.goto('/');await page.getByTestId('tab-asset').click();await page.getByTestId('edit-registration').click()
  const dialog=page.getByTestId('registration-editor')
  await expect(page.getByTestId('registration-bmc-address')).toHaveValue(enrollment.bmcAddress)
  await expect(page.getByTestId('registration-mac')).toHaveValue(enrollment.mac)
  await expect(page.getByTestId('registration-ip')).toHaveValue(enrollment.ip)
  await expect(dialog).toContainText(enrollment.nodeName)
  await expect(dialog).toContainText('原盤點與磁碟核定失效')
  const prepareButton=dialog.getByRole('button',{name:'準備更新',exact:true})
  await page.getByTestId('registration-mac').fill('02:00:00:00:zz:22')
  await prepareButton.click()
  await expect(dialog).toContainText('請填寫完整網卡 MAC')
  await page.getByTestId('registration-mac').fill(' 02:00:00:00:00:AB ')
  await page.getByTestId('registration-ip').fill('192.168.100.300')
  await prepareButton.click()
  await expect(dialog).toContainText('IPv4')
  await page.getByTestId('registration-ip').fill(' 192.168.100.31 ')
  await page.getByTestId('registration-bmc-address').fill('http://192.168.100.21')
  await prepareButton.click()
  await expect(dialog).toContainText('BMC 位址請使用 HTTPS')
  expect(requests.filter(r=>r.path==='/onboarding/registration/prepare')).toHaveLength(0)
  await page.getByTestId('registration-bmc-address').fill(' https://192.168.100.21 ')
  await prepareButton.click()
  await expect(dialog.getByRole('button',{name:'確認儲存',exact:true})).toBeVisible()
  const prepare=requests.filter(r=>r.path==='/onboarding/registration/prepare')
  expect(prepare).toHaveLength(1)
  expect(prepare[0]!.body).toMatchObject({nodeName:enrollment.nodeName,mac:'02:00:00:00:00:ab',ip:'192.168.100.31',bmcAddress:'https://192.168.100.21'})
  expect(prepare[0]!.body).not.toHaveProperty('credentials')
  expect(requests.filter(r=>r.path==='/onboarding/registration/execute')).toHaveLength(0)
})

test('storage approval lists the inventory disks and stays disabled when not eligible',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.approval=pendingApproval(false)
  await page.goto('/')
  const panel=page.getByTestId('storage-approval')
  await expect(panel).toContainText('核定此機器的磁碟')
  await expect(panel).toContainText('共 3 顆磁碟')
  for(const disk of approvalDisks){await expect(panel).toContainText(disk.serial);await expect(panel).toContainText(disk.wwn)}
  await expect(panel).toContainText('3.84 TB')
  await expect(panel).toContainText('480.0 GB')
  await expect(page.getByTestId('storage-approval-reason')).toContainText('SYN 盤點報告已過期')
  await expect(page.getByTestId('storage-approval-open')).toBeDisabled()
  expect(requests.filter(r=>r.path.startsWith('/storage-approval/'))).toHaveLength(0)
})

test('storage approval prepares, asks for a click confirmation and executes once',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.approval=pendingApproval()
  await page.goto('/')
  await expect(page.getByTestId('storage-approval-open')).toBeEnabled()
  await page.getByTestId('storage-approval-open').click()
  const prompt=page.locator('.el-message-box')
  await expect(prompt.locator('.el-message-box__input')).toBeHidden()
  await expect(prompt).toContainText('核定 3 顆磁碟')
  await expect(prompt).toContainText('SYN 核定本次盤點回報的完整磁碟集合。')
  await prompt.getByRole('button',{name:'取消',exact:true}).click()
  await expect(prompt).not.toBeVisible()
  await expect(page.getByText('操作未完成',{exact:true})).toHaveCount(0)
  expect(requests.filter(r=>r.path==='/storage-approval/execute')).toHaveLength(0)
  await page.getByTestId('storage-approval-open').click()
  await prompt.getByRole('button',{name:'核定磁碟',exact:true}).click()
  await expect(page.getByText('已核定磁碟；第 4 步可設定擦除與 RAID。')).toBeVisible()
  await expect(page.getByTestId('storage-approval')).toHaveCount(0)
  await expect(page.getByTestId('storage-approval-note')).toContainText('核定 3 顆磁碟')
  expect(requests.filter(r=>r.path==='/storage-approval/prepare')).toHaveLength(2)
  const execute=requests.filter(r=>r.path==='/storage-approval/execute')
  expect(execute).toHaveLength(1)
  expect(execute[0]!.body).toEqual({planId:APPROVAL_PLAN_ID,confirmation:APPROVAL_CONFIRMATION})
  expect(execute[0]!.node).toBe(CURRENT_ID)
  expectNoLifecycleDispatch(requests)
})

test('an approved disk set can be revoked only after confirmation, for the selected node',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.approval={...pendingApproval(),required:false,approved:true,approvedAt:new Date().toISOString()}
  await page.goto('/')
  await expect(page.getByTestId('storage-approval')).toHaveCount(0)
  await page.getByTestId('storage-approval-revoke').click()
  const box=page.locator('.el-message-box')
  await expect(box).toContainText('不會擦除')
  await box.getByRole('button',{name:'取消',exact:true}).click()
  expect(requests.filter(r=>r.path==='/storage-approval/revoke')).toHaveLength(0)
  await page.getByTestId('storage-approval-revoke').click()
  await box.getByRole('button',{name:'撤銷核定',exact:true}).click()
  await expect(page.getByTestId('storage-approval')).toBeVisible()
  const revoke=requests.filter(r=>r.path==='/storage-approval/revoke')
  expect(revoke).toHaveLength(1);expect(revoke[0]!.body).toEqual({});expect(revoke[0]!.node).toBe(CURRENT_ID)
  expectNoLifecycleDispatch(requests)
})

async function confirmEnrollment(page: Page) {
  await page.getByTestId('enrollment-consent').click()
  await page.getByTestId('enrollment-execute').click()
}

function expectNoLifecycleDispatch(requests: CapturedRequest[]) {
  expect(requests.filter(request => request.method === 'POST' && ['/plans', '/execute', '/refresh'].includes(request.path))).toEqual([])
}

test('new enrollment excludes preview credentials, requires exact consent, selects new blank hardware without dispatch', async ({ page }) => {
  const { requests } = await fakeOnboardingApi(page)
  await page.goto('/')
  await expect(page.locator('.machine-name')).toHaveText('SYN-EXISTING')
  await fillEnrollment(page)
  await expect(page.getByTestId('bmc-password')).toHaveAttribute('type', 'password')
  await expect(page.getByTestId('enrollment-skip-ca').locator('input')).not.toBeChecked()
  await page.getByTestId('enrollment-prepare').click()
  await expect(page.getByTestId('enrollment-plan')).toBeVisible()
  const preview = requests.find(request => request.path === '/onboarding/prepare')!
  expect(preview.body).not.toHaveProperty('bmcUsername')
  expect(preview.body).not.toHaveProperty('bmcPassword')
  expect(JSON.stringify(preview.body)).not.toContain(enrollment.bmcPassword)
  expect(preview.body.verifyCa).toBe(true)
  expect(preview.body.bootInterface).toBe('ipxe')
  await expect(page.getByTestId('enrollment-confirmation')).toHaveCount(0)
  await expect(page.getByTestId('enrollment-execute')).toBeDisabled()
  expect(requests.filter(request => request.path === '/onboarding/execute')).toHaveLength(0)
  await page.getByTestId('enrollment-consent').click()
  await expect(page.getByTestId('enrollment-execute')).toBeEnabled()
  await page.getByTestId('enrollment-execute').click()
  await expect(page.getByTestId('onboarding-form')).not.toBeVisible()
  await expect(page.locator('.machine-name')).toHaveText(enrollment.displayName)
  await expect(page.locator('.machine-card')).not.toContainText('SYN PRIOR CPU')
  await expect(page.locator('.machine-card')).not.toContainText('SYN PRIOR GPU')
  await expect(page.locator('.machine-card')).toContainText('未提供盤點')
  await expect(page.getByTestId('phase-inspect').getByRole('button')).toBeDisabled()
  const execute = requests.filter(request => request.path === '/onboarding/execute')
  expect(execute).toHaveLength(1)
  expect(execute[0]!.body).toEqual({ planId: PLAN_ID, input: enrollment, confirmation: CONFIRMATION })
  expect(requests.some(request => request.path === '/state' && request.node === NEW_ID)).toBe(true)
  expectNoLifecycleDispatch(requests)
  await page.getByTestId('tab-asset').click()
  await expect(page.getByTestId('asset-pick-SYN-EXISTING')).toBeVisible()
  await expect(page.getByTestId(`asset-pick-${enrollment.displayName}`)).toHaveClass(/is-selected/)
  await expect(page.locator('.asset-panel:visible')).toContainText('無磁碟資料')
  await expect(page.locator('.asset-panel:visible')).not.toContainText('SYN-PRIOR-DISK')
  expectNoLifecycleDispatch(requests)
})

test('enrollment shows the fixed iPXE boot method and always sends ipxe',async({page})=>{
  const {requests}=await fakeOnboardingApi(page)
  await page.goto('/');await fillEnrollment(page)
  await expect(page.getByTestId('enrollment-boot-interface')).toContainText('iPXE 網路開機')
  await page.getByTestId('enrollment-prepare').click()
  await expect(page.getByTestId('enrollment-plan')).toBeVisible()
  expect(requests.filter(r=>r.path==='/onboarding/prepare').at(-1)!.body.bootInterface).toBe('ipxe')
  expect(requests.filter(r=>r.path==='/onboarding/execute')).toHaveLength(0)
  expectNoLifecycleDispatch(requests)
})

test('changing identity discards the prepared enrollment and close clears the in-memory password', async ({ page }) => {
  const { requests } = await fakeOnboardingApi(page)
  await page.goto('/')
  await fillEnrollment(page)
  await page.getByTestId('enrollment-prepare').click()
  await expect(page.getByTestId('enrollment-plan')).toBeVisible()
  await page.getByTestId('enrollment-consent').click()
  await expect(page.getByTestId('enrollment-execute')).toBeEnabled()
  await page.getByTestId('enrollment-ip').fill('192.168.100.31')
  await expect(page.getByTestId('enrollment-plan')).toHaveCount(0)
  await expect(page.getByTestId('enrollment-execute')).toHaveCount(0)
  await page.getByTestId('enrollment-prepare').click()
  await expect(page.getByTestId('enrollment-plan')).toBeVisible()
  await expect(page.getByTestId('enrollment-consent').locator('input')).not.toBeChecked()
  expect(requests.filter(request => request.path === '/onboarding/prepare')).toHaveLength(2)
  expect(requests.filter(request => request.path === '/onboarding/prepare').at(-1)!.body.ip).toBe('192.168.100.31')
  await page.getByTestId('onboarding-form').getByRole('button', { name: '取消', exact: true }).click()
  await page.getByTestId('tab-asset').click();await page.getByTestId('onboarding-open').click()
  await expect(page.getByTestId('bmc-password')).toHaveValue('')
  await expect(page.getByTestId('display-name')).toHaveValue('')
  expect(requests.filter(request => request.path === '/onboarding/execute')).toHaveLength(0)
  expectNoLifecycleDispatch(requests)
})

for (const execution of ['unknown', 'abort'] as const) {
  test(`${execution} enrollment locks duplicate creation, clears password and only explicitly resolves its original operation`, async ({ page }) => {
    const { requests, control } = await fakeOnboardingApi(page, execution)
    await page.goto('/')
    await fillEnrollment(page)
    await page.getByTestId('enrollment-prepare').click()
    await expect(page.getByTestId('enrollment-plan')).toBeVisible()
    await confirmEnrollment(page)
    await expect(page.getByTestId('enrollment-result')).toContainText(PLAN_ID)
    await expect(page.getByTestId('bmc-password')).toHaveValue('')
    await expect(page.getByTestId('enrollment-prepare')).toBeDisabled()
    await expect(page.getByTestId('enrollment-execute')).toHaveCount(0)
    await expect(page.getByTestId('enrollment-resolve')).toBeEnabled()
    expect(requests.filter(request => request.path === '/onboarding/resolve')).toHaveLength(0)
    expect(requests.filter(request => request.path === '/onboarding/execute')).toHaveLength(1)
    expectNoLifecycleDispatch(requests)
    await page.getByTestId('enrollment-resolve').click()
    await expect(page.getByTestId('enrollment-result')).toContainText('尚待確認')
    expect(requests.filter(request => request.path === '/onboarding/resolve').at(-1)!.body).toEqual({ operationId: PLAN_ID })
    await expect(page.getByTestId('enrollment-prepare')).toBeDisabled()
    control.resolveRegistered = true
    await page.getByTestId('enrollment-resolve').click()
    await expect(page.getByTestId('onboarding-form')).not.toBeVisible()
    await expect(page.locator('.machine-name')).toHaveText(enrollment.displayName)
    expect(requests.filter(request => request.path === '/onboarding/execute')).toHaveLength(1)
    expect(requests.filter(request => request.path === '/onboarding/resolve')).toHaveLength(2)
    expectNoLifecycleDispatch(requests)
  })
}

test('next step suggests the disk approval, never stage 9, on an inventoried new machine',async({page})=>{
  const {requests,control}=await fakeOnboardingApi(page)
  control.approval=pendingApproval();control.exitEnabled=true
  await page.goto('/')
  const next=page.getByTestId('next-action')
  await expect(next).toContainText('下一步：核定此機器的磁碟')
  await expect(next).not.toContainText('退出並刪除機器')
  await next.getByTestId('next-action-approve').click()
  await expect(page.locator('.el-message-box')).toContainText('核定 3 顆磁碟')
  expect(requests.filter(r=>r.path==='/plans')).toHaveLength(0)
  // Without a pending approval, stage 9 is still not offered as the suggestion.
  await page.locator('.el-message-box').getByRole('button',{name:'取消',exact:true}).click()
  control.approval=undefined
  await page.reload()
  await expect(page.getByTestId('next-action')).toContainText('暫無建議動作')
})
