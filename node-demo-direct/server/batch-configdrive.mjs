// Pure batch ConfigDrive generator for multi-node deployments (W-16 / T29c).
// Generates per-node ConfigDrives from a shared cloud-config template and per-node identities.
// No file system writes, no database or API dependencies.

import { parseDocument } from 'yaml'
import { validateConfigDrive, configDriveDefaults, configDriveLimit } from './configdrive.mjs'
import { checkCloudConfig } from './cloudconfig.mjs'
import { privateIPv4 } from './lan.mjs'
import { object } from './batch-core.mjs'

/**
 * @typedef {Object} BatchNodeInput
 * @property {string} nodeUuid - Ironic node UUID.
 * @property {string} ip - Fixed deployment IPv4 address.
 * @property {string} mac - PXE / provisioning MAC address.
 * @property {string} [hostname] - Optional explicitly assigned RFC 1123 hostname.
 * @property {string} [nodeName] - Fallback node display / inventory name.
 */

/**
 * @typedef {Object} BatchNamingRule
 * @property {string} [prefix] - Hostname prefix (e.g. 'worker-').
 * @property {number} [startIndex] - Starting index number (e.g. 1).
 * @property {number} [padWidth] - Zero-padding digit width (e.g. 2 -> '01').
 */

/**
 * @typedef {Object} BatchConfigDriveItem
 * @property {string} nodeUuid - Target node UUID.
 * @property {string} hostname - Assigned RFC 1123 hostname.
 * @property {string} text - Generated ConfigDrive JSON string.
 * @property {string} sha256 - Exact SHA256 digest of text.
 * @property {number} sizeBytes - Byte length of text.
 */

/**
 * @typedef {Object} BatchConfigDriveResult
 * @property {boolean} ok - True if all nodes passed validation and generated successfully.
 * @property {string[]} errors - List of blocking error messages if ok is false.
 * @property {string[]} warnings - Advisory warnings from cloudconfig linter.
 * @property {BatchConfigDriveItem[]|null} items - Generated items when ok is true, null otherwise.
 */

const UNFILLED_USER_PATTERN = /name:\s*["']\s*["']/
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function normalizeBatchMac(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(value)
    ? value.toLowerCase().replace(/-/g, ':') : null
}

export function normalizeBatchIPv4(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null
  const parts = value.split('.').map(Number)
  return parts.every(part => part <= 255) ? parts.join('.') : null
}

/**
 * Validates a single hostname string against RFC 1123 specifications.
 * Supports single labels (e.g. 'worker-01') and dot-separated FQDNs.
 * @param {string} hostname
 * @returns {{ valid: boolean, reason?: string, hostname?: string }}
 */
export function validateHostname(hostname) {
  if (typeof hostname !== 'string' || !hostname.trim()) {
    return { valid: false, reason: '主機名稱不能為空' }
  }
  const trimmed = hostname.trim()
  if (trimmed.length > 253) {
    return { valid: false, reason: '主機名稱總長度不能超過 253 個字元' }
  }
  const labels = trimmed.split('.')
  for (const label of labels) {
    if (!label) {
      return { valid: false, reason: '主機名稱不可有連續或首尾小數點' }
    }
    if (label.length > 63) {
      return { valid: false, reason: `主機名稱標籤 "${label}" 超過 63 個字元上限` }
    }
    if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)) {
      return {
        valid: false,
        reason: `主機名稱標籤 "${label}" 不符 RFC 1123 規範（只允許英文、數字與破折號，且不能以破折號開頭或結尾）`
      }
    }
  }
  return { valid: true, hostname: trimmed }
}

/**
 * Checks an array of hostnames for individual RFC 1123 validity and batch-wide uniqueness.
 * @param {string[]} hostnames
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function checkBatchHostnames(hostnames) {
  if (!Array.isArray(hostnames) || hostnames.length === 0) {
    return { valid: false, errors: ['主機名稱清單不能為空'] }
  }
  const errors = []
  const seen = new Map()
  for (let i = 0; i < hostnames.length; i++) {
    const raw = hostnames[i]
    const v = validateHostname(raw)
    if (!v.valid) {
      errors.push(`第 ${i + 1} 台主機名稱無效：${v.reason}`)
      continue
    }
    const lower = raw.toLowerCase()
    if (seen.has(lower)) {
      errors.push(`主機名稱重複：第 ${seen.get(lower) + 1} 台與第 ${i + 1} 台使用相同的主機名稱 "${raw}"`)
    } else {
      seen.set(lower, i)
    }
  }
  return { valid: errors.length === 0, errors }
}

/**
 * Generates an array of sequential RFC 1123 hostnames from prefix, start index, and pad width.
 * @param {Object} options
 * @param {string} [options.prefix='node-'] - Hostname prefix.
 * @param {number} [options.startIndex=1] - Starting integer number.
 * @param {number} [options.padWidth=2] - Zero-pad digit width.
 * @param {number} options.count - Number of hostnames to generate.
 * @returns {string[]}
 */
