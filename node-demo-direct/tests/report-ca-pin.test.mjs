import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Controller } from '../server/controller.mjs'
import { Store } from '../server/store.mjs'

const PIN = 'de406853414a05b2ae294eb0af5fc25850330c8bf336b2bd519e8e004f7b74ce'
const NODE = '11111111-2222-4333-8444-555555555555'

function mint(over) {
  const self = { reportStore: { issue: () => ({ token: 'a'.repeat(64) }) }, profile: { nodeUuid: NODE },
    activeRuns: new Map(), reportEndpoint: 'https://192.0.2.10:8443', reportCaSha256: PIN, ...over }
  return Controller.prototype._mintReportUpload.call(self, { action: 'inspect' }).reportUpload
}

test('pinned fingerprint travels with the report upload; none when unset', () => {
  const pinned = mint()
  assert.equal(pinned.ca_sha256, PIN)
  assert.equal(pinned.endpoint, 'https://192.0.2.10:8443')
  assert.equal('ca_sha256' in mint({ reportCaSha256: '', reportEndpoint: 'http://192.0.2.10' }), false)
})

test('constructor rejects a malformed fingerprint or a pin over plain http', () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'ca-pin-')), 'demo.sqlite'))
  try {
    assert.throws(() => new Controller({ store, bridge: {}, reportEndpoint: 'https://x:8443', reportCaSha256: 'xyz' }), /64/)
    assert.throws(() => new Controller({ store, bridge: {}, reportEndpoint: 'http://x', reportCaSha256: PIN }), /https/)
    const ok = new Controller({ store, bridge: {}, reportEndpoint: 'https://x:8443', reportCaSha256: PIN.toUpperCase() })
    assert.equal(ok.reportCaSha256, PIN)
  } finally { store.close() }
})
