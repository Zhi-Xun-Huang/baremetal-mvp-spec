import { createHash } from 'node:crypto'
export const MAX_BATCH_NODES = 8
export const MAX_BATCH_CONCURRENCY = 4
export const BATCH_PLAN_TTL_MS = 120_000
export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key))

export function batchError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => [key, canonical(value[key])]))
  return value
}

export function batchDigest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

