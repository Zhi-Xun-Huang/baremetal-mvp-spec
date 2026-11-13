"""Entirely synthetic single-OS-disk cases. No commands or hardware access."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import unittest
from aidc_storage.core import Blocked, digest
from aidc_storage.demo import inputs
from aidc_storage.direct_deploy import prepare_direct, verify_direct

NOW = datetime(2030, 1, 2, 3, 4, 5, tzinfo=timezone.utc)


def fixture(data_count=4):
    report, _ = inputs(data_count, NOW)
    report['disks']['devices'].pop(1)
    disks = report['disks']['devices']
    return report, {'storage_mode': 'direct', 'os_wwns': [disks[0]['wwn']],
        'data_wwns': [d['wwn'] for d in disks[1:]],
        'image': {'id': '53000000-0000-4000-8000-000000000001', 'sha512': 'a' * 128,
                  'architecture': 'x86_64', 'virtual_size_bytes': 10 * 1024**3},
        'vif_uuid': '54000000-0000-4000-8000-000000000001', 'config_drive_sha256': 'b' * 64, 'now': NOW}


class DirectDeployTests(unittest.TestCase):
    def test_one_os_zero_four_and_many_data_never_creates_raid_or_erases(self):
        for count in (0, 4, 128):
            report, args = fixture(count)
            plan = prepare_direct(report, **args)
            verify_direct(plan, NOW)
            self.assertEqual('not-required', plan['raid_stage'])
            self.assertEqual([], plan['raid_commands'])
            self.assertEqual([], plan['erase_commands'])
            self.assertFalse(plan['execution_authorized'])
            self.assertEqual(count, len(plan['members']['data']))
            self.assertEqual(args['os_wwns'][0], plan['root_device']['wwn'])

    def test_raid_request_never_falls_back_to_direct(self):
        report, args = fixture()
        for mode in ('raid1', None, 'none'):
            with self.assertRaisesRegex(Blocked, 'NO_RAID_FALLBACK'):
                prepare_direct(report, **{**args, 'storage_mode': mode})

    def test_explicit_roles_no_extra_missing_or_overlapping_disks(self):
        report, args = fixture()
        for change in ({'os_wwns': []}, {'os_wwns': args['os_wwns'] * 2},
                       {'data_wwns': []}, {'data_wwns': args['data_wwns'] + args['os_wwns']}):
            with self.assertRaises(Blocked):
                prepare_direct(report, **{**args, **change})

    def test_same_size_model_order_or_path_never_retargets_os(self):
        report, args = fixture()
        for disk in report['disks']['devices']:
            disk.update(model='IDENTICAL', size_bytes=2 * 10**12, path='/dev/renamed')
        report['disks']['devices'].reverse()
        plan = prepare_direct(report, **args)
        self.assertEqual(args['os_wwns'][0], plan['root_device']['wwn'])

    def test_stale_architecture_partial_disk_or_image_too_large_blocks(self):
        for mutate in (lambda r, a: a.update(now=NOW + timedelta(minutes=31)),
                       lambda r, a: r['cpu'].update(architecture='aarch64'),
                       lambda r, a: r['coverage'].update(disks='partial'),
                       lambda r, a: r.update(cpu=None),
                       lambda r, a: a['image'].update(virtual_size_bytes=2 * 10**12),
                       lambda r, a: r['disks']['devices'][0].update(wwn='<in> anything')):
            report, args = fixture()
            mutate(report, args)
            with self.assertRaises(Blocked):
                prepare_direct(report, **args)

    def test_plan_tamper_or_expiry_rejected(self):
        report, args = fixture()
        plan = prepare_direct(report, **args)
        with self.assertRaises(Blocked):
            verify_direct(plan, NOW + timedelta(minutes=31))
        for change in ({'raid_commands': ['create']}, {'data_format_authorized': True},
                       {'execution_authorized': True}, {'instance_info': {}}, {'raid_stage': 'failed'},
                       {'operator_approval': True}):
            changed = {**deepcopy(plan), **change}
            changed['plan_sha256'] = digest({k: v for k, v in changed.items() if k != 'plan_sha256'})
            with self.assertRaises(Blocked):
                verify_direct(changed, NOW)


if __name__ == '__main__':
    unittest.main()
