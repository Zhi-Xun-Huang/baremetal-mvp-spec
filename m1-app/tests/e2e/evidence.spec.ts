import { test, expect, type Page } from '@playwright/test'
import type { EvidenceView } from '../../src/offline/evidence-types'

const api = '/offline-api/v1'
test.use({ actionTimeout:10_000 })
async function seed(page: Page) {
  await page.goto('/evidence')
  const { nonce } = await (await page.request.get(api + '/session')).json()
  const post = async (path: string, body: unknown, actor = 'operator') => {
    const response = await page.request.post(api + path, { data: body, headers: {
      origin: 'http://127.0.0.1:4183', 'content-type': 'application/json',
      'x-offline-nonce': nonce, 'x-offline-actor': actor,
      'idempotency-key': 'evidence-browser-' + crypto.randomUUID(),
    } })
    expect(response.status(), await response.text()).toBe(200)
    return response.json()
  }
  const node = await post('/nodes', { name: 'sim-evidence-' + Date.now() })
  const dashboard = await (await page.request.get(api + '/dashboard')).json()
  const order = await post('/deployments', { title: '驗收交付-' + Date.now(), node_id: node.id,
    image_id: 'sim-image-os', template_ids: dashboard.templates.map((t: {id:string}) => t.id), scenario: 'success' })
  for (let i = 0; i < 9; i++) {
    await post(`/deployments/${order.id}/prepare`, {})
    await post(`/deployments/${order.id}/approve`, {}, 'approver')
    await post(`/deployments/${order.id}/run`, {})
  }
  return order
}
async function current(page: Page, id: string): Promise<EvidenceView> {
  return (await page.request.get(api + '/delivery-evidence/' + id)).json()
}
async function collect(page: Page, label: string) {
  await page.getByTestId('evidence-role').getByText('操作員', { exact: true }).click()
  await page.getByTestId('evidence-scenario').click()
  await page.getByRole('option', { name: label, exact:true }).click()
  await page.getByRole('button', { name: '收集本次證據', exact: true }).click()
  await expect(page.getByRole('button', { name: '重新讀取', exact: true })).toBeEnabled()
}

test('delivery link, pending RAID, complete evidence, separate approval and immutable history survive reload', async ({ page }) => {
  const order = await seed(page)
  await page.goto('/deployments')
  await expect(page.getByText('已連線', { exact: true })).toBeVisible()
  await page.getByTestId('deployment-list').getByRole('button').filter({ hasText: order.title }).click()
  await page.getByTestId('deployment-evidence-link').click()
  await expect(page).toHaveURL(new RegExp('/evidence\\?deployment=' + order.id))
  await expect(page.getByTestId('evidence-status')).toHaveText('尚無證據')
  await expect(page.getByRole('button', { name: '收集本次證據', exact: true })).toBeDisabled()
  const scenarios = (await (await page.request.get(api + '/delivery-evidence')).json()).scenarios
  await collect(page, scenarios.find((s: {id:string}) => s.id === 'raid_syncing').label)
  await expect(page.getByTestId('evidence-status')).toHaveText('證據未齊')
  await expect(page.getByText('RAID 同步中', { exact: true }).first()).toBeVisible()
  const first = (await current(page, order.id)).latest!
  await page.getByTestId('evidence-role').getByText('簽核者', { exact: true }).click()
  await expect(page.getByRole('button', { name: '簽核交付證據', exact: true })).toBeDisabled()
  await collect(page, scenarios.find((s: {id:string}) => s.id === 'complete').label)
  await expect(page.getByTestId('evidence-status')).toHaveText('待簽核')
  await page.getByTestId('evidence-role').getByText('簽核者', { exact: true }).click()
  await page.locator('label.el-checkbox').click()
  await expect(page.getByRole('checkbox')).toBeChecked()
  await page.getByRole('button', { name: '簽核交付證據', exact: true }).click()
  await expect(page.getByTestId('evidence-status')).toHaveText('交付證據已簽核')
  const signed = await current(page, order.id)
  expect(signed.reports).toHaveLength(2)
  expect(signed.certificates).toHaveLength(1)
  expect(signed.reports.find(r => r.id === first.id)).toEqual(first)
  let writes = 0
  page.on('request', r => { if (r.method() === 'POST') writes++ })
  await page.reload()
  await expect(page.getByTestId('evidence-status')).toHaveText('交付證據已簽核')
  expect(writes).toBe(0)
  const { runtime:oldRuntime,...oldBusiness }=signed
  const { runtime:newRuntime,...newBusiness }=await current(page, order.id)
  expect(newBusiness).toEqual(oldBusiness)
  expect(newRuntime.blocked).toBe(oldRuntime.blocked)
  await page.locator('.ec-detail details summary').click()
  await expect(page.locator('.ec-detail details')).toContainText(signed.binding_digest)
  await page.locator('.ec-detail details summary').click()
  await page.screenshot({ path:'docs/evidence/evidence-center-desktop.png',fullPage:true })
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: 'docs/evidence/evidence-center-mobile.png', fullPage: true })
})

test('GPU-only evidence and failed reads never appear as signed delivery', async ({ page }) => {
  const order = await seed(page)
  await page.goto('/evidence?deployment=' + order.id)
  await expect(page.getByTestId('evidence-status')).toHaveText('尚無證據')
  const scenarios = (await (await page.request.get(api + '/delivery-evidence')).json()).scenarios
  await collect(page, scenarios.find((s: {id:string}) => s.id === 'gpu_detected_only').label)
  await expect(page.getByTestId('evidence-status')).toHaveText('受阻')
  await expect(page.getByText('負載未知', { exact: true }).first()).toBeVisible()
  await page.route('**/offline-api/v1/delivery-evidence/' + order.id, route => route.fulfill({ status:503, contentType:'application/json', body:'{"error":"TEST_UNAVAILABLE"}' }))
  await page.getByRole('button', { name: '重新讀取', exact: true }).click()
  await expect(page.getByText('工作單讀取失敗：TEST_UNAVAILABLE', { exact: true })).toBeVisible()
  await expect(page.getByTestId('evidence-status')).toHaveCount(0)
  expect((await current(page, order.id)).certificates).toHaveLength(0)
})

test('a late reply from another work order cannot replace the selected evidence or trigger writes', async ({ page }) => {
  const first = await seed(page), second = await seed(page)
  const stale = await current(page, first.id)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/offline-api/v1/delivery-evidence/' + first.id, async route => {
    await held
    await route.fulfill({ status:200, contentType:'application/json', body:JSON.stringify(stale) }).catch(() => {})
  })
  let writes = 0
  page.on('request', r => { if (r.method() === 'POST') writes++ })
  await page.goto('/evidence?deployment=' + first.id)
  await page.getByRole('row').filter({ hasText: second.title }).click()
  await expect(page).toHaveURL(new RegExp('deployment=' + second.id))
  release()
  await expect(page.getByTestId('evidence-status')).toHaveText('尚無證據')
  await expect(page.locator('.ec-detail')).toContainText(second.title)
  await expect(page.locator('.ec-detail')).not.toContainText(first.title)
  expect(writes).toBe(0)
})
