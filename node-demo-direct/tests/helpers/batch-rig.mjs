// Shared rig for multi-node synthetic tests (W-16 S0). Lives under tests/helpers/ so the
// `tests/*.test.mjs` glob never picks it up. Synthetic data only: no network, no Python worker.
//
// Every node gets its own deferred() gate; a node's `prepare` stays running until the test resolves its
// gate. Ordering is observed through `calls[*].seq` (a monotonic counter), never through wall-clock time,
// so concurrency assertions are deterministic.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../../server/store.mjs'
import { Controller } from '../../server/controller.mjs'
import { SshBridge } from '../../server/bridge.mjs'
import { Fleet } from '../../server/fleet.mjs'
import { pilot } from '../../server/pilot-config.mjs'

export const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

export const execution = plan => ({ planId: plan.id, confirmation: plan.confirmation, exclusiveWindow: true, overwriteDisks: plan.destructive, idempotencyKey: randomUUID() })

export async function settled(c) {
  for (let i = 0; i < 100 && (c.store.unresolved()?.status === 'running' || c.refreshPromise); i++) await new Promise(r => setTimeout(r, 2))
  if (c.store.unresolved()?.status === 'running') throw new Error('node did not settle: ' + c.profile.nodeUuid)
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{nodes?: number}} [options] total node count including the pilot (default 2, minimum 1)
 */
export function rig(t, { nodes = 2 } = {}) {
  if (!Number.isInteger(nodes) || nodes < 1) throw new Error('nodes must be a positive integer')
  const folder = mkdtempSync(join(tmpdir(), 'aidc-parallel-')), store = new Store(join(folder, 'demo.sqlite'))
  const calls = [], gates = new Map(), snapshotGates = new Map()
  let seq = 0
  const factory = profile => new SshBridge({ profile, transport: async (action, payload, onEvent) => {
    calls.push({ seq: ++seq, nodeUuid: profile.nodeUuid, action, payload })
    if (action === 'snapshot') {
      const gate = snapshotGates.get(profile.nodeUuid)
      if (gate) await gate.promise
      return { ok: true, snapshot: { node: { uuid: profile.nodeUuid, name: profile.nodeName, provision_state: 'enroll', power_state: 'power off', maintenance: false, last_error: null }, vifs: [], checkedAt: new Date().toISOString() } }
    }
    if (action === 'prepare') {
      onEvent({ kind: 'info', message: 'synthetic-event-' + profile.nodeUuid })
      return gates.get(profile.nodeUuid).promise
    }
    throw new Error('Unexpected synthetic action ' + action)
  } })
  const legacy = new Controller({ store, bridge: factory(pilot), hardwareEnabled: true })
  store.set('enrolled', true)
  const fleet = new Fleet({ legacy, folder, hardwareEnabled: true, bridgeFactory: factory })
  const ids = [pilot.nodeUuid]
  for (let i = 1; i < nodes; i++) {
    const id = randomUUID(), letter = String.fromCharCode(97 + i), suffix = (0x66 + i - 1).toString(16).padStart(2, '0')
    fleet.attach({ displayName: 'Synthetic node ' + letter.toUpperCase(), profile: { ...pilot, nodeUuid: id, nodeName: 'synthetic-node-' + letter, registeredNode: true, inventoryOnly: true, disks: [], mac: '02:22:33:44:55:' + suffix, ip: '192.168.100.' + (30 + i) } })
    ids.push(id)
  }
  t.after(() => { fleet.shutdown(); fleet.closeChildren(); store.close() })
  const success = nodeUuid => ({ ok: true, result: { snapshot: { node: { uuid: nodeUuid, name: fleet.controllers.get(nodeUuid).profile.nodeName, provision_state: 'manageable', power_state: 'power off', maintenance: false, last_error: null }, vifs: [], checkedAt: new Date().toISOString() } } })
  return { fleet, store, calls, gates, snapshotGates, ids, success }
}
