import type {
  BatchAutoDeployStage,
  BatchAutoDeployStatus,
  BatchDeployBatch,
  BatchMemberStatus,
  BatchRunStatus,
  BurninAction,
  BurninLevel,
  DemoState,
  Job,
} from '../contracts/demo-api'
import {
  fallbackBurninAlert,
  resolveBurninAlert,
  type BurninAlertPayload,
  type TrackedBurninJob,
} from './burnin-alerts'

export type JobAlertTone = 'success' | 'error' | 'warning' | 'manual' | 'info'
export type JobAlertNotificationType = 'success' | 'error' | 'warning' | 'info'
export type JobAlertKind = 'burnin' | 'single' | 'batch' | 'auto_deploy'

export type JobAlertTarget =
  | { kind: 'machine'; nodeUuid: string; tab: 'burnin' | 'flow' }
  | { kind: 'batch'; batchId: string }
  | { kind: 'auto_deploy'; chainId: string }

export interface BatchSummaryCounts {
  succeeded: number
  failed: number
  unknown: number
  cancelled: number
  blocked: number
  pending: number
  total: number
}

export type JobAlertSummary =
  | { kind: 'batch_counts'; actionKey: string; counts: BatchSummaryCounts }
  | { kind: 'auto_stage'; stageKey: string | null; phase: BatchAutoDeployStatus['phase']; total: number }

export interface JobAlertPayload {
  key: string
  kind: JobAlertKind
  titleKey: string
  subject: string
  translateSubject?: boolean
  stepKey?: string
  resultKey: string
  summary?: JobAlertSummary
  fallbackMessageKey?: string
  fallbackMessageParams?: Record<string, string | number>
  tone: JobAlertTone
  type: JobAlertNotificationType
  finishedAt: string
  autoDismissMs: number
  needsAttention: boolean
  viewButtonKey: string
  target: JobAlertTarget
}

export interface TrackedSingleJob {
  jobId: string
  nodeUuid: string
  nodeName: string
  action: string
  level?: BurninLevel
}

export interface SingleJobAlertTransition {
  currentNodeFinished: JobAlertPayload[]
  otherNodeFinished: TrackedSingleJob[]
}

export const SUCCESS_AUTO_DISMISS_MS = 10_000

const BURNIN_ACTIONS = new Set<string>(['burnin', 'burnin_finish'])
const RUNNING_JOB_STATUSES = new Set<string>(['running', 'queued'])

const RUNNING_BATCH_STATUSES = new Set<BatchRunStatus>([
  'confirmed',
  'dispatching',
  'draining',
])

const ALERTABLE_BATCH_STATUSES = new Set<BatchRunStatus>([
  'completed',
  'partial',
  'cancelled',
  'needs_reconciliation',
  'paused_restart',
  'closed_unresolved',
])

const SUPPRESSING_BATCH_STATUSES = new Set<BatchRunStatus>([
  'confirmed',
  'dispatching',
  'draining',
  'paused_restart',
  'needs_reconciliation',
])

const TERMINAL_AUTO_PHASES = new Set<BatchAutoDeployStatus['phase']>([
  'completed',
  'partial',
  'stopped',
  'cancelled',
])

const AUTO_STAGE_ORDER: BatchAutoDeployStage[] = [
  'prepare',
  'inspect',
  'erase',
  'reinspect',
  'ip',
  'ready',
  'deploy',
]

const AUTO_CHAIN_BATCH_ACTIONS = new Set<BatchDeployBatch['action']>([
  'batch_prepare',
  'batch_inspect',
  'batch_erase',
  'batch_ip',
  'batch_ready',
  'batch_deploy',
])

const AUTO_CHAIN_SINGLE_ACTIONS = [
  'prepare',
  'inspect',
  'erase',
  'set_ip',
  'ready',
  'deploy',
]

const BATCH_ACTION_TO_SINGLE_ACTIONS: Record<BatchDeployBatch['action'], string[]> = {
  batch_prepare: ['prepare'],
  batch_inspect: ['inspect'],
  batch_erase: ['erase'],
  batch_ip: ['set_ip'],
  batch_ready: ['ready', 'set_ip'],
  batch_deploy: ['deploy'],
  batch_recycle: ['recycle'],
}

