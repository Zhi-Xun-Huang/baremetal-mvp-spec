import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DomainError } from '../policy.mjs'
import { profileDefaults, validateProfile } from '../profiles.mjs'

const CHECKS = Array.from({ length: 12 }, (_, index) => 'AX-' + String(index + 1).padStart(2, '0'))

function rejects(action, code, status = 422) {
  assert.throws(action, error => error instanceof DomainError && error.code === code && error.status === status)
}

function validTimeout(overrides = {}) {
  return { plan_ttl_ms: 900000, state_max_age_ms: 900000, inventory_max_age_ms: 900000, step_timeout_ms: 300000, ...overrides }
}

test('profileDefaults contains the three candidate records with exact ids, kinds and qualification', () => {
  assert.equal(profileDefaults.length, 3)
  const byId = Object.fromEntries(profileDefaults.map(record => [record.id, record]))
  assert.deepEqual(Object.keys(byId).sort(), ['sim-acceptance-basic-v1', 'sim-timeout-default-v1', 'sim-timeout-short-v1'])
  for (const record of profileDefaults) {
    assert.equal(record.version, 1)
    assert.equal(record.qualification, 'offline-candidate-only')
  }
  assert.equal(byId['sim-timeout-default-v1'].kind, 'timeout')
  assert.deepEqual(byId['sim-timeout-default-v1'].content, validTimeout({ step_timeout_ms: 300000 }))
  assert.equal(byId['sim-timeout-short-v1'].kind, 'timeout')
  assert.deepEqual(byId['sim-timeout-short-v1'].content, validTimeout({ step_timeout_ms: 30000 }))
  assert.equal(byId['sim-acceptance-basic-v1'].kind, 'acceptance')
  assert.deepEqual(byId['sim-acceptance-basic-v1'].content, { mandatory_checks: CHECKS, require_raid_sync: true })
})

test('profileDefaults and their content are deep frozen and immune to mutation attempts', () => {
  assert.equal(Object.isFrozen(profileDefaults), true)
  for (const record of profileDefaults) {
    assert.equal(Object.isFrozen(record), true)
    assert.equal(Object.isFrozen(record.content), true)
    assert.throws(() => { record.id = 'sim-mutated' })
    assert.throws(() => { record.content.plan_ttl_ms = 1 })
    if (record.kind === 'acceptance') {
      assert.equal(Object.isFrozen(record.content.mandatory_checks), true)
      assert.throws(() => record.content.mandatory_checks.push('AX-13'))
      assert.throws(() => { record.content.mandatory_checks[0] = 'AX-99' })
    }
  }
})

test('validateProfile accepts valid timeout content and returns a deep clone, not the original reference', () => {
  const input = validTimeout()
  const validated = validateProfile('timeout', input)
  assert.deepEqual(validated, input)
  assert.notEqual(validated, input)
  validated.plan_ttl_ms = 1
  assert.equal(input.plan_ttl_ms, 900000)
})

test('validateProfile accepts valid acceptance content and returns a deep clone, not the original reference', () => {
  const input = { mandatory_checks: [...CHECKS], require_raid_sync: true }
  const validated = validateProfile('acceptance', input)
  assert.deepEqual(validated, input)
  assert.notEqual(validated, input)
  assert.notEqual(validated.mandatory_checks, input.mandatory_checks)
  validated.mandatory_checks.pop()
  assert.deepEqual(input.mandatory_checks, CHECKS)
})

test('validateProfile rejects unknown kinds and non-object/array/scalar content', () => {
  rejects(() => validateProfile('sim-unknown-kind', validTimeout()), 'SCHEMA_INVALID')
  rejects(() => validateProfile(undefined, validTimeout()), 'SCHEMA_INVALID')
  rejects(() => validateProfile('', validTimeout()), 'SCHEMA_INVALID')
  for (const content of [null, undefined, [], 'sim-profile', 1, false]) {
    rejects(() => validateProfile('timeout', content), 'SCHEMA_INVALID')
    rejects(() => validateProfile('acceptance', content), 'SCHEMA_INVALID')
  }
})

