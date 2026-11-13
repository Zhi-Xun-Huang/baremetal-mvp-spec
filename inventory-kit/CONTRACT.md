# AIDC inventory v1 contract (candidate)

No real data or credentials in this folder. Python >=3.10, stdlib only. Current collector/HardwareManager version 0.1.1 adds safe verbose journal/KVM progress; parent validator also accepts historical 0.1.0 reports. Progress never emits raw arguments, reports, serials, tool stdout/stderr or exception messages.

## Collector API

`aidc_inventory.collector.collect(node_uuid, run_id, runner=None, sys_root='/sys', proc_root='/proc') -> dict`.
UUID inputs validated with uuid.UUID; reject nil UUID. `runner(argv)` returns `{ok: bool, stdout: str, returncode: int|null, error: str|null}` and MUST be injectable for tests. Tests use synthetic temporary sys/proc trees only.

Default runner: absolute executable paths resolved from fixed trusted system locations, shell=False, finite per-command timeout, LC_ALL=C, bounded output and sanitized errors. Strict fixed argv validation, no caller-supplied arbitrary command. All commands are information queries. Missing tools => error reason/tool_missing, section partial/unavailable, never fabricated values. Never include environment, kernel cmdline, credentials, processes or arbitrary files.

Envelope: schema_version='aidc-hardware-inventory/v1'; collector={name:'aidc-inventory',version:'0.1.0'}; node_uuid canonical UUID; run_id canonical UUID; captured_at ISO8601 UTC with Z; system={uuid,serial_number,manufacturer,product_name}; cpu={architecture,count,model_name,...}; memory={total_bytes,...}; gpus={status,devices:[]}; interfaces={status,devices:[]}; disks={status,devices:[]}; coverage={system,cpu,memory,gpus,interfaces,disks}; errors=[{section,reason}]. Coverage/status use complete|partial|unavailable. Empty PCI display inventory with successfully readable sysfs can be complete; a missing tool must not imply zero GPUs. CPU count is logical online count. memory total_bytes derived from MemTotal KiB, not installed DIMM capacity.

GPU discovery via PCI sysfs display/3D classes; collect BDF/vendor_id/device_id/subsystem IDs/driver; driver-independent discovery must not require NVIDIA driver. Optional nvidia-smi read-only enrichment; no driver install/load, driver-less memory/UUID unknown. NIC devices include name/mac/permanent_mac (if known), PCI/vendor/device/driver, carrier, speed_mbps; distinguish physical NICs vs virtual, no auto-create Ironic ports.

Disks: list lsblk physical type=disk only, path from full PATH column, size_bytes int, model,serial,wwn,transport,rotational,read_only, plus `erase_capabilities` from erase.probe_disk(disk, runner). Do not select root disk; do not infer local_gb. Nested partitions/RAID may exist, inventory is not erase authorization. Do not enforce six disks or copy a hardware roster. Validate device paths against narrowly recognized Linux block names; unknown paths never probed. Preserve partial failures. Duplicate paths cause error/partial.

CLI: `python -m aidc_inventory.collector --node-uuid UUID --run-id UUID --output NEW_FILE`. Exclusive creation, mode0600 on POSIX, no overwrite/symlinks. Prints only report path and compact coverage; raw sensitive diagnostics not printed. Reports contain no driver_info or BMC credentials.

## Erase module API

`probe_disk(disk, runner) -> dict` where disk has path (e.g. /dev/sda or /dev/nvme0n1), transport and identifying fields. `parse_ata_identify(text) -> dict`; `parse_nvme_identify(data) -> dict` (dict from nvme id-ctrl JSON).

Result: status complete|partial|unavailable; transport; methods={ata_security_erase,ata_sanitize_block_erase,ata_sanitize_crypto_erase,nvme_format_user_data_erase,nvme_format_crypto_erase,nvme_sanitize_block_erase,nvme_sanitize_crypto_erase,nvme_sanitize_overwrite}, every value supported|unsupported|unknown; security={supported,enabled,locked,frozen}, each true|false|null; warnings=[]; evidence={... only parsed bounded fields}; erase_executed=false; qualified=false. Report supported capability ONLY on explicit evidence; no fallback/success inference. FNA bit2 controls NVMe crypto format support, OACS bit1 controls format command support, SANICAP bits0/1/2 crypto/block/overwrite. Missing integer fields => unknown. Accept decimal and hex representations, reject malformed/bool. Guard crypto format by format support. Controller-wide scope is not permission; warnings for scope, namespaces.

ATA `Security:` block must distinguish supported from `not supported` and enabled/locked/frozen from `not ...`; absence is unknown. Sanitize feature lines require explicit known evidence, not substring matches to unrelated lines. No generic `hdparm` writes. Whitelisted queries: hdparm -I DEVICE; nvme id-ctrl CONTROLLER -o json; nvme id-ns NAMESPACE -o json; nvme list-ns CONTROLLER -a -o json; nvme sanitize-log CONTROLLER -o json. Never run nvme format/sanitize, hdparm --security-*, blkdiscard, wipefs, dd, mount, RAID commands, SMART self-tests. SAS/USB/SAN paths can be inventoried but unsupported probes => unknown, no false unsupported.

## Integration boundary (parent only)

New opt-in unique IPA clean step returns inventory, priority0, no automatic enrollment/clean actions, per-run UUID required. Parent validates provenance/correlation, freshness and node hardware identity before explicit writeback. Standard properties cpu_arch/cpus/memory_mb only when valid, custom compact metadata in `extra.aidc_inventory`; detailed report in operator-owned file with digest. No credentials in ramdisk. No claim that clean result alone populates Ironic /inventory or authenticates an arbitrary JSON file. No root disk, port, RAID, image or driver-info changes in writeback. Default dry-run.