export const SINGLE_JOB_ACTION_LABELS: Record<string, string> = {
  enroll: '入庫建檔',
  prepare: '回收至可管理',
  inspect: '硬體盤點',
  erase: '磁碟擦除與儲存配置',
  ready: '網路與部署準備',
  deploy: '部署作業系統',
  accept: '交付驗收',
  recycle: '退役回收',
  decommission: '退出並刪除機器',
  power: '電源操作',
  set_ip: '設定部署 IP',
  burnin: 'GPU 跑測',
  burnin_finish: '結束 GPU 跑測',
  hold_start: '客戶機檢測保留',
  hold_restore: '還原客戶系統',
  hold_release: '放棄保留',
}

export const BATCH_ACTION_LABELS: Record<BatchDeployBatch['action'], string> = {
  batch_prepare: '批次回收至可管理',
  batch_inspect: '批次盤點',
  batch_erase: '批次擦除',
  batch_ip: '批次設定部署 IP',
  batch_ready: '批次網路準備',
  batch_deploy: '批次部署',
  batch_recycle: '批次退役回收',
}

export const AUTO_STAGE_LABELS: Record<BatchAutoDeployStage, string> = {
  prepare: '回收至可管理',
  inspect: '盤點',
  erase: '擦除',
  reinspect: '重新盤點',
  ip: '設定 IP',
  ready: '網路準備',
  deploy: '部署',
}

export function isBurninAction(action: string): action is BurninAction {
  return BURNIN_ACTIONS.has(action)
}

function isRunningJobStatus(status: string): boolean {
  return RUNNING_JOB_STATUSES.has(status)
}

function singleActionLabelKey(action: string): string {
  return SINGLE_JOB_ACTION_LABELS[action] ?? action
}

function nodeActionKey(nodeUuid: string, action: string): string {
  return `${nodeUuid}:${action}`
}

function toTrackedBurnin(tracked: TrackedSingleJob): TrackedBurninJob {
  return {
    jobId: tracked.jobId,
    nodeUuid: tracked.nodeUuid,
    nodeName: tracked.nodeName,
    action: isBurninAction(tracked.action) ? tracked.action : 'burnin',
    level: tracked.level,
  }
}

export function fromBurninAlertPayload(payload: BurninAlertPayload): JobAlertPayload {
  return {
    key: payload.jobId,
    kind: 'burnin',
    titleKey: payload.titleKey,
    subject: payload.nodeName,
    translateSubject: false,
    resultKey: payload.resultKey,
    fallbackMessageKey: payload.fallbackMessageKey,
    fallbackMessageParams: payload.fallbackMessageKey ? { name: payload.nodeName } : undefined,
    tone: payload.tone,
    type: payload.type,
    finishedAt: payload.finishedAt,
    // Burn-in results and manual mode ready never auto-dismiss.
    autoDismissMs: 0,
    needsAttention: payload.tone === 'error' || payload.tone === 'warning',
    viewButtonKey: '查看結果',
    target: { kind: 'machine', nodeUuid: payload.nodeUuid, tab: 'burnin' },
  }
}

export function extractActiveJobs(state: DemoState): Map<string, TrackedSingleJob> {
  const active = new Map<string, TrackedSingleJob>()
  const machineId = state.machine?.id ?? ''
  const machineName = state.machine?.name ?? ''

  if (machineId && !state.noNodes) {
    for (const job of state.jobs ?? []) {
      if (!job.id || !isRunningJobStatus(job.status)) continue
      active.set(job.id, {
        jobId: job.id,
        nodeUuid: machineId,
        nodeName: machineName || machineId,
        action: job.action,
        level: isBurninAction(job.action) && state.burnin?.running?.jobId === job.id
          ? state.burnin.running.level
          : undefined,
      })
    }

    const running = state.burnin?.running
    if (running?.jobId) {
      const existing = active.get(running.jobId)
      if (existing) {
        existing.level = running.level
      } else {
        const matchedJob = state.jobs?.find(j => j.id === running.jobId)
        const action: BurninAction = matchedJob && isBurninAction(matchedJob.action) ? matchedJob.action : 'burnin'
        active.set(running.jobId, {
          jobId: running.jobId,
          nodeUuid: machineId,
          nodeName: machineName || machineId,
          action,
          level: running.level,
        })
      }
    }
  }

  for (const blocker of state.fleetBlockers ?? []) {
    if (!blocker.jobId || !blocker.nodeUuid || !isRunningJobStatus(blocker.status)) continue
    if (!active.has(blocker.jobId)) {
      active.set(blocker.jobId, {
        jobId: blocker.jobId,
        nodeUuid: blocker.nodeUuid,
        nodeName: blocker.nodeName || blocker.nodeUuid,
        action: blocker.action,
      })
    }
  }

  return active
}

