import type { DeploySubnetPool, DeploySubnetPoolIssue } from './client'

export function parseIpv4(raw: string): number | null {
  const value = raw.trim()
  if (!value) return null
  const parts = value.split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
    acc = (acc * 256) + octet
  }
  return acc
}

export function isValidIpv6(raw: string): boolean {
  const value = raw.trim()
  if (!value || !value.includes(':')) return false
  if (value.includes(':::')) return false
  const doubleColonParts = value.split('::')
  if (doubleColonParts.length > 2) return false
  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : []
  const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : []
  const groups = [...left, ...right]
  if (doubleColonParts.length === 1 && groups.length !== 8) return false
  if (doubleColonParts.length === 2 && groups.length >= 8) return false
  return groups.every(g => /^[0-9a-fA-F]{1,4}$/.test(g))
}

export function parseIpv6BigInt(raw: string): bigint | null {
  const value = raw.trim()
  if (!isValidIpv6(value)) return null
  const halves = value.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0) return null
  const full = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (full.length !== 8) return null
  let acc = 0n
  for (const group of full) {
    acc = (acc << 16n) + BigInt(parseInt(group, 16))
  }
  return acc
}

export function compareIps(a: string, b: string): number {
  const a4 = parseIpv4(a)
  const b4 = parseIpv4(b)
  if (a4 !== null && b4 !== null) return a4 - b4
  const a6 = parseIpv6BigInt(a)
  const b6 = parseIpv6BigInt(b)
  if (a6 !== null && b6 !== null) return a6 < b6 ? -1 : a6 > b6 ? 1 : 0
  return a.localeCompare(b)
}

export interface PoolDraftValidation {
  valid: boolean
  globalError: string
  rowErrors: string[][]
}

export function validatePoolDrafts(pools: DeploySubnetPool[], ipVersion = 4): PoolDraftValidation {
  if (!pools.length) {
    return { valid: false, globalError: '至少需要一段分配範圍', rowErrors: [] }
  }
  const rowErrors: string[][] = []
  let valid = true
  for (const pool of pools) {
    const errors: string[] = []
    const start = pool.start.trim()
    const end = pool.end.trim()
    if (!start) errors.push('請填寫起始 IP')
    if (!end) errors.push('請填寫結束 IP')

    if (ipVersion === 6) {
      const startBig = start ? parseIpv6BigInt(start) : null
      const endBig = end ? parseIpv6BigInt(end) : null
      if (start && startBig === null) errors.push('起始 IP 格式不正確')
      if (end && endBig === null) errors.push('結束 IP 格式不正確')
      if (startBig !== null && endBig !== null && startBig > endBig) {
        errors.push('起始 IP 不可大於結束 IP')
      }
    } else {
      const startNum = start ? parseIpv4(start) : null
      const endNum = end ? parseIpv4(end) : null
      if (start && startNum === null) errors.push('起始 IP 格式不正確')
      if (end && endNum === null) errors.push('結束 IP 格式不正確')
      if (startNum !== null && endNum !== null && startNum > endNum) {
        errors.push('起始 IP 不可大於結束 IP')
      }
    }

    if (errors.length > 0) valid = false
    rowErrors.push(errors)
  }
  return { valid, globalError: '', rowErrors }
}

export function isValidSingleIp(raw: string, ipVersion = 4): boolean {
  const value = raw.trim()
  if (!value) return false
  return ipVersion === 6 ? parseIpv6BigInt(value) !== null : parseIpv4(value) !== null
}

export function validateGatewayDraft(raw: string, originalGateway: string | null, ipVersion = 4): string {
  const value = raw.trim()
  if (!value) {
    return originalGateway && originalGateway.trim() ? '請填寫閘道 IP' : ''
  }
  return isValidSingleIp(value, ipVersion) ? '' : '閘道 IP 格式不正確'
}

export interface DnsDraftValidation {
  valid: boolean
  globalError: string
  rowErrors: string[]
}

