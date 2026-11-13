import { test, expect, type Page } from '@playwright/test'
import type { RecipeList, RecipeVersion, DeploymentView } from '../../src/offline/types'
const api = '/offline-api/v1'
async function recipeRole(page: Page, actor: string) {
  await expect(page.getByTestId('recipe-role')).toBeEnabled()
  await page.getByTestId('recipe-role').selectOption(actor)
}
async function deploymentRole(page: Page, actor: string) {
  await expect(page.getByTestId('deployment-role')).toBeEnabled()
  await page.getByTestId('deployment-role').selectOption(actor)
}
async function recipeList(page: Page): Promise<RecipeList> { return (await page.request.get(api + '/recipes')).json() }
const versionRow = (page: Page, name: string) => page.getByTestId('recipe-versions').locator('li').filter({ has: page.getByText(name, { exact: true }) })
async function createAndPublish(page: Page) {
  const name = '標準配方-' + Date.now()
  await page.goto('/recipes')
  await expect(page.getByText('已連線', { exact: true })).toBeVisible()
  await recipeRole(page, 'operator')
  await page.getByTestId('recipe-name').fill(name)
  await page.getByTestId('recipe-description').fill('標準運算節點')
  await expect(page.getByTestId('recipe-create')).toBeEnabled()
  await page.getByTestId('recipe-create').click()
  await expect(page.getByTestId('recipe-save')).toBeVisible()
  await expect(page.getByTestId('recipe-publish')).toBeDisabled()
  await expect(page.getByTestId('recipe-diff')).toContainText('主機／網路範本')
  await recipeRole(page, 'approver')
  await expect(page.getByTestId('recipe-publish')).toBeEnabled()
  await page.getByTestId('recipe-publish').click()
  await expect(versionRow(page, name)).toContainText('v1')
  await expect(page.getByTestId('recipe-role')).toBeEnabled()
  const version = (await recipeList(page)).versions.find(v => v.name === name)!
  return { name, version }
}
async function runApproved(page: Page) {
  await deploymentRole(page, 'approver')
  await expect(page.getByTestId('deployment-approve')).toBeEnabled()
  await page.getByTestId('deployment-approve').click()
  await deploymentRole(page, 'operator')
  await page.getByTestId('deployment-run').click()
  await expect(page.getByTestId('deployment-role')).toBeEnabled()
  await expect(page.getByTestId('deployment-error')).toHaveCount(0)
}
async function stage(page: Page) {
  await deploymentRole(page, 'operator')
  await expect(page.getByTestId('deployment-prepare')).toBeEnabled()
  await page.getByTestId('deployment-prepare').click()
  await runApproved(page)
}
async function post(page: Page, path: string, data: unknown, actor = 'operator', key?: string) {
  const session = await (await page.request.get(api + '/session')).json()
  const response = await page.request.post(api + path, { data, headers: {
    origin: 'http://127.0.0.1:4183', 'x-offline-nonce': session.nonce, 'x-offline-actor': actor,
    ...(key ? { 'idempotency-key': key } : {}),
  } })
  expect(response.ok()).toBe(true)
  return response.json()
}
async function fixtureRecipe(page: Page): Promise<RecipeVersion> {
  const data = await (await page.request.get(api + '/dashboard')).json()
  const templates = ['raid', 'configdrive', 'erase', 'acceptance'].map(kind =>
    data.templates.find((t: { kind: string; state: string }) => t.kind === kind && t.state === 'published').id)
  const draft = await post(page, '/recipe-drafts', { name: '配方fixture-' + Date.now(), description: '', choice: {
    image_id: 'sim-image-os', template_ids: templates, timeout_profile_id: 'sim-timeout-default-v1', acceptance_profile_id: 'sim-acceptance-basic-v1',
  } }, 'operator', 'recipe-fixture-' + Date.now())
  return post(page, '/recipe-drafts/' + draft.id + '/publish', { digest: draft.digest, revision: draft.revision }, 'approver')
}
test('recipe creation/review/publication navigates without POST and pins a full nine-stage delivery', async ({ page }) => {
  const { name, version } = await createAndPublish(page)
  await page.screenshot({ path: 'docs/evidence/recipe-center-published.png', fullPage: true })
  let writes = 0
  const count = (r: { method(): string }) => { if (r.method() === 'POST') writes++ }
  page.on('request', count)
  await versionRow(page, name).getByTestId('recipe-version-link').click()
  await expect(page.getByTestId('deployment-recipe')).toHaveValue(version.id)
  await expect(page.getByTestId('deployment-recipe-detail')).toContainText(name)
  await expect(page.getByTestId('deployment-role')).toBeEnabled()
  expect(writes).toBe(0); page.off('request', count)
  await deploymentRole(page, 'operator')
  await page.getByLabel('新增機器名稱').fill('sim-recipe-e2e-' + Date.now())
  await page.getByRole('button', { name: '登記機器（入庫）', exact: true }).click()
  const title = '配方部署-' + Date.now()
  await page.getByTestId('deployment-title').fill(title)
  const createRequest = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith(api + '/deployments'))
  await page.getByTestId('deployment-create').click()
  expect(Object.keys((await createRequest).postDataJSON()).sort()).toEqual(['node_id', 'recipe_id', 'scenario', 'title'])
  await expect(page.getByTestId('deployment-recipe-source')).toContainText(name)
  for (let i = 0; i < 9; i++) await stage(page)
  await expect(page.getByTestId('deployment-detail')).toContainText('驗收通過：是')
  const list = await (await page.request.get(api + '/deployments')).json()
  const order: DeploymentView = list.items.find((d: DeploymentView) => d.title === title)
  expect(order.recipe!.id).toBe(version.id); expect(order.recipe!.version).toBe(1)
  await page.screenshot({ path: 'docs/evidence/recipe-deployment-delivered.png', fullPage: true })
  page.on('request', count); writes = 0
  await page.reload()
  await page.getByTestId('deployment-list').getByRole('button').filter({ hasText: title }).click()
  await expect(page.getByTestId('deployment-recipe-source')).toContainText(name)
  expect(writes).toBe(0); page.off('request', count)
})
test('copying v2 and retiring v1 keeps a previously prepared v1 work order executable', async ({ page }) => {
  const { name, version } = await createAndPublish(page)
  const node = await post(page, '/nodes', { name: 'sim-recipe-pinned-' + Date.now() })
  const order = await post(page, '/deployments', { title: '版本保留-' + Date.now(), node_id: node.id, scenario: 'success', recipe_id: version.id }, 'operator', 'recipe-old-order-' + Date.now())
  await post(page, '/deployments/' + order.id + '/prepare', {})
  await recipeRole(page, 'operator')
  await versionRow(page, name).getByTestId('recipe-copy').click()
  await expect(page.getByTestId('recipe-base')).toHaveValue(version.id)
  await expect(page.getByTestId('recipe-name')).toHaveValue(name)
  await page.getByTestId('recipe-name').fill(name + '新版')
  await page.getByTestId('recipe-timeout').selectOption('sim-timeout-short-v1')
  await page.getByTestId('recipe-create').click()
  await recipeRole(page, 'approver')
  await page.getByTestId('recipe-publish').click()
  await expect(versionRow(page, name + '新版')).toContainText('v2')
  await versionRow(page, name).getByTestId('recipe-retire').click()
  await expect(versionRow(page, name)).toContainText('已停用')
  expect((await recipeList(page)).versions.find(v => v.id === version.id)!.usable).toBe(false)
  await page.screenshot({ path: 'docs/evidence/recipe-versions-retired.png', fullPage: true })
  await page.goto('/deployments')
  await page.getByTestId('deployment-list').getByRole('button').filter({ hasText: order.title }).click()
  await expect(page.getByTestId('deployment-recipe-source')).toContainText('v1')
  await runApproved(page)
  for (let i = 1; i < 9; i++) await stage(page)
  await expect(page.getByTestId('deployment-detail')).toContainText('驗收通過：是')
  await expect(page.getByTestId('deployment-recipe-source')).toContainText('v1')
})
test('unsaved edits cannot be published after switching roles; a stale selected recipe never falls back to manual', async ({ page }) => {
  await page.goto('/recipes'); await recipeRole(page, 'operator')
  const name = '草稿審查-' + Date.now()
  await page.getByTestId('recipe-name').fill(name)
  await page.getByTestId('recipe-create').click()
  await expect(page.getByTestId('recipe-save')).toBeVisible()
  await page.getByTestId('recipe-name').fill(name + '修改')
  await recipeRole(page, 'approver')
  await expect(page.getByTestId('recipe-publish')).toBeDisabled()
  await expect(page.getByTestId('recipe-editor')).toContainText('表單有尚未儲存的修改')
  await recipeRole(page, 'operator'); await page.getByTestId('recipe-save').click()
  await recipeRole(page, 'approver'); await page.getByTestId('recipe-publish').click()
  const version = (await recipeList(page)).versions.find(v => v.name === name + '修改')!
  await page.goto('/deployments?recipe=' + version.id)
  await expect(page.getByTestId('deployment-recipe')).toHaveValue(version.id)
  await deploymentRole(page, 'operator')
  await page.getByLabel('新增機器名稱').fill('sim-recipe-stale-' + Date.now())
  await page.getByRole('button', { name: '登記機器（入庫）', exact: true }).click()
  await page.getByTestId('deployment-title').fill('失效配方測試')
  await post(page, '/recipes/' + version.id + '/retire', {}, 'approver')
  await page.getByRole('button', { name: '重新讀取', exact: true }).click()
  await expect(page.getByTestId('deployment-recipe')).toHaveValue(version.id)
  await expect(page.getByTestId('deployment-create')).toBeDisabled()
  await page.getByTestId('deployment-recipe').selectOption('')
  await expect(page.getByTestId('deployment-create')).toBeEnabled()
})
test('viewer/runtime controls are readonly, old API retains explicit manual mode, and narrow recipe layout is readable', async ({ page }) => {
  const version = await fixtureRecipe(page)
  await page.goto('/recipes'); await recipeRole(page, 'viewer')
  await expect(page.getByTestId('recipe-create')).toBeDisabled()
  await expect(page.getByTestId('recipe-retire').first()).toBeDisabled()
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: 'docs/evidence/recipe-center-mobile.png', fullPage: true })
  await page.route('**/offline-api/v1/recipes', async route => {
    const response = await route.fetch(), data = await response.json()
    data.runtime = { ...data.runtime, blocked: true, reason: 'CLOCK_UNCERTAIN', clock_uncertain: true }
    await route.fulfill({ response, json: data })
  })
  await page.reload(); await recipeRole(page, 'approver')
  await expect(page.getByTestId('recipe-retire').first()).toBeDisabled()
  await expect(page.getByRole('alert')).toContainText('CLOCK_UNCERTAIN')
  await page.unroute('**/offline-api/v1/recipes')
  await page.route('**/offline-api/v1/recipes', route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"NOT_FOUND"}' }))
  await page.goto('/deployments')
  await expect(page.getByTestId('deployment-recipes-unavailable')).toBeVisible()
  await expect(page.getByTestId('deployment-recipe')).toHaveValue('')
  expect(version.id).toMatch(/^sim-/)
})
