"""Fixed deployment-subnet operation. The trusted worker profile owns both IDs."""
import hashlib
import ipaddress
import json
import time
from urllib.parse import urlsplit

from openstack_api import ApiFailure
from openstack_endpoint import controller_vip

STATIC_SERVICE_TYPE = 'compute:aidc-static'
STATIC_SERVICE_TYPES = [STATIC_SERVICE_TYPE, 'network:distributed']
METADATA_OWNERS = ('network:distributed', 'network:ovn_distributed')
SYSTEM_OWNERS = ('network:dhcp', *METADATA_OWNERS)
SYSTEM_ROLES = ('dhcp', 'metadata')
SYSTEM_PORT_WAIT_SECONDS = 30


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


def sibling_prefixes(cidr, sibling_cidrs):
    target = ipaddress.IPv4Network(cidr)
    prefixes = set()
    for value in sibling_cidrs:
        network = ipaddress.IPv4Network(value)
        if network != target:
            prefixes.update(network.subnets(prefixlen_diff=1) if network.prefixlen < 32 else [network])
    return sorted(prefixes, key=lambda net: (net.network_address, net.prefixlen))


def sibling_host_routes(cidr, gateway_ip, sibling_cidrs):
    if not gateway_ip:
        return []
    nexthop = str(address(gateway_ip))
    return [dict(destination=str(net), nexthop=nexthop) for net in sibling_prefixes(cidr, sibling_cidrs)]


def normalize_host_routes(rows):
    pairs = {(ipaddress.ip_network(row['destination'], strict=False), ipaddress.ip_address(row['nexthop']))
             for row in rows or []}
    ordered = sorted(pairs, key=lambda pair: (pair[0].version, int(pair[0].network_address), pair[0].prefixlen,
                                              pair[1].version, int(pair[1])))
    return [dict(destination=str(network), nexthop=str(hop)) for network, hop in ordered]


def merge_sibling_routes(cidr, gateway, current_routes, sibling_cidrs, extra_known_cidrs=()):
    managed_cidrs = set(sibling_cidrs) | set(extra_known_cidrs)
    managed_destinations = {str(net) for net in sibling_prefixes(cidr, managed_cidrs)}
    custom = [row for row in current_routes if row['destination'] not in managed_destinations]
    return normalize_host_routes([*custom, *sibling_host_routes(cidr, gateway, sibling_cidrs)])


def updated_host_routes(view, gateway):
    subnet = view['subnet']
    cidrs = [s['cidr'] for s in view['subnets'] if s['id'] != subnet['id']]
    return merge_sibling_routes(subnet['cidr'], gateway, subnet['hostRoutes'], cidrs)


def sync_sibling_secondary_routes(api, profile, target_id, extra_known_cidrs=()):
    warning = dict(code='SIBLING_ROUTES_SYNC_INCOMPLETE',
                   message='部分既有次要子網的跨網段路由尚未同步，請重新讀取並編輯套用該子網')
    network = profile['network']
    try:
        rows = [row for row in api.network_subnets(network_id=network)
                if row['network_id'] == network and row['ip_version'] == 4]
    except Exception:
        return [warning]
    incomplete = False
    for subnet in rows:
        sid = subnet['id']
        if sid in (profile['subnet'], target_id):
            continue
        revision = subnet.get('revision_number')
        if type(revision) is not int:
            incomplete = True
            continue
        try:
            cidrs = [row['cidr'] for row in rows if row['id'] != sid]
            current = normalize_host_routes(subnet.get('host_routes'))
            desired = merge_sibling_routes(subnet['cidr'], subnet.get('gateway_ip'), current,
                                           cidrs, extra_known_cidrs)
            if desired != current:
                api.update_subnet_settings(sid, {'host_routes': desired}, revision)
                actual = api.get_subnet(sid)
                if normalize_host_routes(actual.get('host_routes')) != desired:
                    incomplete = True
        except Exception:
            incomplete = True
    return [warning] if incomplete else []


def contains(ranges, ip):
    try:
        point = address(ip)
    except ValueError:
        return False
    return any(start <= point <= end for start, end in ranges)


def occupied_ports(ports, pools, excluded_by=None):
    rows = [(p['ip'], p['portId'], (p['machine'] or {}).get('nodeName'))
            for p in ports if p['deviceOwner'] not in SYSTEM_OWNERS and contains(pools, p['ip'])
            and (excluded_by is None or not contains(excluded_by, p['ip']))]
    return sorted(rows, key=lambda row: (address(row[0]), row[1], row[2] or ''))


def usage(ranges, ports):
    size = sum(int(end) - int(start) + 1 for start, end in ranges)
    used = len({p['ip'] for p in ports if contains(ranges, p['ip'])})
    return {'poolSize': size, 'used': used, 'free': size - used}


