"""Opt-in Ironic registration, without running a hardware lifecycle action.

The SSH bridge supplies REQUEST through standard input. Credentials exist only
in that input, process memory and Ironic's driver_info. Never pass them through
the older CLI helper, exception text, operation receipts or emitted results.
"""
import hashlib
import ipaddress
import json
import logging
import os
import re
import subprocess
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


RECEIPT_ROOT = Path('/root/ironic-lifecycle/node-demo-onboarding')
OPENRC = '/etc/kolla/admin-openrc-system.sh'
IDENTITY_KEYS = {'nodeUuid', 'displayName', 'nodeName', 'bmcAddress',
                 'bmcUsername', 'bmcPassword', 'redfishSystemId', 'mac', 'ip',
                 'verifyCa', 'bootInterface'}


class RegistrationError(Exception):
    """Only fixed, non-secret reason identifiers may escape the adapter."""


def require(condition, reason):
    if not condition:
        raise RegistrationError(reason)


def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def canonical_uuid(value):
    require(isinstance(value, str), 'INVALID_NODE_UUID')
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise RegistrationError('INVALID_NODE_UUID') from None
    require(str(parsed) == value and parsed.int != 0, 'INVALID_NODE_UUID')
    return value


def private_v4(value, reason):
    require(isinstance(value, str), reason)
    try:
        address = ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        raise RegistrationError(reason) from None
    require(address.is_private and not (address.is_loopback or
            address.is_link_local or address.is_multicast or
            address.is_unspecified or address.is_reserved), reason)
    # is_private also includes documentation addresses on some Python versions.
    require(any(address in ipaddress.IPv4Network(network) for network in
                ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')), reason)
    return str(address)


def bmc_url(value):
    require(isinstance(value, str) and len(value) <= 128 and
            not any(ord(c) < 33 or ord(c) == 127 for c in value),
            'INVALID_BMC_ADDRESS')
    try:
        parts = urlsplit(value)
        require(parts.scheme == 'https' and parts.username is None and
                parts.password is None and parts.path in ('', '/') and
                not parts.query and not parts.fragment, 'INVALID_BMC_ADDRESS')
        host = private_v4(parts.hostname, 'INVALID_BMC_ADDRESS')
        port = parts.port
        require(port is None or 1 <= port <= 65535, 'INVALID_BMC_ADDRESS')
        authority = host + (':' + str(port) if port not in (None, 443) else '')
        require(parts.netloc in (host, host + ':443', authority),
                'INVALID_BMC_ADDRESS')
    except (ValueError, TypeError):
        raise RegistrationError('INVALID_BMC_ADDRESS') from None
    return 'https://' + authority


def validate_identity(value, credentials=False):
    require(isinstance(value, dict) and set(value) <= IDENTITY_KEYS,
            'INVALID_ENROLLMENT_IDENTITY')
    result = dict(value)
    result['bootInterface'] = value.get('bootInterface', 'redfish-virtual-media')
    require(result['bootInterface'] in ('redfish-virtual-media', 'ipxe', 'pxe'), 'INVALID_BOOT_INTERFACE')
    result['nodeUuid'] = canonical_uuid(value.get('nodeUuid'))
    name = value.get('nodeName')
    require(isinstance(name, str) and
            re.fullmatch(r'[a-z][a-z0-9-]{0,62}', name) is not None,
            'INVALID_NODE_NAME')
    display = value.get('displayName')
    require(isinstance(display, str) and 1 <= len(display) <= 80 and
            display == display.strip() and
            not any(ord(c) < 32 or ord(c) == 127 for c in display),
            'INVALID_DISPLAY_NAME')
    result['bmcAddress'] = bmc_url(value.get('bmcAddress'))
    system = value.get('redfishSystemId')
    require(isinstance(system, str) and len(system) <= 256 and
            re.fullmatch(r'/redfish/v1/Systems/[A-Za-z0-9._~-]+', system)
            is not None and system.rsplit('/', 1)[1] not in ('.', '..'),
            'INVALID_REDFISH_SYSTEM_ID')
    mac = value.get('mac')
    require(isinstance(mac, str) and re.fullmatch(
        r'[0-9a-f]{2}(?::[0-9a-f]{2}){5}', mac) is not None and
        int(mac[:2], 16) & 1 == 0 and mac != '00:00:00:00:00:00',
        'INVALID_MAC')
    result['ip'] = private_v4(value.get('ip'), 'INVALID_FIXED_IP')
    require(type(value.get('verifyCa')) is bool, 'INVALID_CA_OPTION')
    if credentials:
        for key, bound in (('bmcUsername', 128), ('bmcPassword', 1024)):
            secret = value.get(key)
            require(isinstance(secret, str) and 1 <= len(secret) <= bound and
                    not any(ord(c) < 32 or ord(c) == 127 for c in secret),
                    'INVALID_BMC_CREDENTIALS')
    return result


def service_profile(profile):
    require(isinstance(profile, dict), 'INVALID_SERVICE_PROFILE')
    result = {}
    for key in ('kernel', 'ramdisk'):
        try:
            result[key] = canonical_uuid(profile.get(key))
        except RegistrationError:
            raise RegistrationError('INVALID_SERVICE_PROFILE') from None
    return result


def safe_identity(identity, profile):
    """Immutable receipt identity; no BMC address, username or password."""
    return {key: identity[key] for key in
            ('nodeUuid', 'nodeName', 'displayName', 'mac', 'ip', 'verifyCa')} | {
        'bmcAddressSha256': hashlib.sha256(
            identity['bmcAddress'].encode()).hexdigest(),
        'redfishSystemIdSha256': hashlib.sha256(
            identity['redfishSystemId'].encode()).hexdigest(),
        'kernel': profile['kernel'], 'ramdisk': profile['ramdisk'],
        **({'bootInterface': identity['bootInterface']} if identity.get('bootInterface', 'redfish-virtual-media') != 'redfish-virtual-media' else {})}


def openrc_environment():
    """Source one fixed OpenRC; capture credentials in memory, never argv/logs."""
    environment = {key: value for key, value in os.environ.items()
                   if not key.startswith('OS_') and key not in
                   ('BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4')}
    try:
        process = subprocess.run(
            ['/bin/bash', '--noprofile', '--norc', '-c',
             'set +x; source /etc/kolla/admin-openrc-system.sh '
             '>/dev/null 2>&1 || exit 90; exec /usr/bin/env -0'],
            env=environment, capture_output=True, timeout=30, check=False)
        require(process.returncode == 0 and len(process.stdout) <= 1024 * 1024,
                'OPENSTACK_AUTH_ENVIRONMENT_UNAVAILABLE')
        values = {}
        for item in process.stdout.split(b'\0'):
            if not item.startswith(b'OS_') or b'=' not in item:
                continue
            key, value = item.split(b'=', 1)
            values[key.decode('ascii')] = value.decode('utf-8')
        return values
    except RegistrationError:
        raise
    except Exception:
        raise RegistrationError('OPENSTACK_AUTH_ENVIRONMENT_UNAVAILABLE') from None


def sdk_connection():
    """Use an explicit SDK session; no clouds.yaml or automatic write retries."""
    logging.disable(logging.CRITICAL)
    environment = openrc_environment()
    require(environment.get('OS_AUTH_TYPE', 'password') in
            ('password', 'v3password'), 'OPENSTACK_AUTH_CONFIGURATION_UNSUPPORTED')
    require(all(environment.get(key) for key in
                ('OS_AUTH_URL', 'OS_USERNAME', 'OS_PASSWORD')),
            'OPENSTACK_AUTH_CONFIGURATION_UNSUPPORTED')
    from keystoneauth1.identity import v3
    from keystoneauth1 import session
    from openstack.connection import Connection
    authentication = {key: environment[source] for key, source in
                      (('auth_url', 'OS_AUTH_URL'),
                       ('username', 'OS_USERNAME'), ('password', 'OS_PASSWORD'))}
    for source, destination in (('OS_USER_DOMAIN_ID', 'user_domain_id'),
                                ('OS_USER_DOMAIN_NAME', 'user_domain_name')):
        if environment.get(source):
            authentication[destination] = environment[source]
    if environment.get('OS_SYSTEM_SCOPE'):
        authentication['system_scope'] = environment['OS_SYSTEM_SCOPE']
    else:
        for source, destination in (
                ('OS_PROJECT_ID', 'project_id'), ('OS_PROJECT_NAME', 'project_name'),
                ('OS_PROJECT_DOMAIN_ID', 'project_domain_id'),
                ('OS_PROJECT_DOMAIN_NAME', 'project_domain_name')):
            if environment.get(source):
                authentication[destination] = environment[source]
    auth = v3.Password(**authentication)
    sdk_session = session.Session(auth=auth,
                                  verify=environment.get('OS_CACERT') or True,
                                  timeout=60, connect_retries=0)
    return Connection(session=sdk_session,
                      region_name=environment.get('OS_REGION_NAME'),
                      interface=environment.get('OS_INTERFACE', 'internal'),
                      baremetal_api_version='1.95', connect_retries=0,
                      status_code_retries=0)


def field(resource, key, default=None):
    if isinstance(resource, dict):
        return resource.get(key, default)
    return getattr(resource, key, default)


def resource_id(resource):
    return field(resource, 'id') or field(resource, 'uuid')


def secure_directory(path, create=False):
    path = Path(path).absolute()
    for parent in reversed((path, *path.parents)):
        require(not parent.is_symlink(), 'ENROLLMENT_RECEIPT_PATH_INVALID')
        if parent.exists():
            require(parent.is_dir(), 'ENROLLMENT_RECEIPT_PATH_INVALID')
    if create:
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
    require(path.is_dir() and not path.is_symlink(),
            'ENROLLMENT_RECEIPT_PATH_INVALID')
    return path


def save(path, value):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
        json.dump(value, stream, sort_keys=True, ensure_ascii=True, indent=2)
        stream.flush()
        os.fsync(stream.fileno())


def load_intent(folder, identity, profile):
    secure_directory(folder)
    path = folder / 'intent.json'
    require(path.is_file() and not path.is_symlink() and
            path.stat().st_size <= 16384, 'ENROLLMENT_RECEIPT_INVALID')
    try:
        intent = json.loads(path.read_text(encoding='utf-8'))
    except Exception:
        raise RegistrationError('ENROLLMENT_RECEIPT_INVALID') from None
    require(intent.get('identity') == safe_identity(identity, profile),
            'ENROLLMENT_IDENTITY_CHANGED')
    return intent


def no_existing_identity(baremetal, identity):
    require(baremetal.find_node(identity['nodeUuid'], ignore_missing=True)
            is None, 'NODE_UUID_CONFLICT')
    require(baremetal.find_node(identity['nodeName'], ignore_missing=True)
            is None, 'NAME_CONFLICT')
    require(not list(baremetal.ports(address=identity['mac'])), 'MAC_CONFLICT')
    # Do not register the same BMC under a new node and later operate it twice.
    wanted_host = urlsplit(identity['bmcAddress']).hostname
    for index, existing in enumerate(baremetal.nodes(details=True)):
        require(index < 4096, 'NODE_CATALOG_TOO_LARGE')
        address = (field(existing, 'driver_info') or {}).get('redfish_address')
        if not address:
            continue
        try:
            existing_host = private_v4(urlsplit(address).hostname, 'IGNORED_EXISTING_BMC_FORMAT')
        except (RegistrationError, ValueError, TypeError):
            continue
        require(existing_host != wanted_host, 'BMC_ADDRESS_CONFLICT')


def enrollment_bootloader(baremetal, profile):
    """Only reuse the fixed service baseline's ESP, never BMC credentials or ISO."""
    value = profile.get('bootloader')
    if not value:
        source_id = canonical_uuid(profile.get('ipaSourceNodeUuid') or profile.get('nodeUuid'))
        source = baremetal.find_node(source_id, ignore_missing=True)
        info = field(source, 'driver_info') or {}
        # The ESP source may still carry an earlier approved ramdisk until its own next job.
        previous = profile.get('previousRamdisks') or []
        require(isinstance(previous, list), 'IPA_BASELINE_CHANGED')
        require(source is not None and resource_id(source) == source_id and
                field(source, 'name') == (profile.get('ipaSourceNodeName') or profile.get('nodeName')) and
                info.get('deploy_kernel') == profile['kernel'] and
                info.get('deploy_ramdisk') in (profile['ramdisk'], *previous),
                'IPA_BASELINE_CHANGED')
        require(not info.get('deploy_iso') and not info.get('redfish_deploy_iso'), 'PREBUILT_ISO_REQUIRES_OPERATOR')
        value = info.get('bootloader')
    require(isinstance(value, str) and bool(value) and len(value) <= 2048 and
            not any(ord(c) < 33 for c in value), 'ESP_PROFILE_REQUIRED')
    try:
        if str(uuid.UUID(value)) == value:
            return value
    except (ValueError, AttributeError):
        pass
    parts = urlsplit(value)
    require(parts.scheme in ('https', 'http', 'file') and not parts.username and not parts.password
            and not parts.query and not parts.fragment and parts.path.startswith('/') and
            (parts.scheme == 'file' or parts.hostname), 'ESP_REFERENCE_INVALID')
    return value


def enabled_boot_interface(baremetal, interface):
    driver = baremetal.get_driver('redfish')
    enabled = field(driver, 'enabled_boot_interfaces')
    require(isinstance(enabled, list) and interface in enabled, 'BOOT_INTERFACE_NOT_ENABLED')


def checked_registration(baremetal, identity, profile):
    node = baremetal.find_node(identity['nodeUuid'], ignore_missing=True)
    require(node is not None, 'ENROLLMENT_NODE_NOT_FOUND')
    require(resource_id(node) == identity['nodeUuid'] and
            field(node, 'name') == identity['nodeName'], 'ENROLLMENT_IDENTITY_CHANGED')
    driver_info = field(node, 'driver_info') or {}
    try:
        actual_bmc = bmc_url(driver_info.get('redfish_address'))
    except RegistrationError:
        raise RegistrationError('ENROLLMENT_IDENTITY_CHANGED') from None
    require(actual_bmc == identity['bmcAddress'] and
            driver_info.get('redfish_system_id') == identity['redfishSystemId'] and
            driver_info.get('deploy_kernel') == profile['kernel'] and
            driver_info.get('deploy_ramdisk') == profile['ramdisk'],
            'ENROLLMENT_IDENTITY_CHANGED')
    if profile.get('bootloader'):
        require(driver_info.get('bootloader') == profile['bootloader'] and
                not driver_info.get('deploy_iso') and not driver_info.get('redfish_deploy_iso'),
                'ENROLLMENT_BOOT_PROFILE_CHANGED')
    expected_interfaces = {'driver': 'redfish',
                           'boot_interface': identity.get('bootInterface', 'redfish-virtual-media'),
                           'deploy_interface': 'direct', 'inspect_interface': 'no-inspect',
                           'network_interface': 'flat', 'raid_interface': 'agent'}
    require(all(field(node, key) == value for key, value in
                expected_interfaces.items()), 'ENROLLMENT_CONFIGURATION_CHANGED')
    require(field(node, 'is_automated_clean_enabled') is False,
            'ENROLLMENT_CONFIGURATION_CHANGED')
    ca_value = driver_info.get('redfish_verify_ca')
    require(ca_value in (True, False, 'true', 'false', 'True', 'False') and
            (ca_value in (True, 'true', 'True')) is identity['verifyCa'],
            'ENROLLMENT_CONFIGURATION_CHANGED')
    ports = list(baremetal.ports(node_id=identity['nodeUuid'], details=True))
    require(len(ports) == 1, 'ENROLLMENT_PORT_MISSING_OR_CHANGED')
    port = ports[0]
    require(field(port, 'node_id') == identity['nodeUuid'] and
            str(field(port, 'address', '')).lower() == identity['mac'] and
            field(port, 'is_pxe_enabled') is True,
            'ENROLLMENT_PORT_MISSING_OR_CHANGED')
    return {'nodeUuid': identity['nodeUuid'], 'nodeName': identity['nodeName'],
            'displayName': identity['displayName'], 'mac': identity['mac'],
            'bmcUrl': identity['bmcAddress'], 'ip': identity['ip'],
            'provisionState': field(node, 'provision_state'), 'registered': True,
            'checkedAt': now()}


def old_identity(profile):
    """The server supplies this archived identity; never use a client target."""
    require(isinstance(profile, dict) and isinstance(profile.get('oldNode'), dict),
            'OLD_NODE_PROFILE_UNAVAILABLE')
    value = profile['oldNode']
    require(set(value) == {'nodeUuid', 'nodeName', 'mac'}, 'OLD_NODE_PROFILE_INVALID')
    node_uuid = canonical_uuid(value.get('nodeUuid'))
    require(node_uuid != profile.get('nodeUuid') and
            isinstance(value.get('nodeName'), str) and
            re.fullmatch(r'[a-z][a-z0-9-]{0,62}', value['nodeName']) is not None and
            isinstance(value.get('mac'), str) and
            re.fullmatch(r'[0-9a-f]{2}(?::[0-9a-f]{2}){5}', value['mac']) is not None
            and int(value['mac'][:2], 16) & 1 == 0 and
            value['mac'] != '00:00:00:00:00:00', 'OLD_NODE_PROFILE_INVALID')
    return dict(value)


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True,
                                     separators=(',', ':')).encode()).hexdigest()


