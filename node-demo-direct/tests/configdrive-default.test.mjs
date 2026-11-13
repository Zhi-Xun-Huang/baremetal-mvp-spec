import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfigDrive, configDriveDefaults, saveConfigDriveVersion, validateConfigDrive } from '../server/configdrive.mjs'

const NODE = '11111111-2222-4333-8444-555555555555'
const profile = { nodeUuid: NODE, nodeName: 'syn-node', ip: '192.0.2.30', mac: '02:00:00:00:00:30' }

test('generated draft fills hostname, IP, MAC, gateway and DNS and is a valid ConfigDrive', () => {
  const text = defaultConfigDrive(profile, configDriveDefaults({ AIDC_CONFIGDRIVE_GATEWAY: '192.0.2.254', AIDC_CONFIGDRIVE_DNS: '192.0.2.53, 192.0.2.54' }))
  validateConfigDrive(text, NODE)
  const d = JSON.parse(text)
  assert.equal(d.meta_data.uuid, NODE)
  assert.equal(d.meta_data.hostname, 'syn-node')
  assert.deepEqual(d.meta_data.public_keys, {})
  assert.equal(d.network_data.links[0].ethernet_mac_address, profile.mac)
  const net = d.network_data.networks[0]
  assert.equal(net.ip_address, profile.ip)
  assert.equal(net.netmask, '255.255.255.0')
  assert.equal(net.routes[0].gateway, '192.0.2.254')
  assert.deepEqual(d.network_data.services, [{ type: 'dns', address: '192.0.2.53' }, { type: 'dns', address: '192.0.2.54' }])
  assert.match(d.user_data, /^#cloud-config\nhostname: syn-node\n/)
  // Credentials are left for the operator.
  assert.match(d.user_data, /name: ""/)
  assert.match(d.user_data, /ssh_authorized_keys: \[\]/)
  assert.match(d.user_data, /passwd: ""/)
  assert.match(d.user_data, /ssh_pwauth: false/)
})

test('defaults without overrides match the provisioning network', () => {
  assert.deepEqual(configDriveDefaults({}), { netmask: '255.255.255.0', gateway: '192.168.2.254', dns: ['192.168.2.26'], mtu: 1500 })
})

test('saving refuses the draft until the login user is filled; a filled draft saves', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cd-default-'))
  const text = defaultConfigDrive(profile, configDriveDefaults({}))
  assert.throws(() => saveConfigDriveVersion(folder, text, NODE), /登入帳號仍是空白/)
  const d = JSON.parse(text)
  d.user_data = d.user_data.replace('name: ""', 'name: "operator"').replace('ssh_authorized_keys: []', 'ssh_authorized_keys: ["ssh-ed25519 AAAASYNTHETIC syn@host"]')
  const saved = saveConfigDriveVersion(folder, JSON.stringify(d, null, 2), NODE)
  assert.match(saved.id, /^[0-9a-f-]{36}$/)
})