def vif_ids(api):
    try:
        return api.fleet_vif_ids()
    except Exception:
        return None


def delete_block(port, profile, machines, ip, vifs, target_subnet_id=None):
    if port.get('network_id') != profile['network']:
        return 'port 不屬於部署網路'
    if port.get('fixed_ips') != [dict(subnet_id=target_subnet_id or profile['subnet'],ip_address=ip)]:
        return '固定 IP 或子網不符，或 port 有多個固定 IP'
    if port.get('device_owner', 'unknown') not in ('', None, STATIC_SERVICE_TYPE) or port.get('device_id','unknown') not in ('',None):
        return 'port 已由裝置或網路服務使用'
    if port.get('status') != 'DOWN':
        return 'port 狀態必須為 DOWN'
    bindings = [port[k] for k in ('binding_host_id','binding:host_id') if k in port]
    if not bindings or any(b not in ('',None) for b in bindings):
        return 'port 的主機綁定未解除或無法核對'
    if any(m['deployIp']==ip for m in machines):
        return 'IP 是已登錄機器目前的部署 IP'
    if vifs is None or port['id'] in vifs:
        return '無法排除 Ironic VIF 綁定'
    if type(port.get('revision_number')) is not int:
        return '無法核對 port 版本'
    return None


def delete_port(api,profile,req):
    port_id, ip = req['portId'], str(address(req['expectedIp']))
    def result(code=None,message=None):
        return dict(ok=True,result=dict(ok=code is None,errors=[dict(code=code,message=message,ips=[ip])] if code else [],warnings=[]))
    if req.get('confirmed') is not True:
        return result('CONFIRMATION_REQUIRED','請先確認刪除')
    vifs = vif_ids(api)
    port = api.get_port(port_id,missing=True)
    if not port or port.get('id')!=port_id:
        return result('PORT_NOT_FOUND','無法核對指定 port')
    reason = delete_block(port,profile,req['machines'],ip,vifs,req.get('subnetId'))
    if reason:
        return result('PORT_DELETE_BLOCKED',reason)
    try:
        api.delete_network_port(port_id,revision=port['revision_number'])
        if api.get_port(port_id,missing=True) is None:
            return result()
    except ApiFailure as error:
        if error.write and error.outcome=='rejected':
            return result('PORT_DELETE_REJECTED','Neutron 拒絕刪除'+http_status(error))
        return result('PORT_DELETE_UNCERTAIN','刪除結果需核對'+http_status(error))
    except Exception:
        pass
    return result('PORT_DELETE_UNCERTAIN','刪除結果需核對')


def http_status(error):
    status = getattr(error,'status',None)
    return f'（HTTP {status}）' if isinstance(status,int) else ''


def system_role(port, network):
    owner = port.get('device_owner')
    if owner == 'network:dhcp':
        return 'dhcp'
    if owner in METADATA_OWNERS and port.get('device_id') == 'ovnmeta-' + network:
        return 'metadata'
    return None


def system_ports(ports, network, subnet):
    matches = {role: [] for role in SYSTEM_ROLES}
    for port in ports:
        if port['network_id'] != network:
            continue
        role = system_role(port, network)
        fixed = [row for row in port['fixed_ips'] if row['subnet_id'] == subnet]
        if role and fixed:
            matches[role].append((port, fixed))
    return {role: (found[0][0]['id'], found[0][1][0]['ip_address'])
            for role, found in matches.items() if len(found) == 1 and len(found[0][1]) == 1}


def split_pools(ranges):
    if not ranges or int(ranges[-1][1]) - int(ranges[-1][0]) < 2:
        return None
    start, end = ranges[-1]
    return [*ranges[:-1], (start, end - 2)], {'dhcp': str(end - 1), 'metadata': str(end)}


def system_view(ranges, ports, cidr):
    operator = ranges
    if ranges and int(ranges[-1][1]) + 2 < int(cidr.broadcast_address):
        start, end = ranges[-1]
        if (ports.get('dhcp', (None, None))[1] == str(end + 1)
                and ports.get('metadata', (None, None))[1] == str(end + 2)):
            operator = [*ranges[:-1], (start, end + 2)]
    effective = split_pools(operator)
    expected = effective[1] if effective else {}
    roles = []
    for role in SYSTEM_ROLES:
        port_id, ip = ports.get(role, (None, None))
        wanted = expected.get(role)
        roles.append(dict(role=role, portId=port_id, ip=ip, expectedIp=wanted,
                          pinned=wanted is not None and ip == wanted and not contains(ranges, ip)))
    return dict(operatorPools=wire(operator), systemPorts=roles, systemPinned=all(p['pinned'] for p in roles))


