import { test, expect, type Page } from '@playwright/test'
import type { DemoState, Stage, ActionId, ActionPlan } from '../../contracts/demo-api'

test('language switch persists and localizes asset cards without altering machine data',async({page})=>{
  const {calls}=await fakeApi(page)
  await page.goto('/')
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE')
  const chooseLanguage=async(value:string,label:string)=>{
    const control=page.getByTestId('language-toggle')
    if(await page.locator('html').getAttribute('lang')!==value){await expect(control).toHaveText(label);await control.click()}
  }
  await chooseLanguage('en','English')
  await expect(page.locator('html')).toHaveAttribute('lang','en')
  await expect(page.getByRole('tab',{name:/machine|asset/i})).toBeVisible()
  await page.getByRole('tab',{name:/machine|asset/i}).click()
  const asset=page.locator('.asset-panel').filter({visible:true})
  await expect(asset).toContainText('Memory')
  await expect(asset).toContainText('SYN-NODE')
  await expect(asset).toContainText('192.0.2.10')
  const background=await asset.locator('.spec-card').first().evaluate(el=>getComputedStyle(el).backgroundImage)
  const identityBackground=await asset.locator('.identity-card').evaluate(el=>getComputedStyle(el).backgroundImage)
  expect(background).toBe(identityBackground)
  expect(background).toContain('linear-gradient')
  await page.screenshot({path:'test-results/i18n-dark-assets.png',fullPage:true})
  await page.setViewportSize({width:390,height:844})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await page.screenshot({path:'test-results/i18n-mobile.png',fullPage:true})
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang','en')
  await chooseLanguage('zh-TW','繁體中文')
  await expect(page.locator('html')).toHaveAttribute('lang','zh-TW')
  await expect(page.getByRole('tab',{name:'機器入庫資訊'})).toBeVisible()
  expect(calls.filter(p=>/ (execute|plans)$/.test(p))).toHaveLength(0)
})

test('KVM shows the selected job log and receives progress without leaving the console',async({page})=>{
  const state=fixture()
  state.jobs=[{id:'SYN-KVM-JOB',action:'inspect',title:'合成盤點',status:'running',createdAt:new Date().toISOString(),finishedAt:null,result:null,events:[{at:new Date().toISOString(),kind:'info',message:'SYN-KVM-FIRST'}]}]
  await page.clock.install()
  const {control,calls}=await fakeApi(page,state)
  await page.goto('/')
  await page.getByRole('tab',{name:'KVM 主控台'}).click()
  const panel=page.locator('[role="tabpanel"]').filter({visible:true})
  await expect(panel).toContainText('SYN-KVM-FIRST')
  control.state.jobs[0]!.events.push({at:new Date().toISOString(),kind:'info',message:'SYN-KVM-NEXT'})
  await page.clock.runFor(5500)
  await expect(panel).toContainText('SYN-KVM-NEXT')
  expect(calls.filter(p=>/ (execute|plans|session)$/.test(p))).toHaveLength(0)
})

test('idle machine status refreshes automatically and refresh control stays in the viewport',async({page})=>{
  await page.clock.install()
  const {control,calls}=await fakeApi(page)
  await page.goto('/')
  await expect(page.locator('.machine-name')).toHaveText('SYN-NODE')
  control.state.machine.powerState='power on'
  control.state.assets[0]!.machine.powerState='power on'
  await page.clock.runFor(31000)
  await expect(page.locator('.machine-card')).toContainText('power on')
  expect(calls.filter(p=>p==='POST refresh').length).toBeGreaterThan(0)
  expect(calls.filter(p=>/ (execute|plans)$/.test(p))).toHaveLength(0)
  const button=page.getByTestId('refresh')
  const before=await button.boundingBox()
  await page.evaluate(()=>window.scrollTo(0,document.body.scrollHeight))
  const after=await button.boundingBox()
  expect(before).not.toBeNull();expect(after).not.toBeNull()
  expect(Math.abs(after!.y-before!.y)).toBeLessThan(2)
  expect(after!.y+after!.height).toBeLessThanOrEqual(900)
})

test('another node running or unknown stays informational; selection and fleet polling stay independent',async({page})=>{
  const a=fixture(),b=fixture(),requests:Array<{path:string,node:string|undefined}>=[]
  a.machine.name='SYN-PARALLEL-A';b.machine={...b.machine,id:'SYN-PARALLEL-B',name:'SYN-PARALLEL-B'}
  const assets=[a,b].map(s=>({machine:structuredClone(s.machine),readOnly:false,note:''}))
  let otherStatus:'running'|'unknown'|null='running'
  const view=(base:DemoState):DemoState=>({...base,fleetEnabled:true,assets,
    fleetBlockers:otherStatus?[{nodeUuid:b.machine.id,nodeName:b.machine.name,jobId:'SYN-B-JOB',action:'inspect',status:otherStatus}]:[],
    ...(base.machine.id===b.machine.id&&otherStatus?{jobs:[{id:'SYN-B-JOB',action:'inspect',title:'B hardware inventory',status:otherStatus,createdAt:new Date().toISOString(),finishedAt:null,events:[],result:null}],
      stages:base.stages.map(s=>({...s,enabled:false})),quarantine:otherStatus==='unknown'}:{})})
  await page.route('**/demo-api/**',async route=>{
    const path=new URL(route.request().url()).pathname.split('/').at(-1)!,node=route.request().headers()['x-demo-node']
    requests.push({path,node})
    const state=view(node===b.machine.id?b:a)
    await route.fulfill({json:path==='bootstrap'?{csrf:'SYN-CSRF',state}:state})
  })
  await page.goto('/')
  await expect(page.getByTestId('fleet-blocker')).toContainText('目前機器可獨立操作')
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeEnabled()
  await expect.poll(()=>requests.filter(r=>r.path==='state').length,{timeout:9000}).toBeGreaterThan(0)
  await page.getByTestId('fleet-blocker').getByRole('button').click()
  await expect(page.locator('.machine-name')).toHaveText('SYN-PARALLEL-B')
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  otherStatus='unknown'
  await page.getByTestId('machine-card').getByTestId('machine-view-select').click()
  await page.locator('.el-select-dropdown.machine-view-popper:visible').getByTestId('machine-view-SYN-UUID').click()
  await expect(page.locator('.machine-name')).toHaveText('SYN-PARALLEL-A')
  await expect(page.getByTestId('fleet-blocker')).toContainText('結果待核對')
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeEnabled()
  // Collapsed, the card still names the operated machine and can switch it.
  await page.getByTestId('machine-card-toggle').click()
  const compactSelect = page.getByTestId('machine-card').locator('.machine-select')
  await expect(compactSelect.getByTestId('machine-view-select')).toContainText('SYN-PARALLEL-A')
  await expect(page.getByTestId('edit-registration')).toBeHidden()
  await compactSelect.getByTestId('machine-view-select').click()
  await page.locator('.el-select-dropdown.machine-view-popper:visible').getByTestId('machine-view-SYN-PARALLEL-B').click()
  await expect(compactSelect.getByTestId('machine-view-select')).toContainText('SYN-PARALLEL-B')
  await page.getByTestId('machine-card-toggle').click()
  await expect(page.locator('.machine-name')).toHaveText('SYN-PARALLEL-B')
  expect(requests.filter(r=>['plans','execute'].includes(r.path))).toHaveLength(0)
})

function fixture(): DemoState {
  const names = ['入庫建檔', '準備機器', '硬體盤點', '完整磁碟擦除', '部署準備', '部署作業系統', '交付驗收', '退役回收']
  const ids: ActionId[] = ['enroll', 'prepare', 'inspect', 'erase', 'ready', 'deploy', 'accept', 'recycle']
  const state: DemoState = {
    machine: { id: 'SYN-UUID', name: 'SYN-NODE', vendor: 'Synthetic', model: 'Fixture', serial: 'SYN-1', managementIp: '192.0.2.10', mac: '02:00:00:00:00:01', bmcUrl: 'https://console.invalid/kvm', cpu: 'Synthetic CPU', cpuThreads: 64, memoryGiB: 512, gpus: ['Synthetic GPU'], disks: [{ model: 'Synthetic SSD', serial: 'SYN-DISK', wwn: 'eui.synthetic', sizeBytes: 1e12, role: 'OS' }], provisionState: 'manageable', powerState: 'power off', lastError: null, raidInterface: 'redfish', disablePowerOff: false, enrolled: true, metadata: { customer: '', site: '', rack: '', owner: '', notes: '' } },
    connection: { connected: true, checkedAt: new Date().toISOString(), error: null, historical: false },
    capabilities: { hardwareEnabled: true, storageMode: 'direct', raidEnabled: false, raidReason: 'RAID1 尚待實測' },
    stages: ids.map((id, i) => ({ id, title: names[i]!, buttonLabel: names[i]!, description: '合成測試步驟', reason: i < 3 ? '已完成' : '', destructive: ['erase', 'deploy', 'recycle'].includes(id), enabled: i === 3, status: i < 3 ? 'completed' : i === 3 ? 'ready' : 'pending' } as Stage)),
    configDrive:{id:'baseline',sha256:'a'.repeat(64),editable:true},
    jobs: [], evidence: [{ id: 'SYN-E', title: '過往測試', status: 'partial', observedAt: '2026-01-01T00:00:00Z', summary: '只代表過往結果', source: 'synthetic' }], quarantine: false, updatedAt: new Date().toISOString(),
    assets: [], catalog: { images: ['Rocky 純 OS', 'Rocky driver-ready', 'Ubuntu 純 OS', 'Ubuntu driver-ready'].map((name, i) => ({ id: `SYN-IMG-${i}`, name, distro: i < 2 ? 'rocky' : 'ubuntu', variant: i % 2 ? 'driver-ready' : '純 OS', architecture: 'x86_64', sha512: String(i).repeat(128), virtualSizeBytes: 1e10, minDiskGiB: 0, approvalSource: '合成白名單', architectureSource: '合成架構紀錄' })), checkedAt: new Date().toISOString(), error: null, notice: '合成指定白名單' },
  }
  state.machine.disks.push({model:'Synthetic SSD 2',serial:'SYN-DISK-2',wwn:'eui.synthetic2',sizeBytes:1e12,role:'部署排除'})
  state.catalog.images=state.catalog.images.map((image,i)=>({...image,raidImageReady:true,rootfsUuid:`55000000-0000-4000-8000-00000000000${i}`}))
  state.assets = [{ machine: structuredClone(state.machine), readOnly: false, note: '資產已登錄' }, { machine: { ...structuredClone(state.machine), id: 'SYN-OLD', name: 'SYN-RETIRED', cpu: 'Secondary CPU', managementIp: '192.0.2.29', bmcUrl: '', cpuThreads: null, memoryGiB: null, gpus: [], raidSummary: '2 × SATA RAID1；4 × U.2 RAID5（目標配置）' }, readOnly: true, note: '資產已登錄' }]
  return state
}

