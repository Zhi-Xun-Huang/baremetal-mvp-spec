"""In-memory I2 double. No SDK/auth imports, subprocesses or network access."""
from copy import deepcopy
from openstack_api import OPERATIONS, ApiFailure, normalize_node, port_view


class FakeOpenStack:
    operations = OPERATIONS

    # Batch-test switches (T29b). All default off: with no switch set the double behaves exactly as before.
    #   strict: duplicate fixed IP / already-bound VIF are rejected like real Neutron/Ironic (409).
    #   staged: provision transitions go through intermediate states and move only on advance().
    #   max_active_deploys: staged-only shared capacity; a deploy beyond it fails with an unknown 503.
    STAGES = {'active': ('deploying', 'wait call-back', 'active'), 'clean': ('cleaning', 'manageable')}
    NODE_OPS = frozenset(('get_node', 'find_node', 'validate_node', 'list_node_vifs', 'delete_node', 'patch_node',
                          'set_node_provision_state', 'set_node_power_state', 'set_node_maintenance', 'unset_node_maintenance',
                          'set_node_raid_config', 'attach_vif_to_node', 'detach_vif_from_node'))

    def __init__(self, *, nodes=(), ports=(), network_ports=(), networks=(), images=(), project_id='SYN-PROJECT',
                 strict=False, staged=False, max_active_deploys=None, retain_vifs_on_undeploy=False, subnets=(),
                 controller_vip=None):
        self.project_id = project_id
        self.controller_vip = controller_vip
        self.strict, self.staged, self.max_active_deploys = strict, staged, max_active_deploys
        self.retain_vifs_on_undeploy = retain_vifs_on_undeploy
        self.adopt_failures = set()
        self.node_faults, self.pending = {}, {}
        self.node_data = {n.get('id', n.get('uuid')): normalize_node(deepcopy(n)) for n in nodes}
        self.port_data = {p.get('id', p.get('uuid')): deepcopy(p) for p in ports}
        self.network_port_data = {p['id']: deepcopy(p) for p in network_ports}
        self.network_data = {n['id']: deepcopy(n) for n in networks}
        self.subnet_data = {s['id']: deepcopy(s) for s in subnets}
        self.image_data = {i['id']: deepcopy(i) for i in images}
        self.calls, self.faults, self.groups, self.vifs = [], {}, [], {}

    def inject(self, op, *, outcome=None, kind='http', after=False, status_code=409, timeout=False, node=None):
        if op not in OPERATIONS:raise ValueError('UNKNOWN_FAKE_OPERATION')
        if timeout:kind='timeout'
        if outcome is None:outcome='unknown' if timeout or after or status_code>=500 else 'rejected'
        if after and outcome=='rejected':raise ValueError('APPLIED_WRITE_CANNOT_BE_REJECTED')
        fault=(outcome,kind,after,status_code if kind in ('http','forbidden') else None)
        if node is None:
            self.faults.setdefault(op, []).append(fault)
        else:
            self.node_faults.setdefault((op, self._node_id(node)), []).append(fault)

    def external_change(self, node, **values):
        self.node_data[node].update(deepcopy(values))

    def _node_id(self, node):
        if node in self.node_data:
            return node
        return next((k for k, n in self.node_data.items() if n.get('name') == node), node)

    def _call_node(self, op, args, kwargs):
        # Which node a call belongs to (None for network/image/driver calls). Never raises.
        if op in self.NODE_OPS and args:
            return self._node_id(args[0])
        if op == 'create_node':
            return kwargs.get('id', kwargs.get('uuid'))
        if op == 'create_port':
            return kwargs.get('node_id')
        if op == 'patch_port' and args:
            return (self.port_data.get(args[0]) or {}).get('node_id')
        return None

    def _call(self, op, action, *args, **kwargs):
        node = self._call_node(op, args, kwargs)
        self.calls.append({'op': op, 'write': OPERATIONS[op], 'node': node, 'args': deepcopy(args), 'kwargs': deepcopy(kwargs)})
        queue = self.node_faults.get((op, node)) or self.faults.get(op)
        fault = queue.pop(0) if queue else None
        if fault and not fault[2]:
            raise ApiFailure(fault[1], op, write=OPERATIONS[op], outcome=fault[0], status=fault[3])
        value = action()
        if fault:
            raise ApiFailure(fault[1], op, write=OPERATIONS[op], outcome=fault[0], status=fault[3])
        return deepcopy(value)

    def _node(self, node):
        value = self.node_data.get(node) or next((n for n in self.node_data.values() if n.get('name') == node), None)
        if value is None:
            raise ApiFailure('not_found', 'get_node')
        return value

    def get_node(self, node): return self._call('get_node', lambda: _masked(self._node(node)), node)
    def find_node(self, node, ignore_missing=True):
        return self._call('find_node', lambda: self.node_data.get(node) or next((n for n in self.node_data.values() if n.get('name') == node), None), node)
    def nodes(self, details=False): return self._call('nodes', lambda: list(self.node_data.values()), details=details)
    def ports(self, details=False, **query):
        return self._call('ports', lambda: [p for p in self.port_data.values() if all(p.get(k) == v for k, v in query.items())], **query)
    def port_groups(self, details=False, **query): return self._call('port_groups', lambda: self.groups, **query)
    def list_node_vifs(self, node): return self._call('list_node_vifs', lambda: [{'id': v} for v in self.vifs.get(node, [])], node)
    def validate_node(self, node, required=()): return self._call('validate_node', lambda: {n: {'result': True} for n in ('boot','deploy','management','network','power','raid','storage')}, node)
    def get_driver(self, driver): return self._call('get_driver', lambda: {'enabled_boot_interfaces': ['ipxe','pxe','redfish-virtual-media']}, driver)
    def create_node(self, **attrs):
        def create():
            if not attrs.get('owner'):
                raise ApiFailure('owner_required', 'create_node', write=True, outcome='rejected')
            if attrs['id'] in self.node_data:
                raise ApiFailure('conflict', 'create_node', write=True, outcome='rejected')
            self.node_data[attrs['id']] = normalize_node({**attrs, 'provision_state': 'enroll'})
            return self.node_data[attrs['id']]
        return self._call('create_node', create, **attrs)
    def delete_node(self, node, ignore_missing=False):
        def delete():
            self.node_data.pop(node, None)
            self.port_data = {k:p for k,p in self.port_data.items() if p.get('node_id') != node}
        return self._call('delete_node', delete, node)
    def create_port(self, **attrs):
        def create():
            import uuid
            value = {'id': str(uuid.uuid4()), **attrs}; self.port_data[value['id']] = value
            return value
        return self._call('create_port', create, **attrs)
    @staticmethod
    def _patch(value, patches):
        for patch in patches:
            parts = [p.replace('~1','/').replace('~0','~') for p in patch['path'].strip('/').split('/')]
            parent = value
            for p in parts[:-1]: parent = parent.setdefault(p,{})
            if patch['op'] == 'remove': parent.pop(parts[-1],None)
            else: parent[parts[-1]] = deepcopy(patch['value'])
        return value
    def patch_node(self, node, patch, retry_on_conflict=False):
        def update():
            target=self._node(node)
            # Ironic 2025.1 guards generic PATCH when a provision target is pending.
            allowed={'deploy failed','inspecting','inspect failed','inspect wait','clean failed','error',
                     'verifying','adopt failed','rescue failed','unrescue failed','service','service hold','service failed'}
            if target.get('target_provision_state') and target.get('provision_state') not in allowed:
                raise ApiFailure('http','patch_node',write=True,outcome='rejected',status=409)
            return self._patch(target,patch)
        return self._call('patch_node',update,node,patch)
    def patch_port(self, port, patch): return self._call('patch_port', lambda: self._patch(self.port_data[port],patch),port,patch)
    # Like Ironic: a direct manage (no conductor callback) keeps last_error;
    # clean/provide/deploy/undeploy start work in a callback and clear it.
    def set_node_provision_state(self, node, target, **attrs):
        if target == 'adopt':
            def adopt():
                value = self._node(node)
                if value['provision_state'] not in ('manageable','adopt failed') or not value['instance_info']:
                    raise ApiFailure('conflict','set_node_provision_state',write=True,outcome='rejected')
                failed = node in self.adopt_failures
                self.adopt_failures.discard(node)
                value.update(provision_state='adopt failed' if failed else 'active',
                             target_provision_state='active' if failed else None, last_error='synthetic' if failed else None)
            return self._call('set_node_provision_state',adopt,node,target,**attrs)
        if target == 'deleted' and self.retain_vifs_on_undeploy:
            return self._call('set_node_provision_state',lambda: self._node(node).update(
                provision_state='available',target_provision_state=None,last_error=None,instance_info={},instance_uuid=None),node,target,**attrs)
        if self.staged and target in self.STAGES:
            return self._call('set_node_provision_state', lambda: self._stage(node, target), node, target, **attrs)
        return self._call('set_node_provision_state', lambda: self._node(node).update(provision_state={'manage':'manageable','provide':'available','clean':'manageable','active':'active','deleted':'available'}[target],target_provision_state=None,**({} if target=='manage' else {'last_error':None}),**({'instance_info':{},'instance_uuid':None} if target=='deleted' else {})) or (self.vifs.__setitem__(node,[]) if target=='deleted' else None),node,target,**attrs)
    def _stage(self, node, target):
        value, stages = self._node(node), self.STAGES[target]
        if target == 'active' and self.max_active_deploys is not None:
            busy = sum(1 for n in self.node_data.values() if n.get('provision_state') in ('deploying', 'wait call-back'))
            if busy >= self.max_active_deploys:
                # Not applied, yet a 5xx is never proof of rejection: the caller must treat it as unknown.
                raise ApiFailure('http_503', 'set_node_provision_state', write=True, outcome='unknown')
        value.update(provision_state=stages[0], target_provision_state=target, last_error=None)
        self.pending[self._node_id(node)] = list(stages[1:])

    def advance(self, node, steps=1):
        # Move a staged node forward; the last stage clears the target. No-op for a node with nothing pending.
        node = self._node_id(node)
        for _ in range(steps):
            queue = self.pending.get(node)
            if not queue:
                break
            value = self.node_data[node]
            value['provision_state'] = queue.pop(0)
            if not queue:
                value['target_provision_state'] = None
                self.pending.pop(node, None)
        return self.node_data[node]['provision_state']

    def advance_all(self, steps=1):
        return {n: self.advance(n, steps) for n in list(self.pending)}

    def set_node_power_state(self, node, target, timeout=None):
        final={'power on':'power on','rebooting':'power on','soft rebooting':'power on','power off':'power off','soft power off':'power off'}[target]
        # Ironic clears last_error when a power action succeeds.
        return self._call('set_node_power_state', lambda: self._node(node).update(power_state=final,target_power_state=None,last_error=None),node,target,timeout=timeout)
    def unset_node_maintenance(self,node): return self._call('unset_node_maintenance',lambda:self._node(node).update(maintenance=False,is_maintenance=False),node)
    def set_node_maintenance(self,node,reason):
        return self._call('set_node_maintenance',
                          lambda:self._node(node).update(maintenance=True,is_maintenance=True,maintenance_reason=reason),
                          node,reason=reason)
    def set_node_raid_config(self,node,config): return self._call('set_node_raid_config',lambda:self._node(node).update(target_raid_config=config),node,config)
    def attach_vif_to_node(self,node,vif,port_id=None):
        def attach():
            if self.strict and any(vif in v for v in self.vifs.values()):
                raise ApiFailure('conflict','attach_vif_to_node',write=True,outcome='rejected')
            self.vifs.setdefault(node,[]).append(vif)
        return self._call('attach_vif_to_node',attach,node,vif,port_id=port_id)
    def detach_vif_from_node(self,node,vif): return self._call('detach_vif_from_node',lambda:self.vifs.get(node,[]).remove(vif),node,vif)
    def get_port(self,port,*,missing=False):
        def read():
            if port not in self.network_port_data and not missing:raise ApiFailure('not_found','get_port')
            return port_view(self.network_port_data.get(port))
        return self._call('get_port',read,port)
    def network_ports(self,**query):
        def matches(p):
            return all(any(x.get('ip_address')==v[0].split('=',1)[1] for x in p.get('fixed_ips',[])) if k=='fixed_ips' else p.get(k)==v for k,v in query.items())
        return self._call('network_ports',lambda:[port_view(p) for p in self.network_port_data.values() if matches(p)],**query)
    def get_network(self,network): return self._call('get_network',lambda:self.network_data[network],network)
    def fleet_vif_ids(self):
        return {vif for vifs in self.vifs.values() for vif in vifs}

    def update_subnet_settings(self, subnet, changes, revision):
        def update():
            row=self.subnet_data[subnet]
            if row['revision_number']!=revision:
                raise ApiFailure('conflict','update_subnet_settings',write=True,outcome='rejected')
            row.update(deepcopy(changes))
            row['revision_number']+=1
        return self._call('update_subnet_settings',update,subnet,changes,revision)

    def update_network_port_fixed_ips(self, port, fixed_ips, *, revision):
        def update():
            row = self.network_port_data[port]
            if revision != row['revision_number']:
                raise ApiFailure('conflict', 'update_network_port_fixed_ips', write=True, outcome='rejected', status=412)
            for other in self.network_port_data.values():
                if other['id'] != port and any(fixed in other['fixed_ips'] for fixed in fixed_ips):
                    raise ApiFailure('conflict', 'update_network_port_fixed_ips', write=True, outcome='rejected', status=409)
            row['fixed_ips'] = deepcopy(fixed_ips)
            row['revision_number'] += 1
        return self._call('update_network_port_fixed_ips', update, port, fixed_ips=fixed_ips, revision=revision)

    def network_subnets(self, **query):
        return self._call('network_subnets',lambda:[s for s in self.subnet_data.values() if all(s.get(k)==v for k,v in query.items())],**query)

    def create_subnet(self, **attrs):
        def create():
            from uuid import uuid4
            subnet = dict(deepcopy(attrs), id=str(uuid4()), revision_number=0)
            subnet.setdefault('host_routes', [])
            self.network_data[attrs['network_id']].setdefault('subnets',[]).append(subnet['id'])
            self.subnet_data[subnet['id']] = subnet
            return subnet
        return self._call('create_subnet',create,**attrs)

    def delete_subnet(self, subnet, *, revision=None):
        def delete():
            row=self.subnet_data[subnet]
            if revision is not None and revision != row['revision_number']:
                raise ApiFailure('conflict','delete_subnet',write=True,outcome='rejected')
            self.network_data[row['network_id']]['subnets'].remove(subnet)
            del self.subnet_data[subnet]
        return self._call('delete_subnet',delete,subnet)

    def get_subnet(self,subnet,*,missing=False): return self._call('get_subnet',lambda:self.subnet_data.get(subnet) if missing else self.subnet_data[subnet],subnet)
    def create_network_port(self,**attrs):
        def create():
            import uuid
            if self.strict:
                wanted = {(f.get('ip_address'), attrs.get('network_id')) for f in attrs.get('fixed_ips', [])}
                for p in self.network_port_data.values():
                    if any((f.get('ip_address'), p.get('network_id')) in wanted for f in p.get('fixed_ips', [])):
                        raise ApiFailure('conflict', 'create_network_port', write=True, outcome='rejected')
            value={'id':str(uuid.uuid4()),**attrs};self.network_port_data[value['id']]=value;return port_view(value)
        return self._call('create_network_port',create,**attrs)
    def delete_network_port(self,port):
        def delete():
            if port not in self.network_port_data:raise ApiFailure('not_found','delete_network_port',write=True,outcome='unknown')
            self.network_port_data.pop(port)
        return self._call('delete_network_port',delete,port)
    def get_image(self,image): return self._call('get_image',lambda:self.image_data[image],image)

    def update_network_port_description(self, port, description):
        return self._call('update_network_port_description',
                          lambda: self.network_port_data[port].update(description=description),
                          port, description=description)


def _masked(node):
    """Real Ironic masks token-like values in instance_info on read (ramdisk_kernel_arguments included)."""
    import re
    info = node.get('instance_info')
    if isinstance(info, dict) and isinstance(info.get('ramdisk_kernel_arguments'), str):
        node = deepcopy(node)
        node['instance_info']['ramdisk_kernel_arguments'] = re.sub(r'(aidc\.report_token=)\S+', r'\g<1>******',
                                                                   info['ramdisk_kernel_arguments'])
    return node
