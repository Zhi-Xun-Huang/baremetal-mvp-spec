import type { Observation } from './models'
export const referenceClock = '2026-10-13T02:00:00Z'
export const staleAfterMs = 5 * 60 * 1000 // Mock display threshold only; not a real SLA.
export function formatTime(value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'unknown（時間未知）'
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value)) + ' Asia/Taipei'
}
export function freshness(value: Observation): 'unknown' | 'stale' | 'fresh' {
  if (!value.source_observed_at) return 'unknown'
  const age = Date.parse(referenceClock) - Date.parse(value.source_observed_at)
  if (!Number.isFinite(age) || age < 0) return 'unknown'
  return value.stale || age > staleAfterMs ? 'stale' : 'fresh'
}
export function redactSyntheticLog(value: string): string {
  return value.replace(/SYNTHETIC_SECRET_[A-Z0-9_]+/g, '[REDACTED]')
}
export function formatCapacity(bytes: number): string {
  return Number.isFinite(bytes) && bytes >= 0 ? (bytes / 1024 ** 3).toFixed(1) + ' GiB' : 'unknown'
}
