// Private local integration metadata; excluded from external worker snapshots.
// 2026-10-29: operator asked that every node use the newest approved IPA, now
// and after every future ramdisk release. One baseline applies to the pilot,
// registered and newly enrolled nodes. This changes no hardware: a node's
// driver_info is only rewritten inside a new operator-confirmed job, after the
// Glance id/status/SHA-512 readback in remote.py.
//
// Releasing a new ramdisk: publish it under a new name, put its id/SHA-512 in
// `currentIpa`, and move the replaced id to the top of `previousRamdisks`.
export const currentIpa = Object.freeze({
  kernel:'abd94f54-82a4-4cbc-851e-8772e5deccb6',
  kernelSha512:'96c8545315ef81223a4279908e1464abc43931d9524e9d4156e6c106c2f9b7d66682ff005433cf33484f0530c76c9863514f2647b57a5e84a7ffb78327c81a7e',
  // ironic-deploy-ramdisk-ubuntu-24.04-inventory-gpu-v035-report-upload-nvme-mpath-20261130-r6:
  // r5 plus holder-aware LVM open-count teardown (T170): a map's open count must equal its
  // in-scope parent LVM maps (leaf 0), so thin-pool tmeta/tdata/tpool no longer stop as
  // DM_OPEN_OR_UNKNOWN. Only aidc_storage/teardown.py changed; offline chroot-verified.
  ramdisk:'88a4d307-17b8-4997-a79c-cd2a9d72d8d0',
  ramdiskSha512:'15cd69c7adbd34ed9dbbd2d21a1d3b7f4c9024d810fae95590431f9de3471dd167263cb2bee20cd1feaec53cc9fe697e0dc0fa3d9280f20e667df1a1877a4fc9',
  label:'IPA 0.3.5＋GPU 盤點＋報告上傳＋NVMe 多路徑＋SATA/LVM Thin（2026-11-30 r6）',
  raidTargetBindingVersion:'aidc-os-raid-target/v1',
  revision:'ipa-v035-lvm-open-r6-20261130-88a4d307',
})

// Ramdisks this project published and assigned before. A node still carrying
// one of them is moved to `currentIpa`; any other value stops for the operator.
export const previousRamdisks = Object.freeze([
  '8f8d52ed-3630-4766-8dea-d02cce6774b6', // SATA/LVM thin r5 (2026-11-30; thin-pool lower maps blocked as DM_OPEN_OR_UNKNOWN)
  '70406ef3-caee-4ef5-a163-34c66fa14dd2', // NVMe multipath r4 (2026-11-05; >16-char SATA model & LVM thin-pool blocked)
  'cf5e2931-e24a-4bab-9917-831987a4b66b', // NVMe multipath r3 (2026-11-05; 130-controller list blocked)
  '7bfe3c5f-a989-4f29-a581-55e714c79d4b', // NVMe multipath r2 (2026-11-05; dual-port NMIC still blocked)
  'ffaf41a1-27ee-43b0-96b5-02ab920f0e9e', // NVMe multipath r1 (2026-11-05; NMIC=1 still blocked)
  'fa24a63a-aba3-4767-b7c1-d2d08a01a3fe', // 0.3.5 report upload r1 (2026-10-30 baseline)
  '7689e29b-f303-40f6-9ccf-da027ecaf7c6', // GPU r3 (2026-10-29 baseline; old Demo still uses it)
  '749727c5-b0bd-4cac-952e-5ff4d7166490', // GPU r2 (published, superseded by r3 before use)
  '07cdad3d-594c-4c2d-9fb7-0f21b301332d', // 0.3.5 RAID target binding (aidchulk03, 10/28)
  '58a7a4fb-2dfb-4c9f-964b-9cb8ad3ff3c4', // 0.3.4 (aidchulk03)
  'bb16c0aa-f947-4f0c-a8dd-3e9b8d5c3f24', // aidchela01 repaired IPA
  '1f5ad859-ce05-4bd0-b639-ef1304da19bf', // aidchela01 predecessor
])

// Service IPA fields for any node profile; stored per-node copies never win.
export function withCurrentIpa(profile) {
  const {previousRamdisk:_,...rest}=profile
  return {...rest,kernel:currentIpa.kernel,kernelSha512:currentIpa.kernelSha512,
    ramdisk:currentIpa.ramdisk,ramdiskSha512:currentIpa.ramdiskSha512,previousRamdisks:[...previousRamdisks],
    raidTargetBindingVersion:currentIpa.raidTargetBindingVersion,ipaBaselineRevision:currentIpa.revision}
}
