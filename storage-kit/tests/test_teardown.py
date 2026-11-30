from copy import deepcopy
import unittest
from aidc_storage.core import Blocked
from aidc_storage.teardown import is_supported_lvm_uuid, parse_lvm_dm_table, plan_teardown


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
    def cinder_pool(self):
        snapshot = fixture()
        disk, _, _, template = snapshot['devices']
        disks = [dict(disk, kname=f'nvme{i}n1', path=f'/dev/nvme{i}n1', majmin=f'259:{i}',
                      holders=[]) for i in range(4)]
        paths = [d['path'] for d in disks]
        rows = disks.copy()
        layout = [('linear', 'tmeta', disks[:1]), ('striped', 'tdata', disks),
                  ('thin-pool', 'tpool', [4, 5]), ('linear', 'pool', [6]),
                  ('thin', '', [6]), ('thin', '', [6])]
        for i, (target, suffix, parents) in enumerate(layout):
            parents = [rows[p] if isinstance(p, int) else p for p in parents]
            name = f'dm-{i}'
            for parent in parents:
                parent['holders'].append(name)
            dm = dict(template['dm'], name=f'cinder--volumes-lv{i}', targets=[target],
                      uuid='LVM-' + VG.replace('-', '') + str(i)*32 + ('-'+suffix if suffix else ''),
                      table_deps=[p['majmin'] for p in parents])
            rows.append(dict(template, dm=dm, kname=name, path='/dev/'+name, majmin=f'253:{i}',
                             parents=[p['kname'] for p in parents], holders=[]))
        snapshot['devices'] = rows
        snapshot['vgs'][0].update(pv_paths=paths, pv_count=4)
        for row, count in zip(rows[4:], (1, 1, 3, 0, 0, 0)):
            row['dm']['open_count'] = count
        return snapshot, paths

    def test_cinder_pool(self):
        snapshot, paths = self.cinder_pool()
        order = [a['kname'] for a in plan_teardown(snapshot, paths)['actions']]
        self.assertEqual(order, ['dm-3','dm-4','dm-5','dm-2','dm-0','dm-1'])
        with self.assertRaises(Blocked):
            plan_teardown(snapshot, paths[:-1])
        for key, value in [('mountpoints', ['/data']), ('open_count', 1)]:
            bad = deepcopy(snapshot)
            leaf = bad['devices'][-1]
            (leaf['dm'] if key == 'open_count' else leaf)[key] = value
            with self.assertRaises(Blocked):
                plan_teardown(bad, paths)

    def test_replan_after_each_deactivation(self):
        snapshot, paths = self.cinder_pool()
        rows = {r['kname']: r for r in snapshot['devices']}
        remaining = plan_teardown(snapshot, paths)['actions']
        while remaining:
            leaf = rows[remaining[0]['kname']]
            self.assertEqual(leaf['holders'], [])
            snapshot['devices'].remove(leaf)
            for name in leaf['parents']:
                parent = rows[name]
                parent['holders'].remove(leaf['kname'])
                if parent['kind'] == 'lvm':
                    parent['dm']['open_count'] -= 1
            remaining = remaining[1:]
            self.assertEqual(plan_teardown(snapshot, paths)['actions'], remaining)

    def test_unexplained_or_inconsistent_open_counts(self):
        for name, count in [('dm-2', 4), ('dm-0', 0), ('dm-4', 1), ('dm-0', True), ('dm-5', None)]:
            with self.subTest(name=name, count=count):
                snapshot, paths = self.cinder_pool()
                dm = next(r['dm'] for r in snapshot['devices'] if r['kname'] == name)
                if count is None:
                    del dm['open_count']
                else:
                    dm['open_count'] = count
                with self.assertRaisesRegex(Blocked, 'DM_OPEN_OR_UNKNOWN'):
                    plan_teardown(snapshot, paths)
        snapshot = fixture()
        snapshot['devices'][-1]['dm']['open_count'] = 1
        with self.assertRaisesRegex(Blocked, 'DM_OPEN_OR_UNKNOWN'):
            plan_teardown(snapshot, ['/dev/nvme0n1'])

    def test_dm_table(self):
        rows = {'8:0':dict(kind='disk',size_bytes=4096), '8:1':dict(kind='disk',size_bytes=4096),
                '253:0':dict(kind='lvm'), '253:1':dict(kind='lvm')}
        for table, deps in [('linear 8:0 0',['8:0']), ('striped 2 4 8:0 4 8:1 4',['8:0','8:1']),
                            ('thin-pool 253:1 253:0 128 0',['253:0','253:1']),
                            ('thin 253:0 12 8:1',['253:0','8:1'])]:
            self.assertEqual(parse_lvm_dm_table(['0 8 '+table],4096,rows),
                             dict(targets=[table.split()[0]],table_deps=deps))
        for table in ['linear 8:0 1','striped 2 4 8:0 5 8:1 0','thin 8:0 1',
                      'thin-pool 253:1 8:0 128','thin 253:0 bad','thin 253:0 2 8:9',
                      'thin-pool 253:0 253:0 128','striped 3 1 8:1 0','linear 8:0',
                      'crypt x','snapshot x','raid x','cache x']:
            with self.subTest(table=table), self.assertRaises(Blocked):
                parse_lvm_dm_table(['0 8 '+table],4096,rows)
        for line, reason in [('1 8 linear 8:0 0','HOLE_OR_OVERLAP'),('0 7 linear 8:0 0','SIZE_MISMATCH')]:
            with self.assertRaisesRegex(Blocked,reason):
                parse_lvm_dm_table([line],4096,rows)
        for suffix in ['-real','-cow','-thin','-tmeta-extra']:
            self.assertFalse(is_supported_lvm_uuid('LVM-'+'a'*64+suffix))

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
                             ('lvm', 'cache'), ('lvm', 'snapshot'), ('lvm', 'raid')]:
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
