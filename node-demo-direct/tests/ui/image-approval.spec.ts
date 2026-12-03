import { test, expect, type Page, type Route } from '@playwright/test'
import type { DemoState } from '../../contracts/demo-api'
import type { GlanceImageItem } from '../../ui/client'

test.use({ serviceWorkers: 'block' })

const activeOrigin = () => test.info().project.use.baseURL ?? 'http://127.0.0.1:5374'
const noHan = /\p{Script=Han}/u
const shaA = 'a1b2c3d4e5f6' + '0'.repeat(116)
const shaB = 'f6e5d4c3b2a1' + '1'.repeat(116)
const createdIso = '2026-11-18T02:30:00.000Z'

function makeState(): DemoState {
  const machine: DemoState['machine'] = {
    id: 'node-1',
    name: 'node-1',
    vendor: 'Synthetic',
    model: 'Fixture',
    serial: 'SYN-1',
    managementIp: '192.0.2.10',
    deploymentIp: '10.0.0.11',
    mac: '02:00:00:00:00:01',
    bmcUrl: '',
    cpu: 'Synthetic CPU',
    cpuThreads: 8,
    memoryGiB: 32,
    gpus: [],
    disks: [],
    provisionState: 'manageable',
    powerState: 'power off',
    lastError: null,
    raidInterface: 'agent',
    disablePowerOff: false,
    enrolled: true,
    metadata: { customer: '', site: '', rack: '', owner: '', notes: '' },
  }
  return {
    fleetEnabled: true,
    machine,
    assets: [{ machine, readOnly: false, note: '' }],
    connection: { connected: true, checkedAt: createdIso, error: null, historical: false },
    capabilities: {
      hardwareEnabled: true,
      storageMode: 'direct',
      raidEnabled: true,
      raidReason: '',
    },
    stages: [],
    jobs: [],
    evidence: [],
    quarantine: false,
    updatedAt: createdIso,
    catalog: {
      images: [
        {
          id: 'img-builtin',
          name: 'Rocky 9 Builtin',
          distro: 'Rocky',
          variant: 'builtin',
          architecture: 'x86_64',
          sha512: shaA,
          virtualSizeBytes: 4 * 1024 ** 3,
          minDiskGiB: 10,
          approvalSource: 'builtin',
        },
      ],
      checkedAt: createdIso,
      error: null,
      notice: '',
    },
  }
}

function makeGlanceImages(): GlanceImageItem[] {
  return [
    {
      id: 'img-builtin',
      name: 'Rocky 9 Builtin',
      status: 'active',
      diskFormat: 'qcow2',
      containerFormat: 'bare',
      sizeBytes: 4 * 1024 ** 3,
      sha512: shaA,
      osDistro: 'Rocky',
      rootfsUuid: 'uuid-builtin',
      architecture: 'x86_64',
      createdAt: createdIso,
      approval: 'builtin',
      eligible: true,
      reasons: [],
      warnings: [],
    },
    {
      id: 'img-approved',
      name: 'Ubuntu 24.04 Approved',
      status: 'active',
      diskFormat: 'raw',
      containerFormat: 'bare',
      sizeBytes: 512 * 1024 ** 2,
      sha512: shaB,
      osDistro: 'Ubuntu',
      rootfsUuid: 'uuid-approved',
      architecture: 'x86_64',
      createdAt: createdIso,
      approval: 'approved',
      eligible: true,
      reasons: [],
      warnings: [{ code: 'GLANCE_WARN_SIZE', message: 'Image virtual size is large' }],
    },
    {
      id: 'img-revoked',
      name: 'Rocky 9 Revoked',
      status: 'active',
      diskFormat: 'qcow2',
      containerFormat: 'bare',
      sizeBytes: 2 * 1024 ** 3,
      sha512: shaA,
      osDistro: 'Rocky',
      rootfsUuid: null,
      architecture: 'x86_64',
      createdAt: createdIso,
      approval: 'revoked',
      eligible: true,
      reasons: [],
      warnings: [],
    },
    {
      id: 'img-none-raid',
      name: 'Rocky 9 Candidate',
      status: 'active',
      diskFormat: 'qcow2',
      containerFormat: 'bare',
      sizeBytes: 3 * 1024 ** 3,
      sha512: shaB,
      osDistro: 'Rocky',
      rootfsUuid: 'uuid-candidate-raid1',
      architecture: 'x86_64',
      createdAt: createdIso,
      approval: 'none',
      eligible: true,
      reasons: [],
      warnings: [],
    },
    {
      id: 'img-ineligible',
      name: 'Broken Image',
      status: 'queued',
      diskFormat: 'iso',
      containerFormat: 'bare',
      sizeBytes: 1024 ** 3,
      sha512: null,
      osDistro: null,
      rootfsUuid: null,
      architecture: 'x86_64',
      createdAt: createdIso,
      approval: 'none',
      eligible: false,
      reasons: [{ code: 'GLANCE_MISSING_SHA512', message: 'Image lacks os_hash_value sha512' }],
      warnings: [],
    },
  ]
}

