from copy import deepcopy
from datetime import datetime, timedelta, timezone
import unittest
from aidc_storage.core import IDENTITY, Blocked, digest, stamp
from aidc_storage.demo import inputs
from aidc_storage.direct_deploy import verify_inventory_binding
from aidc_storage.os_deploy import prepare_os_deploy, verify_os_deploy

NOW = datetime(2030, 1, 2, 3, 4, 5, tzinfo=timezone.utc)


def raid_fixture():
    report, _ = inputs(4, NOW)
    disks = report['disks']['devices']
    os_members = sorted([{k: d[k] for k in IDENTITY} for d in disks[:2]], key=lambda d: d['wwn'])
    config = {'logical_disks': [{'controller': 'software', 'raid_level': '1', 'size_gb': 'MAX',
        'physical_disks': [{k: d[k] for k in ('wwn', 'serial')} for d in os_members]}]}
    observation = {'node_uuid': report['node_uuid'], 'captured_at': stamp(NOW),
        'md_uuid': '11111111:22222222:33333333:44444444', 'root_device': {'name': '/dev/md0'},
        'level': '1', 'active_members': 2, 'degraded': False, 'sync_completed': True,
        'volume_size_bytes': 998000000000, 'os_members': os_members,
        'raid_config': {**config, 'last_updated': '2030-01-02 03:04:05'}, 'target_raid_config': config}
    return report, {'storage_mode': 'raid1', 'os_wwns': [d['wwn'] for d in disks[:2]],
        'data_wwns': [d['wwn'] for d in disks[2:]],
        'image': {'id': '53000000-0000-4000-8000-000000000001', 'sha512': 'a' * 128,
                  'architecture': 'x86_64', 'virtual_size_bytes': 10 * 1024**3},
        'vif_uuid': '54000000-0000-4000-8000-000000000001', 'config_drive_sha256': 'b' * 64,
        'image_rootfs_uuid': '55000000-0000-4000-8000-000000000001', 'raid_observation': observation, 'now': NOW}


