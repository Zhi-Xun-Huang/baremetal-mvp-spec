import { test, expect, type Page, type Route } from '@playwright/test'
import type { BatchAutoDeployPlan, BatchAutoDeployRequest, BatchAutoDeployStatus, DemoState, OsImage } from '../../contracts/demo-api'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const routeBase = 'batch/auto-deploy/'
const chainId = '00000000-0000-4000-8000-000000000010'
const planId = '00000000-0000-4000-8000-000000000011'
const key = 'aidc_active_auto_deploy_chain'
const image: OsImage = {
  id:'00000000-0000-4000-8000-000000000012', name:'Synthetic Rocky', distro:'Rocky', variant:'OS', architecture:'x86_64',
  sha512:'a'.repeat(128), virtualSizeBytes:4*1024**3, minDiskGiB:10,
  approvalSource:'Synthetic allowlist', architectureSource:'Synthetic catalog', raidImageReady:true,
}
const template = '#cloud-config\n'
const nodeId = (i:number) => '00000000-0000-4000-8000-00000000000' + i
const ipFor = (i:number) => '10.89.7.' + (11+i)
const stamp = () => new Date().toISOString()
const noHan = /\p{Script=Han}/u

function state({ enabled=true, ip=true }={}): DemoState {
  const assets = [0,1].map(i => {
    const machine: DemoState['machine'] = {
      id:nodeId(i), name:'Synthetic node '+i, vendor:'Synthetic', model:'Fixture', serial:'SYN-'+i,
      managementIp:'192.0.2.'+(20+i), deploymentIp:ipFor(i), mac:'02:00:00:00:00:0'+i, bmcUrl:'',
      cpu:'Synthetic CPU', cpuThreads:8, memoryGiB:32, gpus:[],
      disks:(i===1?[0,1,2]:[0,1]).map(j=>({model:'Synthetic NVMe '+j,serial:i+'-DISK-'+j,wwn:'synthetic-'+i+'-'+j,sizeBytes:1e12,role:''})),
      provisionState:'manageable', powerState:'power off', lastError:null, raidInterface:'agent',
      disablePowerOff:false, enrolled:true, metadata:{customer:'',site:'',rack:'',owner:'',notes:''},
    }
    return { machine, readOnly:false, note:'' }
  })
  return {
    fleetEnabled:true, machine:assets[0]!.machine, assets,
    connection:{connected:true,checkedAt:stamp(),error:null,historical:false},
    capabilities:{hardwareEnabled:true,storageMode:'direct',raidEnabled:true,raidReason:'',
      batchDeploy:true,batchDispatch:true,batchAutoDeploy:enabled,batchIp:ip},
    stages:[],jobs:[],evidence:[],quarantine:false,updatedAt:stamp(),
    catalog:{images:[image],checkedAt:stamp(),error:null,notice:''},
  }
}

type Call = { path:string; method:string; body:unknown }
type Handler = (route:Route, call:Call) => Promise<void>
const json = (value:unknown):Handler => route=>route.fulfill({json:value})

function rows(input:BatchAutoDeployRequest, reject?:string) {
  return input.members.map(m=>({nodeUuid:m.nodeUuid,eligible:m.nodeUuid!==reject,mode:'first',restoreAvailable:false,
    reasons:m.nodeUuid===reject?[{code:'AUTO_DISKS_NOT_APPROVED',message:'請先核定這台機器的磁碟'}]:[],
    warnings:[],provisionState:m.nodeUuid===nodeId(1)?'available':'manageable',powerState:'power off',diskCount:m.nodeUuid===nodeId(1)?3:2,
    prepareRequired:m.nodeUuid===nodeId(1),
    originalIp:ipFor(m.nodeUuid===nodeId(0)?0:1),expectedIp:m.ip ?? ipFor(m.nodeUuid===nodeId(0)?0:1),
    releaseNetwork:Boolean(m.ip)}))
}

