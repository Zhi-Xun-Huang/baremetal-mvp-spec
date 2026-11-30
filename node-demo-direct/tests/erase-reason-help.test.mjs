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