test('hardware display shows integer memory and separates BMC identity from PXE',async({page})=>{
  const state=fixture()
  Object.assign(state.machine,{memoryGiB:1132.53,bmcAddress:'https://192.0.2.244',
    deploymentIp:'192.0.2.31',pxeMac:'02:00:00:00:00:31',gpus:['NVIDIA GeForce RTX 5090 · PCI 0000:01:00.0']})
  state.machine.gpuDetails=[{model:'NVIDIA GeForce RTX 5090',pciBdf:'0000:01:00.0',serial:'SYN-GPU-001'},
    {model:'NVIDIA RTX PRO 6000 Blackwell',pciBdf:'0000:02:00.0',serial:null}]
  state.machine.raidSummary='OS software RAID1（2 顆成員）；建立已回讀，同步／開機另行驗收'
  state.machine.hardwareSource='SYNTHETIC_SOURCE_HIDDEN';state.machine.hardwareObservedAt=new Date().toISOString()
  state.assets[0]!.machine=structuredClone(state.machine)
  await fakeApi(page,state);await page.goto('/')
  const specs=page.locator('.machine-specs')
  await expect(specs).toContainText('1133 GiB');await expect(specs).not.toContainText('1132.53')
  await expect(specs.locator('.spec').filter({hasText:'BMC 管理 IP'})).toContainText('192.0.2.244')
  await expect(page.getByText('BMC MAC',{exact:true})).toHaveCount(0)
  await expect(specs.locator('.spec').filter({hasText:'PXE MAC'})).toContainText('02:00:00:00:00:31')
  await expect(specs).toContainText('NVIDIA GeForce RTX 5090')
  await expect(page.getByTestId('header-gpu-list').locator('li')).toHaveCount(2)
  await expect(page.locator('.hero-sub')).not.toContainText('儲存模式')
  await expect(page.getByText('硬體資料來源',{exact:true})).toHaveCount(0)
  await expect(page.locator('.machine-specs')).not.toContainText('建立已回讀')
  await page.getByTestId('tab-asset').click()
  const identities=page.locator('.identity-grid').first()
  await expect(identities).toContainText('BMC 管理 IP');await expect(identities).toContainText('192.0.2.244')
  await expect(identities).not.toContainText('BMC MAC');await expect(identities).toContainText('PXE MAC')
  await expect(page.locator('.spec-card').filter({hasText:'記憶體'}).first()).toContainText('1133 GiB')
  await expect(page.locator('.gpu-list').first()).toContainText('序號：SYN-GPU-001')
  await expect(page.locator('.gpu-list').first()).toContainText('序號：未取得')
})
async function fakeApi(page: Page, initial = fixture()) {
  const calls: string[] = []
  const requests: Array<{path:string;body:Record<string, unknown>}> = []
  const control = { state: initial, failSave: false, failActivate:false, failPlan: false, failNextState: false, lastAction: 'erase' as ActionId, lastMode:'direct' as 'direct'|'raid1',successfulErase:false }
  let configText=JSON.stringify({meta_data:{uuid:'SYN-UUID'},user_data:'#cloud-config\nhostname: SYN-OLD',network_data:{}},null,2)
  await page.route('**/demo-api/**', async route => {
    const pathname=new URL(route.request().url()).pathname
    const path = pathname.includes('/configdrive/')?'configdrive-'+pathname.split('/').at(-1)!:pathname.split('/').at(-1)!
    calls.push(route.request().method() + ' ' + path)
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() ?? {} : {}
    requests.push({path,body})
    let data: unknown = control.state, status = 200
    if (path === 'bootstrap') data = { csrf: 'SYN-CSRF', state: control.state }
    if (path === 'plans') {
      control.lastAction=body.action as ActionId
      control.lastMode=(body.storageMode ?? control.state.capabilities.storageMode) as 'direct'|'raid1'
      if(control.failPlan) { status=409; data={error:'合成計畫失敗'} }
      else data = { id: 'SYN-PLAN', action: body.action, title: body.action==='enroll'?'入庫建檔':body.action==='deploy'?'部署作業系統':'完整磁碟擦除', nodeName: 'SYN-NODE', confirmation: body.action==='enroll'?'ENROLL SYN-NODE':body.action==='deploy'?'DEPLOY SYN-NODE':'ERASE SYN-NODE', expiresAt: new Date(Date.now() + 120000).toISOString(), destructive: body.action!=='enroll', effects: [body.action==='enroll'?'關聯既有節點，僅本地建檔':'將寫入指定磁碟，沒有自動重試'], disks: control.state.machine.disks, ...(['erase','deploy'].includes(body.action as string)?{storageMode:control.lastMode}:{}), ...(body.action==='deploy'?{image:control.state.catalog.images.find(i=>i.id===body.imageId)}:{}), ...(['ready','deploy'].includes(body.action as string)&&control.state.configDrive?.id!=='unconfigured'&&control.state.configDrive?{configDrive:{id:control.state.configDrive.id,sha256:control.state.configDrive.sha256}}:{}) }
      if(status===200 && body.storageTarget) (data as ActionPlan).storageTarget=body.storageTarget
    }
    if(path==='state' && control.failNextState) { control.failNextState=false;status=503;data={error:'合成讀取失敗'} }
    if(path==='plans' && status===200) {
      const source=control.state.stages.find(s=>s.id===body.action)?.retryOf
      if(source)(data as ActionPlan).retryOf=source
      if(control.state.stages.find(s=>s.id===body.action)?.networkOnly) Object.assign(data as ActionPlan,{
        title:'回收網路續作',destructive:false,resumeNetworkOnly:true,confirmation:'RESUME NETWORK SYN-NODE',
        effects:['核對原擦除證據；只重新盤點與修復網路，不重擦磁碟。']})
      if(control.state.stages.find(s=>s.id===body.action)?.refreshInventory) Object.assign(data as ActionPlan,{
        title:'重新硬體盤點',destructive:false,refreshInventory:true,confirmation:'INSPECT SYN-NODE',
        effects:['啟動 IPA 重新盤點；不擦除、不重組 RAID，恢復 available。']})
    }
    if(path==='plans' && status===200 && control.lastMode==='raid1' && ['erase','deploy'].includes(body.action as string)) {
      (data as ActionPlan).disks=control.state.machine.disks.map(d=>({...d,role:'OS RAID1 成員'}))
    }
    if (path === 'execute') {
      status = 202; data = { jobId: 'SYN-JOB' }
      control.state = { ...control.state, quarantine: true, stages: control.state.stages.map(s => ({ ...s, enabled: false, ...(s.id === 'erase' ? { status: 'unknown' as const } : {}) })), jobs: [{ id: 'SYN-JOB', action: 'erase', title: '完整磁碟擦除', status: 'unknown', createdAt: new Date().toISOString(), finishedAt: null, events: [{ at: new Date().toISOString(), kind: 'warning', message: '結果未知，請勿重送' }], result: 'SYNTHETIC UNKNOWN' }] }
    }
    if (path === 'asset') {
      if (control.failSave) { status = 409; data = { error: '合成儲存失敗' } }
      else { control.state.machine.metadata = route.request().postDataJSON(); control.state.assets[0]!.machine.metadata = control.state.machine.metadata; data = control.state }
    }
    if(path==='execute' && control.lastAction==='enroll') {
      control.state={...initial,machine:{...initial.machine,enrolled:true},quarantine:false,jobs:[],stages:initial.stages.map(s=>s.id==='enroll'?{...s,enabled:false,status:'completed' as const}:s)}
      control.state.assets[0]!.machine=structuredClone(control.state.machine)
    }
    if(path==='execute' && control.lastAction==='erase' && control.successfulErase) {
      control.state={...initial,quarantine:false,jobs:[],capabilities:{...initial.capabilities,storageMode:control.lastMode,raidEnabled:true},storage:{mode:control.lastMode,configured:true,configuredAt:new Date().toISOString(),syncVerified:false,summary:'SYN 配置完成；同步須 OS 驗收'},stages:initial.stages.map(s=>({...s,status:s.id==='deploy'?'ready':'completed',enabled:s.id==='deploy'}))}
      if(control.lastMode==='raid1')control.state.machine={...control.state.machine,disks:control.state.machine.disks.map(d=>({...d,role:'OS RAID1 成員'}))}
      control.state.assets[0]!.machine=structuredClone(control.state.machine)
    }
    if(path==='cycles') {
      const previous=control.state.cycle!
      control.state={...control.state,cycle:{number:previous.number+1,canStartNext:false,history:[...previous.history,{number:previous.number,closedAt:new Date().toISOString(),recycleJobId:'SYN-RECYCLE'}]},
        stages:control.state.stages.map(s=>({...s,enabled:s.id==='prepare',status:s.id==='enroll'?'completed':s.id==='prepare'?'ready':'pending'}))}
      data=control.state
    }
    if(path==='configdrive-read') data={version:{id:(body.versionId as string|undefined)??control.state.configDrive?.id??'baseline',sha256:'a'.repeat(64)},text:configText}
    if(path==='configdrive-rename') {const cd=control.state.configDrive!;const named=(v:{id:string;label?:string})=>v.id===body.versionId?{...v,label:body.label as string}:v
      control.state={...control.state,configDrive:{...named(cd) as typeof cd,versions:cd.versions?.map(named) as typeof cd.versions}};data=control.state}
    if(path==='configdrive-delete') {const cd=control.state.configDrive!;control.state={...control.state,configDrive:{...cd,versions:cd.versions?.filter(v=>v.id!==body.versionId)}};data=control.state}
    if(path==='configdrive-activate') {
      if(control.failActivate){status=409;data={error:'SYN-ACTIVATION-FAILED'}}
      else {const version=control.state.configDrive?.versions?.find(v=>v.id===body.versionId);control.state={...control.state,configDrive:{...control.state.configDrive!,...version,id:body.versionId as string}};data=control.state}
    }
    if(path==='power') {status=202;data={jobId:'SYN-POWER'}}
    if(path==='configdrive-save') {
      if(control.failSave) {status=409;data={error:'JSON 格式錯誤；未儲存'}}
      else {configText=body.text;control.state={...control.state,configDrive:{id:'SYN-NEW-VERSION',sha256:'b'.repeat(64),editable:true}};data=control.state}
    }
    await route.fulfill({ status, json: data })
  })
  await page.route('https://console.invalid/**', route => route.fulfill({ body: '<p>synthetic frame</p>', contentType: 'text/html' }))
  return { calls, control, requests }
}
function deployFixture() {
  const state=fixture()
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='deploy',status:s.id==='deploy'?'ready':'completed'}))
  return state
}
async function openConfigFromDialog(page:Page){
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await page.getByTestId('configdrive-choice-edit').click()
}
async function chooseImage(page: Page, name: string) {
  await page.getByTestId('os-image-select').click()
  await page.getByRole('option',{name,exact:true}).click()
  await page.getByTestId('deploy-device-select').click()
  await page.getByRole('option').filter({hasText:/Synthetic SSD · SYN-DISK ·|OS RAID1/}).first().click()
}
async function prepareErase(page:Page,mode:'direct'|'raid1'='direct') {
  await page.getByTestId('phase-erase').getByRole('button').click()
  await page.getByTestId('erase-storage-select').click()
  await page.getByRole('option',{name:mode==='raid1'?'全機擦除後建立 OS RAID1（選兩顆 OS 成員、無 data RAID）':'全機擦除，不建立 RAID（單碟部署）',exact:true}).click()
  if(mode==='raid1') {
    await page.getByTestId('raid-member-select').click()
    await page.getByRole('option').filter({hasText:'Synthetic SSD · SYN-DISK ·'}).click()
    await page.getByRole('option').filter({hasText:'Synthetic SSD 2 · SYN-DISK-2 ·'}).click()
    await page.keyboard.press('Escape')
  }
  await page.getByTestId('prepare-storage').click()
}

