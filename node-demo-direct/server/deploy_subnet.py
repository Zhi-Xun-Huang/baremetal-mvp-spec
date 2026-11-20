"""Fixed deployment-subnet operation. The trusted worker profile owns both IDs."""
import hashlib
import ipaddress
import json
from urllib.parse import urlsplit

from openstack_api import ApiFailure


def address(value):
    if not isinstance(value, str):
        raise ValueError('Invalid address')
    return ipaddress.IPv4Address(value)


def canonical(pools):
    if not isinstance(pools, list):
        raise ValueError('Invalid pools')
    ranges = []
    for row in pools:
        if not isinstance(row, dict) or set(row) != {'start', 'end'}:
            raise ValueError('Invalid pool')
        ranges.append((address(row['start']), address(row['end'])))
    return sorted(ranges)


def wire(ranges):
    return [{'start': str(start), 'end': str(end)} for start, end in ranges]


def contains(ranges, ip):
    try:
        point = address(ip)
    except ValueError:
        return False
    return any(start <= point <= end for start, end in ranges)


def usage(ranges, ports):
    size = sum(int(end) - int(start) + 1 for start, end in ranges)
    used = len({p['ip'] for p in ports if contains(ranges, p['ip'])})
    return {'poolSize': size, 'used': used, 'free': size - used}


def observe(api, profile, machines):
    subnet = api.get_subnet(profile['subnet'])
    if subnet['id'] != profile['subnet'] or subnet['network_id'] != profile['network']:
        raise ValueError('Unexpected deployment subnet')
    ranges = canonical(subnet['allocation_pools'])
    cidr = ipaddress.IPv4Network(subnet['cidr'])
    if subnet['ip_version'] != 4 or any(a not in cidr or b not in cidr or a > b for a,b in ranges):
        raise ValueError('Invalid IPv4 deployment subnet')
    pools = wire(ranges)
    digest = hashlib.sha256(json.dumps([subnet['id'], pools], sort_keys=True).encode()).hexdigest()
    ports, local_ports = [], []
    for port in api.network_ports(network_id=profile['network']):
        if port['network_id'] != profile['network']:
            raise ValueError('Unexpected port network')
        matches = [m for m in machines if m['nodeUuid'] == port.get('device_id') or
                   (m.get('mac') and m['mac'].lower() == (port.get('mac_address') or '').lower())]
        machine = {k: matches[0][k] for k in ('nodeUuid','nodeName')} if len(matches) == 1 else None
        for fixed in port['fixed_ips']:
            ip = fixed['ip_address']
            local = fixed['subnet_id'] == subnet['id']
            if local:
                address(ip)
            row = dict(ip=ip, portId=port['id'], deviceOwner=port.get('device_owner') or '',
                       deviceId=port.get('device_id') or '', name=port.get('name') or '',
                       status=port['status'], machine=machine, inPool=local and contains(ranges, ip))
            ports.append(row)
            if local:
                local_ports.append(row)
    view = dict(subnet=dict(id=subnet['id'], name=subnet.get('name') or '', cidr=str(cidr),
                            gatewayIp=subnet['gateway_ip'], dnsNameservers=subnet['dns_nameservers'],
                            ipVersion=4, allocationPools=pools),
                poolsDigest=digest, usage=usage(ranges, local_ports), ports=ports,
                machines=[{**{k:m[k] for k in ('nodeUuid','nodeName','deployIp','bmcAddress')},
                           'deployIpInPool': contains(ranges, m['deployIp'])} for m in machines])
    return view, local_ports, subnet.get('revision_number')


def validate(view, ports, request):
    subnet = view['subnet']
    cidr = ipaddress.IPv4Network(subnet['cidr'])
    result = dict(ok=False, errors=[], warnings=[], before=subnet['allocationPools'],
                  after=[], usage=view['usage'])
    def issue(code, message, **detail):
        result['errors'].append(dict(code=code, message=message, **detail))
    if request.get('expectedPoolsDigest') != view['poolsDigest']:
        issue('POOLS_DIGEST_CHANGED', '分配範圍已變更，請重新讀取')
    try:
        ranges = canonical(request.get('pools'))
    except ValueError:
        issue('INVALID_POOL', '分配範圍需要有效的 IPv4 起訖位址')
        return result
    result['after'] = wire(ranges)
    reserved = {str(cidr.network_address), str(cidr.broadcast_address), subnet['gatewayIp'],
                *request['hostAddresses']}
    for machine in view['machines']:
        raw = machine['bmcAddress']
        if raw:
            reserved.add(urlsplit(raw if '://' in raw else '//'+raw).hostname)
    for i, (start, end) in enumerate(ranges):
        if start > end or start not in cidr or end not in cidr:
            issue('INVALID_POOL', '起訖位址必須依序位於部署子網內')
        if i and start <= ranges[i-1][1]:
            issue('OVERLAPPING_POOLS', '分配範圍不可重疊')
    hits = sorted(ip for ip in reserved if ip and contains(ranges, ip))
    if hits:
        issue('RESERVED_IP', '分配範圍包含保留位址', ips=hits)
    excluded = [p for p in ports if p['inPool'] and not contains(ranges,p['ip'])]
    if excluded:
        labels = [p['ip']+'（'+(p['machine']['nodeName'] if p['machine'] else '其他')+'）' for p in excluded]
        issue('USED_IP_EXCLUDED', '無法排除已使用位址：'+'、'.join(labels), ips=[p['ip'] for p in excluded])
    outside = [m['deployIp'] for m in view['machines'] if not contains(ranges,m['deployIp'])]
    if outside:
        result['warnings'].append(dict(code='DEPLOY_IP_OUTSIDE_POOLS', message='機器部署 IP 位於新範圍外', ips=outside))
    if not any(e['code'] in ('INVALID_POOL','OVERLAPPING_POOLS') for e in result['errors']):
        result['usage'] = usage(ranges, ports)
    result['ok'] = not result['errors']
    return result


def handle(api, profile, request, update_pools):
    action = request['action']
    view, ports, revision = observe(api, profile, request['machines'])
    if action == 'deploy-subnet-read':
        return dict(ok=True, view=view)
    result = validate(view, ports, request)
    if action == 'deploy-subnet-preview' or not result['ok']:
        return dict(ok=True, result=result)
    if action != 'deploy-subnet-update' or request.get('confirmed') is not True:
        raise ValueError('Confirmation required')
    def failed(code, message):
        return dict(ok=True, result={**result, 'ok':False, 'errors':[dict(code=code,message=message)]})
    if type(revision) is not int:
        return failed('SUBNET_REVISION_UNAVAILABLE','無法核對子網版本')
    try:
        update_pools(result['after'], revision)
        latest, latest_ports, _ = observe(api, profile, request['machines'])
        old_ranges = canonical(result['before'])
        newly_excluded = [p for p in latest_ports if not p['inPool'] and contains(old_ranges,p['ip'])]
        if latest['subnet']['allocationPools'] == result['after'] and not newly_excluded:
            return dict(ok=True, result={**result, 'poolsDigest':latest['poolsDigest'], 'usage':latest['usage']})
    except ApiFailure as error:
        if error.write and error.outcome == 'rejected':
            status=getattr(error,'status',None)
            return failed('SUBNET_UPDATE_REJECTED','Neutron 拒絕更新'+(f'（HTTP {status}）' if isinstance(status,int) else '')+'，請重新核對')
    except Exception:
        pass
    return failed('SUBNET_RESULT_UNCERTAIN','修改結果需核對，請重新讀取子網')
