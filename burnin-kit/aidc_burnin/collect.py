"""Read NVIDIA XML / modinfo without inventing unsupported telemetry."""
import os
import re
import csv
from io import StringIO
import xml.etree.ElementTree as ET

SMI = ('nvidia-smi', '-q', '-x')
SMI_QUERY = ('nvidia-smi', '--query-gpu=index,uuid,pci.bus_id', '--format=csv,noheader')
MODINFO = ('modinfo', 'nvidia')
DMESG = ('dmesg',)
SYSFS_PCI = '/sys/bus/pci/devices'
_AER_FILES = (('correctable', 'aer_dev_correctable', 'TOTAL_ERR_COR'),
              ('nonfatal', 'aer_dev_nonfatal', 'TOTAL_ERR_NONFATAL'),
              ('fatal', 'aer_dev_fatal', 'TOTAL_ERR_FATAL'))
_BDF = re.compile(r'[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]')


def _read_text(path):
    with open(path, encoding='ascii', errors='replace') as handle:
        return handle.read(8192)


def _aer_total(text, name):
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] == name and parts[1].isdigit():
            return int(parts[1])
    return None


def _aer_counts(device, read):
    counts = {}
    for key, filename, total in _AER_FILES:
        try:
            counts[key] = _aer_total(read(device + '/' + filename), total)
        except OSError:
            counts[key] = None
    return counts


def sysfs_bdf(pci_bus_id):
    """nvidia-smi 00000000:A8:00.0 -> sysfs 0000:a8:00.0; None when malformed."""
    value = str(pci_bus_id or '').strip().lower()
    if len(value) == 16:
        value = value[4:]
    return value if _BDF.fullmatch(value) else None


def read_aer(pci_bus_id, root=SYSFS_PCI, read=_read_text, realpath=os.path.realpath):
    """PCIe AER counters since boot for a GPU and its upstream port. Best effort: a
    missing counter is None, never an error, so telemetry cannot fail a burn-in."""
    empty = {'correctable': None, 'nonfatal': None, 'fatal': None, 'upstream_correctable': None}
    bdf = sysfs_bdf(pci_bus_id)
    if bdf is None:
        return empty
    try:
        device = root + '/' + bdf
        result = {**_aer_counts(device, read), 'upstream_correctable': None}
        parent = os.path.basename(os.path.dirname(realpath(device).replace(os.sep, '/')))
        if _BDF.fullmatch(parent):
            result['upstream_correctable'] = _aer_counts(root + '/' + parent, read)['correctable']
        return result
    except Exception:
        return empty


def aer_delta(before, after):
    """Per-counter increase during the run; None when either side is unavailable."""
    def delta(key):
        a, b = (before or {}).get(key), (after or {}).get(key)
        return b - a if isinstance(a, int) and isinstance(b, int) and b >= a else None
    return {key: delta(key) for key in ('correctable', 'nonfatal', 'fatal', 'upstream_correctable')}


class CollectionError(RuntimeError):
    def __init__(self):
        super().__init__('GPU_COLLECTION_FAILED')


def text(node, path):
    value = node.findtext(path)
    return value.strip() if value and value.strip() not in ('N/A', 'Not Supported', '[Not Supported]') else None


def number(value, integer=True):
    if value is None:
        return None
    match = re.fullmatch(r'\s*(\d+(?:\.\d+)?)\s*(?:W|C|x)?\s*', value)
    if not match:
        return None
    return int(float(match[1])) if integer else float(match[1])


def mode(value):
    return {'enabled': 'enabled', 'disabled': 'disabled'}.get((value or '').lower(), 'unsupported')


def modinfo_fields(output):
    fields = {}
    for line in output.splitlines():
        key, sep, value = line.partition(':')
        if sep and key.strip() in ('license', 'version'):
            fields[key.strip()] = value.strip()
    license_ = fields.get('license')
    return {'version': fields.get('version'), 'license': license_,
            'open_module': license_ == 'Dual MIT/GPL', 'cuda_version': None}


def ecc_count(gpu, scope):
    classic = text(gpu, f'ecc_errors/{scope}/double_bit/total')
    if classic is not None:
        return number(classic)
    # Newer drivers expose SRAM/DRAM counters instead of double_bit/total.
    sram = number(text(gpu, f'ecc_errors/{scope}/sram_uncorrectable'))
    dram = number(text(gpu, f'ecc_errors/{scope}/dram_uncorrectable'))
    return sram + dram if sram is not None and dram is not None else None


