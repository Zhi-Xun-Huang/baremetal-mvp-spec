"""Only the trusted worker dispatches these actions. Provider errors stay private."""
from datetime import datetime, timezone
import ipaddress
from pathlib import Path
import re
import socket
from urllib.parse import quote, urlsplit

import os_credentials as credentials

KINDS = credentials.ENDPOINT_KINDS
SERVICES = ('identity', 'baremetal', 'network', 'image')
PRIVATE_V4 = tuple(ipaddress.IPv4Network(cidr) for cidr in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))
ACTIONS = frozenset('openstack-endpoint-' + action for action in ('read', 'preview', 'apply', 'restore'))
MESSAGES = {
    'ENDPOINT_HOST_INVALID': '請只輸入 IPv4 位址或內部主機名稱',
    'ENDPOINT_HOST_NOT_PRIVATE': '位址必須是 RFC1918 私有位址或只解析至私有位址的內部名稱',
    'ENDPOINT_UNCHANGED': '連線主機未變更',
    'ENDPOINT_AUTH_FAILED': '無法以此位址驗證 OpenStack 憑證',
    'ENDPOINT_CATALOG_UNREADABLE': '無法讀取 OpenStack 服務目錄',
    'ENDPOINT_CATALOG_MISMATCH': '服務目錄的 internal 端點與新主機不符',
    'ENDPOINT_API_UNREACHABLE': '無法完成 OpenStack 唯讀檢查',
    'ENDPOINT_VIP_IN_POOL': '新位址仍在部署子網的分配範圍內',
    'ENDPOINT_VIP_IN_USE': '新位址已被 Neutron port 占用',
    'ENDPOINT_CONFIG_UNREADABLE': '無法讀取 OpenStack 連線設定',
    'ENDPOINT_MANUAL_REQUIRED': '憑證段有自訂連線位址，請人工核對',
    'ENDPOINT_PLAN_CHANGED': '連線基準或確認內容已變更，請重新預覽',
    'ENDPOINT_PLAN_EXPIRED': '計畫已過期，請重新預覽',
    'ENDPOINT_PREVIOUS_UNAVAILABLE': '找不到可還原的上一個連線位址',
    'ENDPOINT_WRITE_UNCERTAIN': '寫入結果需核對，請重新讀取目前位址',
}


class EndpointIssue(RuntimeError):
    def __init__(self, code, **fields):
        self.issue = dict(code=code, message=MESSAGES[code], **fields)
        super().__init__(code)


def private_v4(address):
    return any(address in block for block in PRIVATE_V4)


def host_name(value):
    if not isinstance(value, str) or not value or len(value) > 253:
        raise EndpointIssue('ENDPOINT_HOST_INVALID')
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        labels = value.lower().split('.')
        if (re.fullmatch(r'[0-9.]+', value) or
                any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in labels)):
            raise EndpointIssue('ENDPOINT_HOST_INVALID') from None
        if labels[-1] == 'localhost':
            raise EndpointIssue('ENDPOINT_HOST_NOT_PRIVATE')
        return value.lower()
    if not private_v4(address):
        raise EndpointIssue('ENDPOINT_HOST_NOT_PRIVATE')
    return str(address)


def require_private_resolution(host):
    try:
        return ipaddress.IPv4Address(host)
    except ValueError:
        pass
    try:
        addresses = {ipaddress.ip_address(row[4][0]) for row in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)}
    except (OSError, ValueError):
        raise EndpointIssue('ENDPOINT_HOST_NOT_PRIVATE') from None
    if not addresses or not all(private_v4(address) for address in addresses):
        raise EndpointIssue('ENDPOINT_HOST_NOT_PRIVATE')
    return None


def catalog_of(session):
    try:
        raw = session.auth.get_access(session).service_catalog.catalog
        catalog = []
        for service in raw:
            kind = service['type']
            if not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_-]{0,63}', kind):
                continue
            for item in service['endpoints']:
                interface = item['interface']
                if interface not in ('public', 'internal', 'admin'):
                    continue
                # An endpoint with userinfo, query or fragment is unusable and may carry a secret.
                try:
                    url = credentials.endpoint_parts(item['url']).geturl()
                except credentials.CredentialConfigError:
                    continue
                catalog.append(dict(service=kind, interface=interface, url=url))
        return catalog
    except Exception:
        raise EndpointIssue('ENDPOINT_CATALOG_UNREADABLE') from None


