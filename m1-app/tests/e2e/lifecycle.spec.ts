import { test, expect, type Page } from '@playwright/test'
test.use({ actionTimeout: 10_000 })
const api = '/offline-api/v1'
test('missing lifecycle URL returns to the list without mutation or disabling creation', async ({ page }) => {
  let posts = 0
  page.on('request', r => { if (r.method() === 'POST') posts++ })
  await page.goto('/lifecycles?lifecycle=sim-lifecycle-missing')
  await expect(page.getByText('這個流程已不存在，已返回流程列表；請重新選擇。', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '建立生命週期', exact: true })).toBeEnabled()
  await expect(page).toHaveURL(/\/lifecycles$/)
  expect(posts).toBe(0)
})
async function setup(page: Page) {
  await page.goto('/lifecycles')
  await expect(page.getByRole('button', { name: '建立生命週期', exact: true })).toBeEnabled()
  const session = await (await page.request.get(api + '/session')).json()
  const post = async (path: string, input: unknown, actor = 'operator') => {
    const result = await page.request.post(api + path, { headers: { origin: 'http://127.0.0.1:4183', 'x-offline-nonce': session.nonce, 'x-offline-actor': actor, 'idempotency-key': 'ui-lifecycle-' + Date.now() }, data: input })
    expect(result.ok()).toBeTruthy(); return result.json()
  }
  const node = await post('/nodes', { name: 'sim-lifecycle-ui-' + Date.now() })
  const dashboard = await (await page.request.get(api + '/dashboard')).json()
  const draft = await post('/recipe-drafts', { name: '生命週期測試配方', description: '合成測試', choice: { image_id: 'sim-image-os', template_ids: dashboard.templates.map((t: {id: string}) => t.id), timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1' } })
  const recipe = await post('/recipe-drafts/' + draft.id + '/publish', { digest: draft.digest, revision: draft.revision }, 'approver')
  await page.getByRole('button', { name: '重新連線與讀取', exact: true }).click()
  await expect(page.getByRole('button', { name: '建立生命週期', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '建立生命週期', exact: true }).click()
  await page.getByLabel('流程名稱', { exact: true }).fill('八步驟生命週期驗證')
  await page.getByLabel('機器', { exact: true }).selectOption(node.id)
  await page.getByLabel('部署配方', { exact: true }).selectOption(recipe.id)
  await expect(page.getByRole('region', { name: '機器資訊預覽' })).toContainText(node.name)
  await page.getByRole('button', { name: '建立流程', exact: true }).click()
  await expect(page.locator('.stage-card')).toHaveCount(8)
  return node
}
async function role(page: Page, actor: string) {
  await expect(page.getByLabel('操作角色')).toBeEnabled()
  await page.getByLabel('操作角色').selectOption(actor)
}
test('eight guided stages, acceptance, recycle and next cycle preserve history with read-only reload', async ({ page }) => {
  await setup(page)
  for (let n = 0; n < 20; n++) {
    const next = page.getByRole('button', { name: '開始新一輪生命週期', exact: true })
    if (await next.count()) break
    await role(page, 'operator')
    await expect(page.getByRole('button', { name: '準備本階段計畫', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '準備本階段計畫', exact: true }).click()
    await expect(page.getByRole('button', { name: '核准本階段計畫', exact: true })).toBeDisabled()
    await role(page, 'approver')
    await page.getByRole('button', { name: '核准本階段計畫', exact: true }).click()
    await role(page, 'operator')
    await page.locator('.current-actions button').click()
    await expect(page.getByLabel('操作角色')).toBeEnabled()
    await expect(page.getByRole('alert')).toHaveCount(0)
  }
  await expect(page.getByRole('button', { name: '開始新一輪生命週期', exact: true })).toBeVisible()
  await expect(page.locator('.progress-heading')).toContainText('8/8')
  const before = await (await page.request.get(api + '/lifecycles')).json()
  const first = before.items.find((v: {title: string}) => v.title === '八步驟生命週期驗證')
  const historyCount = first.history.length
  let posts = 0
  const listener = (r: {method(): string}) => { if (r.method() === 'POST') posts++ }
  page.on('request', listener)
  await page.reload()
  await expect(page.locator('.progress-heading')).toContainText('8/8')
  expect(posts).toBe(0); page.off('request', listener)
  page.once('dialog', d => d.accept())
  await page.getByRole('button', { name: '開始新一輪生命週期', exact: true }).click()
  await expect(page.locator('.progress-heading')).toContainText('第 2 輪')
  await expect(page.locator('.stage-card.current')).toContainText('硬體盤點')
  const after = await (await page.request.get(api + '/lifecycles/' + first.id)).json()
  expect(after.history.length).toBe(historyCount)
  expect(after.node.raid).toBeNull()
  await page.screenshot({ path: 'test-results/lifecycle-desktop.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy()
  await page.screenshot({ path: 'test-results/lifecycle-mobile.png', fullPage: true })
})
