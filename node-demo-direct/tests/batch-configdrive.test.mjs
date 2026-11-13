import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  validateHostname,
  checkBatchHostnames,
  generateBatchHostnames,
  defaultBatchTemplate,
  validateBatchTemplate,
  renderNodeUserData,
  validateBatchNodes,
  renderBatchConfigDrives,
  renderBatchConfigDrivesStrict
} from '../server/batch-configdrive.mjs'
import { validateConfigDrive } from '../server/configdrive.mjs'

const HASH = '$6$rounds=4096$synthetic$K0i7.F4u7X4q.3t9C.1234567890abcdefghijklmnopqrstuvwxyz'
const SSH_KEY = 'ssh-ed25519 AAAASYNTHETIC_TEST_KEY test@example.com'

const VALID_NODES = [
  {
    nodeUuid: '11111111-2222-4333-8444-555555555551',
    ip: '10.0.0.11',
    mac: '02:00:00:00:00:01',
    nodeName: 'pilot-1'
  },
  {
    nodeUuid: '11111111-2222-4333-8444-555555555552',
    ip: '10.0.0.12',
    mac: '02:00:00:00:00:02',
    nodeName: 'pilot-2'
  }
]

test('validateHostname: enforces RFC 1123 label and FQDN specifications', () => {
  // Valid hostnames
  assert.equal(validateHostname('node-01').valid, true)
  assert.equal(validateHostname('worker-node-42').valid, true)
  assert.equal(validateHostname('ai').valid, true)
  assert.equal(validateHostname('123').valid, true)
  assert.equal(validateHostname('worker-01.aidc.internal').valid, true)

  // Invalid hostnames
  assert.equal(validateHostname('').valid, false)
  assert.equal(validateHostname('   ').valid, false)
  assert.match(validateHostname('-node').reason, /RFC 1123/)
  assert.match(validateHostname('node-').reason, /RFC 1123/)
  assert.match(validateHostname('node_01').reason, /RFC 1123/)
  assert.match(validateHostname('node 01').reason, /RFC 1123/)
  assert.match(validateHostname('node.').reason, /小數點/)
  assert.match(validateHostname('.node').reason, /小數點/)
  assert.match(validateHostname('node..local').reason, /小數點/)
  assert.match(validateHostname('a'.repeat(64)).reason, /63 個字元上限/)
  assert.match(validateHostname('a'.repeat(254)).reason, /253 個字元/)
})

test('checkBatchHostnames: verifies array validity and mutual uniqueness', () => {
  const valid = checkBatchHostnames(['worker-01', 'worker-02', 'worker-03'])
  assert.equal(valid.valid, true)
  assert.deepEqual(valid.errors, [])

  // Empty array
  const empty = checkBatchHostnames([])
  assert.equal(empty.valid, false)
  assert.match(empty.errors[0], /不能為空/)

  // Duplicate hostnames (case-insensitive)
  const dup = checkBatchHostnames(['worker-01', 'Worker-01'])
  assert.equal(dup.valid, false)
  assert.match(dup.errors[0], /主機名稱重複/)

  // Invalid hostname in list
  const invalid = checkBatchHostnames(['worker-01', 'invalid_name', 'worker-03'])
  assert.equal(invalid.valid, false)
  assert.match(invalid.errors[0], /第 2 台主機名稱無效/)
})

test('generateBatchHostnames: generates sequential RFC 1123 hostnames with padding', () => {
  const list1 = generateBatchHostnames({ prefix: 'worker-', startIndex: 1, padWidth: 2, count: 3 })
  assert.deepEqual(list1, ['worker-01', 'worker-02', 'worker-03'])

  const list2 = generateBatchHostnames({ prefix: 'gpu', startIndex: 0, padWidth: 3, count: 2 })
  assert.deepEqual(list2, ['gpu000', 'gpu001'])

  // Parameter validation
  assert.throws(() => generateBatchHostnames({ count: 0 }), /count 必須為正整數/)
  assert.throws(() => generateBatchHostnames({ count: -1 }), /count 必須為正整數/)
  assert.throws(() => generateBatchHostnames({ count: 2, startIndex: -1 }), /startIndex 必須為非負整數/)
  assert.throws(() => generateBatchHostnames({ count: 2, padWidth: 0 }), /padWidth 必須為 1 到 10 之間的整數/)
  assert.throws(() => generateBatchHostnames({ prefix: 'bad_prefix_', count: 2 }), /不符合 RFC 1123/)
})

