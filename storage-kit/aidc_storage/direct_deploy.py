"""Pure explicit single-OS-disk deployment plan; no erase/RAID/API operations.

Separate from the existing erase/RAID profile schema. Choosing this branch is
explicit, never a fallback when an expected RAID member is missing. Digests
bind inputs, not authority, retirement, attestation or production qualification.
"""
from copy import deepcopy
from datetime import timedelta
import re
import uuid
from .core import (IDENTITY, checked_now, checked_uuid, digest, instant,
                   inventory_disks, require, stamp)

SCHEMA = 'aidc-direct-os-deploy/v1'
RESERVE = 64 * 1024**2
FORBIDDEN = ['raid-create-during-deploy', 'global-raid-delete', 'data-erase', 'data-format',
             'automatic-erase-fallback', 'automatic-raid-to-direct-fallback']
KEYS = {'schema_version', 'plan_id', 'node_uuid', 'created_at', 'expires_at', 'inventory_captured_at',
        'inventory_run_id', 'inventory_sha256', 'storage_mode', 'raid_stage', 'members', 'image', 'vif_uuid',
        'config_drive_sha256', 'root_device', 'instance_info', 'data_owner', 'raid_commands', 'erase_commands',
        'data_format_authorized', 'qualified', 'execution_authorized', 'forbidden_operations', 'plan_sha256'}


def hex_digest(value, length):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{%d}' % length, value)


def identity(value):
    require(isinstance(value, dict) and set(value) == set(IDENTITY), 'DIRECT_IDENTITY_SHAPE')
    require(all(isinstance(value[k], str) and re.fullmatch(r'[A-Za-z0-9_.:+-]{1,256}', value[k])
                for k in ('wwn', 'serial')), 'DIRECT_STABLE_ID_REQUIRED')
    require(isinstance(value['model'], str) and bool(value['model'].strip())
            and value['transport'] in ('nvme', 'sata')
            and type(value['size_bytes']) is int and value['size_bytes'] > 0, 'DIRECT_IDENTITY_INVALID')


def derived(plan):
    require(plan.get('storage_mode') == 'direct' and plan.get('raid_stage') == 'not-required',
            'DIRECT_MODE_REQUIRED_NO_RAID_FALLBACK')
    members = plan.get('members')
    require(isinstance(members, dict) and set(members) == {'os', 'data'}
            and isinstance(members['os'], list) and len(members['os']) == 1
            and isinstance(members['data'], list), 'DIRECT_REQUIRES_EXACTLY_ONE_OS_DISK')
    all_disks = members['os'] + members['data']
    for disk in all_disks:
        identity(disk)
    require(all(len({d[key] for d in all_disks}) == len(all_disks) for key in ('wwn', 'serial')),
            'DIRECT_DUPLICATE_DISK_IDENTITY')
    image = plan.get('image')
    require(isinstance(image, dict) and set(image) == {'id', 'sha512', 'architecture', 'virtual_size_bytes'},
            'DIRECT_IMAGE_SHAPE')
    checked_uuid(image['id'])
    require(hex_digest(image['sha512'], 128) and image['architecture'] == 'x86_64', 'DIRECT_IMAGE_IDENTITY')
    require(type(image['virtual_size_bytes']) is int and image['virtual_size_bytes'] > 0
            and image['virtual_size_bytes'] + RESERVE <= members['os'][0]['size_bytes'],
            'DIRECT_IMAGE_DOES_NOT_FIT_OS_DISK')
    checked_uuid(plan.get('vif_uuid'))
    require(hex_digest(plan.get('config_drive_sha256'), 64), 'DIRECT_CONFIGDRIVE_DIGEST')
    return {'root_device': {key: members['os'][0][key] for key in ('wwn', 'serial')},
            'instance_info': {'image_source': image['id'], 'image_type': 'whole-disk',
                              'root_device': {key: members['os'][0][key] for key in ('wwn', 'serial')},
                              'capabilities': {'boot_mode': 'uefi'}},
            'data_owner': 'ansible', 'raid_commands': [], 'erase_commands': [],
            'forbidden_operations': list(FORBIDDEN),
            'data_format_authorized': False, 'qualified': False, 'execution_authorized': False}


