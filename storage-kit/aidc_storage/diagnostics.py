"""Pure read-only diagnosis over injected IO; readiness never authorizes writes."""
from datetime import datetime, timezone
import json
import subprocess

from .core import (Blocked, IDENTITY, canonical, checked_uuid, compile_plan, digest,
                   inventory_disks, require, stamp)
from .teardown import plan_teardown


# Exact fixed legacy strings only. Never expose arbitrary exceptions/tool output.
LEGACY_CODES = {
    'Stale or future inventory': 'INVENTORY_STALE_OR_FUTURE',
    'Invalid timestamp': 'INVENTORY_TIMESTAMP_INVALID',
    'Invalid UUID': 'INVALID_UUID',
    'Missing timestamp': 'INVENTORY_TIMESTAMP_MISSING',
    'Timezone required': 'INVENTORY_TIMEZONE_REQUIRED',
    'Canonical non-nil UUID required': 'INVALID_UUID',
    'Expected W-07 inventory report, not artifact envelope': 'INVENTORY_SCHEMA_INVALID',
    'Inventory freshness exhausted': 'INVENTORY_STALE_OR_FUTURE',
    'Incomplete disk coverage': 'INVENTORY_DISK_COVERAGE_INCOMPLETE',
    'Incomplete disk section': 'INVENTORY_DISK_SECTION_INCOMPLETE',
    'No disks': 'INVENTORY_NO_DISKS',
    'Invalid disk': 'INVENTORY_DISK_INVALID',
    'Invalid coverage container': 'INVENTORY_COVERAGE_INVALID',
    'Invalid disk section container': 'INVENTORY_DISK_SECTION_INVALID',
    'Missing stable disk identity': 'DISK_STABLE_IDENTITY_MISSING',
    'Invalid disk size': 'DISK_SIZE_INVALID',
    'Unsafe/incomplete disk': 'DISK_UNSAFE_OR_INCOMPLETE',
    'Duplicate disk wwn': 'DISK_WWN_DUPLICATE',
    'Duplicate disk serial': 'DISK_SERIAL_DUPLICATE',
    'Incomplete erase capabilities': 'ERASE_CAPABILITIES_INCOMPLETE',
    'Invalid erase capability container': 'ERASE_CAPABILITIES_INVALID',
    'Invalid method container': 'ERASE_METHODS_INVALID',
    'Native command failed or completion uncertain; do not retry': 'NATIVE_COMMAND_FAILED_OR_UNCERTAIN',
    'Tool output too large': 'NATIVE_OUTPUT_TOO_LARGE',
    'Disk identity missing/ambiguous': 'DISK_IDENTITY_AMBIGUOUS',
    'Unsupported path/multipath': 'DISK_PATH_UNSUPPORTED',
    'Ambiguous device tree': 'DISK_TREE_AMBIGUOUS',
    'Live disk identity mismatch': 'LIVE_DISK_IDENTITY_MISMATCH',
    'Unsupported NVMe namespace path': 'NVME_NAMESPACE_PATH_UNSUPPORTED',
    'Other/unknown allocated namespaces': 'NVME_ALLOCATED_NAMESPACE_SCOPE_UNCONFIRMED',
    'NVMe controller identity incomplete/mismatch': 'NVME_CONTROLLER_IDENTITY_MISMATCH',
    'NVMe Format unsupported': 'NVME_FORMAT_UNSUPPORTED',
    'Unknown NVMe topology': 'NVME_TOPOLOGY_UNKNOWN',
    'Missing physical NVMe controller PCI identity': 'NVME_PCI_IDENTITY_MISSING',
    'SATA identity/capability/state blocked': 'SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED',
    'Non-direct SATA topology': 'SATA_TOPOLOGY_UNSUPPORTED',
    'Unsupported transport; no fallback': 'DISK_TRANSPORT_UNSUPPORTED',
    'Active swap blocks storage actions': 'ACTIVE_SWAP',
    'Mounted member or descendant': 'MOUNTED',
    'Member has holders': 'HAS_HOLDERS',
    'Existing RAID/LVM requires separately reviewed teardown': 'ACTIVE_STORAGE_STACK',
    'Registered port binding mismatch': 'REGISTERED_MAC_MISMATCH',
    'Observed NIC identity mismatch': 'OBSERVED_MAC_MISMATCH',
}

