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
  // ironic-deploy-ramdisk-ubuntu-24.04-inventory-gpu-v035-20261029-r3: storage 0.3.5
  // (RAID target binding) + pci.ids/lspci GPU names, offline-verified, not boot-tested.
  ramdisk:'7689e29b-f303-40f6-9ccf-da027ecaf7c6',
  ramdiskSha512:'a9cf608239dd2676decb29a8022d91315e791178fc415105135e3e1f00ef2b48bab5f7a9d294f83caec4223fe9a03568fb43ca399fd379afaae0c2fe09c30a61',
  label:'IPA 0.3.5＋GPU 型號盤點（2026-10-29 r3）',
  raidTargetBindingVersion:'aidc-os-raid-target/v1',
  revision:'ipa-v035-gpu-r3-20261029-7689e29b',
})

// Ramdisks this project published and assigned before. A node still carrying
// one of them is moved to `currentIpa`; any other value stops for the operator.
export const previousRamdisks = Object.freeze([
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
