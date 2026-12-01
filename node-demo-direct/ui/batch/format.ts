// Shared batch formatting helpers (S1). Callers pass their own tr() so the
// module stays free of Vue/i18n imports and remains directly testable from node.
// Issue/result formatting needs the shared reason table and therefore lives in
// ./labels.ts; this file keeps only the table-independent helpers (node's TS
// type-stripping resolves no extensionless relative imports, and vue-tsc forbids
// .ts extensions — so cross-module imports are avoided entirely for now).

export type Tr = (source: string, params?: Record<string, string | number>) => string

// Error sanitisation moved from BatchAutoDeployDialog.vue. Network/JSON errors
// and parser exceptions must never show raw provider or exception text.
export function formatResultError(err: unknown, tr: Tr): string {
  if (err instanceof TypeError || err instanceof SyntaxError) {
    return tr('操作未完成；無法連線或回應格式異常，請檢查目前狀態，不要重複送出。')
  }
  if (err instanceof Error) {
    const msg = err.message
    if (!msg || /^(Failed to fetch|NetworkError|Load failed|Unexpected token|JSON\.parse|AbortError)/i.test(msg)) {
      return tr('操作未完成；無法連線或回應格式異常，請檢查目前狀態，不要重複送出。')
    }
    return tr(msg)
  }
  return tr('操作未完成；請查看目前狀態，不要重複送出。')
}

export function fmtTime(value: string | null | undefined, tr: Tr, locale: () => 'zh-TW' | 'en'): string {
  if (!value) return '—'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return '—'
  return new Date(parsed).toLocaleString(locale() === 'en' ? 'en-US' : 'zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
  }) + ' (UTC+8)'
}

// Single-disk label shared across batch dialogs (S6 will adopt it; exported
// now so the next slice can switch call sites without reshaping this module).
// Format matches the single-node flow: model · serial · full WWN.
export function diskLabel(
  wwn: string,
  disks: Array<{ wwn: string; model: string; serial: string }>,
): string {
  const disk = disks.find(d => d.wwn === wwn)
  return disk ? `${disk.model} · ${disk.serial} · ${disk.wwn}` : wwn
}
