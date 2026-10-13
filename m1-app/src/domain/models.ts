// Local UI projections, NOT complete W-02 API payloads. Source map: docs/PROJECTION-MAP.md.
export const jobStates = ['awaiting_approval', 'queued', 'preflight', 'running', 'reconciling', 'awaiting_operator', 'blocked', 'succeeded', 'failed', 'cancelled'] as const
export type JobState = typeof jobStates[number]
export type CheckResult = 'pass' | 'fail' | 'unknown' | 'stale' | 'not_applicable'
export type Readiness = 'not_assessed' | 'validating' | 'blocked' | 'failed' | 'passed' | 'stale'
export type Scenario = 'normal' | 'empty' | 'loading' | 'read-error' | 'denied' | 'scope-unknown' | 'stale' | 'missing-time' | 'awaiting-operator' | 'renamed-image' | 'unresolved-binding'
export const scenarios: readonly Scenario[] = ['normal', 'empty', 'loading', 'read-error', 'denied', 'scope-unknown', 'stale', 'missing-time', 'awaiting-operator', 'renamed-image', 'unresolved-binding']
export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T
export type Result<T> = { readonly ok: true; readonly data: DeepReadonly<T> } | { readonly ok: false; readonly kind: 'not-found' | 'denied' | 'scope-unknown' | 'read-error' | 'invalid-cursor'; readonly message: string }
export type Dataset = 'synthetic' | 'snapshot'
export interface Observation { raw: string | null; normalized: string | null; source: string; source_observed_at: string | null; received_at_utc: string | null; stale: boolean }
export const dimensions = ['asset_status', 'provision_state', 'power_observation', 'job_state', 'readiness', 'health'] as const
export type Dimension = typeof dimensions[number]
export type StateVector = Record<Dimension, Observation>
export interface AssetView { asset_id: string; node_id: string; name: string; location: string; sku: string; arch: string; states: StateVector; maintenance: boolean | null; needsAttention: boolean }
export interface CheckView { check_id: string; required: boolean; result: CheckResult; waiting: boolean; reason_code: string | null }
export interface EvidenceView { ref: string; resolved: boolean; summary: string; owner_ref: string; source: string; source_observed_at: string | null; received_at_utc: string | null }
export interface FieldView { label: string; observation: Observation }
export interface NodeView { node_id: string; asset_id: string; system_id: string; control_domain_id: string; shared_domain: 'unverified'; boot_next: 'pending_vendor'; states: StateVector; power_sources: Observation[]; overall_readiness: Readiness; workload_ready: false; checks: CheckView[]; historical_job_ids: string[]; evidence: EvidenceView[]; hardware: string; network_summary: string; hardware_fields: FieldView[]; network_fields: FieldView[] }
export interface InventoryView { node_id: string; source: string; current_inventory: string; target_raid: string; current_raid: string; os_mounts: string | null; sync: 'pending' | 'unknown'; evidence: EvidenceView[]; fields: FieldView[] }
export interface EligibilityView { node_id: string; operations: { operation_id: string; allowed: boolean; reason: string }[]; ui_execution_enabled: false }
export interface ImageView { image_id: string; uuid: string; name: string; purpose: 'os' | 'ipa_kernel' | 'ipa_ramdisk'; arch: string; version: number | null; digest: string; qualification_source: string; snapshot?: { source: string; source_observed_at: string; updated_at: string; size_bytes: number; disk_format: string; status: string } }
export interface TemplateView { template_id: string; name: string; version: number; digest: string; kind: string; profile_publication: null }
export interface StepView { name: string; result: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'unknown'; elapsed_seconds: number; measured_percent: number | null }
export interface JobView { job_id: string; asset_id: string; node_id: string; operation_id: string; job_state: JobState; original_result: 'failed' | 'succeeded' | 'unknown'; linked_original_job_id: string | null; linked_recovery_job_ids: string[]; outcome: 'failed' | 'succeeded' | 'unknown'; fence: 'held' | 'quarantined' | 'released'; steps: StepView[]; evidence: EvidenceView[] }
export interface EventView { event_id: string; job_id: string; event_seq: number; source_observed_at: string | null; received_at_utc: string; message: string }
export interface Page<T> { items: T[]; next_after: string | null }
export interface EventPage { items: EventView[]; next_after: number | null }
export interface ListQuery { limit?: number; after?: string | null; location?: string; state?: string; needsAttention?: boolean }
export interface ReadonlyProvider {
  listAssets(query?: ListQuery): Promise<Result<Page<AssetView>>>
  getNode(nodeId: string): Promise<Result<NodeView>>
  getEligibility(nodeId: string): Promise<Result<EligibilityView>>
  getInventory(nodeId: string): Promise<Result<InventoryView>>
  listImages(query?: ListQuery): Promise<Result<Page<ImageView>>>
  listTemplateVersions(query?: ListQuery): Promise<Result<Page<TemplateView>>>
  getJob(jobId: string): Promise<Result<JobView>>
  getJobEvents(jobId: string, cursor?: number | null): Promise<Result<EventPage>>
}
