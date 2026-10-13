import { describe, it, expect } from 'vitest'
import { createProvider } from '../../src/data/provider'
const nodeId = '6c6bcdc0-f16c-4937-bd91-e8fd60f2075b'
const snapshot = () => createProvider('normal', 0, 'snapshot')
describe('whitelisted historical local import', () => {
  it('separates snapshots from synthetic seeds and never invents current readiness', async () => {
    const p = snapshot()
    const assets = await p.listAssets()
    expect(assets).toMatchObject({ ok: true, data: { items: [{ name: 'aidchulk03（歷史匯入）', node_id: nodeId, maintenance: null, states: { provision_state: { raw: null }, power_observation: { raw: 'On', stale: true } } }] } })
    expect(assets.ok && assets.data.items).toHaveLength(1)
    expect(await p.getNode(nodeId)).toMatchObject({ ok: true, data: { overall_readiness: 'stale', workload_ready: false, historical_job_ids: [] } })
    expect(await p.getNode('syn-node-101')).toMatchObject({ ok: false })
    expect(await createProvider().getNode(nodeId)).toMatchObject({ ok: false })
    const eligibility = await p.getEligibility(nodeId)
    expect(eligibility.ok && eligibility.data.operations.every(op => !op.allowed)).toBe(true)
  })
  it('imports only six surviving images; UUID/hash retained, version not fabricated', async () => {
    const images = await snapshot().listImages()
    if (!images.ok) throw Error('expected images')
    expect(images.data.items).toHaveLength(6)
    expect(images.data.items.filter(image => image.purpose === 'os')).toHaveLength(4)
    for (const image of images.data.items) {
      expect(image.version).toBeNull()
      expect(image.digest).toMatch(/^sha512:[a-f0-9]{128}$/)
      expect(image.snapshot?.source_observed_at).toContain('2026-10-07')
    }
    expect(await snapshot().listTemplateVersions()).toMatchObject({ ok: true, data: { items: [] } })
  })
  it('preserves historical resync instead of asserting completion; no secrets/raw export', async () => {
    const inventory = await snapshot().getInventory(nodeId)
    expect(inventory).toMatchObject({ ok: true, data: { sync: 'pending' } })
    expect(inventory.ok && inventory.data.current_raid).toContain('24.3%')
    const raw = JSON.stringify(await Promise.all([snapshot().listAssets(), snapshot().getNode(nodeId), snapshot().getInventory(nodeId), snapshot().listImages()]))
    for (const excluded of ['SerialNumber', 'BH48G', 'expected_ssh_key', 'console_password', 'driver_info', 'a47bc9e', 'owner_specified']) expect(raw).not.toContain(excluded)
  })
  it('still guards local reads and isolates cursor namespaces', async () => {
    expect(await createProvider('denied', 0, 'snapshot').getNode(nodeId)).toMatchObject({ ok: false, kind: 'denied' })
    const page = await createProvider().listAssets({ limit: 1 })
    if (!page.ok) throw Error('expected synthetic page')
    expect(await snapshot().listAssets({ after: page.data.next_after })).toMatchObject({ ok: false, kind: 'invalid-cursor' })
  })
})
