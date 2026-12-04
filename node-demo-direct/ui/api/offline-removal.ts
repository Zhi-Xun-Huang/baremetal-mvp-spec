import { demoHeaders } from '../client'
import type {
  OfflineRemovalPlan,
  OfflineRemovalReconcile,
  OfflineRemovalResolveRequest,
  OfflineRemovalResolveResult,
  OfflineRemovalView,
} from '../../contracts/demo-api'

export type Tr = (source: string, params?: Record<string, string | number>) => string

// Canonical zh-TW reason messages copied from server/domain.mjs `offlineRemovalReasons`.
// The UI always resolves errors by `code` through this table + tr() and never displays
// raw backend `error` strings verbatim.
export const OFFLINE_REMOVAL_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NOT_REMOVABLE: '固定控制節點不支援從 Demo 移除。',
  OFFLINE_REMOVAL_DISABLED: '離線強制退出尚未啟用。',
  OFFLINE_STATE_UNAVAILABLE: '無法核對 Ironic 或 Neutron 狀態，請重新查詢。',
  OFFLINE_EVIDENCE_MISSING: 'Ironic 未顯示電源故障或未知電源狀態，請走第 8、9 步。',
  NODE_LOCKED: 'Ironic 節點已有 reservation，請先核對進行中工作。',
  NODE_HAS_INSTANCE: '節點仍有 instance 或 allocation 關聯，請先解除。',
  NODE_IDENTITY_CHANGED: 'Ironic 節點身分與入庫紀錄不符。',
  OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE: 'console 已啟用或節點受保護，請管理員先處理。',
  PHYSICAL_PORT_SET_CHANGED: 'Ironic 實體網卡數量或 MAC 與紀錄不符。',
  UNEXPECTED_VIFS: '節點的 VIF 數量異常，請先核對。',
  VIF_IDENTITY_CHANGED: '固定 IP port 身分與本機紀錄不符。',
  DANGLING_VIF_REQUIRES_OPERATOR_REPAIR: 'VIF 指向不存在的 Neutron port，請先核對。',
  PORT_ALREADY_BOUND: 'Neutron port 仍有其他綁定，請先核對。',
  IP_OR_MAC_CONFLICT: '固定 IP 對應多個 port 或與目前 VIF 不符。',
  IP_IN_USE_BY_PORT: '固定 IP 已被另一筆保留紀錄占用。',
  ORPHAN_PORT_STILL_BOUND: 'Ironic 遺留 port 仍有綁定或身分不符。',
  JOB_IN_PROGRESS: '這台機器有執行中或結果未知的工作，請先核對原工作。',
  OFFLINE_CUSTOMER_HOLD: '客戶機保留尚未結束，請先核對。',
  BATCH_NODE_RESERVED: '批次仍保留這台機器，請等待結束或完成核對。',
  ADMINISTRATIVE_PENDING: '有執行中或結果未知的行政工作，請先核對。',
  LIVE_STATE_DRIFTED: '機器或網路狀態已變更，請重新準備計畫。',
  OFFLINE_REQUEST_INVALID: '離線退出請求欄位不符。',
  OFFLINE_CONFIRMATION_INVALID: '請確認有效計畫、維護窗及完整確認文字。',
  OFFLINE_RECONCILE_INVALID: '只可核對本機結果未知的離線退出工作。',
  OFFLINE_RECONCILE_UNAVAILABLE: '無法取得此封存工作的離線退出收據。',
  OFFLINE_REMOVAL_UNRESOLVED: '此機器仍有未核對完成的離線退出工作，請先處理原工作。',
  OFFLINE_RETRY_REQUIRES_READBACK: '請先唯讀核對原工作，確認 Ironic 節點仍存在。',
  OFFLINE_WRITE_REJECTED: 'OpenStack 已明確拒絕寫入，可重新準備計畫。',
  OFFLINE_FAILED_NO_WRITE: '未送出任何寫入即失敗，可重新查詢後再準備。',
  OFFLINE_RESOLUTION_CONFIRMATION_INVALID: '請輸入本次離線退出工作的完整終結確認文字。',
  OFFLINE_RESOLUTION_REQUIRES_READBACK: '請重新唯讀核對，確認節點仍存在且已不符合離線條件。',
  OFFLINE_CLOSED_PARTIAL: '操作者已終結離線退出，請核對並自行處理已生效的部分變更。',
  OFFLINE_MAINTENANCE_NOT_CONFIRMED: '無法確認節點在 maintenance。',
  OFFLINE_VIF_DETACH_NOT_CONFIRMED: '無法確認 VIF 已解除。',
  OFFLINE_READBACK_MISMATCH: '刪除或保留結果仍有差異，請核對原工作。',
  OFFLINE_RECEIPT_MISMATCH: '退出工作證據與原計畫不符。',
  OFFLINE_RESULT_UNKNOWN: '離線退出結果未確認，請唯讀核對原工作。',
})