export function resolveSingleJobAlert(
  tracked: TrackedSingleJob,
  nodeState: DemoState,
  observedAt = new Date().toISOString(),
): JobAlertPayload {
  if (isBurninAction(tracked.action)) {
    return fromBurninAlertPayload(resolveBurninAlert(toTrackedBurnin(tracked), nodeState))
  }

  const job: Job | null = nodeState.jobs?.find(j => j.id === tracked.jobId) ?? null
  const action = job?.action ?? tracked.action
  if (isBurninAction(action)) {
    return fromBurninAlertPayload(resolveBurninAlert({ ...toTrackedBurnin(tracked), action }, nodeState))
  }

  const nodeName = nodeState.machine?.name || tracked.nodeName
  const finishedAt = job?.finishedAt ?? nodeState.updatedAt ?? observedAt
  const stepKey = singleActionLabelKey(action)

  if (job?.status === 'completed') {
    return {
      key: tracked.jobId,
      kind: 'single',
      titleKey: '工作已結束',
      subject: nodeName,
      translateSubject: false,
      stepKey,
      resultKey: '成功',
      tone: 'success',
      type: 'success',
      finishedAt,
      autoDismissMs: SUCCESS_AUTO_DISMISS_MS,
      needsAttention: false,
      viewButtonKey: '查看',
      target: { kind: 'machine', nodeUuid: tracked.nodeUuid, tab: 'flow' },
    }
  }

  if (job?.status === 'failed') {
    return {
      key: tracked.jobId,
      kind: 'single',
      titleKey: '工作已結束',
      subject: nodeName,
      translateSubject: false,
      stepKey,
      resultKey: '失敗',
      tone: 'error',
      type: 'error',
      finishedAt,
      autoDismissMs: 0,
      needsAttention: true,
      viewButtonKey: '查看',
      target: { kind: 'machine', nodeUuid: tracked.nodeUuid, tab: 'flow' },
    }
  }

  return {
    key: tracked.jobId,
    kind: 'single',
    titleKey: '工作已結束',
    subject: nodeName,
    translateSubject: false,
    stepKey,
    resultKey: '結果不明',
    tone: 'warning',
    type: 'warning',
    finishedAt,
    autoDismissMs: 0,
    needsAttention: true,
    viewButtonKey: '查看',
    target: { kind: 'machine', nodeUuid: tracked.nodeUuid, tab: 'flow' },
  }
}

export function fallbackSingleJobAlert(
  tracked: TrackedSingleJob,
  observedAt = new Date().toISOString(),
): JobAlertPayload {
  if (isBurninAction(tracked.action)) {
    return fromBurninAlertPayload(fallbackBurninAlert(toTrackedBurnin(tracked), observedAt))
  }
  return {
    key: tracked.jobId,
    kind: 'single',
    titleKey: '工作已結束',
    subject: tracked.nodeName,
    translateSubject: false,
    stepKey: singleActionLabelKey(tracked.action),
    resultKey: '結果不明',
    fallbackMessageKey: '{name} 的「{step}」已結束，無法取得結果，請查看',
    tone: 'warning',
    type: 'warning',
    finishedAt: observedAt,
    autoDismissMs: 0,
    needsAttention: true,
    viewButtonKey: '查看',
    target: { kind: 'machine', nodeUuid: tracked.nodeUuid, tab: 'flow' },
  }
}

function latestIso(timestamps: Array<string | null | undefined>, fallback: string): string {
  let best = ''
  let bestMs = Number.NEGATIVE_INFINITY
  for (const raw of timestamps) {
    if (!raw) continue
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = raw
    }
  }
  return best || fallback
}

function summarizeBatchCounts(batch: BatchDeployBatch): BatchSummaryCounts {
  const counts: Record<BatchMemberStatus, number> = {
    pending: 0,
    admitting: 0,
    running: 0,
    blocked: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    cancelled: 0,
  }
  const hasExplicitCounts = batch.counts && Object.values(batch.counts).some(v => typeof v === 'number' && v > 0)
  if (hasExplicitCounts) {
    for (const key of Object.keys(counts) as BatchMemberStatus[]) {
      counts[key] = Number(batch.counts[key] ?? 0)
    }
  } else {
    for (const member of batch.members ?? []) {
      if (member.status in counts) {
        counts[member.status] += 1
      }
    }
  }
  return {
    succeeded: counts.succeeded,
    failed: counts.failed,
    unknown: counts.unknown,
    cancelled: counts.cancelled,
    blocked: counts.blocked,
    pending: counts.pending + counts.admitting + counts.running,
    total: batch.members?.length ?? Object.values(counts).reduce((sum, n) => sum + n, 0),
  }
}

