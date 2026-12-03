import { createHash, randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import type { BatchConfigDriveTemplate, DemoState } from '../../contracts/demo-api'

test.use({ serviceWorkers:'block', trace:'off', screenshot:'off', video:'off' })
test.afterEach(async ({page})=>{if (!page.isClosed()) await page.goto('about:blank')})

const apiPath='/demo-api/batch-deploy/templates'
const systemText='#cloud-config\n# SYN-system\n'
const stamp='2026-01-02T00:00:00Z'
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const record=(name:string,text:string):BatchConfigDriveTemplate=>({id:randomUUID(),name,text,sha256:hash(text),createdAt:stamp,updatedAt:stamp})
const summary=({text,...row}:BatchConfigDriveTemplate)=>row

function state():DemoState {
  const machine:DemoState['machine']={id:randomUUID(),name:'Synthetic node 1',vendor:'SYN',model:'SYN',serial:'SYN-1',
    managementIp:'192.0.2.10',deploymentIp:'10.89.7.20',mac:'02:00:00:00:00:01',bmcUrl:'',cpu:'SYN',cpuThreads:8,
    memoryGiB:32,gpus:[],disks:[],provisionState:'manageable',powerState:'power off',lastError:null,raidInterface:'agent',
    disablePowerOff:false,enrolled:true,metadata:{customer:'',site:'',rack:'',owner:'',notes:''}}
  const machine2:DemoState['machine']={...machine,id:randomUUID(),name:'Synthetic node 2',serial:'SYN-2',managementIp:'192.0.2.11',deploymentIp:'10.89.7.21',mac:'02:00:00:00:00:02'}
  return {machine,fleetEnabled:true,connection:{connected:true,checkedAt:stamp,error:null,historical:false},
    capabilities:{hardwareEnabled:true,batchDeploy:true,batchDispatch:true,batchAutoDeploy:true,storageMode:'direct',raidEnabled:true,raidReason:''},
    stages:[{id:'deploy',title:'部署作業系統',buttonLabel:'部署作業系統',description:'部署作業系統',reason:'',destructive:true,enabled:true,status:'ready'}],jobs:[],evidence:[],quarantine:false,updatedAt:stamp,
    assets:[{machine,readOnly:false,note:''},{machine:machine2,readOnly:false,note:''}],
    catalog:{images:[],checkedAt:stamp,error:'Synthetic catalog',notice:''}}
}

async function open(page:Page, baseURL:string, mode:'auto'|'manual', rows:BatchConfigDriveTemplate[]=[], lastUsedId:string|null=null, englishDark=false) {
  const initial=state(), requests:string[]=[]
  const origin=new URL(baseURL).origin
  await page.context().routeWebSocket('**/*',socket=>socket.close())
  await page.context().route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url())
    if(url.origin!==origin || url.pathname.startsWith('/api/')) return route.abort()
    if(!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path=url.pathname
    const json=(value:unknown,status=200)=>route.fulfill({status,json:value})
    if(path==='/demo-api/bootstrap') return json({csrf:'SYN-CSRF',state:initial})
    if(path==='/demo-api/state'||path==='/demo-api/images') return json(initial)
    if(path==='/demo-api/batch-deploy/batches') return json({batches:[],defaultTemplate:systemText})
    requests.push(req.method()+' '+path)
    if(path===apiPath) {
      if(req.method()==='GET') return json({templates:rows.map(summary),lastUsedId})
      const {name,text}=req.postDataJSON()
      const saved=record(name,text)
      rows.push(saved)
      return json(summary(saved),201)
    }
    if(path.startsWith(apiPath+'/')) {
      const [id,action]=path.slice(apiPath.length+1).split('/')
      const row=rows.find(r=>r.id===id)
      if(!row) return json({error:'Synthetic template missing'},404)
      if(req.method()==='GET') return json(row)
      if(action==='delete') {
        rows.splice(rows.indexOf(row),1)
        if(lastUsedId===id) lastUsedId=null
        return json({deleted:true})
      }
      const input=req.postDataJSON()
      if(action==='rename') row.name=input.name
      if(action==='update') {
        if(input.expectedSha256!==row.sha256) return json({error:'Synthetic stale hash'},409)
        row.text=input.text
        row.sha256=hash(row.text)
      }
      return json(summary(row))
    }
    return json({error:'Unexpected synthetic route'},404)
  })
  await page.goto('/')
  if(englishDark) {
    await page.getByTestId('language-toggle').click()
    await page.getByTestId('theme-toggle').click()
  }
  if (mode === 'auto') {
    await page.getByTestId('flow-run-all').click()
  } else {
    await page.getByTestId('flow-mode-manual').click()
    await page.getByTestId('machine-targets-toggle').click()
    await page.getByTestId('machine-targets-all').click()
    await page.getByTestId('machine-targets-toggle').click()
    await page.getByTestId('phase-deploy').getByRole('button').click()
  }
  return {requests, input:page.getByTestId(mode==='auto'?'batch-auto-deploy-template':'batch-template').and(page.locator('textarea')),
    select:page.getByTestId('batch-template-select')}
}

