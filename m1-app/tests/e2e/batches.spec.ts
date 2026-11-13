import { test, expect, type Page } from '@playwright/test'
import type { BatchAssetList, BatchView, BatchInput, RecipeVersion } from '../../src/offline/types'
const api = '/offline-api/v1'
let seq = 0
const unique = () => Date.now() + '-' + (++seq)
async function post(page: Page, path: string, input: unknown, actor = 'operator', key = 'batch-browser-' + unique()) {
  const session = await (await page.request.get(api + '/session')).json()
  const response = await page.request.post(api + path, { data: input, headers: { origin: 'http://127.0.0.1:4183', 'x-offline-nonce': session.nonce, 'x-offline-actor': actor, 'idempotency-key': key } })
  expect(response.ok(), await response.text()).toBe(true)
  return response.json()
}
async function recipe(page: Page): Promise<RecipeVersion> {
  const data = await (await page.request.get(api + '/dashboard')).json()
  const templates = ['raid','configdrive','erase','acceptance'].map(kind => data.templates.find((t: { id: string; kind: string; state: string }) => t.kind === kind && t.state === 'published').id)
  const draft = await post(page, '/recipe-drafts', { name: '批次配方-' + unique(), description: '', choice: { image_id: 'sim-image-os', template_ids: templates, timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' } })
  return post(page, '/recipe-drafts/' + draft.id + '/publish', { digest: draft.digest, revision: draft.revision }, 'approver')
}
async function read(page: Page, id: string): Promise<BatchView> { return (await page.request.get(api + '/batches/' + id)).json() }
async function role(page: Page, actor: string) { await expect(page.getByTestId('batch-role')).toBeEnabled(); await page.getByTestId('batch-role').selectOption(actor) }
async function wave(page: Page) {
  await role(page, 'operator')
  if (await page.getByTestId('batch-prepare').isEnabled()) {
    await page.getByTestId('batch-prepare').click()
    await role(page, 'approver'); await expect(page.getByTestId('batch-approve-wave')).toBeEnabled(); await page.getByTestId('batch-approve-wave').click()
  }
  await role(page, 'operator'); await expect(page.getByTestId('batch-run')).toBeEnabled(); await page.getByTestId('batch-run').click()
  await expect(page.getByTestId('batch-role')).toBeEnabled(); await expect(page.getByTestId('batch-error')).toHaveCount(0)
}
async function fixture(page: Page, scenario = 'success', count = 2) {
  const version = await recipe(page), customer = '客戶-' + unique()
  await post(page, '/batch-assets', { customer, rack: 'A01', count })
  await post(page, '/batch-assets', { customer, rack: 'A02', count })
  const assets = ((await (await page.request.get(api + '/batch-assets')).json()) as BatchAssetList).items.filter(a => a.customer === customer)
  const canary_ids = ['A01', 'A02'].map(rack => assets.filter(a => a.rack === rack).sort((a,b) => a.node_id.localeCompare(b.node_id))[0]!.node_id)
  const input: BatchInput = { title: '兩櫃-' + unique(), customer, recipe_id: version.id, node_ids: assets.map(a => a.node_id), canary_ids, limits: { global: 2, per_rack: 1, per_domain: 1 }, scenario, ...(scenario === 'success' ? {} : { fault_node_id: canary_ids.slice().sort()[0] }) }
  const batch: BatchView = await post(page, '/batches', input)
  return { batch, input, version, assets, customer }
}
test('two racks share a pinned recipe, canaries complete before release, remaining nodes deliver and reload is read-only', async ({ page }) => {
  const version = await recipe(page), customer = 'UI客戶-' + unique()
  await page.goto('/batches'); await role(page, 'operator')
  for (const rack of ['A01', 'A02']) {
    await page.getByTestId('batch-register-customer').fill(customer)
    await page.getByTestId('batch-register-rack').fill(rack)
    await page.getByTestId('batch-register-count').fill('2')
    await page.getByTestId('batch-register-rack-submit').click(); await expect(page.getByTestId('batch-role')).toBeEnabled()
  }
  await page.getByTestId('batch-customer-filter').selectOption(customer)
  await page.getByTestId('batch-select-all').click()
  const assets = ((await (await page.request.get(api + '/batch-assets')).json()) as BatchAssetList).items.filter(a => a.customer === customer)
  for (const rack of ['A01','A02']) await page.getByTestId('batch-canary-' + assets.find(a => a.rack === rack)!.node_id).check()
  await page.getByTestId('batch-recipe').selectOption(version.id)
  const title = 'UI兩櫃-' + unique()
  await page.getByTestId('batch-title').fill(title)
  await page.getByTestId('batch-global-limit').fill('2'); await page.getByTestId('batch-rack-limit').fill('1')
  await expect(page.getByTestId('batch-create')).toBeEnabled(); await page.getByTestId('batch-create').click(); await role(page,'approver')
  const list = await (await page.request.get(api + '/batches')).json()
  const batch: BatchView = list.items.find((b: BatchView) => b.title === title)
  expect(batch.members).toHaveLength(4)
  await page.getByTestId('batch-approve').click(); await expect(page.getByTestId('batch-release')).toBeDisabled()
  await page.screenshot({ path: 'docs/evidence/batch-two-racks-approved.png', fullPage: true })
  for(let i=0;i<9;i++) await wave(page)
  const canary = await read(page,batch.id)
  expect(canary.members.filter(m=>m.canary).every(m=>m.deployment.accepted)).toBe(true)
  expect(canary.members.filter(m=>!m.canary).every(m=>m.deployment.completed_count===0)).toBe(true)
  await role(page,'approver'); await expect(page.getByTestId('batch-release')).toBeEnabled(); await page.getByTestId('batch-release').click()
  for(let i=0;i<9;i++) await wave(page)
  const delivered = await read(page,batch.id)
  expect(delivered.state).toBe('delivered'); expect(delivered.members.every(m=>m.deployment.accepted && m.deployment.recipe?.id===version.id)).toBe(true)
  await page.screenshot({ path: 'docs/evidence/batch-two-racks-delivered.png', fullPage: true })
  let writes=0; page.on('request',r=>{if(r.method()==='POST')writes++})
  await page.goto('/batches?batch='+batch.id); await expect(page.getByTestId('batch-members')).toBeVisible()
  await page.reload(); await expect(page.getByTestId('batch-members')).toBeVisible(); expect(writes).toBe(0)
})
test('failed canary pauses release, independent power recovery preserves failure and new acceptance resumes the batch', async ({ page }) => {
  const {batch,input}=await fixture(page,'boot-failed',1)
  await post(page,'/batches/'+batch.id+'/approve',{digest:batch.digest},'approver')
  await page.goto('/batches?batch='+batch.id); await expect(page.getByTestId('batch-members')).toBeVisible()
  for(let i=0;i<8;i++) await wave(page)
  const failed = await read(page,batch.id), member=failed.members.find(m=>m.node_id===input.fault_node_id)!
  expect(member.deployment.phases[7]!.job!.state).toBe('failed')
  const original=member.deployment.phases[7]!.job!.id
  await role(page,'approver'); await expect(page.getByTestId('batch-release')).toBeDisabled()
  await role(page,'operator'); await page.getByTestId('batch-recovery-prepare-'+member.node_id).click()
  await role(page,'approver'); await page.getByTestId('batch-recovery-approve-'+member.node_id).click()
  await role(page,'operator'); await page.getByTestId('batch-recovery-run-'+member.node_id).click()
  for(let i=0;i<5;i++){const v=await read(page,batch.id);if(v.members.every(m=>m.deployment.accepted))break;await wave(page)}
  const done=await read(page,batch.id); expect(done.members.every(m=>m.deployment.accepted)).toBe(true)
  const old=await (await page.request.get(api+'/jobs/'+original)).json(); expect(old.job.state).toBe('failed')
  await page.screenshot({path:'docs/evidence/batch-canary-recovered.png',fullPage:true})
})
test('unknown canary stays isolated after stop/reload and cannot be changed through child page',async({page})=>{
  const {batch}=await fixture(page,'submit-unknown',1)
  await post(page,'/batches/'+batch.id+'/approve',{digest:batch.digest},'approver')
  for(let i=0;i<3;i++){
    const p:BatchView=await post(page,'/batches/'+batch.id+'/prepare',{})
    await post(page,'/batches/'+batch.id+'/approve-wave',{wave_id:p.wave!.id,digest:p.wave!.digest},'approver')
    await post(page,'/batches/'+batch.id+'/run',{wave_id:p.wave!.id,digest:p.wave!.digest})
  }
  await page.goto('/batches?batch='+batch.id); await expect(page.getByTestId('batch-prepare')).toBeDisabled()
  const before=await read(page,batch.id),unknown=before.members.find(m=>m.deployment.phases[2]?.job?.fence==='quarantined')!
  expect(unknown).toBeTruthy()
  await role(page,'operator'); await page.getByTestId('batch-stop').click(); await expect(page.getByTestId('batch-role')).toBeEnabled(); await page.reload()
  expect((await read(page,batch.id)).members.find(m=>m.node_id===unknown.node_id)!.deployment.phases[2]!.job!.fence).toBe('quarantined')
  await page.goto('/deployments?deployment='+unknown.deployment.id); await expect(page.getByTestId('deployment-batch-source')).toBeVisible(); await expect(page.getByTestId('deployment-run')).toBeDisabled()
})
test('viewer, stale selected recipe and narrow viewport keep batch mutations guarded',async({page})=>{
  const {batch,version,customer}=await fixture(page)
  await page.goto('/batches?batch='+batch.id); await role(page,'viewer'); await expect(page.getByTestId('batch-approve')).toBeDisabled(); await expect(page.getByTestId('batch-prepare')).toBeDisabled()
  await page.setViewportSize({width:390,height:844}); await page.screenshot({path:'docs/evidence/batch-center-mobile.png',fullPage:true})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  await role(page,'operator'); await page.getByTestId('batch-customer-filter').selectOption(customer); await page.getByTestId('batch-recipe').selectOption(version.id)
  await post(page,'/recipes/'+version.id+'/retire',{},'approver'); await page.getByTestId('batch-reload').click()
  await expect(page.getByTestId('batch-create')).toBeDisabled(); await expect(page.getByTestId('batch-recipe')).toHaveValue(version.id)
  await page.route('**/offline-api/v1/batches',r=>r.fulfill({status:404,contentType:'application/json',body:JSON.stringify({error:'NOT_FOUND'})}))
  await page.reload(); await expect(page.getByTestId('batch-error')).toContainText('pnpm offline')
})
test('explicit withdrawal retains old wave evidence and prepares a fresh reviewed wave',async({page})=>{
  const {batch}=await fixture(page)
  await post(page,'/batches/'+batch.id+'/approve',{digest:batch.digest},'approver')
  const prepared:BatchView=await post(page,'/batches/'+batch.id+'/prepare',{})
  await page.goto('/batches?batch='+batch.id);await role(page,'operator')
  await expect(page.getByTestId('batch-supersede')).toBeEnabled();await page.getByTestId('batch-supersede').click();await expect(page.getByTestId('batch-role')).toBeEnabled()
  expect((await read(page,batch.id)).wave!.state).toBe('superseded')
  await wave(page)
  const current=await read(page,batch.id);expect(current.wave!.id).not.toBe(prepared.wave!.id)
  expect(current.members.filter(m=>m.canary).every(m=>m.deployment.completed_count===1)).toBe(true)
})
test('known acceptance failure uses a new approved plan while preserving the old failed job',async({page})=>{
  const {batch,input}=await fixture(page,'ax-fail',1)
  await post(page,'/batches/'+batch.id+'/approve',{digest:batch.digest},'approver')
  await page.goto('/batches?batch='+batch.id)
  for(let i=0;i<9;i++)await wave(page)
  const failed=await read(page,batch.id),m=failed.members.find(x=>x.node_id===input.fault_node_id)!,original=m.deployment.phases[8]!.job!.id
  await role(page,'operator');await page.getByTestId('batch-retry-'+m.node_id).click();await expect(page.getByTestId('batch-role')).toBeEnabled()
  for(let i=0;i<4;i++){const v=await read(page,batch.id);if(v.members.every(x=>x.deployment.accepted))break;await wave(page)}
  expect((await read(page,batch.id)).members.every(x=>x.deployment.accepted)).toBe(true)
  const old=await(await page.request.get(api+'/jobs/'+original)).json();expect(old.job.state).toBe('failed')
})
