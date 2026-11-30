from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import uuid

from aidc_storage.core import (Blocked, ansible_handoff, compile_plan, digest,
                               os_raid_config, simulate, stamp, verify_current)
from aidc_storage.demo import inputs, erase_inputs
from aidc_storage.core import sata_model_matches


class SataModelTests(unittest.TestCase):
    def test_identify_and_inventory(self):
        model = 'EXSE4A0960GBRM2-00-DST061'
        for a,b in [(model, model[:16]), (model, model), ('  short  ', 'short'),
                    ('123456789012345 more', '123456789012345')]:
            self.assertTrue(sata_model_matches(a,b))
        for a,b in [(model,model[:8]), (model,model[:15]+'X'), ('short','sho'),
                    ('',' '), (None,model), (model,True), (42,42)]:
            self.assertFalse(sata_model_matches(a,b))

NOW = datetime(2030, 1, 2, 3, 4, 5, tzinfo=timezone.utc)


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.report, self.profile = inputs(now=NOW)

    def plan(self, mode='full-recycle', bindings=None):
        return compile_plan(self.report, self.profile, mode, bindings, NOW)

    def test_full_recycle_erases_all(self):
        plan = self.plan()
        self.assertEqual(6, sum(d['erase_selected'] for r in plan['members'].values() for d in r))
        self.assertFalse(plan['executable'])
        self.assertFalse(plan['qualified'])

    def test_os_only_preserves_data(self):
        plan = self.plan('os-reinstall')
        self.assertTrue(all(d['erase_selected'] for d in plan['members']['os']))
        self.assertTrue(all(not d['erase_selected'] and d['erase_method'] is None
                            for d in plan['members']['data']))
        handoff = ansible_handoff(plan)
        self.assertEqual('validate-existing-only', handoff['action'])
        self.assertTrue(handoff['preserve_existing_data'])
        self.assertFalse(handoff['format_authorized'])

    def test_os_config_excludes_data(self):
        plan = self.plan()
        disks = os_raid_config(plan)['logical_disks']
        self.assertEqual(1, len(disks))
        self.assertEqual('1', disks[0]['raid_level'])
        self.assertEqual({d['wwn'] for d in plan['members']['os']},
                         {d['wwn'] for d in disks[0]['physical_disks']})

    def test_two_disk_os_only_supported(self):
        report, profile = inputs(0, NOW)
        plan = compile_plan(report, profile, 'full-recycle', now=NOW)
        self.assertEqual([], plan['members']['data'])
        self.assertEqual('none', ansible_handoff(plan)['raid_level'])

    def test_large_disk_count(self):
        report, profile = inputs(126, NOW)
        self.assertEqual(126, len(compile_plan(report, profile, 'full-recycle', now=NOW)['members']['data']))

    def test_shared_profile_different_nodes(self):
        first = self.plan()
        self.report['node_uuid'] = str(uuid.uuid4())
        for disk in self.report['disks']['devices']:
            disk['wwn'] += '-other'
            disk['serial'] += '-other'
        second = self.plan()
        self.assertEqual(first['profile_sha256'], second['profile_sha256'])
        self.assertNotEqual(first['plan_sha256'], second['plan_sha256'])
        self.assertEqual('51000000-0000-4000-8000-000000000001', first['node_uuid'])
        self.assertEqual(self.report['node_uuid'], second['node_uuid'])
        self.assertNotEqual(first['members'], second['members'])

    def test_path_and_order_changes_do_not_select_roles(self):
        plan = self.plan()
        self.report['disks']['devices'].reverse()
        for disk in self.report['disks']['devices']:
            disk['path'] = '/dev/renamed'
        verify_current(plan, self.report, self.profile, NOW)

    def test_explicit_bindings_resolve_identical_models(self):
        for disk in self.report['disks']['devices']:
            disk['model'] = 'SYNTHETIC-IDENTICAL'
        for spec in self.profile['roles'].values():
            spec['selector'] = {'model': 'SYNTHETIC-IDENTICAL'}
        with self.assertRaisesRegex(Blocked, 'ambiguous'):
            self.plan()
        disks = self.report['disks']['devices']
        plan = self.plan(bindings={'os': [d['wwn'] for d in disks[:2]],
                                  'data': [d['wwn'] for d in disks[2:]]})
        self.assertEqual(2, len(plan['members']['os']))

    def test_duplicate_binding(self):
        disks = self.report['disks']['devices']
        with self.assertRaises(Blocked):
            self.plan(bindings={'os': [disks[0]['wwn']] * 2,
                                'data': [d['wwn'] for d in disks[2:]]})

    def test_missing_binding(self):
        with self.assertRaises(Blocked):
            self.plan(bindings={'os': [], 'data': []})

    def test_extra_disk(self):
        disk = deepcopy(self.report['disks']['devices'][0])
        disk.update(wwn='extra', serial='extra')
        self.report['disks']['devices'].append(disk)
        with self.assertRaisesRegex(Blocked, 'count'):
            self.plan()

    def test_missing_disk(self):
        self.report['disks']['devices'].pop()
        with self.assertRaises(Blocked):
            self.plan()

    def test_duplicate_wwn(self):
        self.report['disks']['devices'][1]['wwn'] = self.report['disks']['devices'][0]['wwn']
        with self.assertRaisesRegex(Blocked, 'Duplicate'):
            self.plan()

    def test_duplicate_serial(self):
        self.report['disks']['devices'][1]['serial'] = self.report['disks']['devices'][0]['serial']
        with self.assertRaisesRegex(Blocked, 'Duplicate'):
            self.plan()

    def test_missing_identity(self):
        for field in ('wwn', 'serial', 'model', 'transport'):
            with self.subTest(field=field):
                report = deepcopy(self.report)
                report['disks']['devices'][0][field] = ''
                with self.assertRaises(Blocked):
                    compile_plan(report, self.profile, 'full-recycle', now=NOW)

    def test_unsafe_disks(self):
        for field, value in [('read_only', True), ('removable', True), ('status', 'partial'),
                             ('size_bytes', 0), ('size_bytes', True)]:
            with self.subTest(field=field):
                report = deepcopy(self.report)
                report['disks']['devices'][0][field] = value
                with self.assertRaises(Blocked):
                    compile_plan(report, self.profile, 'full-recycle', now=NOW)

    def test_partial_disk_coverage(self):
        self.report['coverage']['disks'] = 'partial'
        with self.assertRaises(Blocked):
            self.plan()

    def test_partial_gpu_does_not_block_storage(self):
        self.report['coverage']['gpus'] = 'partial'
        self.plan()

    def test_unknown_capability(self):
        self.report['disks']['devices'][0]['erase_capabilities']['methods']['nvme_sanitize_block_erase'] = 'unknown'
        with self.assertRaisesRegex(Blocked, 'supported method'):
            self.plan()

    def test_no_silent_method_fallback(self):
        disk = self.report['disks']['devices'][0]
        disk['erase_capabilities']['methods']['nvme_sanitize_block_erase'] = 'unsupported'
        with self.assertRaises(Blocked):
            self.plan()
        self.profile['roles']['os']['erase_methods'].append('nvme_format_user_data_erase')
        self.assertEqual('nvme_format_user_data_erase', self.plan()['members']['os'][0]['erase_method'])

    def test_preserved_data_does_not_require_erase_capability(self):
        for disk in self.report['disks']['devices'][2:]:
            disk['erase_capabilities'] = {'status': 'unavailable'}
        self.plan('os-reinstall')
        with self.assertRaises(Blocked):
            self.plan()

    def test_unsupported_transport(self):
        self.report['disks']['devices'][0]['transport'] = 'sas'
        with self.assertRaises(Blocked):
            self.plan()

    def test_sata_method_is_explicit(self):
        for disk in self.report['disks']['devices'][:2]:
            disk['transport'] = 'sata'
            disk['erase_capabilities']['methods']['ata_sanitize_block_erase'] = 'supported'
        self.profile['roles']['os'].update(selector={'transport': 'sata'},
                                          erase_methods=['ata_sanitize_block_erase'])
        self.assertEqual('ata_sanitize_block_erase', self.plan()['members']['os'][0]['erase_method'])

    def test_inventory_freshness(self):
        for offset in (-1801, 61):
            with self.subTest(offset=offset):
                self.report['captured_at'] = stamp(NOW + timedelta(seconds=offset))
                with self.assertRaises(Blocked):
                    self.plan()

    def test_naive_timestamp(self):
        self.report['captured_at'] = '2030-01-02T03:04:05'
        with self.assertRaises(Blocked):
            self.plan()

    def test_plan_expires_at_inventory_deadline(self):
        self.report['captured_at'] = stamp(NOW - timedelta(minutes=25))
        plan = self.plan()
        self.assertEqual(stamp(NOW + timedelta(minutes=5)), plan['expires_at'])
        with self.assertRaisesRegex(Blocked, 'expired'):
            verify_current(plan, self.report, self.profile, NOW + timedelta(minutes=5))

    def test_plan_tamper(self):
        plan = self.plan()
        plan['mode'] = 'os-reinstall'
        with self.assertRaisesRegex(Blocked, 'hash'):
            verify_current(plan, self.report, self.profile, NOW)

    def test_candidate_flags_cannot_be_enabled(self):
        plan = self.plan()
        plan['executable'] = True
        plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
        with self.assertRaisesRegex(Blocked, 'flags'):
            verify_current(plan, self.report, self.profile, NOW)

    def test_extended_freshness_window_rejected(self):
        plan = self.plan()
        plan['expires_at'] = stamp(NOW + timedelta(hours=1))
        plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
        with self.assertRaisesRegex(Blocked, 'extended'):
            verify_current(plan, self.report, self.profile, NOW)

    def test_malformed_inventory_containers(self):
        mutations = [('coverage', []), ('coverage', 'complete'), ('disks', []), ('disks', None)]
        for key, value in mutations:
            with self.subTest(key=key, value=value):
                report = deepcopy(self.report)
                report[key] = value
                with self.assertRaises(Blocked):
                    compile_plan(report, self.profile, 'full-recycle', now=NOW)

    def test_malformed_erase_containers(self):
        for value in ([], None, {'status': 'complete', 'methods': []},
                      {'status': 'complete', 'methods': None}):
            with self.subTest(value=value):
                report = deepcopy(self.report)
                report['disks']['devices'][0]['erase_capabilities'] = value
                with self.assertRaises(Blocked):
                    compile_plan(report, self.profile, 'full-recycle', now=NOW)

    def test_size_selectors_and_inverted_bounds(self):
        self.profile['roles']['os']['selector'] = {'max_size_bytes': 2 * 10**12}
        self.profile['roles']['data']['selector'] = {'min_size_bytes': 3 * 10**12}
        self.plan()
        self.profile['roles']['os']['selector'] = {'min_size_bytes': 3, 'max_size_bytes': 2}
        with self.assertRaisesRegex(Blocked, 'Inverted'):
            self.plan()

    def test_handoff_guards_in_both_modes(self):
        for mode in ('full-recycle', 'os-reinstall'):
            with self.subTest(mode=mode):
                plan = self.plan(mode)
                handoff = ansible_handoff(plan)
                self.assertEqual(plan['members']['data'], handoff['members'])
                self.assertEqual(plan['members']['os'], handoff['forbidden_os_members'])
                self.assertFalse(handoff['executable'])
                self.assertFalse(handoff['recreate_existing_array'])
                self.assertFalse(handoff['format_authorized'])
                self.assertEqual(mode == 'os-reinstall', handoff['preserve_existing_data'])
                self.assertIn('exclude-all-os-member-descendants', handoff['prerequisites'])
                self.assertIn('separate-destructive-approval', handoff['prerequisites'])

    def test_forbidden_operations(self):
        for mode in ('full-recycle', 'os-reinstall'):
            with self.subTest(mode=mode):
                plan = self.plan(mode)
                self.assertIn('global-raid-delete', plan['forbidden_operations'])
                self.assertIn('global-metadata-wipe', plan['forbidden_operations'])
                if mode == 'os-reinstall':
                    self.assertIn('data-erase', plan['forbidden_operations'])
                    self.assertIn('data-format', plan['forbidden_operations'])
                self.assertEqual({'logical_disks'}, set(os_raid_config(plan)))
                plan['forbidden_operations'] = []
                plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
                with self.assertRaisesRegex(Blocked, 'drift'):
                    verify_current(plan, self.report, self.profile, NOW)

    def test_profile_drift(self):
        plan = self.plan()
        self.profile['version'] += 1
        with self.assertRaisesRegex(Blocked, 'Profile drift'):
            verify_current(plan, self.report, self.profile, NOW)

    def test_wrong_node(self):
        plan = self.plan()
        self.report['node_uuid'] = str(uuid.uuid4())
        with self.assertRaisesRegex(Blocked, 'Node mismatch'):
            verify_current(plan, self.report, self.profile, NOW)

    def test_inventory_drift(self):
        for field, value in [('serial', 'replacement'), ('wwn', 'replacement'),
                             ('size_bytes', 99), ('model', 'replacement')]:
            with self.subTest(field=field):
                report = deepcopy(self.report)
                report['disks']['devices'][0][field] = value
                with self.assertRaises(Blocked):
                    verify_current(self.plan(), report, self.profile, NOW)

    def test_capability_drift(self):
        plan = self.plan()
        self.report['disks']['devices'][0]['erase_capabilities']['methods']['nvme_sanitize_block_erase'] = 'unknown'
        with self.assertRaises(Blocked):
            verify_current(plan, self.report, self.profile, NOW)

    def test_invalid_profile(self):
        for mutate in [lambda p: p.update(os_raid='5'),
                       lambda p: p['roles']['os'].update(count=True),
                       lambda p: p['roles']['os'].update(count=3),
                       lambda p: p['roles']['os'].update(selector={'path': '/dev/nvme0n1'}),
                       lambda p: p['roles']['os'].update(erase_methods=['shred']),
                       lambda p: p.update(data_raid='none'),
                       lambda p: p.update(data_raid='unknown')]:
            with self.subTest(mutate=mutate):
                profile = deepcopy(self.profile)
                mutate(profile)
                with self.assertRaises(Blocked):
                    compile_plan(self.report, profile, 'full-recycle', now=NOW)

    def test_success_simulation_never_claims_real_effects(self):
        events = []
        result = simulate(self.plan(), self.report, self.profile, event=events.append, now=NOW)
        self.assertEqual('simulated-completed', result['status'])
        self.assertFalse(result['hardware_actions_executed'])
        self.assertFalse(result['os_raid_created'])
        self.assertTrue(result['os_raid_simulated'])
        self.assertFalse(result['ansible_handoff']['format_authorized'])
        self.assertEqual(6, len(result['results']))
        self.assertEqual(self.report['run_id'], result['inventory_run_id'])
        self.assertEqual(digest(self.report), result['inventory_sha256'])
        self.assertEqual(stamp(NOW), result['verified_at'])
        self.assertEqual('handoff', events[-1]['stage'])

    def test_uncertain_stops_pipeline_at_every_position(self):
        for index in range(1, 7):
            with self.subTest(index=index):
                events = []
                result = simulate(self.plan(), self.report, self.profile, index, events.append, NOW)
                self.assertEqual(index, len(result['results']))
                self.assertEqual('blocked-uncertain', result['status'])
                self.assertFalse(result['os_raid_simulated'])
                self.assertFalse(result['data_handoff_ready'])
                self.assertFalse(any(e['stage'] in ('os-raid', 'handoff') for e in events))

    def test_invalid_failure_index(self):
        for index in (0, -1, 7, True):
            with self.subTest(index=index):
                with self.assertRaises(Blocked):
                    simulate(self.plan(), self.report, self.profile, index, now=NOW)

    def test_os_only_simulation_has_two_erase_results(self):
        result = simulate(self.plan('os-reinstall'), self.report, self.profile, now=NOW)
        self.assertEqual(2, len(result['results']))
        self.assertTrue(result['ansible_handoff']['preserve_existing_data'])

    def test_no_input_mutation(self):
        original = deepcopy((self.report, self.profile))
        plan = self.plan()
        simulate(plan, self.report, self.profile, now=NOW)
        self.assertEqual(original, (self.report, self.profile))

    def test_derivations_reject_unverified_shape(self):
        for function in (os_raid_config, ansible_handoff):
            with self.subTest(function=function.__name__):
                with self.assertRaises(Blocked):
                    function({})
                plan = self.plan()
                plan['members']['os'].append(deepcopy(plan['members']['data'][0]))
                plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
                with self.assertRaises(Blocked):
                    function(plan)

    def test_naive_current_time_rejected(self):
        with self.assertRaisesRegex(Blocked, 'Timezone-aware'):
            compile_plan(self.report, self.profile, 'full-recycle', now=NOW.replace(tzinfo=None))


class CliTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, '-m', 'aidc_storage', *map(str, args)],
                              capture_output=True, text=True, timeout=20)

    def test_cli_roundtrip_and_preserve_outputs(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report, profile = inputs()
            inv, prof, out = root / 'inventory.json', root / 'profile.json', root / 'plan'
            inv.write_text(json.dumps(report))
            prof.write_text(json.dumps(profile))
            command = ['plan', '--inventory', inv, '--profile', prof,
                       '--mode', 'full-recycle', '--output-dir', out]
            self.assertEqual(0, self.run_cli(*command).returncode)
            manifest = json.loads((out / 'candidate-manifest.json').read_text())
            self.assertEqual(report['node_uuid'], manifest['node_uuid'])
            for name, expected in manifest['files_canonical_sha256'].items():
                self.assertEqual(expected, digest(json.loads((out / name).read_text())))
            before = (out / 'plan.json').read_bytes()
            self.assertEqual(1, self.run_cli(*command).returncode)
            self.assertEqual(before, (out / 'plan.json').read_bytes())
            simulate_args = ['simulate', '--plan', out / 'plan.json', '--inventory', inv,
                             '--profile', prof, '--verbose']
            result = self.run_cli(*simulate_args, '--output', root / 'success.json')
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertIn('AIDC_STORAGE', result.stderr)
            result = self.run_cli(*simulate_args, '--failure-at', 1, '--output', root / 'failure.json')
            self.assertEqual(2, result.returncode, result.stderr)
            saved = (root / 'failure.json').read_bytes()
            self.assertEqual(1, self.run_cli(*simulate_args, '--output', root / 'failure.json').returncode)
            self.assertEqual(saved, (root / 'failure.json').read_bytes())

    def test_duplicate_json_keys_rejected(self):
        from aidc_storage.__main__ import load
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'bad.json'
            path.write_text('{"roles":{},"roles":{}}')
            with self.assertRaises(Blocked):
                load(path)

    def test_nonfinite_json_rejected(self):
        from aidc_storage.__main__ import load
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'bad.json'
            for token in ('NaN', 'Infinity', '-Infinity', '1e400', '-1e400'):
                with self.subTest(token=token):
                    path.write_text('{"size":' + token + '}')
                    with self.assertRaises(Blocked):
                        load(path)

    def test_json_size_boundary(self):
        from aidc_storage.__main__ import load
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'boundary.json'
            bound = 4 * 1024 * 1024
            path.write_bytes(b'{}' + b' ' * (bound - 2))
            self.assertEqual({}, load(path))
            with path.open('ab') as target:
                target.write(b' ')
            with self.assertRaisesRegex(Blocked, '4 MiB'):
                load(path)

    def test_deep_json_rejected(self):
        from aidc_storage.__main__ import load
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'deep.json'
            path.write_text('[' * 3000 + '0' + ']' * 3000)
            with self.assertRaisesRegex(Blocked, 'nesting'):
                load(path)

    def test_portable_depth_boundary(self):
        from aidc_storage.__main__ import load
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'depth.json'
            path.write_text('[' * 64 + '0' + ']' * 64)
            self.assertIsInstance(load(path), list)
            path.write_text('[' * 65 + '0' + ']' * 65)
            with self.assertRaisesRegex(Blocked, 'nesting'):
                load(path)

    def test_all_load_failures_have_blocked_artifacts(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report, profile = inputs()
            originals = {'inventory': report, 'profile': profile,
                         'plan': compile_plan(report, profile, 'full-recycle')}
            for broken in originals:
                with self.subTest(broken=broken):
                    for name, value in originals.items():
                        (root / (name + '.json')).write_text('not-json' if name == broken else json.dumps(value))
                    output = root / (broken + '-blocked.json')
                    result = self.run_cli('simulate', '--inventory', root / 'inventory.json',
                                         '--profile', root / 'profile.json', '--plan', root / 'plan.json',
                                         '--output', output)
                    self.assertEqual(1, result.returncode)
                    self.assertEqual('validation-blocked', json.loads(output.read_text())['status'])

    def test_validation_failure_has_explicit_artifact(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report, profile = inputs()
            inv, prof, plan_path, output = [root / (name + '.json')
                                           for name in ('inventory', 'profile', 'plan', 'result')]
            inv.write_text(json.dumps(report))
            prof.write_text(json.dumps(profile))
            plan_path.write_text(json.dumps(compile_plan(report, profile, 'full-recycle')))
            result = self.run_cli('simulate', '--inventory', inv, '--profile', prof, '--plan', plan_path,
                                  '--failure-at', 0, '--output', output)
            self.assertEqual(1, result.returncode)
            self.assertEqual('validation-blocked', json.loads(output.read_text())['status'])

    def test_usage_errors_are_not_uncertain_results(self):
        self.assertEqual(1, self.run_cli('simulate', '--failure-at', 'not-an-int').returncode)

    def test_no_apply_command(self):
        self.assertEqual(1, self.run_cli('apply').returncode)

    def test_erase_only_cli_has_no_raid_or_handoff_artifacts(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report, profile, bindings = erase_inputs(1)
            for name, value in [('inventory', report), ('profile', profile), ('bindings', bindings)]:
                (root / (name + '.json')).write_text(json.dumps(value))
            result = self.run_cli('plan', '--inventory', root / 'inventory.json',
                '--profile', root / 'profile.json', '--bindings', root / 'bindings.json',
                '--mode', 'erase-only', '--output-dir', root / 'plan')
            self.assertEqual(0, result.returncode, result.stderr)
            self.assertEqual({'plan.json', 'candidate-manifest.json'},
                             {p.name for p in (root / 'plan').iterdir()})


class EraseOnlyTests(unittest.TestCase):
    def test_single_mixed_and_large_erase_simulation(self):
        for count in (1, 2, 6, 128):
            with self.subTest(count=count):
                report, profile, bindings = erase_inputs(count, NOW)
                plan = compile_plan(report, profile, 'erase-only', bindings, NOW)
                verify_current(plan, report, profile, NOW)
                self.assertEqual([], plan['members']['os'])
                self.assertEqual('none', plan['data_owner'])
                self.assertFalse(plan['executable'])
                simulated = simulate(plan, report, profile, now=NOW)
                self.assertEqual(count, len(simulated['results']))
                self.assertFalse(simulated['os_raid_simulated'])
                self.assertFalse(simulated['data_handoff_ready'])
                for function in (os_raid_config, ansible_handoff):
                    with self.assertRaisesRegex(Blocked, 'Erase-only forbids'):
                        function(plan)

    def test_mode_profile_cross_use_rejected(self):
        report, profile, bindings = erase_inputs(6, NOW)
        for mode in ('full-recycle', 'os-reinstall'):
            with self.assertRaisesRegex(Blocked, 'Profile/mode'):
                compile_plan(report, profile, mode, bindings, NOW)
        normal_report, normal_profile = inputs(now=NOW)
        with self.assertRaisesRegex(Blocked, 'Profile/mode'):
            compile_plan(normal_report, normal_profile, 'erase-only', bindings, NOW)

    def test_explicit_complete_bindings_required(self):
        report, profile, bindings = erase_inputs(6, NOW)
        for value in (None, {'os': [], 'data': []},
                      {'os': [], 'data': bindings['data'][:-1]},
                      {'os': [], 'data': [bindings['data'][0]] * 6}):
            with self.assertRaises(Blocked):
                compile_plan(report, profile, 'erase-only', value, NOW)

    def test_unknown_capability_and_identity_drift_rejected(self):
        report, profile, bindings = erase_inputs(2, NOW)
        plan = compile_plan(report, profile, 'erase-only', bindings, NOW)
        report['disks']['devices'][1]['erase_capabilities']['methods']['ata_sanitize_block_erase'] = 'unknown'
        with self.assertRaises(Blocked):
            verify_current(plan, report, profile, NOW)
        report, profile, bindings = erase_inputs(2, NOW)
        report['disks']['devices'][0]['serial'] = 'REPLACED'
        with self.assertRaises(Blocked):
            verify_current(plan, report, profile, NOW)

    def test_uncertain_position_stops_without_raid(self):
        report, profile, bindings = erase_inputs(6, NOW)
        plan = compile_plan(report, profile, 'erase-only', bindings, NOW)
        for index in range(1, 7):
            result = simulate(plan, report, profile, index, now=NOW)
            self.assertEqual(index, len(result['results']))
            self.assertEqual('blocked-uncertain', result['status'])
            self.assertFalse(result['os_raid_simulated'])

    def test_zero_disks_and_fake_os_roles_rejected(self):
        report, profile, bindings = erase_inputs(1, NOW)
        profile['roles']['data']['count'] = 0
        with self.assertRaises(Blocked):
            compile_plan(report, profile, 'erase-only', bindings, NOW)
        profile['roles']['os']['count'] = 1
        with self.assertRaises(Blocked):
            compile_plan(report, profile, 'erase-only', bindings, NOW)


if __name__ == '__main__':
    unittest.main()
