// Batch asset registry (W-06 slice 8 asset service): one explicit operator action enrolls one
// customer rack of 1..8 nodes. Local simulator records only (batch_asset / batch_asset_admission);
// never a real inventory, discovery source or shared control plane. Every enrolled node keeps its
// own independent Engine domain, and ordinary nodes without a batch_asset record never appear with
// an invented rack. GET paths are read-only: no seeding, no writes, no implicit registration.
import { randomUUID } from 'node:crypto'
import { digest } from './engine.mjs'
import { requireRole, shape, DomainError } from './policy.mjs'

// Only sim-* string IDs (alphanumeric + hyphen, <= 120) are accepted anywhere in a batch asset.
const simId = value => typeof value === 'string' && /^sim-[a-zA-Z0-9-]+$/.test(value) && value.length <= 120
const simNodeName = value => typeof value === 'string' && /^sim-[a-zA-Z0-9-]{1,48}$/.test(value)
const changed = () => new DomainError('BATCH_ASSET_CHANGED', 409)
// Plain text 1..40: no <>, no control characters. Inputs are trimmed once here; stored records must
// already be in that normalized form, so a tampered row cannot smuggle whitespace back in.
function labelText(value) {
  if (typeof value !== 'string' || value.length > 40 || /[<>\x00-\x1f\x7f-\x9f]/.test(value)) throw new DomainError('SCHEMA_INVALID')
  const trimmed = value.trim()
  if (!trimmed) throw new DomainError('SCHEMA_INVALID')
  return trimmed
}
const assetKeys = ['node_id', 'node_name', 'asset_id', 'domain_id', 'customer', 'rack', 'digest']
// Bind all identity/location fields including node_id; primary-key validation is additional.
const assetSemantic = record => ({ node_id: record.node_id, node_name: record.node_name, asset_id: record.asset_id, domain_id: record.domain_id, customer: record.customer, rack: record.rack })

export class BatchAssets {
  constructor(engine) { this.e = engine }
  // Stored-record integrity: exact key set, primitive shapes, normalized labels, semantic digest
  // recompute, primary key (the row must actually live under its own node_id, exactly once) and the
  // node name/asset/domain identity mapping. Tampered rows fail closed instead of silently vanishing.
  validatedAsset(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw changed()
    const keys = Object.keys(record)
    if (keys.length !== assetKeys.length || assetKeys.some(key => !keys.includes(key))) throw changed()
    if (!simId(record.node_id) || !simId(record.asset_id) || !simId(record.domain_id) || !simNodeName(record.node_name)) throw changed()
    for (const key of ['customer', 'rack']) {
      if (typeof record[key] !== 'string' || record[key].length > 40 || /[<>\x00-\x1f\x7f-\x9f]/.test(record[key]) || record[key].trim() !== record[key] || !record[key]) throw changed()
    }
    if (typeof record.digest !== 'string' || digest(assetSemantic(record)) !== record.digest) throw changed()
    const stored = this.e.get('batch_asset', record.node_id)
    if (!stored || JSON.stringify(stored) !== JSON.stringify(record)) throw changed()
    const node = this.e.get('node', record.node_id)
    if (!node || node.name !== record.node_name || node.asset_id !== record.asset_id || node.domain_id !== record.domain_id) throw changed()
    return record
  }
  validatedItems() {
    const items = this.e.all('batch_asset').map(record => this.validatedAsset(record))
    if (new Set(items.map(a => a.node_id)).size !== items.length) throw changed()
    return items
  }
  // GET-only view. No seeding: an empty store is an empty list. A blocked runtime stays read-only in
  // the view while every mutating path refuses to run.
  list() {
    return { items: this.validatedItems(), runtime: this.e.runtimeStatus() }
  }
  // Operator-only. Strict primitive validation happens BEFORE hashing; the admission record lives in
  // an independent namespace (batch_asset_admission, keyed actor:key). Replay-first: the same
  // actor+key+body returns the current read-only view without any new write; a different body under
  // the same key conflicts. One customer+rack pair can be enrolled exactly once. All count node
  // registrations and asset rows commit in one short transaction, so any failure rolls the whole
  // rack back with zero partial nodes.
  register(actorName, input, key) {
    const actor = requireRole(actorName, 'operator')
    shape(input, ['customer', 'rack', 'count'], ['customer', 'rack', 'count'])
    const customer = labelText(input.customer), rack = labelText(input.rack)
    if (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > 8) throw new DomainError('SCHEMA_INVALID')
    if (typeof key !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED')
    const runtime = this.e.runtimeStatus()
    if (runtime.blocked) throw new DomainError(runtime.reason, 503)
    const hash = digest(input)
    this.e.tx(() => {
      const admissionKey = actor.id + ':' + key
      const prior = this.e.get('batch_asset_admission', admissionKey)
      if (prior) {
        if (prior.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 409)
        return
      }
      const existing = this.validatedItems()
      if (existing.some(a => a.customer === customer && a.rack === rack)) throw new DomainError('BATCH_ASSET_EXISTS', 409)
      const nodeIds = []
      for (let i = 0; i < input.count; i++) {
        // Each registration mints a fresh node with its own independent domain (no shared control
        // assumption); e.register re-checks name uniqueness against every existing node, batch or
        // not, inside this same transaction.
        const node = this.e.register(actorName, { name: 'sim-fleet-' + randomUUID().replaceAll('-', '').slice(0, 12) })
        const record = { node_id: node.id, node_name: node.name, asset_id: node.asset_id, domain_id: node.domain_id, customer, rack, digest: '' }
        record.digest = digest(assetSemantic(record))
        this.e.put('batch_asset', record.node_id, record)
        nodeIds.push(record.node_id)
      }
      this.e.put('batch_asset_admission', admissionKey, { hash, node_ids: nodeIds })
      this.e.audit(actor.id, 'batch_asset_register', customer + '/' + rack, String(input.count))
    })
    return this.list()
  }
}
