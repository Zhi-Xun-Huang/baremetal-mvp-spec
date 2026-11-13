"""Synthetic observations only: no process, device, or hardware access."""
import unittest
from aidc_storage.core import Blocked
from aidc_storage.process_policy import classify_process
from aidc_storage.teardown import plan_teardown


class ProcessPolicyTests(unittest.TestCase):
    def test_idle_multipath_daemon_is_observation_not_workload(self):
        value = classify_process('multipathd', [], [])
        self.assertEqual([], value['active_workloads'])
        self.assertEqual([], value['open_devices'])
        self.assertEqual(['MULTIPATH_DAEMON_OBSERVED'], value['reason_codes'])

    def test_daemon_never_exempts_actual_handles_or_mounts(self):
        for name in ('multipathd', 'other'):
            self.assertEqual(['259:1'], classify_process(name, ['259:1'], [])['open_devices'])
            self.assertEqual(['253:0'], classify_process(name, [], ['253:0'])['open_devices'])
            self.assertIn('nvme-controller-open', classify_process(name, [], [], True)['active_workloads'])

    def test_incomplete_scan_blocks_even_idle_daemon(self):
        self.assertIn('process-usage-unknown', classify_process('multipathd', [], [], scan_error=True)['active_workloads'])

    def test_other_services_still_conservative(self):
        for name in ('ceph-osd', 'tgt', 'tgtd', 'spdk_tgt', 'zpool'):
            self.assertIn(name, classify_process(name, [], [])['active_workloads'])

    def test_malformed_inputs_not_interpreted_as_safe(self):
        for name, mounts, blocks, flags in [('', [], [], {}), ('x', ['unknown'], [], {}),
                ('x', [], [None], {}), ('x', None, [], {}), ('x', [], [], {'scan_error': 1})]:
            with self.assertRaises(Blocked):
                classify_process(name, mounts, blocks, **flags)

    def test_pure_join_preserves_both_safety_gates(self):
        row = {'kname': 'sda', 'path': '/dev/sda', 'kind': 'disk', 'majmin': '8:0',
               'parents': [], 'holders': [], 'mountpoints': []}
        base = {'devices': [row], 'swap_active': False, 'imported_pools': [], 'vgs': []}
        self.assertEqual([], plan_teardown({**base, **classify_process('multipathd', [], [])}, ['/dev/sda'])['actions'])
        for decision, reason in [(classify_process('multipathd', ['8:0'], []), 'DEVICE_OPEN_BY_PROCESS'),
                                 (classify_process('multipathd', [], ['8:0']), 'DEVICE_OPEN_BY_PROCESS'),
                                 (classify_process('multipathd', [], [], scan_error=True), 'ACTIVE_STORAGE_WORKLOAD')]:
            with self.assertRaisesRegex(Blocked, reason):
                plan_teardown({**base, **decision}, ['/dev/sda'])

    def test_combined_flags_dedupe_and_conservative_evidence(self):
        value = classify_process('ceph-osd', ['8:0'], ['8:0'], True, True)
        self.assertEqual(['8:0'], value['open_devices'])
        self.assertEqual(['ceph-osd', 'nvme-controller-open', 'process-usage-unknown'], value['active_workloads'])
        self.assertIn('MOUNTED_BLOCK_DEVICE', value['reason_codes'])
        self.assertIn('OPEN_BLOCK_HANDLE', value['reason_codes'])

    def test_bounds_and_canonical_device_numbers(self):
        classify_process('x' * 64, ['0:0'] * 4096, [])
        for name, mounts in [('x' * 65, []), ('x', ['0:0'] * 4097),
                             ('x', ['259:01']), ('x', ['00:1']), ('x', ['-1:0'])]:
            with self.assertRaises(Blocked):
                classify_process(name, mounts, [])


if __name__ == '__main__':
    unittest.main()
