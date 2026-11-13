// W-15 T16: Synthetic tests for burnin_schema.mjs and ipa_reports.mjs burnin kind.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateBurninReport } from '../server/burnin_schema.mjs'
import { createReportStore, REPORT_KINDS } from '../server/ipa_reports.mjs'

const NODE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const RUN = '11111111-2222-4333-8444-555555555555'

function gpuSnapshot(overrides = {}) {
  return {
    ecc_uncorrected_volatile: 0,
    ecc_uncorrected_aggregate: 0,
    remap_failure: false,
    pcie_gen: 5,
    pcie_width: 16,
    pcie_gen_max: 5,
    pcie_width_max: 16,
    temp_c: 36,
    power_limit_w: 600,
    ...overrides,
  }
}

function gpuEntry(index = 0, checkpoint = 'completed', overrides = {}) {
  return {
    index,
    pci_bus_id: `00000000:1B:0${index}.0`,
    name: 'NVIDIA RTX PRO 6000 Blackwell Server Edition',
    serial: `SYN-GPU-SN-${index}`,
    uuid: `GPU-00000000-0000-0000-0000-00000000000${index}`,
    vbios: '98.00.00.00.01',
    ecc_mode: 'enabled',
    mig_mode: 'disabled',
    baseline: checkpoint === 'booted' ? null : gpuSnapshot(),
    after: checkpoint === 'completed' ? gpuSnapshot({ temp_c: 58 }) : null,
    ...overrides,
  }
}

function makeReport(checkpoint, overrides = {}) {
  const seqMap = { booted: 1, baseline: 2, diag_running: 3, completed: 4, failed: 2 }
  const base = {
    schema: 'aidc-burnin-report/v1',
    node_uuid: NODE,
    run_id: RUN,
    seq: seqMap[checkpoint] ?? 1,
    checkpoint,
    generated_at: '2026-11-03T08:00:00Z',
    level: 2,
    image: { name: 'ubuntu-24.04-burnin-live', version: '20261103' },
    driver: { version: '580.65.06', open_module: true, license: 'Dual MIT/GPL', cuda_version: '13.0' },
    dcgm: { version: '4.1.0' },
    gpus: checkpoint === 'booted' ? [] : [gpuEntry(0, checkpoint)],
    xid: { baseline: [], after: checkpoint === 'completed' ? [] : null },
    diag: checkpoint === 'completed'
      ? {
        exit_code: 0,
        raw_sha256: 'a'.repeat(64),
        raw: '{"DCGM GPU Diagnostic":{}}',
        raw_truncated: false,
        results: [{ test: 'memory', gpu_index: 0, status: 'pass', info: '' }],
      }
      : null,
    failure: checkpoint === 'failed'
      ? { reason: 'DRIVER_LOAD_FAILED', detail: 'synthetic driver load error' }
      : null,
    timings: {
      booted_at: '2026-11-03T07:55:00Z',
      diag_started_at: checkpoint === 'diag_running' || checkpoint === 'completed' ? '2026-11-03T07:56:00Z' : null,
      diag_finished_at: checkpoint === 'completed' ? '2026-11-03T08:00:00Z' : null,
    },
  }
  return { ...base, ...overrides }
}

test('validateBurninReport accepts valid examples for all 5 checkpoints and ignores unknown extra fields', () => {
  for (const cp of ['booted', 'baseline', 'diag_running', 'completed', 'failed']) {
    const report = makeReport(cp, { extra_top_field: 'ignored' })
    assert.equal(validateBurninReport(report), null, `expected ${cp} report to be valid`)
  }
  // 5090 style with unsupported ECC (null ECC counters)
  const r5090 = makeReport('completed', {
    gpus: [gpuEntry(0, 'completed', {
      name: 'NVIDIA GeForce RTX 5090',
      ecc_mode: 'unsupported',
      mig_mode: 'unsupported',
      baseline: gpuSnapshot({ ecc_uncorrected_volatile: null, ecc_uncorrected_aggregate: null }),
      after: gpuSnapshot({ ecc_uncorrected_volatile: null, ecc_uncorrected_aggregate: null }),
      extra_gpu_field: 123,
    })],
  })
  assert.equal(validateBurninReport(r5090), null)
})

