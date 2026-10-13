import { afterEach, describe, expect, it, vi } from 'vitest'
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })
describe('offline client guard and explicit dispatch', () => {
  it('requires the simulator handshake before any write', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { offlineApi } = await import('../../src/offline/client')
    await expect(offlineApi.register('sim-local')).rejects.toThrow('未連線')
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('rejects a non-simulator server and no JSON preview reply', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ mode: 'LIVE', nonce: 'not-real' }))))
    const { offlineApi } = await import('../../src/offline/client')
    await expect(offlineApi.connect()).rejects.toThrow('非離線服務')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>static preview</html>')))
    await expect(offlineApi.connect()).rejects.toThrow('不是 JSON')
  })
  it('network outcome unknown never automatically resubmits with a new key', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ mode: 'OFFLINE_SIMULATOR_ONLY', nonce: 'synthetic-local-nonce' }))).mockRejectedValueOnce(new Error('synthetic timeout'))
    vi.stubGlobal('fetch', fetchMock)
    const { offlineApi } = await import('../../src/offline/client')
    await offlineApi.connect()
    await expect(offlineApi.submit({ id: 'sim-plan-test' } as never, { id: 'sim-approval-test' } as never, 'stable-key-123')).rejects.toThrow('不自動重送')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', headers: { 'idempotency-key': 'stable-key-123', 'x-offline-actor': 'operator', 'x-offline-nonce': 'synthetic-local-nonce' } })
  })
  it('server role errors are surfaced without repeated mutations', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ mode: 'OFFLINE_SIMULATOR_ONLY', nonce: 'synthetic-local-nonce' }))).mockResolvedValueOnce(new Response(JSON.stringify({ error: 'ACCESS_DENIED' }), { status: 403 }))
    vi.stubGlobal('fetch', fetchMock)
    const { offlineApi, offlineActor } = await import('../../src/offline/client')
    await offlineApi.connect(); offlineActor.value = 'viewer'
    await expect(offlineApi.register('sim-denied')).rejects.toThrow('ACCESS_DENIED')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ headers: { 'x-offline-actor': 'viewer' } })
  })
})