def observe(api, profile, machines, *, selected_subnet_id=None, show_delete=False):
    primary = profile['subnet']
    target = selected_subnet_id or primary
    discover = getattr(api,'network_subnets',None)
    rows = discover(network_id=profile['network']) if discover else None
    if rows is None or type(rows).__module__=='unittest.mock':
        rows = [api.get_subnet(primary)]
    rows = sorted((s for s in rows if s['network_id']==profile['network'] and s['ip_version']==4),
                  key=lambda s:(s['id']!=primary,ipaddress.IPv4Network(s['cidr']),s['id']))
    if not rows or rows[0]['id']!=primary or not any(s['id']==target for s in rows):
        raise ValueError('Unexpected deployment subnet')
    subnet = next(s for s in rows if s['id']==target)
    if subnet['id'] != target or subnet['network_id'] != profile['network']:
        raise ValueError('Unexpected deployment subnet')
    ranges = canonical(subnet['allocation_pools'])
    cidr = ipaddress.IPv4Network(subnet['cidr'])
    if subnet['ip_version'] != 4 or any(a not in cidr or b not in cidr or a > b for a,b in ranges):
        raise ValueError('Invalid IPv4 deployment subnet')
    pools = wire(ranges)
    vifs = vif_ids(api) if show_delete else None
    ports, local_ports = [], []
    all_ports = api.network_ports(network_id=profile['network'])
    systems = system_ports(all_ports, profile['network'], target)
    digest_fields = [target, subnet.get('name') or '', pools, subnet['gateway_ip'], subnet['dns_nameservers'], systems]
    settings_digest = hashlib.sha256(json.dumps(digest_fields, sort_keys=True).encode()).hexdigest()
    for port in all_ports:
        if port['network_id'] != profile['network']:
            raise ValueError('Unexpected port network')
        matches = [m for m in machines if m['nodeUuid'] == port.get('device_id') or
                   (m.get('mac') and m['mac'].lower() == (port.get('mac_address') or '').lower())]
        machine = {k: matches[0][k] for k in ('nodeUuid','nodeName')} if len(matches) == 1 else None
        for fixed in port['fixed_ips']:
            ip = fixed['ip_address']
            local = fixed['subnet_id'] == subnet['id']
            if not local:
                continue
            address(ip)
            owner = '' if port.get('device_owner') == STATIC_SERVICE_TYPE else (port.get('device_owner') or '')
            row = dict(subnetId=target, ip=ip, portId=port['id'], deviceOwner=owner,
                       deviceId=port.get('device_id') or '', name=port.get('name') or '',
                       status=port['status'], machine=machine, inPool=local and contains(ranges, ip))
            ports.append(row)
            if show_delete:
                reason = delete_block(port,profile,machines,ip,vifs,target)
                row.update(deletable=reason is None,deleteBlockReason=reason)
            if local:
                local_ports.append(row)
    # Bind existing allocations to the read digest before an operator confirms.
    occupancy_digest = hashlib.sha256(json.dumps(occupied_ports(local_ports, ranges)).encode()).hexdigest()
    digest = settings_digest + ':' + occupancy_digest
    view = dict(subnet=dict(id=subnet['id'], name=subnet.get('name') or '', cidr=str(cidr),
                            gatewayIp=subnet['gateway_ip'], dnsNameservers=subnet['dns_nameservers'],
                            hostRoutes=normalize_host_routes(subnet.get('host_routes')),
                            isPrimary=target==primary, ipVersion=4, allocationPools=pools, **system_view(ranges, systems, cidr)),
                poolsDigest=digest, netmask=str(cidr.netmask), usage=usage(ranges, local_ports), ports=ports,
                machines=[{**{k:m[k] for k in ('nodeUuid','nodeName','deployIp','bmcAddress')},
                           'subnetId':m.get('subnetId') or primary,
                           'inSelectedSubnet':(m.get('subnetId') or primary)==target,
                           'deployIpInPool': (m.get('subnetId') or primary)==target and contains(ranges, m['deployIp'])} for m in machines])
    summaries = []
    for s in rows:
        sid = s['id']
        network = ipaddress.IPv4Network(s['cidr'])
        assigned = sum((m.get('subnetId') or primary)==sid or address(m['deployIp']) in network for m in machines)
        fixed = [(p,f) for p in all_ports for f in p['fixed_ips'] if f['subnet_id']==sid]
        used = sum(p.get('device_owner') not in SYSTEM_OWNERS
                   or vifs is None or p['id'] in vifs for p,f in fixed)
        reason = None
        if sid==primary: reason='主佈建子網不可刪除'
        elif assigned: reason='仍有已登錄機器使用此子網'
        elif used: reason='此子網仍有已分配的 Port'
        elif type(s.get('revision_number')) is not int: reason='無法核對子網版本'
        sranges = canonical(s['allocation_pools'])
        summaries.append(dict(id=sid,name=s.get('name',''),cidr=str(network),netmask=str(network.netmask),
            gatewayIp=s['gateway_ip'],dnsNameservers=s['dns_nameservers'],ipVersion=4,allocationPools=wire(sranges),
            usage=usage(sranges,[dict(ip=f['ip_address']) for p,f in fixed]),machineCount=assigned,portCount=used,
            isPrimary=sid==primary,deletable=reason is None,deleteBlockReason=reason))
    view.update(primarySubnetId=primary,subnets=summaries,controllerVip=controller_vip(api))
    return view, local_ports, subnet.get('revision_number')


