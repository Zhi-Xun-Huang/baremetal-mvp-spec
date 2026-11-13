"""Synthetic target/MD observations only; no IO, hardware or model exceptions."""
from copy import deepcopy
import unittest

from aidc_storage.core import Blocked
from aidc_storage.raid_target import (BINDING, RESERVE_BYTES, normalize_md_uuid,
                                     resolve_raid_target, validate_target)


def target():
    members = [{'wwn': 'eui.synthetic-' + str(i), 'serial': 'SYN-' + str(i),
                'model': 'Synthetic NVMe', 'size_bytes': 8_000_000_000_000,
                'transport': 'nvme'} for i in range(2)]
    maximum = members[0]['size_bytes']
    return {'schema_version': 'aidc-os-raid-target/v1',
            'node_uuid': '11111111-2222-4333-8444-555555555555',
            'members': members, 'raid_level': '1',
            'min_size_bytes': maximum - RESERVE_BYTES,
            'max_size_bytes': maximum}


def candidate(intent=None):
    intent = intent or target()
    return {'path': '/dev/md0', 'md_uuid': '12345678:90abcdef:12345678:90abcdef',
            'level': 'raid1', 'size_bytes': intent['max_size_bytes'] - 2 * 1024 ** 3,
            'array_state': 'active', 'raid_disks': 2, 'degraded': 0,
            'members': [{'partition_path': '/dev/nvme%dn1p1' % i,
                         'parent': deepcopy(parent), 'slot': i, 'state': 'in_sync'}
                        for i, parent in enumerate(intent['members'])]}


def efi_candidate(intent=None):
    efi = candidate(intent)
    efi.update(path='/dev/md126', md_uuid='23456789:90abcdef:12345678:90abcdef',
               size_bytes=1024 ** 3, array_state='clean')
    for member in efi['members']:
        member['partition_path'] = member['partition_path'][:-1] + '2'
    return efi