async function setupApp(
  page: Page,
  opts: {
    glanceImages?: GlanceImageItem[]
    glanceDelayMs?: number
    glanceError?: string
    approveError?: string
    revokeError?: string
  } = {},
) {
  const control = {
    state: makeState(),
    glanceImages: opts.glanceImages ?? makeGlanceImages(),
    glanceError: opts.glanceError ?? '',
    approveError: opts.approveError ?? '',
    revokeError: opts.revokeError ?? '',
    glanceCalls: 0,
    imagesRefreshCalls: 0,
    approvePayloads: [] as unknown[],
    revokeIds: [] as string[],
  }

  await page.context().routeWebSocket('**/*', s => s.close())
  await page.context().route('**/*', async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== activeOrigin() || url.pathname.startsWith('/api/')) return route.abort()
    if (!url.pathname.startsWith('/demo-api/')) return route.continue()
    const path = url.pathname.slice('/demo-api/'.length)

    if (path === 'bootstrap') return route.fulfill({ json: { csrf: 'SYN-CSRF', state: control.state } })
    if (path === 'state') return route.fulfill({ json: control.state })
    if (path === 'images') {
      control.imagesRefreshCalls++
      return route.fulfill({ json: control.state })
    }
    if (path === 'images/glance' && req.method() === 'GET') {
      control.glanceCalls++
      if (opts.glanceDelayMs) await new Promise(r => setTimeout(r, opts.glanceDelayMs))
      if (control.glanceError) return route.fulfill({ status: 502, json: { error: control.glanceError } })
      return route.fulfill({ json: { images: control.glanceImages } })
    }
    if (path === 'images/approve' && req.method() === 'POST') {
      const body = req.postDataJSON()
      control.approvePayloads.push(body)
      if (control.approveError) return route.fulfill({ status: 409, json: { error: control.approveError } })
      const target = control.glanceImages.find(i => i.id === body.imageId)
      if (target) {
        target.approval = 'approved'
      }
      return route.fulfill({ json: target ?? { id: body.imageId, approval: 'approved' } })
    }
    const revokeMatch = path.match(/^images\/([^/]+)\/revoke$/)
    if (revokeMatch && req.method() === 'POST') {
      const id = decodeURIComponent(revokeMatch[1]!)
      control.revokeIds.push(id)
      if (control.revokeError) return route.fulfill({ status: 409, json: { error: control.revokeError } })
      const target = control.glanceImages.find(i => i.id === id)
      if (target) {
        target.approval = 'revoked'
      }
      return route.fulfill({ json: { ok: true } })
    }
    return route.fulfill({ status: 404, json: { error: 'Unexpected route: ' + path } })
  })

  await page.goto('/')
  await page.getByTestId('tab-images').click()
  return control
}