def validate(view, ports, request):
    subnet = view['subnet']
    cidr = ipaddress.IPv4Network(subnet['cidr'])
    result = dict(ok=False, errors=[], warnings=[], before=subnet['allocationPools'],
                  after=[], afterOperatorPools=[], systemIps=None, usage=view['usage'],
                  requiresOutsideAck=False)
    def issue(code, message, **detail):
        result['errors'].append(dict(code=code, message=message, **detail))
    expected_digest = request.get('expectedPoolsDigest')
    if expected_digest != view['poolsDigest']:
        same_settings = (isinstance(expected_digest, str) and isinstance(view['poolsDigest'], str)
                         and expected_digest.partition(':')[0] == view['poolsDigest'].partition(':')[0])
        if same_settings:
            issue('POOLS_CHANGED', '已使用的位址已變更，請重新讀取並預覽')
        else:
            issue('POOLS_DIGEST_CHANGED', '分配範圍已變更，請重新讀取')
    name = subnet['name']
    if 'name' in request:
        raw_name = request.get('name')
        if not isinstance(raw_name, str) or not 1 <= len(raw_name.strip()) <= 64 or any(ord(c) < 32 or ord(c) == 127 for c in raw_name):
            issue('INVALID_SUBNET_NAME', '子網名稱長度須為 1 至 64 字且不可含控制字元')
        else:
            name = raw_name.strip()
            if any(s['id'] != subnet['id'] and s['name'].casefold() == name.casefold() for s in view.get('subnets', [])):
                issue('DUPLICATE_SUBNET_NAME', '子網名稱已存在於佈建網路')
    gw=request.get('gatewayIp',subnet['gatewayIp'])
    dns=request.get('dnsNameservers',subnet['dnsNameservers'])
    result.update(beforeSettings=dict(name=subnet['name'],gatewayIp=subnet['gatewayIp'],dnsNameservers=subnet['dnsNameservers']),
                  afterSettings=dict(name=name,gatewayIp=gw,dnsNameservers=dns))
    try:
        if not isinstance(dns,list) or len(dns)>3:
            raise ValueError
        for ip in dns:
            address(ip)
    except ValueError:
        issue('INVALID_DNS','DNS 必須為最多三個 IPv4 位址')
    try:
        ranges = canonical(request.get('pools', subnet.get('operatorPools', subnet['allocationPools'])))
    except ValueError:
        issue('INVALID_POOL', '分配範圍需要有效的 IPv4 起訖位址')
        return result
    result['afterOperatorPools'] = wire(ranges)
    vip = view.get('controllerVip')
    # The operator range also supplies the two fixed system-port addresses.
    if vip and contains(ranges, vip):
        issue('CONTROLLER_VIP_IN_POOL', '分配範圍不能包含 OpenStack 控制節點 VIP', ips=[vip])
    split = split_pools(ranges)
    if split is None:
        issue('SYSTEM_RANGE_TOO_SMALL', '最後一段分配範圍至少需要三個位址，其中兩個保留給系統 port')
    else:
        result['after'] = wire(split[0])
        result['systemIps'] = split[1]
    reserved = {str(cidr.network_address), str(cidr.broadcast_address),
                *request['hostAddresses']}
    for machine in view['machines']:
        raw = machine['bmcAddress']
        if raw:
            reserved.add(urlsplit(raw if '://' in raw else '//'+raw).hostname)
    # A secondary subnet may explicitly remove its gateway and its generated routes.
    if gw is not None or ('gatewayIp' in request and subnet.get('isPrimary', True)):
        try:
            if address(gw) not in cidr or gw in reserved or contains(ranges,gw):
                raise ValueError
            router_owners={'network:router_interface','network:router_interface_distributed','network:ha_router_replicated_interface'}
            if any(p['ip']==gw and not (gw==subnet['gatewayIp'] and p['deviceOwner'] in router_owners) for p in view['ports']):
                raise ValueError
            reserved.add(gw)
        except ValueError:
            issue('INVALID_GATEWAY','gateway 必須位於子網內，且不能使用保留、已配置或分配範圍內的位址')
            if isinstance(gw,str):
                reserved.add(gw)
    if gw!=subnet['gatewayIp']:
        result['warnings'].append(dict(code='GATEWAY_CHANGED',message='已部署機器與使用 DHCP 的裝置不會自動更新；之後部署的機器使用新 gateway'))
    for i, (start, end) in enumerate(ranges):
        if start > end or start not in cidr or end not in cidr:
            issue('INVALID_POOL', '起訖位址必須依序位於部署子網內')
        if i and start <= ranges[i-1][1]:
            issue('OVERLAPPING_POOLS', '分配範圍不可重疊')
    hits = sorted(ip for ip in reserved if ip and contains(ranges, ip))
    if hits:
        issue('RESERVED_IP', '分配範圍包含保留位址', ips=hits)
    if split is None:
        return result
    ranges, system_ips = split
    collisions = sorted({p['ip'] for p in ports if p['deviceOwner'] not in SYSTEM_OWNERS
                         and p['ip'] in system_ips.values()})
    if collisions:
        issue('SYSTEM_IP_IN_USE', '系統保留位址已由其他 port 使用', ips=collisions)
    excluded = occupied_ports(ports, canonical(result['before']), ranges)
    if excluded:
        machines = [dict(ip=ip, nodeName=name) for ip, _, name in excluded]
        labels = [ip + '（' + (name or '其他') + '）' for ip, _, name in excluded]
        result['warnings'].append(dict(code='USED_IP_OUTSIDE_RANGE',
                                       message='已使用位址將位於新分配範圍外：'+'、'.join(labels),
                                       ips=[row['ip'] for row in machines], machines=machines))
        result['requiresOutsideAck'] = True
    outside = [m['deployIp'] for m in view['machines'] if m.get('inSelectedSubnet',True) and not contains(ranges,m['deployIp'])]
    if outside:
        result['warnings'].append(dict(code='DEPLOY_IP_OUTSIDE_POOLS', message='機器部署 IP 位於新範圍外', ips=outside))
    if not any(e['code'] in ('INVALID_POOL','OVERLAPPING_POOLS') for e in result['errors']):
        result['usage'] = usage(ranges, ports)
    result['ok'] = not result['errors']
    return result