def candidate_factory(config, auth_url):
    def build(kind, **kwargs):
        session = credentials._build_keystone_session(kind, **{**kwargs, 'auth_url': auth_url})
        if hasattr(session, 'session'):
            session.session.trust_env = False
        session.redirect = 0
        return session
    return credentials.session_factory(config, session_builder=build)


def resource_url(endpoint, version, resource):
    parts = urlsplit(endpoint)
    path = parts.path.rstrip('/')
    if not path.endswith('/' + version):
        path += '/' + version
    return parts._replace(path=path + '/' + resource).geturl()


def read_json(session, url, **params):
    return session.get(url, params=params or None, redirect=0).json()


def collection(session, url, key, **params):
    # Neutron next links may add a marker but must remain on the checked service URL.
    current = url
    for _ in range(100):
        page = read_json(session, current, **params)
        params = {}
        yield from page[key]
        following = next((link['href'] for link in page.get(key + '_links', []) if link['rel'] == 'next'), None)
        if not following:
            return
        nxt = urlsplit(following)
        if nxt._replace(query='').geturl() != url or following == current:
            break
        current = following
    raise EndpointIssue('ENDPOINT_API_UNREACHABLE')


def probe(config, url, profile):
    host = urlsplit(url).hostname
    address = require_private_resolution(host)
    sessions = {}
    for kind in KINDS:
        try:
            if not sessions:
                factory = candidate_factory(config, url)
            sessions[kind] = factory(kind)
            if not sessions[kind].get_token():
                raise RuntimeError
        except Exception:
            raise EndpointIssue('ENDPOINT_AUTH_FAILED', kind=kind) from None
    daily = sessions['daily']
    catalog = catalog_of(daily)
    internal = {service: [row['url'] for row in catalog
                          if row['service'] == service and row['interface'] == 'internal'] for service in SERVICES}
    mismatches = [service for service in SERVICES if not internal[service]
                  or any(urlsplit(endpoint).hostname != host for endpoint in internal[service])]
    if mismatches:
        raise EndpointIssue('ENDPOINT_CATALOG_MISMATCH', services=mismatches)
    neutron = internal['network'][0]
    try:
        read_json(daily, resource_url(internal['baremetal'][0], 'v1', 'nodes'), limit=1)['nodes']
        result = read_json(daily, resource_url(neutron, 'v2.0', 'networks/' + quote(profile['network'], safe='')))
        if result['network']['id'] != profile['network']:
            raise ValueError
        if address is not None:
            owner = sessions['network']
            subnets = collection(owner, resource_url(neutron, 'v2.0', 'subnets'), 'subnets', network_id=profile['network'])
            for row in subnets:
                if row['network_id'] != profile['network']:
                    raise ValueError
                if row['ip_version'] == 4 and any(ipaddress.IPv4Address(item['start']) <= address <= ipaddress.IPv4Address(item['end'])
                                                   for item in row['allocation_pools']):
                    raise EndpointIssue('ENDPOINT_VIP_IN_POOL')
            ports = collection(owner, resource_url(neutron, 'v2.0', 'ports'), 'ports', fixed_ips='ip_address=' + host)
            if any(item['ip_address'] == host for port in ports for item in port['fixed_ips']):
                raise EndpointIssue('ENDPOINT_VIP_IN_USE')
    except EndpointIssue:
        raise
    except Exception:
        raise EndpointIssue('ENDPOINT_API_UNREACHABLE') from None
    return catalog