FIXED_CODES = frozenset('''
DISK_CLEAN_RELEASE_DISABLED DESTRUCTIVE_AUTHORIZATION_REQUIRED CONFIRMATION_MISMATCH
EXCLUSIVE_WINDOW_AND_STORAGE_RETIREMENT_REQUIRED INVALID_TIMEOUT
EXPLICIT_COMPLETE_DISK_IDENTITIES_REQUIRED EXPECTED_DISK_SET_OR_IDENTITY_MISMATCH
PATH_DRIFT_DURING_CLEAN RUNTIME_DRIFT NATIVE_SCOPE_OR_FIRMWARE_DRIFT
TEARDOWN_SCOPE_DRIFT DEACTIVATION_RESULT_UNCERTAIN ACTIVE_MAP_REAPPEARED
ACTIVE_MAP_AFTER_ERASE ANOTHER_DISK_CLEAN_ACTIVE RUN_ALREADY_CLAIMED
REQUIRED_TOOL_MISSING REQUIRED_TOOL_NOT_REGULAR UNSAFE_LOCK_FILE UNSAFE_CLAIM_FOLDER
NAMESPACE_IDENTITY_UNKNOWN CONTROLLER_RELATIONSHIP_UNKNOWN NAMESPACE_ID_DRIFT
FORMAT_SCOPE_UNKNOWN NAMESPACE_FORMAT_UNKNOWN UNSUPPORTED_NAMESPACE_FORMAT
SHARED_NAMESPACE_NOT_ALLOWED INVALID_CONTROLLER_NAME NON_PCIE_NVME_NOT_ALLOWED
SUBSYSTEM_IDENTITY_UNKNOWN SUBSYSTEM_IDENTITY_AMBIGUOUS OTHER_OR_UNKNOWN_SUBSYSTEM_CONTROLLER
USAGE_GRAPH_UNKNOWN ACTIVE_STORAGE_WORKLOAD ACTIVE_SWAP MOUNTED HAS_HOLDERS
UNKNOWN_STORAGE_GRAPH UNSUPPORTED_STORAGE_STACK ACTIVE_STORAGE_STACK
INVENTORY_CONTEXT_MISMATCH EXPECTED_DEVICES_INVALID DIAGNOSTIC_NOT_READY
RUNTIME_EVIDENCE_INVALID PROBE_EVIDENCE_INVALID
INVALID_USAGE_SNAPSHOT ACTIVE_OR_UNKNOWN_SWAP IMPORTED_OR_UNKNOWN_POOL OPEN_DEVICES_UNKNOWN
DEVICE_GRAPH_UNKNOWN INVALID_TARGETS INVALID_GRAPH_NODE DUPLICATE_GRAPH_NODE INCOMPLETE_GRAPH_NODE
INVALID_GRAPH_IDENTITY INVALID_GRAPH_EDGE MOUNTPOINT_STATE_UNKNOWN UNKNOWN_PARTITION_PARENT
ORPHAN_STORAGE_STACK AMBIGUOUS_DEVICE_GRAPH TARGET_NOT_PHYSICAL_DISK MISSING_DEPENDENCY
DEPENDENCY_CYCLE PHYSICAL_DISK_HAS_PARENT CROSS_SCOPE_DEPENDENCY MOUNTED_TARGET_OR_DESCENDANT
DEVICE_OPEN_BY_PROCESS UNSUPPORTED_ACTIVE_STACK UNKNOWN_OR_CROSS_SCOPE_HOLDER DM_OPEN_OR_UNKNOWN
UNSAFE_DM_NAME NOT_A_SIMPLE_LVM_MAP UNSUPPORTED_DM_TARGET DM_TABLE_DEPENDENCY_MISMATCH
VG_IDENTITY_MISMATCH HOLDER_GRAPH_MISMATCH VG_METADATA_UNKNOWN VG_METADATA_MISSING_OR_DUPLICATE
VG_INCOMPLETE_OR_MISSING_PV VG_PV_OUTSIDE_ERASE_SCOPE SHARED_OR_FOREIGN_VG DM_DEPENDENCY_CYCLE
LVM_REPORT_UNKNOWN UNSAFE_KERNEL_DEVICE_NAME PARTITION_PARENT_UNKNOWN DUPLICATE_KERNEL_DEVICE
VG_ATTRIBUTES_UNKNOWN PV_IDENTITY_UNKNOWN DM_INFO_AMBIGUOUS DM_INFO_IDENTITY_MISMATCH UNKNOWN_DM_UUID
DM_VG_METADATA_MISMATCH UNSUPPORTED_DM_TABLE DM_TABLE_HOLE_OR_OVERLAP DM_TABLE_EXTENT_OUT_OF_BOUNDS
DM_TABLE_SIZE_MISMATCH SWAP_STATE_UNKNOWN
SCOPED_TEARDOWN_REQUIRED EVIDENCE_TOO_LARGE
NVME_FORMAT_CAPABILITY_INVALID NVME_NSID_INVALID NVME_NAMESPACE_LIMIT_INVALID
NVME_NSID_OUTSIDE_STATIC_LIMIT NVME_NAMESPACE_RESPONSE_INVALID
NVME_NSID_OUTSIDE_LIMIT NVME_CONTROLLER_CHANGED_DURING_SCOPE_QUERY
NVME_NAMESPACE_QUERY_MODE_CHANGED NVME_SINGLE_NAMESPACE_NOT_PROVEN
BLOCKED_UNCLASSIFIED NATIVE_TIMEOUT_OR_UNCERTAIN DIAGNOSTIC_IO_ERROR
DIAGNOSTIC_RESPONSE_INVALID DIAGNOSTIC_UNEXPECTED_ERROR ERASE_METHOD_NOT_ALLOWED_OR_SUPPORTED
'''.split()) | frozenset(LEGACY_CODES.values())


