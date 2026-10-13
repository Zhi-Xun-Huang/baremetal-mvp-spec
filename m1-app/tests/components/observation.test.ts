import { mount } from '@vue/test-utils'
import { describe, it, expect } from 'vitest'
import ObservationCell from '../../src/components/ObservationCell.vue'
describe('observation cell', () => {
  it('escapes raw HTML and missing timestamp stays unknown', () => {
    const wrapper = mount(ObservationCell, { props: { value: { raw: '<img src=x onerror=alert(1)>', normalized: null, source: 'synthetic', source_observed_at: null, received_at_utc: '2026-10-13T01:59:00Z', stale: false } } })
    expect(wrapper.text()).toContain('<img')
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('unknown')
    expect(wrapper.find('.fresh').exists()).toBe(false)
  })
})