export function resolveBatchAlert(
  batch: BatchDeployBatch,
  observedAt = new Date().toISOString(),
): JobAlertPayload {
  const actionKey = BATCH_ACTION_LABELS[batch.action] ?? batch.action
  const counts = summarizeBatchCounts(batch)
  const finishedAt = latestIso(
    [batch.cancelledAt, ...(batch.members ?? []).map(m => m.finishedAt)],
    observedAt,
  )

  let resultKey = '需要核對'
  let tone: JobAlertTone = 'warning'
  let type: JobAlertNotificationType = 'warning'
  let autoDismissMs = 0
  let needsAttention = true

  switch (batch.status) {
    case 'completed':
      resultKey = '完成'
      tone = 'success'
      type = 'success'
      autoDismissMs = SUCCESS_AUTO_DISMISS_MS
      needsAttention = false
      break
    case 'partial':
      resultKey = '部分完成'
      tone = 'warning'
      type = 'warning'
      autoDismissMs = 0
      needsAttention = true
      break
    case 'cancelled':
      resultKey = '已取消'
      tone = 'info'
      type = 'info'
      autoDismissMs = 0
      needsAttention = false
      break
    case 'needs_reconciliation':
    case 'paused_restart':
    case 'closed_unresolved':
    default:
      resultKey = '需要核對'
      tone = 'warning'
      type = 'warning'
      autoDismissMs = 0
      needsAttention = true
      break
  }

  return {
    key: batch.batchId,
    kind: 'batch',
    titleKey: '批次工作已結束',
    subject: actionKey,
    translateSubject: true,
    resultKey,
    summary: { kind: 'batch_counts', actionKey, counts },
    tone,
    type,
    finishedAt,
    autoDismissMs,
    needsAttention,
    viewButtonKey: '查看',
    target: { kind: 'batch', batchId: batch.batchId },
  }
}

function detectStoppedStage(chain: BatchAutoDeployStatus): BatchAutoDeployStage | null {
  if (chain.phase === 'completed') return null

  for (let i = chain.steps.length - 1; i >= 0; i -= 1) {
    const step = chain.steps[i]!
    if (step.status !== 'skipped' && step.status !== 'completed') {
      return step.stage
    }
  }

  let bestIdx = -1
  for (const member of chain.members ?? []) {
    const stage = member.exclusion?.stage ?? (member.status !== 'succeeded' ? member.stage : null)
    if (!stage) continue
    const idx = AUTO_STAGE_ORDER.indexOf(stage)
    if (idx > bestIdx) bestIdx = idx
  }
  if (bestIdx >= 0) return AUTO_STAGE_ORDER[bestIdx]!

  for (let i = chain.steps.length - 1; i >= 0; i -= 1) {
    const step = chain.steps[i]!
    if (step.status !== 'skipped') return step.stage
  }
  return null
}

export function resolveAutoChainAlert(
  chain: BatchAutoDeployStatus,
  observedAt = new Date().toISOString(),
): JobAlertPayload {
  const stoppedStage = detectStoppedStage(chain)
  const stageKey = stoppedStage ? AUTO_STAGE_LABELS[stoppedStage] : null
  const timestamps: Array<string | null | undefined> = []
  for (const step of chain.steps ?? []) {
    if (!step.batch) continue
    timestamps.push(step.batch.cancelledAt)
    for (const member of step.batch.members ?? []) {
      timestamps.push(member.finishedAt)
    }
  }
  const finishedAt = latestIso(timestamps, observedAt)

  let resultKey = '已停止'
  let tone: JobAlertTone = 'error'
  let type: JobAlertNotificationType = 'error'
  let autoDismissMs = 0
  let needsAttention = true

  switch (chain.phase) {
    case 'completed':
      resultKey = '完成'
      tone = 'success'
      type = 'success'
      autoDismissMs = SUCCESS_AUTO_DISMISS_MS
      needsAttention = false
      break
    case 'partial':
      resultKey = '部分完成'
      tone = 'warning'
      type = 'warning'
      autoDismissMs = 0
      needsAttention = true
      break
    case 'cancelled':
      resultKey = '已取消'
      tone = 'info'
      type = 'info'
      autoDismissMs = 0
      needsAttention = false
      break
    case 'stopped':
    default:
      resultKey = '已停止'
      tone = 'error'
      type = 'error'
      autoDismissMs = 0
      needsAttention = true
      break
  }

  return {
    key: chain.chainId,
    kind: 'auto_deploy',
    titleKey: '全自動部署已結束',
    subject: '全自動部署',
    translateSubject: true,
    resultKey,
    summary: {
      kind: 'auto_stage',
      stageKey,
      phase: chain.phase,
      total: chain.members?.length ?? 0,
    },
    tone,
    type,
    finishedAt,
    autoDismissMs,
    needsAttention,
    viewButtonKey: '查看',
    target: { kind: 'auto_deploy', chainId: chain.chainId },
  }
}