def reason_code(error):
    """Only audited fixed messages/codes leave the error boundary."""
    if isinstance(error, Blocked):
        try:
            value = str(error)
        except Exception:
            return 'BLOCKED_UNCLASSIFIED'
        if value in FIXED_CODES:
            return value
        if value in LEGACY_CODES:
            return LEGACY_CODES[value]
        # Prefix is fixed; do not include the disk identifier appended by core.
        if value.startswith('No explicitly allowed supported method: '):
            return 'ERASE_METHOD_NOT_ALLOWED_OR_SUPPORTED'
        return 'BLOCKED_UNCLASSIFIED'
    if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)):
        return 'NATIVE_TIMEOUT_OR_UNCERTAIN'
    if isinstance(error, OSError):
        return 'DIAGNOSTIC_IO_ERROR'
    if isinstance(error, (ValueError, TypeError, KeyError)):
        return 'DIAGNOSTIC_RESPONSE_INVALID'
    return 'DIAGNOSTIC_UNEXPECTED_ERROR'


def failure_fields(error):
    # Do not export custom exception class names (they can contain private data).
    known = (Blocked, TimeoutError, OSError, ValueError, TypeError, KeyError)
    category = next((kind.__name__ for kind in known if isinstance(error, kind)), 'Exception')
    fields = {'reason': reason_code(error), 'error_type': category}
    for key, allowed in (
        ('native_tool', ('nvme','hdparm','mdadm','lsblk','wipefs','blockdev','dmsetup','pvs','vgs','udevadm')),
        ('native_operation', ('version','identify','namespace-list','namespace-list-allocated','namespace-list-active','namespace-identify','device-tree','signature-read','other')),
        ('native_failure_kind', ('timeout','not-found','permission','nonzero-exit','os-error','subprocess-error'))):
        try:
            value = getattr(error,key,None)
            if type(value) is str and value in allowed:
                fields[key] = next(literal for literal in allowed if literal == value)
        except Exception:
            pass
    try:
        value=getattr(error,'native_exit_code',None)
        if type(value) is int and -255<=value<=65535:
            fields['native_exit_code']=value
    except Exception:
        pass
    return fields


