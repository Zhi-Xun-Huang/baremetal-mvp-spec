"""Unified pure target selection: specified physical disk OR prebuilt OS RAID1.

The RAID branch consumes fresh operator-verified observation; it never builds
RAID during deployment. These documents are not authenticated hardware proof.
"""
from copy import deepcopy
from datetime import timedelta
import re
import uuid
from .core import (IDENTITY, checked_now, checked_uuid, digest, instant, inventory_disks, require, stamp)
from .direct_deploy import (FORBIDDEN, KEYS, RESERVE, hex_digest, identity,
                            prepare_direct, verify_direct)

RAID_SCHEMA = 'aidc-prebuilt-raid1-os-deploy/v1'


def logical_matches(actual, expected):
    """Member enumeration order is not identity; preserve original API metadata."""
    if not isinstance(actual, list) or len(actual) != 1 or not isinstance(actual[0], dict):
        return False
    value = deepcopy(actual[0])
    disks = value.get('physical_disks')
    if (not isinstance(disks, list) or len(disks) != 2
            or not all(isinstance(d, dict) and set(d) == {'wwn', 'serial'}
                       and all(isinstance(d[k], str) for k in d) for d in disks)):
        return False
    value['physical_disks'] = sorted(disks, key=lambda d: d['wwn'])
    return [value] == expected


def raid_derived(plan):
    require(plan.get('storage_mode') == 'raid1' and plan.get('raid_stage') == 'already-verified', 'DEPLOY_RAID1_REQUIRED')
    members = plan.get('members')
    require(isinstance(members, dict) and set(members) == {'os', 'data'} and isinstance(members['os'], list)
            and len(members['os']) == 2 and isinstance(members['data'], list), 'DEPLOY_RAID1_REQUIRES_TWO_OS_MEMBERS')
    all_disks = members['os'] + members['data']
    for disk in all_disks:
        identity(disk)
    require(all(len({d[k] for d in all_disks}) == len(all_disks) for k in ('wwn', 'serial')), 'DEPLOY_DUPLICATE_DISK')
    image = plan.get('image')
    require(isinstance(image, dict) and set(image) == {'id', 'sha512', 'architecture', 'virtual_size_bytes'}
            and hex_digest(image.get('sha512'), 128) and image.get('architecture') == 'x86_64', 'DEPLOY_IMAGE_IDENTITY')
    checked_uuid(image['id'])
    checked_uuid(plan.get('vif_uuid'))
    checked_uuid(plan.get('image_rootfs_uuid'))
    require(hex_digest(plan.get('config_drive_sha256'), 64), 'DEPLOY_CONFIGDRIVE_DIGEST')
    evidence = plan.get('raid_observation')
    fields = {'node_uuid', 'captured_at', 'md_uuid', 'root_device', 'level', 'active_members', 'sync_completed',
              'degraded', 'volume_size_bytes', 'os_members', 'raid_config', 'target_raid_config'}
    require(isinstance(evidence, dict) and set(evidence) == fields, 'DEPLOY_RAID_OBSERVATION_SHAPE')
    require(evidence['node_uuid'] == plan['node_uuid'] and evidence['level'] == '1'
            and type(evidence['active_members']) is int and evidence['active_members'] == 2
            and evidence['degraded'] is False and evidence['sync_completed'] is True, 'DEPLOY_RAID_NOT_HEALTHY_OR_SYNCED')
    require(isinstance(evidence['md_uuid'], str) and re.fullmatch(r'[0-9a-f]{8}(?::[0-9a-f]{8}){3}', evidence['md_uuid']),
            'DEPLOY_RAID_UUID_REQUIRED')
    root = evidence['root_device']
    require(isinstance(root, dict) and set(root) == {'name'} and isinstance(root['name'], str)
            and re.fullmatch(r'/dev/md[0-9]+', root['name']), 'DEPLOY_STABLE_RAID_DEVICE_REQUIRED')
    observed_members = evidence['os_members']
    require(isinstance(observed_members, list) and len(observed_members) == 2, 'DEPLOY_RAID_MEMBER_MISMATCH')
    for disk in observed_members:
        identity(disk)
    require(sorted(observed_members, key=lambda d: d['wwn']) == members['os'], 'DEPLOY_RAID_MEMBER_MISMATCH')
    target = {'logical_disks': [{'controller': 'software', 'raid_level': '1', 'size_gb': 'MAX',
                                'physical_disks': [{k: d[k] for k in ('wwn', 'serial')} for d in members['os']]}]}
    require(isinstance(evidence['target_raid_config'], dict) and set(evidence['target_raid_config']) == {'logical_disks'}
            and logical_matches(evidence['target_raid_config']['logical_disks'], target['logical_disks'])
            and isinstance(evidence['raid_config'], dict)
            and set(evidence['raid_config']) == {'logical_disks', 'last_updated'}
            and logical_matches(evidence['raid_config']['logical_disks'], target['logical_disks'])
            and isinstance(evidence['raid_config']['last_updated'], str)
            and bool(evidence['raid_config']['last_updated']), 'DEPLOY_RAID_CONFIG_NOT_MATCHED')
    # last_updated is opaque Ironic metadata pinned by exact live API readback,
    # not evidence of freshness; captured_at above/below enforces observation age.
    require(type(evidence['volume_size_bytes']) is int and evidence['volume_size_bytes'] > 0
            and evidence['volume_size_bytes'] <= min(d['size_bytes'] for d in members['os'])
            and type(image['virtual_size_bytes']) is int and image['virtual_size_bytes'] > 0
            and image['virtual_size_bytes'] + RESERVE <= evidence['volume_size_bytes'], 'DEPLOY_IMAGE_DOES_NOT_FIT_RAID')
    return {'root_device': deepcopy(root), 'instance_info': {'image_source': image['id'], 'image_type': 'whole-disk',
                'image_rootfs_uuid': plan['image_rootfs_uuid'], 'root_device': deepcopy(root),
                'capabilities': {'boot_mode': 'uefi'}},
            'data_owner': 'ansible', 'raid_commands': [], 'erase_commands': [], 'data_format_authorized': False,
            'qualified': False, 'execution_authorized': False, 'forbidden_operations': list(FORBIDDEN)}


