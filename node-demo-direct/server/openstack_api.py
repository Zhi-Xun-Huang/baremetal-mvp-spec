"""W-14 I2: explicit SDK boundary; no CLI, clouds.yaml, waits or write retries.

Session creation/authentication is owned by I4. Inject connection_factory in
synthetic tests; importing this module never imports SDKs or connects anywhere.
"""
from copy import deepcopy
from urllib.parse import quote

MICROVERSION = '1.95'
OPERATIONS = {
    'get_node': False, 'find_node': False, 'nodes': False, 'ports': False,
    'port_groups': False, 'list_node_vifs': False, 'validate_node': False,
    'get_driver': False, 'get_port': False, 'network_ports': False,
    'network_subnets': False, 'create_subnet': True, 'delete_subnet': True, 'get_network': False, 'get_subnet': False, 'get_image': False, 'list_images': False,
    'create_node': True, 'delete_node': True, 'create_port': True,
    'patch_node': True, 'patch_port': True, 'set_node_provision_state': True,
    'set_node_power_state': True, 'set_node_maintenance': True, 'unset_node_maintenance': True,
    'set_node_raid_config': True, 'attach_vif_to_node': True,
    'detach_vif_from_node': True, 'create_network_port': True,
    'delete_network_port': True, 'update_subnet_settings': True, 'update_network_port_fixed_ips': True,
    'update_network_port_description': True,
    'fleet_vif_nodes': False, 'fleet_vifs': False,
}
# Ironic (ironic/common/neutron.py get_client) talks to Neutron with the requester's
# token unless that token is system-scoped, then with its own service credentials.
# Cleaning/provisioning ports live in Ironic's service project and VIF ports in the
# network owner's project, invisible to the Demo project; so every request that makes
# Ironic touch Neutron goes out system-scoped (C4 amendment, verified 2026-10-30).
ONBOARD = frozenset(('create_node', 'delete_node', 'get_driver',
                     'set_node_provision_state', 'attach_vif_to_node', 'detach_vif_from_node',
                     'fleet_vif_nodes','fleet_vifs'))
# Neutron port/subnet work on the provisioning network needs its owner project's member role
# (Neutron 2025.1 SRBAC hides project-owned subnets from system-scoped tokens with 404).
# Uses the `network` credential (with PUT /v2.0/subnets/* access rule) when configured.
NETWORK = frozenset(('network_subnets','create_subnet','delete_subnet','get_port', 'network_ports', 'get_network', 'get_subnet',
                     'create_network_port', 'delete_network_port', 'update_subnet_settings', 'update_network_port_fixed_ips',
                     'update_network_port_description'))
PHASES = {
    'get_node':'baremetal.node.show','find_node':'baremetal.node.show','nodes':'baremetal.node.list',
    'ports':'baremetal.port.list','port_groups':'baremetal.port.list','list_node_vifs':'baremetal.node.vif.list',
    'validate_node':'baremetal.node.validate','get_driver':'driver.show',
    'create_node':'baremetal.node.create','delete_node':'baremetal.node.delete',
    'create_port':'baremetal.port.create','patch_node':'baremetal.node.set','patch_port':'baremetal.port.set',
    'set_node_provision_state':'baremetal.node.set','set_node_power_state':'baremetal.node.power',
    'set_node_maintenance':'baremetal.node.maintenance.set','unset_node_maintenance':'baremetal.node.maintenance.unset',
    'set_node_raid_config':'baremetal.node.set',
    'attach_vif_to_node':'baremetal.node.vif.attach','detach_vif_from_node':'baremetal.node.vif.detach',
    'network_subnets':'subnet.list','create_subnet':'subnet.create','delete_subnet':'subnet.delete','get_port':'port.show','network_ports':'port.list','get_network':'network.show','get_subnet':'subnet.show',
    'create_network_port':'port.create','delete_network_port':'port.delete','update_subnet_settings':'subnet.set','get_image':'image.show','list_images':'image.list',
    'fleet_vif_nodes':'baremetal.node.list','fleet_vifs':'baremetal.node.vif.list',
    'update_network_port_fixed_ips':'port.set-fixed-ips',
    'update_network_port_description':'port.set-description',
}