// Difference codes emitted by server/remote.py and server/controller.mjs readback.
export const OFFLINE_REMOVAL_DIFF_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NODE_DELETE_NOT_CONFIRMED: '節點尚未確認刪除',
  PORT_DELETE_NOT_CONFIRMED: '固定 IP port 尚未確認刪除',
  PORT_RESERVATION_NOT_CONFIRMED: '固定 IP port 保留標記尚未確認',
  ORPHAN_PORT_NOT_CONFIRMED: '遺留 port 狀態尚未確認',
  OFFLINE_STATE_UNAVAILABLE: '無法核對 Ironic 或 Neutron 狀態，請重新查詢。',
})

export function offlineRemovalReasonText(code: string | null | undefined, tr: Tr): string {
  if (code && Object.prototype.hasOwnProperty.call(OFFLINE_REMOVAL_REASON_LABELS, code)) {
    return tr(OFFLINE_REMOVAL_REASON_LABELS[code]!)
  }
  return tr(OFFLINE_REMOVAL_REASON_LABELS.OFFLINE_STATE_UNAVAILABLE!)
}

export function offlineRemovalDiffText(code: string, tr: Tr): string {
  if (Object.prototype.hasOwnProperty.call(OFFLINE_REMOVAL_DIFF_LABELS, code)) {
    return tr(OFFLINE_REMOVAL_DIFF_LABELS[code]!)
  }
  if (Object.prototype.hasOwnProperty.call(OFFLINE_REMOVAL_REASON_LABELS, code)) {
    return tr(OFFLINE_REMOVAL_REASON_LABELS[code]!)
  }
  return code
}

export function isKnownOfflineRemovalCode(code: string | null | undefined): boolean {
  return Boolean(code && Object.prototype.hasOwnProperty.call(OFFLINE_REMOVAL_REASON_LABELS, code))
}

export class OfflineRemovalApiError extends Error {
  code: string
  status: number

  constructor(code: string, status: number) {
    super(code)
    this.name = 'OfflineRemovalApiError'
    this.code = code
    this.status = status
  }
}

export interface OfflineRemovalPlanRequest {
  releaseIp?: boolean
  retryOf?: string
}

export interface OfflineRemovalExecuteRequest {
  planId: string
  confirmation: string
  exclusiveWindow: true
  idempotencyKey: string
}

async function offlineRemovalPost<T>(
  operation: string,
  body: Record<string, unknown>,
  explicitNodeUuid?: string,
): Promise<T> {
  const baseHeaders = demoHeaders()
  const headers = explicitNodeUuid
    ? { ...baseHeaders, 'X-Demo-Node': explicitNodeUuid }
    : baseHeaders
  const nodeAtRequest = headers['X-Demo-Node'] ?? ''
  let response: Response
  try {
    response = await fetch('/demo-api/offline-removal/' + operation, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  } catch {
    throw new OfflineRemovalApiError('OFFLINE_STATE_UNAVAILABLE', 0)
  }
  const value = await response.json().catch(() => null)
  if (!explicitNodeUuid) {
    const currentNode = demoHeaders()['X-Demo-Node'] ?? ''
    if (nodeAtRequest !== currentNode) {
      throw new OfflineRemovalApiError('OFFLINE_STATE_UNAVAILABLE', 409)
    }
  }
  if (!response.ok) {
    const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
    const rawCode = typeof obj?.code === 'string' && obj.code.trim() ? obj.code.trim() : 'OFFLINE_STATE_UNAVAILABLE'
    throw new OfflineRemovalApiError(rawCode, response.status)
  }
  return value as T
}

export function newOfflineRemovalUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const offlineRemovalApi = {
  eligibility: () => offlineRemovalPost<OfflineRemovalView>('eligibility', {}),
  preparePlan: (input: OfflineRemovalPlanRequest = {}) => {
    const payload: Record<string, unknown> = {}
    if (typeof input.releaseIp === 'boolean') payload.releaseIp = input.releaseIp
    if (typeof input.retryOf === 'string' && input.retryOf) payload.retryOf = input.retryOf
    return offlineRemovalPost<OfflineRemovalPlan>('plans', payload)
  },
  execute: (input: OfflineRemovalExecuteRequest) =>
    offlineRemovalPost<{ jobId: string }>('execute', {
      planId: input.planId,
      confirmation: input.confirmation,
      exclusiveWindow: true,
      idempotencyKey: input.idempotencyKey,
    }),
  reconcile: (jobId: string, nodeUuid?: string) =>
    offlineRemovalPost<OfflineRemovalReconcile>('reconcile', { jobId }, nodeUuid),
  resolve: (input: OfflineRemovalResolveRequest) =>
    offlineRemovalPost<OfflineRemovalResolveResult>('resolve', {
      jobId: input.jobId,
      confirmation: input.confirmation,
    }),
}
