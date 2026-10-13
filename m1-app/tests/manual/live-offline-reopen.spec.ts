import { test, expect } from '@playwright/test'
test('existing offline webpage survives reload and tab reopening without writes or automatic replay', async ({ page, context }) => {
  const errors: string[] = [], writes: string[] = [], failed: number[] = []
  const attach = (opened: typeof page) => {
    opened.on('pageerror', error => errors.push(error.message))
    opened.on('request', request => { if (request.method() !== 'GET' && request.method() !== 'HEAD') writes.push(request.method()) })
    opened.on('response', response => { if (response.status() >= 500) failed.push(response.status()) })
  }
  attach(page); context.on('page', attach)
  const beforeResponse = await page.request.get('/offline-api/v1/dashboard')
  expect(beforeResponse.status()).toBe(200)
  const before = await beforeResponse.json()
  await page.goto('/offline')
  await expect(page.getByText('已連線（本次 nonce 有效）', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('已連線（本次 nonce 有效）', { exact: true })).toBeVisible()
  await page.close()
  const reopened = await context.newPage()
  await reopened.goto('/offline')
  await expect(reopened.getByText('已連線（本次 nonce 有效）', { exact: true })).toBeVisible()
  await reopened.getByRole('button', { name: '任務與證據', exact: true }).click()
  await expect(reopened.getByTestId('offline-error')).toHaveCount(0)
  const after = await (await reopened.request.get('/offline-api/v1/dashboard')).json()
  // Compare booleans to avoid printing actual local data if the assertion fails.
  for (const key of ['nodes', 'templates', 'drafts', 'plans', 'approvals', 'jobs', 'alerts', 'audit']) {
    expect(JSON.stringify(after[key]) === JSON.stringify(before[key]), 'read-only reopening must preserve ' + key).toBe(true)
  }
  expect(errors).toEqual([]); expect(writes).toEqual([]); expect(failed).toEqual([])
})