class ApiFailure(RuntimeError):
    def __init__(self, kind, op, *, write=False, outcome=None, status=None):
        # Provider exceptions/URLs/bodies may contain credentials: never stringify them.
        super().__init__('OPENSTACK_WRITE_REJECTED' if outcome == 'rejected'
                         else 'CLI_WRITE_RESULT_UNCERTAIN' if write else 'CLI_READ_FAILED')
        self.kind, self.op, self.write = kind, op, write
        # The HTTP status code alone carries no credential and tells 403 from 409/412.
        self.status = status if isinstance(status, int) else None
        self.outcome = outcome or ('unknown' if write else 'failed')
        service='neutron' if op in NETWORK else 'glance' if op=='get_image' else 'ironic'
        self.context = {'phase': service+'.'+PHASES.get(op,'operation'), 'writeRequested': write,
                        'timeout': kind == 'timeout', 'outcome': self.outcome, 'httpStatus': self.status}


def classify(error, op):
    status = getattr(error, 'status_code', None) or getattr(error, 'http_status', None)
    if status is None:
        status = getattr(getattr(error, 'response', None), 'status_code', None)
    # Only explicit rejection codes. 408 may follow processing; 404 on writes
    # is conservatively unknown (could be scope masking or already deleted).
    rejected = status in (400, 401, 403, 405, 406, 409, 412, 413, 415, 422, 429)
    kind = 'timeout' if isinstance(error, TimeoutError) or 'timeout' in type(error).__name__.lower() else 'http' if status else 'transport'
    return ApiFailure(kind, op, write=OPERATIONS[op],
                      outcome='rejected' if rejected else 'unknown' if OPERATIONS[op] else 'failed',
                      status=status if isinstance(status, int) else None)