def old_node_snapshot(baremetal, identity, enrollment_only=False):
    node = baremetal.find_node(identity['nodeUuid'], ignore_missing=True)
    if node is None:
        return {**identity, 'provisionState': None, 'powerState': None,
                'portIds': [], 'snapshotDigest': None, 'eligible': False,
                'exists': False, 'reason': 'OLD_NODE_ABSENT'}
    require(resource_id(node) == identity['nodeUuid'] and
            field(node, 'name') == identity['nodeName'], 'OLD_NODE_IDENTITY_CHANGED')
    ports = list(baremetal.ports(node_id=identity['nodeUuid'], details=True))
    require(len(ports) == 1 and field(ports[0], 'node_id') == identity['nodeUuid']
            and str(field(ports[0], 'address', '')).lower() == identity['mac'],
            'OLD_NODE_PORT_IDENTITY_CHANGED')
    port = ports[0]
    port_id = canonical_uuid(resource_id(port))
    # Node deletion cascades Ironic ports/portgroups in the Ironic database. No
    # Neutron delete or hardware cleanup is performed by this adapter.
    vifs = list(baremetal.list_node_vifs(identity['nodeUuid']))
    groups = list(baremetal.port_groups(node=identity['nodeUuid'], details=True))
    busy_keys = ('instance_id', 'allocation_id', 'reservation',
                 'target_provision_state', 'target_power_state',
                 'clean_step', 'deploy_step', 'service_step')
    busy = {key: bool(field(node, key)) for key in busy_keys}
    internal = field(port, 'internal_info') or {}
    extra = field(port, 'extra') or {}
    port_bound = any(internal.get(key) for key in
                     ('tenant_vif_port_id', 'cleaning_vif_port_id',
                      'provisioning_vif_port_id')) or bool(extra.get('vif_port_id'))
    state = field(node, 'provision_state')
    power = field(node, 'power_state')
    maintenance = field(node, 'is_maintenance')
    console = field(node, 'is_console_enabled')
    protected = field(node, 'is_protected', field(node, 'protected', False))
    reason = None
    # A never-managed enrollment record may have unknown power when its BMC
    # path is invalid. Removing only that unused record does not control power.
    enrollment_record = enrollment_only is True and state in ('enroll', 'manage failed')
    if power != 'power off' and not enrollment_record:
        reason = 'OLD_NODE_MUST_BE_POWERED_OFF'
    elif state not in ('enroll', 'manageable', 'available') and not enrollment_record:
        reason = 'OLD_NODE_STATE_NOT_SAFE'
    elif any(busy.values()) or vifs or port_bound or groups or field(port, 'port_group_id'):
        reason = 'OLD_NODE_STILL_IN_USE'
    elif console is not False or protected:
        reason = 'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE'
    elif state == 'available' and maintenance is not True:
        # Whether deleting an available node is allowed is conductor policy.
        # Never change maintenance or provision state merely to force deletion.
        reason = 'OLD_AVAILABLE_NODE_REQUIRES_MAINTENANCE'
    details = {**identity, 'provisionState': state, 'powerState': power,
               'exists': True,
               'portIds': [port_id], 'maintenance': maintenance,
               'consoleEnabled': console, 'protected': bool(protected),
               'busy': busy, 'hasVifs': bool(vifs), 'portBound': bool(port_bound),
               'hasPortGroups': bool(groups), 'eligible': reason is None,
               'enrollmentRecordOnly': enrollment_record,
               'reason': reason}
    return {**details, 'snapshotDigest': digest(details)}


