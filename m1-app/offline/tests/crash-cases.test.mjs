import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DomainError } from '../policy.mjs'
import { crashCases, getCrashCase } from '../crash-cases.mjs'

// These tuples check catalog metadata only; no crash harness is run here.
const expected = [
  ['C1', 'C1', 1, 'succeeded', 'released'],
  ['C2', 'C2', 1, 'succeeded', 'released'],
  ['C2-no-isolation', 'C2', 0, 'awaiting_operator', 'quarantined'],
  ['C2-expired', 'C2', 0, 'blocked', 'released'],
  ['C2-stopped', 'C2', 0, 'cancelled', 'released'],
  ['C3', 'C3', 0, 'awaiting_operator', 'quarantined'],
  ['C4-zero', 'C4', 0, 'awaiting_operator', 'quarantined'],
  ['C4-one', 'C4', 1, 'succeeded', 'released'],
  ['C5', 'C5', 1, 'succeeded', 'released'],
  ['C6', 'C6', 1, 'succeeded', 'released'],
  ['C7', 'C7', 1, 'awaiting_operator', 'quarantined'],
  ['C7-empty', 'C7', 1, 'awaiting_operator', 'quarantined'],
  ['C7-late', 'C7', 1, 'awaiting_operator', 'quarantined'],
  ['C8', 'C8', 1, 'succeeded', 'released'],
]

test('catalog has exactly the 14 fixed unique ids and covers C1 through C8', () => {
  assert.equal(crashCases.length, 14)
  assert.equal(new Set(crashCases.map(record => record.id)).size, 14)
  assert.deepEqual(crashCases.map(record => record.id), expected.map(tuple => tuple[0]))
  assert.deepEqual([...new Set(crashCases.map(record => record.cut))],
    ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'])
  for (const record of crashCases) {
    assert.deepEqual(Object.keys(record).sort(),
      ['id', 'cut', 'title', 'description', 'expected_calls', 'expected_state', 'expected_fence'].sort())
    assert.equal(typeof record.title, 'string')
    assert.ok(record.title.trim().length > 0)
    assert.equal(typeof record.description, 'string')
    assert.ok(record.description.trim().length > 0)
  }
})

test('expected metadata matches every fixed tuple and stays within permitted ranges', () => {
  assert.deepEqual(crashCases.map(record => [record.id, record.cut, record.expected_calls,
    record.expected_state, record.expected_fence]), expected)
  for (const record of crashCases) {
    assert.ok(Number.isInteger(record.expected_calls))
    assert.ok([0, 1].includes(record.expected_calls))
    assert.ok(['succeeded', 'awaiting_operator', 'blocked', 'cancelled'].includes(record.expected_state))
    assert.ok(['released', 'quarantined'].includes(record.expected_fence))
  }
})

test('catalog and all reachable metadata are deeply frozen and resist mutation', () => {
  function assertDeepFrozen(value) {
    if (value && typeof value === 'object') {
      assert.equal(Object.isFrozen(value), true)
      for (const child of Object.values(value)) assertDeepFrozen(child)
    }
  }
  assertDeepFrozen(crashCases)
  assert.throws(() => crashCases.push({}), TypeError)
  assert.throws(() => crashCases.pop(), TypeError)
  assert.throws(() => { crashCases[0] = {} }, TypeError)
  for (const record of crashCases) {
    for (const key of Object.keys(record)) {
      assert.throws(() => { record[key] = null }, TypeError)
    }
    assert.throws(() => { record.parameters = {} }, TypeError)
    assert.throws(() => { delete record.id }, TypeError)
  }
  assert.deepEqual(crashCases.map(record => [record.id, record.cut, record.expected_calls,
    record.expected_state, record.expected_fence]), expected)
})

test('valid lookups return the original immutable records', () => {
  for (const record of crashCases) {
    assert.strictEqual(getCrashCase(record.id), record)
    assert.equal(Object.isFrozen(getCrashCase(record.id)), true)
  }
})

test('unknown, prototype and non-string lookups reject with DomainError SCHEMA_INVALID', () => {
  for (const id of ['sim-unknown', 'C9', 'c1', ' C1', 'C1 ', '', '__proto__',
    'constructor', 'prototype', 'toString', 'hasOwnProperty', null, undefined,
    0, 1, true, {}, [], ['C1'], new String('C1'), Symbol('C1'),
    { toString() { throw new Error('must not coerce') } }]) {
    assert.throws(() => getCrashCase(id), error =>
      error instanceof DomainError && error.code === 'SCHEMA_INVALID' && error.status === 422)
  }
})
