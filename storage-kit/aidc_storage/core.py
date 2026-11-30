"""Fail-closed, transport-independent planning. This module cannot touch devices."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import uuid

PLAN = 'aidc-storage-plan/v1'
PROFILE = 'aidc-storage-profile/v1'
METHODS = {
    'nvme_sanitize_block_erase': 'nvme',
    'nvme_sanitize_crypto_erase': 'nvme',
    'nvme_format_user_data_erase': 'nvme',
    'nvme_format_crypto_erase': 'nvme',
    'ata_sanitize_block_erase': 'sata',
    'ata_sanitize_crypto_erase': 'sata',
}
IDENTITY = ('wwn', 'serial', 'model', 'size_bytes', 'transport')


class Blocked(ValueError):
    """Invalid/ambiguous input; do not retry with a weaker policy."""


def sata_model_matches(identify_model, inventory_model):
    if not isinstance(identify_model, str) or not isinstance(inventory_model, str):
        return False
    ident, inv = identify_model.strip(), inventory_model.strip()
    return bool(ident and inv) and (ident == inv or
            (len(ident) > 16 and len(inv) <= 16 and ident[:16].strip() == inv))


def require(condition, message):
    if not condition:
        raise Blocked(message)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=True, allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def instant(value):
    require(isinstance(value, str), 'Missing timestamp')
    try:
        result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError as error:
        raise Blocked('Invalid timestamp') from error
    require(result.tzinfo is not None, 'Timezone required')
    return result.astimezone(timezone.utc)


def stamp(value):
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def checked_now(value=None):
    value = value if value is not None else datetime.now(timezone.utc)
    require(isinstance(value, datetime) and value.tzinfo is not None
            and value.utcoffset() is not None, 'Timezone-aware current time required')
    return value.astimezone(timezone.utc)


def checked_uuid(value):
    try:
        result = uuid.UUID(str(value))
    except (ValueError, AttributeError) as error:
        raise Blocked('Invalid UUID') from error
    require(result.int != 0 and str(result) == value, 'Canonical non-nil UUID required')
    return value


def validate_profile(profile):
    require(isinstance(profile, dict) and profile.get('schema_version') == PROFILE,
            'Unknown profile schema')
    require(isinstance(profile.get('id'), str) and bool(profile['id'].strip()), 'Profile ID required')
    require(type(profile.get('version')) is int and profile['version'] > 0, 'Profile version required')
    roles = profile.get('roles')
    require(isinstance(roles, dict) and set(roles) == {'os', 'data'}, 'Explicit os/data roles required')
    for role, spec in roles.items():
        require(isinstance(spec, dict), 'Invalid role')
        require(type(spec.get('count')) is int and spec['count'] >= 0, 'Invalid role count')
        selector = spec.get('selector')
        require(isinstance(selector, dict) and bool(selector), 'Explicit selector required')
        require(set(selector) <= {'transport', 'model', 'min_size_bytes', 'max_size_bytes'},
                'Unknown selector; paths/order are forbidden')
        for key in ('transport', 'model'):
            if key in selector:
                require(isinstance(selector[key], str) and bool(selector[key]), 'Invalid selector value')
        for key in ('min_size_bytes', 'max_size_bytes'):
            if key in selector:
                require(type(selector[key]) is int and selector[key] > 0, 'Invalid size bound')
        require(selector.get('min_size_bytes', 0) <= selector.get('max_size_bytes', 2**128),
                'Inverted size bounds')
        methods = spec.get('erase_methods')
        require(isinstance(methods, list) and bool(methods)
                and all(isinstance(m, str) and m in METHODS for m in methods)
                and len(set(methods)) == len(methods), 'Invalid method preference list')
    erase_only = profile.get('os_raid') == 'none'
    require((erase_only and roles['os']['count'] == 0)
            or (roles['os']['count'] == 2 and profile.get('os_raid') == '1'),
            'Expected two OS RAID1 members or zero OS members for erase-only')
    data_raid = profile.get('data_raid')
    require(data_raid in ('none', '0', '1', '5', '6', '10', 'jbod'), 'Invalid data RAID')
    count = roles['data']['count']
    minimum = {'none': 0, '0': 2, '1': 2, '5': 3, '6': 4, '10': 4, 'jbod': 1}[data_raid]
    require((erase_only and data_raid == 'none' and count > 0)
            or (not erase_only and (data_raid != 'none' or count == 0) and count >= minimum),
            'Data count/RAID mismatch')
    require(data_raid != '10' or count % 2 == 0, 'RAID10 requires an even count')


def inventory_disks(report, now):
    now = checked_now(now)
    require(isinstance(report, dict) and report.get('schema_version') == 'aidc-hardware-inventory/v1',
            'Expected W-07 inventory report, not artifact envelope')
    checked_uuid(report.get('node_uuid'))
    checked_uuid(report.get('run_id'))
    age = (now - instant(report.get('captured_at'))).total_seconds()
    require(-60 <= age <= 1800, 'Stale or future inventory')
    require(isinstance(report.get('coverage'), dict), 'Invalid coverage container')
    require(report['coverage'].get('disks') == 'complete', 'Incomplete disk coverage')
    require(isinstance(report.get('disks'), dict), 'Invalid disk section container')
    disks = report['disks'].get('devices')
    require(isinstance(disks, list) and bool(disks), 'No disks')
    require(report['disks'].get('status') == 'complete', 'Incomplete disk section')
    for disk in disks:
        require(isinstance(disk, dict), 'Invalid disk')
        require(all(isinstance(disk.get(k), str) and bool(disk[k].strip())
                    for k in ('wwn', 'serial', 'model', 'transport')), 'Missing stable disk identity')
        require(type(disk.get('size_bytes')) is int and disk['size_bytes'] > 0, 'Invalid disk size')
        require(disk.get('status') == 'complete' and disk.get('read_only') is False
                and disk.get('removable') is False, 'Unsafe/incomplete disk')
    for field in ('wwn', 'serial'):
        require(len({d[field] for d in disks}) == len(disks), 'Duplicate disk ' + field)
    return sorted(disks, key=lambda d: d['wwn'])


def matches(disk, selector):
    return (all(disk[k] == selector[k] for k in ('transport', 'model') if k in selector)
            and selector.get('min_size_bytes', 0) <= disk['size_bytes']
            <= selector.get('max_size_bytes', 2**128))


def compile_plan(report, profile, mode, bindings=None, now=None):
    now = checked_now(now)
    validate_profile(profile)
    require(mode in ('full-recycle', 'os-reinstall', 'erase-only'), 'Explicit operation mode required')
    require((mode == 'erase-only') == (profile['os_raid'] == 'none'), 'Profile/mode mismatch')
    require(mode != 'erase-only' or bindings is not None, 'Erase-only requires explicit WWN bindings')
    disks = inventory_disks(report, now)
    if bindings is not None:
        require(isinstance(bindings, dict) and set(bindings) == {'os', 'data'}, 'Invalid role bindings')
        require(all(isinstance(v, list) and all(isinstance(w, str) for w in v)
                    for v in bindings.values()), 'Bindings must be WWN lists')
        all_wwns = bindings['os'] + bindings['data']
        require(len(all_wwns) == len(set(all_wwns)) and set(all_wwns) == {d['wwn'] for d in disks},
                'Bindings must cover each disk exactly once')
    members = {'os': [], 'data': []}
    for disk in disks:
        candidates = [role for role, spec in profile['roles'].items()
                      if spec['count'] and matches(disk, spec['selector'])
                      and (bindings is None or disk['wwn'] in bindings[role])]
        require(len(candidates) == 1, 'Unassigned or ambiguous disk: ' + disk['wwn'])
        role = candidates[0]
        selected = mode in ('full-recycle', 'erase-only') or role == 'os'
        method = None
        if selected:
            caps = disk.get('erase_capabilities', {})
            require(isinstance(caps, dict), 'Invalid erase capability container')
            require(caps.get('status') == 'complete', 'Incomplete erase capabilities')
            available = caps.get('methods', {})
            require(isinstance(available, dict), 'Invalid method container')
            method = next((m for m in profile['roles'][role]['erase_methods']
                           if METHODS[m] == disk['transport'] and available.get(m) == 'supported'), None)
            require(method is not None, 'No explicitly allowed supported method: ' + disk['wwn'])
        members[role].append({**{k: disk[k] for k in IDENTITY}, 'role': role,
                              'erase_selected': selected, 'erase_method': method})
    for role in members:
        require(len(members[role]) == profile['roles'][role]['count'], 'Role count mismatch: ' + role)
    expiry = min(now + timedelta(minutes=30), instant(report['captured_at']) + timedelta(minutes=30))
    require(expiry > now, 'Inventory freshness exhausted')
    plan = {'schema_version': PLAN, 'plan_id': str(uuid.uuid4()),
            'node_uuid': report['node_uuid'], 'inventory_run_id': report['run_id'],
            'inventory_sha256': digest(report), 'inventory_captured_at': report['captured_at'],
            'profile_sha256': digest(profile),
            'profile_id': profile['id'], 'profile_version': profile['version'],
            'mode': mode, 'created_at': stamp(now), 'expires_at': stamp(expiry),
            'members': members, 'os_raid': profile['os_raid'], 'data_raid': profile['data_raid'],
            'data_owner': 'none' if mode == 'erase-only' else 'ansible', 'executable': False, 'qualified': False,
            'forbidden_operations': ['global-raid-delete', 'global-metadata-wipe',
                                     'implicit-format', 'automatic-erase-fallback']
            + (['data-erase', 'data-raid-create', 'data-format'] if mode == 'os-reinstall' else [])
            + (['os-raid-create', 'data-raid-create', 'data-format', 'ansible-handoff']
               if mode == 'erase-only' else []),
            'requires': ['external-authorization', 'exclusive-operator-window',
                         'qualified-version-pinned-ipa-adapter', 'live-identity-and-usage-check',
                         'controller-and-namespace-scope-check', 'scoped-teardown-and-cleaning',
                         'per-device-completion-evidence']}
    plan['plan_sha256'] = digest(plan)
    return plan


def verify_current(plan, report, profile, now=None):
    now = checked_now(now)
    require(isinstance(plan, dict) and plan.get('schema_version') == PLAN, 'Unknown plan schema')
    body = {k: v for k, v in plan.items() if k != 'plan_sha256'}
    require(plan.get('plan_sha256') == digest(body), 'Plan hash mismatch')
    require(plan.get('executable') is False and plan.get('qualified') is False,
            'Candidate flags changed; no live executor exists')
    checked_uuid(plan.get('plan_id'))
    checked_uuid(plan.get('inventory_run_id'))
    require(isinstance(report, dict), 'Invalid report container')
    created, expiry = instant(plan.get('created_at')), instant(plan.get('expires_at'))
    require(created <= now < expiry, 'Plan expired/future')
    require(expiry <= created + timedelta(minutes=30)
            and expiry <= instant(plan.get('inventory_captured_at')) + timedelta(minutes=30),
            'Plan freshness window extended')
    require(plan['node_uuid'] == report.get('node_uuid'), 'Node mismatch')
    require(plan['profile_sha256'] == digest(profile), 'Profile drift')
    # Recompile against a fresh observation. Paths/run IDs may differ; identities,
    # methods, roles and scope cannot change. This is not a host attestation.
    members = plan.get('members')
    require(isinstance(members, dict) and set(members) == {'os', 'data'}, 'Invalid plan members')
    require(all(isinstance(v, list) and all(isinstance(d, dict) and isinstance(d.get('wwn'), str)
                for d in v) for v in members.values()), 'Invalid plan member entries')
    bindings = {r: [d['wwn'] for d in members[r]] for r in ('os', 'data')}
    fresh = compile_plan(report, profile, plan['mode'], bindings, now)
    for field in ('mode', 'members', 'os_raid', 'data_raid', 'data_owner', 'requires', 'forbidden_operations',
                  'profile_id', 'profile_version'):
        require(fresh[field] == plan[field], 'Live inventory/plan drift: ' + field)


def validate_derivation(plan):
    require(isinstance(plan, dict) and plan.get('schema_version') == PLAN, 'Invalid candidate plan')
    require(plan.get('plan_sha256') == digest({k: v for k, v in plan.items() if k != 'plan_sha256'}),
            'Candidate derivation hash mismatch')
    erase_only = plan.get('mode') == 'erase-only'
    require(plan.get('executable') is False and plan.get('qualified') is False
            and plan.get('os_raid') == ('none' if erase_only else '1')
            and plan.get('data_owner') == ('none' if erase_only else 'ansible'), 'Unsafe candidate flags')
    require(plan.get('mode') in ('full-recycle', 'os-reinstall', 'erase-only'), 'Invalid candidate mode')
    members = plan.get('members')
    require(isinstance(members, dict) and set(members) == {'os', 'data'}
            and isinstance(members['os'], list) and len(members['os']) == (0 if erase_only else 2)
            and isinstance(members['data'], list), 'Invalid candidate members')
    require(not erase_only or (bool(members['data']) and plan.get('data_raid') == 'none'),
            'Erase-only must select disks without creating RAID')
    ids, serials = [], []
    for role in ('os', 'data'):
        for member in members[role]:
            require(isinstance(member, dict) and member.get('role') == role
                    and isinstance(member.get('wwn'), str) and bool(member['wwn'])
                    and isinstance(member.get('serial'), str) and bool(member['serial']), 'Invalid member identity')
            selected = role == 'os' or plan['mode'] in ('full-recycle', 'erase-only')
            require(member.get('erase_selected') is selected, 'Candidate erase scope mismatch')
            ids.append(member['wwn'])
            serials.append(member['serial'])
    require(len(ids) == len(set(ids)) and len(serials) == len(set(serials)), 'Duplicate candidate identity')


def os_raid_config(plan):
    """Candidate Ironic config. NEVER combined with global delete_configuration."""
    require(plan.get('mode') != 'erase-only', 'Erase-only forbids OS RAID')
    validate_derivation(plan)
    return {'logical_disks': [{'controller': 'software', 'raid_level': '1', 'size_gb': 'MAX',
                              'physical_disks': [{'wwn': d['wwn'], 'serial': d['serial']}
                                                 for d in plan['members']['os']]}]}


def ansible_handoff(plan):
    require(plan.get('mode') != 'erase-only', 'Erase-only forbids Ansible handoff')
    validate_derivation(plan)
    preserve = plan['mode'] == 'os-reinstall'
    return {'schema_version': 'aidc-data-storage-handoff/v1', 'node_uuid': plan['node_uuid'],
            'plan_sha256': plan['plan_sha256'], 'owner': 'ansible', 'executable': False,
            'raid_level': plan['data_raid'], 'members': deepcopy(plan['members']['data']),
            'forbidden_os_members': deepcopy(plan['members']['os']),
            'action': 'validate-existing-only' if preserve else 'prepare-after-os-acceptance',
            'preserve_existing_data': preserve, 'format_authorized': False,
            'recreate_existing_array': False,
            'prerequisites': ['os-boot-accepted', 'live-disk-identity-match',
                              'exclude-all-os-member-descendants', 'separate-destructive-approval']}


def simulate(plan, report, profile, failure_at=None, event=None, now=None):
    """Pure simulation. Not an approval service, wipe proof or restartable job."""
    now = now or datetime.now(timezone.utc)
    verify_current(plan, report, profile, now)
    selected = [d for role in ('os', 'data') for d in plan['members'][role] if d['erase_selected']]
    require(failure_at is None or type(failure_at) is int and 1 <= failure_at <= len(selected),
            'Invalid simulated failure index')
    emit = event or (lambda record: None)
    result = {'schema_version': 'aidc-storage-simulation/v1', 'plan_sha256': plan['plan_sha256'],
              'inventory_run_id': report['run_id'], 'inventory_sha256': digest(report),
              'verified_at': stamp(now),
              'simulation': True, 'hardware_actions_executed': False, 'qualified': False,
              'status': 'running', 'results': [], 'os_raid_created': False,
              'os_raid_simulated': False, 'data_handoff_ready': False}
    emit({'stage': 'preflight', 'event': 'passed', 'simulation': True})
    for index, disk in enumerate(selected, 1):
        emit({'stage': 'erase', 'event': 'start', 'index': index, 'total': len(selected),
              'role': disk['role'], 'method': disk['erase_method'], 'simulation': True})
        uncertain = index == failure_at
        result['results'].append({'wwn': disk['wwn'], 'serial': disk['serial'],
                                  'method': disk['erase_method'],
                                  'status': 'simulated-uncertain' if uncertain else 'simulated-completed'})
        if uncertain:
            result['status'] = 'blocked-uncertain'
            emit({'stage': 'erase', 'event': 'uncertain-stop', 'index': index, 'simulation': True})
            return result
        emit({'stage': 'erase', 'event': 'done', 'index': index, 'simulation': True})
    if plan['mode'] == 'erase-only':
        result.update(status='simulated-completed')
        return result
    result.update(status='simulated-completed', os_raid_simulated=True, data_handoff_ready=True,
                  target_raid_config=os_raid_config(plan), ansible_handoff=ansible_handoff(plan))
    emit({'stage': 'os-raid', 'event': 'simulated', 'simulation': True})
    # No OS deployment or Ansible execution is claimed by this simulator.
    emit({'stage': 'handoff', 'event': 'prepared-not-executed', 'simulation': True})
    return result