class RaidTargetTests(unittest.TestCase):
    def test_full_main_array_selected_without_any_physical_fallback(self):
        result = resolve_raid_target(target(), [candidate()])
        self.assertEqual(result['schema_version'], BINDING)
        self.assertEqual(result['path'], '/dev/md0')
        self.assertEqual(result['md_uuid'], '1234567890abcdef1234567890abcdef')
        self.assertEqual([m['slot'] for m in result['members']], [0, 1])
        self.assertEqual(result['node_uuid'], target()['node_uuid'])

    def test_main_and_efi_share_parents_but_size_role_keeps_main(self):
        main = candidate()
        efi = deepcopy(main)
        efi.update(path='/dev/md126', md_uuid='23456789:90abcdef:12345678:90abcdef',
                   size_bytes=1024 ** 3, array_state='clean')
        for member in efi['members']:
            member['partition_path'] = member['partition_path'][:-1] + '2'
        self.assertEqual(resolve_raid_target(target(), [efi, main])['path'], '/dev/md0')
        with self.assertRaisesRegex(Blocked, 'UNIQUE_OS_ARRAY'):
            resolve_raid_target(target(), [efi])

    def test_unrelated_array_ignored_even_if_smaller(self):
        other = candidate()
        other.update(path='/dev/md9', md_uuid='33456789:90abcdef:12345678:90abcdef',
                     size_bytes=480_000_000_000)
        for index, member in enumerate(other['members']):
            member['parent']['wwn'] = 'eui.unrelated-' + str(index)
            member['parent']['serial'] = 'SYN-OTHER-' + str(index)
            member['partition_path'] = '/dev/nvme%dn1p1' % (index + 5)
        self.assertEqual(resolve_raid_target(target(), [other, candidate()])['path'], '/dev/md0')

    def test_pinned_uuid_allows_md_and_parent_device_renumbering(self):
        first = resolve_raid_target(target(), [candidate()])
        renamed = candidate()
        renamed['path'] = '/dev/md127'
        renamed['members'][0]['partition_path'] = '/dev/nvme8n1p1'
        renamed['members'][1]['partition_path'] = '/dev/nvme9n1p1'
        self.assertEqual(resolve_raid_target(target(), [renamed], first)['path'], '/dev/md127')

    def test_pin_blocks_new_array_size_or_slot_drift(self):
        first = resolve_raid_target(target(), [candidate()])
        for change in ('uuid', 'size', 'slots'):
            with self.subTest(change=change):
                changed = candidate()
                if change == 'uuid':
                    changed['md_uuid'] = '43456789:90abcdef:12345678:90abcdef'
                elif change == 'size':
                    changed['size_bytes'] -= 512
                else:
                    for member in changed['members']:
                        member['slot'] = 1 - member['slot']
                with self.assertRaisesRegex(Blocked, 'BINDING_CHANGED'):
                    resolve_raid_target(target(), [changed], first)

    def test_no_array_or_foreign_members_never_choose_a_disk(self):
        for rows in ([], [{'path': '/dev/nvme0n1'}]):
            with self.assertRaises(Blocked):
                resolve_raid_target(target(), rows)
        for key, value in [('wwn', 'eui.foreign'), ('serial', 'SYN-FOREIGN'),
                           ('model', 'Other model'), ('size_bytes', 7_000_000_000_000),
                           ('transport', 'sata')]:
            changed = candidate()
            changed['members'][0]['parent'][key] = value
            with self.subTest(key=key), self.assertRaises(Blocked):
                resolve_raid_target(target(), [changed])

    def test_duplicate_or_ambiguous_arrays_stop(self):
        duplicate = candidate()
        for change in ('none', 'path', 'uuid', 'both'):
            other = deepcopy(duplicate)
            if change in ('path', 'both'):
                other['path'] = '/dev/md1'
            if change in ('uuid', 'both'):
                other['md_uuid'] = '53456789:90abcdef:12345678:90abcdef'
            with self.subTest(change=change), self.assertRaises(Blocked):
                resolve_raid_target(target(), [duplicate, other])

    def test_degraded_missing_members_or_bad_state_stop(self):
        changes = [('degraded', 1), ('degraded', True), ('raid_disks', 3),
                   ('array_state', 'readonly'), ('array_state', 'inactive'),
                   ('array_state', 'suspended'), ('array_state', 'write-pending'),
                   ('level', 'raid0')]
        for key, value in changes:
            changed = candidate()
            changed[key] = value
            with self.subTest(key=key, value=value), self.assertRaises(Blocked):
                resolve_raid_target(target(), [changed])
        for mutation in ('missing', 'spare', 'duplicate_slot', 'outside_slot', 'duplicate_partition', 'duplicate_parent'):
            changed = candidate()
            if mutation == 'missing':
                changed['members'].pop()
            elif mutation == 'spare':
                changed['members'][1]['state'] = 'spare'
            elif mutation == 'duplicate_slot':
                changed['members'][1]['slot'] = 0
            elif mutation == 'outside_slot':
                changed['members'][1]['slot'] = 2
            elif mutation == 'duplicate_partition':
                changed['members'][1]['partition_path'] = changed['members'][0]['partition_path']
            else:
                changed['members'][1]['parent'] = deepcopy(changed['members'][0]['parent'])
            with self.subTest(mutation=mutation), self.assertRaises(Blocked):
                resolve_raid_target(target(), [changed])

    def test_active_resync_does_not_mean_degraded_or_require_sync_completion(self):
        for state in ('active', 'clean', 'active-idle', 'read-auto'):
            changed = candidate()
            changed['array_state'] = state
            self.assertEqual(resolve_raid_target(target(), [changed])['path'], '/dev/md0')

    def test_invalid_or_overbroad_target_rejected(self):
        changes = [('node_uuid', '00000000-0000-0000-0000-000000000000'),
                   ('node_uuid', 'bad'), ('raid_level', 1),
                   ('raid_level', '5'), ('schema_version', 'unknown'),
                   ('min_size_bytes', 1), ('max_size_bytes', 2 ** 64),
                   ('min_size_bytes', True)]
        for key, value in changes:
            changed = target()
            changed[key] = value
            with self.subTest(key=key), self.assertRaises(Blocked):
                validate_target(changed)
        changed = target()
        changed['members'][1] = deepcopy(changed['members'][0])
        with self.assertRaises(Blocked):
            validate_target(changed)
        changed = target()
        changed['extra'] = True
        with self.assertRaises(Blocked):
            validate_target(changed)

    def test_md_uuid_spelling_and_invalid_inputs(self):
        expected = '1234567890abcdef1234567890abcdef'
        for text in (expected.upper(), '12345678:90abcdef:12345678:90abcdef',
                     '12345678-90ab-cdef-1234-567890abcdef'):
            self.assertEqual(normalize_md_uuid(text), expected)
        for text in (None, '', '0' * 32, 'x' * 32, expected + '\n', True):
            with self.subTest(text=text), self.assertRaises(Blocked):
                normalize_md_uuid(text)

    def test_all_observations_must_be_complete_even_if_unrelated(self):
        for change in ({}, {'path': '/dev/sda'}, {'array_state': []},
                       {'members': []}, {'size_bytes': True}, {'md_uuid': None},
                       {'partition_table_present': 'unknown'}):
            row = candidate()
            row.update(change)
            if not change:
                row.pop('md_uuid')
            with self.subTest(change=change), self.assertRaises(Blocked):
                resolve_raid_target(target(), [candidate(), row])

    def test_pin_target_and_node_changes_are_rejected(self):
        first = resolve_raid_target(target(), [candidate()])
        for key, value in [('node_uuid', '22222222-2222-4333-8444-555555555555'),
                           ('target_sha256', '0' * 64), ('schema_version', 'unknown')]:
            changed = deepcopy(first)
            changed[key] = value
            with self.subTest(key=key), self.assertRaises(Blocked):
                resolve_raid_target(target(), [candidate()], changed)

    def test_returns_copies_and_target_member_order_is_irrelevant(self):
        intent = target()
        intent['members'].reverse()
        rows = [candidate()]
        result = resolve_raid_target(intent, rows)
        result['members'][0]['parent']['model'] = 'Changed output only'
        self.assertEqual(rows[0]['members'][0]['parent']['model'], 'Synthetic NVMe')
        self.assertEqual(validate_target(intent), validate_target(target()))

    def test_partition_reused_across_distinct_arrays_is_contradictory(self):
        main, efi = candidate(), efi_candidate()
        efi['members'][0]['partition_path'] = main['members'][0]['partition_path']
        with self.assertRaisesRegex(Blocked, 'PARTITION_REUSED'):
            resolve_raid_target(target(), [main, efi])

    def test_lexical_parent_and_transport_must_match_claimed_identity(self):
        for change in ('same-base', 'wrong-transport'):
            main = candidate()
            if change == 'same-base':
                main['members'][1]['partition_path'] = '/dev/nvme0n1p2'
            else:
                main['members'][0]['partition_path'] = '/dev/sda1'
            with self.subTest(change=change), self.assertRaises(Blocked):
                resolve_raid_target(target(), [main])

    def test_parent_identity_and_base_mapping_consistent_across_all_arrays(self):
        for change in ('swapped-base', 'two-bases', 'different-identity'):
            main, efi = candidate(), efi_candidate()
            if change == 'swapped-base':
                efi['members'][0]['partition_path'], efi['members'][1]['partition_path'] = (
                    efi['members'][1]['partition_path'], efi['members'][0]['partition_path'])
            elif change == 'two-bases':
                efi['members'][0]['partition_path'] = '/dev/nvme5n1p2'
            else:
                efi['members'][0]['parent']['model'] = 'Contradictory synthetic model'
            with self.subTest(change=change), self.assertRaisesRegex(Blocked, 'CONTRADICTORY'):
                resolve_raid_target(target(), [main, efi])

    def test_partially_overlapping_array_blocks_even_if_small(self):
        other = efi_candidate()
        other['members'][1]['parent'].update(wwn='eui.synthetic-other', serial='SYN-OTHER')
        other['members'][1]['partition_path'] = '/dev/nvme5n1p2'
        with self.assertRaisesRegex(Blocked, 'PARTIAL_MEMBER_OVERLAP'):
            resolve_raid_target(target(), [candidate(), other])

    def test_exact_capacity_boundaries_and_unequal_members(self):
        intent = target()
        intent['members'][1]['size_bytes'] += 1_000_000_000_000
        self.assertEqual(validate_target(intent)['max_size_bytes'], 8_000_000_000_000)
        for size in (intent['min_size_bytes'], intent['max_size_bytes']):
            main = candidate(intent)
            main['size_bytes'] = size
            self.assertEqual(resolve_raid_target(intent, [main])['size_bytes'], size)
        for size in (intent['min_size_bytes'] - 1, intent['max_size_bytes'] + 1):
            main = candidate(intent)
            main['size_bytes'] = size
            # Just outside the window on the target disks is neither OS nor EFI: stop.
            with self.subTest(size=size), self.assertRaisesRegex(Blocked, 'SIBLING_ARRAY_UNSUPPORTED'):
                resolve_raid_target(intent, [main])
        intent['max_size_bytes'] = intent['members'][1]['size_bytes']
        with self.assertRaisesRegex(Blocked, 'SIZE_BOUNDS'):
            validate_target(intent)

    def test_main_and_efi_names_can_swap_without_changing_the_pinned_role(self):
        main, efi = candidate(), efi_candidate()
        pin = resolve_raid_target(target(), [main, efi])
        main['path'], efi['path'] = efi['path'], main['path']
        for row in (main, efi):
            for index, member in enumerate(row['members']):
                suffix = '1' if row is main else '2'
                member['partition_path'] = '/dev/nvme%dn1p%s' % (index + 8, suffix)
        binding = resolve_raid_target(target(), [efi, main], pin)
        self.assertEqual(binding['path'], '/dev/md126')
        self.assertEqual(binding['md_uuid'], pin['md_uuid'])

    def test_malformed_pins_do_not_relax_live_binding(self):
        pin = resolve_raid_target(target(), [candidate()])
        for mutation in ('unknown-key', 'missing-key', 'bool-size', 'non-md-path',
                         'nil-uuid', 'bad-member', 'same-base', 'spare-state'):
            changed = deepcopy(pin)
            if mutation == 'unknown-key':
                changed['unknown'] = True
            elif mutation == 'missing-key':
                changed.pop('node_uuid')
            elif mutation == 'bool-size':
                changed['size_bytes'] = True
            elif mutation == 'non-md-path':
                changed['path'] = '/dev/nvme0n1'
            elif mutation == 'nil-uuid':
                changed['md_uuid'] = '0' * 32
            elif mutation == 'bad-member':
                changed['members'][0]['parent'] = None
            elif mutation == 'same-base':
                changed['members'][1]['partition_path'] = '/dev/nvme0n1p2'
            else:
                changed['members'][1]['state'] = 'spare'
            with self.subTest(mutation=mutation), self.assertRaises(Blocked):
                resolve_raid_target(target(), [candidate()], changed)

    def test_partition_table_flag_is_informational_not_target_authority(self):
        for present in (True, False):
            main = candidate()
            main['partition_table_present'] = present
            self.assertEqual(resolve_raid_target(target(), [main])['path'], '/dev/md0')
            efi = efi_candidate()
            efi['partition_table_present'] = present
            with self.assertRaisesRegex(Blocked, 'UNIQUE_OS_ARRAY'):
                resolve_raid_target(target(), [efi])

    def test_two_complete_main_sized_arrays_on_target_disks_are_not_unique(self):
        second = candidate()
        second.update(path='/dev/md5', md_uuid='44456789:90abcdef:12345678:90abcdef',
                      size_bytes=second['size_bytes'] - 1024 ** 3)
        for member in second['members']:
            member['partition_path'] = member['partition_path'][:-1] + '3'
        with self.assertRaisesRegex(Blocked, 'UNIQUE_OS_ARRAY_NOT_PROVEN'):
            resolve_raid_target(target(), [candidate(), second])

    def test_unhealthy_or_unexpected_sibling_arrays_on_target_disks_stop(self):
        mutations = {
            'degraded-efi': lambda array: array.update(degraded=1),
            'faulty-efi-member': lambda array: array['members'][0].update(state='faulty'),
            'readonly-efi': lambda array: array.update(array_state='readonly'),
            'raid0-small': lambda array: array.update(level='raid0'),
            'linear-small': lambda array: array.update(level='linear'),
            'above-efi-cap': lambda array: array.update(size_bytes=3 * 1024 ** 3),
            'raid0-main-sized': lambda array: array.update(level='raid0', size_bytes=candidate()['size_bytes'] - 1024 ** 3),
        }
        for name, mutate in mutations.items():
            efi = efi_candidate()
            mutate(efi)
            with self.subTest(sibling=name), self.assertRaisesRegex(Blocked, 'SIBLING_ARRAY_UNSUPPORTED'):
                resolve_raid_target(target(), [efi, candidate()])
        self.assertEqual(resolve_raid_target(target(), [efi_candidate(), candidate()])['path'], '/dev/md0')

    def test_compound_member_state_is_not_in_sync(self):
        main = candidate()
        main['members'][1]['state'] = 'in_sync,write_mostly'
        with self.assertRaisesRegex(Blocked, 'NOT_WRITABLE_COMPLETE'):
            resolve_raid_target(target(), [main])

    def test_main_window_must_sit_above_efi_ceiling(self):
        intent = target()
        for member in intent['members']:
            member['size_bytes'] = 6 * 1024 ** 3
        intent.update(min_size_bytes=2 * 1024 ** 3, max_size_bytes=6 * 1024 ** 3)
        with self.assertRaisesRegex(Blocked, 'SIZE_BOUNDS_INVALID'):
            validate_target(intent)
        for member in intent['members']:
            member['size_bytes'] = 6 * 1024 ** 3 + 1
        intent.update(min_size_bytes=2 * 1024 ** 3 + 1, max_size_bytes=6 * 1024 ** 3 + 1)
        self.assertEqual(validate_target(intent)['min_size_bytes'], 2 * 1024 ** 3 + 1)

    def test_invisible_or_control_characters_in_identity_text_stop(self):
        for text in ('SYN​-0', 'SYN‮-0', 'SYN\x85-0', 'SYN﻿-0'):
            intent = target()
            intent['members'][0]['serial'] = text
            with self.subTest(text=repr(text)), self.assertRaisesRegex(Blocked, 'IDENTITY_INVALID'):
                validate_target(intent)

    def test_non_canonical_node_uuid_spellings_stop(self):
        canonical = 'abcdef12-2222-4333-8444-5555555555ee'
        intent = target()
        intent['node_uuid'] = canonical
        self.assertEqual(validate_target(intent)['node_uuid'], canonical)
        for spelling in (canonical.upper(), '{' + canonical + '}', 'urn:uuid:' + canonical, canonical.replace('-', '')):
            intent = target()
            intent['node_uuid'] = spelling
            with self.subTest(spelling=spelling), self.assertRaisesRegex(Blocked, 'NODE_INVALID'):
                validate_target(intent)


if __name__ == '__main__':
    unittest.main()