export function generateBatchHostnames({ prefix = 'node-', startIndex = 1, padWidth = 2, count }) {
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error('count 必須為正整數')
  }
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    throw new Error('startIndex 必須為非負整數')
  }
  if (!Number.isInteger(padWidth) || padWidth < 1 || padWidth > 10) {
    throw new Error('padWidth 必須為 1 到 10 之間的整數')
  }
  const hostnames = []
  for (let i = 0; i < count; i++) {
    const num = String(startIndex + i).padStart(padWidth, '0')
    const name = `${prefix}${num}`
    const v = validateHostname(name)
    if (!v.valid) {
      throw new Error(`產生的主機名稱 "${name}" 不符合 RFC 1123 規範：${v.reason}`)
    }
    hostnames.push(name)
  }
  return hostnames
}

/**
 * Returns a clean, syntactically valid default batch #cloud-config template.
 * @returns {string}
 */
export function defaultBatchTemplate() {
  return [
    '#cloud-config',
    'prefer_fqdn_over_hostname: false',
    'preserve_hostname: false',
    'manage_etc_hosts: true',
    'users:',
    '  - default',
    '  # 批次部署帳號：填寫 name，並填入 ssh_authorized_keys 或密碼雜湊（openssl passwd -6）',
    '  - name: "ops"',
    '    groups: [sudo]',
    '    shell: /bin/bash',
    '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
    '    ssh_authorized_keys:',
    '      - "ssh-ed25519 AAAASYNTHETIC_OPS_KEY ops@aidc"',
    '    lock_passwd: true',
    'disable_root: true',
    'ssh_pwauth: false',
    ''
  ].join('\n')
}

/**
 * Validates a shared cloud-config template string before rendering.
 * Refuses YAML syntax errors, unfilled users, plaintext passwords, or network override blocks.
 * @param {string} templateUserData
 * @returns {{ valid: boolean, errors: string[], warnings: string[] }}
 */
export function validateBatchTemplate(templateUserData) {
  const errors = []
  const warnings = []
  if (typeof templateUserData !== 'string' || !templateUserData.trim()) {
    errors.push('共用範本 user_data 不能為空')
    return { valid: false, errors, warnings }
  }
  if (!/^#cloud-config[ \t]*(\r?\n|$)/.test(templateUserData)) {
    errors.push('共用範本 user_data 第一行必須是 #cloud-config')
    return { valid: false, errors, warnings }
  }
  if (UNFILLED_USER_PATTERN.test(templateUserData)) {
    errors.push('共用範本的登入帳號仍是空白（name: ""）；請填寫有效帳號名稱與公鑰或密碼雜湊')
  }

  const lint = checkCloudConfig(templateUserData)
  if (lint.errors?.length) {
    errors.push(...lint.errors)
  }
  if (lint.warnings?.length) {
    warnings.push(...lint.warnings)
  }

  // Ensure template does not attempt to override network configuration in user_data.
  try {
    const doc = parseDocument(templateUserData, { uniqueKeys: true })
    if (doc.contents?.has?.('network')) {
      errors.push('共用範本不可包含 network 設定；逐台固定 IP 與 MAC 必須取自節點登錄資料，不可在範本中覆寫')
    }
  } catch {
    // Parser errors are already captured by checkCloudConfig above.
  }

  return { valid: errors.length === 0, errors, warnings }
}