export class JobAlertTracker {
  private readonly trackedJobs = new Map<string, TrackedSingleJob>()
  private readonly alertedJobIds = new Set<string>()
  private readonly suppressedJobIds = new Set<string>()
  private readonly activeBatchNodeActions = new Set<string>()

  private readonly trackedBatches = new Set<string>()
  private readonly alertedBatchIds = new Set<string>()
  private readonly suppressedBatchIds = new Set<string>()

  private readonly trackedChains = new Set<string>()
  private readonly alertedChainIds = new Set<string>()

  isSuppressedJobId(jobId: string): boolean {
    return this.suppressedJobIds.has(jobId)
  }

  isSuppressedBatchId(batchId: string): boolean {
    return this.suppressedBatchIds.has(batchId)
  }

  syncSuppression(batches: BatchDeployBatch[], activeAutoChain: BatchAutoDeployStatus | null): void {
    this.activeBatchNodeActions.clear()

    // 1. Auto-deploy chain: permanently suppress all inner stage batches and their member jobs.
    const activeChainNodes = new Set<string>()
    if (activeAutoChain) {
      for (const step of activeAutoChain.steps ?? []) {
        if (step.batchId) {
          this.suppressedBatchIds.add(step.batchId)
          this.trackedBatches.delete(step.batchId)
        }
        if (step.batch) {
          this.suppressedBatchIds.add(step.batch.batchId)
          this.trackedBatches.delete(step.batch.batchId)
          for (const member of step.batch.members ?? []) {
            if (member.jobId) {
              this.suppressedJobIds.add(member.jobId)
              this.trackedJobs.delete(member.jobId)
            }
          }
        }
      }
      if (activeAutoChain.phase === 'running') {
        for (const member of activeAutoChain.members ?? []) {
          if (!member.nodeUuid) continue
          activeChainNodes.add(member.nodeUuid)
          for (const action of AUTO_CHAIN_SINGLE_ACTIONS) {
            this.activeBatchNodeActions.add(nodeActionKey(member.nodeUuid, action))
          }
        }
      }
    }

    // 2. Batches: permanently suppress all known member jobIds; suppress member node+action while batch is active.
    for (const batch of batches) {
      if (
        activeChainNodes.size > 0
        && RUNNING_BATCH_STATUSES.has(batch.status)
        && AUTO_CHAIN_BATCH_ACTIONS.has(batch.action)
        && batch.members.length > 0
        && batch.members.every(m => activeChainNodes.has(m.nodeUuid))
      ) {
        this.suppressedBatchIds.add(batch.batchId)
        this.trackedBatches.delete(batch.batchId)
      }

      const mappedActions = BATCH_ACTION_TO_SINGLE_ACTIONS[batch.action] ?? []
      const batchActive = SUPPRESSING_BATCH_STATUSES.has(batch.status)
      for (const member of batch.members ?? []) {
        if (member.jobId) {
          this.suppressedJobIds.add(member.jobId)
          this.trackedJobs.delete(member.jobId)
        }
        if (batchActive && member.nodeUuid) {
          for (const action of mappedActions) {
            this.activeBatchNodeActions.add(nodeActionKey(member.nodeUuid, action))
          }
        }
      }
    }

    // 3. Retroactively suppress any tracked single-node job belonging to an active batch or chain.
    for (const [jobId, tracked] of [...this.trackedJobs.entries()]) {
      if (this.activeBatchNodeActions.has(nodeActionKey(tracked.nodeUuid, tracked.action))) {
        this.suppressedJobIds.add(jobId)
        this.trackedJobs.delete(jobId)
      }
    }
  }

