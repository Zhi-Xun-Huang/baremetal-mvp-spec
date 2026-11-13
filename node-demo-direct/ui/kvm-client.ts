import type { KvmSessionTicket } from '../contracts/demo-api'
import { demoHeaders } from './client'
// KVM session API (contracts/demo-api.ts, end of file). Credentials go out once in
// the POST body and are never stored here; the caller clears its own copy.
export const KVM_LOOPBACK_ONLY = 'KVM 登入只允許在 Demo 主機本機的瀏覽器進行。'
export class KvmRequestError extends Error { constructor(message: string, readonly status: number) { super(message) } }

// nodeId is the node on screen, sent explicitly so a selection change in flight cannot redirect the credentials.
export async function createKvmSession(username: string, password: string, nodeId: string): Promise<KvmSessionTicket> {
  const response = await fetch('/demo-api/kvm/session', { method: 'POST', headers: { ...demoHeaders(), 'X-Demo-Node': nodeId }, body: JSON.stringify({ username, password }) })
  // The LAN gateway may answer 403 with plain text, so never assume JSON on errors.
  const value = await response.json().catch(() => null) as (Partial<KvmSessionTicket> & { error?: string }) | null
  if (response.status === 403) throw new KvmRequestError(KVM_LOOPBACK_ONLY + (value?.error ? `（${value.error}）` : ''), 403)
  if (!response.ok) throw new KvmRequestError(value?.error ?? `KVM 登入失敗（HTTP ${response.status}）`, response.status)
  if (!value || typeof value.ticket !== 'string' || !value.ticket) throw new KvmRequestError('KVM 登入回應缺少連線票證', response.status)
  if (value.nodeUuid !== nodeId) { void closeKvmSession(value.ticket); throw new KvmRequestError('KVM 工作階段不屬於畫面上的節點，已關閉', response.status) }
  return { ticket: value.ticket, expiresAt: String(value.expiresAt ?? ''), bmcHost: String(value.bmcHost ?? ''), nodeUuid: value.nodeUuid }
}

// Best-effort, idempotent teardown; keepalive lets it outlive a closing page.
export async function closeKvmSession(ticket: string): Promise<void> {
  try { await fetch('/demo-api/kvm/close', { method: 'POST', headers: demoHeaders(), body: JSON.stringify({ ticket }), keepalive: true }) }
  catch { /* the server also tears down when the WebSocket closes */ }
}

export function streamUrl(ticket: string): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${location.host}/demo-api/kvm/stream?ticket=${encodeURIComponent(ticket)}`
}