// Both deployment requests and the saved library must reject plaintext credentials.
export function batchTemplateIsValid(template) {
  try {
    if (!validateBatchTemplate(template).valid) return false
    const data = parseDocument(template, { uniqueKeys: true }).toJS()
    const hash = value => typeof value === 'string' && /^\$(1|5|6|y|2[aby])\$/.test(value)
    const safePasswordFields = value => !object(value) || ['password', 'passwd', 'hashed_passwd', 'plain_text_passwd']
      .every(key => value[key] == null || value[key] === '' || (key !== 'plain_text_passwd' && hash(value[key])))
    if (!safePasswordFields(data) || (Array.isArray(data?.users) && !data.users.every(safePasswordFields))) return false
    const change = data?.chpasswd
    if (change?.list !== undefined && (typeof change.list !== 'string' || !change.list.trim().split('\n')
      .every(line => line.indexOf(':') > 0 && hash(line.slice(line.indexOf(':') + 1).trim())))) return false
    if (change?.users !== undefined && (!Array.isArray(change.users)
      || !change.users.every(user => object(user) && user.type === 'hash' && hash(user.password)))) return false
    return true
  } catch { return false }
}

/**
 * Pure function to render single node user_data from a shared template and assigned hostname.
 * Deterministically injects hostname and ensures hostname-management defaults.
 * @param {string} templateUserData
 * @param {string} hostname
 * @returns {string}
 */
export function renderNodeUserData(templateUserData, hostname) {
  const doc = parseDocument(templateUserData)
  doc.set('hostname', hostname)
  if (!doc.has('preserve_hostname')) doc.set('preserve_hostname', false)
  if (!doc.has('prefer_fqdn_over_hostname')) doc.set('prefer_fqdn_over_hostname', false)
  if (!doc.has('manage_etc_hosts')) doc.set('manage_etc_hosts', true)
  return doc.toString()
}

/**
 * Validates batch node identity inputs (UUID, IP, MAC) and mutual uniqueness.
 * @param {BatchNodeInput[]} nodes
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateBatchNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { valid: false, errors: ['節點清單不能為空'] }
  }
  const errors = []
  const seenUuids = new Map()
  const seenIps = new Map()
  const seenMacs = new Map()

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const idx = i + 1

    if (!node || typeof node !== 'object') {
      errors.push(`第 ${idx} 台節點資料格式不符`)
      continue
    }

    // Node UUID
    if (typeof node.nodeUuid !== 'string' || !UUID_REGEX.test(node.nodeUuid)) {
      errors.push(`第 ${idx} 台節點 UUID 格式不符：${node.nodeUuid ?? '未提供'}`)
    } else {
      const lowerUuid = node.nodeUuid.toLowerCase()
      if (seenUuids.has(lowerUuid)) {
        errors.push(`節點 UUID 重複：第 ${seenUuids.get(lowerUuid)} 台與第 ${idx} 台使用相同 UUID`)
      } else {
        seenUuids.set(lowerUuid, idx)
      }
    }

    // IP address
    const ip = normalizeBatchIPv4(node.ip)
    if (!ip || !privateIPv4(ip)) {
      errors.push(`第 ${idx} 台節點 IP 非有效私有 IPv4 位址：${node.ip ?? '未提供'}`)
    } else {
      if (seenIps.has(ip)) {
        errors.push(`節點固定 IP 衝突：第 ${seenIps.get(ip)} 台與第 ${idx} 台使用相同 IP (${node.ip})`)
      } else {
        seenIps.set(ip, idx)
      }
    }

    // MAC address
    const normMac = normalizeBatchMac(node.mac)
    if (!normMac) {
      errors.push(`第 ${idx} 台節點 MAC 格式不符：${node.mac ?? '未提供'}`)
    } else {
      if (seenMacs.has(normMac)) {
        errors.push(`節點 MAC 衝突：第 ${seenMacs.get(normMac)} 台與第 ${idx} 台使用相同 MAC (${node.mac})`)
      } else {
        seenMacs.set(normMac, idx)
      }
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Main batch ConfigDrive generator.
 * Pure function: takes shared template + node identities, returns per-node ConfigDrives.
 * Fails closed on any template or per-node validation failure.
 *
 * @param {Object} params
 * @param {string} params.templateUserData - Shared cloud-config user_data template.
 * @param {BatchNodeInput[]} params.nodes - Array of node identity records.
 * @param {string[]} [params.hostnames] - Optional explicit list of RFC 1123 hostnames.
 * @param {BatchNamingRule} [params.namingRule] - Optional automatic naming rule.
 * @param {Object} [params.defaults] - Optional network defaults overriding configDriveDefaults().
 * @returns {BatchConfigDriveResult}
 */
