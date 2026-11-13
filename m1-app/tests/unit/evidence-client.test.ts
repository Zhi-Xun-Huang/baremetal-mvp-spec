import { afterEach, describe, expect, it, vi } from 'vitest'
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })
describe('delivery evidence transport shares the original session and never replays mutations', () => {
  it('GET uses encoded deployment path without performing a write or handshake', async () => {
    const mock = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', mock)
    const { evidenceApi } = await import('../../src/offline/evidence-client')
    await evidenceApi.get('sim-deployment/a')
    expect(mock).toHaveBeenCalledTimes(1)
    expect(mock.mock.calls[0]?.[0]).toBe('/offline-api/v1/delivery-evidence/sim-deployment%2Fa')
    expect(mock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' })
  })
  it('cannot observe or signoff before the shared session is connected', async () => {
    const mock = vi.fn(); vi.stubGlobal('fetch', mock)
    const { evidenceApi } = await import('../../src/offline/evidence-client')
    await expect(evidenceApi.observe('sim-deployment-a', { scenario:'complete', expected_binding_digest:'sha256:synthetic' }, 'evidence-client-key')).rejects.toThrow('未連線')
    await expect(evidenceApi.signoff('sim-deployment-a', { report_id:'sim-report-a', digest:'sha256:synthetic', expected_binding_digest:'sha256:synthetic' })).rejects.toThrow('未連線')
    expect(mock).not.toHaveBeenCalled()
  })
  it('observe sends only explicit scenario, shared actor/nonce and one stable request key', async () => {
    const mock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ mode:'OFFLINE_SIMULATOR_ONLY', nonce:'synthetic-evidence-nonce' }))).mockRejectedValueOnce(new Error('timeout'))
    vi.stubGlobal('fetch', mock)
    const { offlineApi, offlineActor } = await import('../../src/offline/client')
    const { evidenceApi } = await import('../../src/offline/evidence-client')
    await offlineApi.connect(); offlineActor.value = 'operator'
    const input = { scenario:'raid_syncing', expected_binding_digest:'sha256:synthetic' }
    await expect(evidenceApi.observe('sim-deployment-a', input, 'evidence-client-key')).rejects.toThrow('不自動重送')
    expect(mock).toHaveBeenCalledTimes(2)
    expect(mock.mock.calls[1]?.[1]).toMatchObject({ method:'POST', body:JSON.stringify(input), headers:{ 'x-offline-actor':'operator', 'x-offline-nonce':'synthetic-evidence-nonce', 'idempotency-key':'evidence-client-key' } })
  })
  it('signoff binds exact report and surfaces rejection without a second attempt', async () => {
    const mock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ mode:'OFFLINE_SIMULATOR_ONLY', nonce:'synthetic-evidence-nonce' }))).mockResolvedValueOnce(new Response(JSON.stringify({ error:'EVIDENCE_REPORT_CHANGED' }), { status:409 }))
    vi.stubGlobal('fetch', mock)
    const { offlineApi, offlineActor } = await import('../../src/offline/client')
    const { evidenceApi } = await import('../../src/offline/evidence-client')
    await offlineApi.connect(); offlineActor.value = 'approver'
    const input = { report_id:'sim-report-a', digest:'sha256:report', expected_binding_digest:'sha256:binding' }
    await expect(evidenceApi.signoff('sim-deployment-a', input)).rejects.toThrow('EVIDENCE_REPORT_CHANGED')
    expect(mock).toHaveBeenCalledTimes(2)
    expect(mock.mock.calls[1]?.[1]).toMatchObject({ body:JSON.stringify(input), headers:{ 'x-offline-actor':'approver' } })
  })
  it('a malformed JSON error body remains a platform error rather than a null-property exception', async () => {
    const mock = vi.fn().mockResolvedValue(new Response('null', { status:503 }))
    vi.stubGlobal('fetch', mock)
    const { evidenceApi } = await import('../../src/offline/evidence-client')
    await expect(evidenceApi.list()).rejects.toThrow('OFFLINE_API_ERROR')
    expect(mock).toHaveBeenCalledTimes(1)
  })
})
