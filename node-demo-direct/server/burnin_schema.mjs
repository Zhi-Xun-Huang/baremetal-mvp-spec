// W-15 I3 / I4: Schema validation for aidc-burnin-report/v1 checkpoints.
// Unknown extra fields are ignored; returns null when valid or a short error string.

export const BURNIN_SCHEMA_VERSION = 'aidc-burnin-report/v1'
export const BURNIN_CHECKPOINTS = Object.freeze(['booted', 'baseline', 'diag_running', 'completed', 'failed'])
export const BURNIN_FAILURE_REASONS = Object.freeze([
  'BURNIN_ARGS_MISSING',
  'DRIVER_LOAD_FAILED',
  'DRIVER_NOT_OPEN_MODULE',
  'DRIVER_MISMATCH',
  'HOSTENGINE_START_FAILED',
  'GPU_COUNT_MISMATCH',
  'MIG_ENABLED',
  'DIAG_UNSUPPORTED',
  'DIAG_TIMEOUT',
  'DIAG_OUTPUT_UNPARSED',
  'IMAGE_HASH_MISMATCH',
  'INTERNAL_ERROR',
])
export const BURNIN_MODES = Object.freeze(['enabled', 'disabled', 'unsupported'])
export const BURNIN_DIAG_STATUSES = Object.freeze(['pass', 'warn', 'fail', 'skip', 'not_supported'])

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0
const isNullableString = v => v === null || typeof v === 'string'
const isNullableNonNegInt = v => v === null || (Number.isInteger(v) && v >= 0)
const isNullableNumber = v => v === null || (typeof v === 'number' && Number.isFinite(v))
const isNullableBool = v => v === null || typeof v === 'boolean'

function validateGpuStateSnapshot(state, label) {
  if (!isPlainObject(state)) return `${label} 必須是物件`
  if (!isNullableNonNegInt(state.ecc_uncorrected_volatile)) return `${label}.ecc_uncorrected_volatile 型別不正確`
  if (!isNullableNonNegInt(state.ecc_uncorrected_aggregate)) return `${label}.ecc_uncorrected_aggregate 型別不正確`
  if (!isNullableBool(state.remap_failure)) return `${label}.remap_failure 型別不正確`
  if (!isNullableNonNegInt(state.pcie_gen)) return `${label}.pcie_gen 型別不正確`
  if (!isNullableNonNegInt(state.pcie_width)) return `${label}.pcie_width 型別不正確`
  if (!isNullableNonNegInt(state.pcie_gen_max)) return `${label}.pcie_gen_max 型別不正確`
  if (!isNullableNonNegInt(state.pcie_width_max)) return `${label}.pcie_width_max 型別不正確`
  if (state.aer !== undefined && state.aer !== null) {
    if (!isPlainObject(state.aer)) return `${label}.aer 必須是物件或 null`
    for (const key of ['correctable', 'nonfatal', 'fatal', 'upstream_correctable']) {
      if (!isNullableNonNegInt(state.aer[key])) return `${label}.aer.${key} 型別不正確`
    }
  }
  if (state.temp_c !== undefined && !isNullableNumber(state.temp_c)) return `${label}.temp_c 型別不正確`
  if (state.power_limit_w !== undefined && !isNullableNumber(state.power_limit_w)) return `${label}.power_limit_w 型別不正確`
  return null
}

function validateGpuEntry(gpu, idx, checkpoint, manual = false) {
  const prefix = `gpus[${idx}]`
  if (!isPlainObject(gpu)) return `${prefix} 必須是物件`
  if (!Number.isInteger(gpu.index) || gpu.index < 0) return `${prefix}.index 必須是非負整數`
  if (!isNonEmptyString(gpu.pci_bus_id)) return `${prefix}.pci_bus_id 必須是非空字串`
  if (!isNonEmptyString(gpu.name)) return `${prefix}.name 必須是非空字串`
  if (gpu.serial !== undefined && !isNullableString(gpu.serial)) return `${prefix}.serial 型別不正確`
  if (gpu.uuid !== undefined && !isNullableString(gpu.uuid)) return `${prefix}.uuid 型別不正確`
  if (gpu.vbios !== undefined && !isNullableString(gpu.vbios)) return `${prefix}.vbios 型別不正確`
  if (!BURNIN_MODES.includes(gpu.ecc_mode)) return `${prefix}.ecc_mode 必須是 enabled|disabled|unsupported`
  if (!BURNIN_MODES.includes(gpu.mig_mode)) return `${prefix}.mig_mode 必須是 enabled|disabled|unsupported`

  const needBaseline = ['baseline', 'diag_running', 'completed'].includes(checkpoint)
  if (needBaseline || gpu.baseline !== null && gpu.baseline !== undefined) {
    const err = validateGpuStateSnapshot(gpu.baseline, `${prefix}.baseline`)
    if (err) return err
  }
  if (checkpoint === 'completed' && !manual) {
    const err = validateGpuStateSnapshot(gpu.after, `${prefix}.after`)
    if (err) return err
  } else if (gpu.after !== undefined && gpu.after !== null) {
    const err = validateGpuStateSnapshot(gpu.after, `${prefix}.after`)
    if (err) return err
  }
  return null
}