def old_node_request(request, connection_factory, receipt_root):
    writes_started = False
    try:
        removing = request['action'] == 'remove-old-node'
        require(not removing or request.get('authorized') is True,
                'OLD_NODE_REMOVAL_NOT_AUTHORIZED')
        identity = old_identity(request.get('profile'))
        enrollment_only = request.get('enrollmentOnly') is True
        baremetal = (connection_factory or sdk_connection)().baremetal
        if not removing:
            return {'ok': True, 'oldNode': old_node_snapshot(baremetal, identity, enrollment_only),
                    'writesStarted': False, 'checkedAt': now()}
        expected_digest = request.get('expectedDigest')
        require(isinstance(expected_digest, str) and
                re.fullmatch(r'[0-9a-f]{64}', expected_digest) is not None,
                'OLD_NODE_PREVIEW_REQUIRED')
        operation_id = canonical_uuid(request.get('operationId'))
        root = Path(receipt_root) if receipt_root is not None else RECEIPT_ROOT
        root = secure_directory(root / 'removals', create=True)
        folder = root / operation_id
        immutable = {'operationId': operation_id, 'identity': identity,
                     **({'enrollmentOnly': True} if enrollment_only else {}),
                     'expectedDigest': expected_digest, 'authorized': True,
                     'hardwareOperations': False, 'automaticRetry': False}
        if folder.exists():
            secure_directory(folder)
            intent_path = folder / 'intent.json'
            require(intent_path.is_file() and not intent_path.is_symlink() and
                    intent_path.stat().st_size <= 16384,
                    'OLD_NODE_REMOVAL_RECEIPT_INVALID')
            saved = json.loads(intent_path.read_text(encoding='utf-8'))
            require(all(saved.get(key) == value for key, value in immutable.items()),
                    'OLD_NODE_REMOVAL_IDENTITY_CHANGED')
            writes_started = (folder / '01-delete-node-intent.json').exists()
            accepted = folder / '02-delete-node-accepted.json'
            require(accepted.is_file() and not accepted.is_symlink() and
                    accepted.stat().st_size <= 16384,
                    'OLD_NODE_REMOVAL_UNKNOWN_RECONCILE')
            acceptance = json.loads(accepted.read_text(encoding='utf-8'))
            require(acceptance.get('accepted') is True and
                    acceptance.get('nodeUuid') == identity['nodeUuid'],
                    'OLD_NODE_REMOVAL_RECEIPT_INVALID')
            require(baremetal.find_node(identity['nodeUuid'], ignore_missing=True) is None
                    and not list(baremetal.ports(node_id=identity['nodeUuid'])),
                    'OLD_NODE_REMOVAL_UNKNOWN_RECONCILE')
            return {'ok': True, 'deleted': True, 'nodeUuid': identity['nodeUuid'],
                    'writesStarted': writes_started, 'reconciled': True,
                    'checkedAt': now()}
        current = old_node_snapshot(baremetal, identity, enrollment_only)
        require(current['eligible'], current['reason'] or 'OLD_NODE_NOT_ELIGIBLE')
        require(current['snapshotDigest'] == expected_digest,
                'OLD_NODE_PREVIEW_CHANGED')
        folder.mkdir(mode=0o700)
        save(folder / 'intent.json', {**immutable, 'at': now(), 'snapshot': current})
        # Recheck after claiming the immutable operation receipt, before mutation.
        immediate = old_node_snapshot(baremetal, identity, enrollment_only)
        require(immediate['eligible'] and immediate['snapshotDigest'] == expected_digest,
                'OLD_NODE_PREVIEW_CHANGED')
        save(folder / '01-delete-node-intent.json', {'at': now(),
             'nodeUuid': identity['nodeUuid'], 'portIds': current['portIds'],
             'action': 'delete-node-record', 'automaticRetry': False})
        writes_started = True
        baremetal.delete_node(identity['nodeUuid'], ignore_missing=False)
        save(folder / '02-delete-node-accepted.json', {'at': now(),
             'nodeUuid': identity['nodeUuid'], 'accepted': True})
        require(baremetal.find_node(identity['nodeUuid'], ignore_missing=True) is None
                and not list(baremetal.ports(node_id=identity['nodeUuid'])),
                'OLD_NODE_REMOVAL_UNKNOWN_RECONCILE')
        result = {'ok': True, 'deleted': True, 'nodeUuid': identity['nodeUuid'],
                  'writesStarted': True, 'checkedAt': now()}
        save(folder / 'result.json', result)
        return result
    except RegistrationError as error:
        reason = str(error)
    except Exception:
        reason = ('OLD_NODE_REMOVAL_UNKNOWN_RECONCILE' if writes_started else
                  'OLD_NODE_SERVICE_UNAVAILABLE')
    return {'ok': False, 'deleted': False, 'writesStarted': writes_started,
            'reason': reason, 'automaticRetry': False, 'checkedAt': now()}


