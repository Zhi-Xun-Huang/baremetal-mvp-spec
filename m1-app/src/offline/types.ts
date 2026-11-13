export type OfflineActor = 'viewer' | 'operator' | 'approver'
export interface DeploymentView { batch_id?: string | null }
export interface BatchAsset { node_id: string; node_name: string; asset_id: string; domain_id: string; customer: string; rack: string; digest: string }
export interface BatchAssetList { items: BatchAsset[]; runtime: SimRuntime }
export interface BatchRackInput { customer: string; rack: string; count: number }
export interface BatchLimits { global: number; per_rack: number; per_domain: number }
export interface BatchInput { title: string; customer: string; recipe_id: string; node_ids: string[]; canary_ids: string[]; limits: BatchLimits; scenario: string; fault_node_id?: string }
export interface BatchWaveEntry { deployment_id: string; node_id: string; plan_id: string; plan_digest: string; approval_id: string | null; job_id: string | null }
export interface BatchWave { id: string; batch_id: string; index: number; phase_index: number; digest: string; state: 'prepared' | 'approved' | 'running' | 'completed' | 'superseded'; entries: BatchWaveEntry[]; created_at: string; approved_by: string | null }
export interface BatchView { can_supersede?: boolean }
export interface BatchMemberView { node_id: string; node_name: string; rack: string; domain_id: string; canary: boolean; deployment: DeploymentView }
export interface BatchView { id: string; title: string; customer: string; recipe: RecipeSource; digest: string; limits: BatchLimits; approved: boolean; released: boolean; stopped: boolean; state: string; blocked_reason: string | null; runtime: SimRuntime; members: BatchMemberView[]; wave: BatchWave | null; can_approve: boolean; can_release: boolean; can_prepare: boolean; can_approve_wave: boolean; can_run: boolean; can_stop: boolean; created_at: string }
export interface BatchList { items: BatchView[]; runtime: SimRuntime }
export interface BatchChildAction { deployment_id: string; action: 'recovery-prepare' | 'recovery-approve' | 'recovery-run' | 'retry-acceptance'; fault?: DeploymentRecoveryFault }
export type NotificationSinkMode = 'healthy' | 'reject' | 'lost-ack'
export interface DeploymentStage { id: string; label: string; operation: string; description: string; destructive: boolean }
export interface DeploymentScenario { id: string; label: string; fault_stage: string | null; fault: string }
export interface DeploymentInput { title: string; node_id: string; image_id?: string; template_ids?: string[]; scenario: string; timeout_profile_id?: string; acceptance_profile_id?: string; recipe_id?: string }
export interface RecipeChoice { image_id: string; template_ids: string[]; timeout_profile_id: string; acceptance_profile_id: string }
export interface RecipeDraftInput { name: string; description: string; choice: RecipeChoice; base_id?: string }
export interface RecipeDraftEdit { name: string; description: string; choice: RecipeChoice; revision: number }
export interface RecipeDraft { id: string; family_id: string; name: string; description: string; choice: RecipeChoice; refs: SimPlan['refs']; state: 'draft' | 'published'; revision: number; digest: string; base_id: string | null; created_by: string; created_at: string; published_id?: string; diff?: { before: unknown; after: unknown } }
export interface RecipeVersion { id: string; family_id: string; name: string; description: string; choice: RecipeChoice; refs: SimPlan['refs']; state: 'published' | 'retired'; version: number; digest: string; created_by: string; published_by: string; published_at: string }
export interface RecipeVersionView extends RecipeVersion { usable: boolean; blocked_reason: string | null }
export interface RecipeList { drafts: RecipeDraft[]; versions: RecipeVersionView[]; runtime: SimRuntime }
export interface RecipeSource { id: string; family_id: string; name: string; version: number; digest: string }
export interface DeploymentAlert { id: string; code: string; job_id: string; reason: string; delivery: 'pending' | 'sending' | 'failed' | 'unknown' | 'delivered'; acknowledged: boolean; attempt_count: number; delivery_key: string; receipt_id: string | null }
export interface DeploymentPhase extends DeploymentStage { state: string; resolved_by_recovery?: boolean; plan: SimPlan | null; approval: SimApproval | null; job: SimJob | null; attempts: { plan_id: string; job_id: string | null; state: string; reason: string | null }[] }
export type DeploymentRecoveryFault = 'success' | 'unknown-submit'
export interface DeploymentRecoveryView { original_job_id: string; plan: SimPlan; approval: SimApproval | null; job: SimJob | null; state: string; blocked_reason: string | null; can_prepare: boolean; can_approve: boolean; can_run: boolean; attempts: { plan_id: string; job_id: string | null; state: string; reason: string | null }[] }
export interface DeploymentView { id: string; title: string; node_id: string; node_name: string; scenario: string; state: 'ready' | 'awaiting_approval' | 'approved' | 'running' | 'needs_attention' | 'delivered' | 'stopped'; blocked_reason: string | null; current_index: number | null; completed_count: number; phases: DeploymentPhase[]; node: SimNode; runtime: SimRuntime; alerts: DeploymentAlert[]; sink_mode: NotificationSinkMode; accepted: boolean; can_prepare: boolean; can_approve: boolean; can_run: boolean; can_stop: boolean; can_retry_acceptance: boolean; can_prepare_recovery?: boolean; recovery?: DeploymentRecoveryView | null; recipe?: RecipeSource | null; created_at: string; updated_at: string }
export interface DeploymentList { items: DeploymentView[]; stages: DeploymentStage[]; scenarios: DeploymentScenario[]; sink_mode: NotificationSinkMode }
export interface SimNode {
  id: string; asset_id: string; asset_status?: string; domain_id: string; name: string; provision: string; power: string
  maintenance: boolean; revision: number; generation: number; observed_at: string
  readiness: string; workload_ready: boolean; health: string; vif: boolean; write_completed: boolean
  inventory: { node_revision: number; collected_at: string; generation: number; disk_ids: string[] } | null
  erase_proof: { node_revision: number; generation: number; completed: number; job_id: string } | null
  raid: { layout: string; sync: string } | null
  checks?: { check_id: string; label?: string; required?: boolean; result: string; waiting: boolean; reason_code?: string | null; deployment_generation?: number; received_at_utc?: string }[]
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
  acceptance_checks?: { check_id: string; label: string }[]
  acceptance_scenarios?: { id: string; check_id: string; result: 'fail' | 'unknown'; label: string }[]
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