test('validateProfile timeout rejects missing, extra and prototype-shaped keys', () => {
  const input = validTimeout()
  for (const key of Object.keys(input)) {
    const incomplete = { ...input }
    delete incomplete[key]
    rejects(() => validateProfile('timeout', incomplete), 'SCHEMA_INVALID')
  }
  rejects(() => validateProfile('timeout', { ...input, unexpected: 'sim-extra' }), 'SCHEMA_INVALID')
  rejects(() => validateProfile('timeout', JSON.parse('{"plan_ttl_ms":900000,"state_max_age_ms":900000,"inventory_max_age_ms":900000,"step_timeout_ms":300000,"__proto__":{"polluted":true}}')), 'SCHEMA_INVALID')
  rejects(() => validateProfile('timeout', { ...input, constructor: 'sim-extra' }), 'SCHEMA_INVALID')
})

test('validateProfile timeout enforces safe-integer bounds and rejects relaxation above or below them', () => {
  const bounds = {
    plan_ttl_ms: [60000, 900000],
    state_max_age_ms: [60000, 900000],
    inventory_max_age_ms: [60000, 900000],
    step_timeout_ms: [1000, 300000],
  }
  for (const [key, [min, max]] of Object.entries(bounds)) {
    assert.deepEqual(validateProfile('timeout', validTimeout({ [key]: min })), validTimeout({ [key]: min }))
    assert.deepEqual(validateProfile('timeout', validTimeout({ [key]: max })), validTimeout({ [key]: max }))
    rejects(() => validateProfile('timeout', validTimeout({ [key]: min - 1 })), 'PROFILE_INVALID')
    rejects(() => validateProfile('timeout', validTimeout({ [key]: max + 1 })), 'PROFILE_INVALID')
    for (const invalid of [NaN, Infinity, -Infinity, 1.5, '900000', null, undefined, true, [], {}]) {
      rejects(() => validateProfile('timeout', validTimeout({ [key]: invalid })), 'PROFILE_INVALID')
    }
  }
})

test('validateProfile acceptance rejects skipped, reordered, duplicated or extended checks', () => {
  for (let index = 0; index < CHECKS.length; index++) {
    rejects(() => validateProfile('acceptance', { mandatory_checks: CHECKS.filter((_, position) => position !== index), require_raid_sync: true }), 'MANDATORY_CHECKS_REQUIRED')
  }
  const variants = [
    [],
    [...CHECKS].reverse(),
    [CHECKS[1], CHECKS[0], ...CHECKS.slice(2)],
    [...CHECKS, 'AX-13'],
    [...CHECKS.slice(0, 11), 'AX-01'],
    CHECKS.join(','),
    null,
  ]
  for (const mandatory_checks of variants) {
    rejects(() => validateProfile('acceptance', { mandatory_checks, require_raid_sync: true }), 'MANDATORY_CHECKS_REQUIRED')
  }
})

test('validateProfile acceptance refuses any falsy or falsified raid sync flag', () => {
  for (const require_raid_sync of [false, 0, '', null, undefined, 'true', 1]) {
    rejects(() => validateProfile('acceptance', { mandatory_checks: [...CHECKS], require_raid_sync }), 'MANDATORY_CHECKS_REQUIRED')
  }
})

test('validateProfile acceptance rejects missing, extra and prototype-shaped keys', () => {
  const input = { mandatory_checks: [...CHECKS], require_raid_sync: true }
  rejects(() => validateProfile('acceptance', { mandatory_checks: input.mandatory_checks }), 'SCHEMA_INVALID')
  rejects(() => validateProfile('acceptance', { require_raid_sync: true }), 'SCHEMA_INVALID')
  rejects(() => validateProfile('acceptance', { ...input, unexpected: 'sim-extra' }), 'SCHEMA_INVALID')
  rejects(() => validateProfile('acceptance', { ...input, ['__proto__']: { polluted: true } }), 'SCHEMA_INVALID')
})