test('failed step offers a new manual retry, preserves history and reload never executes',async({page})=>{
  const initial=fixture(), source='SYN-OLD-FAILED-JOB'
  initial.quarantine=true
  initial.jobs=[{id:source,action:'erase',title:'完整磁碟擦除',status:'unknown',createdAt:new Date().toISOString(),finishedAt:null,
    result:'SYN-PARTIAL-FIRST-DISK-COMPLETED',events:[{at:new Date().toISOString(),kind:'error',message:'SYN retained partial result'}]}]
  initial.stages=initial.stages.map(s=>s.id==='erase'?{...s,status:'unknown',enabled:true,retryOf:source,buttonLabel:'重新嘗試'}:s)
  const {calls}=await fakeApi(page,initial)
  await page.goto('/')
  await expect(page.getByTestId('phase-erase').getByRole('button',{name:'重新嘗試'})).toBeEnabled()
  await page.getByTestId('job-history').locator('summary').first().click()
  await expect(page.getByTestId('job-history').getByText('SYN-PARTIAL-FIRST-DISK-COMPLETED',{exact:true})).toBeVisible()
  await prepareErase(page,'raid1')
  await expect(page.getByTestId('retry-plan-notice')).toContainText(source)
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await expect(page.getByTestId('confirm-submit')).toBeEnabled()
  await page.reload()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  await expect(page.getByTestId('phase-erase').getByRole('button',{name:'重新嘗試'})).toBeEnabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})
test('start next lifecycle confirms local rollover, retains history and never dispatches hardware or replays on reload',async({page})=>{
  const state=fixture()
  state.cycle={number:1,canStartNext:true,history:[]}
  state.stages=state.stages.map(s=>({...s,enabled:false,status:'completed'}))
  state.jobs=[{id:'SYN-RECYCLE',action:'recycle',title:'SYN 回收',status:'completed',createdAt:new Date().toISOString(),finishedAt:new Date().toISOString(),events:[],result:'SYN 回收完成',cycleNumber:1}]
  const {calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  await page.getByTestId('start-cycle').click()
  await page.getByRole('button',{name:'取消',exact:true}).click()
  expect(calls.filter(c=>c==='POST cycles')).toHaveLength(0)
  await page.getByTestId('start-cycle').click()
  await expect(page.getByRole('dialog')).toContainText('不會擦除磁碟')
  await page.getByRole('button',{name:'開始新一輪',exact:true}).click()
  await expect(page.getByTestId('cycle-panel')).toContainText('第 2 輪生命週期')
  await expect(page.getByTestId('start-cycle')).toHaveCount(0)
  await expect(page.getByTestId('phase-prepare').getByRole('button')).toBeEnabled()
  await page.getByTestId('job-history').locator('summary').first().click()
  await expect(page.getByTestId('job-history')).toContainText('SYN-RECYCLE')
  await expect(page.getByTestId('job-history')).toContainText('第 1 輪')
  expect(requests.find(r=>r.path==='cycles')?.body).toEqual({expectedCycleNumber:1,confirmed:true})
  await page.reload()
  await expect(page.getByTestId('cycle-panel')).toContainText('第 2 輪生命週期')
  expect(calls.filter(c=>c==='POST cycles')).toHaveLength(1)
  expect(calls.filter(c=>c==='POST execute'||c==='POST plans')).toHaveLength(0)
})

test('network-only recycle button opens non-destructive confirmation and reload never resumes automatically',async({page})=>{
  const state=fixture()
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='recycle',status:s.id==='recycle'?'unknown':'completed',
    ...(s.id==='recycle'?{title:'回收網路續作',destructive:false,networkOnly:true,retryOf:'SYN-OLD-RECYCLE',buttonLabel:'只續作網路（不重擦）'}:{})}))
  const {calls}=await fakeApi(page,state)
  await page.goto('/')
  await page.getByTestId('phase-recycle').getByRole('button',{name:'只續作網路（不重擦）'}).click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('不重擦磁碟')
  await expect(page.getByTestId('confirm-overwrite')).toHaveCount(0)
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  await page.getByTestId('confirm-window').click()
  await expect(page.getByTestId('confirm-submit')).toBeEnabled()
  await page.reload()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('deployed OS shows the retirement prerequisite before a new lifecycle instead of resetting the cycle',async({page})=>{
  const state=fixture();state.cycle={number:6,canStartNext:false,history:[]};state.machine.provisionState='active'
  state.jobs=[{id:'SYN-DEPLOYED',action:'deploy',title:'部署作業系統',status:'completed',createdAt:new Date().toISOString(),finishedAt:new Date().toISOString(),events:[],result:'active',cycleNumber:6}]
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='recycle',status:s.id==='recycle'?'ready':'completed'}))
  const {calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('cycle-panel')).toContainText('需先完成第 8 步')
  await expect(page.getByTestId('start-cycle')).toHaveCount(0)
  await page.getByTestId('prepare-next-cycle').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  expect(requests.find(r=>r.path==='plans')?.body.action).toBe('recycle')
  expect(calls.filter(c=>c==='POST execute'||c==='POST cycles')).toHaveLength(0)
})

