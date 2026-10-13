import { mount, flushPromises } from '@vue/test-utils'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRouter, createWebHistory, type Router } from 'vue-router'
import { scenario } from '../../src/app/context'
import { redactSyntheticLog } from '../../src/domain/format'
import type { ListQuery, ReadonlyProvider, Scenario } from '../../src/domain/models'
import CatalogPage from '../../src/pages/CatalogPage.vue'
import JobDetailPage from '../../src/pages/JobDetailPage.vue'
import JobTimeline from '../../src/components/JobTimeline.vue'

type ProviderRecord = { jobEvents: Array<[string, number | null]>; images: number; templates: number }
// Local-only observation of provider reads; pages still see the real synthetic provider.
const providerCalls = vi.hoisted(() => [] as { jobEvents: Array<[string, number | null]>; images: number; templates: number }[])
vi.mock('../../src/data/provider', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/data/provider')>()
  return {
    ...actual,
    createProvider: (scenario?: Scenario, delayMs?: number): ReadonlyProvider => {
      const inner = actual.createProvider(scenario, delayMs)
      const record: ProviderRecord = { jobEvents: [], images: 0, templates: 0 }
      providerCalls.push(record)
      return Object.freeze({
        ...inner,
        listImages: (query?: ListQuery) => { record.images++; return inner.listImages(query) },
        listTemplateVersions: (query?: ListQuery) => { record.templates++; return inner.listTemplateVersions(query) },
        getJobEvents: (jobId: string, cursor: number | null = null) => { record.jobEvents.push([jobId, cursor]); return inner.getJobEvents(jobId, cursor) },
      })
    },
  }
})

// Pages rely on app-level Element Plus registration; tests mount pages directly with minimal local stubs.
const stubComponents = {
  ElTag: { name: 'ElTag', template: '<span><slot /></span>' },
  ElAlert: { name: 'ElAlert', props: ['title', 'type', 'closable'], template: '<div role="alert">{{ title }}</div>' },
  ElEmpty: { name: 'ElEmpty', props: ['description'], template: '<div role="status">{{ description }}</div>' },
  ElTimeline: { name: 'ElTimeline', template: '<div><slot /></div>' },
  ElTimelineItem: { name: 'ElTimelineItem', props: ['timestamp'], template: '<div><small>{{ timestamp }}</small><slot /></div>' },
  ElButton: { name: 'ElButton', template: '<button type="button"><slot /></button>' },
  ElDrawer: { name: 'ElDrawer', props: ['modelValue', 'title', 'destroyOnClose'], template: '<div v-if="modelValue"><slot /></div>' },
}

function makeRouter(): Router {
  return createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/machines', component: { template: '<div />' } },
      { path: '/machines/:assetId', component: { template: '<div />' } },
      { path: '/catalog', component: CatalogPage },
      { path: '/jobs/:jobId', component: JobDetailPage },
    ],
  })
}

async function mountPage(page: 'catalog' | 'job', jobId = 'syn-job-failed') {
  const router = makeRouter()
  await router.push(page === 'catalog' ? '/catalog' : '/jobs/' + jobId)
  await router.isReady()
  const wrapper = mount(page === 'catalog' ? CatalogPage : JobDetailPage, { global: { plugins: [router], components: stubComponents } })
  await flushPromises()
  return wrapper
}

function assertNoActionEntries(wrapper: { findAll: (sel: string) => { text(): string }[] }, banned: string[]) {
  const labels = [...wrapper.findAll('button'), ...wrapper.findAll('a')].map(item => item.text().toLowerCase())
  for (const label of labels) for (const word of banned) expect(label).not.toContain(word)
}

beforeEach(() => {
  // Cycle the scenario so the cached provider computed re-evaluates and each mount records fresh calls.
  scenario.value = 'loading'
  scenario.value = 'normal'
  providerCalls.length = 0
})