function validateXidList(list, label) {
  if (!Array.isArray(list)) return `${label} 必須是陣列`
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!isPlainObject(item)) return `${label}[${i}] 必須是物件`
    if (item.gpu_pci !== undefined && !isNullableString(item.gpu_pci)) return `${label}[${i}].gpu_pci 型別不正確`
    if (!Number.isInteger(item.xid) || item.xid < 0) return `${label}[${i}].xid 必須是非負整數`
    if (item.line !== undefined && !isNullableString(item.line)) return `${label}[${i}].line 型別不正確`
  }
  return null
}

function validateDiag(diag, checkpoint) {
  if (checkpoint === 'completed') {
    if (!isPlainObject(diag)) return 'completed 報告必須包含 diag 物件'
  } else if (diag === null || diag === undefined) {
    return null
  } else if (!isPlainObject(diag)) {
    return 'diag 必須是物件或 null'
  }
  if (diag.exit_code !== null && diag.exit_code !== undefined && !Number.isInteger(diag.exit_code)) {
    return 'diag.exit_code 必須是整數或 null'
  }
  if (diag.raw_sha256 !== null && diag.raw_sha256 !== undefined && typeof diag.raw_sha256 !== 'string') {
    return 'diag.raw_sha256 必須是字串或 null'
  }
  if (diag.raw !== null && diag.raw !== undefined && typeof diag.raw !== 'string') {
    return 'diag.raw 必須是字串或 null'
  }
  if (diag.raw_truncated !== null && diag.raw_truncated !== undefined && typeof diag.raw_truncated !== 'boolean') {
    return 'diag.raw_truncated 必須是布林值或 null'
  }
  if (!Array.isArray(diag.results)) return 'diag.results 必須是陣列'
  for (let i = 0; i < diag.results.length; i++) {
    const r = diag.results[i]
    if (!isPlainObject(r)) return `diag.results[${i}] 必須是物件`
    if (!isNonEmptyString(r.test)) return `diag.results[${i}].test 必須是非空字串`
    if (r.gpu_index !== null && (!Number.isInteger(r.gpu_index) || r.gpu_index < 0)) {
      return `diag.results[${i}].gpu_index 必須是非負整數或 null`
    }
    if (!BURNIN_DIAG_STATUSES.includes(r.status)) {
      return `diag.results[${i}].status 不合法：${String(r.status)}`
    }
    if (r.info !== undefined && !isNullableString(r.info)) {
      return `diag.results[${i}].info 必須是字串或 null`
    }
  }
  return null
}