PILOT_NODE = ('109ee51b-ae23-4b76-9e20-6adf6bbb8596', 'aidchela01')
# Idle states accept any correction; deployed/pool states accept only BMC
# credentials, CA verification and the Demo display name (no identity, no boot).
IDLE_STATES = ('enroll', 'manage failed', 'manageable', 'clean failed')
IN_USE_STATES = ('available', 'active')


def checked_edit(baremetal, identity, before):
    """Read back an edit: requested fields applied, deploy/IPA settings untouched."""
    node = baremetal.find_node(identity['nodeUuid'], ignore_missing=True)
    require(node is not None and resource_id(node) == identity['nodeUuid'] and
            field(node, 'name') == identity['nodeName'], 'REGISTRATION_IDENTITY_CHANGED')
    info = field(node, 'driver_info') or {}
    try:
        actual_bmc = bmc_url(info.get('redfish_address'))
    except RegistrationError:
        raise RegistrationError('REGISTRATION_EDIT_READBACK_MISMATCH') from None
    require(actual_bmc == identity['bmcAddress'] and
            info.get('redfish_system_id') == identity['redfishSystemId'] and
            (info.get('redfish_verify_ca') in (True, 'true', 'True')) is identity['verifyCa'] and
            field(node, 'boot_interface') == identity['bootInterface'] and
            all(info.get(key) == before.get(key) for key in
                ('deploy_kernel', 'deploy_ramdisk', 'bootloader', 'deploy_iso', 'redfish_deploy_iso')),
            'REGISTRATION_EDIT_READBACK_MISMATCH')
    ports = list(baremetal.ports(node_id=identity['nodeUuid'], details=True))
    require(len(ports) == 1 and str(field(ports[0], 'address', '')).lower() == identity['mac'],
            'REGISTRATION_EDIT_READBACK_MISMATCH')
    return {'nodeUuid': identity['nodeUuid'], 'nodeName': identity['nodeName'],
            'displayName': identity['displayName'], 'mac': identity['mac'],
            'bmcUrl': identity['bmcAddress'], 'ip': identity['ip'],
            'provisionState': field(node, 'provision_state'), 'registered': True,
            'checkedAt': now()}