test('validateBurninReport rejects missing required fields, wrong types, unknown failure reasons, and seq <= 0', () => {
  assert.match(validateBurninReport(null), /物件/)
  assert.match(validateBurninReport(makeReport('booted', { schema: 'wrong/v1' })), /schema/)
  assert.match(validateBurninReport(makeReport('booted', { seq: 0 })), /seq/)
  assert.match(validateBurninReport(makeReport('booted', { seq: -2 })), /seq/)
  assert.match(validateBurninReport(makeReport('booted', { seq: 1.5 })), /seq/)
  assert.match(validateBurninReport(makeReport('booted', { checkpoint: 'running' })), /checkpoint/)
  assert.match(validateBurninReport(makeReport('booted', { level: -1 })), /level/)
  assert.match(validateBurninReport(makeReport('booted', { level: '0' })), /level/)
  assert.match(validateBurninReport(makeReport('booted', { level: 5 })), /level/)
  assert.match(validateBurninReport(makeReport('booted', { image: { name: 'only-name' } })), /image/)

  // completed requires gpus[].after and diag
  const completedNoAfter = makeReport('completed', {
    gpus: [gpuEntry(0, 'completed', { after: null })],
  })
  assert.match(validateBurninReport(completedNoAfter), /gpus\[0\]\.after/)

  const completedNoDiag = makeReport('completed', { diag: null })
  assert.match(validateBurninReport(completedNoDiag), /diag/)

  const completedBadDiagStatus = makeReport('completed', {
    diag: {
      exit_code: 0,
      raw_sha256: 'a'.repeat(64),
      raw: '{}',
      raw_truncated: false,
      results: [{ test: 'pcie', gpu_index: 0, status: 'unknown_status' }],
    },
  })
  assert.match(validateBurninReport(completedBadDiagStatus), /status/)

  // failed requires failure.reason from known reason codes
  assert.match(validateBurninReport(makeReport('failed', { failure: null })), /failure/)
  assert.match(validateBurninReport(makeReport('failed', { failure: { reason: 'NOT_A_KNOWN_REASON' } })), /failure\.reason/)
  assert.match(validateBurninReport(makeReport('failed', { failure: { reason: 'MIG_ENABLED', detail: 'x'.repeat(201) } })), /detail/)
})

test('level 0 accepts manual checkpoints with no diagnostics and rejects automatic results', () => {
  for (const cp of ['booted', 'baseline', 'failed']) {
    assert.equal(validateBurninReport(makeReport(cp, { level: 0 })), null, cp)
  }
  const manual = makeReport('completed', {
    level: 0,
    gpus: [gpuEntry(0, 'completed', { after: null })],
    diag: { exit_code: null, raw_sha256: null, raw: null, raw_truncated: false, results: [] },
    timings: { booted_at: '2026-11-05T00:00:00Z', diag_started_at: null, diag_finished_at: null },
    xid: { baseline: [], after: [] },
  })
  assert.equal(validateBurninReport(manual), null)
  for (const cp of ['baseline', 'completed', 'failed']) {
    const invalid = structuredClone(manual)
    invalid.checkpoint = cp
    invalid.failure = cp === 'failed' ? { reason: 'DRIVER_LOAD_FAILED' } : null
    invalid.diag.results = [{ test: 'memory', gpu_index: 0, status: 'pass', info: '' }]
    assert.match(validateBurninReport(invalid), /diag.results/, cp)
  }
  for (const change of [
    { diag: { ...manual.diag, exit_code: 0 } },
    { timings: { ...manual.timings, diag_started_at: '2026-11-05T00:01:00Z' } },
    { xid: { baseline: [], after: [{ xid: 31 }] } },
  ]) assert.notEqual(validateBurninReport({ ...manual, ...change }), null)
  // Automatic levels still require an after snapshot; their validation is unchanged.
  for (const level of [1, 2, 3, 4]) {
    assert.equal(validateBurninReport(makeReport('completed', { level })), null)
    assert.match(validateBurninReport({ ...manual, level }), /gpus\[0\]\.after/)
  }
})

