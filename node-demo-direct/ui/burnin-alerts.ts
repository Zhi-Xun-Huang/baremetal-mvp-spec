import type { BurninAction, BurninLevel, DemoState, Job } from '../contracts/demo-api'

export type BurninAlertTone = 'success' | 'error' | 'warning' | 'manual'
export type BurninAlertNotificationType = 'success' | 'error' | 'warning' | 'info'

export interface TrackedBurninJob {
  jobId: string
  nodeUuid: string
  nodeName: string
  action: BurninAction
  level?: BurninLevel
}

export interface BurninAlertPayload {
  jobId: string
  nodeUuid: string
  nodeName: string
  action: BurninAction
  titleKey: string
  resultKey: string
  fallbackMessageKey?: string
  tone: BurninAlertTone
  type: BurninAlertNotificationType
  finishedAt: string
}

export interface BurninAlertTransition {
  currentNodeFinished: BurninAlertPayload[]
  otherNodeFinished: TrackedBurninJob[]
}

const BURNIN_ACTIONS = new Set<string>(['burnin', 'burnin_finish'])
const RUNNING_STATUSES = new Set<string>(['running', 'queued'])

function isBurninAction(action: string): action is BurninAction {
  return BURNIN_ACTIONS.has(action)
}

function isRunningStatus(status: string): boolean {
  return RUNNING_STATUSES.has(status)
}

export function extractActiveBurninJobs(state: DemoState): Map<string, TrackedBurninJob> {
  const active = new Map<string, TrackedBurninJob>()
  const machineId = state.machine?.id ?? ''
  const machineName = state.machine?.name ?? ''

  if (machineId && !state.noNodes) {
    for (const job of state.jobs ?? []) {
      if (!job.id || !isBurninAction(job.action) || !isRunningStatus(job.status)) continue
      active.set(job.id, {
        jobId: job.id,
        nodeUuid: machineId,
        nodeName: machineName || machineId,
        action: job.action,
        level: state.burnin?.running?.jobId === job.id ? state.burnin.running.level : undefined,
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
    if (!blocker.jobId || !blocker.nodeUuid || !isBurninAction(blocker.action) || !isRunningStatus(blocker.status)) continue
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

function classifyVerdict(verdict: string): Pick<BurninAlertPayload, 'titleKey' | 'resultKey' | 'tone' | 'type'> {
  switch (verdict) {
    case 'pass':
      return { titleKey: 'GPU 跑測已結束', resultKey: '通過', tone: 'success', type: 'success' }
    case 'fail':
      return { titleKey: 'GPU 跑測已結束', resultKey: '失敗', tone: 'error', type: 'error' }
    case 'warn':
      return { titleKey: 'GPU 跑測已結束', resultKey: '警告', tone: 'warning', type: 'warning' }
    case 'incomplete':
      return { titleKey: 'GPU 跑測已結束', resultKey: '不完整', tone: 'warning', type: 'warning' }
    default:
      return { titleKey: 'GPU 跑測已結束', resultKey: '結果未確認', tone: 'warning', type: 'warning' }
  }
}

export function resolveBurninAlert(tracked: TrackedBurninJob, nodeState: DemoState): BurninAlertPayload {
  const job: Job | null = nodeState.jobs?.find(j => j.id === tracked.jobId) ?? null
  const action: BurninAction = job && isBurninAction(job.action) ? job.action : tracked.action
  const latest = nodeState.burnin?.latest?.jobId === tracked.jobId ? nodeState.burnin.latest : null
  const historyItem = !latest ? (nodeState.burnin?.history?.find(h => h.jobId === tracked.jobId) ?? null) : null
  const summary = latest ?? historyItem
  const level: BurninLevel | undefined = summary?.level ?? tracked.level
  const nodeName = nodeState.machine?.name || tracked.nodeName
  const finishedAt = summary?.finishedAt ?? job?.finishedAt ?? nodeState.updatedAt ?? new Date().toISOString()

  if (action === 'burnin_finish') {
    if (job?.status === 'failed') {
      return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: '結束 GPU 跑測', resultKey: '失敗', tone: 'error', type: 'error', finishedAt }
    }
    if (job?.status === 'unknown') {
      return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: '結束 GPU 跑測', resultKey: '結果未確認', tone: 'warning', type: 'warning', finishedAt }
    }
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: '結束 GPU 跑測', resultKey: '已收尾', tone: 'success', type: 'success', finishedAt }
  }

  if (job?.status === 'failed') {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: 'GPU 跑測已結束', resultKey: '失敗', tone: 'error', type: 'error', finishedAt }
  }
  if (job?.status === 'unknown') {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: 'GPU 跑測已結束', resultKey: '結果未確認', tone: 'warning', type: 'warning', finishedAt }
  }

  if (level === 0 || job?.result?.includes('手動模式')) {
    if (job?.result?.includes('失敗')) {
      return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: 'GPU 跑測已結束', resultKey: '失敗', tone: 'error', type: 'error', finishedAt }
    }
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: 'GPU 跑測：手動模式已就緒', resultKey: '手動模式已就緒', tone: 'manual', type: 'info', finishedAt }
  }

  if (summary) {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, ...classifyVerdict(summary.verdict), finishedAt }
  }

  const jobResult = job?.result ?? ''
  if (jobResult.includes('：pass')) {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, ...classifyVerdict('pass'), finishedAt }
  }
  if (jobResult.includes('：fail')) {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, ...classifyVerdict('fail'), finishedAt }
  }
  if (jobResult.includes('：warn')) {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, ...classifyVerdict('warn'), finishedAt }
  }
  if (jobResult.includes('：incomplete')) {
    return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, ...classifyVerdict('incomplete'), finishedAt }
  }

  return { jobId: tracked.jobId, nodeUuid: tracked.nodeUuid, nodeName, action, titleKey: 'GPU 跑測已結束', resultKey: '結果未確認', tone: 'warning', type: 'warning', finishedAt }
}

