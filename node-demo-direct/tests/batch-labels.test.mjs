import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BATCH_REASON_LABELS, BATCH_STEPS, batchStepHeading } from '../ui/batch/labels.ts'
import componentsEn from '../ui/locales/components.en.ts'

const root = join(import.meta.dirname, '..')

// Codes emitted by server batch modules. Scans literals (add/issue/blocked,
// batchError/fail status+code, code:/reason:/settle lists), message-table keys
// (top-level `  CODE:` lines in batch-ip.mjs / batch-approve.mjs) and the
// singleNodeCodes fallback (`?? 'CODE'`).
function serverCodes() {
  const files = readdirSync(join(root, 'server'))
    .filter(f => f.startsWith('batch-') && f.endsWith('.mjs'))
  const codes = new Set()
  for (const f of files) {
    const text = readFileSync(join(root, 'server', f), 'utf8')
    for (const m of text.matchAll(/\b(?:add|issue|blocked)\('([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1])
    for (const m of text.matchAll(/batchError\(\d+,\s*'([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1])
    for (const m of text.matchAll(/\bfail\(\d+,\s*'([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1])
    for (const m of text.matchAll(/code:\s*'([A-Z][A-Z0-9_]{4,})'/g)) codes.add(m[1])
    for (const m of text.matchAll(/reason:\s*'([A-Z][A-Z0-9_]{4,})'/g)) codes.add(m[1])
    for (const m of text.matchAll(/settle\([^;]*?'([A-Z][A-Z0-9_]{4,})'/g)) codes.add(m[1])
    // Message tables and lookup maps declare one key per code (`  CODE: ...`).
    for (const m of text.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)) codes.add(m[1])
    // Fallback codes used when a single-node error message cannot be mapped.
    for (const m of text.matchAll(/\?\?\s*'([A-Z][A-Z0-9_]{4,})'/g)) codes.add(m[1])
    // Dynamic suffix: code: 'BURNIN_' + status.toUpperCase() → BURNIN_WARN/FAIL/INCOMPLETE.
    if (/code:\s*'BURNIN_' \+ status\.toUpperCase\(\)/.test(text)) {
      codes.add('BURNIN_WARN'); codes.add('BURNIN_FAIL'); codes.add('BURNIN_INCOMPLETE')
    }
    // Skip bare prefixes produced by concatenation literals like 'BURNIN_'.
    codes.delete('BURNIN_')
    for (const m of text.matchAll(/'(BATCH_[A-Z_]+_FAILED|BATCH_JOB_[A-Z_]+|BATCH_ADMISSION_[A-Z_]+|BATCH_RESUME_FAILED|BATCH_RECOVERY_READ_FAILED|BATCH_CONFIGDRIVE_MISMATCH|BATCH_INVENTORY_RUN_REQUIRED|BATCH_DISPATCH_EXPIRED|BATCH_LOCAL_REJECTED|PARTIAL_IP_RELEASE|AUTO_CHAIN_EXPIRED|AUTO_NO_MEMBERS|AUTO_STAGE_FAILED|AUTO_STAGE_EXPIRED|AUTO_RECONCILIATION_REQUIRED|BURNIN_WARN|BURNIN_FAIL|BURNIN_INCOMPLETE)'/g)) codes.add(m[1])
  }
  return codes
}

test('every server-emitted batch code has a shared label', () => {
  const missing = [...serverCodes()].filter(code => !Object.hasOwn(BATCH_REASON_LABELS, code))
  assert.deepEqual(missing, [], `codes without labels: ${missing.join(', ')}`)
})

test('every Chinese label has an English locale entry', () => {
  const missing = []
  for (const [code, label] of Object.entries(BATCH_REASON_LABELS)) {
    const translated = componentsEn[label]
    if (typeof translated !== 'string' || translated.trim().length === 0) {
      missing.push(`${code}: ${label}`)
    }
  }
  assert.deepEqual(missing, [], `labels without English locale: ${missing.join(', ')}`)
})

test('labels table and step table have no duplicate keys', () => {
  // Object literal duplicate keys would silently collapse; re-check via source.
  const source = readFileSync(join(root, 'ui', 'batch', 'labels.ts'), 'utf8')
  const dupes = (section) => {
    const start = source.indexOf(section)
    const body = source.slice(start, source.indexOf('\n})', start))
    const keys = [...body.matchAll(/^  ([A-Za-z0-9_]+):/gm)].map(m => m[1])
    return keys.filter((k, i) => keys.indexOf(k) !== i)
  }
  assert.deepEqual(dupes('BATCH_REASON_LABELS'), [])
  assert.deepEqual(dupes('BATCH_STEPS'), [])
})

test('step table follows server/domain.mjs action order (2-8, ip/approve unnumbered)', () => {
  for (const [stage, expected] of [
    ['prepare', 2], ['inspect', 3], ['erase', 4], ['ready', 5], ['deploy', 6],
    ['accept', 7], ['recycle', 8],
  ]) {
    assert.equal(BATCH_STEPS[stage].step, expected, stage)
  }
  for (const stage of ['ip', 'approve']) {
    assert.equal(BATCH_STEPS[stage].step, null, stage)
  }
})

test('batchStepHeading renders 第 N 步 for numbered steps and plain title otherwise', () => {
  const identity = s => s
  assert.equal(batchStepHeading('ready', identity), '第 5 步：網路準備')
  assert.equal(batchStepHeading('ip', identity), '設定 IP')
  assert.equal(batchStepHeading('reinspect', identity), '第 3 步：重新盤點')
})
