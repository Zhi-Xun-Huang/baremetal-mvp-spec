import type { AssetView, NodeView, Observation, StateVector, InventoryView, ImageView, TemplateView, JobView, EventView } from '../domain/models'
export function observation(raw: string | null, source = 'synthetic-platform', time: string | null = '2026-10-13T01:58:00Z'): Observation {
  return { raw, normalized: raw, source, source_observed_at: time, received_at_utc: '2026-10-13T01:59:00Z', stale: false }
}
function state(provision: string, job: string, readiness: string, power = 'on'): StateVector {
  return { asset_status: observation('in_service', 'synthetic-asset-system'), provision_state: observation(provision, 'synthetic-ironic'), power_observation: observation(power, 'synthetic-bmc'), job_state: observation(job), readiness: observation(readiness), health: observation('unknown', 'synthetic-health', null) }
}
function missingEvidence(owner_ref: string) { return [{ ref: owner_ref + '-artifact-unresolved', resolved: false, summary: '未解析：沒有可信 artifact 內容；證據不完整', owner_ref, source: 'synthetic-projection', source_observed_at: null, received_at_utc: null }] }
export const assets: AssetView[] = [
  { asset_id: 'syn-asset-001', node_id: 'syn-node-101', name: '合成運算節點 A', location: 'LAB-A / R01 / U12', sku: 'SYN-GPU-2U', arch: 'x86_64', states: state('deploy failed', 'failed', 'blocked'), maintenance: true, needsAttention: true },
  { asset_id: 'syn-asset-002', node_id: 'syn-node-102', name: '合成運算節點 B', location: 'LAB-A / R01 / U14', sku: 'SYN-CPU-2U', arch: 'x86_64', states: state('active', 'reconciling', 'validating'), maintenance: false, needsAttention: true },
  { asset_id: 'syn-asset-003', node_id: 'syn-node-103', name: '合成 ARM 節點 C', location: 'LAB-B / R02 / U08', sku: 'SYN-ARM-1U', arch: 'aarch64', states: state('active', 'succeeded', 'not_assessed'), maintenance: false, needsAttention: true },
]
export const nodes: NodeView[] = assets.map((asset, i) => ({
  node_id: asset.node_id, asset_id: asset.asset_id, system_id: 'syn-system-' + (201 + i), control_domain_id: 'syn-domain-' + (301 + i),
  shared_domain: 'unverified', boot_next: 'pending_vendor', states: asset.states,
  power_sources: [observation('on', 'synthetic-bmc'), observation(i === 0 ? 'off' : 'on', 'synthetic-ironic')],
  overall_readiness: i === 1 ? 'validating' : i === 0 ? 'blocked' : 'not_assessed', workload_ready: false,
  checks: [{ check_id: 'AX-08', required: true, result: 'unknown', waiting: i === 1, reason_code: i === 1 ? 'STORAGE_SYNC_PENDING' : 'OS_OBSERVATION_UNKNOWN' }],
  historical_job_ids: i === 0 ? ['syn-job-failed', 'syn-job-recovery'] : i === 1 ? ['syn-job-unknown'] : ['syn-job-success'],
  evidence: missingEvidence(asset.node_id), hardware: '合成 CPU / GPU / disk 展示，不代表任何實機資格',
  hardware_fields: [{ label: 'CPU／GPU（合成摘要）', observation: observation('合成 CPU／GPU；資格未驗證', 'synthetic-hardware') }],
  network_fields: [{ label: 'NIC（合成摘要）', observation: observation('合成 NIC；未提供真實 IP／MAC', 'synthetic-network', null) }],
  network_summary: '合成 NIC 身分摘要；沒有真實 IP／MAC／介面操作',
}))
export const inventories: InventoryView[] = nodes.map((node, i) => ({ node_id: node.node_id, source: 'synthetic-inventory', current_inventory: '2 × 合成 960 GB 磁碟；不含 serial／WWN', target_raid: '合成 RAID1 目標（UI-only）', current_raid: i === 1 ? 'RAID1／resync 尚未完成' : 'unknown（尚無當次 RAID 證據）', os_mounts: null, sync: i === 1 ? 'pending' : 'unknown', evidence: missingEvidence(node.node_id), fields: [
  { label: 'current_inventory', observation: observation('2 × 合成 960 GB 磁碟', 'synthetic-inventory') },
  { label: 'target_raid', observation: observation('合成 RAID1 目標', 'synthetic-template') },
  { label: 'current_raid', observation: observation(i === 1 ? 'RAID1／resync pending' : null, 'synthetic-raid', i === 1 ? '2026-10-13T01:58:00Z' : null) },
  { label: 'os_mounts', observation: observation(null, 'synthetic-os', null) },
] }))
export const images: ImageView[] = [
  { image_id: 'syn-image-os-1', uuid: 'syn-glance-os-1', name: '合成 Linux x86 OS', purpose: 'os', arch: 'x86_64', version: 1, digest: 'syn-digest-os-1', qualification_source: '未驗證／候選展示，無實機 qualification' },
  { image_id: 'syn-image-os-2', uuid: 'syn-glance-os-2', name: '合成 Linux ARM OS', purpose: 'os', arch: 'aarch64', version: 1, digest: 'syn-digest-os-2', qualification_source: '未驗證／候選展示，無實機 qualification' },
  { image_id: 'syn-image-kernel', uuid: 'syn-glance-kernel', name: '合成 IPA kernel', purpose: 'ipa_kernel', arch: 'x86_64', version: 1, digest: 'syn-digest-kernel', qualification_source: '未驗證；不代表 IPA 成品可執行' },
  { image_id: 'syn-image-ramdisk', uuid: 'syn-glance-ramdisk', name: '合成 IPA ramdisk', purpose: 'ipa_ramdisk', arch: 'x86_64', version: 1, digest: 'syn-digest-ramdisk', qualification_source: '未驗證；不代表 IPA 成品可執行' },
]
export const templates: TemplateView[] = [1, 2].map(version => ({ template_id: 'syn-template-config', name: '合成 OS 範本', version, digest: 'syn-template-digest-' + version, kind: 'configdrive-reference-only', profile_publication: null }))
export const jobs: JobView[] = [
  { job_id: 'syn-job-failed', asset_id: 'syn-asset-001', node_id: 'syn-node-101', operation_id: 'os_deploy', job_state: 'failed', original_result: 'failed', linked_original_job_id: null, linked_recovery_job_ids: ['syn-job-recovery'], outcome: 'failed', fence: 'quarantined', steps: [{ name: 'boot_instance', result: 'failed', elapsed_seconds: 60, measured_percent: null }], evidence: missingEvidence('syn-job-failed') },
  { job_id: 'syn-job-recovery', asset_id: 'syn-asset-001', node_id: 'syn-node-101', operation_id: 'power_on', job_state: 'succeeded', original_result: 'succeeded', linked_original_job_id: 'syn-job-failed', linked_recovery_job_ids: [], outcome: 'succeeded', fence: 'released', steps: [{ name: 'power_on（合成歷史）', result: 'succeeded', elapsed_seconds: 12, measured_percent: 100 }], evidence: [{ ref: 'syn-artifact-power', resolved: true, summary: '僅合成 power job 證據，不是 OS 部署／硬體資格', owner_ref: 'syn-job-recovery', source: 'synthetic-job', source_observed_at: '2026-10-13T01:58:00Z', received_at_utc: '2026-10-13T01:59:00Z' }] },
  { job_id: 'syn-job-unknown', asset_id: 'syn-asset-002', node_id: 'syn-node-102', operation_id: 'raid_build', job_state: 'reconciling', original_result: 'unknown', linked_original_job_id: null, linked_recovery_job_ids: [], outcome: 'unknown', fence: 'held', steps: [{ name: 'raid_sync（歷史展示）', result: 'unknown', elapsed_seconds: 120, measured_percent: null }], evidence: missingEvidence('syn-job-unknown') },
  { job_id: 'syn-job-success', asset_id: 'syn-asset-003', node_id: 'syn-node-103', operation_id: 'power_on', job_state: 'succeeded', original_result: 'succeeded', linked_original_job_id: null, linked_recovery_job_ids: [], outcome: 'succeeded', fence: 'released', steps: [{ name: 'power_on（合成歷史）', result: 'succeeded', elapsed_seconds: 8, measured_percent: 100 }], evidence: missingEvidence('syn-job-success') },
]
export const events: EventView[] = jobs.flatMap(job => [
  { event_id: job.job_id + '-event-2', job_id: job.job_id, event_seq: 2, source_observed_at: null, received_at_utc: '2026-10-13T01:59:00Z', message: '<script>window.__syntheticInjection = true</script> SYNTHETIC_SECRET_DEMO_TOKEN' },
  { event_id: job.job_id + '-event-1', job_id: job.job_id, event_seq: 1, source_observed_at: '2026-10-13T01:58:00Z', received_at_utc: '2026-10-13T01:58:30Z', message: '合成事件；操作原始結果保留為 ' + job.original_result },
])
// Internal seed module; pages must use provider, never import this module.
function freezeSeeds(value: unknown): void {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freezeSeeds(child); Object.freeze(value) }
}
for (const collection of [assets, nodes, inventories, images, templates, jobs, events]) freezeSeeds(collection)