function plan(input:BatchAutoDeployRequest):BatchAutoDeployPlan {
  return {
    id:planId,action:'batch_auto_deploy',digest:'b'.repeat(64),createdBy:'synthetic',
    createdAt:stamp(),expiresAt:new Date(Date.now()+120_000).toISOString(),confirmation:'AUTO-DEPLOY '+input.members.length,
    ipaHash:'ipa',concurrency:input.concurrency ?? 1,imageId:input.imageId,templateHash:'template',
    releaseNetworkRequired:input.members.some(m=>Boolean(m.ip)),
    members:input.members.map((m,i)=>{
      const index=m.nodeUuid===nodeId(0)?0:1
      const machine=state().assets[index]!.machine
      return {...m,nodeName:machine.name,cycleNumber:1,identityHash:'identity',registrationRevision:null,
        initialProvisionState:index===1?'available':'manageable',initialPowerState:'power off',prepareRequired:index===1,
        originalIp:ipFor(index),expectedIp:m.ip ?? ipFor(index),releaseNetwork:Boolean(m.ip),ipNetworkHash:m.ip?'network':null,
        hostname:m.hostname ?? 'rack-'+String((input.namingRule?.startIndex ?? 1)+i).padStart(2,'0'),mac:machine.mac,
        disks:machine.disks.map(d=>({wwn:d.wwn,serial:d.serial,model:d.model,transport:'nvme',size_bytes:d.sizeBytes})),
        image,imageHash:'image',configDriveSha256:'drive'}
    }),
  }
}

const stepIds = ['prepare','inspect','erase','reinspect','ip','ready','deploy'] as const
function progress(phase:BatchAutoDeployStatus['phase']='running'):BatchAutoDeployStatus {
  const terminal = phase==='completed' || phase==='partial'
  const stopped = phase==='stopped'
  const statuses = ['skipped','completed','completed','skipped','skipped',stopped?'needs_reconciliation':terminal?'completed':'dispatching',
    terminal?'completed':undefined] as const
  return {chainId,planId,phase,reason:stopped?'AUTO_RECONCILIATION_REQUIRED':null,
    message:stopped?'本段有結果待核對，已停止後續步驟':null,
    deadline:stamp(),stageDeadline:stamp(),
    steps:stepIds.flatMap((stage,i)=>statuses[i]?[{stage,status:statuses[i]!,batchId:null,batch:null}]:[]),
    members:[{nodeUuid:nodeId(0),hostname:'rack-01',expectedIp:ipFor(0),stage:terminal?'deploy':'ready',
      status:terminal?'succeeded':stopped?'unknown':'running',exclusion:null,prepareStatus:'skipped'},
    {nodeUuid:nodeId(1),hostname:'rack-02',expectedIp:ipFor(1),stage:'erase',status:'excluded',
      exclusion:{nodeUuid:nodeId(1),stage:'erase',code:'AUTO_DISKS_MISMATCH',message:'本次盤點與核定的磁碟 WWN、序號或顆數不符'}}]}
}

async function open(page:Page, options:{enabled?:boolean;ip?:boolean;phase?:BatchAutoDeployStatus['phase'];missing?:boolean}={},
                    handlers:Record<string,Handler>={}) {
  const initial=state(options), calls:Call[]=[]
  let phase=options.phase ?? 'running'
  let missing=options.missing ?? false
  if (options.phase || options.missing) await page.addInitScript(({key,id})=>{
    if (!sessionStorage.getItem('synthetic-chain-seeded')) {
      sessionStorage.setItem(key,id)
      sessionStorage.setItem('synthetic-chain-seeded','true')
    }
  },{key,id:chainId})
  await page.context().routeWebSocket('**/*',socket=>socket.close())
  await page.context().route('**/*',async route=>{
    const request=route.request(), url=new URL(request.url())
    if(url.origin!==activeOrigin() || url.pathname.startsWith('/api/'))return route.abort()
    if(!url.pathname.startsWith('/demo-api/'))return route.continue()
    const path=url.pathname.slice('/demo-api/'.length)
    const call={path,method:request.method(),body:request.postDataJSON()}
    calls.push(call)
    if(handlers[path])return handlers[path]!(route,call)
    if(path==='bootstrap')return route.fulfill({json:{csrf:'SYN-CSRF',state:initial}})
    if(path==='state'||path==='images')return route.fulfill({json:initial})
    if(path==='batch-deploy/batches')return route.fulfill({json:{batches:[],defaultTemplate:template}})
    if(path===routeBase+'preflight')return route.fulfill({json:{eligible:true,nodes:rows(call.body as BatchAutoDeployRequest)}})
    if(path===routeBase+'plans')return route.fulfill({json:{eligible:true,nodes:rows(call.body as BatchAutoDeployRequest),
      plan:plan(call.body as BatchAutoDeployRequest)}})
    if(path===routeBase+'execute')return route.fulfill({status:202,json:{chainId}})
    if(path===routeBase+chainId)return missing
      ? route.fulfill({status:404,json:{error:'找不到指定全自動批次'}}) : route.fulfill({json:progress(phase)})
    if(path===routeBase+chainId+'/cancel'){
      phase='cancelled'
      return route.fulfill({json:progress(phase)})
    }
    return route.fulfill({status:404,json:{error:'Unexpected synthetic route'}})
  })
  await page.goto('/')
  await expect(page.getByTestId('tab-flow')).toBeVisible()
  return {at:(suffix:string)=>calls.filter(c=>c.path===routeBase+suffix), gone:()=>{missing=true}}
}