export function fallbackBurninAlert(tracked: TrackedBurninJob, observedAt = new Date().toISOString()): BurninAlertPayload {
  return {
    jobId: tracked.jobId,
    nodeUuid: tracked.nodeUuid,
    nodeName: tracked.nodeName,
    action: tracked.action,
    titleKey: tracked.action === 'burnin_finish' ? '結束 GPU 跑測' : 'GPU 跑測已結束',
    resultKey: '結果未確認',
    fallbackMessageKey: '{name} 的跑測已結束，請查看結果',
    tone: 'warning',
    type: 'warning',
    finishedAt: observedAt,
  }
}

export class BurninAlertTracker {
  private readonly tracked = new Map<string, TrackedBurninJob>()
  private readonly alerted = new Set<string>()

  observe(state: DemoState): BurninAlertTransition {
    const currentNodeFinished: BurninAlertPayload[] = []
    const otherNodeFinished: TrackedBurninJob[] = []
    if (!state.machine?.id || state.noNodes) {
      return { currentNodeFinished, otherNodeFinished }
    }

    const active = extractActiveBurninJobs(state)
    const hasFleetBlockers = Array.isArray(state.fleetBlockers)

    for (const [jobId, prev] of [...this.tracked.entries()]) {
      if (active.has(jobId)) continue
      if (this.alerted.has(jobId)) {
        this.tracked.delete(jobId)
        continue
      }

      if (prev.nodeUuid === state.machine.id) {
        this.tracked.delete(jobId)
        this.alerted.add(jobId)
        currentNodeFinished.push(resolveBurninAlert(prev, state))
      } else if (hasFleetBlockers) {
        this.tracked.delete(jobId)
        this.alerted.add(jobId)
        otherNodeFinished.push(prev)
      }
    }

    for (const [jobId, entry] of active) {
      if (this.alerted.has(jobId)) continue
      const existing = this.tracked.get(jobId)
      if (existing) {
        this.tracked.set(jobId, {
          ...existing,
          ...entry,
          level: entry.level ?? existing.level,
          nodeName: entry.nodeName || existing.nodeName,
        })
      } else {
        this.tracked.set(jobId, entry)
      }
    }

    return { currentNodeFinished, otherNodeFinished }
  }
}