test('renders Glance table with statuses, format, size, UTC+8 time, SHA512 12 chars, reasons, warnings, and builtin without revoke', async ({ page }) => {
  await setupApp(page)
  const panel = page.getByTestId('glance-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('Glance 映像')

  const table = page.getByTestId('glance-table')
  await expect(table).toContainText('Rocky 9 Builtin')
  await expect(table).toContainText('qcow2 / bare')
  await expect(table).toContainText('4.0 GiB')
  await expect(table).toContainText('512 MiB')
  await expect(table).toContainText('UTC+8')

  await expect(page.getByTestId('glance-status-img-builtin')).toHaveText('內建')
  await expect(page.getByTestId('glance-status-img-approved')).toHaveText('已核准')
  await expect(page.getByTestId('glance-status-img-revoked')).toHaveText('已撤銷')
  await expect(page.getByTestId('glance-status-img-none-raid')).toHaveText('未核准')
  await expect(page.getByTestId('glance-status-img-ineligible')).toHaveText('未核准')

  await expect(page.getByTestId('glance-sha-img-builtin')).toHaveText('a1b2c3d4e5f6…')
  await expect(page.getByTestId('glance-reasons-img-ineligible')).toContainText('GLANCE_MISSING_SHA512')
  await expect(page.getByTestId('glance-warnings-img-approved')).toContainText('GLANCE_WARN_SIZE')

  // Action button gating
  await expect(page.getByTestId('glance-approve-img-builtin')).toHaveCount(0)
  await expect(page.getByTestId('glance-revoke-img-builtin')).toHaveCount(0)
  await expect(page.getByTestId('glance-approve-img-approved')).toHaveCount(0)
  await expect(page.getByTestId('glance-revoke-img-approved')).toBeVisible()
  await expect(page.getByTestId('glance-approve-img-revoked')).toBeVisible()
  await expect(page.getByTestId('glance-approve-img-none-raid')).toBeVisible()
  await expect(page.getByTestId('glance-approve-img-ineligible')).toHaveCount(0)
})

test('approve dialog validates required distro/variant, enforces rootfsUuid for RAID1, shows full SHA512 on confirm, and submits exact body', async ({ page }) => {
  const c = await setupApp(page)

  // 1. Image without rootfsUuid (img-revoked): checkbox disabled & hint visible, distro/variant required
  await page.getByTestId('glance-approve-img-revoked').click()
  const dialog = page.getByTestId('glance-approve-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('approve-raid1-checkbox').locator('input')).toBeDisabled()
  await expect(page.getByTestId('approve-raid1-hint')).toContainText('映像未提供 rootfs_uuid，只能單碟部署')
  await expect(page.getByTestId('approve-next')).toBeDisabled()

  // Distro is read-only and comes from the Glance os_distro property.
  await expect(page.getByTestId('approve-distro-input')).toHaveValue('Rocky')
  await expect(page.getByTestId('approve-distro-input')).toHaveAttribute('readonly', '')
  await expect(page.getByTestId('approve-next')).toBeDisabled()
  await page.getByTestId('approve-variant-input').fill('minimal')
  await expect(page.getByTestId('approve-next')).toBeEnabled()
  await page.getByTestId('approve-cancel').click()
  await expect(dialog).not.toBeVisible()

  // 2. Image with rootfsUuid (img-none-raid): checkbox enabled, confirm page shows full SHA512 and hash notice
  await page.getByTestId('glance-approve-img-none-raid').click()
  await expect(page.getByTestId('approve-distro-input')).toHaveValue('Rocky')
  await expect(page.getByTestId('approve-raid1-checkbox').locator('input')).toBeEnabled()
  await page.getByTestId('approve-variant-input').fill('driver-ready')
  await page.getByTestId('approve-raid1-checkbox').click()
  await page.getByTestId('approve-next').click()

  await expect(page.getByTestId('approve-step-confirm')).toBeVisible()
  await expect(page.getByTestId('approve-confirm-sha512')).toHaveText(shaB)
  await expect(page.getByTestId('approve-hash-notice')).toContainText('部署前仍會核對此雜湊')

  const prevGlanceCalls = c.glanceCalls
  const prevRefreshCalls = c.imagesRefreshCalls
  await page.getByTestId('approve-submit').click()
  await expect(dialog).not.toBeVisible()

  expect(c.approvePayloads).toEqual([
    { imageId: 'img-none-raid', distro: 'Rocky', variant: 'driver-ready', raid1: true },
  ])
  await expect.poll(() => c.glanceCalls).toBe(prevGlanceCalls + 1)
  await expect.poll(() => c.imagesRefreshCalls).toBe(prevRefreshCalls + 1)
  await expect(page.getByTestId('glance-status-img-none-raid')).toHaveText('已核准')
})

test('approve error displays business reason inside dialog without closing', async ({ page }) => {
  await setupApp(page, { approveError: '此映像架構不符合白名單規範' })
  await page.getByTestId('glance-approve-img-none-raid').click()
  await page.getByTestId('approve-variant-input').fill('driver-ready')
  await page.getByTestId('approve-next').click()
  await page.getByTestId('approve-submit').click()

  await expect(page.getByTestId('approve-dialog-error')).toContainText('此映像架構不符合白名單規範')
  await expect(page.getByTestId('glance-approve-dialog')).toBeVisible()
})

test('revoke requires secondary confirmation, reloads list on confirm, and shows error on conflict', async ({ page }) => {
  const c = await setupApp(page)
  await page.getByTestId('glance-revoke-img-approved').click()
  const box = page.locator('.el-message-box')
  await expect(box).toBeVisible()
  await box.getByRole('button', { name: '取消' }).click()
  expect(c.revokeIds).toEqual([])

  await page.getByTestId('glance-revoke-img-approved').click()
  await expect(box).toBeVisible()
  const prevCalls = c.glanceCalls
  await box.getByRole('button', { name: '確定撤銷' }).click()
  await expect.poll(() => c.revokeIds).toEqual(['img-approved'])
  await expect.poll(() => c.glanceCalls).toBe(prevCalls + 1)
  await expect(page.getByTestId('glance-status-img-approved')).toHaveText('已撤銷')

  // Conflict / active job error on revoke
  c.glanceImages.find(i => i.id === 'img-approved')!.approval = 'approved'
  await page.getByTestId('glance-refresh').click()
  await expect(page.getByTestId('glance-revoke-img-approved')).toBeVisible()
  c.revokeError = '仍有進行中的部署工作使用此映像，暫不可撤銷'
  await page.getByTestId('glance-revoke-img-approved').click()
  await page.locator('.el-message-box').getByRole('button', { name: '確定撤銷' }).click()
  await expect(page.getByTestId('glance-error')).toContainText('仍有進行中的部署工作使用此映像，暫不可撤銷')
})

test('handles loading, empty list, error alert, and manual refresh', async ({ page }) => {
  // Error then recover via refresh with visible loading indicator
  const c = await setupApp(page, { glanceImages: [], glanceError: '無法連線 Glance 服務', glanceDelayMs: 300 })
  await expect(page.getByTestId('glance-refresh')).toBeDisabled()
  await expect(page.getByTestId('glance-error')).toContainText('無法連線 Glance 服務')

  c.glanceError = ''
  await page.getByTestId('glance-refresh').click()
  await expect(page.getByTestId('glance-error')).toHaveCount(0)
  await expect(page.getByTestId('glance-table')).toContainText('沒有 Glance 映像')
})

test('English dark theme at 390px renders Glance table and approve dialog without Chinese or horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupApp(page)
  await page.getByTestId('language-toggle').click()
  await page.getByTestId('theme-toggle').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  const panel = page.getByTestId('glance-panel')
  await expect(panel).toContainText('Glance Images')
  await expect(panel).toContainText('Built-in')
  await expect(panel).toContainText('Approved')
  await expect(panel).toContainText('Revoked')
  await expect(panel).toContainText('Unapproved')
  await expect(panel).not.toContainText(noHan)
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1)

  // Open dialog on image without rootfsUuid -> check hint + form in English dark 390px
  await page.getByTestId('glance-approve-img-revoked').click()
  const dialog = page.getByTestId('glance-approve-dialog')
  await expect(dialog).toContainText('Image has no rootfs_uuid; single-disk deployment only')
  await expect(dialog).not.toContainText(noHan)
  await expect(page.getByTestId('approve-distro-input')).toHaveValue('Rocky')
  await page.getByTestId('approve-variant-input').fill('minimal')
  await page.getByTestId('approve-next').click()
  await expect(dialog).toContainText('This hash will still be verified before deployment')
  await expect(dialog).not.toContainText(noHan)
  await expect.poll(() =>
    dialog.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return Math.max(rect.right - window.innerWidth, -rect.left, el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - window.innerWidth)
    }),
  ).toBeLessThanOrEqual(1)
})
