export function isPrivateV4(value: string): boolean {
  return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)
    && value.split('.').every(n => Number(n) <= 255)
    && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(value)
}

export function parseIpv4(ip: string): [number, number, number, number] | null {
  const trimmed = ip.trim()
  const parts = trimmed.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map(p => Number(p))
  if (nums.some((n, idx) => isNaN(n) || n < 0 || n > 255 || String(n) !== parts[idx])) return null
  return nums as [number, number, number, number]
}
