// Offline-only candidate policy; never a real hardware capability registry.
import { acceptanceScenarios } from './acceptance-cases.mjs'
export const actors = Object.freeze({
  viewer: { id: 'sim-viewer', role: 'viewer' },
  operator: { id: 'sim-operator', role: 'operator' },
  approver: { id: 'sim-approver', role: 'approver' },
})
export const faults = Object.freeze(['success', 'partial-erase', 'unknown-submit', 'boot-failed', 'acceptance-failed', 'raid-pending', 'inspect-failed', ...acceptanceScenarios.map(scenario => scenario.id)])
export const operations = Object.freeze({
  asset_register: { label: '入庫／綁定', states: [], steps: ['identity_binding'] },
  node_manage: { label: '納入管理', states: ['enroll', 'available'], steps: ['verify_management'] },
  inventory_inspect: { label: '唯讀盤點', states: ['manageable'], steps: ['boot_simulated_ipa', 'collect_inventory'] },
  native_erase: { label: '完整擦除（模擬）', states: ['manageable'], steps: ['all_media_preflight', 'delete_raid', ...Array.from({ length: 6 }, (_, i) => 'erase_disk_' + (i + 1)), 'collect_erase_proof'] },
  raid_build: { label: '建立 RAID', states: ['manageable'], steps: ['layout_preflight', 'create_raid', 'collect_raid'] },
  node_provide: { label: '可供部署', states: ['manageable'], steps: ['check_no_implicit_clean', 'provide'] },
  vif_bind: { label: '綁定 OS 網路', states: ['available'], steps: ['scope_check', 'attach_simulated_vif'] },
  os_deploy: { label: '安裝 OS', states: ['available'], steps: ['recipe_preflight', 'write_image', 'boot_instance'] },
  os_reinstall: { label: '只重裝 OS', states: ['active'], steps: ['drain_and_graceful_shutdown', 'write_image', 'boot_instance'] },
  deployment_release: { label: '釋放部署（非擦除）', states: ['active'], steps: ['drain_and_graceful_shutdown', 'undeploy'] },
  power_on: { label: '開機', states: ['enroll', 'manageable', 'available', 'active', 'deploy failed'], steps: ['power_on'] },
  power_off_graceful: { label: '正常關機', states: ['enroll', 'manageable', 'available', 'active'], steps: ['graceful_shutdown'] },
  reboot_graceful: { label: '正常重開', states: ['active'], steps: ['graceful_restart', 'acceptance'] },
  power_force: { label: '強制電源', states: ['enroll', 'manageable', 'available', 'active'], steps: ['emergency_scope_check', 'force_power'] },
  failure_reconcile: { label: '唯讀對帳', states: [], steps: [] },
  maintenance_set: { label: '設維護', states: ['enroll', 'manageable', 'available', 'active'], steps: ['maintenance_set'] },
  maintenance_clear: { label: '解除維護', states: ['enroll', 'manageable', 'available', 'active'], steps: ['maintenance_clear'] },
  failure_manage: { label: '回到可管理', states: ['clean failed', 'inspect failed'], steps: ['recovery_management'] },
  acceptance_check: { label: '基本驗收', states: ['active'], steps: ['collect_fixed_ax_checks'] },
})
export const journey = ['node_manage', 'inventory_inspect', 'native_erase', 'inventory_inspect', 'raid_build', 'node_provide', 'vif_bind', 'os_deploy', 'acceptance_check']
export const templateDefaults = Object.freeze({
  raid: { root_level: 'raid1', data_level: 'raid5', efi_mib: 1024 },
  configdrive: { hostname: 'sim-host', network_profile: 'sim-isolated' },
  erase: { method: 'simulated-native-erase', disk_count: 6 },
  acceptance: { mandatory_checks: Array.from({ length: 12 }, (_, i) => 'AX-' + String(i + 1).padStart(2, '0')) },
})
export class DomainError extends Error {
  constructor(code, status = 422) { super(code); this.code = code; this.status = status }
}
export function requireRole(actorName, ...roles) {
  const actor = actors[actorName]
  if (!actor || !roles.includes(actor.role)) throw new DomainError('ACCESS_DENIED', 403)
  return actor
}
export function shape(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('SCHEMA_INVALID')
  if (Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) throw new DomainError('SCHEMA_INVALID')
  return value
}
export function validateTemplate(kind, value) {
  if (typeof kind !== 'string' || !Object.hasOwn(templateDefaults, kind)) throw new DomainError('SCHEMA_INVALID')
  const defaults = templateDefaults[kind]
  if (!defaults) throw new DomainError('SCHEMA_INVALID')
  shape(value, Object.keys(defaults), Object.keys(defaults))
  if (kind === 'raid' && (value.root_level !== 'raid1' || value.data_level !== 'raid5' || value.efi_mib !== 1024)) throw new DomainError('UNQUALIFIED_LAYOUT')
  if (kind === 'configdrive' && (!/^sim-[a-z0-9-]{1,40}$/.test(value.hostname) || value.network_profile !== 'sim-isolated')) throw new DomainError('SECRET_REFUSED')
  if (kind === 'erase' && (value.method !== 'simulated-native-erase' || value.disk_count !== 6)) throw new DomainError('UNQUALIFIED_MEDIA')
  if (kind === 'acceptance' && JSON.stringify(value.mandatory_checks) !== JSON.stringify(defaults.mandatory_checks)) throw new DomainError('MANDATORY_CHECKS_REQUIRED')
  return structuredClone(value)
}
