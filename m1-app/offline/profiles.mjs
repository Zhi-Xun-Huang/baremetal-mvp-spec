// Offline-only candidate timeout/acceptance profiles; immutable seeds, not a publishing API.
import { DomainError, shape } from './policy.mjs'

const TIMEOUT_KEYS = ['plan_ttl_ms', 'state_max_age_ms', 'inventory_max_age_ms', 'step_timeout_ms']
const ACCEPTANCE_KEYS = ['mandatory_checks', 'require_raid_sync']
const MANDATORY_CHECKS = Object.freeze(Array.from({ length: 12 }, (_, i) => 'AX-' + String(i + 1).padStart(2, '0')))
const TIMEOUT_BOUNDS = Object.freeze({
  plan_ttl_ms: [60000, 900000],
  state_max_age_ms: [60000, 900000],
  inventory_max_age_ms: [60000, 900000],
  step_timeout_ms: [1000, 300000],
})

function isBoundedSafeInteger(value, min, max) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function validateTimeout(content) {
  shape(content, TIMEOUT_KEYS, TIMEOUT_KEYS)
  for (const key of TIMEOUT_KEYS) {
    const [min, max] = TIMEOUT_BOUNDS[key]
    if (!isBoundedSafeInteger(content[key], min, max)) throw new DomainError('PROFILE_INVALID')
  }
  return structuredClone(content)
}

function validateAcceptance(content) {
  shape(content, ACCEPTANCE_KEYS, ACCEPTANCE_KEYS)
  if (JSON.stringify(content.mandatory_checks) !== JSON.stringify(MANDATORY_CHECKS)) throw new DomainError('MANDATORY_CHECKS_REQUIRED')
  if (content.require_raid_sync !== true) throw new DomainError('MANDATORY_CHECKS_REQUIRED')
  return structuredClone(content)
}

export function validateProfile(kind, content) {
  if (kind === 'timeout') return validateTimeout(content)
  if (kind === 'acceptance') return validateAcceptance(content)
  throw new DomainError('SCHEMA_INVALID')
}

function profileRecord(id, kind, content) {
  return Object.freeze({
    id,
    kind,
    version: 1,
    content: deepFreeze(validateProfile(kind, content)),
    qualification: 'offline-candidate-only',
  })
}

export const profileDefaults = Object.freeze([
  profileRecord('sim-timeout-default-v1', 'timeout', {
    plan_ttl_ms: 900000,
    state_max_age_ms: 900000,
    inventory_max_age_ms: 900000,
    step_timeout_ms: 300000,
  }),
  profileRecord('sim-timeout-short-v1', 'timeout', {
    plan_ttl_ms: 900000,
    state_max_age_ms: 900000,
    inventory_max_age_ms: 900000,
    step_timeout_ms: 30000,
  }),
  profileRecord('sim-acceptance-basic-v1', 'acceptance', {
    mandatory_checks: [...MANDATORY_CHECKS],
    require_raid_sync: true,
  }),
])
