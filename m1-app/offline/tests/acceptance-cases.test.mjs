import { test } from 'node:test'
import assert from 'node:assert/strict'
import { acceptanceChecks, acceptanceScenarios, acceptanceFault } from '../acceptance-cases.mjs'

// Catalog assertions only; execution and readiness behavior belong to integration tests.
const expectedChecks = [
  ['AX-01', '身分與世代'],
  ['AX-02', '映像與部署配方'],
  ['AX-03', '作業系統與開機'],
  ['AX-04', 'Cloud-init'],
  ['AX-05', '主機與存取'],
  ['AX-06', '網路'],
  ['AX-07', '掛載與佈局'],
  ['AX-08', 'RAID與同步'],
  ['AX-09', 'NVIDIA GPU'],
  ['AX-10', 'DOCA與RDMA'],
  ['AX-11', '安全與執行環境'],
  ['AX-12', '時間與新鮮度'],
]

test('checks contain exactly the 12 unique fixed ids and labels', () => {
  assert.equal(acceptanceChecks.length, 12)
  assert.equal(new Set(acceptanceChecks.map(record => record.check_id)).size, 12)
  assert.deepEqual(acceptanceChecks, expectedChecks.map(([check_id, label]) => ({ check_id, label })))
})

test('scenarios contain exactly 24 unique ids with fixed check, result and label metadata', () => {
  assert.equal(acceptanceScenarios.length, 24)
  assert.equal(new Set(acceptanceScenarios.map(record => record.id)).size, 24)
  const expected = expectedChecks.flatMap(([check_id, label], index) => [
    { id: `ax-${String(index + 1).padStart(2, '0')}-fail`, check_id, result: 'fail', label: `${label}：失敗` },
    { id: `ax-${String(index + 1).padStart(2, '0')}-unknown`, check_id, result: 'unknown', label: `${label}：未知` },
  ])
  assert.deepEqual(acceptanceScenarios, expected)
})

test('exact lookup returns every original frozen scenario record', () => {
  for (const record of acceptanceScenarios) {
    assert.strictEqual(acceptanceFault(record.id), record)
    assert.equal(Object.isFrozen(acceptanceFault(record.id)), true)
    for (const altered of [record.id.toUpperCase(), ` ${record.id}`, `${record.id} `,
      `${record.id}\n`, `${record.id}-extra`]) {
      assert.strictEqual(acceptanceFault(altered), null)
    }
  }
})

test('catalog arrays and all records are deeply frozen and resist mutation', () => {
  function assertDeepFrozen(value) {
    if (value && typeof value === 'object') {
      assert.equal(Object.isFrozen(value), true)
      for (const child of Object.values(value)) assertDeepFrozen(child)
    }
  }
  for (const catalog of [acceptanceChecks, acceptanceScenarios]) {
    assertDeepFrozen(catalog)
    assert.throws(() => catalog.push({}), TypeError)
    assert.throws(() => catalog.pop(), TypeError)
    assert.throws(() => { catalog[0] = {} }, TypeError)
    for (const record of catalog) {
      for (const key of Object.keys(record)) {
        assert.throws(() => { record[key] = null }, TypeError)
        assert.throws(() => { delete record[key] }, TypeError)
      }
      assert.throws(() => { record.extra = true }, TypeError)
    }
  }
})

test('invalid, legacy, prototype and non-string ids return null without coercion', () => {
  const invalid = [
    '', 'ax-00-fail', 'ax-13-unknown', 'ax-1-fail', 'ax-001-fail', 'ax-01-pass', 'AX-01',
    'success', 'partial-erase', 'unknown-submit', 'boot-failed', 'acceptance-failed',
    'raid-pending', 'toString', 'constructor', '__proto__', 'prototype',
    'hasOwnProperty', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable',
    'toLocaleString', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
    null, undefined, 0, 1, NaN, true, false, 1n, {}, [], ['ax-01-fail'],
    new String('ax-01-fail'), Symbol('ax-01-fail'), () => 'ax-01-fail',
    { toString() { throw new Error('must not coerce') } },
    { [Symbol.toPrimitive]() { throw new Error('must not coerce') } },
  ]
  for (const id of invalid) assert.strictEqual(acceptanceFault(id), null)
})
