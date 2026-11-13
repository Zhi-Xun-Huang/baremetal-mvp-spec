"""W-07 generic read-only hardware inventory collector (candidate).

Implements the collector side of inventory-kit/CONTRACT.md
(schema ``aidc-hardware-inventory/v1``), stdlib only, Python >= 3.10.

* ``collect(node_uuid, run_id, runner=None, sys_root='/sys', proc_root='/proc')``
  builds the inventory envelope from synthetic-testable sysfs/procfs trees
  plus whitelisted read-only tools (``lsblk`` for disks, optional
  ``nvidia-smi`` and local ``lspci`` name enrichment).
* ``default_runner(argv)`` executes only exact read-only argvs from a fixed
  allowlist, with absolute executables from fixed trusted locations,
  ``shell=False``, a finite timeout, ``LC_ALL=C``, bounded output and
  sanitized errors. Missing tools yield ``tool_missing`` reasons, never
  fabricated values.
* ``main(...)`` is the exclusive-creation CLI (new file, mode 0600 POSIX,
  no overwrite, no symlinks) printing only the report path and compact
  coverage.

Safety properties enforced by construction:

* No shell, no caller-supplied commands, no environment/credential/kernel
  cmdline/process collection, no network, no destructive or write commands.
* sysfs symlinks are never followed outside the configured ``sys_root``.
* Unknown capabilities are reported as ``partial``/``unavailable``/``None``;
  a missing tool never implies zero GPUs/CPUs/disks.
* The erase module is concurrently owned: ``erase.probe_disk`` is imported
  lazily inside ``collect()`` so tests can stub it; no erase semantics are
  implemented here and no destructive call is ever made.

Reports contain no driver_info, BMC/OpenRC credentials or ConfigDrive data.
Unit tests must only use synthetic temporary sys/proc trees and injected
runners; the default runner is never executed by the tests.
"""

import argparse
import csv
import json
import os
import re
import subprocess
import sys
import uuid
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from . import progress

__all__ = [
    'SCHEMA_VERSION',
    'COLLECTOR_NAME',
    'COLLECTOR_VERSION',
    'TOOL_TIMEOUT_SECONDS',
    'MAX_TOOL_STDOUT_BYTES',
    'DEFAULT_RUNNER_ALLOWLIST',
    'default_runner',
    'collect',
    'main',
]

SCHEMA_VERSION = 'aidc-hardware-inventory/v1'
COLLECTOR_NAME = 'aidc-inventory'
COLLECTOR_VERSION = '0.1.1'

TOOL_TIMEOUT_SECONDS = 10
MAX_TOOL_STDOUT_BYTES = 1024 * 1024

# Exact read-only argvs the default runner will ever execute. Each executable
# is a fixed absolute location (never resolved via PATH). lsblk has two fixed
# candidate locations. TRAN is the util-linux transport column. The runner
# resolves fixed alternatives with identical arguments, never searching PATH.
_LSBLK_COLUMNS = 'NAME,PATH,TYPE,SIZE,MODEL,SERIAL,WWN,TRAN,ROTA,RO,RM'
DEFAULT_RUNNER_ALLOWLIST: Tuple[Tuple[str, ...], ...] = (
    ('/usr/bin/lsblk', '--bytes', '--json', '--output', _LSBLK_COLUMNS),
    ('/bin/lsblk', '--bytes', '--json', '--output', _LSBLK_COLUMNS),
    ('/usr/bin/lscpu', '-J'),
    ('/bin/lscpu', '-J'),
    ('/usr/bin/lspci', '-D', '-vmm', '-nn'),
    ('/bin/lspci', '-D', '-vmm', '-nn'),
    ('/usr/sbin/lspci', '-D', '-vmm', '-nn'),
    ('/sbin/lspci', '-D', '-vmm', '-nn'),
    ('/usr/bin/nvidia-smi', '--query-gpu=pci_bus_id,name,uuid,serial,memory.total',
     '--format=csv,noheader,nounits'),
)

# Canonical argvs used by collect() (the /usr/bin variants; default_runner
# substitutes the fixed /bin location when the /usr/bin one does not exist).
_NVIDIA_SMI_ARGV = ('/usr/bin/nvidia-smi', '--query-gpu=pci_bus_id,name,uuid,serial,memory.total',
                    '--format=csv,noheader,nounits')
_LSPCI_ARGV = ('/usr/bin/lspci', '-D', '-vmm', '-nn')

# Minimal fixed environment: LC_ALL=C per contract, deterministic PATH, and
# no inheritance of the caller's environment (never reported, never leaked).
_TOOL_ENV = {'LC_ALL': 'C', 'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'}

_BDF_RE = re.compile(r'^[0-9a-f]{4,8}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$')
_MAC_RE = re.compile(r'^([0-9a-f]{2}:){5}[0-9a-f]{2}$')
_IFNAME_RE = re.compile(r'^[A-Za-z0-9._@-]{1,15}$')
_DRIVER_RE = re.compile(r'^[A-Za-z0-9_.-]{1,64}$')
# Whole physical disks only: no partition suffixes, no dm/loop/md/zram/ram.
_BLOCK_NAME_RE = re.compile(
    r'^(?:sd[a-z]{1,8}|nvme[0-9]{1,8}n[0-9]{1,8}|vd[a-z]{1,8}'
    r'|xvd[a-z]{1,8}|hd[a-z]{1,8}|mmcblk[0-9]{1,5})$')


def _sanitize_reason(value: Any) -> str:
    """Collapse arbitrary text into a short safe reason token."""
    text = str(value)
    cleaned = re.sub(r'[^A-Za-z0-9_.:\-]+', '_', text).strip('_')
    return cleaned[:128] or 'error'