test('createReportStore supports burnin kind with custom ttlMs, accepts valid burnin report (201/200) and rejects invalid schema (422)', () => {
  assert.ok(REPORT_KINDS.includes('burnin'))
  const dir = mkdtempSync(join(tmpdir(), 'aidc-burnin-store-'))
  let clock = 1_000_000
  const store = createReportStore({
    path: join(dir, 'ipa-reports.sqlite'),
    folder: dir,
    now: () => clock,
    validate: (kind, report) => kind === 'burnin' ? validateBurninReport(report) : null,
  })
  try {
    const customTtl = 6.5 * 60 * 60 * 1000 // Level 4 (6h) + 30m
    const { token, expiresAt } = store.issue({ node: NODE, run: RUN, kind: 'burnin', ttlMs: customTtl })
    assert.equal(Date.parse(expiresAt), clock + customTtl)

    // 1. Invalid burnin payload -> 422 schema_invalid
    const invalidBody = Buffer.from(JSON.stringify(makeReport('completed', { diag: null })), 'utf8')
    const invalidSha = createHash('sha256').update(invalidBody).digest('hex')
    const resInvalid = store.accept({ node: NODE, run: RUN, kind: 'burnin', token, sha: invalidSha, body: invalidBody })
    assert.equal(resInvalid.status, 422)
    assert.equal(resInvalid.reason, 'schema_invalid')

    // 2. Valid booted -> 201, then completed -> 201, replay -> 200
    const bootedBody = Buffer.from(JSON.stringify(makeReport('booted')), 'utf8')
    const bootedSha = createHash('sha256').update(bootedBody).digest('hex')
    const resBooted = store.accept({ node: NODE, run: RUN, kind: 'burnin', token, sha: bootedSha, body: bootedBody })
    assert.equal(resBooted.status, 201)

    const completedBody = Buffer.from(JSON.stringify(makeReport('completed')), 'utf8')
    const completedSha = createHash('sha256').update(completedBody).digest('hex')
    const resCompleted = store.accept({ node: NODE, run: RUN, kind: 'burnin', token, sha: completedSha, body: completedBody })
    assert.equal(resCompleted.status, 201)

    const resReplay = store.accept({ node: NODE, run: RUN, kind: 'burnin', token, sha: completedSha, body: completedBody })
    assert.equal(resReplay.status, 200)
    assert.equal(resReplay.duplicate, true)

    const latest = store.read(NODE, RUN, 'burnin')
    assert.equal(latest.report.checkpoint, 'completed')
    assert.equal(latest.versions, 2)

    // 3. Non-burnin kind remains unrestricted by burnin schema validator
    const invRun = randomUUID()
    const { token: invToken } = store.issue({ node: NODE, run: invRun, kind: 'inventory' })
    const invBody = Buffer.from(JSON.stringify({ node_uuid: NODE, run_id: invRun, arbitrary: true }), 'utf8')
    const invSha = createHash('sha256').update(invBody).digest('hex')
    const resInv = store.accept({ node: NODE, run: invRun, kind: 'inventory', token: invToken, sha: invSha, body: invBody })
    assert.equal(resInv.status, 201)
  } finally {
    store.close()
  }
})

test('validateBurninReport accepts a bounded verbose log and rejects malformed entries', () => {
  const at = '2026-11-05T00:00:00Z'
  const ok = makeReport('diag_running', { log: [{ n: 1, at, msg: 'NVIDIA driver 615.71.09' }, { n: 3, at, msg: '診斷進行中' }] })
  assert.equal(validateBurninReport(ok), null)
  for (const log of [
    'text',
    Array.from({ length: 301 }, (_, i) => ({ n: i + 1, at, msg: 'x' })),
    [{ n: 0, at, msg: 'x' }],
    [{ n: 1, at, msg: 'x'.repeat(201) }],
    [{ n: 1, at, msg: 'a\nb' }],
    [{ n: 2, at, msg: 'x' }, { n: 2, at, msg: 'y' }],
    [{ n: 1, msg: 'x' }],
  ]) assert.notEqual(validateBurninReport(makeReport('diag_running', { log })), null, JSON.stringify(log).slice(0, 60))
})

test('GPU snapshots accept optional AER counters and reject malformed ones', () => {
  const report = aer => makeReport('completed', { gpus: [gpuEntry(0, 'completed', { baseline: gpuSnapshot({ aer }) })] })
  assert.equal(validateBurninReport(report({ correctable: 3, nonfatal: 0, fatal: null, upstream_correctable: 1 })), null)
  assert.equal(validateBurninReport(report(null)), null)
  assert.match(validateBurninReport(report('many')) ?? '', /aer/)
  assert.match(validateBurninReport(report({ correctable: -1, nonfatal: 0, fatal: 0, upstream_correctable: 0 })) ?? '', /aer\.correctable/)
})
