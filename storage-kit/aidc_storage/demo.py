"""Generate fresh, entirely synthetic demo inputs. Never reads host hardware."""
import argparse
from datetime import datetime, timezone
from pathlib import Path

from .core import METHODS, stamp


def inputs(data_count=4, now=None):
    now = now or datetime.now(timezone.utc)
    if type(data_count) is not int or data_count < 0:
        raise ValueError('Invalid synthetic data disk count')
    disks = []
    for index in range(2 + data_count):
        role = 'BOOT' if index < 2 else 'DATA'
        disks.append({'wwn': 'synthetic-wwn-' + str(index).zfill(5),
                      'serial': 'SYNTHETIC-SERIAL-' + str(index).zfill(5),
                      'model': 'SYNTHETIC-' + role, 'transport': 'nvme',
                      'path': '/dev/SYNTHETIC-NOT-A-DEVICE-' + str(index),
                      'size_bytes': (1 if index < 2 else 4) * 10**12,
                      'status': 'complete', 'read_only': False, 'removable': False,
                      'erase_capabilities': {'status': 'complete', 'erase_executed': False,
                                             'qualified': False, 'methods': {
                          m: ('supported' if t == 'nvme' else 'unknown') for m, t in METHODS.items()}}})
    report = {'schema_version': 'aidc-hardware-inventory/v1',
              'node_uuid': '51000000-0000-4000-8000-000000000001',
              'run_id': '52000000-0000-4000-8000-000000000001', 'captured_at': stamp(now),
              'collector': {'name': 'aidc-inventory', 'version': '0.1.1'},
              'coverage': {k: 'complete' for k in ('system', 'cpu', 'memory', 'gpus', 'interfaces', 'disks')},
              'system': {'manufacturer': 'SYNTHETIC', 'product_name': 'SYNTHETIC-DEMO'},
              'cpu': {'architecture': 'x86_64', 'count': 8},
              'memory': {'total_bytes': 32 * 1024**3},
              'gpus': {'status': 'complete', 'devices': []},
              'interfaces': {'status': 'complete', 'devices': []},
              'disks': {'status': 'complete', 'devices': disks}, 'errors': []}
    profile = {'schema_version': 'aidc-storage-profile/v1', 'id': 'synthetic-storage-demo',
               'version': 1, 'os_raid': '1',
               'data_raid': ('none' if not data_count else 'jbod' if data_count == 1
                             else '0' if data_count == 2 else '5'),
               'roles': {role: {'count': count, 'selector': {'model': 'SYNTHETIC-' + model,
                                                         'transport': 'nvme'},
                                'erase_methods': ['nvme_sanitize_block_erase']}
                         for role, count, model in [('os', 2, 'BOOT'), ('data', data_count, 'DATA')]}}
    return report, profile


def erase_inputs(count=6, now=None):
    """Synthetic mixed-bus erase-only fixture; no OS RAID or data handoff."""
    if type(count) is not int or count < 1:
        raise ValueError('Positive synthetic disk count required')
    report, profile = inputs(max(0, count - 2), now)
    report['disks']['devices'] = report['disks']['devices'][:count]
    for index, disk in enumerate(report['disks']['devices']):
        disk['transport'] = 'nvme' if index % 2 == 0 else 'sata'
        disk['erase_capabilities']['methods'] = {
            method: ('supported' if transport == disk['transport'] else 'unsupported')
            for method, transport in METHODS.items()}
    profile.update(id='synthetic-erase-only', os_raid='none', data_raid='none')
    for role, spec in profile['roles'].items():
        spec.update(count=0 if role == 'os' else count, selector={'min_size_bytes': 1},
                    erase_methods=['nvme_format_user_data_erase', 'ata_sanitize_block_erase'])
    return report, profile, {'os': [], 'data': [d['wwn'] for d in report['disks']['devices']]}


if __name__ == '__main__':
    from .__main__ import save_new
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output-dir', required=True)
    parser.add_argument('--data-disks', type=int, default=4)
    args = parser.parse_args()
    report, profile = inputs(args.data_disks)
    destination = Path(args.output_dir)
    destination.mkdir(parents=False, exist_ok=False)
    save_new(destination / 'inventory.synthetic.json', report)
    save_new(destination / 'profile.synthetic.json', profile)
