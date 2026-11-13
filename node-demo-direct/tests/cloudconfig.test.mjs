import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCloudConfig } from '../server/cloudconfig.mjs'
import { saveConfigDriveVersion } from '../server/configdrive.mjs'

const NODE = '11111111-2222-4333-8444-555555555555'
const HASH = '$6$SYNTHsalt$' + 'x'.repeat(86)
const head = '#cloud-config\nhostname: syn-node\nusers:\n  - default\n'
const user = (lines) => head + '  - name: "operator"\n' + lines.map((l) => '    ' + l + '\n').join('') + 'ssh_pwauth: false\n'

test('missing space after a colon is a YAML error with its line, and the hash is not echoed', () => {
  const r = checkCloudConfig(user(['lock_passwd: false', `passwd:"${HASH}"`]))
  assert.equal(r.errors.length > 0, true)
  assert.match(r.errors[0], /第 7 行/)
  assert.doesNotMatch(r.errors.join(''), /SYNTHsalt/)
})

test('valid configs pass; empty and script user_data are not YAML-checked', () => {
  assert.deepEqual(checkCloudConfig(head + 'disable_root: true\n'), { errors: [], warnings: [] })
  assert.deepEqual(checkCloudConfig(user(['ssh_authorized_keys:', '  - "ssh-ed25519 AAAASYNTHETIC syn@host"', 'lock_passwd: true'])), { errors: [], warnings: [] })
  assert.deepEqual(checkCloudConfig(''), { errors: [], warnings: [] })
  assert.deepEqual(checkCloudConfig('#!/bin/sh\necho hi\n'), { errors: [], warnings: [] })
})

test('first line must be #cloud-config', () => {
  assert.match(checkCloudConfig('hostname: x\n').errors[0], /#cloud-config/)
})

test('a user with no key and a locked password cannot log in', () => {
  const r = checkCloudConfig(user(['ssh_authorized_keys: []', 'lock_passwd: true', `passwd: "${HASH}"`]))
  assert.match(r.errors[0], /沒有可用的登入方式/)
})

test('plaintext password is refused; password-only login warns about ssh_pwauth', () => {
  assert.match(checkCloudConfig(user(['lock_passwd: false', 'passwd: "hunter2"'])).errors[0], /雜湊/)
  const r = checkCloudConfig(user(['lock_passwd: false', `passwd: "${HASH}"`]))
  assert.deepEqual(r.errors, [])
  assert.match(r.warnings[0], /ssh_pwauth/)
})

test('a key plus a locked hash warns that the password has no effect', () => {
  const r = checkCloudConfig(user(['ssh_authorized_keys: ["ssh-ed25519 AAAASYNTHETIC syn@host"]', 'lock_passwd: true', `passwd: "${HASH}"`]))
  assert.deepEqual(r.errors, [])
  assert.match(r.warnings[0], /lock_passwd/)
})

test('saving refuses invalid cloud-config', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cd-lint-'))
  const doc = { meta_data: { uuid: NODE }, user_data: user(['lock_passwd: false', `passwd:"${HASH}"`]) }
  assert.throws(() => saveConfigDriveVersion(folder, JSON.stringify(doc), NODE), /不是有效的 YAML/)
})