test('new enrollment recovery explicitly refreshes before preparing a retry and never executes on its own',async({page})=>{
  const state=fixture();state.capabilities.inventoryOnly=true;state.machine.provisionState='enroll'
  state.connection={connected:false,historical:true,checkedAt:null,error:'NEW_NODE_BMC_IDENTITY_CHANGED'}
  state.quarantine=true
  state.jobs=[{id:'SYN-FAILED-PREPARE',action:'prepare',title:'準備機器',status:'unknown',createdAt:new Date().toISOString(),finishedAt:null,events:[],result:'SYN_UNCERTAIN'}]
  state.stages=state.stages.map(s=>({...s,enabled:false,...(s.id==='prepare'?{status:'unknown',retryOf:'SYN-FAILED-PREPARE'}:{})}))
  const {control,calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('registration-recovery')).toContainText('CLI 修正')
  control.state={...state,connection:{connected:true,historical:false,checkedAt:new Date().toISOString(),error:null},stages:state.stages.map(s=>({...s,enabled:s.id==='prepare'}))}
  await page.getByTestId('registration-retry').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  expect(calls.filter(c=>c==='POST refresh')).toHaveLength(1)
  expect(requests.find(r=>r.path==='plans')?.body.action).toBe('prepare')
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('CLI-failed new-node inspection can prepare a fresh inspection retry without IPA or inventory-only panels',async({page})=>{
  const state=fixture();state.capabilities.inventoryOnly=true;state.machine.provisionState='clean failed';state.quarantine=true
  state.ipa={expectedKernel:'SYN-KERNEL',expectedRamdisk:'SYN-RAMDISK',kernel:'SYN-KERNEL',ramdisk:'SYN-RAMDISK',hasEsp:false,hasDeployIso:false}
  state.jobs=[{id:'SYN-FAILED-INSPECT',action:'inspect',title:'硬體盤點',status:'unknown',createdAt:new Date().toISOString(),finishedAt:null,events:[],result:'CLI_FAILED_OR_UNCERTAIN_NO_RETRY'}]
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='inspect',...(s.id==='inspect'?{status:'unknown',retryOf:'SYN-FAILED-INSPECT'}:{})}))
  const {calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('registration-recovery')).toContainText('硬體盤點未完成')
  await expect(page.getByTestId('registration-recovery')).toContainText('不是永久禁止重試')
  await expect(page.getByTestId('ipa-profile')).toHaveCount(0)
  await expect(page.getByText('IPA 開機設定')).toHaveCount(0)
  await expect(page.getByText('新機先完成獨立盤點')).toHaveCount(0)
  await page.getByTestId('registration-retry').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  expect(requests.find(r=>r.path==='plans')?.body.action).toBe('inspect')
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('OS target is explicit, selecting second physical disk freezes its WWN and changing target drops the plan',async({page})=>{
  const {requests,calls}=await fakeApi(page,deployFixture())
  await page.goto('/');await page.getByTestId('phase-deploy').getByRole('button').click()
  await page.getByTestId('os-image-select').click();await page.getByRole('option',{name:'Ubuntu driver-ready',exact:true}).click()
  await expect(page.getByTestId('prepare-deployment')).toBeDisabled()
  await page.getByTestId('deploy-device-select').click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD 2 · SYN-DISK-2 ·'}).click()
  await page.getByTestId('prepare-deployment').click()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(requests.filter(r=>r.path==='plans').at(-1)?.body.storageTarget).toEqual({kind:'disk',memberWwns:['eui.synthetic2']})
  await page.getByTestId('deploy-device-select').click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD · SYN-DISK ·'}).click()
  await expect(page.getByTestId('confirm-submit')).toHaveCount(0)
  await page.getByTestId('prepare-deployment').click()
  expect(requests.filter(r=>r.path==='plans').at(-1)?.body.storageTarget).toEqual({kind:'disk',memberWwns:['eui.synthetic']})
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('RAID1 requires explicit two-disk selection and transmits the frozen member set',async({page})=>{
  const {requests,calls}=await fakeApi(page)
  await page.goto('/');await page.getByTestId('phase-erase').getByRole('button').click()
  await page.getByTestId('erase-storage-select').click()
  await page.getByRole('option',{name:'全機擦除後建立 OS RAID1（選兩顆 OS 成員、無 data RAID）',exact:true}).click()
  await expect(page.getByTestId('prepare-storage')).toBeDisabled()
  await page.getByTestId('raid-member-select').click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD · SYN-DISK ·'}).click()
  await expect(page.getByTestId('prepare-storage')).toBeDisabled()
  await page.getByRole('option').filter({hasText:'Synthetic SSD 2 · SYN-DISK-2 ·'}).click();await page.keyboard.press('Escape')
  await page.getByTestId('prepare-storage').click()
  expect(requests.filter(r=>r.path==='plans').at(-1)?.body.storageTarget).toEqual({kind:'raid',memberWwns:['eui.synthetic','eui.synthetic2']})
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('expired inventory disables deploy and offers stage refresh without replaying or requesting erase',async({page})=>{
  const state=deployFixture()
  state.stages=state.stages.map(s=>s.id==='inspect'?{...s,enabled:true,status:'ready',refreshInventory:true,title:'重新硬體盤點',buttonLabel:'重新盤點'}:
    s.id==='deploy'?{...s,enabled:false,reason:'磁碟盤點已過期，請重新盤點'}:s)
  const {calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('inventory-expired')).toBeVisible()
  await expect(page.getByTestId('phase-inspect').getByRole('button',{name:'重新盤點'})).toBeEnabled()
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  await page.getByTestId('phase-inspect').getByRole('button',{name:'重新盤點'}).click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('不擦除、不重組 RAID')
  await expect(page.getByTestId('confirm-overwrite')).toHaveCount(0)
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(requests.filter(r=>r.path==='plans').map(r=>r.body.action)).toEqual(['inspect'])
  await page.reload()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('step five ConfigDrive editor loads only on request, edits user_data as plain text and saves a reassembled version',async({page})=>{
  const state=deployFixture();state.configDrive={id:'baseline',sha256:'a'.repeat(64),editable:true}
  const {calls,requests}=await fakeApi(page,state)
  await page.goto('/')
  expect(calls.includes('POST configdrive-read')).toBe(false)
  await openConfigFromDialog(page)
  const editor=page.getByTestId('configdrive-editor')
  const structure=page.getByRole('textbox',{name:'ConfigDrive meta_data network_data JSON'}),userData=page.getByRole('textbox',{name:'ConfigDrive user_data'})
  // user_data appears as real lines, not a JSON string full of \n escapes.
  await expect(userData).toHaveValue('#cloud-config\nhostname: SYN-OLD')
  await expect(structure).not.toHaveValue(/user_data/)
  await expect(editor).toContainText('不修改目前 OS 或 Neutron 固定 IP')
  await userData.fill('#cloud-config\nhostname: SYN-NEW')
  await page.getByTestId('configdrive-save').click()
  await expect(editor).not.toBeVisible()
  const saved=JSON.parse(requests.find(r=>r.path==='configdrive-save')?.body.text)
  expect(saved).toEqual({meta_data:{uuid:'SYN-UUID'},network_data:{},user_data:'#cloud-config\nhostname: SYN-NEW'})
  expect(requests.find(r=>r.path==='configdrive-save')?.body.expectedVersionId).toBe('baseline')
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
  await page.reload()
  expect(calls.filter(c=>c==='POST configdrive-read')).toHaveLength(1)
  expect(calls.filter(c=>c==='POST configdrive-save')).toHaveLength(1)
  await openConfigFromDialog(page)
  await expect(userData).toHaveValue(/SYN-NEW/)
})

test('ConfigDrive invalid JSON never saves, failed save preserves draft, cancellation discards it and locked stage cannot edit',async({page})=>{
  const state=deployFixture();state.configDrive={id:'baseline',sha256:'a'.repeat(64),editable:true}
  const {control,calls}=await fakeApi(page,state);control.failSave=true
  await page.goto('/');await openConfigFromDialog(page)
  const structure=page.getByRole('textbox',{name:'ConfigDrive meta_data network_data JSON'}),userData=page.getByRole('textbox',{name:'ConfigDrive user_data'})
  await expect(userData).toHaveValue(/SYN-OLD/)
  await structure.fill('{SYN INVALID')
  await page.getByTestId('configdrive-save').click()
  await expect(page.getByTestId('configdrive-error')).toContainText('未儲存')
  expect(calls.filter(c=>c==='POST configdrive-save')).toHaveLength(0)
  await structure.fill('{"meta_data":{"uuid":"SYN-UUID"},"network_data":{}}');await userData.fill('#cloud-config\nhostname: SYN-DRAFT')
  await page.getByTestId('configdrive-save').click()
  await expect(page.getByTestId('configdrive-error')).toContainText('未儲存');await expect(userData).toHaveValue(/SYN-DRAFT/)
  await page.getByRole('button',{name:'取消編輯',exact:true}).click()
  control.state.configDrive!.editable=false
  await page.reload();await page.getByTestId('phase-deploy').getByRole('button').click();await expect(page.getByTestId('configdrive-choice-edit')).toBeDisabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})

test('invalid cloud-config YAML is flagged live with its line and cannot be saved',async({page})=>{
  const state=deployFixture();state.configDrive={id:'baseline',sha256:'a'.repeat(64),editable:true}
  const {calls}=await fakeApi(page,state)
  await page.goto('/');await openConfigFromDialog(page)
  const userData=page.getByRole('textbox',{name:'ConfigDrive user_data'})
  await expect(userData).toHaveValue(/SYN-OLD/)
  await userData.fill('#cloud-config\nusers:\n  - name: "syn"\n    lock_passwd: false\n    passwd:"$6$SYNTH$abc"\nssh_pwauth: false')
  await expect(page.getByTestId('configdrive-userdata-error').first()).toContainText('第 5 行')
  await expect(page.getByTestId('configdrive-userdata-error').first()).not.toContainText('SYNTH')
  await expect(page.getByTestId('configdrive-save')).toBeDisabled()
  await userData.fill('#cloud-config\nusers:\n  - name: "syn"\n    lock_passwd: false\n    passwd: "$6$SYNTH$abc"\nssh_pwauth: false')
  await expect(page.getByTestId('configdrive-userdata-error')).toHaveCount(0)
  await expect(page.getByTestId('configdrive-userdata-warning')).toContainText('ssh_pwauth')
  await expect(page.getByTestId('configdrive-save')).toBeEnabled()
  expect(calls.filter(c=>c==='POST configdrive-save')).toHaveLength(0)
})

test('deployment stays disabled out of order and after completion, and never opens a plan dialog',async({page})=>{
  const state=fixture()
  const {control,calls}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  control.state.stages=control.state.stages.map(s=>s.id==='deploy'?{...s,status:'completed',enabled:false}:s)
  await page.reload();await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  expect(calls.filter(c=>c==='POST plans')).toHaveLength(0)
})

test('completed deployment stays visibly boot-pending until separate acceptance',async({page})=>{
  const state=fixture()
  state.machine.provisionState='active'
  state.stages=state.stages.map((stage,index)=>({...stage,status:index<6?'completed':stage.id==='accept'?'ready':'pending',enabled:stage.id==='accept',
    reason:stage.id==='deploy'?'Ironic 部署流程已完成；OS 開機、系統碟與 RAID 狀態仍待人工驗收。':stage.reason}))
  state.jobs=[{id:'SYN-DEPLOY-BOOT-PENDING',action:'deploy',title:'部署作業系統',status:'completed',createdAt:new Date().toISOString(),finishedAt:new Date().toISOString(),events:[],result:'Ironic 已 active；OS 仍須人工驗收。'}]
  const {control,calls}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.getByTestId('phase-deploy').locator('.el-tag')).toHaveText('待開機驗收')
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('phase-accept').getByRole('button')).toBeEnabled()
  await expect(page.getByTestId('deployment-boot-pending')).toContainText('尚未確認 OS 開機')
  await expect(page.locator('.job-progress.is-success')).toHaveCount(0)
  control.state.stages=control.state.stages.map(stage=>stage.id==='accept'?{...stage,status:'completed',enabled:false}:stage)
  await page.reload()
  await expect(page.getByTestId('deployment-boot-pending')).toHaveCount(0)
  await expect(page.getByTestId('phase-accept').locator('.el-tag')).toHaveText('已完成')
  expect(calls.filter(call=>/^POST (plans|execute)$/.test(call))).toHaveLength(0)
})

test('LAN opens directly and reloads without login or hardware requests',async({page})=>{
  const {calls}=await fakeApi(page)
  const loginRequests:string[]=[]
  page.on('request',request=>{if(new URL(request.url()).pathname==='/demo-api/login')loginRequests.push(request.url())})
  await page.goto('/')
  await expect(page.getByTestId('demo-tabs')).toBeVisible()
  await expect(page.getByTestId('lan-login')).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId('demo-tabs')).toBeVisible()
  expect(loginRequests).toHaveLength(0)
  expect(calls.filter(c=>/^POST (plans|execute)$/.test(c))).toHaveLength(0)
})

test('three tabs, embedded KVM without iframe or standalone BMC links', async ({ page }) => {
  await fakeApi(page)
  await page.goto('/')
  await expect(page.getByRole('tab')).toHaveCount(7)  // flow, GPU burn-in, KVM, ConfigDrive, images, deploy network, asset (batch tab only when enabled)
  await expect(page.getByTestId('tab-batch')).toHaveCount(0)
  await expect(page.locator('iframe')).toHaveCount(0)
  await page.getByTestId('tab-kvm').click()
  await expect(page.locator('iframe')).toHaveCount(0)
  await expect(page.getByTestId('kvm-connect')).toBeVisible()
  await expect(page.locator('.hero-title')).toHaveText('AIDC BMaaS')
  await expect(page.getByText('平台不保存密碼', { exact: false })).not.toBeVisible()
  await expect(page.getByText('連線說明',{exact:true})).toHaveCount(0)
  await expect(page.getByTestId('kvm-open')).toHaveCount(0)
  await expect(page.getByTestId('kvm-window')).toHaveCount(0)
  await expect(page.locator('a[href="https://console.invalid/kvm"]')).toHaveCount(0)
  await page.getByTestId('tab-asset').click()
  await expect(page.getByText('Node UUID', { exact: true }).first()).toBeVisible()
  await expect(page.getByTestId('asset-save').first()).toBeVisible()
})
test('destructive confirmation checkboxes, single submit, unknown survives reload with zero replay', async ({ page }) => {
  await page.addInitScript(()=>{Object.defineProperty(crypto,'randomUUID',{value:undefined,configurable:true})})
  const { calls } = await fakeApi(page)
  await page.goto('/')
  await prepareErase(page)
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  const submit = page.getByTestId('confirm-submit')
  await expect(submit).toBeDisabled()
  await page.getByTestId('confirm-window').click()
  await expect(submit).toBeDisabled()
  await page.getByTestId('confirm-overwrite').click()
  await expect(submit).toBeEnabled(); await submit.click()
  await expect(page.getByText('操作節點（SYN-NODE）：上次操作未完成')).toBeVisible()
  await page.reload()
  await expect(page.getByText('操作節點（SYN-NODE）：上次操作未完成')).toBeVisible()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  expect(calls.filter(c => c === 'POST execute')).toHaveLength(1)
})
test('dirty asset draft survives refresh and failed save', async ({ page }) => {
  const { control } = await fakeApi(page)
  await page.goto('/'); await page.getByTestId('tab-asset').click()
  const customer = page.getByPlaceholder('客戶名稱').first()
  await customer.fill('unsaved draft')
  control.state.machine.metadata.customer = 'server older metadata'; control.state.assets[0]!.machine.metadata.customer = 'server older metadata'
  await page.getByTestId('refresh').click()
  await expect(customer).toHaveValue('unsaved draft')
  control.failSave = true
  await page.getByTestId('asset-save').first().click()
  await expect(page.getByText('合成儲存失敗')).toBeVisible()
  await page.getByTestId('refresh').click()
  await expect(customer).toHaveValue('unsaved draft')
  control.failSave = false
  await page.getByTestId('asset-save').first().click()
  await expect(page.getByText('入庫資訊已儲存')).toBeVisible()
})
test('mobile layout stays within viewport and renders all tabs', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await fakeApi(page); await page.goto('/')
  await expect(page.getByTestId('demo-tabs')).toBeVisible()
  for (const tab of ['flow', 'asset', 'kvm', 'configdrive', 'images']) {
    await page.getByTestId('tab-' + tab).click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
    await page.screenshot({ path: `test-results/mobile-${tab}.png`, fullPage: true })
  }
})
test('historical display cannot send a plan or replay a hardware operation', async ({ page }) => {
  const state = fixture(); state.connection.historical = true; state.connection.connected = false
  const { calls } = await fakeApi(page, state)
  await page.goto('/')
  await page.getByTestId('phase-erase').getByRole('button').click()
  await expect(page.getByText('請先更新節點狀態，再送出操作。')).toBeVisible()
  expect(calls.filter(c => c.includes('plans') || c.includes('execute'))).toHaveLength(0)
})
test('asset selection changes the whole preview and clears prior KVM without retargeting operations', async ({ page }) => {
  const { calls } = await fakeApi(page)
  await page.goto('/');await page.getByTestId('tab-asset').click()
  await page.getByTestId('asset-pick-SYN-RETIRED').click()
  await expect(page.getByTestId('asset-save').nth(1)).toBeDisabled()
  await expect(page.getByText('尚未登錄',{exact:true}).first()).toBeVisible()
  await expect(page.locator('.machine-name')).toHaveText('SYN-RETIRED')
  await expect(page.locator('.machine-badges')).not.toContainText('連線正常')
  await expect(page.locator('.machine-specs')).toContainText('Secondary CPU')
  await expect(page.locator('.machine-specs')).toContainText('192.0.2.29')
  await expect(page.getByTestId('asset-raid')).toContainText('RAID5')
  await page.getByTestId('tab-kvm').click()
  await expect(page.locator('iframe')).toHaveCount(0)
  await page.getByTestId('tab-flow').click()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  expect(calls.some(c=>c==='POST asset'||c==='POST execute')).toBe(false)
})
test('only four approved OS options, explicit selection, no deployment on selection', async ({ page }) => {
  const { calls,requests } = await fakeApi(page,deployFixture())
  await page.goto('/')
  await expect(page.getByTestId('os-image-select')).toHaveCount(0)
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  await expect(page.getByTestId('prepare-deployment')).toBeDisabled()
  await page.getByTestId('os-image-select').click()
  await expect(page.getByRole('option')).toHaveCount(4)
  await page.getByRole('option',{name:'Rocky 純 OS',exact:true}).click()
  await expect(page.getByTestId('selected-image')).toContainText('SYN-IMG-0')
  expect(calls.some(c=>c==='POST plans'||c==='POST execute')).toBe(false)
  await page.getByTestId('deploy-device-select').click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD · SYN-DISK ·'}).click()
  await page.getByTestId('prepare-deployment').click()
  await expect(page.getByTestId('confirm-submit')).toBeVisible()
  expect(requests.find(x=>x.path==='plans')?.body).toEqual({action:'deploy',imageId:'SYN-IMG-0',storageTarget:{kind:'disk',memberWwns:['eui.synthetic']}})
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await expect(page.getByTestId('confirm-submit')).toBeEnabled()
  await chooseImage(page,'Ubuntu driver-ready')
  await expect(page.getByTestId('confirm-submit')).toHaveCount(0)
  await page.getByTestId('prepare-deployment').click()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(requests.filter(x=>x.path==='plans').at(-1)?.body).toEqual({action:'deploy',imageId:'SYN-IMG-3',storageTarget:{kind:'disk',memberWwns:['eui.synthetic']}})
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
  await page.reload()
  await expect(page.getByTestId('selected-image')).toHaveCount(0)
})
test('failed deployment prepare stays in modal, closing discards selection',async({page})=>{
  const {control,calls}=await fakeApi(page,deployFixture());control.failPlan=true
  await page.goto('/');await page.getByTestId('phase-deploy').getByRole('button').click()
  await chooseImage(page,'Rocky 純 OS');await page.getByTestId('prepare-deployment').click()
  await expect(page.getByTestId('confirm-dialog')).toContainText('合成計畫失敗')
  await page.getByTestId('confirm-dialog').getByRole('button',{name:'取消',exact:true}).click()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('prepare-deployment')).toBeDisabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})
test('accepted execute followed by failed state read polls GET without replay',async({page})=>{
  const {control,calls}=await fakeApi(page)
  await page.goto('/');await prepareErase(page)
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  control.failNextState=true
  await page.getByTestId('confirm-submit').click()
  await expect(page.getByText('合成讀取失敗',{exact:true}).first()).toBeVisible()
  await expect(page.getByText('操作節點（SYN-NODE）：上次操作未完成')).toBeVisible({timeout:10000})
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(1)
  expect(calls.filter(c=>c==='GET state').length).toBeGreaterThanOrEqual(2)
})
test('main interface removes prototype labels without hiding operation limits',async({page})=>{
  const state=fixture();state.capabilities.hardwareEnabled=false
  state.stages=state.stages.map(s=>({...s,enabled:false,reason:'操作服務尚未啟用'}))
  const {calls}=await fakeApi(page,state)
  await page.goto('/')
  await expect(page.locator('.hero-title')).toHaveText('AIDC BMaaS')
  await expect(page.getByText('操作服務未啟用',{exact:true})).toBeVisible()
  await expect(page.getByTestId('phase-erase').getByRole('button')).toBeDisabled()
  const visibleText=await page.locator('body').innerText()
  expect(visibleText).not.toMatch(/示範|唯讀|只讀|本 Demo/)
  expect(calls.filter(c=>c.includes('execute')||c.includes('plans'))).toHaveLength(0)
  await expect(page.getByTestId('phase-deploy').getByRole('button')).toBeDisabled()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  expect(calls.filter(c=>c.includes('execute')||c.includes('plans'))).toHaveLength(0)
})
test('KVM never loads the BMC page or a session when switching tabs',async({page})=>{
  const {calls}=await fakeApi(page);let frames=0
  await page.route('https://console.invalid/**',async route=>{frames++;await route.fulfill({body:'<p>fixture</p>',contentType:'text/html'})})
  await page.goto('/');await page.getByTestId('tab-kvm').click()
  await page.getByTestId('tab-flow').click();await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-status')).toHaveText('未連線')
  expect(frames).toBe(0)
  expect(calls.filter(c=>c.includes('session'))).toHaveLength(0)
})
test('late prepare reply cannot reopen another asset operation dialog',async({page})=>{
  const {calls}=await fakeApi(page)
  let release: (()=>void)|undefined
  let started=false
  const wait=new Promise<void>(resolve=>{release=resolve})
  await page.route('**/demo-api/plans',async route=>{
    started=true;await wait
    await route.fulfill({json:{id:'SYN-LATE',action:'erase',title:'擦除',nodeName:'SYN-NODE',confirmation:'ERASE SYN-NODE',expiresAt:new Date(Date.now()+120000).toISOString(),destructive:true,effects:[],disks:[]}})
  })
  await page.goto('/');await prepareErase(page)
  await expect.poll(()=>started).toBe(true)
  await page.getByTestId('confirm-dialog').locator('.el-dialog__headerbtn').click()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  await page.getByTestId('tab-asset').click();await page.getByTestId('asset-pick-SYN-RETIRED').click()
  release!()
  await expect(page.getByTestId('confirm-dialog')).not.toBeVisible()
  await expect(page.locator('.machine-name')).toHaveText('SYN-RETIRED')
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})
test('KVM rejects credential-bearing or non-HTTPS URLs',async({page})=>{
  const state=fixture();state.machine.bmcUrl='https://user:secret@console.invalid/kvm';state.assets[0]!.machine.bmcUrl=state.machine.bmcUrl
  await fakeApi(page,state);await page.goto('/');await page.getByTestId('tab-kvm').click()
  await expect(page.locator('iframe')).toHaveCount(0)
  await expect(page.getByTestId('kvm-connect')).toHaveCount(0)
  await expect(page.getByText('目前狀態未提供 BMC 位址',{exact:false})).toBeVisible()
  expect(await page.locator('body').innerText()).not.toContain('secret')
})
test('catalog hash drift and historical state disable a prepared deployment',async({page})=>{
  const {control,calls}=await fakeApi(page,deployFixture())
  await page.goto('/');await page.getByTestId('phase-deploy').getByRole('button').click()
  await chooseImage(page,'Rocky 純 OS');await page.getByTestId('prepare-deployment').click()
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await expect(page.getByTestId('confirm-submit')).toBeEnabled()
  control.state.catalog.images[0]!.sha512='f'.repeat(128)
  await page.getByTestId('images-refresh').click()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  control.state.catalog.images[0]!.sha512='0'.repeat(128)
  control.state.connection.historical=true
  await page.getByTestId('images-refresh').click()
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})
test('deployment modal fits a phone viewport',async({page})=>{
  await page.setViewportSize({width:390,height:844});await fakeApi(page,deployFixture())
  await page.goto('/');await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('confirm-dialog')).toBeVisible()
  await chooseImage(page,'Rocky 純 OS');await page.getByTestId('prepare-deployment').click()
  const box=await page.getByTestId('confirm-dialog').boundingBox()
  expect(box!.width).toBeLessThanOrEqual(390)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await page.screenshot({path:'test-results/mobile-deployment-modal.png',fullPage:true})
})
for(const scenario of [{enabled:false,historical:false},{enabled:true,historical:true},{enabled:false,historical:true}]) {
  test(`local enrollment needs no hardware or fresh connection (${scenario.enabled}/${scenario.historical})`,async({page})=>{
    const state=fixture();state.machine.enrolled=false;state.assets[0]!.machine.enrolled=false
    state.capabilities.hardwareEnabled=scenario.enabled;state.connection.historical=scenario.historical;state.connection.connected=!scenario.historical
    state.stages=state.stages.map(s=>({...s,enabled:s.id==='enroll',status:s.id==='enroll'?'ready':'pending'}))
    const {calls}=await fakeApi(page,state)
    await page.goto('/');await page.getByTestId('phase-enroll').getByRole('button').click()
    await expect(page.getByTestId('confirm-dialog')).toBeVisible()
    await expect(page.getByTestId('confirm-submit')).toBeDisabled()
    await expect(page.getByTestId('confirm-submit')).toBeDisabled()
    await page.getByTestId('confirm-window').click()
    await expect(page.getByTestId('confirm-overwrite')).toHaveCount(0)
    await expect(page.getByTestId('confirm-submit')).toBeEnabled()
    await page.getByTestId('confirm-submit').click()
    await expect(page.locator('.machine-badges')).toContainText('已入庫')
    await page.reload()
    await expect(page.locator('.machine-badges')).toContainText('已入庫')
    expect(calls.filter(c=>c==='POST execute')).toHaveLength(1)
    expect(calls.filter(c=>c==='POST plans')).toHaveLength(1)
  })
}
test('erase modal has explicit empty storage choice; switching mode invalidates frozen plan',async({page})=>{
  const {requests,calls}=await fakeApi(page)
  await page.goto('/');await page.getByTestId('phase-erase').getByRole('button').click()
  await expect(page.getByTestId('os-image-select')).toHaveCount(0)
  await expect(page.getByTestId('prepare-storage')).toBeDisabled()
  await page.getByTestId('erase-storage-select').click()
  await expect(page.getByRole('option')).toHaveCount(2)
  await page.getByRole('option',{name:'全機擦除後建立 OS RAID1（選兩顆 OS 成員、無 data RAID）',exact:true}).click()
  await page.getByTestId('raid-member-select').click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD · SYN-DISK ·'}).click()
  await page.getByRole('option').filter({hasText:'Synthetic SSD 2 · SYN-DISK-2 ·'}).click();await page.keyboard.press('Escape')
  await page.getByTestId('prepare-storage').click()
  await expect(page.getByTestId('confirm-submit')).toBeVisible()
  expect(requests.find(r=>r.path==='plans')?.body).toEqual({action:'erase',storageMode:'raid1',storageTarget:{kind:'raid',memberWwns:['eui.synthetic','eui.synthetic2']}})
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await expect(page.getByTestId('confirm-submit')).toBeEnabled()
  await page.getByTestId('erase-storage-select').click()
  await page.getByRole('option',{name:'全機擦除，不建立 RAID（單碟部署）',exact:true}).click()
  await expect(page.getByTestId('confirm-submit')).toHaveCount(0)
  await page.getByTestId('prepare-storage').click()
  expect(requests.filter(r=>r.path==='plans').at(-1)?.body).toEqual({action:'erase',storageMode:'direct'})
  await expect(page.getByTestId('confirm-submit')).toBeDisabled()
  expect(calls.filter(c=>c==='POST execute')).toHaveLength(0)
})
test('successful RAID choice persists through reload; Rocky selection cannot change storage mode',async({page})=>{
  const {control,requests}=await fakeApi(page);control.successfulErase=true
  await page.goto('/');await prepareErase(page,'raid1')
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await page.getByTestId('confirm-submit').click()
  await expect(page.locator('.hero-sub')).not.toContainText('儲存模式')
  await page.reload();await expect(page.locator('.hero-sub')).not.toContainText('儲存模式')
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await expect(page.getByTestId('erase-storage-select')).toHaveCount(0)
  await expect(page.getByTestId('frozen-storage-mode')).toContainText('raid1')
  await chooseImage(page,'Rocky driver-ready');await page.getByTestId('prepare-deployment').click()
  await expect(page.getByTestId('confirm-submit')).toBeVisible()
  expect(requests.filter(r=>r.path==='plans').at(-1)?.body).toEqual({action:'deploy',imageId:'SYN-IMG-1',storageTarget:{kind:'raid',memberWwns:['eui.synthetic','eui.synthetic2']}})
  await expect(page.getByTestId('selected-image')).toContainText('55000000-0000-4000-8000-000000000001')
  await page.screenshot({path:'test-results/raid-rocky-deploy.png',fullPage:true})
})
test('RAID image without ready metadata cannot prepare, without blocking direct use',async({page})=>{
  const state=deployFixture();state.capabilities.storageMode='raid1'
  state.catalog.images[1]!.raidImageReady=false;state.catalog.images[1]!.raidImageReason='SYN 缺少 mdadm'
  const {calls}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('phase-deploy').getByRole('button').click();await chooseImage(page,'Rocky driver-ready')
  await expect(page.getByTestId('confirm-dialog')).toContainText('SYN 缺少 mdadm')
  await expect(page.getByTestId('prepare-deployment')).toBeDisabled()
  expect(calls.filter(c=>c==='POST plans')).toHaveLength(0)
})
test('RAID manual acceptance requires RAID check and submits it only after operator choice',async({page})=>{
  const state=fixture();state.capabilities.storageMode='raid1'
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='accept',status:s.id==='accept'?'ready':'completed'}))
  const {requests}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('phase-accept').getByRole('button').click()
  const checks=page.locator('.accept-checks .el-checkbox')
  await expect(checks).toHaveCount(6)
  for(let i=0;i<5;i++)await checks.nth(i).click()
  await page.locator('.accept-notes textarea').fill('SYN mdadm members, clean, synced and reboot evidence')
  const submit=page.getByRole('button',{name:'送出人工驗收',exact:true})
  await expect(submit).toBeDisabled();await page.getByTestId('accept-raid').click();await expect(submit).toBeEnabled();await submit.click()
  expect(requests.find(r=>r.path==='acceptance')?.body.raid).toBe(true)
})

