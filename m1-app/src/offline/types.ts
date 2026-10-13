export type OfflineActor = 'viewer' | 'operator' | 'approver'
export interface SimNode {
  id: string; asset_id: string; asset_status?: string; domain_id: string; name: string; provision: string; power: string
  maintenance: boolean; revision: number; generation: number; observed_at: string
  readiness: string; workload_ready: boolean; health: string; vif: boolean; write_completed: boolean
  inventory: { node_revision: number; collected_at: string; generation: number; disk_ids: string[] } | null
  erase_proof: { node_revision: number; generation: number; completed: number; job_id: string } | null
  raid: { layout: string; sync: string } | null
  checks?: { check_id: string; result: string; waiting: boolean }[]
}
export interface SimImage { id: string; name: string; purpose: string; digest: string; qualification: string; bytes_verified: boolean }
export interface SimTemplate { id: string; kind: string; state: string; version?: number; digest: string; content: Record<string, unknown>; revision?: number; base_id?: string; published_id?: string }
export interface SimProfileRef { id: string; kind: 'timeout' | 'acceptance'; version: number; digest: string }
export interface SimProfile extends SimProfileRef { content: Record<string, unknown>; qualification: string }
export interface SimRuntime { blocked: boolean; reason: string | null; watermark_ms: number | null; clock_uncertain: boolean; storage_unavailable: boolean; recovery: string }
export interface SimPlan {
  id: string; node_id: string; node_revision: number; operation: string; fault: string; state: string; digest: string
  reasons: string[]; steps: string[]; expires_at: string; impact: string; original_job_id: string | null
  refs: { image: { id: string; digest: string }; templates: { id: string; digest: string; kind: string }[]; profiles?: { timeout: SimProfileRef; acceptance: SimProfileRef } }
}
export interface SimApproval { id: string; plan_id: string; plan_digest: string; actor: string; consumed_by: string | null }
export interface SimStep { name: string; status: string; submission_count: number; intent: string | null; started_at: string | null; deadline: string | null; completed_at: string | null; reason?: string }
export interface SimJob {
  id: string; node_id: string; operation: string; state: string; outcome: string; original_result: string; reason: string | null
  fence: string; plan_id: string; plan_digest: string; index: number; stop_after_current_step: boolean; steps: SimStep[]
  original_job_id: string | null; recovery_job_ids: string[]; created_at: string; updated_at: string; mode: string
}
export interface SimEvent { seq: number; job_id: string; node_id: string; type: string; message: string; received_at: string; plan_digest: string }
export interface SimArtifact { id: string; kind: string; digest: string; payload: unknown; simulated: boolean }
export interface SimDetails { job: SimJob; events: SimEvent[]; artifacts: SimArtifact[] }
export interface OfflineDashboard {
  runtime: SimRuntime; profiles: SimProfile[]
  mode: string; nodes: SimNode[]; images: SimImage[]; templates: SimTemplate[]; drafts: SimTemplate[]; plans: SimPlan[]
  approvals: SimApproval[]; jobs: SimJob[]
  alerts: { id: string; code: string; job_id: string; reason: string; delivery: string; acknowledged: boolean }[]
  audit: { seq: number; actor: string; action: string; target: string; detail: string; time: string }[]
  operations: { operation: string; label: string }[]; templateDefaults: Record<string, Record<string, unknown>>; faults: string[]
}
export interface Eligibility { operation: string; label: string; allowed: boolean; reasons: string[] }
export interface PlanInput { node_id: string; operation: string; fault: string; image_id: string; template_ids: string[]; timeout_profile_id?: string; acceptance_profile_id?: string }
export interface CrashCase { id: string; cut: string; title: string; description: string; expected_calls: number; expected_state: string; expected_fence: string }
export interface CrashSnapshot { job_state: string; intent_state: string; fence: string; submission_count: number; original_result: string; deadline_tick: number | null }
export interface CrashRun {
  id: string; case_id: string; cut: string; title: string; mode: string; outcome: string; created_at: string
  before: CrashSnapshot; recovered: CrashSnapshot; final: CrashSnapshot
  external: { calls: number; late_calls_prevented: number; sender_revoked: boolean; effect_state: string; independent_store: boolean }
  trace: { seq: number; actor: string; action: string; detail: string }[]
  checks: { name: string; pass: boolean; detail: string }[]; limitations: string[]
}
