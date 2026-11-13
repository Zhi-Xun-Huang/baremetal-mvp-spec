from copy import deepcopy
import unittest
from aidc_storage.core import Blocked
from aidc_storage.teardown import plan_teardown


VG = 'AAAAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAAAA'


def fixture():
    def row(name, kind, device, parents=None, holders=None):
        return {'kname': name, 'path': '/dev/' + name, 'kind': kind, 'majmin': device,
                'parents': parents or [], 'holders': holders or [], 'mountpoints': []}
    rows = [row('nvme0n1', 'disk', '259:0'), row('nvme0n1p3', 'part', '259:3', ['nvme0n1'], ['dm-0']),
            row('nvme1n1', 'disk', '259:4'), row('dm-0', 'lvm', '253:0', ['nvme0n1p3'])]
    rows[-1].update(vg_uuid=VG, dm={'name': 'ubuntu--vg-ubuntu--lv',
        'uuid': 'LVM-' + VG.replace('-', '') + 'B' * 32, 'open_count': 0,
        'targets': ['linear'], 'table_deps': ['259:3']})
    return {'devices': rows, 'swap_active': False, 'open_devices': [],
            'active_workloads': [], 'imported_pools': [], 'vgs': [
                {'uuid': VG, 'pv_paths': ['/dev/nvme0n1p3'], 'pv_count': 1,
                 'missing_count': 0, 'shared': False, 'foreign': False}]}


class TeardownTests(unittest.TestCase):
    def test_exact_unmounted_linear_lvm_deactivation_only(self):
        snapshot = fixture()
        original = deepcopy(snapshot)
        plan = plan_teardown(snapshot, ['/dev/nvme0n1', '/dev/nvme1n1'])
        self.assertEqual(snapshot, original)
        self.assertEqual(1, len(plan['actions']))
        self.assertEqual('deactivate-linear-lvm', plan['actions'][0]['operation'])
        self.assertFalse(plan['metadata_deleted'])
        self.assertFalse(plan['force'])

    def test_raw_disk_content_does_not_need_filesystem_parser(self):
        snapshot = fixture()
        snapshot['devices'] = snapshot['devices'][:1] + snapshot['devices'][2:3]
        for fs in ('ceph_bluestore', 'zfs_member', 'apfs', 'LVM2_member', 'UNKNOWN', None):
            snapshot['devices'][0]['fstype'] = fs
            self.assertEqual([], plan_teardown(snapshot, ['/dev/nvme0n1', '/dev/nvme1n1'])['actions'])

    def test_active_mount_swap_open_workload_pool_rejected(self):
        mutations = [lambda s: s.update(swap_active=True),
                     lambda s: s.update(active_workloads=['ceph-osd']),
                     lambda s: s.update(imported_pools=['pool0']),
                     lambda s: s.update(open_devices=['253:0']),
                     lambda s: s['devices'][-1].update(mountpoints=['/data']),
                     lambda s: s['devices'][-1]['dm'].update(open_count=1)]
        for mutate in mutations:
            snapshot = fixture()
            mutate(snapshot)
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1', '/dev/nvme1n1'])

    def test_cross_scope_dependency_and_pv_rejected(self):
        snapshot = fixture()
        snapshot['devices'][-1]['parents'].append('nvme1n1')
        with self.assertRaisesRegex(Blocked, 'CROSS_SCOPE'):
            plan_teardown(snapshot, ['/dev/nvme0n1'])
        snapshot = fixture()
        snapshot['vgs'][0]['pv_paths'] = ['/dev/unselected-pv']
        with self.assertRaisesRegex(Blocked, 'PV_OUTSIDE'):
            plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_missing_pv_counts_shared_foreign_and_unknown_metadata_rejected(self):
        for change in ({'missing_count': 1}, {'pv_count': 2}, {'shared': True},
                       {'foreign': True}, {'pv_paths': []}, {'pv_count': True}):
            snapshot = fixture()
            snapshot['vgs'][0].update(change)
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_unknown_crypt_thin_raid_multipath_not_torn_down(self):
        for kind, target in [('crypt', 'crypt'), ('mpath', 'multipath'), ('raid1', 'raid'),
                             ('lvm', 'thin'), ('lvm', 'snapshot'), ('lvm', 'striped')]:
            snapshot = fixture()
            snapshot['devices'][-1]['kind'] = kind
            snapshot['devices'][-1]['dm']['targets'] = [target]
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_holder_graph_and_dm_table_mismatch_rejected(self):
        for mutate in [lambda s: s['devices'][1].update(holders=['md127']),
                       lambda s: s['devices'][1].update(holders=[]),
                       lambda s: s['devices'][-1]['dm'].update(table_deps=['8:99']),
                       lambda s: s['devices'][-1]['dm'].update(uuid='CRYPT-NOT-LVM'),
                       lambda s: s['devices'][-1]['dm'].update(name='--force')]:
            snapshot = fixture()
            mutate(snapshot)
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_missing_and_cyclic_dependencies_rejected(self):
        for parents in (['missing'], ['dm-0']):
            snapshot = fixture()
            snapshot['devices'][-1]['parents'] = parents
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_duplicate_targets_and_graph_nodes_rejected(self):
        snapshot = fixture()
        with self.assertRaises(Blocked):
            plan_teardown(snapshot, ['/dev/nvme0n1'] * 2)
        snapshot['devices'].append(deepcopy(snapshot['devices'][0]))
        with self.assertRaises(Blocked):
            plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_orphan_partition_or_map_cannot_hide_live_subtree(self):
        for index in (1, 3):
            snapshot = fixture()
            snapshot['devices'][index]['parents'] = []
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1', '/dev/nvme1n1'])

    def test_malformed_mount_device_number_and_paths_rejected(self):
        mutations = [lambda s: s['devices'][3].update(mountpoints=[None]),
                     lambda s: s['devices'][3].update(mountpoints=['']),
                     lambda s: s.update(open_devices=['/dev/dm-0']),
                     lambda s: s.update(open_devices=[None]),
                     lambda s: s['devices'][1].update(majmin=None),
                     lambda s: s['devices'][1].pop('path'),
                     lambda s: s['devices'][1].update(path=''),
                     lambda s: s['vgs'][0].update(pv_paths=[None])]
        for mutate in mutations:
            snapshot = fixture()
            mutate(snapshot)
            with self.assertRaises(Blocked):
                plan_teardown(snapshot, ['/dev/nvme0n1', '/dev/nvme1n1'])
        with self.assertRaises(Blocked):
            plan_teardown(fixture(), [''])

    def test_multiple_linear_segments_allowed_without_other_targets(self):
        snapshot = fixture()
        snapshot['devices'][-1]['dm']['targets'] = ['linear', 'linear']
        self.assertEqual(1, len(plan_teardown(snapshot, ['/dev/nvme0n1'])['actions']))


if __name__ == '__main__':
    unittest.main()
