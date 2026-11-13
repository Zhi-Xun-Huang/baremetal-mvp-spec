// Temporary containment for the confirmed mixed-disk native IPA root-selection
// bug. This is not proof that an array was selected. Remove only after the IPA
// writer AND bootloader enforce a live UUID/member-bound RAID destination.
export function checkRaidDeploymentTopology(mode, disks, bindingVersion) {
  if (mode === 'raid1' && bindingVersion !== 'aidc-os-raid-target/v1' && (!Array.isArray(disks) || disks.length !== 2)) {
    throw new Error('目前 IPA 尚未綁定含額外磁碟的 RAID 部署目標，已停止以避免寫入非目標磁碟；需修正 RAID 目標選擇後再部署。')
  }
}