def prepare_direct(report, storage_mode, os_wwns, data_wwns, image, vif_uuid, config_drive_sha256, now=None):
    now = checked_now(now)
    require(storage_mode == 'direct', 'DIRECT_MODE_REQUIRED_NO_RAID_FALLBACK')
    require(isinstance(os_wwns, list) and len(os_wwns) == 1 and isinstance(data_wwns, list)
            and all(isinstance(w, str) and bool(w) for w in os_wwns + data_wwns),
            'DIRECT_REQUIRES_EXACTLY_ONE_OS_DISK')
    disks = inventory_disks(report, now)
    requested = os_wwns + data_wwns
    require(len(requested) == len(set(requested)) and set(requested) == {d['wwn'] for d in disks},
            'DIRECT_EXPLICIT_ROLES_MUST_COVER_ALL_DISKS')
    require(isinstance(image, dict) and isinstance(report.get('cpu'), dict)
            and report['cpu'].get('architecture') == image.get('architecture'), 'DIRECT_ARCHITECTURE_MISMATCH')
    expiry = min(now + timedelta(minutes=30), instant(report['captured_at']) + timedelta(minutes=30))
    require(expiry > now, 'DIRECT_INVENTORY_EXPIRED')
    plan = {'schema_version': SCHEMA, 'plan_id': str(uuid.uuid4()), 'node_uuid': report['node_uuid'],
            'created_at': stamp(now), 'expires_at': stamp(expiry),
            'inventory_captured_at': report['captured_at'], 'inventory_run_id': report['run_id'],
            'inventory_sha256': digest(report), 'storage_mode': storage_mode, 'raid_stage': 'not-required',
            'members': {role: [{k: d[k] for k in IDENTITY} for d in disks if d['wwn'] in selected]
                        for role, selected in (('os', os_wwns), ('data', data_wwns))},
            'image': deepcopy(image), 'vif_uuid': vif_uuid, 'config_drive_sha256': config_drive_sha256}
    plan.update(derived(plan))
    plan['plan_sha256'] = digest(plan)
    verify_direct(plan, now)
    return plan


def verify_direct(plan, now=None):
    now = checked_now(now)
    require(isinstance(plan, dict) and plan.get('schema_version') == SCHEMA, 'DIRECT_PLAN_SCHEMA')
    require(set(plan) == KEYS, 'DIRECT_PLAN_FIELDS')
    require(plan.get('plan_sha256') == digest({k: v for k, v in plan.items() if k != 'plan_sha256'}),
            'DIRECT_PLAN_DIGEST')
    for key in ('plan_id', 'node_uuid', 'inventory_run_id'):
        checked_uuid(plan.get(key))
    require(hex_digest(plan.get('inventory_sha256'), 64), 'DIRECT_INVENTORY_DIGEST')
    captured, created, expiry = (instant(plan.get(k)) for k in ('inventory_captured_at', 'created_at', 'expires_at'))
    require(captured - timedelta(seconds=60) <= created <= now + timedelta(seconds=60)
            and created < expiry <= min(created, captured) + timedelta(minutes=30)
            and now < expiry, 'DIRECT_PLAN_EXPIRED_OR_INVALID_TIME')
    for key, value in derived(plan).items():
        require(plan.get(key) == value and type(plan.get(key)) is type(value), 'DIRECT_DERIVED_FIELDS_CHANGED')
    return plan


def verify_inventory_binding(plan, report, now=None):
    """Caller MUST verify_direct/verify_os_deploy first, then bind observation.

    Timestamps/digests do not authenticate the plan or attest current hardware.
    """
    now = checked_now(now)
    disks = inventory_disks(report, now)
    require(report['node_uuid'] == plan['node_uuid'] and isinstance(report.get('cpu'), dict)
            and report['cpu'].get('architecture') == plan['image']['architecture'], 'DEPLOY_INVENTORY_NODE_OR_ARCH_CHANGED')
    require(instant(report['captured_at']) >= instant(plan['inventory_captured_at']), 'DEPLOY_OLDER_INVENTORY')
    if report['run_id'] == plan['inventory_run_id']:
        require(digest(report) == plan['inventory_sha256'], 'DEPLOY_SAME_RUN_INVENTORY_CHANGED')
    expected = sorted(plan['members']['os'] + plan['members']['data'], key=lambda d: d['wwn'])
    require([{k: d[k] for k in IDENTITY} for d in disks] == expected, 'DEPLOY_LIVE_DISK_IDENTITY_OR_SET_CHANGED')