def plain(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    if hasattr(value, 'result'):
        return {'result': value.result, 'reason': getattr(value, 'reason', None)}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if hasattr(value, 'to_dict'):
        return plain(value.to_dict())
    return plain(dict(value))


def port_view(value):
    if value is None:return None
    value=plain(value)
    if 'port_security_enabled' not in value and 'is_port_security_enabled' in value:
        value['port_security_enabled']=value['is_port_security_enabled']
    return value


def close_session(connection):
    try:
        if connection is not None and getattr(connection,'close',None):connection.close()
    except Exception:
        pass  # Cleanup must not expose provider text or hide a known outcome.


def normalize_node(value):
    if value is None:
        return None
    value = plain(value)
    for wire, sdk in {'uuid': 'id', 'automated_clean': 'is_automated_clean_enabled',
                      'maintenance': 'is_maintenance', 'instance_uuid': 'instance_id',
                      'allocation_uuid': 'allocation_id', 'disable_power_off': 'is_power_off_disabled',
                      'console_enabled': 'is_console_enabled', 'protected': 'is_protected'}.items():
        if wire not in value and sdk in value:
            value[wire] = value[sdk]
        if sdk not in value and wire in value:
            value[sdk] = value[wire]
    return value


# Glance core image fields; everything else is an image property (as the CLI shows it).
IMAGE_CORE = frozenset(('id', 'name', 'status', 'visibility', 'protected', 'checksum', 'owner', 'size',
                        'virtual_size', 'min_disk', 'min_ram', 'disk_format', 'container_format',
                        'created_at', 'updated_at', 'tags', 'file', 'schema', 'self', 'direct_url',
                        'locations', 'location', 'os_hidden', 'properties', 'stores'))


def image_view(value):
    if value is None:
        return None
    value = dict(value)
    props = dict(value.get('properties') or {})
    for key, item in value.items():
        if key not in IMAGE_CORE and item is not None:
            props.setdefault(key, item)
    value['properties'] = props
    return value


class OpenStackApi:
    operations = OPERATIONS

    def __init__(self, session_factory, *, connection_factory=None):
        self.session_factory = session_factory
        self.connection_factory = connection_factory
        self._cached = {}
        self._network_kind = None

    def _kind(self, op):
        if op in ONBOARD:
            return 'onboard'
        if op in NETWORK:
            if self._network_kind is None:
                try:
                    self.session_factory('network')
                    self._network_kind = 'network'
                except Exception as error:
                    # Only a missing section means "not configured"; any other error is real.
                    if 'CREDENTIAL_SECTION_MISSING' not in str(error):
                        raise
                    self._network_kind = 'daily'
            return self._network_kind
        return 'daily'

    def _connection(self, kind):
        if kind in self._cached:
            return self._cached[kind]
        session = self.session_factory(kind)
        if self.connection_factory is None:
            from openstack.connection import Connection
            factory = Connection
        else:
            factory = self.connection_factory
        connection = factory(session=session, baremetal_api_version=MICROVERSION,
                             connect_retries=0, status_code_retries=0)
        # Pin the actual proxies too; SDK baremetal conflict retries default on.
        for service in ('baremetal', 'network', 'image'):
            proxy = getattr(connection, service, None)
            if proxy is not None:
                proxy.connect_retries = 0
                proxy.status_code_retries = 0
        if kind in ('daily', 'network'):
            self._cached[kind] = connection
        return connection

    @property
    def project_id(self):
        session = self._connection('daily').session
        return session.auth.get_project_id(session)

    def _invoke(self, op, service, method, *args, many=False, missing=False, raw_response=False, transform=None, **kwargs):
        connection = None
        kind = 'daily'
        try:
            kind = self._kind(op)
            connection = self._connection(kind)
            result = getattr(getattr(connection, service), method)(*args, **kwargs)
            if raw_response:
                result.raise_for_status()
                return None
            if OPERATIONS[op] and op not in ('create_port','create_network_port','create_subnet'):
                # SDK often returns a full Node including driver_info secrets.
                # C2 persists submit results: a mutation ACK must carry no Node.
                return None
            if transform is not None:
                result = transform(result)
            # Consume pagination inside the failure boundary.
            return plain(list(result) if many else result)
        except ApiFailure:
            raise
        except Exception as error:
            status = getattr(error, 'status_code', None) or getattr(error, 'http_status', None)
            if missing and status == 404 and not OPERATIONS[op]:
                return None
            raise classify(error, op) from None
        finally:
            if kind == 'onboard' and connection is not None:
                # Do not retain the high-privilege session between operations.
                close_session(connection)

    def _rest(self, op, method, path, body=None, missing=False, kind=None):
        """Ironic REST at MICROVERSION. openstacksdk 4.4.0's Node resource stops at
        1.92, so it drops 1.95 fields (disable_power_off) and sends patches at 1.92."""
        kind = kind or ('onboard' if op in ONBOARD else 'daily')
        connection = None
        try:
            connection = self._connection(kind)
            headers = {'Accept': 'application/json'}
            if method == 'patch':
                headers['Content-Type'] = 'application/json'
            response = getattr(connection.baremetal, method)(
                path, json=body, headers=headers, microversion=MICROVERSION, raise_exc=False)
            status = getattr(response, 'status_code', None)
            if missing and status == 404 and not OPERATIONS[op]:
                return None
            if status is None or status >= 400:
                error = RuntimeError('ironic_http')
                error.status_code = status
                raise error
            # Mutation ACK carries no Node (driver_info may hold secrets), as in _invoke.
            return None if OPERATIONS[op] else response.json()
        except ApiFailure:
            raise
        except Exception as error:
            raise classify(error, op) from None
        finally:
            if kind == 'onboard' and connection is not None:
                close_session(connection)

    def get_node(self, node):
        return normalize_node(self._rest('get_node', 'get', '/nodes/' + quote(str(node), safe='')))

    def find_node(self, node, ignore_missing=True):
        found = self._rest('find_node', 'get', '/nodes/' + quote(str(node), safe=''), missing=ignore_missing)
        return normalize_node(found)

    def nodes(self, details=False):
        return [normalize_node(n) for n in self._invoke('nodes', 'baremetal', 'nodes', details=details, many=True)]

    def ports(self, details=False, **query):
        return self._invoke('ports', 'baremetal', 'ports', details=details, many=True, **query)

    def port_groups(self, details=False, **query):
        return self._invoke('port_groups', 'baremetal', 'port_groups', details=details, many=True, **query)

    def list_node_vifs(self, node):
        return [{'id':v} if isinstance(v,str) else v for v in self._invoke('list_node_vifs', 'baremetal', 'list_node_vifs', node, many=True)]

    def validate_node(self, node, required=()):
        return self._invoke('validate_node', 'baremetal', 'validate_node', node, required=required)

    def get_driver(self, driver):
        return self._invoke('get_driver', 'baremetal', 'get_driver', driver)

    def create_node(self, **attrs):
        owner = attrs.get('owner')
        if not isinstance(owner, str) or not owner.strip():
            raise ApiFailure('owner_required', 'create_node', write=True, outcome='rejected')
        # Create and immediate owner readback share this one onboard session.
        conn = None
        submitted = False
        try:
            conn = self._connection('onboard')
            created = conn.baremetal.create_node(**attrs)
            submitted = True
            identifier = plain(created).get('id') or plain(created).get('uuid') or attrs.get('id')
            observed = normalize_node(conn.baremetal.get_node(identifier))
            if observed.get('owner') != owner or observed.get('id',observed.get('uuid')) != identifier:
                raise ApiFailure('owner_mismatch', 'create_node', write=True, outcome='unknown')
            return observed
        except ApiFailure:
            raise
        except Exception as error:
            failure=classify(error, 'create_node')
            if submitted:failure=ApiFailure(failure.kind,'create_node',write=True,outcome='unknown')
            raise failure from None
        finally:
            close_session(conn)

    def delete_node(self, node, ignore_missing=False):
        return self._invoke('delete_node', 'baremetal', 'delete_node', node, ignore_missing=ignore_missing)

    def create_port(self, **attrs):
        return self._invoke('create_port', 'baremetal', 'create_port', **attrs)

    def patch_node(self, node, patch, retry_on_conflict=False):
        if retry_on_conflict is not False:
            raise ApiFailure('retry_forbidden', 'patch_node', write=True, outcome='rejected')
        patch = list(patch)
        # Ironic policy: baremetal:node:update:disable_power_off is system admin only,
        # so a patch touching it goes out with the onboard credential (C4 amendment).
        system = any(isinstance(item, dict) and item.get('path') == '/disable_power_off' for item in patch)
        return self._rest('patch_node', 'patch', '/nodes/' + quote(str(node), safe=''), body=patch,
                          kind='onboard' if system else 'daily')

    def patch_port(self, port, patch):
        return self._invoke('patch_port', 'baremetal', 'patch_port', port, patch)

    def set_node_provision_state(self, node, target, **attrs):
        if 'wait' in attrs:
            raise ApiFailure('wait_forbidden', 'set_node_provision_state', write=True, outcome='rejected')
        # Adoption is the provision transition, never a deploy (target active).
        if target == 'adopt':
            if attrs:
                raise ApiFailure('adopt_options_forbidden', 'set_node_provision_state', write=True, outcome='rejected')
            return self._rest('set_node_provision_state','put','/nodes/'+quote(str(node),safe='')+'/states/provision',
                              body={'target':'adopt'})
        return self._invoke('set_node_provision_state', 'baremetal', 'set_node_provision_state', node, target, wait=False, **attrs)

    def set_node_power_state(self, node, target, timeout=None):
        # Ironic's own soft power timeout (seconds); omitted for hard targets.
        body={'target':target}
        if timeout is not None:body['timeout']=timeout
        return self._invoke('set_node_power_state','baremetal','put',
                            '/nodes/'+quote(node,safe='')+'/states/power',
                            json=body,microversion=MICROVERSION,raw_response=True)

    def unset_node_maintenance(self, node):
        return self._invoke('unset_node_maintenance', 'baremetal', 'unset_node_maintenance', node)

    def set_node_maintenance(self, node, reason):
        return self._rest('set_node_maintenance','put','/nodes/'+quote(str(node),safe='')+'/maintenance',
                          body={'reason':reason},kind='daily')

    def set_node_raid_config(self, node, config):
        # This SDK version has no proxy.set_node_raid_config convenience method.
        return self._invoke('set_node_raid_config','baremetal','put',
                            '/nodes/'+quote(node,safe='')+'/states/raid',
                            json=deepcopy(config),microversion=MICROVERSION,raw_response=True)

    def attach_vif_to_node(self, node, vif, port_id=None):
        return self._invoke('attach_vif_to_node', 'baremetal', 'attach_vif_to_node', node, vif, retry_on_conflict=False, port_id=port_id)

    def detach_vif_from_node(self, node, vif):
        return self._invoke('detach_vif_from_node', 'baremetal', 'detach_vif_from_node', node, vif,ignore_missing=False)

    def get_port(self, port, *, missing=False):
        return port_view(self._invoke('get_port', 'network', 'get_port', port, missing=missing))

    def network_ports(self, **query):
        return [port_view(p) for p in self._invoke('network_ports', 'network', 'ports', many=True, **query)]

    def get_network(self, network):
        return self._invoke('get_network', 'network', 'get_network', network)

    def network_subnets(self, **query):
        return self._invoke('network_subnets', 'network', 'subnets', many=True, **query)

    def create_subnet(self, **attrs):
        return plain(self._invoke('create_subnet', 'network', 'create_subnet', **attrs))

    def delete_subnet(self, subnet, *, revision=None):
        kwargs = {'if_revision': revision} if revision is not None else {}
        return self._invoke('delete_subnet','network','delete_subnet',subnet,ignore_missing=False,**kwargs)

    def get_subnet(self, subnet, *, missing=False):
        return self._invoke('get_subnet', 'network', 'get_subnet', subnet, missing=missing)

    def update_subnet_settings(self, subnet, changes, revision):
        if not changes or set(changes) - {'name','allocation_pools','dns_nameservers','gateway_ip','host_routes'}:
            raise ValueError('Unsupported subnet fields')
        return self._invoke('update_subnet_settings', 'network', 'update_subnet', subnet,
                            if_revision=revision, **changes)

    def fleet_vif_ids(self):
        nodes = self._invoke('fleet_vif_nodes','baremetal','nodes',many=True)
        ids = set()
        for node in nodes:
            for vif in self._invoke('fleet_vifs','baremetal','list_node_vifs',node.get('id') or node['uuid'],many=True):
                value = vif if isinstance(vif,str) else vif['id']
                if not value:
                    raise ValueError('Missing VIF identity')
                ids.add(value)
        return ids

    def create_network_port(self, **attrs):
        return port_view(self._invoke('create_network_port', 'network', 'create_port', **attrs))

    def update_network_port_fixed_ips(self, port, fixed_ips, *, revision):
        if type(revision) is not int:
            raise ValueError('Port revision required')
        return self._invoke('update_network_port_fixed_ips', 'network', 'update_port', port,
                            if_revision=revision, fixed_ips=fixed_ips)

    def delete_network_port(self, port, *, revision=None):
        # ignore_missing=False: a 404 is not proof of our delete; the caller reads back.
        return self._invoke('delete_network_port', 'network', 'delete_port', port, ignore_missing=False,
                            **({'if_revision':revision} if revision is not None else {}))

    def update_network_port_description(self, port, description):
        return self._invoke('update_network_port_description', 'network', 'update_port', port,
                            description=description)

    def list_images(self):
        def wire_pages(images):
            return [image_view(i.to_dict(original_names=True) if hasattr(i, 'to_dict') else i) for i in images]
        return self._invoke('list_images', 'image', 'images', transform=wire_pages)

    def get_image(self, image):
        # SDK attribute names differ from Glance (hash_algo vs os_hash_algo) and SDK lifts
        # standard properties (os_distro, architecture, kernel_id, ...) out of
        # `properties`. Rebuild the CLI/Glance shape remote.py checks against.
        wire = lambda r: r.to_dict(original_names=True) if hasattr(r, 'to_dict') else r
        return image_view(self._invoke('get_image', 'image', 'get_image', image, transform=wire))