const by = (p:Page,suffix:string) => p.getByTestId('batch-auto-deploy-'+suffix)
const field = (p:Page,suffix:string) => by(p,suffix).and(p.locator('input,textarea'))
async function choose(page:Page,suffix:string,option:string|RegExp) {
  await by(page,suffix).click()
  await page.getByRole('option',{name:option,exact:typeof option==='string'}).click()
}
async function configure(page:Page,{english=false,raid=false}={}) {
  await page.getByTestId('flow-run-all').click()
  await choose(page,'image-select',/Synthetic Rocky/)
  await by(page,'select-all').click()
  for(const i of [0,1]){
    const useRaid=raid && i===1
    await choose(page,'mode-'+nodeId(i),useRaid ? '建立 OS RAID1' : english ? /direct/i : '單碟部署（direct）')
    await choose(page,'target-'+nodeId(i),new RegExp(i+'-DISK-0'))
    if(useRaid){
      await page.getByRole('option',{name:/1-DISK-1/}).click()
      await page.getByText('RAID1 成員：',{exact:true}).click()
    }
  }
  await field(page,'naming-prefix').fill('rack-')
}
async function freeze(page:Page) {
  await by(page,'preflight-btn').click()
  await expect(by(page,'preflight')).toBeVisible()
  await by(page,'plan-create').click()
  await expect(by(page,'review')).toBeVisible()
}
async function consent(page:Page) {
  await by(page,'confirm-window').click()
  await by(page,'confirm-overwrite').click()
}
const expectedRequest:BatchAutoDeployRequest = {imageId:image.id,template,concurrency:2,namingRule:{prefix:'rack-',startIndex:1,padWidth:2},
  members:[0,1].map(i=>({nodeUuid:nodeId(i),storageMode:'direct',storageTarget:{kind:'disk',memberWwns:['synthetic-'+i+'-0']}}))}
const expectedConfirm={planId,digest:'b'.repeat(64),confirmation:'AUTO-DEPLOY 2',exclusiveWindow:true,overwriteDisks:true,
  idempotencyKey:expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)}

test('feature off hides the entry and never requests auto deploy',async ({page})=>{
  const api=await open(page,{enabled:false})
  await expect(page.getByTestId('flow-run-all')).toHaveCount(0)
  for(const endpoint of ['preflight','plans','execute'])expect(api.at(endpoint)).toHaveLength(0)
})

