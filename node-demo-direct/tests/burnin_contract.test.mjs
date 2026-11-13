import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BURNIN_FAILURE_REASONS } from '../server/burnin_schema.mjs'

// Cross-package guard (T17 high 1 / medium 2): whatever the in-image runner can publish must be accepted here.
const kit = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'burnin-kit')

test('every failure reason the runner can emit is a known schema reason', () => {
  const src = readdirSync(join(kit, 'aidc_burnin')).filter(f => f.endsWith('.py'))
    .map(f => readFileSync(join(kit, 'aidc_burnin', f), 'utf8')).join('\n')
  const emitted = new Set([...src.matchAll(/BurninFailure\('([A-Z_]+)'/g)].map(m => m[1]))
  for (const literal of ['BURNIN_ARGS_MISSING', 'HOSTENGINE_START_FAILED', 'DIAG_OUTPUT_UNPARSED'])
    if (src.includes(`'${literal}'`)) emitted.add(literal)
  assert.ok(emitted.size >= 8, [...emitted].join(','))
  for (const reason of emitted) assert.ok(BURNIN_FAILURE_REASONS.includes(reason), reason)
})

// The runner→schema check on real snapshots lives in burnin-kit/tests/test_contract_schema.py.