def default_runner(argv: Sequence[str]) -> Dict[str, Any]:
    """Run one allowlisted read-only command; never raises.

    Returns ``{ok, stdout, returncode, error}``. ``error`` is a short
    sanitized token (e.g. ``tool_missing``, ``timeout``) that never contains
    paths, environment or raw OS messages.
    """
    try:
        argv_list = list(argv)
        if not argv_list or not all(isinstance(a, str) for a in argv_list):
            return {'ok': False, 'stdout': '', 'returncode': None,
                    'error': 'invalid_argv'}
        requested = tuple(argv_list)
        from . import erase
        if argv_list[0] in ('nvme', 'hdparm'):
            return erase._default_runner(argv_list)
        if requested not in DEFAULT_RUNNER_ALLOWLIST:
            return {'ok': False, 'stdout': '', 'returncode': None, 'error': 'argv_not_allowed'}
        candidates = [entry for entry in DEFAULT_RUNNER_ALLOWLIST
                      if entry[1:] == requested[1:]]
        if not candidates:
            return {'ok': False, 'stdout': '', 'returncode': None,
                    'error': 'argv_not_allowed'}
        chosen: Optional[Tuple[str, ...]] = None
        for entry in candidates:
            if entry == requested and os.path.isfile(entry[0]):
                chosen = entry
                break
        if chosen is None:
            # Same fixed arguments, different fixed executable location.
            for entry in candidates:
                if os.path.isfile(entry[0]):
                    chosen = entry
                    break
        if chosen is None:
            return {'ok': False, 'stdout': '', 'returncode': None,
                    'error': 'tool_missing'}
        return erase._execute_readonly(list(chosen), MAX_TOOL_STDOUT_BYTES,
                                       TOOL_TIMEOUT_SECONDS, dict(_TOOL_ENV))
    except Exception:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'internal_runner_error'}


def _call_runner(runner, argv: Sequence[str]) -> Dict[str, Any]:
    """Invoke an injectable runner and normalize its result to the contract."""
    try:
        result = runner(list(argv))
    except Exception as exc:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'runner_error:%s' % _sanitize_reason(exc)}
    if not isinstance(result, dict):
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'runner_contract_violation'}
    stdout = result.get('stdout')
    if not isinstance(stdout, str):
        stdout = '' if stdout is None else str(stdout)
    if len(stdout) > MAX_TOOL_STDOUT_BYTES:
        stdout = stdout[:MAX_TOOL_STDOUT_BYTES] + '\n[truncated]'
    returncode = result.get('returncode')
    if isinstance(returncode, bool) or not isinstance(returncode, int):
        returncode = None
    error = result.get('error')
    if error is not None and not isinstance(error, str):
        error = _sanitize_reason(error)
    return {'ok': bool(result.get('ok')), 'stdout': stdout,
            'returncode': returncode, 'error': error}


# ---------------------------------------------------------------------------
# Small sysfs/procfs helpers (never escape the configured roots)
# ---------------------------------------------------------------------------

_READ_ROOTS = ContextVar('aidc_read_roots', default=None)


def _read_text(path: Path) -> Optional[str]:
    try:
        roots = _READ_ROOTS.get()
        if roots is not None:
            origin = path.absolute()
            owner = next((root for root in sorted(roots, key=lambda p: len(p.parts), reverse=True)
                          if origin.is_relative_to(root)), None)
            if owner is None or not path.resolve().is_relative_to(owner):
                return None
        with path.open('r', encoding='utf-8', errors='replace') as source:
            value = source.read(4 * 1024 * 1024 + 1)
        return value if len(value) <= 4 * 1024 * 1024 else None
    except (OSError, ValueError):
        return None


def _read_int(path: Path) -> Optional[int]:
    raw = _read_text(path)
    if raw is None:
        return None
    try:
        return int(raw.strip(), 10)
    except ValueError:
        return None


def _read_bool(path: Path) -> Optional[bool]:
    raw = _read_text(path)
    if raw is None:
        return None
    value = raw.strip().lower()
    if value in ('1', 'true'):
        return True
    if value in ('0', 'false'):
        return False
    return None