test('three-step direct and RAID1 plan freezes visible details and submits exact consent',async ({page})=>{
  const api=await open(page)
  await configure(page,{raid:true})
  await freeze(page)
  const input=structuredClone(expectedRequest)
  input.members[1]={nodeUuid:nodeId(1),storageMode:'raid1',storageTarget:{kind:'raid',memberWwns:['synthetic-1-0','synthetic-1-1']}}
  for(const path of ['preflight','plans'])expect(api.at(path)).toEqual([{method:'POST',path:routeBase+path,body:input}])
  for(const i of [0,1]){
    const member=by(page,'plan-member-'+nodeId(i))
    for(const expected of ['Synthetic NVMe 0',i+'-DISK-0',i+'-DISK-1',i===0?'單碟部署':'OS RAID1','Synthetic Rocky','rack-0'+(i+1),ipFor(i)])
      await expect(member).toContainText(expected)
    await expect(member).toContainText(i===0?'已是 manageable':'會先轉回 manageable')
  }
  const submit=by(page,'confirm-submit')
  await expect(by(page,'confirm-release')).toHaveCount(0)
  await expect(submit).toBeDisabled()
  await by(page,'confirm-overwrite').click()
  await expect(submit).toBeDisabled()
  await by(page,'confirm-overwrite').click()
  await by(page,'confirm-window').click()
  await expect(submit).toBeDisabled()
  await by(page,'confirm-overwrite').click()
  await submit.click()
  await expect(by(page,'chain')).toBeVisible()
  expect(api.at('execute')).toEqual([{method:'POST',path:routeBase+'execute',body:expectedConfirm}])
})

test('RAID1 member picker lists individual disks, requires two and clears on mode change',async ({page})=>{
  const api=await open(page)
  await configure(page)
  const mode='mode-'+nodeId(1), target='target-'+nodeId(1)
  const preflight=by(page,'preflight-btn')
  const option=(index:number)=>page.getByRole('option',{name:new RegExp('1-DISK-'+index)})
  const label=page.getByText('RAID1 成員：',{exact:true})
  await choose(page,mode,'建立 OS RAID1')
  await by(page,target).click()
  const options=page.getByRole('option')
  const disks=state().assets[1]!.machine.disks
  await expect(options).toHaveCount(disks.length)
  for(const [i,disk] of disks.entries()){
    await expect(options.nth(i)).toContainText(disk.serial)
    await expect(options.nth(i)).not.toContainText(' + ')
  }
  await option(1).click()
  await expect(preflight).toBeDisabled()
  await expect(page.getByText('請選擇 RAID1 成員磁碟',{exact:true})).toBeVisible()
  expect(api.at('preflight')).toHaveLength(0)
  await option(0).click()
  await expect(option(2)).toBeDisabled()
  await label.click()
  await expect(preflight).toBeEnabled()

  await choose(page,mode,'單碟部署（direct）')
  await choose(page,mode,'建立 OS RAID1')
  await expect(by(page,target)).toContainText('選擇兩顆實體磁碟')
  await expect(preflight).toBeDisabled()
  await by(page,target).click()
  for(let i=0;i<disks.length;i++) await expect(option(i)).not.toHaveAttribute('aria-selected','true')
  await option(1).click()
  await option(0).click()
  await label.click()

  await freeze(page)
  const expected={...expectedRequest,members:[expectedRequest.members[0],{
    nodeUuid:nodeId(1),storageMode:'raid1',storageTarget:{kind:'raid',memberWwns:['synthetic-1-0','synthetic-1-1']},
  }]}
  for(const path of ['preflight','plans'])expect(api.at(path)).toEqual([{method:'POST',path:routeBase+path,body:expected}])
})

test('preflight blocks ineligible row until unchecked and explicitly rechecked',async ({page})=>{
  const api=await open(page,{},{
    [routeBase+'preflight']:(route,call)=>{
      const nodes=rows(call.body as BatchAutoDeployRequest,nodeId(1))
      return route.fulfill({json:{eligible:nodes.every(n=>n.eligible),nodes}})
    },
  })
  await configure(page)
  await by(page,'preflight-btn').click()
  await expect(by(page,'preflight-reasons-'+nodeId(1))).toContainText('AUTO_DISKS_NOT_APPROVED')
  const create=by(page,'plan-create')
  await expect(create).toBeDisabled()
  await by(page,'preflight-node-'+nodeId(1)).locator('label.el-checkbox').click()
  await expect(create).toBeDisabled()
  await by(page,'recheck').click()
  await expect(create).toBeEnabled()
  expect(api.at('preflight').at(-1)?.body).toEqual({...expectedRequest,members:[expectedRequest.members[0]]})
  await create.click()
  await expect(by(page,'plan-member-'+nodeId(0))).toBeVisible()
  await expect(by(page,'plan-member-'+nodeId(1))).toHaveCount(0)
})

