import test from 'node:test'
import assert from 'node:assert/strict'
import { getJobResultHelp, JOB_RESULT_HELP_MAP } from '../ui/erase-reason-help.ts'
import componentsEn from '../ui/locales/components.en.ts'

test('maps every required erase/clean/inventory/uncertainty code', () => {
  const requiredCodes = [
    'SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED',
    'SATA_TOPOLOGY_UNSUPPORTED',
    'DISK_PATH_UNSUPPORTED',
    'SHARED_NAMESPACE_NOT_ALLOWED',
    'NVME_TOPOLOGY_UNKNOWN',
    'OTHER_OR_UNKNOWN_SUBSYSTEM_CONTROLLER',
    'NVME_SINGLE_NAMESPACE_NOT_PROVEN',
    'FORMAT_SCOPE_UNKNOWN',
    'NOT_A_SIMPLE_LVM_MAP',
    'UNSUPPORTED_DM_TARGET',
    'UNSUPPORTED_DM_TABLE',
    'UNKNOWN_DM_UUID',
    'UNSUPPORTED_ACTIVE_STACK',
    'ACTIVE_STORAGE_STACK',
    'VG_PV_OUTSIDE_ERASE_SCOPE',
    'CROSS_SCOPE_DEPENDENCY',
    'VG_INCOMPLETE_OR_MISSING_PV',
    'MOUNTED',
    'MOUNTED_TARGET_OR_DESCENDANT',
    'HAS_HOLDERS',
    'DEVICE_OPEN_BY_PROCESS',
    'DM_OPEN_OR_UNKNOWN',
    'ACTIVE_SWAP',
    'ACTIVE_OR_UNKNOWN_SWAP',
    'CLEAN_STEP_FAILED',
    'MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND',
    'CLI_WRITE_RESULT_UNCERTAIN',
  ]

  for (const code of requiredCodes) {
    const help = getJobResultHelp(code, 'failed')
    assert.ok(help, `Expected help entry for ${code}`)
    assert.ok(help.summaryKey.length > 0)
    assert.ok(help.hintKey.length > 0)
  }
})

test('every summaryKey and hintKey has an English translation in components.en.ts', () => {
  for (const [code, entry] of Object.entries(JOB_RESULT_HELP_MAP)) {
    assert.equal(
      typeof componentsEn[entry.summaryKey],
      'string',
      `Missing English summaryKey translation for ${code}: ${entry.summaryKey}`,
    )
    assert.ok(componentsEn[entry.summaryKey].trim().length > 0)
    assert.equal(
      typeof componentsEn[entry.hintKey],
      'string',
      `Missing English hintKey translation for ${code}: ${entry.hintKey}`,
    )
    assert.ok(componentsEn[entry.hintKey].trim().length > 0)
  }
})

test('handles case/whitespace/detail suffixes and returns null for unknown, empty, or completed jobs', () => {
  assert.equal(getJobResultHelp(null), null)
  assert.equal(getJobResultHelp(undefined), null)
  assert.equal(getJobResultHelp('   '), null)
  assert.equal(getJobResultHelp('SOME_UNKNOWN_CODE', 'failed'), null)
  assert.equal(getJobResultHelp('SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED', 'completed'), null)

  const trimmed = getJobResultHelp('  cli_write_result_uncertain  ', 'unknown')
  assert.equal(trimmed?.summaryKey, 'OpenStack 寫入或長時等待結果無法確認（非確定失敗）')

  const withSuffix = getJobResultHelp('CLEAN_STEP_FAILED: disk sanitize returned error', 'failed')
  assert.equal(withSuffix?.summaryKey, 'Ironic 清洗步驟執行失敗（已確定停止）')
})

test('DM_OPEN_OR_UNKNOWN has its own explanation, distinct from BUSY_OR_MOUNTED', () => {
  const dmOpen = getJobResultHelp('DM_OPEN_OR_UNKNOWN', 'failed')
  const busy = getJobResultHelp('MOUNTED', 'failed')
  assert.ok(dmOpen)
  assert.ok(busy)
  assert.notEqual(dmOpen.summaryKey, busy.summaryKey)
  assert.notEqual(dmOpen.hintKey, busy.hintKey)
  assert.equal(dmOpen.summaryKey, 'LVM 映射的開啟計數與上層映射數不符或無法確認（寫入前阻擋，尚未寫入任何磁碟）')
  // Required semantics: blocked-before-mutation + nothing written (summary); multi-layer LVM,
  // IPA update, check report, no force/no blind retry (hint).
  for (const part of ['寫入前阻擋', '尚未寫入']) {
    assert.ok(dmOpen.summaryKey.includes(part), `summaryKey should mention ${part}`)
  }
  for (const part of ['多層 LVM', 'IPA 映像已更新', 'usage_latest', 'dmsetup remove --force', '不要直接重試']) {
    assert.ok(dmOpen.hintKey.includes(part), `hintKey should mention ${part}`)
  }
  for (const code of ['DEVICE_OPEN_BY_PROCESS', 'MOUNTED', 'MOUNTED_TARGET_OR_DESCENDANT', 'HAS_HOLDERS', 'ACTIVE_SWAP', 'ACTIVE_OR_UNKNOWN_SWAP']) {
    assert.equal(JOB_RESULT_HELP_MAP[code]?.summaryKey, busy.summaryKey)
  }
})