test('defaultBatchTemplate: returns valid cloud-config template', () => {
  const tpl = defaultBatchTemplate()
  assert.match(tpl, /^#cloud-config/)
  const val = validateBatchTemplate(tpl)
  assert.equal(val.valid, true)
  assert.deepEqual(val.errors, [])
})

test('validateBatchTemplate: refuses syntax errors, missing #cloud-config, unfilled user, plaintext password and network override', () => {
  // Empty
  assert.equal(validateBatchTemplate('').valid, false)
  assert.match(validateBatchTemplate('').errors[0], /不能為空/)

  // Missing #cloud-config
  const noHeader = 'users:\n  - default\n'
  assert.equal(validateBatchTemplate(noHeader).valid, false)
  assert.match(validateBatchTemplate(noHeader).errors[0], /#cloud-config/)

  // Unfilled user
  const unfilled = `#cloud-config
users:
  - default
  - name: ""
    ssh_authorized_keys: ["${SSH_KEY}"]
`
  const valUnfilled = validateBatchTemplate(unfilled)
  assert.equal(valUnfilled.valid, false)
  assert.match(valUnfilled.errors[0], /空白/)

  // Plaintext password
  const plaintext = `#cloud-config
users:
  - default
  - name: testuser
    passwd: "plaintext_password"
    lock_passwd: false
`
  const valPlain = validateBatchTemplate(plaintext)
  assert.equal(valPlain.valid, false)
  assert.match(valPlain.errors.join('；'), /不要填明碼/)

  // No login method
  const noLogin = `#cloud-config
users:
  - default
  - name: testuser
`
  const valNoLogin = validateBatchTemplate(noLogin)
  assert.equal(valNoLogin.valid, false)
  assert.match(valNoLogin.errors.join('；'), /沒有可用的登入方式/)

  // Top-level network override
  const netOverride = `#cloud-config
network:
  version: 2
  ethernets:
    eth0:
      dhcp4: true
users:
  - default
  - name: testuser
    ssh_authorized_keys: ["${SSH_KEY}"]
`
  const valNet = validateBatchTemplate(netOverride)
  assert.equal(valNet.valid, false)
  assert.match(valNet.errors.join('；'), /不可包含 network 設定/)

  // YAML syntax error (missing space after colon)
  const yamlErr = `#cloud-config
users:
  - default
  - name: testuser
    passwd:"${HASH}"
`
  const valYaml = validateBatchTemplate(yamlErr)
  assert.equal(valYaml.valid, false)
  assert.match(valYaml.errors.join('；'), /不是有效的 YAML/)
})

test('renderNodeUserData: deterministically injects hostname and preserves defaults', () => {
  const template = `#cloud-config
users:
  - default
  - name: ops
    ssh_authorized_keys:
      - "${SSH_KEY}"
`
  const out1 = renderNodeUserData(template, 'worker-01')
  assert.match(out1, /hostname: worker-01/)
  assert.match(out1, /preserve_hostname: false/)
  assert.match(out1, /manage_etc_hosts: true/)

  // Existing hostname replaced in place
  const templateWithHost = `#cloud-config
hostname: old-node
users:
  - default
  - name: ops
    ssh_authorized_keys:
      - "${SSH_KEY}"
`
  const out2 = renderNodeUserData(templateWithHost, 'worker-02')
  assert.match(out2, /hostname: worker-02/)
  assert.equal(out2.includes('old-node'), false)

  // Comments preserved
  const templateWithComments = `#cloud-config
# System admin user
users:
  - default
`
  const out3 = renderNodeUserData(templateWithComments, 'worker-03')
  assert.match(out3, /# System admin user/)
})

test('validateBatchNodes: enforces private IPv4, valid MAC and UUID, and uniqueness', () => {
  assert.equal(validateBatchNodes(VALID_NODES).valid, true)

  // Non-private IP
  const badIp = [
    { ...VALID_NODES[0], ip: '8.8.8.8' },
    VALID_NODES[1]
  ]
  const valBadIp = validateBatchNodes(badIp)
  assert.equal(valBadIp.valid, false)
  assert.match(valBadIp.errors[0], /非有效私有 IPv4/)

  // Duplicate IP collision
  const dupIp = [
    VALID_NODES[0],
    { ...VALID_NODES[1], ip: VALID_NODES[0].ip }
  ]
  const valDupIp = validateBatchNodes(dupIp)
  assert.equal(valDupIp.valid, false)
  assert.match(valDupIp.errors[0], /固定 IP 衝突/)

  // Duplicate MAC collision
  const dupMac = [
    VALID_NODES[0],
    { ...VALID_NODES[1], mac: VALID_NODES[0].mac }
  ]
  assert.match(validateBatchNodes(dupMac).errors[0], /MAC 衝突/)

  // Malformed MAC
  const badMac = [
    { ...VALID_NODES[0], mac: 'invalid-mac' },
    VALID_NODES[1]
  ]
  assert.match(validateBatchNodes(badMac).errors[0], /MAC 格式不符/)

  // Duplicate UUID collision
  const dupUuid = [
    VALID_NODES[0],
    { ...VALID_NODES[1], nodeUuid: VALID_NODES[0].nodeUuid }
  ]
  assert.match(validateBatchNodes(dupUuid).errors[0], /UUID 重複/)

  // Malformed UUID
  const badUuid = [
    { ...VALID_NODES[0], nodeUuid: 'not-a-uuid' },
    VALID_NODES[1]
  ]
  assert.match(validateBatchNodes(badUuid).errors[0], /UUID 格式不符/)
})

test('renderBatchConfigDrives: end-to-end happy path with namingRule', () => {
  const template = defaultBatchTemplate()
  const result = renderBatchConfigDrives({
    templateUserData: template,
    nodes: VALID_NODES,
    namingRule: { prefix: 'worker-', startIndex: 1, padWidth: 2 }
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.equal(result.items.length, 2)

  // Node 1 checks
  const item1 = result.items[0]
  assert.equal(item1.nodeUuid, VALID_NODES[0].nodeUuid)
  assert.equal(item1.hostname, 'worker-01')
  assert.equal(typeof item1.sha256, 'string')
  assert.match(item1.sha256, /^[0-9a-f]{64}$/)
  assert.equal(item1.sizeBytes > 0, true)

  const doc1 = JSON.parse(item1.text)
  assert.equal(doc1.meta_data.uuid, VALID_NODES[0].nodeUuid)
  assert.equal(doc1.meta_data.hostname, 'worker-01')
  assert.equal(doc1.network_data.links[0].ethernet_mac_address, VALID_NODES[0].mac)
  assert.equal(doc1.network_data.networks[0].ip_address, VALID_NODES[0].ip)
  assert.match(doc1.user_data, /hostname: worker-01/)

  // Verify against existing single-node validator
  const validated1 = validateConfigDrive(item1.text, VALID_NODES[0].nodeUuid)
  assert.equal(validated1.sha256, item1.sha256)
  assert.equal(validated1.sizeBytes, item1.sizeBytes)

  // Node 2 checks
  const item2 = result.items[1]
  assert.equal(item2.nodeUuid, VALID_NODES[1].nodeUuid)
  assert.equal(item2.hostname, 'worker-02')
  const doc2 = JSON.parse(item2.text)
  assert.equal(doc2.meta_data.hostname, 'worker-02')
  assert.equal(doc2.network_data.networks[0].ip_address, VALID_NODES[1].ip)
  assert.match(doc2.user_data, /hostname: worker-02/)

  // Verify SHA256 of item 1 and item 2 differ because of unique UUID/IP/MAC/hostname
  assert.notEqual(item1.sha256, item2.sha256)
})

test('renderBatchConfigDrives: deterministic output on repeated execution (reproducibility)', () => {
  const template = defaultBatchTemplate()
  const params = {
    templateUserData: template,
    nodes: VALID_NODES,
    namingRule: { prefix: 'worker-', startIndex: 1, padWidth: 2 }
  }

  const run1 = renderBatchConfigDrives(params)
  const run2 = renderBatchConfigDrives(params)

  assert.equal(run1.ok, true)
  assert.equal(run2.ok, true)
  assert.equal(run1.items[0].text, run2.items[0].text)
  assert.equal(run1.items[0].sha256, run2.items[0].sha256)
  assert.equal(run1.items[1].text, run2.items[1].text)
  assert.equal(run1.items[1].sha256, run2.items[1].sha256)
})

test('renderBatchConfigDrives: supports explicit hostnames and custom network defaults', () => {
  const template = defaultBatchTemplate()
  const result = renderBatchConfigDrives({
    templateUserData: template,
    nodes: VALID_NODES,
    hostnames: ['master-node', 'storage-node'],
    defaults: {
      gateway: '10.0.0.1',
      netmask: '255.255.255.0',
      dns: ['10.0.0.2', '10.0.0.3'],
      mtu: 9000
    }
  })

  assert.equal(result.ok, true)
  assert.equal(result.items[0].hostname, 'master-node')
  assert.equal(result.items[1].hostname, 'storage-node')

  const parsed = JSON.parse(result.items[0].text)
  assert.equal(parsed.network_data.links[0].mtu, 9000)
  assert.equal(parsed.network_data.networks[0].routes[0].gateway, '10.0.0.1')
  assert.deepEqual(parsed.network_data.services, [{ type: 'dns', address: '10.0.0.2' }, { type: 'dns', address: '10.0.0.3' }])
})

test('renderBatchConfigDrives: fail-closed refuses invalid template or mismatched hostnames', () => {
  // Invalid template with plaintext password fails entire batch
  const badTemplate = `#cloud-config
users:
  - default
  - name: ops
    passwd: "plaintext-password"
    lock_passwd: false
`
  const resBadTpl = renderBatchConfigDrives({
    templateUserData: badTemplate,
    nodes: VALID_NODES,
    namingRule: { prefix: 'worker-' }
  })
  assert.equal(resBadTpl.ok, false)
  assert.equal(resBadTpl.items, null)
  assert.match(resBadTpl.errors.join('；'), /不要填明碼/)

  // Mismatched hostnames count
  const resMismatch = renderBatchConfigDrives({
    templateUserData: defaultBatchTemplate(),
    nodes: VALID_NODES,
    hostnames: ['worker-01'] // only 1 hostname for 2 nodes
  })
  assert.equal(resMismatch.ok, false)
  assert.match(resMismatch.errors[0], /數量 \(1\) 與節點數量 \(2\) 不符/)

  // Strict function throws Error
  assert.throws(() => renderBatchConfigDrivesStrict({
    templateUserData: badTemplate,
    nodes: VALID_NODES,
    namingRule: { prefix: 'worker-' }
  }), /不要填明碼/)
})