test('mandatory IP section auto-increments, keeps a manual override, and requires release consent',async ({page})=>{
  const api=await open(page)
  await configure(page)
  await expect(by(page,'with-ip')).toHaveCount(0)
  await field(page,'ip-start').fill('10.89.7.50')
  const first=field(page,'ip-value-'+nodeId(0)), second=field(page,'ip-value-'+nodeId(1))
  await expect(first).toHaveValue('10.89.7.50')
  await expect(second).toHaveValue('10.89.7.51')
  await second.fill('10.89.7.77')
  await field(page,'ip-start').fill('10.89.7.60')
  await expect(second).toHaveValue('10.89.7.77')
  await expect(first).toHaveValue('10.89.7.60')
  await first.fill(ipFor(0))
  await expect(by(page,'ip-row-'+nodeId(0))).toContainText('沿用原 IP')
  await freeze(page)
  const request=structuredClone(expectedRequest)
  request.members[1]!.ip='10.89.7.77'
  for(const path of ['preflight','plans'])expect(api.at(path)[0]?.body).toEqual(request)
  await consent(page)
  await expect(by(page,'confirm-submit')).toBeDisabled()
  await by(page,'confirm-release').click()
  await by(page,'confirm-submit').click()
  await expect(by(page,'chain')).toBeVisible()
  expect(api.at('execute')[0]?.body).toEqual({...expectedConfirm,releaseNetwork:true})
})

test('batchIp off renders section 2 read-only, hides editable IP controls, and omits the field',async ({page})=>{
  const api=await open(page,{ip:false})
  await configure(page)
  await expect(by(page,'with-ip')).toHaveCount(0)
  await expect(by(page,'ip-section')).toBeVisible()
  await expect(by(page,'ip-disabled-note')).toContainText('部署 IP 修改功能未啟用，將沿用目前 IP')
  await expect(by(page,'ip-row-'+nodeId(0))).toContainText(ipFor(0))
  await expect(by(page,'ip-row-'+nodeId(1))).toContainText(ipFor(1))
  await expect(by(page,'ip-start')).toHaveCount(0)
  await expect(by(page,'ip-value-'+nodeId(0))).toHaveCount(0)
  await freeze(page)
  expect(api.at('plans')[0]?.body).toEqual(expectedRequest)
})

test('plan locks submit after 120 seconds without any execute request',async ({page})=>{
  await page.clock.install()
  const api=await open(page)
  await configure(page)
  await freeze(page)
  await expect(by(page,'countdown')).toContainText(/1[12]\d/)
  await consent(page)
  await expect(by(page,'confirm-submit')).toBeEnabled()
  await page.clock.fastForward(120_100)
  await expect(by(page,'expired-alert')).toBeVisible()
  await expect(by(page,'confirm-submit')).toBeDisabled()
  expect(api.at('execute')).toHaveLength(0)
})

for(const [phase,label] of Object.entries({running:'執行中',completed:'已全數完成',partial:'部分完成',stopped:'已停止',cancelled:'已取消'}) as Array<[BatchAutoDeployStatus['phase'],string]>){
  test('progress displays '+phase,async ({page})=>{
    await open(page,{phase})
    await expect(by(page,'phase')).toHaveText(label)
    const cards=by(page,'steps').locator('[data-testid^="batch-auto-deploy-step-"]')
    await expect(cards).toHaveCount(7)
    expect(await cards.evaluateAll(elements=>elements.map(el=>el.getAttribute('data-testid'))))
      .toEqual(stepIds.map(stage=>'batch-auto-deploy-step-'+stage))
    await expect(by(page,'step-prepare')).toContainText('回收至可管理')
    await expect(by(page,'step-prepare')).not.toContainText(/第 \d+ 步：/)
    const statuses=['已略過','已完成','已完成','已略過','已略過',phase==='stopped'?'待核對或收尾':phase==='completed'||phase==='partial'?'已完成':'派發中',
      phase==='completed'||phase==='partial'?'已完成':'尚未開始']
    for(const [i,stage] of stepIds.entries())await expect(by(page,'step-'+stage)).toContainText(statuses[i]!)
    await expect(by(page,'member-'+nodeId(0))).toContainText(phase==='completed'||phase==='partial'?'部署':'網路準備')
    await expect(by(page,'member-'+nodeId(0))).toContainText('回收至可管理已略過')
    await expect(by(page,'member-exclusion-'+nodeId(1))).toContainText('[擦除]')
    await expect(by(page,'member-exclusion-'+nodeId(1))).toContainText('AUTO_DISKS_MISMATCH')
    if(phase==='stopped')await expect(by(page,'stopped-alert')).toContainText('已停止後續步驟')
    if(phase==='completed'||phase==='partial')await expect(by(page,'acceptance-notice')).toBeVisible()
    if(phase!=='running')await expect(by(page,'cancel')).toHaveCount(0)
  })
}