test('evidence timeline keeps older records behind an explicit show-all toggle and labels status/imports',async({page})=>{
  const initial=fixture()
  initial.evidence=Array.from({length:11},(_,i)=>({id:'SYN-E'+i,title:'SYN 紀錄 '+i,status:i===1?'failed':i===2?'unknown':'completed',
    observedAt:new Date(Date.UTC(2026,0,20-i)).toISOString(),summary:'SYN',source:'SYN',kind:i===10?'historical':'job',cycleNumber:1} as DemoState['evidence'][number]))
  await fakeApi(page,initial)
  await page.goto('/')
  const timeline=page.locator('.el-timeline-item')
  await expect(timeline).toHaveCount(8)
  await expect(timeline.nth(1)).toContainText('失敗');await expect(timeline.nth(2)).toContainText('結果未知')
  await page.getByTestId('evidence-toggle').click()
  await expect(timeline).toHaveCount(11)
  await expect(timeline.nth(10)).toContainText('歷史匯入')
  await page.getByTestId('evidence-toggle').click()
  await expect(timeline).toHaveCount(8)
})

test('a short evidence timeline shows no empty-state text and no toggle',async({page})=>{
  const initial=fixture()
  initial.evidence=Array.from({length:3},(_,i)=>({id:'SYN-S'+i,title:'SYN '+i,status:'completed',observedAt:new Date(Date.UTC(2026,0,10-i)).toISOString(),summary:'SYN',source:'SYN',kind:'job'} as DemoState['evidence'][number]))
  await fakeApi(page,initial)
  await page.goto('/')
  await expect(page.locator('.el-timeline-item')).toHaveCount(3)
  await expect(page.locator('.evidence-empty')).toHaveCount(0)
  await expect(page.getByTestId('evidence-toggle')).toHaveCount(0)
})

