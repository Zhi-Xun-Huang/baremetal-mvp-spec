# W-13: Explicit OS RAID destination binding (synthetic review)

Authorized recipients for this batch: Anthropic subscription Claude CLI and
UbiLink claude-ubi. Review only, no edits, shell or delegation. This package is
pure logic and invented tests; no real node/disk records, adapters, images,
credentials, state or logs are included.

Problem class: a host has a small non-target disk and a larger software OS RAID1.
Configuring the RAID does not force a generic installer to select it. The native
installer can choose the small physical disk if no actual destination is bound.

Review `aidc_storage/raid_target.py` and `tests/test_raid_target.py` as pure logic.
Contract: an explicit target contains node UUID, exact two complete physical disk
identities (WWN/serial/model/size/transport), RAID1 and a MAX-array size interval
fixed to smallest member minus4GiB through smallest member. The runtime adapter
supplies ALL MD arrays and proves partition→physical ancestry and md/slaves
consistency. A unique nondegraded two-slot in-sync main OS array must match.
The separate EFI md (IPA creates it at roughly 550MiB–1GiB) can have the same
physical parents; it must not be selected as OS. Every non-main array on the
exact target disks must be a complete, writable RAID1 (slots 0/1, in_sync,
degraded 0) no larger than `EFI_MAX_BYTES` (2GiB), otherwise
`RAID_TARGET_SIBLING_ARRAY_UNSUPPORTED`. The main window must lie entirely above
`EFI_MAX_BYTES`. Serial/model reject Unicode Cc/Cf/Cs/Co/Cn/Zl/Zp characters.
The policy does not identify or count EFI-sized arrays; the adapter rejects more
than one VFAT MD and checks the VFAT EFI array's members and health. Native `read-auto` is permitted because Linux MD
automatically transitions it on a write; explicit readonly is rejected.

First resolution records the live MD UUID; repeated writer/EFI calls must use
that UUID, same target hash, identities, slots and size. /dev/mdN and member
partition paths may renumber. Missing/ambiguous/drifted evidence stops, with no
physical-device fallback. No prior UUID is invented for a blank main array.

Parent-owned adapter requirements (not supplied for external review):
- Identify current filtered lookup node UUID and explicit instance_info target.
- Required marker and target must both be present for platform RAID deployments.
- Preserve the binding in the hardware-manager instance across calls; target
  removal/change cannot silently revert to native fallback.
- A complete fresh read-only MD observation before each native writer/EFI call.
- Reject foreign/ambiguous VFAT MD arrays because the pinned native EFI helper
  searches them globally. Parent verifies actual dispatch and tool contracts.

Find bypasses, strict-type/schema pitfalls, size/namespace/identity ambiguity,
pinning weaknesses, unsupported assumptions and useful missing test cases.
Distinguish pure-policy guarantees from hardware/adapter assumptions. Do not
claim real-device/boot/erase qualification or tests you have not run.

Parent review clarifications:
- This is explicit destructive OS RAID intent, not automatic discovery of an
  owner's intended workload. A matching preexisting array is only eligible
  after the operator has authorized those exact members for OS replacement.
- MD UUID consistency is not authentication or proof against privileged array
  recreation with a deliberately preserved UUID; exclusive maintenance is a
  required operational condition. No concurrency/hotplug guarantee is claimed.
- 4GiB reserve is the current pinned MAX-array layout envelope, not arbitrary
  partition layout support. A larger overhead stops safely.
- Spare/faulty/unknown-slot arrays are deliberately unsupported and stop, never
  omitted from a claimed complete observation. Unsupported MD kinds also stop.
- `partition_table_present` is optional informational input only, never used
  as authorization or proof of correct destination; blank and prior OS arrays
  both need to be supported for an explicitly authorized reinstall.
- Full exact identity equality is intentional; casing/padding disagreement stops
  rather than guesses. Parent node UUID check, paired intent marker, block-level
  read-only status and foreign VFAT safeguards are adapter responsibilities.