test('cancellation requires a second confirmation',async ({page})=>{
  const api=await open(page,{phase:'running'})
  const prompt=page.getByRole('dialog',{name:'取消全自動批次部署'})
  await by(page,'cancel').click()
  await expect(prompt).toBeVisible()
  await prompt.getByRole('button',{name:'返回'}).click()
  await expect(prompt).toBeHidden()
  expect(api.at(chainId+'/cancel')).toEqual([])
  await by(page,'cancel').click()
  await prompt.getByRole('button',{name:'確定取消'}).click()
  await expect(by(page,'phase')).toHaveText('已取消')
  expect(api.at(chainId+'/cancel')).toEqual([{path:routeBase+chainId+'/cancel',method:'POST',body:{}}])
})

test('submitted chain survives reload and a 404 clears the saved chain',async ({page})=>{
  const api=await open(page)
  await configure(page)
  await freeze(page)
  await consent(page)
  await by(page,'confirm-submit').click()
  await expect(by(page,'chain')).toBeVisible()
  expect(await page.evaluate(key=>sessionStorage.getItem(key),key)).toBe(chainId)
  await page.reload()
  await expect(by(page,'chain')).toBeVisible()
  expect(api.at('execute')).toHaveLength(1)
  api.gone()
  await page.reload()
  await expect.poll(()=>page.evaluate(key=>sessionStorage.getItem(key),key)).toBeNull()
  await expect(by(page,'chain')).toHaveCount(0)
})

test('execution error displays the business reason',async ({page})=>{
  const api=await open(page,{},{
    [routeBase+'execute']:route=>route.fulfill({status:409,json:{code:'BATCH_PLAN_DRIFT',error:'全自動部署基準已變更，請重新準備'}}),
  })
  await configure(page)
  await freeze(page)
  await consent(page)
  await by(page,'confirm-submit').click()
  await expect(by(page,'dialog-error')).toContainText('全自動部署基準已變更，請重新準備')
  await expect(by(page,'review')).toBeVisible()
  expect(api.at('execute')).toHaveLength(1)
})

async function fits390(page:Page,suffix:string) {
  await expect(by(page,suffix)).toBeVisible()
  await expect.poll(()=>by(page,suffix).evaluate(el=>{
    const box=el.getBoundingClientRect()
    return Math.max(document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth,
      box.right-innerWidth,-box.left)
  })).toBeLessThanOrEqual(1)
}

test('English dark 390px shows all three steps and progress without untranslated Chinese or overflow',async ({page})=>{
  await page.setViewportSize({width:390,height:844})
  await open(page)
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark')
  await configure(page,{english:true})
  await field(page,'ip-start').fill('10.89.7.60')
  for(const step of ['step-select','preflight','review']){
    await expect(by(page,step)).toBeVisible()
    await expect(by(page,'dialog')).not.toContainText(noHan)
    await fits390(page,'dialog')
    if(step==='step-select')await by(page,'preflight-btn').click()
    if(step==='preflight')await by(page,'plan-create').click()
  }
  await expect(by(page,'plan-member-'+nodeId(0))).toContainText('Already manageable')
  await expect(by(page,'plan-member-'+nodeId(1))).toContainText('Will return to manageable first')
  await consent(page)
  await by(page,'confirm-release').click()
  await by(page,'confirm-submit').click()
  await expect(by(page,'chain')).not.toContainText(noHan)
  await expect(by(page,'step-prepare')).toContainText('Return to Manageable')
  await expect(by(page,'step-prepare')).not.toContainText(/Step \d+:/)
  await fits390(page,'chain')
})

