import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deploymentStages, deploymentScenarios } from '../deployment-catalog.mjs'
import { operations, faults, journey } from '../policy.mjs'

// Catalog coverage only; workflow execution remains an integration concern.
const expectedStages = [
  ['manage', '納入管理', 'node_manage', false],
  ['inspect_before', '部署前盤點', 'inventory_inspect', false],
  ['erase', '完整擦除', 'native_erase', true],
  ['inspect_after', '擦除後盤點', 'inventory_inspect', false],
  ['raid', '建立RAID', 'raid_build', true],
  ['provide', '可供部署', 'node_provide', false],
  ['network', '綁定網路', 'vif_bind', false],
  ['install', '安裝OS', 'os_deploy', true],
  ['acceptance', '交付驗收', 'acceptance_check', false],
]
const expectedScenarios = [
  { id: 'success', label: '正常部署', fault_stage: null, fault: 'success' },
  { id: 'erase-partial', label: '擦除不完整', fault_stage: 'erase', fault: 'partial-erase' },
  { id: 'submit-unknown', label: '提交結果未知', fault_stage: 'erase', fault: 'unknown-submit' },
  { id: 'boot-failed', label: '開機失敗', fault_stage: 'install', fault: 'boot-failed' },
  { id: 'ax-fail', label: '驗收失敗', fault_stage: 'acceptance', fault: 'ax-04-fail' },
  { id: 'ax-unknown', label: '驗收結果未知', fault_stage: 'acceptance', fault: 'ax-12-unknown' },
]

test('nine unique stages preserve fixed order, labels, operations and destructive flags', () => {
  assert.equal(deploymentStages.length, 9)
  assert.equal(new Set(deploymentStages.map(stage => stage.id)).size, 9)
  assert.deepEqual(deploymentStages.map(({ id, label, operation, destructive }) =>
    [id, label, operation, destructive]), expectedStages)
  for (const stage of deploymentStages) {
    assert.deepEqual(Object.keys(stage).sort(), ['description', 'destructive', 'id', 'label', 'operation'])
    assert.equal(typeof stage.description, 'string')
    assert.ok(stage.description.trim().length > 0)
    assert.doesNotMatch(stage.description, /假資料|合成|模擬|已認證/)
  }
})

test('six unique scenarios preserve fixed order and exact fault mappings', () => {
  assert.equal(deploymentScenarios.length, 6)
  assert.equal(new Set(deploymentScenarios.map(scenario => scenario.id)).size, 6)
  assert.deepEqual(deploymentScenarios, expectedScenarios)
})

test('stage operations and scenario faults match the existing shared policy', () => {
  assert.deepEqual(deploymentStages.map(stage => stage.operation), journey)
  for (const stage of deploymentStages) assert.ok(Object.hasOwn(operations, stage.operation))
  const stageOperations = new Map(deploymentStages.map(stage => [stage.id, stage.operation]))
  for (const scenario of deploymentScenarios) {
    assert.ok(faults.includes(scenario.fault))
    if (scenario.fault_stage !== null) assert.ok(stageOperations.has(scenario.fault_stage))
  }
  assert.deepEqual(deploymentScenarios.map(scenario => [scenario.fault,
    scenario.fault_stage === null ? null : stageOperations.get(scenario.fault_stage)]), [
    ['success', null],
    ['partial-erase', 'native_erase'],
    ['unknown-submit', 'native_erase'],
    ['boot-failed', 'os_deploy'],
    ['ax-04-fail', 'acceptance_check'],
    ['ax-12-unknown', 'acceptance_check'],
  ])
})

test('both catalogs are deeply frozen and reject array and record mutations', () => {
  function assertDeepFrozen(value) {
    if (value && typeof value === 'object') {
      assert.equal(Object.isFrozen(value), true)
      for (const child of Object.values(value)) assertDeepFrozen(child)
    }
  }
  for (const catalog of [deploymentStages, deploymentScenarios]) {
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