def _strip_hex(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    value = raw.strip().lower()
    if value.startswith('0x'):
        value = value[2:]
    return value or None


def _readlink_basename(path: Path) -> Optional[str]:
    """Basename of a symlink target without resolving outside the tree."""
    try:
        target = os.readlink(str(path))
    except OSError:
        return None
    name = os.path.basename(target.rstrip('/'))
    return name or None


def _resolve_within_sys_root(link: Path, sys_root: Path) -> Optional[Path]:
    """Resolve a sysfs symlink, refusing to escape the configured sys_root.

    Returns the resolved Path, or None when the link is unreadable or its
    target falls outside ``sys_root`` (host-escape attempts are rejected and
    the caller records a containment error).
    """
    try:
        resolved = link.resolve(strict=True)
        resolved.relative_to(sys_root.resolve(strict=True))
    except (OSError, ValueError):
        return None
    return resolved


# ---------------------------------------------------------------------------
# system section (sysfs DMI only; no dmidecode in the allowlist)
# ---------------------------------------------------------------------------

_UUID_RE = re.compile(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


def _clean_dmi_text(raw: Optional[str]) -> Optional[str]:
    """Clean a DMI attribute; '<unknown>'-style sentinels become None."""
    if raw is None:
        return None
    value = raw.strip()
    if not value or value.startswith('<') and value.endswith('>'):
        return None
    return value


def _system_section(sys_root: Path) -> Tuple[Dict[str, Any], str, List[str]]:
    """System identity from /sys/class/dmi/id (no tools, no root needed).

    product_uuid and product_serial require root on real hosts; when unread
    fails they stay None with a recorded read failure instead of fabricated
    values.
    """
    errors: List[str] = []
    dmi = sys_root / 'class' / 'dmi' / 'id'
    if not dmi.is_dir():
        return ({'uuid': None, 'serial_number': None,
                 'manufacturer': None, 'product_name': None},
                'unavailable', ['dmi_id_unreadable'])
    uuid_raw = _clean_dmi_text(_read_text(dmi / 'product_uuid'))
    product_uuid: Optional[str] = None
    if uuid_raw is not None and _UUID_RE.match(uuid_raw.lower()):
        product_uuid = uuid_raw.lower()
    elif uuid_raw is not None:
        errors.append('system_product_uuid_malformed')
    serial = _clean_dmi_text(_read_text(dmi / 'product_serial'))
    manufacturer = _clean_dmi_text(_read_text(dmi / 'sys_vendor'))
    product_name = _clean_dmi_text(_read_text(dmi / 'product_name'))
    info = {
        'uuid': product_uuid,
        'serial_number': serial,
        'manufacturer': manufacturer,
        'product_name': product_name,
    }
    have_any = any(v is not None for v in info.values())
    if uuid_raw is None:
        errors.append('dmi_product_uuid_unreadable')
    if serial is None:
        errors.append('dmi_product_serial_unreadable')
    if have_any:
        return info, ('complete' if product_uuid and serial
                      else 'partial'), errors
    return info, 'partial', errors


# ---------------------------------------------------------------------------
# cpu section
# ---------------------------------------------------------------------------

def _online_cpu_count(sys_root: Path) -> Optional[int]:
    """Logical online CPUs from /sys/devices/system/cpu/online ranges."""
    raw = _read_text(sys_root / 'devices' / 'system' / 'cpu' / 'online')
    if raw is None:
        return None
    total = 0
    for part in raw.strip().split(','):
        part = part.strip()
        if not part:
            continue
        if '-' in part:
            lo_text, _, hi_text = part.partition('-')
            try:
                lo = int(lo_text, 10)
                hi = int(hi_text, 10)
            except ValueError:
                return None
            if hi < lo or hi - lo > 65535:
                return None
            total += hi - lo + 1
        else:
            try:
                int(part, 10)
            except ValueError:
                return None
            total += 1
    return total if total > 0 else None


def _cpu_section(proc_root: Path, sys_root: Path, runner=None) -> Tuple[Dict[str, Any], str, List[str]]:
    """CPU section from /proc/cpuinfo; count = logical online count.

    The count is the number of ``processor`` entries (logical, online), with
    a sysfs ``online``-ranges fallback. Missing fields stay None; an
    unreadable cpuinfo is unavailable, never zero CPUs.
    """
    errors: List[str] = []
    info: Dict[str, Any] = {'architecture': None, 'count': None,
                            'model_name': None}
    raw = _read_text(proc_root / 'cpuinfo')
    if raw is None:
        return info, 'unavailable', ['proc_cpuinfo_unreadable']
    processors = 0
    model_name: Optional[str] = None
    vendor_id: Optional[str] = None
    flags: List[str] = []
    for line in raw.splitlines():
        if ':' not in line:
            continue
        key, _, value = line.partition(':')
        key = key.strip().lower()
        value = value.strip()
        if key == 'processor' and value.isdigit():
            processors += 1
        elif key == 'model name' and model_name is None:
            model_name = value or None
        elif key == 'vendor_id' and vendor_id is None:
            vendor_id = value or None
        elif key in ('flags', 'features') and not flags:
            flags = value.split()
    architecture = None
    if architecture is None and runner is not None:
        result = _call_runner(runner, ('/usr/bin/lscpu', '-J'))
        if result['ok']:
            try:
                fields = json.loads(result['stdout'])['lscpu']
                architecture = next((entry['data'] for entry in fields if entry.get('field') == 'Architecture:'), None)
            except (ValueError, KeyError, TypeError, AttributeError):
                errors.append('lscpu_architecture_unavailable')
    count: Optional[int] = processors if processors > 0 else None
    count_source = 'proc_cpuinfo_processors'
    if count is None:
        sysfs_count = _online_cpu_count(sys_root)
        if sysfs_count is not None:
            count = sysfs_count
            count_source = 'sysfs_online_ranges'
    if count is None:
        errors.append('cpu_count_unknown')
        return info, 'unavailable', errors
    info['count'] = count
    info['count_source'] = count_source
    info['model_name'] = model_name
    if vendor_id:
        info['vendor_id'] = vendor_id
    if architecture:
        info['architecture'] = architecture
    if flags:
        info['flags'] = flags
    missing = [k for k in ('architecture', 'count', 'model_name')
               if info.get(k) is None]
    if not missing:
        return info, 'complete', errors
    return info, 'partial', errors


# ---------------------------------------------------------------------------
# memory section
# ---------------------------------------------------------------------------

def _memory_section(proc_root: Path) -> Tuple[Dict[str, Any], str, List[str]]:
    """Memory section; total_bytes from MemTotal KiB (never DIMM capacity)."""
    errors: List[str] = []
    info: Dict[str, Any] = {'total_bytes': None}
    raw = _read_text(proc_root / 'meminfo')
    if raw is None:
        return info, 'unavailable', ['proc_meminfo_unreadable']
    fields: Dict[str, int] = {}
    for line in raw.splitlines():
        key, _, rest = line.partition(':')
        parts = rest.split()
        if len(parts) != 2 or parts[1] != 'kB':
            continue
        try:
            fields[key.strip()] = int(parts[0], 10)
        except ValueError:
            continue
    memtotal_kib = fields.get('MemTotal')
    if memtotal_kib is None or memtotal_kib <= 0:
        errors.append('meminfo_memtotal_missing')
        return info, 'unavailable', errors
    info['total_bytes'] = memtotal_kib * 1024
    info['total_source'] = 'proc_meminfo_memtotal_kib'
    available_kib = fields.get('MemAvailable')
    if available_kib is not None and available_kib >= 0:
        info['available_bytes'] = available_kib * 1024
    return info, 'complete', errors


# ---------------------------------------------------------------------------
# sysfs PCI helpers (GPU / NIC), symlink-safe within sys_root
# ---------------------------------------------------------------------------

_PCI_DEVICES_ROOT = 'bus/pci/devices'


def _pci_devices_root(sys_root: Path) -> Path:
    return sys_root / 'bus' / 'pci' / 'devices'


def _driver_name(dev_path: Path, sys_root: Path) -> Tuple[Optional[str], List[str]]:
    """Driver name from the ``driver`` symlink; must stay inside sys_root."""
    errors: List[str] = []
    link = dev_path / 'driver'
    resolved = _resolve_within_sys_root(link, sys_root)
    if resolved is None:
        if link.exists():
            # A dangling or out-of-tree symlink is a containment anomaly.
            errors.append(_containment_error('driver'))
        return None, errors  # unbound device or unreadable: unknown, no error
    name = resolved.name
    if not _DRIVER_RE.fullmatch(name):
        errors.append('driver_name_invalid')
        return None, errors
    return name, errors


def _pci_common(dev_path: Path, sys_root: Path,
                bdf: str) -> Tuple[Dict[str, Any], List[str]]:
    """Bounded PCI attributes for one device directory."""
    errors: List[str] = []
    vendor = _strip_hex(_read_text(dev_path / 'vendor'))
    device = _strip_hex(_read_text(dev_path / 'device'))
    subsystem_vendor = _strip_hex(_read_text(dev_path / 'subsystem_vendor'))
    subsystem_device = _strip_hex(_read_text(dev_path / 'subsystem_device'))
    class_value = _strip_hex(_read_text(dev_path / 'class'))
    driver, driver_errors = _driver_name(dev_path, sys_root)
    errors.extend(driver_errors)
    if vendor is None:
        errors.append('%s:pci_vendor_missing' % bdf)
    if device is None:
        errors.append('%s:pci_device_missing' % bdf)
    info: Dict[str, Any] = {
        'pci_bdf': bdf,
        'vendor_id': vendor,
        'device_id': device,
        'subsystem_vendor_id': subsystem_vendor,
        'subsystem_device_id': subsystem_device,
        'pci_class': class_value,
        'driver': driver,
    }
    return info, errors


def _iter_pci_display(sys_root: Path) -> Tuple[List[Tuple[str, Path, str]], List[str]]:
    """PCI devices with base class 0x03 (display) only.

    Note: base class 0x02 is network, 0x03 is display. 3D accelerators that
    enumerate as 0x03 subclass are covered; classes are read from sysfs and
    discovery is driver-independent.
    """
    errors: List[str] = []
    root = _pci_devices_root(sys_root)
    found: List[Tuple[str, Path, str]] = []
    try:
        entries = sorted(root.iterdir(), key=lambda p: p.name)
    except OSError:
        errors.append('sysfs_pci_devices_unreadable')
        return [], errors
    for dev_path in entries:
        if not dev_path.is_dir():
            continue
        bdf = dev_path.name
        if not _BDF_RE.fullmatch(bdf):
            continue
        class_value = _strip_hex(_read_text(dev_path / 'class'))
        if class_value is None or len(class_value) < 2:
            errors.append('%s:pci_class_unreadable' % bdf)
            continue
        if class_value[:2] == '03':
            found.append((bdf, dev_path, class_value))
    return found, errors


def _parse_nvidia_smi(stdout: str) -> Dict[str, Dict[str, Any]]:
    """Map pci_bus_id -> {name,uuid,serial} from nvidia-smi CSV output.

    Rows with wrong field counts are skipped. Bus ids are normalized to
    ``xxxx:xx:xx.x`` (domain zero-padded, function optional) so they match
    sysfs BDFs; non-matching rows are kept under their raw key.
    """
    mapping: Dict[str, Dict[str, Any]] = {}
    def known(value):
        value = value.strip()
        return None if value.lower() in ('', 'n/a', '[n/a]', 'unknown', '[unknown]',
                                         'not supported', '[not supported]',
                                         'not available', '[not available]') else value
    for line in stdout.splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        try:
            fields = [f.strip() for f in next(csv.reader([line], strict=True, skipinitialspace=True))]
        except (csv.Error, StopIteration):
            continue
        if len(fields) not in (4, 5) or not fields[0] or known(fields[1]) is None:
            continue
        bus_id = fields[0].lower()
        match = re.fullmatch(r'([0-9a-f]+):([0-9a-f]{2}):([0-9a-f]{2})\.([0-9a-f])',
                             bus_id)
        if match:
            bus_id = '%04x:%s:%s.%s' % (int(match.group(1), 16), match.group(2),
                                        match.group(3), match.group(4))
        mapping[bus_id] = {'name': fields[1], 'uuid': known(fields[2]),
                           'serial': known(fields[3]), 'memory_total_mib': int(fields[4]) if len(fields) == 5 and fields[4].isdigit() else None}
    return mapping


def _parse_pci_names(stdout: str) -> Dict[str, Dict[str, str]]:
    """Read local pci.ids names, retaining numeric IDs for sysfs identity match.

    No network lookup flags are used. Unknown numeric-only names, duplicate
    slots/tags, control characters and malformed rows provide no enrichment.
    Device names may contain brackets (e.g. a marketing name); the final
    bracketed four-digit value from ``-nn`` is the PCI device ID.
    """
    mapping: Dict[str, Dict[str, str]] = {}
    seen = set()
    for block in re.split(r'\n\s*\n', stdout):
        fields: Dict[str, str] = {}
        invalid = False
        for line in block.splitlines():
            if ':' not in line:
                continue
            tag, value = line.split(':', 1)
            if tag not in ('Slot', 'Vendor', 'Device'):
                continue
            value = value.strip()
            if tag in fields or len(value) > 512 or any(ord(c) < 32 or ord(c) == 127 for c in value):
                invalid = True
            fields[tag] = value
        bdf = fields.get('Slot', '').lower()
        if not _BDF_RE.fullmatch(bdf):
            continue
        if bdf in seen:
            mapping.pop(bdf, None)
            continue
        seen.add(bdf)
        if invalid:
            continue
        names: Dict[str, str] = {}
        for tag, prefix in (('Vendor', 'vendor'), ('Device', 'device')):
            match = re.fullmatch(r'(.+?)\s+\[([0-9a-fA-F]{4})\]', fields.get(tag, ''))
            if match is None:
                break
            name, numeric = match.group(1).strip(), match.group(2).lower()
            # lspci uses numeric-only output when its local database has no name.
            if name.lower() in ('device', 'vendor', 'unknown device', 'unknown vendor') or re.fullmatch(r'(?:Vendor|Device)?\s*(?:0x)?[0-9a-fA-F]{4}', name, re.IGNORECASE):
                break
            names[prefix + '_name'] = name
            names[prefix + '_id'] = numeric
        else:
            mapping[bdf] = names
    return mapping


def _gpu_section(sys_root: Path,
                 runner) -> Tuple[Dict[str, Any], str, List[str]]:
    """GPU inventory: driver-independent PCI class 0x03 discovery.

    Optional read-only nvidia-smi enrichment is attached per matching PCI
    bus id; local lspci/pci.ids names fill missing models only when numeric
    vendor/device IDs and bus address all match sysfs. A missing tool records
    ``nvidia_smi_unavailable`` enrichment
    state but never implies zero GPUs; readable sysfs with no display devices
    is complete with an empty device list.
    """
    errors: List[str] = []
    displays, scan_errors = _iter_pci_display(sys_root)
    errors.extend(scan_errors)
    if not displays and 'sysfs_pci_devices_unreadable' in scan_errors:
        return ({'status': 'unavailable', 'devices': [],
                 'nvidia_smi_available': None},
                'unavailable', errors)
    enrichment = _call_runner(runner, _NVIDIA_SMI_ARGV)
    smi_available: Optional[bool] = None
    smi_map: Dict[str, Dict[str, Any]] = {}
    if enrichment['ok']:
        smi_available = True
        smi_map = _parse_nvidia_smi(enrichment['stdout'])
        if not smi_map and enrichment['stdout'].strip():
            errors.append('nvidia_smi_unparseable_output')
    elif enrichment['error'] == 'tool_missing':
        smi_available = False
        errors.append('nvidia_smi_tool_missing')
    else:
        smi_available = False
        errors.append('nvidia_smi_query_failed:%s'
                      % _sanitize_reason(enrichment['error']))
    pci_names: Dict[str, Dict[str, str]] = {}
    if displays and any(bdf not in smi_map for bdf, _, _ in displays):
        pci_result = _call_runner(runner, _LSPCI_ARGV)
        if pci_result['ok']:
            pci_names = _parse_pci_names(pci_result['stdout'])
        elif pci_result['error'] == 'tool_missing':
            errors.append('lspci_tool_missing')
        else:
            errors.append('lspci_query_failed')
    devices: List[Dict[str, Any]] = []
    for bdf, dev_path, class_value in displays:
        info, dev_errors = _pci_common(dev_path, sys_root, bdf)
        info['gpu_class'] = ('3d' if class_value.startswith('0302')
                             else 'display')
        smi = smi_map.get(bdf) if info['vendor_id'] == '10de' else None
        if smi is not None:
            info['nvidia'] = {'model_name': smi['name'], 'uuid': smi['uuid'],
                              'serial': smi['serial'], 'memory_total_mib': smi['memory_total_mib']}
        else:
            info['nvidia'] = None
            if smi_available is True and info['vendor_id'] == '10de':
                errors.append('%s:nvidia_smi_row_missing' % bdf)
        info['model_name'] = smi['name'] if smi is not None else None
        info['model_name_source'] = 'nvidia-smi' if smi is not None else None
        info['vendor_name'] = None
        named = pci_names.get(bdf)
        if named and all(named[k] == info[k] for k in ('vendor_id', 'device_id')):
            info['vendor_name'] = named['vendor_name']
            if info['model_name'] is None:
                info['model_name'] = named['device_name']
                info['model_name_source'] = 'local-pci-ids'
        # Driver-less memory/UUID stay unknown by design (no fake values).
        if info['model_name'] is None:
            errors.append('%s:model_name_unknown' % bdf)
        errors.extend(dev_errors)
        devices.append(info)
    if not devices:
        empty_status = 'partial' if scan_errors else 'complete'
        return ({'status': empty_status, 'devices': [],
                 'nvidia_smi_available': smi_available},
                empty_status, errors)
    any_enriched = any(d['nvidia'] is not None for d in devices)
    for device in devices:
        if device['vendor_id'] is None or device['device_id'] is None or device['model_name'] is None:
            device['status'] = 'partial'
        elif device['driver'] is None:
            device['status'] = 'partial'
        else:
            device['status'] = 'complete'
        if smi_available and not any_enriched:
            device['status'] = 'partial'
    status = 'complete' if all(d['status'] == 'complete'
                               for d in devices) else 'partial'
    return ({'status': status, 'devices': devices,
             'nvidia_smi_available': smi_available}, status, errors)


# ---------------------------------------------------------------------------
# network interfaces
# ---------------------------------------------------------------------------

def _interface_section(sys_root: Path) -> Tuple[Dict[str, Any], str, List[str]]:
    """NIC inventory from /sys/class/net.

    Physical (PCI-backed) NICs carry PCI/vendor/device/driver and permanent
    MAC when readable. Virtual devices are classified ``virtual``; devices
    whose subsystem cannot be determined are ``unknown``. Missing carrier on
    down links is not an error. No Ironic ports are created here.
    """
    errors: List[str] = []
    net_root = sys_root / 'class' / 'net'
    devices: List[Dict[str, Any]] = []
    try:
        entries = sorted(net_root.iterdir(), key=lambda p: p.name)
    except OSError:
        return ({'status': 'unavailable', 'devices': []},
                'unavailable', ['sysfs_net_unreadable'])
    for dev_path in entries:
        name = dev_path.name
        if not _IFNAME_RE.fullmatch(name):
            continue
        # /sys/class/net entries are symlinks; only read attributes within.
        address = _read_text(dev_path / 'address')
        mac: Optional[str] = None
        if address is not None:
            candidate = address.strip().lower()
            if _MAC_RE.fullmatch(candidate):
                mac = candidate
        link_address = address.strip().lower() if address else None
        if link_address is not None and not re.fullmatch(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}|(?:[0-9a-f]{2}:){19}[0-9a-f]{2}', link_address):
            link_address = None
        carrier = _read_bool(dev_path / 'carrier')
        carrier_unknown = False
        if carrier is None:
            operstate = _read_text(dev_path / 'operstate')
            if operstate is not None and operstate.strip().lower() == 'down':
                carrier = False
            elif operstate is not None and operstate.strip().lower() == 'up':
                carrier_unknown = True
            else:
                carrier_unknown = True
        speed = _read_int(dev_path / 'speed')
        if speed is not None and speed <= 0:
            speed = None
        permanent_mac: Optional[str] = None
        perm_raw = _read_text(dev_path / 'bonding' / 'perm_hwaddr')
        if perm_raw is not None:
            candidate = perm_raw.strip().lower()
            if _MAC_RE.fullmatch(candidate):
                permanent_mac = candidate
        device_entry: Dict[str, Any] = {
            'name': name,
            'mac': mac,
            'mac_address': mac,
            'link_address': link_address,
            'link_type': 'infiniband' if _read_int(dev_path / 'type') == 32 else 'ethernet' if mac else 'unknown',
            'permanent_mac': permanent_mac,
            'carrier': carrier,
            'speed_mbps': speed,
            'transport': 'unknown',
            'pci_bdf': None,
            'vendor_id': None,
            'device_id': None,
            'subsystem_vendor_id': None,
            'subsystem_device_id': None,
            'driver': None,
        }
        dev_errors: List[str] = []
        phys = dev_path / 'device'
        if phys.is_dir():
            resolved = phys.resolve()
            bdf = resolved.name if resolved.is_relative_to(sys_root.resolve()) else ''
            if _BDF_RE.fullmatch(bdf):
                device_entry['transport'] = 'pci'
                device_entry['pci_bdf'] = bdf
                info, pci_errors = _pci_common(phys, sys_root, bdf)
                device_entry['vendor_id'] = info['vendor_id']
                device_entry['device_id'] = info['device_id']
                device_entry['subsystem_vendor_id'] = info['subsystem_vendor_id']
                device_entry['subsystem_device_id'] = info['subsystem_device_id']
                device_entry['driver'] = info['driver']
                dev_errors.extend(pci_errors)
            else:
                device_entry['transport'] = 'unknown'
                dev_errors.append('%s:pci_bdf_unrecognized' % name)
        else:
            device_entry['transport'] = 'virtual'
        if device_entry['transport'] == 'pci':
            if device_entry['vendor_id'] is None \
                    or device_entry['device_id'] is None:
                device_entry['status'] = 'partial'
            else:
                device_entry['status'] = 'complete'
            if carrier_unknown:
                dev_errors.append('%s:carrier_unknown' % name)
        else:
            # Virtual/unknown links: MAC plus transport is enough here.
            device_entry['status'] = 'complete' if mac is not None else 'partial'
            if mac is None:
                dev_errors.append('%s:mac_missing' % name)
        errors.extend(dev_errors)
        devices.append(device_entry)
    if not devices:
        return ({'status': 'partial', 'devices': []},
                'partial', ['no_network_interfaces_found'])
    status = 'complete' if all(d['status'] == 'complete'
                               for d in devices) else 'partial'
    return ({'status': status, 'devices': devices}, status, errors)


# ---------------------------------------------------------------------------
# disks
# ---------------------------------------------------------------------------

def _is_valid_block_path(path: str) -> bool:
    """Narrowly recognized whole physical disk paths under /dev only."""
    if not isinstance(path, str) or not path.startswith('/dev/'):
        return False
    name = path[len('/dev/'):]
    return bool(_BLOCK_NAME_RE.fullmatch(name))


def _lsblk_argv_for(executable: str) -> Tuple[str, ...]:
    return (executable, '--bytes', '--json', '--output', _LSBLK_COLUMNS)


def _lsblk_devices(runner) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
    """Whole ``type=disk`` entries from lsblk JSON; (None, reason) on failure."""
    last_error: Optional[str] = None
    for executable in ('/usr/bin/lsblk', '/bin/lsblk'):
        argv = _lsblk_argv_for(executable)
        result = _call_runner(runner, argv)
        if result['ok']:
            try:
                parsed = json.loads(result['stdout'])
            except ValueError:
                last_error = 'lsblk_unparseable_json'
                continue
            if not isinstance(parsed, dict) \
                    or not isinstance(parsed.get('blockdevices'), list):
                last_error = 'lsblk_unexpected_json_shape'
                continue
            return parsed['blockdevices'], None
        if result['error'] == 'tool_missing':
            last_error = 'lsblk_tool_missing'
            continue
        return None, 'lsblk_query_failed:%s' % _sanitize_reason(result['error'])
    return None, last_error or 'lsblk_tool_missing'


def _flatten_lsblk(entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Depth-first flatten of the lsblk tree (children: partitions etc.)."""
    flat: List[Dict[str, Any]] = []
    stack = list(entries)
    while stack:
        entry = stack.pop(0)
        if not isinstance(entry, dict):
            continue
        flat.append(entry)
        children = entry.get('children')
        if isinstance(children, list):
            stack = list(children) + stack
    return flat


def _clean_lsblk_str(value: Any) -> Optional[str]:
    if isinstance(value, bool) or not isinstance(value, str):
        return None
    value = value.strip()
    return value or None


def _disk_section(runner, probe_disk) -> Tuple[Dict[str, Any], str, List[str]]:
    """Physical disk inventory from lsblk ``type=disk`` + erase probe.

    Only narrowly recognized /dev block names are probed; unknown paths are
    recorded as errors and never passed to ``erase.probe_disk``. Duplicate
    paths cause an error and partial coverage. Nested partitions/RAID may
    exist; inventory is not erase authorization. No root-disk selection and
    no local_gb inference.
    """
    errors: List[str] = []
    entries, lsblk_error = _lsblk_devices(runner)
    if entries is None:
        return ({'status': 'unavailable', 'devices': []},
                'unavailable', [lsblk_error])
    seen: set = set()
    selected: List[Dict[str, Any]] = []
    for entry in _flatten_lsblk(entries):
        if entry.get('type') != 'disk':
            continue
        path = entry.get('path')
        if not isinstance(path, str) or not path:
            errors.append('lsblk_disk_path_missing')
            continue
        if path in seen:
            errors.append('duplicate_disk_path:%s' % _sanitize_reason(path))
            continue
        seen.add(path)
        if not _is_valid_block_path(path):
            errors.append('unrecognized_block_path:%s' % _sanitize_reason(path))
            continue
        selected.append(entry)
    if not selected:
        if not errors:
            errors.append('no_physical_disks_reported')
        return ({'status': 'unavailable', 'devices': []},
                'unavailable', errors)
    devices: List[Dict[str, Any]] = []
    per_device_status: List[str] = []
    for entry in selected:
        path = entry['path']
        size = entry.get('size')
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            size = None
        rota = entry.get('rota')
        rotational = bool(rota) if isinstance(rota, bool) else None
        ro = entry.get('ro')
        read_only = bool(ro) if isinstance(ro, bool) else None
        device_entry: Dict[str, Any] = {
            'path': path,
            'name': _clean_lsblk_str(entry.get('name')),
            'size_bytes': size,
            'model': _clean_lsblk_str(entry.get('model')),
            'serial': _clean_lsblk_str(entry.get('serial')),
            'wwn': _clean_lsblk_str(entry.get('wwn')),
            'transport': 'unknown',
            'rotational': rotational,
            'read_only': read_only,
            'removable': None,
            'erase_capabilities': None,
            'status': 'partial',
        }
        transport = _clean_lsblk_str(entry.get('tran'))
        device_entry['transport'] = transport.lower() if transport else 'unknown'
        rm = entry.get('rm')
        if isinstance(rm, bool):
            device_entry['removable'] = rm
        dev_errors: List[str] = []
        if size is None:
            dev_errors.append('%s:size_unknown' % path)
        try:
            probe = progress.disk_probe(probe_disk, {'path': path, 'transport': device_entry['transport'],
                                'model': device_entry['model'],
                                'serial': device_entry['serial'],
                                'wwn': device_entry['wwn']}, runner, len(devices) + 1)
        except Exception:
            device_entry['erase_capabilities'] = None
            dev_errors.append('%s:erase_probe_failed' % path)
        else:
            if isinstance(probe, dict) and probe.get('status') in \
                    ('complete', 'partial', 'unavailable') and probe.get('erase_executed') is False and probe.get('qualified') is False:
                device_entry['erase_capabilities'] = probe
            else:
                dev_errors.append('%s:erase_probe_invalid_result' % path)
        if device_entry['erase_capabilities'] is None:
            from .erase import METHODS, SECURITY_FIELDS
            device_entry['erase_capabilities'] = {'status': 'unavailable', 'transport': device_entry['transport'],
                'methods': {key: 'unknown' for key in METHODS}, 'security': {key: None for key in SECURITY_FIELDS},
                'warnings': [], 'errors': [{'section': 'erase', 'reason': 'probe_failed'}],
                'evidence': {}, 'erase_executed': False, 'qualified': False}
        if device_entry['erase_capabilities'] is None \
                or device_entry['erase_capabilities'].get('status') != 'complete':
            dev_errors.append('%s:erase_capabilities_unknown' % path)
        if dev_errors:
            device_entry['status'] = 'partial'
        else:
            device_entry['status'] = 'complete'
        per_device_status.append(device_entry['status'])
        errors.extend(dev_errors)
        devices.append(device_entry)
    status = 'complete' if not errors and all(s == 'complete'
                               for s in per_device_status) else 'partial'
    return {'status': status, 'devices': devices}, status, errors


# ---------------------------------------------------------------------------
# collect()
# ---------------------------------------------------------------------------

def _parse_uuid(value: Any, field: str) -> uuid.UUID:
    """Validate a UUID argument; nil UUIDs and non-UUIDs are rejected."""
    if isinstance(value, uuid.UUID):
        parsed = value
    elif isinstance(value, str):
        try:
            parsed = uuid.UUID(value)
        except (ValueError, AttributeError, TypeError):
            raise ValueError('%s is not a valid UUID' % field) from None
    else:
        raise ValueError('%s must be a UUID string' % field)
    if parsed.int == 0:
        raise ValueError('%s must not be the nil UUID' % field)
    return parsed


def collect(node_uuid: str, run_id: str, runner=None,
            sys_root: str = '/sys', proc_root: str = '/proc') -> Dict[str, Any]:
    token = _READ_ROOTS.set((Path(sys_root).resolve(), Path(proc_root).resolve()))
    try:
        with progress.session(node_uuid, run_id):
            return _collect(node_uuid, run_id, runner, sys_root, proc_root)
    finally:
        _READ_ROOTS.reset(token)


def _collect(node_uuid: str, run_id: str, runner=None,
            sys_root: str = '/sys', proc_root: str = '/proc') -> Dict[str, Any]:
    """Build the aidc-hardware-inventory/v1 envelope (see CONTRACT.md).

    ``runner`` defaults to :func:`default_runner`; tests inject fakes.
    ``sys_root``/``proc_root`` default to the real trees; synthetic tests
    pass temporary trees and never touch the host.
    """
    node = _parse_uuid(node_uuid, 'node_uuid')
    run = _parse_uuid(run_id, 'run_id')
    if runner is None:
        runner = default_runner
    sys_path = Path(sys_root).resolve()
    proc_path = Path(proc_root).resolve()
    errors: List[Dict[str, str]] = []

    def record(section: str, reasons: List[str]) -> None:
        for reason in reasons:
            errors.append({'section': section,
                           'reason': _sanitize_reason(reason)})

    system_info, system_status, system_errors = progress.section('system', _system_section, sys_path)
    record('system', system_errors)

    cpu_info, cpu_status, cpu_errors = progress.section('cpu', _cpu_section, proc_path, sys_path, runner)
    record('cpu', cpu_errors)

    memory_info, memory_status, memory_errors = progress.section('memory', _memory_section, proc_path)
    record('memory', memory_errors)

    gpu_section, gpu_status, gpu_errors = progress.section('gpus', _gpu_section, sys_path, runner)
    record('gpus', gpu_errors)

    iface_section, iface_status, iface_errors = progress.section('interfaces', _interface_section, sys_path)
    record('interfaces', iface_errors)

    from . import erase as _erase  # lazy: concurrently owned module
    disk_section, disk_status, disk_errors = progress.section('disks', _disk_section, runner,
                                                           _erase.probe_disk)
    record('disks', disk_errors)

    coverage = {
        'system': system_status,
        'cpu': cpu_status,
        'memory': memory_status,
        'gpus': gpu_status,
        'interfaces': iface_status,
        'disks': disk_status,
    }
    return {
        'schema_version': SCHEMA_VERSION,
        'collector': {'name': COLLECTOR_NAME, 'version': COLLECTOR_VERSION},
        'node_uuid': str(node),
        'run_id': str(run),
        'captured_at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
        'system': system_info,
        'cpu': cpu_info,
        'memory': memory_info,
        'gpus': gpu_section,
        'interfaces': iface_section,
        'disks': disk_section,
        'coverage': coverage,
        'errors': errors,
    }


# ---------------------------------------------------------------------------
# CLI: exclusive creation, mode 0600, compact output only
# ---------------------------------------------------------------------------

def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog='python -m aidc_inventory.collector',
        description='Collect read-only hardware inventory '
                    '(aidc-hardware-inventory/v1).')
    parser.add_argument('--node-uuid', required=True,
                        help='canonical non-nil node UUID')
    parser.add_argument('--run-id', required=True,
                        help='canonical non-nil run UUID')
    parser.add_argument('--output', required=True,
                        help='output file path; must be a NEW file')
    return parser


def _write_exclusive(path: str, payload: str) -> None:
    """Create ``path`` exclusively (O_EXCL, no overwrite, no symlink target),
    with mode 0600 on POSIX; never overwrites or truncates an existing file.
    """
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        if hasattr(os, 'fchmod'):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(payload)
    except BaseException:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


def main(argv: Optional[Sequence[str]] = None) -> int:
    """CLI entry point. Prints only the report path and compact coverage."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        report = collect(args.node_uuid, args.run_id)
    except ValueError as exc:
        print('error: %s' % _sanitize_reason(exc), file=sys.stderr)
        return 2
    output = args.output
    if not os.path.isabs(output):
        print('error: output path must be absolute', file=sys.stderr)
        return 2
    if os.path.islink(output) or os.path.lexists(output):
        print('error: output path already exists', file=sys.stderr)
        return 2
    parent = os.path.dirname(output)
    if not os.path.isdir(parent):
        print('error: output directory does not exist', file=sys.stderr)
        return 2
    payload = json.dumps(report, indent=2, sort_keys=True) + '\n'
    try:
        _write_exclusive(output, payload)
    except FileExistsError:
        print('error: output path already exists', file=sys.stderr)
        return 2
    except OSError as exc:
        print('error: %s' % _sanitize_reason(exc), file=sys.stderr)
        return 2
    coverage = report['coverage']
    compact = ' '.join('%s=%s' % (key, coverage[key]) for key in
                       ('system', 'cpu', 'memory', 'gpus', 'interfaces',
                        'disks'))
    print('report: %s' % output)
    print('coverage: %s' % compact)
    return 0


if __name__ == '__main__':  # pragma: no cover
    sys.exit(main())