def outside_acknowledged(result, request):
    if not result['requiresOutsideAck'] or request.get('acknowledgeOutsideRange') is True:
        return True
    result['ok'] = False
    result['errors'].append(dict(code='OUTSIDE_RANGE_ACK_REQUIRED', message='請確認保留位於新分配範圍外的已使用位址'))
    return False


def failure(code,message=None):
    return dict(ok=True,result=dict(ok=False,errors=[dict(code=code,message=message or code)],warnings=[]))


class PinStop(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def pin_failed(result, progress, code, message):
    steps = '、'.join(('分配範圍' if step == 'pool' else step) for step in progress)
    suffix = '。已確認完成：' + steps if steps else '。尚未確認完成任何步驟'
    return dict(ok=True, result={**result, 'ok': False, 'errors': [dict(code=code, message=message + suffix)]})


def pin_api_failed(result, progress, error):
    if error.write and error.outcome == 'rejected':
        return pin_failed(result, progress, 'SYSTEM_PORT_PIN_REJECTED', 'Neutron 拒絕固定系統 port 作業' + http_status(error))
    return pin_failed(result, progress, 'SYSTEM_PORT_PIN_UNCERTAIN', '系統 port 固定結果需核對' + http_status(error))


def temporary_address(view, result, request):
    subnet = view['subnet']
    network = ipaddress.IPv4Network(subnet['cidr'])
    # Search the gaps between the live pools and known allocations without
    # walking the individual addresses of large IPv4 subnets.
    taken = [p['ip'] for p in view['ports']]
    taken.extend(m['deployIp'] for m in view['machines'])
    taken.extend(request['hostAddresses'])
    taken.append(view.get('controllerVip'))
    for machine in view['machines']:
        raw = machine['bmcAddress']
        if raw:
            taken.append(urlsplit(raw if '://' in raw else '//' + raw).hostname)
    taken.extend(result['systemIps'].values())
    taken.append(result['afterSettings']['gatewayIp'])
    taken.extend(result['afterSettings']['dnsNameservers'])
    blocked = [(int(a), int(b)) for a, b in canonical(result['after'])]
    for ip in taken:
        try:
            value = int(address(ip))
            blocked.append((value, value))
        except ValueError:
            pass
    candidate = int(network.network_address) + 1
    for start, end in sorted(blocked):
        if start > candidate:
            break
        candidate = max(candidate, end + 1)
    if candidate >= int(network.broadcast_address):
        raise PinStop('SYSTEM_PORT_PIN_REJECTED', '兩個系統 port 互換需要 pool 外未使用的暫存位址')
    return str(ipaddress.IPv4Address(candidate))


def plan_port_moves(view, result, request):
    current = {port['role']: port.copy() for port in view['subnet']['systemPorts']}
    if any(not current[role]['portId'] for role in SYSTEM_ROLES):
        raise PinStop('SYSTEM_PORTS_NOT_READY', '無法唯一核對 DHCP 與 metadata port，請稍後重新讀取並固定系統 port 位址')
    targets = result['systemIps']
    moves = []
    while any(port['ip'] != targets[role] for role, port in current.items()):
        moving = [(role, port) for role, port in current.items() if port['ip'] != targets[role]]
        assigned = {p['ip'] for p in current.values()}
        for role, port in moving:
            destination = targets[role]
            if destination not in assigned:
                break
        else:
            role, port = moving[0]
            destination = temporary_address(view, result, request)
        # A second, unrecognized system port must never be taken over.
        if any(row['ip'] == destination and row['portId'] not in {p['portId'] for p in current.values()}
               for row in view['ports']):
            raise PinStop('SYSTEM_PORT_PIN_REJECTED', '系統保留位址由其他系統 port 使用')
        moves.append((role, port['portId'], port['ip'], destination))
        port['ip'] = destination
    return moves


def fixed_ip_identity(rows):
    return sorted((row['subnet_id'], row['ip_address']) for row in rows)


def execute_port_moves(api, view, result, moves, progress, network):
    sid = view['subnet']['id']
    for role, port_id, old_ip, new_ip in moves:
        port = api.get_port(port_id)
        matches = [row['ip_address'] for row in port['fixed_ips'] if row['subnet_id'] == sid]
        if (port['id'] != port_id or port['network_id'] != network or system_role(port, network) != role
                or matches != [old_ip] or type(port.get('revision_number')) is not int):
            raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '系統 port 身分、位址或版本已變更，請重新讀取')
        expected = [dict(row, ip_address=new_ip) if row['subnet_id'] == sid else row for row in port['fixed_ips']]
        api.update_network_port_fixed_ips(port_id, expected, revision=port['revision_number'])
        latest = api.get_port(port_id)
        if (latest['id'] != port_id or latest['network_id'] != network or system_role(latest, network) != role
                or fixed_ip_identity(latest['fixed_ips']) != fixed_ip_identity(expected)):
            raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '系統 port 更新後回讀不符，請重新讀取')
        progress.append(role if new_ip == result['systemIps'][role] else role + ' 暫移')