export function renderBatchConfigDrives({ templateUserData, nodes, hostnames, namingRule, defaults }) {
  // 1. Template validation
  const tpl = validateBatchTemplate(templateUserData)
  if (!tpl.valid) {
    return { ok: false, errors: tpl.errors, warnings: tpl.warnings, items: null }
  }

  // 2. Node identity validation
  const nodeVal = validateBatchNodes(nodes)
  if (!nodeVal.valid) {
    return { ok: false, errors: nodeVal.errors, warnings: tpl.warnings, items: null }
  }

  // 3. Resolve hostnames
  let resolvedHostnames = []
  if (Array.isArray(hostnames)) {
    if (hostnames.length !== nodes.length) {
      return {
        ok: false,
        errors: [`主機名稱數量 (${hostnames.length}) 與節點數量 (${nodes.length}) 不符`],
        warnings: tpl.warnings,
        items: null
      }
    }
    resolvedHostnames = hostnames
  } else if (namingRule && typeof namingRule === 'object') {
    try {
      resolvedHostnames = generateBatchHostnames({ ...namingRule, count: nodes.length })
    } catch (err) {
      return {
        ok: false,
        errors: [`主機名稱規則產生失敗：${err.message}`],
        warnings: tpl.warnings,
        items: null
      }
    }
  } else {
    // Fall back to node.hostname or node.nodeName
    resolvedHostnames = nodes.map(n => n.hostname || n.nodeName || '')
  }

  // Check batch hostnames
  const hnVal = checkBatchHostnames(resolvedHostnames)
  if (!hnVal.valid) {
    return { ok: false, errors: hnVal.errors, warnings: tpl.warnings, items: null }
  }

  // 4. Merge network defaults
  const netDefaults = { ...configDriveDefaults(), ...defaults }

  // 5. Render per-node ConfigDrives
  const items = []
  const renderErrors = []

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const hostname = resolvedHostnames[i]
    // Mixed-subnet batches: each node may carry its own subnet's netmask, gateway, DNS and MTU.
    const nodeNet = { ...netDefaults, ...(node.networkDefaults ?? {}) }

    try {
      const nodeUserData = renderNodeUserData(templateUserData, hostname)
      const userLint = checkCloudConfig(nodeUserData)
      if (userLint.errors?.length) {
        renderErrors.push(`第 ${i + 1} 台 (${hostname}) user_data 驗證未通過：${userLint.errors.join('；')}`)
        continue
      }

      const meta_data = {
        uuid: node.nodeUuid,
        name: hostname,
        hostname: hostname,
        public_keys: {}
      }

      const network_data = {
        links: [
          {
            id: 'provisioning',
            type: 'phy',
            ethernet_mac_address: normalizeBatchMac(node.mac),
            mtu: nodeNet.mtu
          }
        ],
        networks: [
          {
            id: 'provisioning_ipv4',
            type: 'ipv4',
            link: 'provisioning',
            ip_address: normalizeBatchIPv4(node.ip),
            netmask: nodeNet.netmask,
            routes: nodeNet.gateway ? [
              {
                network: '0.0.0.0',
                netmask: '0.0.0.0',
                gateway: nodeNet.gateway
              }
            ] : []
          }
        ],
        services: nodeNet.dns.map(address => ({ type: 'dns', address }))
      }

      const text = JSON.stringify({ meta_data, network_data, user_data: nodeUserData }, null, 2)
      const checked = validateConfigDrive(text, node.nodeUuid)

      items.push({
        nodeUuid: node.nodeUuid,
        hostname,
        text: checked.text,
        sha256: checked.sha256,
        sizeBytes: checked.sizeBytes
      })
    } catch (err) {
      renderErrors.push(`第 ${i + 1} 台 (${hostname}) 產生 ConfigDrive 失敗：${err.message}`)
    }
  }

  if (renderErrors.length > 0) {
    return { ok: false, errors: renderErrors, warnings: tpl.warnings, items: null }
  }

  return { ok: true, errors: [], warnings: tpl.warnings, items }
}

/**
 * Strict variant of renderBatchConfigDrives: throws Error if not ok, otherwise returns items.
 * @param {Parameters<typeof renderBatchConfigDrives>[0]} params
 * @returns {BatchConfigDriveItem[]}
 */
export function renderBatchConfigDrivesStrict(params) {
  const result = renderBatchConfigDrives(params)
  if (!result.ok) {
    throw new Error(result.errors.join('；'))
  }
  return result.items
}
