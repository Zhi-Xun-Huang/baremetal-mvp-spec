"""Pure, fail-closed binding of a MAX OS RAID1 intent to observed MD identity.

This module never discovers hardware or chooses a physical fallback. The IPA IO
adapter must supply a complete MD observation, including verified partition to
physical-disk ancestry. Device paths are locations, never stable identities.
"""
from copy import deepcopy
import re
import unicodedata
import uuid

from .core import IDENTITY, digest, require

TARGET = 'aidc-os-raid-target/v1'
BINDING = 'aidc-os-raid-binding/v1'
RESERVE_BYTES = 4 * 1024 ** 3
_GIB = 1024 ** 3
# Same ceiling as the IPA adapter's VFAT EFI check. The main window must sit
# entirely above it, so size alone can never confuse the EFI MD with the OS MD.
EFI_MAX_BYTES = 2 * _GIB
_TARGET_KEYS = {'schema_version', 'node_uuid', 'members', 'raid_level',
                'min_size_bytes', 'max_size_bytes'}
_CANDIDATE_KEYS = {'path', 'md_uuid', 'level', 'size_bytes', 'array_state',
                   'raid_disks', 'degraded', 'members'}
_BINDING_KEYS = {'schema_version', 'node_uuid', 'target_sha256', 'path',
                 'md_uuid', 'level', 'size_bytes', 'members'}
_ARRAY_STATES = {'clear', 'inactive', 'suspended', 'readonly', 'read-auto',
                 'clean', 'active', 'write-pending', 'active-idle'}
# Linux MD read-auto is an auto-assembled array that transitions like clean
# when a native writer requests IO; it is not the explicit readonly state.
# This permits native activation, not proof of completed resync or health.
# https://docs.kernel.org/admin-guide/md.html#md-devices-in-sysfs
_WRITE_STATES = {'clean', 'active', 'active-idle', 'read-auto'}


def _size(value):
    require(type(value) is int and 0 < value < 2 ** 64,
            'RAID_TARGET_SIZE_INVALID')
    return value


def _node_uuid(value):
    require(isinstance(value, str), 'RAID_TARGET_NODE_INVALID')
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        require(False, 'RAID_TARGET_NODE_INVALID')
    require(parsed.int != 0 and str(parsed) == value,
            'RAID_TARGET_NODE_INVALID')
    return value


def normalize_md_uuid(value):
    """Normalize MD UUID spelling, without assuming RFC UUID version bits."""
    require(isinstance(value, str) and bool(re.fullmatch(
        r'(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}(?::[0-9a-fA-F]{8}){3}|'
        r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
        r'[0-9a-fA-F]{4}-[0-9a-fA-F]{12})', value)),
        'RAID_TARGET_MD_UUID_INVALID')
    result = value.replace(':', '').replace('-', '').lower()
    require(int(result, 16) != 0, 'RAID_TARGET_MD_UUID_INVALID')
    return result


def _identity(value):
    require(isinstance(value, dict) and set(value) == set(IDENTITY),
            'RAID_TARGET_MEMBER_IDENTITY_INVALID')
    result = deepcopy(value)
    for key in ('wwn', 'serial', 'model'):
        text = result[key]
        # Also rejects invisible format/bidi characters that could spoof operator-facing text.
        require(type(text) is str and 0 < len(text) <= 512
                and text == text.strip()
                and all(unicodedata.category(char) not in ('Cc', 'Cf', 'Cs', 'Co', 'Cn', 'Zl', 'Zp')
                        for char in text),
                'RAID_TARGET_MEMBER_IDENTITY_INVALID')
    require(bool(re.fullmatch(r'[A-Za-z0-9._:+-]+', result['wwn'])),
            'RAID_TARGET_MEMBER_IDENTITY_INVALID')
    _size(result['size_bytes'])
    require(result['transport'] in ('nvme', 'sata'),
            'RAID_TARGET_MEMBER_TRANSPORT_UNSUPPORTED')
    return result


def _distinct_identities(members):
    require(len({member['wwn'] for member in members}) == len(members)
            and len({member['serial'] for member in members}) == len(members),
            'RAID_TARGET_MEMBER_IDENTITIES_AMBIGUOUS')


def validate_target(target):
    """Return a normalized exact two-member MAX RAID1 intent."""
    require(isinstance(target, dict) and set(target) == _TARGET_KEYS
            and target.get('schema_version') == TARGET,
            'RAID_TARGET_SCHEMA_INVALID')
    node = _node_uuid(target['node_uuid'])
    require(target['raid_level'] == '1', 'RAID_TARGET_LEVEL_UNSUPPORTED')
    require(isinstance(target['members'], list) and len(target['members']) == 2,
            'RAID_TARGET_EXACT_TWO_MEMBERS_REQUIRED')
    members = [_identity(member) for member in target['members']]
    _distinct_identities(members)
    maximum = min(member['size_bytes'] for member in members)
    minimum = maximum - RESERVE_BYTES
    require(type(target['min_size_bytes']) is int
            and type(target['max_size_bytes']) is int
            and target['min_size_bytes'] == minimum
            and target['max_size_bytes'] == maximum
            and minimum > EFI_MAX_BYTES,
            'RAID_TARGET_SIZE_BOUNDS_INVALID')
    return {'schema_version': TARGET, 'node_uuid': node,
            'members': sorted(members, key=lambda member: member['wwn']),
            'raid_level': '1', 'min_size_bytes': minimum,
            'max_size_bytes': maximum}


