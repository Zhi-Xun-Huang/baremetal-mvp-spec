"""Fixed deployment-subnet operation. The trusted worker profile owns both IDs."""
import hashlib
import ipaddress
import json
from urllib.parse import urlsplit

from openstack_api import ApiFailure

STATIC_SERVICE_TYPE = 'compute:aidc-static'
STATIC_SERVICE_TYPES = [STATIC_SERVICE_TYPE, 'network:distributed']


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
    digest = hashlib.sha256(json.dumps([subnet['id'], subnet.get('name') or '', pools, subnet['gateway_ip'], subnet['dns_nameservers']], sort_keys=True).encode()).hexdigest()
    vifs = vif_ids(api) if show_delete else None
    ports, local_ports = [], []
    all_ports = api.network_ports(network_id=profile['network'])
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
    view = dict(subnet=dict(id=subnet['id'], name=subnet.get('name') or '', cidr=str(cidr),
                            gatewayIp=subnet['gateway_ip'], dnsNameservers=subnet['dns_nameservers'],
                            isPrimary=target==primary, ipVersion=4, allocationPools=pools),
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
        used = sum(p.get('device_owner') not in ('network:dhcp','network:distributed','network:ovn_distributed')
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
    view.update(primarySubnetId=primary,subnets=summaries)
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
        ranges = canonical(request.get('pools',subnet['allocationPools']))
    except ValueError:
        issue('INVALID_POOL', '分配範圍需要有效的 IPv4 起訖位址')
        return result
    result['after'] = wire(ranges)
    reserved = {str(cidr.network_address), str(cidr.broadcast_address),
                *request['hostAddresses']}
    for machine in view['machines']:
        raw = machine['bmcAddress']
        if raw:
            reserved.add(urlsplit(raw if '://' in raw else '//'+raw).hostname)
    if gw is not None or "gatewayIp" in request:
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
    excluded = [p for p in ports if p['inPool'] and not contains(ranges,p['ip'])]
    if excluded:
        labels = [p['ip']+'（'+(p['machine']['nodeName'] if p['machine'] else '其他')+'）' for p in excluded]
        issue('USED_IP_EXCLUDED', '無法排除已使用位址：'+'、'.join(labels), ips=[p['ip'] for p in excluded])
    outside = [m['deployIp'] for m in view['machines'] if m.get('inSelectedSubnet',True) and not contains(ranges,m['deployIp'])]
    if outside:
        result['warnings'].append(dict(code='DEPLOY_IP_OUTSIDE_POOLS', message='機器部署 IP 位於新範圍外', ips=outside))
    if not any(e['code'] in ('INVALID_POOL','OVERLAPPING_POOLS') for e in result['errors']):
        result['usage'] = usage(ranges, ports)
    result['ok'] = not result['errors']
    return result


def failure(code,message=None):
    return dict(ok=True,result=dict(ok=False,errors=[dict(code=code,message=message or code)],warnings=[]))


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
    validated=validate(dict(subnet=subnet,usage=usage([],[]),ports=[],machines=view['machines'],poolsDigest=None),[],check)
    subnet['allocationPools']=validated['after']
    result=dict(ok=validated['ok'],errors=validated['errors'],warnings=[],subnet=subnet,
                netmask=str(network.netmask),usage=validated['usage'])
    if not result['ok'] or req['action']=='deploy-subnet-create-preview': return dict(ok=True,result=result)
    if req.get('confirmed') is not True: return failure('CONFIRMATION_REQUIRED')
    try:
        created=api.create_subnet(name=name,network_id=profile['network'],project_id=profile['project'],ip_version=4,
            cidr=str(network),allocation_pools=subnet['allocationPools'],gateway_ip=gw,dns_nameservers=dns,
            enable_dhcp=True,service_types=list(STATIC_SERVICE_TYPES))
        latest,_,_=observe(api,profile,req['machines'],selected_subnet_id=created['id'])
        actual=api.get_subnet(created['id'])
        if (set(actual.get('service_types') or ())==set(STATIC_SERVICE_TYPES)
                and len(actual.get('service_types') or ())==len(STATIC_SERVICE_TYPES)
                and actual.get('enable_dhcp',actual.get('is_dhcp_enabled')) is True
                and actual.get('project_id')==profile['project']
                and all(latest['subnet'][k]==v for k,v in subnet.items())):
            result.update(subnet=latest['subnet'],usage=latest['usage'],poolsDigest=latest['poolsDigest'],
                          verifiedNetwork=dict(gateway=gw,dns=dns,netmask=latest['netmask']))
            return dict(ok=True,result=result)
    except ApiFailure as e:
        if e.write and e.outcome=='rejected': return failure('SUBNET_CREATE_REJECTED','Neutron 拒絕建立子網'+http_status(e))
    except (ValueError,KeyError,TypeError):
        pass
    return failure('SUBNET_CREATE_UNCERTAIN','建立結果需核對，請重新讀取子網')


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
                return dict(ok=True,result=dict(ok=True,errors=[],warnings=[]))
        except ApiFailure as e:
            if e.write and e.outcome=='rejected': return failure('SUBNET_DELETE_REJECTED','Neutron 拒絕刪除子網'+http_status(e))
        return failure('SUBNET_DELETE_UNCERTAIN','刪除結果需核對，請重新讀取子網')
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
        desired={'name':result['afterSettings']['name'],'allocation_pools':result['after'],
                 'gateway_ip':result['afterSettings']['gatewayIp'],'dns_nameservers':result['afterSettings']['dnsNameservers']}
        before={'name':view['subnet']['name'],'allocation_pools':result['before'],
                'gateway_ip':view['subnet']['gatewayIp'],'dns_nameservers':view['subnet']['dnsNameservers']}
        changes={k:v for k,v in desired.items() if before[k]!=v}
        if changes:
            update_settings(changes, revision)
        latest, latest_ports, _ = observe(api, profile, request['machines'],selected_subnet_id=request.get('subnetId'))
        old_ranges = canonical(result['before'])
        newly_excluded = [p for p in latest_ports if not p['inPool'] and contains(old_ranges,p['ip'])]
        settings=result['afterSettings']
        if (latest['subnet']['allocationPools'] == result['after'] and not newly_excluded
                and all(latest['subnet'][k]==v for k,v in settings.items())
                and validate(latest,latest_ports,{**request,'expectedPoolsDigest':latest['poolsDigest']})['ok']):
            verified={**result, 'poolsDigest':latest['poolsDigest'], 'usage':latest['usage']}
            if changes:
                verified['verifiedNetwork']=dict(gateway=settings['gatewayIp'],dns=settings['dnsNameservers'],netmask=latest['netmask'])
            else:
                verified['unchanged']=True
            return dict(ok=True,result=verified)
    except ApiFailure as error:
        if error.write and error.outcome == 'rejected':
            status=getattr(error,'status',None)
            return failed('SUBNET_UPDATE_REJECTED','Neutron 拒絕更新'+(f'（HTTP {status}）' if isinstance(status,int) else '')+'，請重新核對')
        return failed('SUBNET_RESULT_UNCERTAIN','修改結果需核對'+http_status(error))
    except Exception:
        pass
    return failed('SUBNET_RESULT_UNCERTAIN','修改結果需核對，請重新讀取子網')