export function validateDnsDrafts(entries: string[], ipVersion = 4, maxCount = 3): DnsDraftValidation {
  const globalError = entries.length > maxCount ? '最多只能設定 3 個 DNS 伺服器' : ''
  const seen = new Set<string>()
  const rowErrors: string[] = []
  let valid = !globalError
  for (const raw of entries) {
    const value = raw.trim()
    let err = ''
    if (!value) {
      err = '請填寫 DNS IP'
    } else if (!isValidSingleIp(value, ipVersion)) {
      err = 'DNS IP 格式不正確'
    } else {
      const norm = value.toLowerCase()
      if (seen.has(norm)) {
        err = 'DNS IP 重複'
      } else {
        seen.add(norm)
      }
    }
    if (err) valid = false
    rowErrors.push(err)
  }
  return { valid, globalError, rowErrors }
}

export function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export interface NormalizedPreviewSide {
  pools: DeploySubnetPool[]
  hasGateway: boolean
  gatewayIp: string | null
  hasDns: boolean
  dnsNameservers: string[]
}

export function normalizePreviewSnapshot(value: unknown, settings?: unknown): NormalizedPreviewSide {
  const extra = settings && typeof settings === 'object' ? (settings as Record<string, unknown>) : null
  const extraHasGateway = Boolean(extra && 'gatewayIp' in extra)
  const extraHasDns = Boolean(extra && 'dnsNameservers' in extra)
  const extraGateway = extra && typeof extra.gatewayIp === 'string' && extra.gatewayIp.trim() ? extra.gatewayIp : null
  const extraDns = extra && Array.isArray(extra.dnsNameservers)
    ? extra.dnsNameservers.filter((item): item is string => typeof item === 'string')
    : []

  if (Array.isArray(value)) {
    return {
      pools: normalizePoolList(value),
      hasGateway: extraHasGateway,
      gatewayIp: extraHasGateway ? extraGateway : null,
      hasDns: extraHasDns,
      dnsNameservers: extraHasDns ? extraDns : [],
    }
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const hasGateway = 'gatewayIp' in obj || extraHasGateway
    const hasDns = 'dnsNameservers' in obj || extraHasDns
    const gatewayIp = 'gatewayIp' in obj
      ? (typeof obj.gatewayIp === 'string' && obj.gatewayIp.trim() ? obj.gatewayIp : null)
      : extraGateway
    const dnsNameservers = 'dnsNameservers' in obj && Array.isArray(obj.dnsNameservers)
      ? obj.dnsNameservers.filter((item): item is string => typeof item === 'string')
      : extraDns
    return {
      pools: normalizePoolList(obj),
      hasGateway,
      gatewayIp,
      hasDns,
      dnsNameservers,
    }
  }
  return {
    pools: [],
    hasGateway: extraHasGateway,
    gatewayIp: extraHasGateway ? extraGateway : null,
    hasDns: extraHasDns,
    dnsNameservers: extraHasDns ? extraDns : [],
  }
}

export function normalizePoolList(value: unknown): DeploySubnetPool[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is DeploySubnetPool =>
        Boolean(item && typeof item === 'object' && typeof (item as DeploySubnetPool).start === 'string' && typeof (item as DeploySubnetPool).end === 'string'),
      )
      .map(item => ({ start: item.start, end: item.end }))
  }
  if (value && typeof value === 'object' && Array.isArray((value as { pools?: unknown }).pools)) {
    return normalizePoolList((value as { pools: unknown }).pools)
  }
  if (value && typeof value === 'object' && Array.isArray((value as { allocationPools?: unknown }).allocationPools)) {
    return normalizePoolList((value as { allocationPools: unknown }).allocationPools)
  }
  return []
}

export function isDigestMismatchText(code?: string | null, message?: string | null): boolean {
  const c = (code ?? '').trim()
  const m = (message ?? '').trim()
  if (/digest/i.test(c) || /STALE_?POOLS?|POOLS?_?CONFLICT/i.test(c)) return true
  if (/digest|expectedPoolsDigest|摘要|已被.*修改|範圍已變更/i.test(m)) return true
  return false
}

export function hasDigestMismatchIssue(errors?: DeploySubnetPoolIssue[] | null): boolean {
  if (!Array.isArray(errors)) return false
  return errors.some(issue => isDigestMismatchText(issue.code, issue.message))
}