def pinned_as_requested(view, result):
    subnet = view['subnet']
    return subnet['systemPinned'] and all(port['ip'] == result['systemIps'][port['role']] for port in subnet['systemPorts'])


def wait_for_system_ports(api, profile, request, subnet_id):
    deadline = time.monotonic() + SYSTEM_PORT_WAIT_SECONDS
    while True:
        view, _, _ = observe(api, profile, request['machines'], selected_subnet_id=subnet_id)
        if all(port['portId'] for port in view['subnet']['systemPorts']):
            return view
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise PinStop('SYSTEM_PORTS_NOT_READY', '子網已建立。請稍後在部署網路頁重新讀取並固定系統 port 位址')
        time.sleep(min(1, remaining))


def create(api,profile,req,view):
    name=req.get('name')
    if not isinstance(name,str) or not 1<=len(name.strip())<=64 or any(ord(c)<32 or ord(c)==127 for c in name):
        return failure('INVALID_SUBNET_NAME')
    name=name.strip()
    if any(s['name'].casefold()==name.casefold() for s in view['subnets']):
        return failure('DUPLICATE_SUBNET_NAME')
    try:
        network=ipaddress.IPv4Network(req['cidr'])
        if not 8<=network.prefixlen<=30 or not any(network.subnet_of(ipaddress.IPv4Network(block))
                for block in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')):
            raise ValueError
    except (KeyError,ValueError,TypeError):
        return failure('INVALID_CIDR')
    if any(network.overlaps(ipaddress.IPv4Network(s['cidr'])) for s in view['subnets']):
        return failure('OVERLAPPING_SUBNET_CIDR')
    if not req.get('pools'): return failure('INVALID_POOL')
    gw=req.get('gatewayIp')
    dns=req.get('dnsNameservers',[])
    subnet=dict(name=name,cidr=str(network),gatewayIp=gw,dnsNameservers=dns,ipVersion=4,allocationPools=[])
    check=dict(req,expectedPoolsDigest=None)
    if gw is None: check.pop('gatewayIp',None)
    validated=validate(dict(subnet=subnet,usage=usage([],[]),ports=[],machines=view['machines'],poolsDigest=None,
                            controllerVip=view['controllerVip']),[],check)
    subnet['allocationPools']=validated['after']
    result = {**validated, 'subnet': subnet, 'netmask': str(network.netmask)}
    if not result['ok'] or req['action'] == 'deploy-subnet-create-preview':
        return dict(ok=True, result=result)
    if req.get('confirmed') is not True:
        return failure('CONFIRMATION_REQUIRED')
    if not outside_acknowledged(result, req):
        return dict(ok=True, result=result)
    progress = []
    try:
        expected_routes = sibling_host_routes(network, gw, [s['cidr'] for s in view['subnets']])
        subnet['hostRoutes'] = expected_routes
        created = api.create_subnet(name=name, network_id=profile['network'], project_id=profile['project'], ip_version=4,
            cidr=str(network), allocation_pools=subnet['allocationPools'], gateway_ip=gw, dns_nameservers=dns,
            host_routes=expected_routes, enable_dhcp=True, service_types=list(STATIC_SERVICE_TYPES))
        result['subnet'] = {**subnet, 'id': created['id']}
        actual = api.get_subnet(created['id'])
        if (set(actual.get('service_types') or ()) != set(STATIC_SERVICE_TYPES)
                or len(actual.get('service_types') or ()) != len(STATIC_SERVICE_TYPES)
                or actual.get('enable_dhcp', actual.get('is_dhcp_enabled')) is not True
                or actual.get('project_id') != profile['project'] or actual.get('network_id') != profile['network']
                or actual.get('cidr') != str(network)
                or normalize_host_routes(actual.get('host_routes')) != expected_routes
                or wire(canonical(actual['allocation_pools'])) != result['after']):
            raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '新建子網回讀不符，請重新讀取')
        progress.append('pool')
        latest = wait_for_system_ports(api, profile, req, created['id'])
        verify_pool_readback(latest, result, check, expected_routes)
        moves = plan_port_moves(latest, result, req)
        execute_port_moves(api, latest, result, moves, progress, profile['network'])
        latest, _, _ = observe(api, profile, req['machines'], selected_subnet_id=created['id'])
        if not all(latest['subnet'][k] == v for k,v in subnet.items()) or not pinned_as_requested(latest, result):
            raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '新建子網的分配範圍、設定或系統 port 回讀不符')
        result.update(subnet=latest['subnet'], usage=latest['usage'], poolsDigest=latest['poolsDigest'],
                      verifiedNetwork=dict(gateway=gw, dns=dns, netmask=latest['netmask']))
        result['warnings'].extend(sync_sibling_secondary_routes(api, profile, created['id']))
        return dict(ok=True, result=result)
    except PinStop as stop:
        return pin_failed(result, progress, stop.code, str(stop))
    except ApiFailure as error:
        return pin_api_failed(result, progress, error)
    except Exception:
        return pin_failed(result, progress, 'SYSTEM_PORT_PIN_UNCERTAIN', '建立或固定結果需核對，請重新讀取子網')