test('ConfigDrive and Images tabs show the version state, approved images and IPA baseline', async ({ page }) => {
  await fakeApi(page); await page.goto('/')
  await page.getByTestId('tab-configdrive').click()
  await expect(page.getByTestId('configdrive-panel')).toBeVisible()
  await expect(page.getByTestId('configdrive-state')).toBeVisible()
  await page.getByTestId('tab-images').click()
  await expect(page.getByTestId('image-panel')).toBeVisible()
  await expect(page.getByTestId('ipa-panel')).toBeVisible()
  await expect(page.getByTestId('image-table')).toBeVisible()
})

test('KVM power menu offers only the server targets; forced actions only need a confirmation',async({page})=>{
  const state=fixture()
  state.machine.powerState='power on'
  state.power={enabled:true,reason:'',powerState:'power on',targets:['soft-reboot','reboot','soft-off','off'],retryOf:null,disablePowerOff:false}
  const {requests}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-power-state')).toHaveText('power on')
  // Power works without a KVM session.
  await expect(page.getByTestId('kvm-connect')).toBeVisible()
  await page.getByTestId('kvm-power-menu').click()
  await expect(page.getByTestId('kvm-power-on')).toHaveCount(0)
  await page.getByTestId('kvm-power-off').click()
  const box=page.locator('.el-message-box')
  await expect(box).toContainText('立即切斷')
  await expect(box.locator('input')).toBeHidden()
  await box.getByRole('button',{name:'取消'}).click()
  expect(requests.filter(r=>r.path==='power')).toHaveLength(0)
  await page.getByTestId('kvm-power-menu').click()
  await page.getByTestId('kvm-power-off').click()
  await box.getByRole('button',{name:'送出'}).click()
  await expect.poll(()=>requests.filter(r=>r.path==='power').length).toBe(1)
  const sent=requests.find(r=>r.path==='power')!.body
  expect(sent).toMatchObject({target:'off',expectedPowerState:'power on',confirmed:true})
  expect(String(sent.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/)
})

test('an unconfirmed power job offers a readback check, and disabled power shows the reason',async({page})=>{
  const state=fixture()
  state.power={enabled:true,reason:'',powerState:'power off',targets:['check','on'],retryOf:'SYN-OLD-POWER',disablePowerOff:false}
  const {requests,control}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('tab-kvm').click()
  await page.getByTestId('kvm-power-check').click()
  await page.locator('.el-message-box').getByRole('button',{name:'送出'}).click()
  await expect.poll(()=>requests.filter(r=>r.path==='power').length).toBe(1)
  expect(requests.find(r=>r.path==='power')!.body).toMatchObject({target:'check',expectedPowerState:'power off'})
  control.state={...control.state,power:{enabled:false,reason:'目前已有工作執行中；完成後才能操作電源。',powerState:'power off',targets:[],retryOf:null,disablePowerOff:false},updatedAt:new Date(Date.now()+1000).toISOString()}
  await page.reload();await page.getByTestId('tab-kvm').click()
  await expect(page.getByTestId('kvm-power-menu')).toBeDisabled()
  await expect(page.getByTestId('kvm-power-reason')).toContainText('目前已有工作執行中')
})

test('stage buttons sit at the bottom-right of every card in a row',async({page})=>{
  const state=fixture()
  state.stages=state.stages.map((s,i)=>i===1?{...s,description:'很長的合成說明。'.repeat(12)}:s)
  await fakeApi(page,state);await page.goto('/')
  const cards=page.locator('.stage-card')
  const boxes=await Promise.all([0,1,2].map(async i=>({card:(await cards.nth(i).boundingBox())!,actions:(await cards.nth(i).locator('.stage-actions').boundingBox())!})))
  expect(Math.abs(boxes[0]!.card.y-boxes[2]!.card.y)).toBeLessThanOrEqual(1)  // same grid row
  for(const b of boxes) {
    expect(b.card.y+b.card.height-(b.actions.y+b.actions.height)).toBeLessThanOrEqual(20)
    expect(Math.abs(b.actions.y-boxes[1]!.actions.y)).toBeLessThanOrEqual(1)
  }
  const button=(await cards.nth(0).locator('.stage-actions .el-button').last().boundingBox())!
  expect(boxes[0]!.card.x+boxes[0]!.card.width-(button.x+button.width)).toBeLessThanOrEqual(20)
})

test('ConfigDrive tab lists saved versions, switches the deploy version and edits from any version',async({page})=>{
  const state=fixture()
  const at=new Date().toISOString()
  state.configDrive={id:'SYN-V2',sha256:'b'.repeat(64),editable:true,versions:[{id:'SYN-V1',sha256:'a'.repeat(64),label:'SYN first',savedAt:at},{id:'SYN-V2',sha256:'b'.repeat(64),savedAt:at}]}
  const {requests}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('tab-configdrive').click()
  const rows=page.getByTestId('configdrive-versions').locator('tbody tr')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('部署使用中')
  await expect(rows.nth(1)).toContainText('SYN first')
  await rows.nth(1).getByTestId('configdrive-version-activate').click()
  await page.locator('.el-message-box').getByRole('button',{name:'切換'}).click()
  await expect.poll(()=>requests.filter(r=>r.path==='configdrive-activate').length).toBe(1)
  expect(requests.find(r=>r.path==='configdrive-activate')!.body).toEqual({versionId:'SYN-V1',expectedVersionId:'SYN-V2'})
  await expect(rows.nth(1)).toContainText('部署使用中')
  await rows.nth(0).getByTestId('configdrive-version-edit').click()
  await expect(page.getByRole('textbox',{name:'ConfigDrive user_data'})).toHaveValue(/SYN-OLD/)
  expect(requests.filter(r=>r.path==='configdrive-read').at(-1)!.body).toEqual({versionId:'SYN-V2'})
  // Name-only change: the edited version is renamed, no new version is created.
  await expect(page.getByTestId('configdrive-save')).toBeDisabled()
  await page.getByTestId('configdrive-label').fill('SYN renamed')
  await expect(page.getByTestId('configdrive-save')).toHaveText('只儲存名稱（內容不變）')
  await page.getByTestId('configdrive-save').click()
  await expect.poll(()=>requests.filter(r=>r.path==='configdrive-rename').length).toBe(1)
  expect(requests.find(r=>r.path==='configdrive-rename')!.body).toEqual({versionId:'SYN-V2',label:'SYN renamed'})
  expect(requests.filter(r=>r.path==='configdrive-save')).toHaveLength(0)
})


function configSelectionFixture(action:'ready'|'deploy') {
  const s=deployFixture()
  s.stages=s.stages.map(stage=>({...stage,enabled:stage.id===action,status:stage.id===action?'ready':'completed'}))
  s.configDrive={id:'SYN-V2',sha256:'b'.repeat(64),editable:true,versions:[
    {id:'SYN-V1',label:'SYN first',sha256:'a'.repeat(64),savedAt:'2026-01-01T00:00:00Z'},
    {id:'SYN-V2',label:'SYN second',sha256:'b'.repeat(64),savedAt:'2026-01-02T00:00:00Z'}]}
  return s
}
async function selectConfigVersion(page:Page,label:string) {
  await page.getByTestId('configdrive-version-select').click()
  await page.getByRole('option').filter({hasText:label}).click()
}
async function openSelection(page:Page,action:'ready'|'deploy') {
  await page.goto('/')
  await page.getByTestId('phase-'+action).getByRole('button').click()
  if(action==='deploy')await chooseImage(page,'Rocky driver-ready')
}
function selectionNext(page:Page,action:'ready'|'deploy'){return page.getByTestId(action==='ready'?'prepare-ready':'prepare-deployment')}

for(const action of ['ready','deploy'] as const) {
  test(action+' selects another ConfigDrive, activates with compare-and-swap then prepares the plan',async({page})=>{
    const {requests}=await fakeApi(page,configSelectionFixture(action))
    await openSelection(page,action)
    expect(requests.filter(r=>r.path==='plans')).toHaveLength(0)
    await selectConfigVersion(page,'SYN first')
    await selectionNext(page,action).click()
    await expect(page.getByTestId('confirm-submit')).toBeVisible()
    const transitions=requests.filter(r=>['configdrive-activate','plans'].includes(r.path))
    expect(transitions.map(r=>r.path)).toEqual(['configdrive-activate','plans'])
    expect(transitions[0]!.body).toEqual({versionId:'SYN-V1',expectedVersionId:'SYN-V2'})
    expect(transitions[1]!.body.action).toBe(action)
    await expect(page.getByTestId('confirm-dialog')).toContainText('SYN-V1')
    expect(requests.filter(r=>r.path==='execute')).toHaveLength(0)
  })

  test(action+' activation failure stays in selection and never requests a plan',async({page})=>{
    const {control,requests}=await fakeApi(page,configSelectionFixture(action));control.failActivate=true
    await openSelection(page,action);await selectConfigVersion(page,'SYN first')
    await selectionNext(page,action).click()
    await expect(page.getByTestId('confirm-dialog')).toContainText('SYN-ACTIVATION-FAILED')
    await expect(page.getByTestId('confirm-submit')).toHaveCount(0)
    await expect(selectionNext(page,action)).toBeVisible()
    expect(requests.filter(r=>r.path==='plans')).toHaveLength(0)
    expect(requests.filter(r=>r.path==='configdrive-activate')).toHaveLength(1)
  })

  test(action+' active ConfigDrive needs no activation and changing version invalidates the prepared plan',async({page})=>{
    const {requests}=await fakeApi(page,configSelectionFixture(action))
    await openSelection(page,action);await selectionNext(page,action).click()
    await expect(page.getByTestId('confirm-submit')).toBeVisible()
    expect(requests.filter(r=>r.path==='configdrive-activate')).toHaveLength(0)
    await page.getByTestId('confirm-window').click()
    await selectConfigVersion(page,'SYN first')
    await expect(page.getByTestId('confirm-submit')).toHaveCount(0)
    await expect(selectionNext(page,action)).toBeVisible()
    expect(requests.filter(r=>r.path==='plans')).toHaveLength(1)
    await selectionNext(page,action).click()
    await expect(page.getByTestId('confirm-submit')).toBeVisible()
    await expect(page.getByTestId('confirm-window').locator('input')).not.toBeChecked()
    expect(requests.filter(r=>r.path==='plans')).toHaveLength(2)
  })

  test(action+' creating a ConfigDrive version returns to the dialog and selects the saved version',async({page})=>{
    const {requests}=await fakeApi(page,configSelectionFixture(action))
    await openSelection(page,action)
    await page.getByTestId('configdrive-choice-create').click()
    await page.getByRole('textbox',{name:'ConfigDrive user_data'}).fill('#cloud-config\nhostname: SYN-NEW')
    await page.getByTestId('configdrive-save').click()
    await expect(page.getByTestId('configdrive-editor')).not.toBeVisible()
    await expect(page.getByTestId('confirm-dialog')).toBeVisible()
    await expect(page.getByTestId('configdrive-version-select')).toContainText('SYN-NEW-')
    expect(requests.filter(r=>r.path==='plans')).toHaveLength(0)
    await selectionNext(page,action).click()
    await expect(page.getByTestId('confirm-submit')).toBeVisible()
    expect(requests.filter(r=>r.path==='configdrive-activate')).toHaveLength(0)
    expect(requests.find(r=>r.path==='configdrive-save')!.body.expectedVersionId).toBe('SYN-V2')
  })
}

test('ready can continue without saved ConfigDrive, while deploy requires one and has no card editor',async({page})=>{
  const s=configSelectionFixture('ready');s.configDrive={id:'unconfigured',sha256:'',editable:true,versions:[]}
  const {control,requests}=await fakeApi(page,s)
  await openSelection(page,'ready')
  await expect(page.getByTestId('configdrive-choice-empty')).toBeVisible()
  await expect(page.getByTestId('edit-configdrive')).toHaveCount(0)
  await selectionNext(page,'ready').click()
  await expect(page.getByTestId('confirm-submit')).toBeVisible()
  expect(requests.filter(r=>r.path==='configdrive-activate')).toHaveLength(0)
  control.state={...control.state,stages:control.state.stages.map(st=>({...st,enabled:st.id==='deploy',status:st.id==='deploy'?'ready':'completed'}))}
  await page.reload();await page.getByTestId('phase-deploy').getByRole('button').click()
  await chooseImage(page,'Rocky driver-ready')
  await expect(selectionNext(page,'deploy')).toBeDisabled()
  expect(requests.filter(r=>r.path==='plans')).toHaveLength(1)
})

test('recycle confirm offers an opt-in force power off that is sent only when ticked',async({page})=>{
  const state=fixture()
  state.stages=state.stages.map(s=>({...s,enabled:s.id==='recycle',status:s.id==='recycle'?'ready':'completed'}))
  const {requests}=await fakeApi(page,state)
  await page.route('**/demo-api/plans',route=>route.fulfill({json:{id:'SYN-PLAN',action:'recycle',title:'退役回收',nodeName:'SYN-NODE',confirmation:'RECYCLE SYN-NODE',
    expiresAt:new Date(Date.now()+120000).toISOString(),destructive:true,effects:['合成回收'],disks:state.machine.disks,shutdownMayBeNeeded:true}}))
  await page.goto('/')
  await page.getByTestId('phase-recycle').getByRole('button').last().click()
  await expect(page.getByTestId('confirm-force-off')).toBeVisible()
  await expect(page.getByTestId('confirm-force-off').locator('input')).not.toBeChecked()
  await page.getByTestId('confirm-window').click();await page.getByTestId('confirm-overwrite').click()
  await page.getByTestId('confirm-force-off').click()
  await page.getByTestId('confirm-submit').click()
  await expect.poll(()=>requests.filter(r=>r.path==='execute').length).toBe(1)
  expect(requests.find(r=>r.path==='execute')!.body).toMatchObject({planId:'SYN-PLAN',forceOffFallback:true})
})

test('ConfigDrive versions can be renamed in place and non-active versions deleted after confirmation',async({page})=>{
  const state=fixture()
  const at=new Date().toISOString()
  state.configDrive={id:'SYN-V2',sha256:'b'.repeat(64),editable:true,versions:[{id:'SYN-V1',sha256:'a'.repeat(64),label:'SYN first',savedAt:at},{id:'SYN-V2',sha256:'b'.repeat(64),savedAt:at}]}
  const {requests}=await fakeApi(page,state)
  await page.goto('/');await page.getByTestId('tab-configdrive').click()
  const rows=page.getByTestId('configdrive-versions').locator('tbody tr')
  await expect(rows.nth(0).getByTestId('configdrive-version-delete')).toHaveCount(0)   // active: cannot delete
  await rows.nth(1).getByTestId('configdrive-version-rename').click()
  const box=page.locator('.el-message-box')
  await box.locator('input').fill('SYN better name')
  await box.getByRole('button',{name:'儲存名稱'}).click()
  await expect.poll(()=>requests.filter(r=>r.path==='configdrive-rename').length).toBe(1)
  expect(requests.find(r=>r.path==='configdrive-rename')!.body).toEqual({versionId:'SYN-V1',label:'SYN better name'})
  await expect(rows.nth(1)).toContainText('SYN better name')
  await rows.nth(1).getByTestId('configdrive-version-delete').click()
  await expect(box).toContainText('無法復原')
  await box.getByRole('button',{name:'刪除'}).click()
  await expect.poll(()=>requests.filter(r=>r.path==='configdrive-delete').length).toBe(1)
  expect(requests.find(r=>r.path==='configdrive-delete')!.body).toEqual({versionId:'SYN-V1',expectedVersionId:'SYN-V2'})
  await expect(rows).toHaveCount(1)
})

test('machine card sits under the tabs, hides on images/asset tabs and collapses to one line naming the machine', async ({ page }) => {
  await fakeApi(page)
  await page.goto('/')
  const card = page.getByTestId('machine-card')
  await expect(card).toBeVisible()
  const tabsBox = await page.getByTestId('demo-tabs').boundingBox()
  const cardBox = await card.boundingBox()
  expect(cardBox!.y).toBeGreaterThan(tabsBox!.y)
  for (const tab of ['images', 'network', 'asset']) { await page.getByTestId(`tab-${tab}`).click(); await expect(card).toBeHidden() }
  for (const tab of ['burnin', 'kvm', 'configdrive', 'flow']) { await page.getByTestId(`tab-${tab}`).click(); await expect(card).toBeVisible() }
  await expect(page.getByTestId('machine-details')).toBeVisible()
  await expect(page.getByTestId('machine-compact-status')).toHaveCount(0)
  const toggle = page.getByTestId('machine-card-toggle')
  await expect(toggle).toHaveText('收合')
  await toggle.click()
  await expect(page.getByTestId('machine-details')).toBeHidden()
  await expect(toggle).toHaveText('展開')
  const compact = page.getByTestId('machine-compact-status')
  await expect(compact).toBeVisible()
  await expect(compact).toContainText('佈建狀態')
  const fullHeight = cardBox!.height
  const collapsedHeight = (await card.boundingBox())!.height
  expect(collapsedHeight).toBeLessThan(fullHeight / 2)
  await page.reload()
  await expect(page.getByTestId('machine-details')).toBeHidden()
  await expect(page.getByTestId('machine-card-toggle')).toHaveText('展開')
  await page.getByTestId('machine-card-toggle').click()
  await expect(page.getByTestId('machine-details')).toBeVisible()
})