class OSTargetTests(unittest.TestCase):
    def test_raid1_target_preserves_prebuild_order_and_never_rebuilds(self):
        report, args = raid_fixture()
        plan = prepare_os_deploy(report, **args)
        verify_os_deploy(plan, NOW)
        verify_inventory_binding(plan, report, NOW)
        self.assertEqual({'name': '/dev/md0'}, plan['root_device'])
        self.assertEqual('already-verified', plan['raid_stage'])
        self.assertEqual(args['image_rootfs_uuid'], plan['instance_info']['image_rootfs_uuid'])
        self.assertEqual([], plan['raid_commands'])
        self.assertEqual([], plan['erase_commands'])

    def test_missing_failed_degraded_unsynced_raid_never_falls_back(self):
        for change in (None, {'degraded': True}, {'sync_completed': False}, {'active_members': 1},
                       {'root_device': {'name': '/dev/nvme0n1'}}, {'os_members': []}, {'raid_config': {}}):
            report, args = raid_fixture()
            args['raid_observation'] = None if change is None else {**args['raid_observation'], **change}
            with self.assertRaises(Blocked):
                prepare_os_deploy(report, **args)

    def test_raid_missing_os_member_and_oversized_image_block(self):
        report, args = raid_fixture()
        with self.assertRaises(Blocked):
            prepare_os_deploy(report, **{**args, 'os_wwns': args['os_wwns'][:1]})
        args['image']['virtual_size_bytes'] = 998000000000
        with self.assertRaisesRegex(Blocked, 'FIT_RAID'):
            prepare_os_deploy(report, **args)

    def test_unknown_fields_and_stale_raid_observation_block(self):
        report, args = raid_fixture()
        plan = prepare_os_deploy(report, **args)
        plan['operator_approval'] = True
        plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
        with self.assertRaises(Blocked):
            verify_os_deploy(plan, NOW)
        args['raid_observation']['captured_at'] = stamp(NOW - timedelta(minutes=31))
        with self.assertRaises(Blocked):
            prepare_os_deploy(report, **args)

    def test_fresh_inventory_disk_set_and_same_run_digest_checked(self):
        report, args = raid_fixture()
        plan = prepare_os_deploy(report, **args)
        for mutation in (lambda r: r['disks']['devices'].pop(),
                         lambda r: r['disks']['devices'][0].update(serial='REPLACED'),
                         lambda r: r.update(errors=['changed'])):
            changed = deepcopy(report)
            mutation(changed)
            with self.assertRaises(Blocked):
                verify_inventory_binding(plan, changed, NOW)

    def test_member_array_order_does_not_retarget_or_rewrite_api_metadata(self):
        report, args = raid_fixture()
        observation = args['raid_observation']
        observation['os_members'].reverse()
        observation['target_raid_config']['logical_disks'][0]['physical_disks'].reverse()
        observation['raid_config']['logical_disks'][0]['physical_disks'] = deepcopy(
            observation['target_raid_config']['logical_disks'][0]['physical_disks'])
        before = deepcopy(observation)
        plan = prepare_os_deploy(report, **args)
        self.assertEqual(before, observation)
        self.assertEqual(before, plan['raid_observation'])
        self.assertEqual({'name': '/dev/md0'}, plan['root_device'])

    def test_mode_selection_and_cross_mode_inputs_never_fallback(self):
        report, args = raid_fixture()
        for mode in (None, 'erase-only', 'os-reinstall'):
            with self.assertRaisesRegex(Blocked, 'EXPLICIT_TARGET_MODE'):
                prepare_os_deploy(report, **{**args, 'storage_mode': mode})
        with self.assertRaisesRegex(Blocked, 'DIRECT_HAS_RAID_INPUT'):
            prepare_os_deploy(report, **{**args, 'storage_mode': 'direct'})

    def test_raid_plan_expiry_and_resigned_derived_field_mutations(self):
        report, args = raid_fixture()
        plan = prepare_os_deploy(report, **args)
        with self.assertRaises(Blocked):
            verify_os_deploy(plan, NOW + timedelta(minutes=31))
        for change in ({'root_device': {'name': '/dev/md1'}}, {'raid_commands': ['create']},
                       {'execution_authorized': True}):
            changed = {**deepcopy(plan), **change}
            changed['plan_sha256'] = digest({k: v for k, v in changed.items() if k != 'plan_sha256'})
            with self.assertRaises(Blocked):
                verify_os_deploy(changed, NOW)

    def test_new_inventory_run_acceptance_and_replacement_detection(self):
        report, args = raid_fixture()
        plan = prepare_os_deploy(report, **args)
        changed = deepcopy(report)
        changed['run_id'] = '52000000-0000-4000-8000-000000000002'
        changed['captured_at'] = stamp(NOW + timedelta(seconds=1))
        verify_inventory_binding(plan, changed, NOW + timedelta(seconds=1))
        changed['disks']['devices'][0]['serial'] = 'REPLACED'
        with self.assertRaisesRegex(Blocked, 'DISK_IDENTITY_OR_SET_CHANGED'):
            verify_inventory_binding(plan, changed, NOW + timedelta(seconds=1))

    def test_raid_observation_shape_boolean_uuid_and_rootfs_gates(self):
        for mutation in ({'extra': True}, {'active_members': True}, {'active_members': 2.0},
                         {'volume_size_bytes': 0}, {'md_uuid': 'unknown'}):
            report, args = raid_fixture()
            args['raid_observation'].update(mutation)
            with self.assertRaises(Blocked):
                prepare_os_deploy(report, **args)
        report, args = raid_fixture()
        args['image_rootfs_uuid'] = None
        with self.assertRaises(Blocked):
            prepare_os_deploy(report, **args)


if __name__ == '__main__':
    unittest.main()