/* ---------- T195 Q2: apply one storage mode to the whole batch ---------- */

test('T195 Q2 apply-to-batch: direct fills selected machines; raid1 only raid-capable and never picks members',async ({page})=>{
  const api=await open(page)
  await page.getByTestId('flow-run-all').click()
  await choose(page,'image-select',/Synthetic Rocky/)
  await by(page,'select-all').click()

  // No default mode (invariant preserved): both machines show the placeholder.
  await expect(by(page,'mode-'+nodeId(0))).toContainText('請選擇儲存方式')

  // Direct: fills every selected machine and clears any target/members.
  await by(page,'apply-mode-direct').click()
  for(const i of [0,1]) await expect(by(page,'mode-'+nodeId(i))).toContainText('單碟部署（direct）')
  // Multi-disk machines keep explicit target choice (no auto-fill invariant).
  await expect(by(page,'target-'+nodeId(0))).toContainText('請明確選擇 OS 目標碟')

  // Pick a partial RAID on node 1 first so the later raid1 apply proves clearing.
  await choose(page,'mode-'+nodeId(1),'建立 OS RAID1')
  await choose(page,'target-'+nodeId(1),new RegExp('1-DISK-1'))

  // RAID1: every machine with >=2 candidate disks flips to raid1 (both here);
  // NO members auto-picked — pickers show the placeholder, preflight blocked.
  await by(page,'apply-mode-raid1').click()
  for(const i of [0,1]){
    await expect(by(page,'mode-'+nodeId(i))).toContainText('建立 OS RAID1')
    await expect(by(page,'target-'+nodeId(i))).toContainText('選擇兩顆實體磁碟')
  }
  await expect(by(page,'preflight-btn')).toBeDisabled()

  // Direct apply again clears both modes back to direct; targets stay explicit.
  await by(page,'apply-mode-direct').click()
  for(const i of [0,1]) await expect(by(page,'mode-'+nodeId(i))).toContainText('單碟部署（direct）')
  expect(api.at('plans')).toHaveLength(0)

  // Operator flow still completes with the exact payload (explicit targets + naming).
  await choose(page,'target-'+nodeId(0),new RegExp('0-DISK-0'))
  await choose(page,'target-'+nodeId(1),new RegExp('1-DISK-0'))
  await field(page,'naming-prefix').fill('rack-')
  await freeze(page)
  const plans=api.at('plans')
  expect(plans).toHaveLength(1)
  expect(plans[0]!.body).toEqual({imageId:image.id,template,concurrency:2,namingRule:{prefix:'rack-',startIndex:1,padWidth:2},
    members:[0,1].map(i=>({nodeUuid:nodeId(i),storageMode:'direct',storageTarget:{kind:'disk',memberWwns:['synthetic-'+i+'-0']}}))})
})

/* ---------- T207: mandatory IP section (5 sections), validation, and exact payload ---------- */