def _md_path(value):
    require(isinstance(value, str) and bool(re.fullmatch(r'/dev/md[0-9]+', value)),
            'RAID_TARGET_MD_PATH_INVALID')
    return value


def _partition_base(path):
    match = re.fullmatch(
        r'/dev/(?:(nvme[0-9]+n[0-9]+)p[1-9][0-9]*|(sd[a-z]+)[1-9][0-9]*)',
        path if isinstance(path, str) else '')
    require(match is not None, 'RAID_TARGET_MEMBER_PARTITION_INVALID')
    return '/dev/' + (match[1] or match[2])


def _member(value):
    require(isinstance(value, dict)
            and set(value) == {'partition_path', 'parent', 'slot', 'state'},
            'RAID_TARGET_MEMBER_OBSERVATION_INVALID')
    path = value['partition_path']
    base = _partition_base(path)
    parent = _identity(value['parent'])
    require(base.startswith('/dev/nvme') == (parent['transport'] == 'nvme'),
            'RAID_TARGET_MEMBER_TRANSPORT_PATH_MISMATCH')
    require(type(value['slot']) is int and 0 <= value['slot'] < 64,
            'RAID_TARGET_MEMBER_SLOT_INVALID')
    require(isinstance(value['state'], str)
            and bool(re.fullmatch(r'[a-z_]+(?:,[a-z_]+)*', value['state']))
            and len(value['state']) <= 128, 'RAID_TARGET_MEMBER_STATE_INVALID')
    return {'partition_path': path, 'parent': parent,
            'slot': value['slot'], 'state': value['state']}


def _candidate(value):
    require(isinstance(value, dict) and _CANDIDATE_KEYS <= set(value)
            and set(value) <= _CANDIDATE_KEYS | {'partition_table_present'},
            'RAID_TARGET_OBSERVATION_INVALID')
    if 'partition_table_present' in value:
        # Informational only: an OS image has not necessarily been written yet.
        # This flag never proves destination identity or deployment readiness.
        require(type(value['partition_table_present']) is bool,
                'RAID_TARGET_OBSERVATION_INVALID')
    require(isinstance(value['level'], str)
            and bool(re.fullmatch(r'(?:raid[0-9]+|linear)', value['level'])),
            'RAID_TARGET_OBSERVED_LEVEL_INVALID')
    require(isinstance(value['array_state'], str)
            and value['array_state'] in _ARRAY_STATES,
            'RAID_TARGET_ARRAY_STATE_INVALID')
    count = value['raid_disks']
    require(type(count) is int and 1 <= count <= 64
            and type(value['degraded']) is int
            and 0 <= value['degraded'] <= count,
            'RAID_TARGET_MEMBER_COUNT_INVALID')
    require(isinstance(value['members'], list)
            and 1 <= len(value['members']) <= 64,
            'RAID_TARGET_MEMBER_COUNT_INVALID')
    members = [_member(member) for member in value['members']]
    require(len(members) <= count
            and all(member['slot'] < count for member in members),
            'RAID_TARGET_MEMBER_COUNT_INVALID')
    require(len({member['partition_path'] for member in members}) == len(members)
            and len({member['slot'] for member in members}) == len(members)
            and len({_partition_base(member['partition_path']) for member in members}) == len(members),
            'RAID_TARGET_MEMBER_OBSERVATION_AMBIGUOUS')
    _distinct_identities([member['parent'] for member in members])
    return {'path': _md_path(value['path']),
            'md_uuid': normalize_md_uuid(value['md_uuid']),
            'level': value['level'], 'size_bytes': _size(value['size_bytes']),
            'array_state': value['array_state'], 'raid_disks': count,
            'degraded': value['degraded'],
            'members': sorted(members, key=lambda member: member['slot'])}


def _stable_members(members):
    return sorted([{'parent': member['parent'], 'slot': member['slot']}
                   for member in members], key=lambda member: member['slot'])