describe('S-03 catalog page', () => {
  it('shows image and template tabs with identity fields and separated purposes', async () => {
    const wrapper = await mountPage('catalog')
    expect(wrapper.find('[data-testid="catalog"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('未驗證（非 qualified）')
    const imageList = wrapper.find('[data-testid="catalog-image-list"]')
    expect(imageList.findAll('li')).toHaveLength(4)
    expect(imageList.text()).toContain('IPA kernel（部署代理核心）')
    expect(imageList.text()).toContain('IPA ramdisk（部署代理根檔案系統）')
    expect(imageList.text()).toContain('OS 映像（安裝作業系統）')
    expect(wrapper.text()).toContain('syn-glance-os-1')
    expect(wrapper.text()).toContain('syn-digest-kernel')
    await wrapper.find('[data-testid="catalog-tab-template"]').trigger('click')
    const templateList = wrapper.find('[data-testid="catalog-template-list"]')
    expect(templateList.findAll('li')).toHaveLength(2)
    expect(templateList.text()).toContain('profile_publication=null')
    expect(templateList.text()).toContain('狀態未知／未決')
  })

  it('opens a summary drawer, shows no mutation entries, and closes', async () => {
    const wrapper = await mountPage('catalog')
    await wrapper.find('[data-testid="catalog-image-list"] button').trigger('click')
    const drawer = wrapper.find('[data-testid="catalog-drawer"]')
    expect(drawer.exists()).toBe(true)
    expect(drawer.text()).toContain('UUID：syn-glance-os-1')
    expect(drawer.text()).toContain('資格未驗證')
    assertNoActionEntries(wrapper, ['upload', 'download', 'publish', 'draft', '上傳', '下載', '發布', '編輯'])
    await drawer.find('button').trigger('click')
    expect(wrapper.find('[data-testid="catalog-drawer"]').exists()).toBe(false)
  })

  it('filters locally by purpose and search without extra provider reads', async () => {
    const wrapper = await mountPage('catalog')
    const record = providerCalls.at(-1)!
    expect(record.images).toBe(1)
    expect(record.templates).toBe(1)
    await wrapper.find('[data-testid="catalog-purpose-filter"]').setValue('ipa')
    expect(wrapper.find('[data-testid="catalog-image-list"]').findAll('li')).toHaveLength(2)
    expect(record.images).toBe(1)
    await wrapper.find('[data-testid="catalog-purpose-filter"]').setValue('all')
    await wrapper.find('[data-testid="catalog-search"]').setValue('ARM')
    expect(wrapper.find('[data-testid="catalog-image-list"]').findAll('li')).toHaveLength(1)
    await wrapper.find('[data-testid="catalog-search"]').setValue('no-such-entry')
    expect(wrapper.text()).toContain('沒有符合條件的映像')
    expect(record.images).toBe(1)
  })

  it('loading scenario shows an explicit loading status before data arrives', async () => {
    vi.useFakeTimers()
    try {
      scenario.value = 'loading'
      const router = makeRouter()
      await router.push('/catalog')
      await router.isReady()
      const wrapper = mount(CatalogPage, { global: { plugins: [router], components: stubComponents } })
      expect(wrapper.text()).toContain('載入合成目錄資料中…')
      await vi.advanceTimersByTimeAsync(1600)
      vi.useRealTimers()
      await flushPromises()
      expect(wrapper.find('[data-testid="catalog-image-list"]').exists()).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it.each<Scenario>(['denied', 'scope-unknown', 'read-error'])('%s clears list and drawer with a generic read-error', async kind => {
    scenario.value = kind
    const wrapper = await mountPage('catalog')
    expect(wrapper.find('[data-testid="read-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="catalog-image-list"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="catalog-drawer"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('syn-glance-os-1')
    expect(wrapper.text()).not.toContain('syn-template-config')
  })

  it('empty scenario shows an explicit empty state and keeps no rows', async () => {
    scenario.value = 'empty'
    const wrapper = await mountPage('catalog')
    expect(wrapper.text()).toContain('沒有符合條件的映像')
    expect(wrapper.find('[data-testid="catalog-image-list"]').exists()).toBe(false)
  })

  it('renamed-image keeps UUID/version/digest identity unchanged', async () => {
    scenario.value = 'renamed-image'
    const wrapper = await mountPage('catalog')
    const list = wrapper.find('[data-testid="catalog-image-list"]')
    expect(list.text()).toContain('（展示改名）')
    expect(list.text()).toContain('syn-glance-os-1')
    expect(list.text()).toContain('syn-digest-os-1')
  })
})

describe('S-04 job detail page', () => {
  it('shows failed job summary with links to asset and linked recovery; no mutation entries', async () => {
    const wrapper = await mountPage('job')
    expect(wrapper.find('[data-testid="job-detail"]').exists()).toBe(true)
    const summary = wrapper.find('.job-summary')
    expect(summary.text()).toContain('failed')
    expect(summary.text()).toContain('原任務失敗永久保留為 failed')
    expect(wrapper.find('.job-asset-link').attributes('href')).toContain('/machines/syn-asset-001')
    expect(wrapper.findAll('a').map(a => a.attributes('href')).join(' ')).toContain('/jobs/syn-job-recovery')
    expect(wrapper.text()).toContain('返回機器列表（保留篩選）')
    assertNoActionEntries(wrapper, ['重新部署', '重試', '停止', '取消', 'retry', 'submit', 'cancel', 'console', 'reconcile', '送出'])
  })

  it('follows numeric next_after page by page until null, ordered by event_seq', async () => {
    const wrapper = await mountPage('job')
    const record = providerCalls.at(-1)!
    // Provider returns one event per page: initial null cursor, then event_seq cursor, then terminal null.
    expect(record.jobEvents).toEqual([['syn-job-failed', null], ['syn-job-failed', 1]])
    const text = wrapper.text()
    expect(text).toContain('event_seq 1')
    expect(text).toContain('event_seq 2')
    expect(text.indexOf('event_seq 1')).toBeLessThan(text.indexOf('event_seq 2'))
    expect(text).not.toContain('更多事件')
    expect(wrapper.find('[data-testid="job-events-truncated"]').exists()).toBe(false)
  })

  it('separates source observation and received times; masked log renders as text only', async () => {
    const wrapper = await mountPage('job')
    const text = wrapper.text()
    expect(text).toContain('來源觀察')
    expect(text).toContain('接收：')
    expect(text).toContain('[REDACTED]')
    expect(text).not.toContain('SYNTHETIC_SECRET_DEMO_TOKEN')
    expect(wrapper.html()).not.toContain('<script')
    expect(wrapper.find('script').exists()).toBe(false)
  })

  it('keeps unknown outcome with fence held and no fabricated overall percentage', async () => {
    const wrapper = await mountPage('job', 'syn-job-unknown')
    const summary = wrapper.find('.job-summary')
    expect(summary.text()).toContain('unknown（無法確認結果；不得視為成功）')
    expect(wrapper.text()).toContain('fence 維持保留')
    expect(wrapper.text()).toContain('進度 unknown；沒有總體百分比')
    expect(wrapper.text()).not.toContain('measured 100')
  })

  it('shows linked recovery success without overwriting the original failed job', async () => {
    const recovery = await mountPage('job', 'syn-job-recovery')
    expect(recovery.find('.job-summary').text()).toContain('linked original job')
    expect(recovery.text()).toContain('原任務仍保持 failed')
    const original = await mountPage('job', 'syn-job-failed')
    expect(original.find('.job-summary').text()).toContain('failed')
    expect(original.find('.job-summary').text()).not.toContain('succeeded')
  })

  it('preserves the entry query filter when navigating back to the list', async () => {
    const router = makeRouter()
    await router.push({ path: '/jobs/syn-job-failed', query: { location: 'LAB-A' } })
    await router.isReady()
    const wrapper = mount(JobDetailPage, { global: { plugins: [router], components: stubComponents } })
    await flushPromises()
    await wrapper.find('.job-back').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/machines?location=LAB-A')
  })

  it.each<Scenario>(['denied', 'scope-unknown'])('%s clears old job identifiers and shows a generic error', async kind => {
    scenario.value = kind
    const wrapper = await mountPage('job')
    expect(wrapper.find('[data-testid="read-error"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('syn-job-failed')
    expect(wrapper.text()).not.toContain('syn-asset-001')
    expect(wrapper.find('.job-summary').exists()).toBe(false)
  })

  it('read-error and unknown job id give explicit error and not-found states', async () => {
    scenario.value = 'read-error'
    const failed = await mountPage('job')
    expect(failed.find('[data-testid="read-error"]').exists()).toBe(true)
    scenario.value = 'normal'
    const missing = await mountPage('job', 'syn-job-not-in-seed')
    expect(missing.text()).toContain('找不到這個任務')
    expect(missing.text()).not.toContain('syn-job-failed')
  })
})

describe('JobTimeline direct rendering', () => {
  it('keeps masked log text as interpolated text, never executable HTML', () => {
    // Masking is the provider's job (redactSyntheticLog); the component must only escape-render text.
    const masked = redactSyntheticLog('<b>SYNTHETIC_SECRET_X</b>')
    const wrapper = mount(JobTimeline, {
      global: { components: stubComponents },
      props: {
        steps: [{ name: 'boot_instance', result: 'failed', elapsed_seconds: 60, measured_percent: null }],
        events: [{ event_id: 'e1', job_id: 'j1', event_seq: 1, source_observed_at: null, received_at_utc: '2026-10-13T01:59:00Z', message: masked }],
      },
    })
    expect(wrapper.text()).toContain('<b>')
    expect(wrapper.find('b').exists()).toBe(false)
    expect(wrapper.text()).toContain('[REDACTED]')
    expect(wrapper.text()).not.toContain('SYNTHETIC_SECRET_X')
  })
})
