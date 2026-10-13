import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actors, DomainError, operations, requireRole, shape, templateDefaults, validateTemplate } from '../policy.mjs'

function rejects(action, code, status = 422) {
  assert.throws(action, error => error instanceof DomainError && error.code === code && error.status === status)
}

test('shape accepts only object payloads with allowed and required properties', () => {
  const input = { name: 'sim-policy' }
  assert.equal(shape(input, ['name', 'description'], ['name']), input)
  assert.deepEqual(shape({}, []), {})
  for (const value of [null, undefined, [], 'sim-policy', 1, false]) {
    rejects(() => shape(value, ['name'], ['name']), 'SCHEMA_INVALID')
  }
  rejects(() => shape({}, ['name'], ['name']), 'SCHEMA_INVALID')
  rejects(() => shape({ ...input, unexpected: 'sim-extra' }, ['name'], ['name']), 'SCHEMA_INVALID')
  rejects(() => shape({ unexpected: 'sim-extra' }, []), 'SCHEMA_INVALID')
})

test('every template rejects unexpected properties and missing required fields', () => {
  for (const [kind, defaults] of Object.entries(templateDefaults)) {
    const input = structuredClone(defaults)
    const validated = validateTemplate(kind, input)
    assert.deepEqual(validated, input)
    assert.notEqual(validated, input)
    rejects(() => validateTemplate(kind, { ...input, unexpected: 'sim-extra' }), 'SCHEMA_INVALID')
    for (const key of Object.keys(defaults)) {
      const incomplete = structuredClone(defaults)
      delete incomplete[key]
      rejects(() => validateTemplate(kind, incomplete), 'SCHEMA_INVALID')
    }
    for (const invalid of [null, [], 'sim-template']) {
      rejects(() => validateTemplate(kind, invalid), 'SCHEMA_INVALID')
    }
  }
  rejects(() => validateTemplate('sim-unsupported-kind', {}), 'SCHEMA_INVALID')
})

test('roles reject unknown actors and all disallowed role combinations', () => {
  for (const [name, actor] of Object.entries(actors)) {
    assert.equal(requireRole(name, actor.role), actor)
    rejects(() => requireRole(name), 'ACCESS_DENIED', 403)
    for (const role of Object.keys(actors).filter(role => role !== actor.role)) {
      rejects(() => requireRole(name, role), 'ACCESS_DENIED', 403)
    }
  }
  assert.equal(requireRole('operator', 'operator', 'approver'), actors.operator)
  assert.equal(requireRole('approver', 'operator', 'approver'), actors.approver)
  rejects(() => requireRole('viewer', 'operator', 'approver'), 'ACCESS_DENIED', 403)
  for (const name of ['sim-unknown-actor', 'sim-operator', '', undefined]) {
    rejects(() => requireRole(name, 'viewer', 'operator', 'approver'), 'ACCESS_DENIED', 403)
  }
})

test('configdrive requires the bounded synthetic hostname and isolated profile', () => {
  for (const hostname of ['sim-a', 'sim-policy-01', 'sim-' + 'a'.repeat(40)]) {
    assert.deepEqual(validateTemplate('configdrive', { hostname, network_profile: 'sim-isolated' }), { hostname, network_profile: 'sim-isolated' })
  }
  for (const hostname of ['synthetic-host', 'sim-', 'sim-' + 'a'.repeat(41), 'sim-UPPER', 'sim_under', 'sim-host.invalid', ' sim-host']) {
    rejects(() => validateTemplate('configdrive', { hostname, network_profile: 'sim-isolated' }), 'SECRET_REFUSED')
  }
  rejects(() => validateTemplate('configdrive', { hostname: 'sim-host', network_profile: 'sim-other' }), 'SECRET_REFUSED')
})

test('acceptance requires AX-01 through AX-12 exactly once in their fixed order', () => {
  const checks = Array.from({ length: 12 }, (_, index) => 'AX-' + String(index + 1).padStart(2, '0'))
  assert.deepEqual(templateDefaults.acceptance.mandatory_checks, checks)
  const input = { mandatory_checks: [...checks] }
  const validated = validateTemplate('acceptance', input)
  assert.deepEqual(validated, input)
  assert.notEqual(validated.mandatory_checks, input.mandatory_checks)
  validated.mandatory_checks.pop()
  assert.deepEqual(input.mandatory_checks, checks)
  assert.deepEqual(templateDefaults.acceptance.mandatory_checks, checks)
  for (let index = 0; index < checks.length; index++) {
    rejects(() => validateTemplate('acceptance', { mandatory_checks: checks.filter((_, position) => position !== index) }), 'MANDATORY_CHECKS_REQUIRED')
  }
  for (const mandatory_checks of [[], [...checks].reverse(), [checks[1], checks[0], ...checks.slice(2)], [...checks, 'AX-13'], [...checks.slice(0, 11), 'AX-01'], checks.join(','), null]) {
    rejects(() => validateTemplate('acceptance', { mandatory_checks }), 'MANDATORY_CHECKS_REQUIRED')
  }
})

test('RAID and erase reject every unsupported setting independently', () => {
  for (const override of [{ root_level: 'raid0' }, { data_level: 'raid6' }, { efi_mib: 512 }, { efi_mib: '1024' }]) {
    rejects(() => validateTemplate('raid', { ...templateDefaults.raid, ...override }), 'UNQUALIFIED_LAYOUT')
  }
  for (const override of [{ method: 'sim-unsupported-erase' }, { disk_count: 5 }, { disk_count: 7 }, { disk_count: '6' }]) {
    rejects(() => validateTemplate('erase', { ...templateDefaults.erase, ...override }), 'UNQUALIFIED_MEDIA')
  }
})

test('nineteen operation IDs remain distinct from special route actions', () => {
  const expected = [
    'asset_register', 'node_manage', 'inventory_inspect', 'native_erase', 'raid_build',
    'node_provide', 'vif_bind', 'os_deploy', 'os_reinstall', 'deployment_release',
    'power_on', 'power_off_graceful', 'reboot_graceful', 'power_force',
    'failure_reconcile', 'maintenance_set', 'maintenance_clear', 'failure_manage', 'acceptance_check',
  ]
  assert.deepEqual(Object.keys(operations).sort(), expected.sort())
  // Engine routing enforces these special entries; policy exposes no generic eligible states.
  assert.deepEqual(operations.asset_register.states, [])
  assert.deepEqual(operations.asset_register.steps, ['identity_binding'])
  assert.deepEqual(operations.failure_reconcile.states, [])
  assert.deepEqual(operations.failure_reconcile.steps, [])
  for (const operation of expected.filter(id => !['asset_register', 'failure_reconcile'].includes(id))) {
    assert.ok(operations[operation].states.length > 0, operation)
    assert.ok(operations[operation].steps.length > 0, operation)
  }
  for (const action of ['approve', 'advance', 'stop-after-current-step', 'reconcile', 'recovery-plans', 'publish', 'retire', 'sim-unknown-operation']) {
    assert.equal(Object.hasOwn(operations, action), false, action)
  }
})