def controller_vip(api):
    # Production creates a new factory per worker invocation. In-memory API doubles
    # supply an explicit synthetic VIP instead of consulting any file.
    path = getattr(getattr(api, 'session_factory', None), 'config_path', None)
    if isinstance(path, (str, Path)):
        data, _ = credentials._load_config_dict(path)
        host = credentials.endpoint_parts(data.get('auth_url')).hostname
    else:
        host = getattr(api, 'controller_vip', None)
    try:
        return str(ipaddress.IPv4Address(host))
    except (ValueError, TypeError):
        return None


def read(config, summary):
    metadata = credentials.read_previous_endpoint(config)
    previous = (dict(host=urlsplit(metadata['auth_url']).hostname, changedAt=metadata['changedAt'])
                if metadata else None)
    can_edit = all(section['inherits'] for section in summary['kinds'].values())
    catalog, warnings = [], []
    try:
        catalog = catalog_of(credentials.session_factory(config)('daily'))
    except Exception:
        warnings.append(EndpointIssue('ENDPOINT_CATALOG_UNREADABLE').issue)
    return {**summary, 'catalog': catalog, 'previous': previous, 'canEdit': can_edit,
            'reason': None if can_edit else MESSAGES['ENDPOINT_MANUAL_REQUIRED'], 'warnings': warnings}


def handle(request):
    config = credentials.credentials_config(request)
    action = request['action']
    result = dict(ok=False, errors=[], warnings=[], before=None, after=None, catalog=[], plan=None)
    try:
        if action not in ACTIONS:
            raise EndpointIssue('ENDPOINT_PLAN_CHANGED')
        data, _ = credentials._load_config_dict(config)
        summary = credentials.endpoint_summary(config, data=data)
        if action == 'openstack-endpoint-read':
            return dict(ok=True, view=read(config, summary))
        old_url = summary['authUrl']
        result['before'] = dict(authUrl=old_url)
        if not all(section['inherits'] for section in summary['kinds'].values()):
            raise EndpointIssue('ENDPOINT_MANUAL_REQUIRED')
        if action == 'openstack-endpoint-restore':
            previous = credentials.read_previous_endpoint(config)
            if previous is None:
                raise EndpointIssue('ENDPOINT_PREVIOUS_UNAVAILABLE')
            host = host_name(urlsplit(previous['auth_url']).hostname)
            if request.get('confirmation') != 'RESTORE ' + host:
                raise EndpointIssue('ENDPOINT_PLAN_CHANGED')
            new_url = credentials.endpoint_with_host(old_url, host)
            if new_url != previous['auth_url']:
                raise EndpointIssue('ENDPOINT_PLAN_CHANGED')
        else:
            host = host_name(request.get('host'))
            if action == 'openstack-endpoint-apply' and request.get('expectedAuthUrl') != old_url:
                raise EndpointIssue('ENDPOINT_PLAN_CHANGED')
            new_url = credentials.endpoint_with_host(old_url, host)
        if host == summary['host']:
            raise EndpointIssue('ENDPOINT_UNCHANGED')
        result['after'] = dict(authUrl=new_url)
        result['catalog'] = probe(config, new_url, request['profile'])
        if action != 'openstack-endpoint-preview':
            now = datetime.now(timezone.utc)
            if action == 'openstack-endpoint-apply':
                expires = request.get('expiresAtMs')
                if type(expires) is not int or now.timestamp() * 1000 >= expires:
                    raise EndpointIssue('ENDPOINT_PLAN_EXPIRED')
            changed_at = now.isoformat(timespec='microseconds')
            try:
                credentials.replace_endpoint_host(config, data, new_url, changed_at)
            except credentials.CredentialConfigError as error:
                code = 'ENDPOINT_PLAN_CHANGED' if error.code == 'ENDPOINT_PLAN_CHANGED' else 'ENDPOINT_WRITE_UNCERTAIN'
                raise EndpointIssue(code) from None
            except Exception:
                raise EndpointIssue('ENDPOINT_WRITE_UNCERTAIN') from None
            result['changedAt'] = changed_at
        result['ok'] = True
    except EndpointIssue as error:
        result['errors'].append(error.issue)
    except Exception:
        result['errors'].append(EndpointIssue('ENDPOINT_CONFIG_UNREADABLE').issue)
    return dict(ok=True, result=result)