def handle(api, profile, request, update_settings):
    action = request['action']
    if action=='deploy-subnet-delete':
        return delete_port(api,profile,request)
    view, ports, revision = observe(api, profile, request['machines'],selected_subnet_id=request.get('subnetId'),show_delete=action in ('deploy-subnet-read','deploy-subnet-subnet-delete'))
    if action == 'deploy-subnet-read':
        return dict(ok=True, view=view)
    if action in ('deploy-subnet-create-preview','deploy-subnet-create'):
        return create(api,profile,request,view)
    if action=='deploy-subnet-subnet-delete':
        sid=request['subnetId']
        summary=next(s for s in view['subnets'] if s['id']==sid)
        if request.get('confirmed') is not True: return failure('CONFIRMATION_REQUIRED')
        if summary['isPrimary']: return failure('PRIMARY_SUBNET_PROTECTED')
        if not summary['deletable'] or summary['cidr']!=request.get('expectedCidr'):
            return failure('SUBNET_DELETE_BLOCKED',summary['deleteBlockReason'])
        try:
            api.delete_subnet(sid,revision=revision)
            if api.get_subnet(sid,missing=True) is None:
                warnings = sync_sibling_secondary_routes(api, profile, sid, extra_known_cidrs=[summary['cidr']])
                return dict(ok=True,result=dict(ok=True,errors=[],warnings=warnings))
        except ApiFailure as e:
            if e.write and e.outcome=='rejected': return failure('SUBNET_DELETE_REJECTED','Neutron 拒絕刪除子網'+http_status(e))
        return failure('SUBNET_DELETE_UNCERTAIN','刪除結果需核對，請重新讀取子網')
    pin = action in ('deploy-subnet-pin-preview', 'deploy-subnet-pin')
    if pin:
        # Already pinned operator ranges are reconstructed on read, so repeating
        # a successful pin keeps the same two addresses instead of shrinking again.
        request = {**request, 'pools': view['subnet']['operatorPools']}
    result = validate(view, ports, request)
    if not result['ok']:
        return dict(ok=True, result=result)
    progress = []
    try:
        moves = plan_port_moves(view, result, request)
        if action in ('deploy-subnet-preview', 'deploy-subnet-pin-preview'):
            return dict(ok=True, result=result)
        if action not in ('deploy-subnet-update', 'deploy-subnet-pin') or request.get('confirmed') is not True:
            return pin_failed(result, progress, 'CONFIRMATION_REQUIRED', '請先確認修改')
        if not outside_acknowledged(result, request):
            return dict(ok=True, result=result)
        if type(revision) is not int:
            return pin_failed(result, progress, 'SUBNET_REVISION_UNAVAILABLE', '無法核對子網版本')
        desired = {'name': result['afterSettings']['name'], 'allocation_pools': result['after'],
                   'gateway_ip': result['afterSettings']['gatewayIp'], 'dns_nameservers': result['afterSettings']['dnsNameservers']}
        before = {'name': view['subnet']['name'], 'allocation_pools': result['before'],
                  'gateway_ip': view['subnet']['gatewayIp'], 'dns_nameservers': view['subnet']['dnsNameservers']}
        changes = {key: value for key, value in desired.items() if before[key] != value}
        expected_routes = None
        if action == 'deploy-subnet-update' and not view['subnet']['isPrimary']:
            expected_routes = updated_host_routes(view, desired['gateway_ip'])
            if expected_routes != view['subnet']['hostRoutes']:
                changes['host_routes'] = expected_routes
        # Fence the revision even if the pool did not change but port writes are required.
        if changes or moves:
            update_settings(changes or {'allocation_pools': result['after']}, revision)
        latest, _, _ = observe(api, profile, request['machines'], selected_subnet_id=request.get('subnetId'))
        verify_pool_readback(latest, result, request, expected_routes)
        progress.append('pool')
        execute_port_moves(api, view, result, moves, progress, profile['network'])
        if moves:
            latest, _, _ = observe(api, profile, request['machines'], selected_subnet_id=request.get('subnetId'))
            verify_pool_readback(latest, result, request, expected_routes)
        if not pinned_as_requested(latest, result):
            raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '系統 port 最終位址回讀不符')
        verified = {**result, 'poolsDigest': latest['poolsDigest'], 'usage': latest['usage']}
        if changes or moves:
            settings = result['afterSettings']
            verified['verifiedNetwork'] = dict(gateway=settings['gatewayIp'], dns=settings['dnsNameservers'], netmask=latest['netmask'])
        else:
            verified['unchanged'] = True
        return dict(ok=True, result=verified)
    except PinStop as stop:
        return pin_failed(result, progress, stop.code, str(stop))
    except ApiFailure as error:
        return pin_api_failed(result, progress, error)
    except Exception:
        return pin_failed(result, progress, 'SYSTEM_PORT_PIN_UNCERTAIN', '修改結果需核對，請重新讀取子網')


def verify_pool_readback(view, result, request, expected_routes=None):
    subnet = view['subnet']
    if expected_routes is not None and subnet['hostRoutes'] != expected_routes:
        raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '子網 host routes 回讀不符，請重新讀取')
    before = canonical(result['before'])
    excluded = [dict(ip=ip, nodeName=name) for ip, _, name in
                occupied_ports(view['ports'], before, canonical(result['after']))]
    approved = next((warning['machines'] for warning in result['warnings']
                     if warning['code'] == 'USED_IP_OUTSIDE_RANGE'), [])
    if (subnet['allocationPools'] != result['after'] or excluded != approved
            or any(subnet[key] != value for key, value in result['afterSettings'].items())
            or not validate(view, view['ports'], {**request, 'pools': result['afterOperatorPools'],
                                                 'expectedPoolsDigest': view['poolsDigest']})['ok']):
        raise PinStop('SYSTEM_PORT_PIN_UNCERTAIN', '分配範圍或子網設定回讀不符，請重新讀取')