def bounded_evidence(value):
    """Validate before assignment so malformed IO cannot poison checkpoints."""
    data = canonical(value)
    require(len(data) <= 512*1024, 'EVIDENCE_TOO_LARGE')
    return json.loads(data)  # Detach caller-owned nested objects.


def erase_plan(report, now):
    """Same pure selection policy used by destructive disk-clean; no fallback."""
    disks = inventory_disks(report, now)
    profile = {'schema_version': 'aidc-storage-profile/v1', 'id': 'explicit-disk-clean',
               'version': 1, 'os_raid': 'none', 'data_raid': 'none',
               'roles': {role: {'count': 0 if role == 'os' else len(disks),
                   'selector': {'min_size_bytes': 1},
                   'erase_methods': ['nvme_format_user_data_erase', 'ata_sanitize_block_erase']}
                   for role in ('os', 'data')}}
    bindings = {'os': [], 'data': [d['wwn'] for d in disks]}
    return disks, profile, compile_plan(report, profile, 'erase-only', bindings, now)


class DiagnosticRunner:
    """No mutation callbacks, claims, automatic fixes or write authorization."""
    def __init__(self, io, now=None, event=None):
        self.io = io
        self.now = now or (lambda: datetime.now(timezone.utc))
        self.event = event or (lambda *args, **kwargs: None)

    def execute(self, node_uuid, run_id, expected_devices):
        checked_uuid(node_uuid)
        checked_uuid(run_id)
        result = {'schema_version': 'aidc-storage-diagnostic/v1', 'node_uuid': node_uuid,
                  'run_id': run_id, 'started_at': stamp(self.now()), 'status': 'collecting',
                  'ready': False, 'qualified': False, 'writes_authorized': False,
                  'erase_executed': False, 'storage_deactivated': False, 'teardown_required': False,
                  'issues': [], 'device_probes': [], 'diagnostic_stage': 'inventory'}

        def checkpoint():
            result['checkpoint_sequence'] = result.get('checkpoint_sequence', 0) + 1
            data = canonical({**result, 'sha256': digest(result)})
            require(len(data) <= 512*1024, 'EVIDENCE_TOO_LARGE')
            self.io.persist(json.loads(data))  # A queued publisher cannot see later mutations.

        def stage(name, index=None):
            result['diagnostic_stage'] = name
            result['stage_status'] = 'checking'
            result.pop('probe_index', None)
            if index is not None:
                result['probe_index'] = index
            checkpoint()  # Failed persistence prevents the next operation.
            try:
                self.event(name, 'start', **({'index':index} if index is not None else {}))
            except Exception:
                pass

        def end():
            result['stage_status'] = 'completed'
            checkpoint()
            try:
                self.event(result['diagnostic_stage'], 'done',
                           **({'index':result['probe_index']} if 'probe_index' in result else {}))
            except Exception:
                pass

        def issue(error, index=None):
            result['stage_status'] = 'blocked'
            item = {'stage': result['diagnostic_stage'], **failure_fields(error)}
            if index is not None:
                item['probe_index'] = index
            result['issues'].append(item)
            checkpoint()

        def finish(complete=True):
            result.update(status='diagnostic-complete' if complete else 'diagnostic-incomplete', ready=not result['issues'] and complete,
                          completed_at=stamp(self.now()),diagnostic_stage='complete',stage_status='completed')
            result.pop('probe_index',None)
            checkpoint()
            return {**result, 'sha256': digest(result)}

        stage('inventory')
        try:
            report = bounded_evidence(self.io.collect(node_uuid, run_id))
            require(isinstance(report,dict),'INVENTORY_SCHEMA_INVALID')
            require(report.get('node_uuid')==node_uuid and report.get('run_id')==run_id,
                    'INVENTORY_CONTEXT_MISMATCH')
        except Exception as error:
            issue(error)
            return finish(False)
        result['inventory_before'] = report
        end()
        stage('inventory-validation')
        try:
            require(report.get('node_uuid') == node_uuid and report.get('run_id') == run_id,
                    'INVENTORY_CONTEXT_MISMATCH')
            disks = inventory_disks(report, self.now())
            require(isinstance(expected_devices, list) and bool(expected_devices)
                    and all(isinstance(d, dict) and set(d) == set(IDENTITY)
                        and all(type(d[k]) is str and bool(d[k].strip()) for k in ('wwn','serial','model','transport'))
                        and type(d['size_bytes']) is int and d['size_bytes']>0 for d in expected_devices),
                    'EXPECTED_DEVICES_INVALID')
            require(sorted(expected_devices, key=lambda d: d['wwn']) ==
                    [{k:d[k] for k in IDENTITY} for d in disks],
                    'EXPECTED_DISK_SET_OR_IDENTITY_MISMATCH')
        except Exception as error:
            issue(error)
            return finish(False)  # Never diagnose a partial/foreign scope as ready.
        end()
        # Per-device pure planning isolates a capability failure without hiding
        # other independent probes. These are NOT executable partial scopes.
        members = []
        for index, disk in enumerate(disks, 1):
            stage('plan', index)
            try:
                single = {**report, 'disks': {**report['disks'], 'devices': [disk]}}
                _, _, one = erase_plan(single, self.now())
                members.append((index, one['members']['data'][0]))
            except Exception as error:
                result['device_probes'].append({'probe_index':index, 'status':'not-run', **failure_fields(error)})
                issue(error, index)
            else:
                end()
        if len(members) == len(disks):
            stage('plan')
            try:
                _, _, plan = erase_plan(report, self.now())
                result['plan'] = plan
            except Exception as error:
                issue(error)
            else:
                end()
        stage('runtime')
        try:
            runtime=bounded_evidence(self.io.runtime())
            require(isinstance(runtime,dict) and bool(runtime), 'RUNTIME_EVIDENCE_INVALID')
            result['runtime']=runtime
        except Exception as error:
            issue(error)  # Other independent read-only probes remain useful.
        else:
            end()
        for index, member in members:
            item = {'probe_index': index, 'status': 'checking'}
            result['device_probes'].append(item)
            stage('native-probe', index)
            try:
                probe=bounded_evidence(self.io.native_probe(member, report, check_usage=False))
                require(isinstance(probe,dict) and bool(probe),'PROBE_EVIDENCE_INVALID')
                item.update(status='passed', probe=probe)
            except Exception as error:
                item.update(status='blocked', **failure_fields(error))
                issue(error, index)
            else:
                end()
        result['device_probes'].sort(key=lambda item:item['probe_index'])
        stage('usage-snapshot')
        try:
            usage = bounded_evidence(self.io.usage_snapshot())
        except Exception as error:
            issue(error)
        else:
            result['usage_before'] = usage
            end()
            stage('usage-validation')
            try:
                # Pure calculation only; NEVER execute the returned actions.
                result['teardown_plan'] = plan_teardown(usage, [d['path'] for d in disks])
                result['teardown_required'] = bool(result['teardown_plan']['actions'])
                require(not result['teardown_required'],'SCOPED_TEARDOWN_REQUIRED')
            except Exception as error:
                issue(error)
            else:
                end()
        return finish()
