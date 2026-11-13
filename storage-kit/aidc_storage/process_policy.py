"""Pure process-observation policy. No OS access and no permission to erase.

An idle multipath daemon name is evidence, not evidence of target ownership.
Actual maps/holders are checked separately by plan_teardown; mounts and open
block/controller handles must still block. Other storage services remain
conservatively blocked until their ownership can be established.
"""
from .core import require
from .teardown import devno


CONSERVATIVE_SERVICES = frozenset(('ceph-osd', 'tgt', 'tgtd', 'spdk_tgt', 'zpool'))


def classify_process(name, mounted_devices, block_devices, controller_open=False, scan_error=False):
    require(isinstance(name, str) and 0 < len(name) <= 64, 'PROCESS_NAME_UNKNOWN')
    require(type(controller_open) is bool and type(scan_error) is bool, 'PROCESS_FLAGS_UNKNOWN')
    for values in (mounted_devices, block_devices):
        require(isinstance(values, list) and len(values) <= 4096
                and all(devno(v) for v in values), 'PROCESS_DEVICE_EVIDENCE_UNKNOWN')
    opened = sorted(set(mounted_devices + block_devices))
    workloads, reasons = [], []
    if name in CONSERVATIVE_SERVICES:
        workloads.append(name)
        reasons.append('CONSERVATIVE_STORAGE_SERVICE')
    if mounted_devices:
        reasons.append('MOUNTED_BLOCK_DEVICE')
    if block_devices:
        reasons.append('OPEN_BLOCK_HANDLE')
    if controller_open:
        workloads.append('nvme-controller-open')
        reasons.append('OPEN_NVME_CONTROLLER_HANDLE')
    if scan_error:
        workloads.append('process-usage-unknown')
        reasons.append('PROCESS_SCAN_INCOMPLETE')
    if name == 'multipathd':
        reasons.append('MULTIPATH_DAEMON_OBSERVED')
    return {'open_devices': opened, 'active_workloads': sorted(workloads), 'reason_codes': reasons}