def _check_observation_consistency(target, observed):
    """One observation cannot describe one physical disk under two names."""
    target_wwns = {member['wwn'] for member in target['members']}
    identities = {member['wwn']: member for member in target['members']}
    serials = {member['serial']: member for member in target['members']}
    partitions, bases, identity_bases = set(), {}, {}
    for candidate in observed:
        parents = {member['parent']['wwn'] for member in candidate['members']}
        require(not parents.intersection(target_wwns) or parents == target_wwns,
                'RAID_TARGET_PARTIAL_MEMBER_OVERLAP')
        for member in candidate['members']:
            path, parent = member['partition_path'], member['parent']
            require(path not in partitions, 'RAID_TARGET_PARTITION_REUSED')
            partitions.add(path)
            base = _partition_base(path)
            identity = digest(parent)
            require(parent['wwn'] not in identities or identities[parent['wwn']] == parent,
                    'RAID_TARGET_PARENT_IDENTITY_CONTRADICTORY')
            require(parent['serial'] not in serials or serials[parent['serial']] == parent,
                    'RAID_TARGET_PARENT_IDENTITY_CONTRADICTORY')
            identities[parent['wwn']] = parent
            serials[parent['serial']] = parent
            require(base not in bases or bases[base] == identity,
                    'RAID_TARGET_PARENT_PATH_CONTRADICTORY')
            require(identity not in identity_bases or identity_bases[identity] == base,
                    'RAID_TARGET_PARENT_PATH_CONTRADICTORY')
            bases[base] = identity
            identity_bases[identity] = base


def resolve_raid_target(target, candidates, pinned=None):
    """Prove one main OS MD destination, or stop without a fallback.

    A prior binding seals MD UUID, target, size and member identities/slots.
    Renumbering /dev/mdN or physical /dev names is permitted; replacing the
    array, changing membership, or choosing the small EFI MD is not.
    """
    target = validate_target(target)
    require(isinstance(candidates, list) and len(candidates) <= 64,
            'RAID_TARGET_OBSERVATION_INVALID')
    observed = [_candidate(candidate) for candidate in candidates]
    require(len({candidate['path'] for candidate in observed}) == len(observed)
            and len({candidate['md_uuid'] for candidate in observed}) == len(observed),
            'RAID_TARGET_ARRAY_IDENTITIES_AMBIGUOUS')
    _check_observation_consistency(target, observed)
    matches = []
    for candidate in observed:
        parents = sorted([member['parent'] for member in candidate['members']],
                         key=lambda member: member['wwn'])
        if parents != target['members']:
            continue
        complete = (candidate['level'] == 'raid1' and candidate['raid_disks'] == 2
                    and len(candidate['members']) == 2
                    and [member['slot'] for member in candidate['members']] == [0, 1]
                    and all(member['state'] == 'in_sync' for member in candidate['members'])
                    and candidate['degraded'] == 0
                    and candidate['array_state'] in _WRITE_STATES)
        if (candidate['level'] == 'raid1'
                and target['min_size_bytes'] <= candidate['size_bytes'] <= target['max_size_bytes']):
            require(complete, 'RAID_TARGET_ARRAY_NOT_WRITABLE_COMPLETE')
            matches.append(candidate)
        else:
            # The only other array allowed on the target disks is a healthy EFI-sized
            # RAID1; native EFI installation may write to it.
            require(complete and candidate['size_bytes'] <= EFI_MAX_BYTES,
                    'RAID_TARGET_SIBLING_ARRAY_UNSUPPORTED')
    require(len(matches) == 1, 'RAID_TARGET_UNIQUE_OS_ARRAY_NOT_PROVEN')
    selected = matches[0]
    binding = {'schema_version': BINDING, 'node_uuid': target['node_uuid'],
               'target_sha256': digest(target), 'path': selected['path'],
               'md_uuid': selected['md_uuid'], 'level': selected['level'],
               'size_bytes': selected['size_bytes'],
               'members': deepcopy(selected['members'])}
    if pinned is not None:
        require(isinstance(pinned, dict) and set(pinned) == _BINDING_KEYS
                and pinned.get('schema_version') == BINDING,
                'RAID_TARGET_PIN_INVALID')
        _md_path(pinned['path'])
        require(isinstance(pinned['members'], list) and len(pinned['members']) == 2,
                'RAID_TARGET_PIN_INVALID')
        pinned_members = [_member(member) for member in pinned['members']]
        require(sorted(member['slot'] for member in pinned_members) == [0, 1]
                and all(member['state'] == 'in_sync' for member in pinned_members)
                and len({member['partition_path'] for member in pinned_members}) == 2
                and len({_partition_base(member['partition_path']) for member in pinned_members}) == 2,
                'RAID_TARGET_PIN_INVALID')
        _distinct_identities([member['parent'] for member in pinned_members])
        require(normalize_md_uuid(pinned['md_uuid']) == binding['md_uuid']
                and pinned['node_uuid'] == binding['node_uuid']
                and pinned['target_sha256'] == binding['target_sha256']
                and pinned['level'] == binding['level']
                and type(pinned['size_bytes']) is int
                and pinned['size_bytes'] == binding['size_bytes']
                and _stable_members(pinned_members) == _stable_members(binding['members']),
                'RAID_TARGET_BINDING_CHANGED')
    return binding