def registration_request(request, connection_factory, receipt_root):
    """Administrative correction only: no lifecycle or power calls, no secrets in receipts."""
    writes_started = False
    try:
        profile = request['profile']
        pilot = (profile.get('nodeUuid'), profile.get('nodeName')) == PILOT_NODE
        require(profile.get('registeredNode') is True or pilot, 'REGISTRATION_EDIT_NOT_SUPPORTED')
        identity = validate_identity(request['identity'])
        require(identity['nodeUuid'] == profile['nodeUuid'] and
                identity['nodeName'] == profile['nodeName'], 'REGISTRATION_IDENTITY_CHANGED')
        bm = (connection_factory or sdk_connection)().baremetal

        def snapshot():
            # Reports the live port MAC and BMC so a CLI correction can be synced.
            node = bm.find_node(identity['nodeUuid'], ignore_missing=True)
            require(node is not None and resource_id(node) == identity['nodeUuid'] and
                    field(node, 'name') == identity['nodeName'], 'REGISTRATION_IDENTITY_CHANGED')
            ports = list(bm.ports(node_id=identity['nodeUuid'], details=True))
            require(len(ports) == 1 and field(ports[0], 'node_id') == identity['nodeUuid'],
                    'REGISTRATION_PORT_CHANGED')
            port = ports[0]
            state = field(node, 'provision_state')
            require(not any(field(node, k) for k in ('reservation', 'target_provision_state', 'target_power_state')) and
                    (state in IN_USE_STATES or (state in IDLE_STATES and
                     not any(field(node, k) for k in ('instance_id', 'allocation_id')))),
                    'REGISTRATION_NODE_BUSY')
            info = field(node, 'driver_info') or {}
            internal = field(port, 'internal_info') or {}
            extra = field(port, 'extra') or {}
            attached = bool(list(bm.list_node_vifs(identity['nodeUuid']))) or any(
                internal.get(key) for key in ('tenant_vif_port_id', 'cleaning_vif_port_id',
                                              'provisioning_vif_port_id')) or bool(extra.get('vif_port_id'))
            view = {'nodeUuid': identity['nodeUuid'], 'nodeName': identity['nodeName'],
                    'mac': str(field(port, 'address', '')).lower(), 'portId': canonical_uuid(resource_id(port)),
                    'bmcAddress': bmc_url(info.get('redfish_address')),
                    'redfishSystemId': info.get('redfish_system_id'),
                    'verifyCa': info.get('redfish_verify_ca') in (True, 'true', 'True'),
                    'bootInterface': field(node, 'boot_interface'), 'networkAttached': attached,
                    'state': field(node, 'provision_state'), 'power': field(node, 'power_state')}
            return node, view

        node, view = snapshot()
        if request['action'] == 'registration-preview':
            return {'ok': True, 'registration': view, 'snapshotDigest': digest(view), 'writesStarted': False}
        require(request.get('authorized') is True, 'REGISTRATION_EDIT_NOT_AUTHORIZED')
        require(digest(view) == request.get('expectedDigest'), 'REGISTRATION_PREVIEW_CHANGED')
        enabled_boot_interface(bm, identity['bootInterface'])
        change_mac = identity['mac'] != view['mac']
        change_bmc = identity['bmcAddress'] != view['bmcAddress']
        if view['state'] not in IDLE_STATES:
            require(not change_mac and not change_bmc and identity['ip'] == profile.get('ip') and
                    identity['redfishSystemId'] == view['redfishSystemId'] and
                    identity['bootInterface'] == view['bootInterface'], 'REGISTRATION_NODE_IN_USE')
        if pilot:
            require(not change_mac and identity['ip'] == profile.get('ip'), 'PILOT_NETWORK_IDENTITY_FIXED')
        if change_mac or change_bmc or identity['ip'] != profile.get('ip'):
            # Identity edits never move a live network attachment.
            require(not view['networkAttached'], 'REGISTRATION_NETWORK_ATTACHED')
        if change_mac:
            require(not list(bm.ports(address=identity['mac'])), 'MAC_CONFLICT')
        if change_bmc:
            wanted = urlsplit(identity['bmcAddress']).hostname
            for index, existing in enumerate(bm.nodes(details=True)):
                require(index < 4096, 'NODE_CATALOG_TOO_LARGE')
                if resource_id(existing) == identity['nodeUuid']:
                    continue
                address = (field(existing, 'driver_info') or {}).get('redfish_address')
                try:
                    host = private_v4(urlsplit(address).hostname, 'IGNORED_EXISTING_BMC_FORMAT') if address else None
                except (RegistrationError, ValueError, TypeError):
                    continue
                require(host != wanted, 'BMC_ADDRESS_CONFLICT')
        operation = canonical_uuid(request.get('operationId'))
        root = secure_directory((Path(receipt_root) if receipt_root is not None else RECEIPT_ROOT) / 'edits', create=True)
        folder = root / operation
        require(not folder.exists(), 'REGISTRATION_EDIT_ALREADY_ATTEMPTED')
        folder.mkdir(mode=0o700)
        save(folder / 'intent.json', {'operationId': operation, 'identity': safe_identity(identity, service_profile(profile)),
                                     'expectedDigest': request['expectedDigest'], 'changeMac': change_mac,
                                     'changeBmc': change_bmc, 'automaticRetry': False})
        values = [('redfish_system_id', identity['redfishSystemId']), ('redfish_verify_ca', identity['verifyCa'])]
        if change_bmc:
            values.append(('redfish_address', identity['bmcAddress']))
        patch = [{'op': 'add', 'path': '/driver_info/' + key, 'value': value} for key, value in values]
        patch.append({'op': 'add', 'path': '/boot_interface', 'value': identity['bootInterface']})
        credentials = request.get('credentials')
        if credentials:
            require(set(credentials) == {'bmcUsername', 'bmcPassword'}, 'INVALID_BMC_CREDENTIALS')
            validate_identity({**identity, **credentials}, credentials=True)
            patch += [{'op': 'add', 'path': '/driver_info/' + key, 'value': credentials[source]}
                      for key, source in (('redfish_username', 'bmcUsername'), ('redfish_password', 'bmcPassword'))]
        # Ironic's JSON Patch schema allows only add/replace/remove, so the fence
        # is this re-read immediately before the write, not a patch "test" op.
        before_node, immediate = snapshot()
        before = dict(field(before_node, 'driver_info') or {})
        require(digest(immediate) == request['expectedDigest'], 'REGISTRATION_PREVIEW_CHANGED')
        # Port first: if it fails, the node record is still untouched.
        if change_mac:
            save(folder / '01-port-address-intent.json', {'at': now(), 'portId': view['portId'],
                 'from': view['mac'], 'to': identity['mac'], 'automaticRetry': False})
            writes_started = True
            bm.patch_port(view['portId'], [{'op': 'replace', 'path': '/address', 'value': identity['mac']}])
        save(folder / '02-node-patch-intent.json', {'at': now(), 'paths': sorted(item['path'] for item in patch),
             'automaticRetry': False})
        writes_started = True
        bm.patch_node(identity['nodeUuid'], patch, retry_on_conflict=False)
        result = checked_edit(bm, identity, before)
        save(folder / 'result.json', {'ok': True, **result})
        return {'ok': True, **result, 'writesStarted': True}
    except RegistrationError as error:
        reason = str(error)
    except Exception:
        reason = 'REGISTRATION_EDIT_UNKNOWN' if writes_started else 'REGISTRATION_SERVICE_UNAVAILABLE'
    return {'ok': False, 'writesStarted': writes_started, 'reason': reason}