def prepare_os_deploy(report, storage_mode, os_wwns, data_wwns, image, vif_uuid, config_drive_sha256,
                      raid_observation=None, image_rootfs_uuid=None, now=None):
    now = checked_now(now)
    if storage_mode == 'direct':
        require(raid_observation is None and image_rootfs_uuid is None, 'DEPLOY_DIRECT_HAS_RAID_INPUT')
        return prepare_direct(report, storage_mode, os_wwns, data_wwns, image, vif_uuid, config_drive_sha256, now)
    require(storage_mode == 'raid1', 'DEPLOY_EXPLICIT_TARGET_MODE_REQUIRED')
    require(isinstance(os_wwns, list) and len(os_wwns) == 2 and isinstance(data_wwns, list)
            and all(isinstance(w, str) and bool(w) for w in os_wwns + data_wwns), 'DEPLOY_RAID1_REQUIRES_TWO_OS_MEMBERS')
    disks = inventory_disks(report, now)
    requested = os_wwns + data_wwns
    require(len(requested) == len(set(requested)) and set(requested) == {d['wwn'] for d in disks}, 'DEPLOY_ROLE_COVERAGE')
    require(isinstance(image, dict) and isinstance(report.get('cpu'), dict)
            and report['cpu'].get('architecture') == image.get('architecture'), 'DEPLOY_ARCHITECTURE_MISMATCH')
    expiry = min(now + timedelta(minutes=30), instant(report['captured_at']) + timedelta(minutes=30))
    require(expiry > now, 'DEPLOY_INVENTORY_EXPIRED')
    plan = {'schema_version': RAID_SCHEMA, 'plan_id': str(uuid.uuid4()), 'node_uuid': report['node_uuid'],
            'created_at': stamp(now), 'expires_at': stamp(expiry), 'inventory_captured_at': report['captured_at'],
            'inventory_run_id': report['run_id'], 'inventory_sha256': digest(report),
            'storage_mode': storage_mode, 'raid_stage': 'already-verified',
            'members': {r: [{k: d[k] for k in IDENTITY} for d in disks if d['wwn'] in selected]
                        for r, selected in (('os', os_wwns), ('data', data_wwns))},
            'image': deepcopy(image), 'vif_uuid': vif_uuid, 'config_drive_sha256': config_drive_sha256,
            'raid_observation': deepcopy(raid_observation), 'image_rootfs_uuid': image_rootfs_uuid}
    plan.update(raid_derived(plan))
    plan['plan_sha256'] = digest(plan)
    verify_os_deploy(plan, now)
    return plan


def verify_os_deploy(plan, now=None):
    now = checked_now(now)
    require(isinstance(plan, dict), 'DEPLOY_PLAN_REQUIRED')
    if plan.get('storage_mode') == 'direct':
        return verify_direct(plan, now)
    require(plan.get('schema_version') == RAID_SCHEMA
            and set(plan) == KEYS | {'raid_observation', 'image_rootfs_uuid'}, 'DEPLOY_RAID_PLAN_SCHEMA')
    require(plan.get('plan_sha256') == digest({k: v for k, v in plan.items() if k != 'plan_sha256'}), 'DEPLOY_PLAN_DIGEST')
    for key in ('plan_id', 'node_uuid', 'inventory_run_id'):
        checked_uuid(plan.get(key))
    require(hex_digest(plan.get('inventory_sha256'), 64), 'DEPLOY_INVENTORY_DIGEST')
    captured, created, expiry = (instant(plan.get(k)) for k in ('inventory_captured_at', 'created_at', 'expires_at'))
    require(captured - timedelta(seconds=60) <= created <= now + timedelta(seconds=60)
            and created < expiry <= min(created, captured) + timedelta(minutes=30) and now < expiry,
            'DEPLOY_PLAN_EXPIRED_OR_INVALID_TIME')
    for key, value in raid_derived(plan).items():
        require(plan.get(key) == value and type(plan.get(key)) is type(value), 'DEPLOY_DERIVED_FIELDS_CHANGED')
    observed = instant(plan['raid_observation']['captured_at'])
    require(now - timedelta(minutes=30) <= observed <= created + timedelta(seconds=60)
            and observed >= captured - timedelta(seconds=60), 'DEPLOY_RAID_OBSERVATION_STALE')
    return plan