test('T207 dialog renders 5 sections in order, places IP/subnet only in section 2, and enforces mandatory IP validation',async ({page})=>{
  const primarySubnet = {
    id:'sub-primary', name:'primary-net', cidr:'10.89.7.0/24', netmask:'255.255.255.0',
    gatewayIp:'10.89.7.1', dnsNameservers:['10.89.7.2'],
    allocationPools:[{start:'10.89.7.10',end:'10.89.7.100'}],
    usage:{poolSize:91,used:2,free:89}, machineCount:2, portCount:2, isPrimary:true, deletable:false, deleteBlockReason:null,
  }
  const secondarySubnet = {
    id:'sub-secondary', name:'secondary-net', cidr:'10.20.30.0/24', netmask:'255.255.255.0',
    gatewayIp:'10.20.30.1', dnsNameservers:['10.20.30.2'],
    allocationPools:[{start:'10.20.30.10',end:'10.20.30.50'}],
    usage:{poolSize:41,used:0,free:41}, machineCount:0, portCount:0, isPrimary:false, deletable:true, deleteBlockReason:null,
  }
  const api=await open(page,{},{
    'network/deploy-subnet':json({primarySubnetId:primarySubnet.id,subnets:[primarySubnet,secondarySubnet]}),
  })
  await configure(page)

  // No with-ip switch; all 5 numbered sections appear in exact order.
  await expect(by(page,'with-ip')).toHaveCount(0)
  const heads = await by(page,'step-select').locator('.confirm-subhead').allInnerTexts()
  const numbered = heads.filter(t => /^\d+\./.test(t.trim()))
  expect(numbered.map(t => t.trim())).toEqual([
    '1. 選擇共用核准映像',
    '2. 設定部署 IP（必做）',
    '3. 主機命名方式（擇一）',
    '4. 勾選機器與每台儲存模式（已選 2 / 2 台）',
    '5. 共用 ConfigDrive 範本（user_data / #cloud-config）',
  ])

  // Subnet & IP inputs live ONLY inside section 2, NOT inside section 4 machine cards.
  const ipSection = by(page,'ip-section')
  for (const i of [0,1]) {
    await expect(ipSection.getByTestId('batch-auto-deploy-ip-row-'+nodeId(i))).toBeVisible()
    await expect(ipSection.getByTestId('batch-auto-deploy-subnet-'+nodeId(i))).toBeVisible()
    await expect(ipSection.getByTestId('batch-auto-deploy-ip-value-'+nodeId(i))).toHaveValue(ipFor(i))
    const nodeCard = by(page,'node-'+nodeId(i))
    await expect(nodeCard.getByTestId('batch-auto-deploy-subnet-'+nodeId(i))).toHaveCount(0)
    await expect(nodeCard.getByTestId('batch-auto-deploy-ip-value-'+nodeId(i))).toHaveCount(0)
  }

  // Clearing a selected machine's IP disables preflight and displays the reason.
  const preflightBtn = by(page,'preflight-btn')
  await expect(preflightBtn).toBeEnabled()
  const ip0 = field(page,'ip-value-'+nodeId(0))
  await ip0.fill('')
  await expect(preflightBtn).toBeDisabled()
  await expect(by(page,'ip-error-'+nodeId(0))).toContainText('請填寫部署 IP')

  // Public IPv4 is rejected; duplicate IP is rejected; IP outside selected subnet CIDR is rejected.
  await ip0.fill('8.8.8.8')
  await expect(preflightBtn).toBeDisabled()
  await expect(by(page,'ip-error-'+nodeId(0))).toContainText('請輸入私有 IPv4 位址')

  await ip0.fill(ipFor(1))
  await expect(preflightBtn).toBeDisabled()
  await expect(by(page,'ip-error-'+nodeId(0))).toContainText('批次內重複 IP')

  await ip0.fill('10.99.99.99')
  await expect(preflightBtn).toBeDisabled()
  await expect(by(page,'ip-error-'+nodeId(0))).toContainText('不在所選部署子網 CIDR 內')

  // Restoring via "沿用原 IP" re-enables preflight and keeps original IP omitted from payload.
  await by(page,'ip-keep-'+nodeId(0)).click()
  await expect(ip0).toHaveValue(ipFor(0))
  await expect(preflightBtn).toBeEnabled()

  // Unchecking all machines shows the section-4 prompt inside section 2.
  await by(page,'select-all').click()
  await expect(by(page,'ip-empty')).toContainText('請先在第 4 段勾選機器')
  await by(page,'select-all').click()
  await expect(by(page,'ip-row-'+nodeId(0))).toBeVisible()

  // Keeping all original IPs sends NO ip or subnetId on any member.
  await by(page,'preflight-btn').click()
  await expect(by(page,'preflight')).toBeVisible()
  expect(api.at('preflight')[0]?.body).toEqual(expectedRequest)

  // Go back and change only node 1's IP to secondary subnet: ONLY node 1 carries ip + subnetId.
  await by(page,'back-select').click()
  await field(page,'ip-value-'+nodeId(1)).fill('10.20.30.25')
  await by(page,'preflight-btn').click()
  await expect(by(page,'preflight')).toBeVisible()
  const lastBody = api.at('preflight').at(-1)?.body as BatchAutoDeployRequest
  expect(lastBody.members[0]).not.toHaveProperty('ip')
  expect(lastBody.members[0]).not.toHaveProperty('subnetId')
  expect(lastBody.members[1]).toMatchObject({ ip:'10.20.30.25', subnetId:secondarySubnet.id })
})