async function choose(page:Page,name:string) {
  await page.getByTestId('batch-template-select').click()
  await page.getByRole('option',{name,exact:true}).click()
}

for(const mode of ['manual','auto'] as const) test(`${mode} opens with last-used text and marks only an unsaved edit`,async({page,baseURL})=>{
  const alpha=record('Alpha','#cloud-config\n# SYN-alpha\n'), beta=record('Beta','#cloud-config\n# SYN-beta\n')
  const sensitive=[alpha.text,beta.text,'SYN-edit']
  let leaked=false
  page.on('console',event=>{if(sensitive.some(value=>event.text().includes(value))) leaked=true})
  const {input,select,requests}=await open(page,baseURL!,mode,[alpha,beta],beta.id)
  await expect(select).toContainText('Beta')
  await expect.poll(async()=>hash(await input.inputValue())===beta.sha256).toBe(true)
  await choose(page,'Alpha')
  await expect.poll(async()=>hash(await input.inputValue())===alpha.sha256).toBe(true)
  await input.fill(alpha.text+'# SYN-edit\n')
  await expect(page.getByTestId('batch-template-modified')).toBeVisible()
  await choose(page,'系統預設範本')
  await expect.poll(async()=>hash(await input.inputValue())===hash(systemText)).toBe(true)
  await expect(page.getByTestId('batch-template-modified')).toHaveCount(0)
  expect(requests).toEqual(['GET '+apiPath,'GET '+apiPath+'/'+beta.id,'GET '+apiPath+'/'+alpha.id])
  expect(await page.evaluate(needles=>{
    const surfaces=[JSON.stringify(localStorage),JSON.stringify(sessionStorage),location.href]
    return surfaces.some(value=>needles.some(needle=>value.includes(needle)))
  },['SYN-alpha','SYN-beta','SYN-edit'])).toBe(false)
  expect(leaked).toBe(false)
})

test('system fallback and saved template create, cancel overwrite, update, rename, delete',async({page,baseURL})=>{
  const rows:BatchConfigDriveTemplate[]=[]
  const {input,select,requests}=await open(page,baseURL!,'manual',rows)
  await expect(select).toContainText('系統預設範本')
  await expect.poll(async()=>hash(await input.inputValue())===hash(systemText)).toBe(true)
  const message=page.locator('.el-message-box')
  const confirm=()=>message.getByRole('button',{name:'確認',exact:true}).click()
  const draft=systemText+'# SYN-save\n'
  await input.fill(draft)
  await page.getByRole('button',{name:'另存為範本…'}).click()
  await message.getByRole('textbox').fill('New profile')
  await confirm()
  await expect(select).toContainText('New profile')
  await expect(page.getByTestId('batch-template-modified')).toHaveCount(0)
  const newDraft=draft+'# SYN-update\n'
  await input.fill(newDraft)
  await page.getByRole('button',{name:'更新此範本'}).click()
  await message.getByRole('button',{name:'取消',exact:true}).click()
  await expect(page.getByTestId('batch-template-modified')).toBeVisible()
  await page.getByRole('button',{name:'更新此範本'}).click()
  await confirm()
  await expect(page.getByTestId('batch-template-modified')).toHaveCount(0)
  expect(rows[0]?.sha256).toBe(hash(newDraft))
  await page.getByRole('button',{name:'改名',exact:true}).click()
  await message.getByRole('textbox').fill('Renamed profile')
  await confirm()
  await expect(select).toContainText('Renamed profile')
  const id=rows[0]!.id
  await page.getByRole('button',{name:'刪除',exact:true}).click()
  await confirm()
  await expect(select).toContainText('系統預設範本')
  await expect.poll(async()=>hash(await input.inputValue())===hash(systemText)).toBe(true)
  expect(rows.length).toBe(0)
  expect(requests.filter(r=>r.startsWith('POST'))).toEqual(['POST '+apiPath,
    'POST '+apiPath+'/'+id+'/update','POST '+apiPath+'/'+id+'/rename','POST '+apiPath+'/'+id+'/delete'])
})

test('English dark 390px contains the picker, long names and confirmation prompt',async({page,baseURL})=>{
  await page.setViewportSize({width:390,height:844})
  const name='Long synthetic profile for multiple environments'
  const row=record(name,systemText)
  const {input,select}=await open(page,baseURL!,'auto',[row],row.id,true)
  await expect(select).toContainText(name)
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark')
  await input.fill(systemText+'# SYN-mobile\n')
  await expect(page.getByTestId('batch-template-modified')).toHaveText('Modified (unsaved)')
  const picker=page.locator('.template-picker:visible'), width=picker.evaluate(el=>el.scrollWidth-el.clientWidth)
  expect(await width).toBeLessThanOrEqual(1)
  await page.getByRole('button',{name:'Update this template'}).click()
  await expect(page.getByText('Overwrite the selected template with the current text?')).toBeVisible()
  const box=await page.locator('.el-message-box').boundingBox()
  expect(box?.width).toBeLessThanOrEqual(390)
})
