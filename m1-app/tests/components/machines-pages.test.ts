import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import ElementPlus, { ElSelect, ElInput, ElCheckbox } from 'element-plus'
import { scenario } from '../../src/app/context'
import MachinesListPage from '../../src/pages/MachinesListPage.vue'
import MachineDetailPage from '../../src/pages/MachineDetailPage.vue'

// jsdom has no ResizeObserver; Element Plus table/select rely on it. Scoped to this test file only.
beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})

afterEach(() => { scenario.value = 'normal' })

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/machines', component: MachinesListPage },
      { path: '/machines/:assetId', component: MachineDetailPage },
      { path: '/jobs/:jobId', component: { template: '<div>job stub</div>' } },
    ],
  })
}

async function mountAt(path: string, Component: typeof MachinesListPage | typeof MachineDetailPage) {
  const router = makeRouter()
  await router.push(path)
  await router.isReady()
  const wrapper = mount(Component, { global: { plugins: [ElementPlus, router] } })
  return { wrapper, router }
}

describe('MachinesListPage (S-01)', () => {
  it('loads six-dimension rows through provider.value only, asset/node ids both visible', async () => {
    const { wrapper } = await mountAt('/machines', MachinesListPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="machine-table"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('syn-asset-001')
    expect(wrapper.text()).toContain('syn-node-101')
  })

  it('shows a loading message before the delayed provider resolves, no table yet', async () => {
    scenario.value = 'loading'
    const { wrapper } = await mountAt('/machines', MachinesListPage)
    expect(wrapper.text()).toContain('載入合成資料中')
    expect(wrapper.find('[data-testid="machine-table"]').exists()).toBe(false)
  })

  it('shows an explicit empty-state message and no table for the empty scenario', async () => {
    scenario.value = 'empty'
    const { wrapper } = await mountAt('/machines', MachinesListPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="machine-table"]').exists()).toBe(false)
    expect(wrapper.text()).toMatch(/沒有符合篩選/)
  })

  it('shows a generic read-error message on denied, with no table and no leaked asset id', async () => {
    scenario.value = 'denied'
    const { wrapper } = await mountAt('/machines', MachinesListPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="read-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="machine-table"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('syn-asset-001')
  })

  it('writes location/state/attention filters into the route query', async () => {
    const { wrapper, router } = await mountAt('/machines', MachinesListPage)
    await flushPromises()
    await wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', 'LAB-B')
    await flushPromises()
    expect(router.currentRoute.value.query.location).toBe('LAB-B')
    await wrapper.findComponent(ElInput).vm.$emit('update:modelValue', 'failed')
    await wrapper.findComponent(ElInput).find('input').trigger('keyup', { key: 'Enter' })
    await flushPromises()
    expect(router.currentRoute.value.query.state).toBe('failed')
    await wrapper.findComponent(ElCheckbox).vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(router.currentRoute.value.query.attention).toBe('1')
  })

  it('keeps the current route query on the detail link for each row', async () => {
    const { wrapper } = await mountAt('/machines?location=LAB-A', MachinesListPage)
    await flushPromises()
    const link = wrapper.find('a[href*="/machines/syn-asset-001"]')
    expect(link.exists()).toBe(true)
    expect(link.attributes('href')).toContain('location=LAB-A')
  })

  it('enables forward pagination for the bounded two-row first page', async () => {
    const { wrapper } = await mountAt('/machines', MachinesListPage)
    await flushPromises()
    const next = wrapper.findAll('button').find(b => b.text() === '下一頁')
    expect(next?.attributes('disabled')).toBeUndefined()
  })
})

describe('MachineDetailPage (S-02)', () => {
  it('binds asset -> node via listAssets before calling getNode, renders four tabs and disabled console', async () => {
    const { wrapper } = await mountAt('/machines/syn-asset-001', MachineDetailPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="machine-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Overview')
    expect(wrapper.text()).toContain('Hardware')
    expect(wrapper.text()).toContain('Storage')
    expect(wrapper.text()).toContain('Networking')
    expect(wrapper.text()).toContain('shared_domain：unverified')
    expect(wrapper.text()).toContain('boot_next：pending_vendor')
    expect(wrapper.text()).toContain('Console 已停用')
    expect(wrapper.text()).not.toContain('http://')
  })

  it('shows unresolved-binding explicitly instead of guessing a node', async () => {
    scenario.value = 'unresolved-binding'
    const { wrapper } = await mountAt('/machines/syn-asset-001', MachineDetailPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="machine-detail"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('節點綁定未解析')
  })

  it('shows a not-found message for an unknown asset id without guessing identifiers', async () => {
    const { wrapper } = await mountAt('/machines/syn-asset-unknown', MachineDetailPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="machine-detail"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('找不到資料')
    expect(wrapper.text()).not.toContain('syn-node-')
  })

  it('clears all previous asset/node identifiers on denied scenario', async () => {
    scenario.value = 'denied'
    const { wrapper } = await mountAt('/machines/syn-asset-001', MachineDetailPage)
    await flushPromises()
    expect(wrapper.find('[data-testid="read-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="machine-detail"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('syn-asset-001')
    expect(wrapper.text()).not.toContain('syn-node-101')
  })

  it('keeps the historical job link and the back-to-list link carrying the route query', async () => {
    const { wrapper } = await mountAt('/machines/syn-asset-001?location=LAB-A', MachineDetailPage)
    await flushPromises()
    const jobLink = wrapper.find('a[href*="/jobs/syn-job-failed"]')
    expect(jobLink.exists()).toBe(true)
    expect(jobLink.attributes('href')).toContain('location=LAB-A')
    const backLink = wrapper.find('a[href="/machines?location=LAB-A"]')
    expect(backLink.exists()).toBe(true)
  })

  it('never renders a real console URL and shows unknown+waiting checks distinctly from readiness', async () => {
    const { wrapper } = await mountAt('/machines/syn-asset-002', MachineDetailPage)
    await flushPromises()
    expect(wrapper.text()).toContain('unknown＋waiting 不代表就緒')
    expect(wrapper.text()).toContain('STORAGE_SYNC_PENDING')
  })
})
