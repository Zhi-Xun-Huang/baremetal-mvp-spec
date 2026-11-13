// Read-only browser smoke. Clicks only refresh and presentation tabs.
import { chromium } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.setDefaultTimeout(20000)
  await page.route(/\/demo-api\/(plans|execute|acceptance|asset)$/, route => route.abort())
  // Verify auto-embedding URL without logging into or opening the real BMC.
  let consoleRequests=0
  await page.route('https://192.168.1.243/**',async route=>{consoleRequests++;await route.fulfill({body:'<p>KVM frame route verified</p>',contentType:'text/html'})})
  const failures = []; page.on('pageerror', error => failures.push(error.message))
  await page.goto('http://127.0.0.1:5273')
  await page.getByTestId('demo-tabs').waitFor()
  console.log('Read-only smoke: UI loaded')
  await page.getByTestId('refresh').click()
  await page.getByText('連線正常', { exact: true }).waitFor({ timeout: 65000 })
  console.log('Read-only smoke: live Ironic read succeeded')
  const snapshot=await page.request.get('http://127.0.0.1:5273/demo-api/state').then(r=>r.json())
  if(snapshot.catalog.images.length!==4)throw new Error('Expected four approved OS records')
  console.log('Read-only smoke: four cached approved image records, no plan requested')
  await mkdir('private', { recursive: true })
  await page.getByTestId('phase-deploy').getByRole('button').click()
  await page.getByTestId('confirm-dialog').waitFor()
  await page.locator('[data-testid="images-refresh"].is-loading').waitFor({state:'detached',timeout:65000})
  await page.getByTestId('os-image-select').click()
  await page.getByRole('option').first().waitFor()
  if(await page.getByRole('option').count()!==4)throw new Error('Expected four OS choices inside deployment modal')
  await page.keyboard.press('Escape')
  await page.screenshot({path:'private/preview-deployment-modal.png',fullPage:true})
  if(!await page.getByTestId('prepare-deployment').isDisabled())throw new Error('Read-only service must not prepare hardware deployment')
  await page.getByTestId('confirm-dialog').getByRole('button',{name:'取消',exact:true}).click()
  await page.getByTestId('confirm-dialog').waitFor({state:'hidden'})
  for (const tab of ['flow', 'asset', 'kvm']) {
    await page.getByTestId('tab-' + tab).click()
    if(tab==='kvm') {
      await page.locator('iframe').waitFor()
      if(await page.locator('iframe').getAttribute('src')!=='https://192.168.1.243/#/console/kvm')throw new Error('Console URL mismatch')
    }
    await page.screenshot({ path: `private/preview-${tab}.png`, fullPage: true })
  }
  await page.getByTestId('tab-asset').click()
  if (await page.locator('.asset-pick').count() !== 2) throw new Error('Expected two asset records')
  await page.getByTestId('asset-pick-aidchulk03').click()
  await page.getByText('連線正常',{exact:true}).waitFor({state:'hidden'})
  await page.getByTestId('asset-record').waitFor()
  if(!await page.getByTestId('asset-record').innerText().then(s=>s.includes('維護中')))throw new Error('Stored Ironic record missing')
  const assetText=await page.locator('.asset-panel:visible').innerText()
  if(!assetText.includes('192.168.1.29') || !assetText.includes('755.06') || !assetText.includes('8 × NVIDIA GeForce RTX 5090') || !assetText.includes('2 × AMD EPYC 9334') || !assetText.includes('960 GB') || !assetText.includes('1.92 TB') || !assetText.includes('0x55030f40007645f2'))throw new Error('Requested asset data missing')
  if(await page.locator('.machine-name').innerText()!=='aidchulk03')throw new Error('Selected asset did not change header')
  if (!await page.getByTestId('asset-save').nth(1).isDisabled()) throw new Error('Historical asset must be read-only')
  await page.screenshot({ path: 'private/preview-historical-asset.png', fullPage: true })
  if (await page.locator('iframe').count()!==0 || consoleRequests!==1) throw new Error('Changing asset must remove prior KVM without a guessed new URL')
  if (failures.length) throw new Error('Browser runtime errors: ' + failures.length)
  console.log(JSON.stringify({ result: 'live-read-only-ui-smoke-passed', tabs: 3, images: 4, assets: 2, browserErrors: 0, hardwareActionsExecuted: false }))
} finally { await browser.close() }