def run_request(request, connection_factory=None, receipt_root=None):
    """Return sanitized JSON even on SDK errors; never retry or undo writes."""
    writes_started = False
    folder = None
    try:
        require(isinstance(request, dict), 'INVALID_ENROLLMENT_REQUEST')
        action = request.get('action')
        if action in ('registration-preview', 'registration-edit'):
            return registration_request(request, connection_factory, receipt_root)
        if action in ('old-node-preview', 'remove-old-node'):
            return old_node_request(request, connection_factory, receipt_root)
        require(action in ('enroll-node', 'resolve-enrollment'),
                'UNSUPPORTED_ENROLLMENT_ACTION')
        enrolling = action == 'enroll-node'
        require(not enrolling or request.get('authorized') is True,
                'ENROLLMENT_NOT_AUTHORIZED')
        identity = validate_identity(request.get('identity'), credentials=enrolling)
        profile = service_profile(request.get('profile'))
        root = Path(receipt_root) if receipt_root is not None else RECEIPT_ROOT
        if enrolling:
            secure_directory(root, create=True)
            folder = root / identity['nodeUuid']
            try:
                folder.mkdir(mode=0o700)
            except FileExistsError:
                raise RegistrationError('ENROLLMENT_ALREADY_ATTEMPTED_RECONCILE') from None
            save(folder / 'intent.json', {'action': action, 'createdAt': now(),
                'identity': safe_identity(identity, profile),
                'authorized': True, 'automaticRetry': False,
                'hardwareOperations': False})
        else:
            secure_directory(root)
            folder = root / identity['nodeUuid']
            # An enrollment made under an earlier approved ramdisk is still
            # reconciled against the ramdisk it was actually created with.
            previous = (request.get('profile') or {}).get('previousRamdisks') or []
            require(isinstance(previous, list), 'INVALID_SERVICE_PROFILE')
            candidates = [profile['ramdisk'], *[x for x in previous if x != profile['ramdisk']]]
            for index, candidate in enumerate(candidates):
                try:
                    load_intent(folder, identity, {**profile, 'ramdisk': candidate})
                except RegistrationError as error:
                    if str(error) == 'ENROLLMENT_IDENTITY_CHANGED' and index + 1 < len(candidates):
                        continue
                    raise
                profile['ramdisk'] = candidate
                break
            writes_started = (folder / '01-create-node-intent.json').exists()
        connection = (connection_factory or sdk_connection)()
        baremetal = connection.baremetal
        if not enrolling and (folder / '00-boot-profile.json').exists():
            boot_path = folder / '00-boot-profile.json'
            require(not boot_path.is_symlink() and boot_path.stat().st_size <= 4096, 'ENROLLMENT_RECEIPT_INVALID')
            boot = json.loads(boot_path.read_text(encoding='utf-8'))
            require(boot.get('kernel') == profile['kernel'] and boot.get('ramdisk') == profile['ramdisk'], 'ENROLLMENT_IDENTITY_CHANGED')
            profile['bootloader'] = boot['bootloader']
        if enrolling:
            no_existing_identity(baremetal, identity)
            enabled_boot_interface(baremetal, identity['bootInterface'])
            bootloader = enrollment_bootloader(baremetal, request['profile']) if identity['bootInterface']=='redfish-virtual-media' else None
            if bootloader:profile['bootloader'] = bootloader
            save(folder / '00-boot-profile.json', {'kernel': profile['kernel'],
                 'ramdisk': profile['ramdisk'], 'bootloader': bootloader})
            save(folder / '01-create-node-intent.json', {
                'at': now(), 'nodeUuid': identity['nodeUuid'],
                'action': 'create-node', 'automaticRetry': False})
            writes_started = True
            # SDK keyword names (id/is_*) map to Ironic uuid/automated_clean.
            baremetal.create_node(
                id=identity['nodeUuid'], name=identity['nodeName'], driver='redfish',
                boot_interface=identity['bootInterface'], deploy_interface='direct',
                inspect_interface='no-inspect', network_interface='flat', raid_interface='agent',
                is_automated_clean_enabled=False,
                properties={'capabilities': 'boot_mode:uefi'},
                driver_info={'redfish_address': identity['bmcAddress'],
                             'redfish_username': identity['bmcUsername'],
                             'redfish_password': identity['bmcPassword'],
                             'redfish_system_id': identity['redfishSystemId'],
                             'redfish_verify_ca': identity['verifyCa'],
                             **({'bootloader': bootloader} if bootloader else {}),
                             'deploy_kernel': profile['kernel'],
                             'deploy_ramdisk': profile['ramdisk']})
            save(folder / '02-node-created.json', {'at': now(),
                 'nodeUuid': identity['nodeUuid'], 'accepted': True})
            save(folder / '03-create-port-intent.json', {'at': now(),
                 'nodeUuid': identity['nodeUuid'], 'mac': identity['mac'],
                 'action': 'create-port', 'automaticRetry': False})
            baremetal.create_port(address=identity['mac'], node_id=identity['nodeUuid'],
                                  is_pxe_enabled=True)
            save(folder / '04-port-created.json', {'at': now(),
                 'nodeUuid': identity['nodeUuid'], 'accepted': True})
        result = {'ok': True, 'writesStarted': writes_started,
                  **checked_registration(baremetal, identity, profile)}
        if enrolling:
            # This is immutable. Read-only reconciliation does not write receipts.
            save(folder / 'result.json', result)
        return result
    except RegistrationError as error:
        reason = str(error)
    except Exception:
        # A provider exception can contain the complete request including password.
        reason = ('ENROLLMENT_RESULT_UNKNOWN_RECONCILE' if writes_started else
                  'ENROLLMENT_SERVICE_UNAVAILABLE')
    return {'ok': False, 'registered': False, 'writesStarted': writes_started,
            'reason': reason, 'automaticRetry': False, 'checkedAt': now()}


if 'REQUEST' in globals():
    print('AIDC_DEMO_RESULT ' + json.dumps(run_request(REQUEST),
                                        ensure_ascii=True), flush=True)