export function validateBurninReport(report) {
  if (!isPlainObject(report)) return '報告必須是 JSON 物件'
  if (report.schema !== BURNIN_SCHEMA_VERSION) return 'schema 必須是 aidc-burnin-report/v1'
  if (!isNonEmptyString(report.node_uuid)) return 'node_uuid 必須是非空字串'
  if (!isNonEmptyString(report.run_id)) return 'run_id 必須是非空字串'
  if (!Number.isInteger(report.seq) || report.seq < 1) return 'seq 必須是正整數'
  if (!BURNIN_CHECKPOINTS.includes(report.checkpoint)) return 'checkpoint 不合法'
  if (!isNonEmptyString(report.generated_at)) return 'generated_at 必須是非空字串'
  if (!Number.isInteger(report.level) || report.level < 0 || report.level > 4) return 'level 必須是 0 到 4 的整數'

  // A missing build stamp is itself reported via booted/failed (INTERNAL_ERROR); those must still arrive.
  if (['booted', 'failed'].includes(report.checkpoint)) {
    if (!isPlainObject(report.image) || !isNullableString(report.image.name) || !isNullableString(report.image.version)) {
      return 'image 必須是含 name／version（字串或 null）的物件'
    }
  } else if (!isPlainObject(report.image) || !isNonEmptyString(report.image.name) || !isNonEmptyString(report.image.version)) {
    return 'image 必須包含非空字串 name 與 version'
  }

  if (report.driver !== null && report.driver !== undefined) {
    if (!isPlainObject(report.driver)) return 'driver 必須是物件或 null'
    if (report.driver.version !== undefined && !isNullableString(report.driver.version)) return 'driver.version 型別不正確'
    if (report.driver.open_module !== undefined && !isNullableBool(report.driver.open_module)) return 'driver.open_module 型別不正確'
    if (report.driver.license !== undefined && !isNullableString(report.driver.license)) return 'driver.license 型別不正確'
    if (report.driver.cuda_version !== undefined && !isNullableString(report.driver.cuda_version)) return 'driver.cuda_version 型別不正確'
  } else if (['baseline', 'diag_running', 'completed'].includes(report.checkpoint)) {
    return `${report.checkpoint} 報告必須包含 driver 物件`
  }

  if (report.dcgm !== null && report.dcgm !== undefined) {
    if (!isPlainObject(report.dcgm)) return 'dcgm 必須是物件或 null'
    if (report.dcgm.version !== undefined && !isNullableString(report.dcgm.version)) return 'dcgm.version 型別不正確'
  }

  const needGpus = ['baseline', 'diag_running', 'completed'].includes(report.checkpoint)
  if (needGpus) {
    if (!Array.isArray(report.gpus) || report.gpus.length === 0) {
      return `${report.checkpoint} 報告必須包含非空 gpus 陣列`
    }
  } else if (report.gpus !== null && report.gpus !== undefined && !Array.isArray(report.gpus)) {
    return 'gpus 必須是陣列或 null'
  }
  if (Array.isArray(report.gpus)) {
    for (let i = 0; i < report.gpus.length; i++) {
      const err = validateGpuEntry(report.gpus[i], i, report.checkpoint, report.level === 0)
      if (err) return err
    }
  }

  if (report.xid !== null && report.xid !== undefined) {
    if (!isPlainObject(report.xid)) return 'xid 必須是物件或 null'
    if (report.xid.baseline !== null && report.xid.baseline !== undefined) {
      const err = validateXidList(report.xid.baseline, 'xid.baseline')
      if (err) return err
    } else if (needGpus) {
      return 'xid.baseline 必須是陣列'
    }
    if (report.checkpoint === 'completed') {
      const err = validateXidList(report.xid.after, 'xid.after')
      if (err) return err
    } else if (report.xid.after !== null && report.xid.after !== undefined) {
      const err = validateXidList(report.xid.after, 'xid.after')
      if (err) return err
    }
  } else if (needGpus) {
    return `${report.checkpoint} 報告必須包含 xid 物件`
  }

  const diagErr = validateDiag(report.diag, report.checkpoint)
  if (diagErr) return diagErr
  if (report.level === 0) {
    if (report.diag?.results?.length) return 'level 0 手動模式的 diag.results 必須為空陣列'
    if (report.checkpoint === 'completed') {
      if (report.diag.exit_code !== null) return 'level 0 手動模式的 diag.exit_code 必須為 null'
      if (report.timings?.diag_started_at !== null || report.timings?.diag_finished_at !== null) return 'level 0 手動模式的診斷時間必須為 null'
      if (report.xid.after.length) return 'level 0 手動模式的 xid.after 必須為空陣列'
    }
  }

  if (report.checkpoint === 'failed') {
    if (!isPlainObject(report.failure)) return 'failed 報告必須包含 failure 物件'
    if (!BURNIN_FAILURE_REASONS.includes(report.failure.reason)) {
      return `failure.reason 必須是已知原因碼：${String(report.failure.reason)}`
    }
    if (report.failure.detail !== undefined && report.failure.detail !== null) {
      if (typeof report.failure.detail !== 'string' || report.failure.detail.length > 200) {
        return 'failure.detail 必須是 ≤200 字的字串'
      }
    }
  } else if (report.failure !== null && report.failure !== undefined) {
    if (!isPlainObject(report.failure)) return 'failure 必須是物件或 null'
    if (!BURNIN_FAILURE_REASONS.includes(report.failure.reason)) {
      return `failure.reason 必須是已知原因碼：${String(report.failure.reason)}`
    }
    if (report.failure.detail !== undefined && report.failure.detail !== null) {
      if (typeof report.failure.detail !== 'string' || report.failure.detail.length > 200) {
        return 'failure.detail 必須是 ≤200 字的字串'
      }
    }
  }

  // Optional verbose progress from the image (bounded there to 300 lines of ≤200 chars).
  if (report.log !== null && report.log !== undefined) {
    if (!Array.isArray(report.log) || report.log.length > 300) return 'log 必須是最多 300 筆的陣列'
    for (let i = 0; i < report.log.length; i++) {
      const e = report.log[i]
      if (!isPlainObject(e) || !Number.isInteger(e.n) || e.n < 1 || !isNonEmptyString(e.at)
          || typeof e.msg !== 'string' || e.msg.length > 200 || /[\x00-\x1f\x7f]/.test(e.msg)) {
        return `log[${i}] 必須含正整數 n、時間 at 與 ≤200 字的單行 msg`
      }
      if (i > 0 && e.n <= report.log[i - 1].n) return 'log 的 n 必須遞增'
    }
  }

  if (report.timings !== null && report.timings !== undefined) {
    if (!isPlainObject(report.timings)) return 'timings 必須是物件或 null'
    for (const k of ['booted_at', 'diag_started_at', 'diag_finished_at']) {
      if (report.timings[k] !== undefined && !isNullableString(report.timings[k])) {
        return `timings.${k} 必須是字串或 null`
      }
    }
  }

  return null
}
