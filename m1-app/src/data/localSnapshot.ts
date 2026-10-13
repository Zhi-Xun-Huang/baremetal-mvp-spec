// Whitelisted historical local projections; no credential/configdrive/BMC address or full raw export.
import type { AssetView, NodeView, InventoryView, ImageView, TemplateView, JobView, EventView, Observation, StateVector } from '../domain/models'
const nodeId = '6c6bcdc0-f16c-4937-bd91-e8fd60f2075b'
const assetId = 'local-snapshot-aidchulk03'
const rfTime = '2026-10-07T07:12:20.225339Z'
const osTime = '2026-09-30T09:27:01.387125Z'
function obs(raw: string | null, source: string, time: string | null = null): Observation {
  return { raw, normalized: raw, source, source_observed_at: time, received_at_utc: null, stale: time !== null }
}
const unknown = () => obs(null, '匯入快照／來源未提供；不推定目前狀態')
const states: StateVector = {
  asset_status: unknown(), provision_state: unknown(),
  power_observation: obs('On', 'redfish-boot-capabilities-20261007.json／歷史 BMC', rfTime),
  job_state: unknown(), readiness: unknown(),
  health: obs('OK', 'redfish-boot-capabilities-20261007.json／Status.Health（非 workload readiness）', rfTime),
}
export const assets: AssetView[] = [{
  asset_id: assetId, node_id: nodeId, name: 'aidchulk03（歷史匯入）',
  location: 'unknown（未提供機房／機櫃位置）', sku: 'Linkwing HULK-R1', arch: 'unknown（無當次 CPU 盤點）',
  states, maintenance: null, needsAttention: true,
}]
export const nodes: NodeView[] = [{
  node_id: nodeId, asset_id: assetId,
  system_id: 'local-reference:' + nodeId + ':/redfish/v1/Systems/system',
  control_domain_id: 'unknown（未有權威綁定）', shared_domain: 'unverified', boot_next: 'pending_vendor',
  states, power_sources: [states.power_observation], overall_readiness: 'stale', workload_ready: false,
  checks: [{ check_id: 'SNAPSHOT-FRESHNESS', required: true, result: 'stale', waiting: false, reason_code: 'HISTORICAL_ONLY_NO_LIVE_READ' }],
  historical_job_ids: [],
  evidence: [{ ref: 'local-redfish-20261007', resolved: false, summary: '本地報告擷取欄位，未接入 artifact resolver；不是本次實機驗證', owner_ref: nodeId, source: 'redfish-boot-capabilities-20261007.json', source_observed_at: rfTime, received_at_utc: null }],
  hardware: '2026-10-07 Redfish：Linkwing HULK-R1；CPU／GPU／記憶體未有可靠當次盤點。',
  hardware_fields: [
    { label: 'Manufacturer / Model', observation: obs('Linkwing / HULK-R1', 'redfish-boot-capabilities-20261007.json', rfTime) },
    { label: 'BIOS version', observation: obs('00.51', 'redfish-boot-capabilities-20261007.json', rfTime) },
    { label: 'CPU / GPU / memory', observation: unknown() },
    { label: '歷史 OS kernel', observation: obs('6.8.0-139-generic', 'final-verification.json／不是目前 OS', osTime) },
  ],
  network_summary: '2026-09-30 OS 快照：enp4s0f0；192.168.2.30/24；不是目前網路配置。',
  network_fields: [
    { label: 'provisioning_nic', observation: obs('enp4s0f0', 'final-verification.json', osTime) },
    { label: 'IPv4', observation: obs('192.168.2.30/24', 'final-verification.json', osTime) },
    { label: 'gateway', observation: obs('192.168.2.254', 'final-verification.json', osTime) },
  ],
}]
export const inventories: InventoryView[] = [{
  node_id: nodeId, source: 'final-verification.json／2026-09-30 歷史 OS',
  current_inventory: '歷史 metadata 成員：2 × SATA、4 × NVMe；不是新盤點，不含 serial／WWN',
  target_raid: 'unknown（未匯入當前部署意圖）',
  current_raid: '歷史：md125 EFI RAID1 [UU]；md126 root RAID1 [UU] resync 24.3%；md127 RAID5 [UUUU] resync=PENDING',
  os_mounts: '/ → /dev/md126p1 ext4；/boot → /dev/md126p16 ext4；/boot/efi → /dev/md125 vfat（歷史）',
  sync: 'pending', evidence: [{ ref: 'local-os-20260930', resolved: false, summary: '歷史 OS 報告欄位擷取；未解析原 artifact，不是今天的狀態', owner_ref: nodeId, source: 'final-verification.json', source_observed_at: osTime, received_at_utc: null }],
  fields: [
    { label: '歷史 RAID / sync', observation: obs('root RAID1 resync=24.3%；NVMe RAID5 resync=PENDING；不代表今天同步未完成', 'final-verification.json', osTime) },
    { label: '歷史 OS mounts', observation: obs('/: md126p1；/boot: md126p16；/boot/efi: md125', 'final-verification.json', osTime) },
    { label: '目前 inventory / sync', observation: unknown() },
  ],
}]
export const images: ImageView[] = [
  {
    "image_id": "abd94f54-82a4-4cbc-851e-8772e5deccb6",
    "uuid": "abd94f54-82a4-4cbc-851e-8772e5deccb6",
    "name": "ironic-deploy-kernel-ubuntu-24.04-20260930",
    "purpose": "ipa_kernel",
    "arch": "unknown（來源未提供）",
    "version": null,
    "digest": "sha512:96c8545315ef81223a4279908e1464abc43931d9524e9d4156e6c106c2f9b7d66682ff005433cf33484f0530c76c9863514f2647b57a5e84a7ffb78327c81a7e",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:18Z",
      "size_bytes": 15059336,
      "disk_format": "aki",
      "status": "active"
    }
  },
  {
    "image_id": "caad13e6-3222-48b0-8576-10947e4c1db3",
    "uuid": "caad13e6-3222-48b0-8576-10947e4c1db3",
    "name": "ironic-deploy-ramdisk-ubuntu-24.04-raid-sanitize-esp1g-20261002",
    "purpose": "ipa_ramdisk",
    "arch": "x86_64",
    "version": null,
    "digest": "sha512:21939d1395878c6185a89587c344c96ecaee980479e3c1a015b1c83566608f05423d6e2cd8e88d5fc5e19292e0b2dcce08fd02477ff2e655098cdf6bdf230d65",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:20Z",
      "size_bytes": 718677228,
      "disk_format": "ari",
      "status": "active"
    }
  },
  {
    "image_id": "7ea01784-3b1e-4c72-af94-9e0b9657137e",
    "uuid": "7ea01784-3b1e-4c72-af94-9e0b9657137e",
    "name": "rocky-10.2-driver-ready-nvidia-doca-v2-20261006",
    "purpose": "os",
    "arch": "x86_64",
    "version": null,
    "digest": "sha512:7a31aa5ac066d8e7052dedde0ec560228716870ef3afaf8dacf96cd918ddd886696b798cf7fde296e485a0b9ccfe3c6ed05743ead52e0a5b6b6401686bc349ba",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:14Z",
      "size_bytes": 2406875136,
      "disk_format": "qcow2",
      "status": "active"
    }
  },
  {
    "image_id": "2e0f81c0-cce7-4da2-b724-730c0e5c4e1b",
    "uuid": "2e0f81c0-cce7-4da2-b724-730c0e5c4e1b",
    "name": "rocky-10.2-pure-os",
    "purpose": "os",
    "arch": "x86_64",
    "version": null,
    "digest": "sha512:4ce52d30ebb4e460b505c45885c17591034130a04f67edbda181bf910a0c845707c8059bf79fefefa5fca2704bf02d8cdfbf7602fbec29b81625716232751d18",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:13Z",
      "size_bytes": 551944192,
      "disk_format": "qcow2",
      "status": "active"
    }
  },
  {
    "image_id": "05a760b0-a5d4-4a85-9eb3-f79ee2c0cfe8",
    "uuid": "05a760b0-a5d4-4a85-9eb3-f79ee2c0cfe8",
    "name": "ubuntu-24.04-driver-ready-nvidia-doca-v1-20261006",
    "purpose": "os",
    "arch": "x86_64",
    "version": null,
    "digest": "sha512:e11bce1d4d5aca04a7ff659783736dee6c327bf8fc019e3a1f753215405c3cd0c23db5cb0563367a92c43c67d35aada32d6d00cc99b1521586cdb3b79e5ebe95",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:16Z",
      "size_bytes": 3628531712,
      "disk_format": "qcow2",
      "status": "active"
    }
  },
  {
    "image_id": "30504816-31b3-4244-b018-77e43fd0fc09",
    "uuid": "30504816-31b3-4244-b018-77e43fd0fc09",
    "name": "ubuntu-24.04-pure-os",
    "purpose": "os",
    "arch": "unknown（來源未提供）",
    "version": null,
    "digest": "sha512:6ef13093a96a984ff2e5d99d0eee48ae1441c19c87dd9f9663ccee3e635d9b56a5b8ad3ce6d6569d1fa07180f7f0a446737b6d302ce8ae951cee20b76e2fc24e",
    "qualification_source": "歷史 Glance metadata；未重新驗證內容／實機資格；active 不代表 qualified",
    "snapshot": {
      "source": "glance-catalog-result-20261007.json",
      "source_observed_at": "2026-10-07T13:40:36.777517+08:00",
      "updated_at": "2026-10-07T05:40:11Z",
      "size_bytes": 625256960,
      "disk_format": "qcow2",
      "status": "active"
    }
  }
]
// No mapping from old configdrives/jobs to a versioned template/job contract is invented.
export const templates: TemplateView[] = []
export const jobs: JobView[] = []
export const events: EventView[] = []
function freeze(value: unknown): void {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value) }
}
for (const collection of [assets, nodes, inventories, images, templates, jobs, events]) freeze(collection)