  observeState(state: DemoState): SingleJobAlertTransition {
    const currentNodeFinished: JobAlertPayload[] = []
    const otherNodeFinished: TrackedSingleJob[] = []
    if (!state.machine?.id || state.noNodes) {
      return { currentNodeFinished, otherNodeFinished }
    }

    const active = extractActiveJobs(state)
    const hasFleetBlockers = Array.isArray(state.fleetBlockers)

    for (const [jobId, prev] of [...this.trackedJobs.entries()]) {
      if (active.has(jobId)) continue
      if (this.alertedJobIds.has(jobId) || this.suppressedJobIds.has(jobId)) {
        this.trackedJobs.delete(jobId)
        continue
      }

      if (prev.nodeUuid === state.machine.id) {
        this.trackedJobs.delete(jobId)
        this.alertedJobIds.add(jobId)
        currentNodeFinished.push(resolveSingleJobAlert(prev, state))
      } else if (hasFleetBlockers) {
        this.trackedJobs.delete(jobId)
        this.alertedJobIds.add(jobId)
        otherNodeFinished.push(prev)
      }
    }

    for (const [jobId, entry] of active) {
      if (this.alertedJobIds.has(jobId) || this.suppressedJobIds.has(jobId)) continue
      if (this.activeBatchNodeActions.has(nodeActionKey(entry.nodeUuid, entry.action))) {
        this.suppressedJobIds.add(jobId)
        continue
      }
      const existing = this.trackedJobs.get(jobId)
      if (existing) {
        this.trackedJobs.set(jobId, {
          ...existing,
          ...entry,
          level: entry.level ?? existing.level,
          nodeName: entry.nodeName || existing.nodeName,
        })
      } else {
        this.trackedJobs.set(jobId, entry)
      }
    }

    return { currentNodeFinished, otherNodeFinished }
  }

  /** Called when a running decommission job deletes the operated node (GET /state returns 404). */
  completeDecommissionDeleted(
    jobId: string,
    nodeUuid: string,
    nodeName: string,
    observedAt = new Date().toISOString(),
  ): JobAlertPayload | null {
    if (!jobId || this.alertedJobIds.has(jobId) || this.suppressedJobIds.has(jobId)) {
      this.trackedJobs.delete(jobId)
      return null
    }
    this.trackedJobs.delete(jobId)
    this.alertedJobIds.add(jobId)
    return {
      key: jobId,
      kind: 'single',
      titleKey: '工作已結束',
      subject: nodeName || nodeUuid,
      translateSubject: false,
      stepKey: singleActionLabelKey('decommission'),
      resultKey: '成功',
      tone: 'success',
      type: 'success',
      finishedAt: observedAt,
      autoDismissMs: SUCCESS_AUTO_DISMISS_MS,
      needsAttention: false,
      viewButtonKey: '查看',
      target: { kind: 'machine', nodeUuid, tab: 'flow' },
    }
  }

  observeBatches(batches: BatchDeployBatch[]): JobAlertPayload[] {
    const finished: JobAlertPayload[] = []
    for (const batch of batches) {
      if (!batch.batchId) continue
      if (this.suppressedBatchIds.has(batch.batchId)) {
        this.trackedBatches.delete(batch.batchId)
        continue
      }
      if (RUNNING_BATCH_STATUSES.has(batch.status)) {
        if (!this.alertedBatchIds.has(batch.batchId)) {
          this.trackedBatches.add(batch.batchId)
        }
        continue
      }
      if (ALERTABLE_BATCH_STATUSES.has(batch.status)) {
        if (this.trackedBatches.has(batch.batchId) && !this.alertedBatchIds.has(batch.batchId)) {
          this.trackedBatches.delete(batch.batchId)
          this.alertedBatchIds.add(batch.batchId)
          finished.push(resolveBatchAlert(batch))
        }
      }
    }
    return finished
  }

  observeAutoChain(chain: BatchAutoDeployStatus | null): JobAlertPayload | null {
    if (!chain?.chainId) return null
    if (chain.phase === 'running') {
      if (!this.alertedChainIds.has(chain.chainId)) {
        this.trackedChains.add(chain.chainId)
      }
      return null
    }
    if (TERMINAL_AUTO_PHASES.has(chain.phase)) {
      if (this.trackedChains.has(chain.chainId) && !this.alertedChainIds.has(chain.chainId)) {
        this.trackedChains.delete(chain.chainId)
        this.alertedChainIds.add(chain.chainId)
        return resolveAutoChainAlert(chain)
      }
    }
    return null
  }
}