def parse_xml(xml):
    try:
        if len(xml) > 16 * 1024**2:
            raise CollectionError()
        root = ET.fromstring(xml)
        if root.tag != 'nvidia_smi_log':
            raise CollectionError()
        gpus = []
        for ordinal, gpu in enumerate(root.findall('gpu')):
            if ordinal >= 128:
                raise CollectionError()
            ecc = mode(text(gpu, 'ecc_mode/current_ecc'))
            remap = text(gpu, 'gpu_remapped_rows/remapping_failure_occurred')
            metrics = {
                'ecc_uncorrected_volatile': ecc_count(gpu, 'volatile') if ecc != 'unsupported' else None,
                'ecc_uncorrected_aggregate': ecc_count(gpu, 'aggregate') if ecc != 'unsupported' else None,
                'remap_failure': {'yes': True, 'no': False}.get((remap or '').lower()),
                'pcie_gen': number(text(gpu, 'pci/pci_gpu_link_info/pcie_gen/current_link_gen')),
                'pcie_width': number(text(gpu, 'pci/pci_gpu_link_info/link_widths/current_link_width')),
                'pcie_gen_max': number(text(gpu, 'pci/pci_gpu_link_info/pcie_gen/max_link_gen')),
                'pcie_width_max': number(text(gpu, 'pci/pci_gpu_link_info/link_widths/max_link_width')),
                'temp_c': number(text(gpu, 'temperature/gpu_temp')),
                'power_limit_w': number(text(gpu, 'gpu_power_readings/power_limit')
                                        or text(gpu, 'power_readings/power_limit')
                                        or text(gpu, 'gpu_power_readings/enforced_power_limit'), False),
            }
            index = number(text(gpu, 'minor_number'))
            bus = text(gpu, 'pci/pci_bus_id') or gpu.get('id')
            gpu_uuid = text(gpu, 'uuid')
            if not bus or not gpu_uuid:
                raise CollectionError()
            gpus.append({'index': ordinal if index is None else index, 'pci_bus_id': bus,
                         'name': text(gpu, 'product_name'), 'serial': text(gpu, 'serial'),
                         'uuid': gpu_uuid, 'vbios': text(gpu, 'vbios_version'),
                         'ecc_mode': ecc, 'mig_mode': mode(text(gpu, 'mig_mode/current_mig')),
                         'baseline': metrics, 'after': None})
        if len({g['uuid'] for g in gpus}) != len(gpus) or len({g['index'] for g in gpus}) != len(gpus):
            raise CollectionError()
        return {'driver_version': text(root, 'driver_version'), 'cuda_version': text(root, 'cuda_version'), 'gpus': gpus}
    except (ET.ParseError, ValueError, TypeError):
        raise CollectionError() from None


def parse_xids(output):
    rows = []
    pattern = re.compile(r'NVRM:\s*Xid\s*\(PCI:([0-9a-fA-F:.]+)\).*?:\s*(\d+)\b')
    for line in output.splitlines():
        match = pattern.search(line)
        if match:
            if len(rows) >= 256 or len(line) > 2048:
                raise CollectionError()
            rows.append({'gpu_pci': match[1], 'xid': int(match[2]), 'line': line})
    return rows


def bind_indices(gpus, output):
    """NVML index is not necessarily the Linux minor number or XML ordering."""
    try:
        rows = {}
        for row in csv.reader(StringIO(output)):
            if len(row) != 3:
                raise CollectionError()
            index, gpu_uuid, bus = (part.strip() for part in row)
            if not index.isdecimal() or gpu_uuid in rows:
                raise CollectionError()
            rows[gpu_uuid] = (int(index), bus)
        if len({v[0] for v in rows.values()}) != len(rows) or set(rows) != {g['uuid'] for g in gpus}:
            raise CollectionError()
        def address(value):
            match = re.fullmatch(r'([0-9a-fA-F]{4,8}):([0-9a-fA-F]{2}):([0-9a-fA-F]{2})\.([0-7])', value)
            if not match:
                raise CollectionError()
            return tuple(int(part, 16) for part in match.groups())
        for gpu in gpus:
            index, bus = rows[gpu['uuid']]
            if address(bus) != address(gpu['pci_bus_id']):
                raise CollectionError()
            gpu['index'] = index
        return gpus
    except (csv.Error, ValueError, TypeError):
        raise CollectionError() from None
