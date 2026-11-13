// Local notification receiver model; not a real email/webhook transport.
import { randomUUID } from 'node:crypto'
import { requireRole, shape, DomainError } from './policy.mjs'
export class NotificationQueue {
  constructor(engine) { this.e = engine }
  mode() { return this.e.get('meta', 'notification_sink')?.mode ?? 'healthy' }
  setMode(actor, input) {
    requireRole(actor, 'operator'); shape(input, ['mode'], ['mode'])
    if (!['healthy', 'reject', 'lost-ack'].includes(input.mode)) throw new DomainError('SCHEMA_INVALID')
    return this.e.tx(() => {
      this.e.put('meta', 'notification_sink', { mode: input.mode })
      this.e.audit('sim-operator', 'notification_sink', 'notification-sink', input.mode)
      return { mode: input.mode }
    })
  }
  projection(alert) {
    const record = this.e.get('notification', alert.id)
    return { id: alert.id, code: alert.code, job_id: alert.job_id, reason: alert.reason,
      delivery: record?.state ?? 'pending', acknowledged: alert.acknowledged,
      attempt_count: record?.attempt_count ?? 0, delivery_key: record?.delivery_key ?? 'delivery-' + alert.id,
      receipt_id: record?.receipt_id ?? null }
  }
  send(actor, alert) {
    requireRole(actor, 'operator')
    const entry = this.e.tx(() => {
      const old = this.e.get('notification', alert.id)
      if (old?.state === 'delivered') return null
      if (['sending', 'unknown'].includes(old?.state)) throw new DomainError('DELIVERY_UNKNOWN', 409)
      if ((old?.attempt_count ?? 0) >= 10) throw new DomainError('DELIVERY_LIMIT', 409)
      const next = { alert_id: alert.id, delivery_key: old?.delivery_key ?? 'delivery-' + alert.id, state: 'sending', attempt_count: (old?.attempt_count ?? 0) + 1, receipt_id: null }
      this.e.put('notification', alert.id, next); this.e.audit('sim-operator', 'notification_send', alert.id)
      return next
    })
    if (!entry) return this.projection(alert)
    // This call is deliberately outside the outbox transaction. Local receiver receipts are independent commits.
    if (this.e.db.isTransaction) throw new DomainError('STORAGE_UNAVAILABLE', 503)
    const mode = this.mode()
    if (mode === 'reject') {
      this.e.tx(() => this.e.put('notification', alert.id, { ...entry, state: 'failed' }))
    } else {
      const receipt = this.e.tx(() => {
        const old = this.e.get('notification_receipt', alert.id)
        if (old) {
          if (old.alert_id !== alert.id || old.delivery_key !== entry.delivery_key) throw new DomainError('DELIVERY_UNKNOWN', 409)
          return old
        }
        const value = { id: 'sim-receipt-' + randomUUID(), alert_id: alert.id, delivery_key: entry.delivery_key, accepted_at: this.e.time(), receiver: 'local-fixed-notification-sink' }
        this.e.put('notification_receipt', alert.id, value)
        return value
      })
      this.e.tx(() => this.e.put('notification', alert.id, { ...entry, state: mode === 'lost-ack' ? 'unknown' : 'delivered', receipt_id: mode === 'lost-ack' ? null : receipt.id }))
    }
    return this.projection(alert)
  }
  reconcile(actor, alert) {
    requireRole(actor, 'operator')
    return this.e.tx(() => {
      const entry = this.e.get('notification', alert.id)
      if (!entry || !['unknown', 'sending', 'delivered'].includes(entry.state)) throw new DomainError('STATE_NOT_ALLOWED', 409)
      const receipt = this.e.get('notification_receipt', alert.id)
      if (receipt && receipt.alert_id === alert.id && receipt.delivery_key === entry.delivery_key) {
        entry.state = 'delivered'; entry.receipt_id = receipt.id
        this.e.put('notification', alert.id, entry); this.e.audit('sim-operator', 'notification_reconcile', alert.id)
      }
      return this.projection(alert)
    })
  }
  acknowledge(actor, alert) {
    requireRole(actor, 'operator')
    return this.e.tx(() => {
      const current = this.e.must('alert', alert.id); current.acknowledged = true
      this.e.put('alert', alert.id, current); this.e.audit('sim-operator', 'alert_acknowledged', alert.id)
      return this.projection(current)
    })
  }
}
