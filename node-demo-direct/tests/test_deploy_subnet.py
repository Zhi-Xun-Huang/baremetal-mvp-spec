import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock, patch
from fake_openstack import FakeOpenStack
from openstack_api import ApiFailure

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from remote import run


def pool(start, end):
    return dict(start='192.0.2.'+str(start), end='192.0.2.'+str(end))


def system_port(role, ip, subnet='s'):
    return dict(id=role, network_id='net', status='ACTIVE', revision_number=3,
                device_owner='network:dhcp' if role=='dhcp' else 'network:distributed',
                device_id='ovnmeta-net' if role=='metadata' else '',
                fixed_ips=[dict(ip_address=ip,subnet_id=subnet)])


class DeploySubnetTests(unittest.TestCase):
    def setUp(self):
        self.api = Mock()
        self.subnet = dict(id='s',network_id='net',name='lab',cidr='192.0.2.0/24',
                           gateway_ip='192.0.2.1',dns_nameservers=['192.0.2.2'],ip_version=4,
                           allocation_pools=[pool(10,20)],revision_number=7)
        self.api.get_subnet.return_value = self.subnet
        self.m = dict(nodeUuid='a',nodeName='A',deployIp='192.0.2.19',mac='ab',bmcAddress='https://192.0.2.5')
        def port(n,device,mac,subnet):
            return dict(id=str(n),network_id='net',fixed_ips=[dict(ip_address='192.0.2.'+str(n),subnet_id=subnet)],
                        mac_address=mac,device_id=device,device_owner='baremetal',name='port',status='DOWN')
        self.api.network_ports.return_value = [port(12,'a','','s'),port(13,'','AB','s'),port(14,'','','other'),port(21,'','','s')]
        self.view = self.call('read')['view']

    def call(self,action,**kw):
        req=dict(profile=dict(network='net',subnet='s'),machines=[self.m],hostAddresses=['192.0.2.6'],
                 action='deploy-subnet-'+action,confirmed=True)
        if hasattr(self,'view'):
            req.update(expectedPoolsDigest=self.view['poolsDigest'],pools=[pool(11,16)])
        return run({**req,**kw},api=self.api,engine=None,emit=lambda _:None)

    def with_system_ports(self, dhcp=23, metadata=24):
        self.api.fleet_vif_ids.return_value=set()
        for role, n in [('dhcp',dhcp),('metadata',metadata)]:
            self.api.network_ports.return_value.append(system_port(role,'192.0.2.'+str(n)))
        self.view=self.call('read')['view']
        self.api.get_port.side_effect=lambda port_id:deepcopy(next(
            p for p in self.api.network_ports.return_value if p['id']==port_id))

        def update_port(port_id, fixed_ips, *, revision):
            ports=self.api.network_ports.return_value
            port=next(p for p in ports if p['id']==port_id)
            if revision!=port['revision_number'] or any(row in other['fixed_ips']
                    for row in fixed_ips for other in ports if other['id']!=port_id):
                raise ApiFailure('conflict','update_network_port_fixed_ips',write=True,outcome='rejected',status=409)
            port.update(fixed_ips=deepcopy(fixed_ips),revision_number=revision+1)
        self.api.update_network_port_fixed_ips.side_effect=update_port

    def secondary(self):
        self.api=FakeOpenStack(networks=[dict(id='net',subnets=['s'])],subnets=[self.subnet])
        return dict(profile=dict(network='net',subnet='s',project='owner'),cidr='10.1.0.0/24',
                    name='secondary',pools=[dict(start='10.1.0.20',end='10.1.0.30')])

    def test_secondary_lifecycle(self):
        attrs=self.secondary()
        create_subnet=self.api.create_subnet
        created=[]
        def create(**kwargs):
            row=create_subnet(**kwargs)
            created.append(row['id'])
            return row
        def provision_system_ports(_seconds):
            for role, ip in [('dhcp','10.1.0.20'),('metadata','10.1.0.21')]:
                self.api.network_port_data[role]=system_port(role,ip,created[0])
        self.api.create_subnet=create
        self.assertTrue(self.call('create-preview',**attrs)['result']['ok'])
        with patch('deploy_subnet.time.sleep',side_effect=provision_system_ports) as wait:
            result=self.call('create',**attrs)['result']
        wait.assert_called_once()
        self.assertTrue(result['ok'],result)
        self.assertEqual(result['after'],[dict(start='10.1.0.20',end='10.1.0.28')])
        self.assertEqual(result['afterOperatorPools'],attrs['pools'])
        self.assertEqual(result['systemIps'],dict(dhcp='10.1.0.29',metadata='10.1.0.30'))
        self.assertTrue(result['subnet']['systemPinned'])
        sid=result['subnet']['id']
        self.assertEqual(self.api.subnet_data[sid]['service_types'],['compute:aidc-static','network:distributed'])
        self.assertEqual(self.call('create-preview',**dict(attrs,name='other'))['result']['errors'][0]['code'],'OVERLAPPING_SUBNET_CIDR')
        view=self.call('read',subnetId=sid)['view']
        self.assertEqual([s['id'] for s in view['subnets']],['s',sid])
        self.assertFalse(view['machines'][0]['inSelectedSubnet'])
        updated=self.call('update',subnetId=sid,expectedPoolsDigest=view['poolsDigest'],
                          name='secondary-renamed',pools=attrs['pools'],dnsNameservers=['10.1.0.1'])['result']
        self.assertTrue(updated['ok'],updated)
        self.assertEqual(self.api.subnet_data[sid]['name'],'secondary-renamed')
        self.assertEqual(self.api.subnet_data[sid]['dns_nameservers'],['10.1.0.1'])
        dup=self.call('preview',subnetId=sid,expectedPoolsDigest=updated['poolsDigest'],
                      name='LAB',pools=attrs['pools'])['result']
        self.assertEqual(dup['errors'][0]['code'],'DUPLICATE_SUBNET_NAME')
        for bad_name in ['','   ','a'*65,'bad\x00name']:
            bad=self.call('preview',subnetId=sid,expectedPoolsDigest=updated['poolsDigest'],
                          name=bad_name,pools=attrs['pools'])['result']
            self.assertEqual(bad['errors'][0]['code'],'INVALID_SUBNET_NAME')
        self.assertEqual(self.call('subnet-delete',subnetId='s',expectedCidr=self.subnet['cidr'])['result']['errors'][0]['code'],'PRIMARY_SUBNET_PROTECTED')
        self.assertTrue(self.call('subnet-delete',subnetId=sid,expectedCidr=attrs['cidr'])['result']['ok'])

    def routed_secondary(self, ports_ready=True):
        attrs=self.secondary()
        self.api.subnet_data['s'].update(cidr='192.168.2.0/24',gateway_ip='192.168.2.254',
                                         allocation_pools=[dict(start='192.168.2.10',end='192.168.2.20')])
        create_subnet=self.api.create_subnet
        def create(**kwargs):
            row=create_subnet(**kwargs)
            if ports_ready:
                for role, suffix in [('dhcp',20),('metadata',21)]:
                    self.api.network_port_data[role]=system_port(role,f'192.168.0.{suffix}',row['id'])
            return row
        self.api.create_subnet=create
        return {**attrs,'cidr':'192.168.0.0/24','pools':[dict(start='192.168.0.20',end='192.168.0.30')]}

    def test_create_sets_split_sibling_routes_and_verifies_no_gateway(self):
        for gateway in ('192.168.0.254',None):
            with self.subTest(gateway=gateway):
                attrs=self.routed_secondary()
                requested=[dict(destination=f'192.168.2.{suffix}/25',nexthop=gateway) for suffix in (0,128)] if gateway else []
                result=self.call('create',**attrs,gatewayIp=gateway)['result']
                self.assertTrue(result['ok'],result)
                created=result['subnet']['id']
                self.assertEqual(self.api.subnet_data[created]['host_routes'],requested)
                self.assertEqual(self.call('read',subnetId=created)['view']['subnet']['hostRoutes'],requested)

    def sibling_sync_fixture(self):
        attrs = self.routed_secondary(ports_ready=False)
        custom = dict(destination='10.99.0.0/24', nexthop='192.168.0.1')
        primary_routes = [dict(destination='10.98.0.0/24', nexthop='192.168.2.1')]
        original = [custom, *self.split_routes(2, '192.168.0.254')]
        self.api.subnet_data['s']['host_routes'] = primary_routes
        self.api.subnet_data['b'] = dict(
            id='b', network_id='net', ip_version=4, revision_number=12,
            name='existing-secondary', cidr='192.168.0.0/24', gateway_ip='192.168.0.254',
            dns_nameservers=[], allocation_pools=[dict(start='192.168.0.20', end='192.168.0.28')],
            host_routes=original)
        create_subnet = self.api.create_subnet

        def create(**kwargs):
            row = create_subnet(**kwargs)
            for role, offset in [('dhcp', 20), ('metadata', 21)]:
                self.api.network_port_data[role] = system_port(role, f'192.168.3.{offset}', row['id'])
            return row

        self.api.create_subnet = create
        attrs.update(name='new-secondary', cidr='192.168.3.0/24', gatewayIp='192.168.3.254', machines=[],
                     pools=[dict(start='192.168.3.20', end='192.168.3.30')])
        return attrs, original, primary_routes

    def split_routes(self, subnet, gateway):
        return [dict(destination=f'192.168.{subnet}.{offset}/25', nexthop=gateway)
                for offset in (0, 128)]

    def test_create_and_delete_sync_other_secondary_routes(self):
        attrs, original, primary_routes = self.sibling_sync_fixture()
        result = self.call('create', **attrs)['result']
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['warnings'], [])
        cid = result['subnet']['id']
        self.assertEqual(result['subnet']['hostRoutes'],
                         self.split_routes(0, '192.168.3.254') + self.split_routes(2, '192.168.3.254'))
        expected = original + self.split_routes(3, '192.168.0.254')
        self.assertEqual(self.api.subnet_data['b']['host_routes'], expected)
        ops = [call['op'] for call in self.api.calls]
        fixed_ip_writes = [i for i, op in enumerate(ops) if op=='update_network_port_fixed_ips']
        self.assertGreater(ops.index('update_subnet_settings'), max(fixed_ip_writes))
        updated = [call['args'] for call in self.api.calls if call['op']=='update_subnet_settings']
        self.assertEqual(updated, [('b', {'host_routes': expected}, 12)])
        self.assertEqual(self.api.subnet_data['s']['host_routes'], primary_routes)

        deleted = self.call('subnet-delete', subnetId=cid, expectedCidr=attrs['cidr'])['result']
        self.assertTrue(deleted['ok'], deleted)
        self.assertEqual(deleted['warnings'], [])
        self.assertNotIn(cid, self.api.subnet_data)
        self.assertEqual(self.api.subnet_data['b']['host_routes'], original)
        self.assertEqual(self.api.subnet_data['s']['host_routes'], primary_routes)
        updated = [call['args'] for call in self.api.calls if call['op']=='update_subnet_settings']
        self.assertEqual(updated[-1], ('b', {'host_routes': original}, 13))

    def test_failed_sibling_sync_does_not_undo_confirmed_create_or_delete(self):
        for action in ('create', 'delete'):
            with self.subTest(action=action):
                attrs, original, _ = self.sibling_sync_fixture()
                if action == 'create':
                    with patch.object(self.api, 'update_subnet_settings',
                                      side_effect=ApiFailure('conflict', 'update_subnet_settings',
                                                             write=True, outcome='rejected')) as sync:
                        result = self.call('create', **attrs)['result']
                    self.assertIn(result['subnet']['id'], self.api.subnet_data)
                    self.assertTrue(result['subnet']['systemPinned'])
                    self.assertEqual(self.api.subnet_data['b']['host_routes'], original)
                else:
                    cid = self.call('create', **attrs)['result']['subnet']['id']
                    # The SDK acknowledges the route write but readback still returns the old list.
                    with patch.object(self.api, 'update_subnet_settings') as sync:
                        result = self.call('subnet-delete', subnetId=cid, expectedCidr=attrs['cidr'])['result']
                    self.assertNotIn(cid, self.api.subnet_data)
                    self.assertEqual(self.api.subnet_data['b']['host_routes'],
                                     original + self.split_routes(3, '192.168.0.254'))
                self.assertTrue(result['ok'], result)
                self.assertEqual([warning['code'] for warning in result['warnings']], ['SIBLING_ROUTES_SYNC_INCOMPLETE'])
                sync.assert_called_once()

    def test_sync_skips_missing_revision_and_continues_to_next_secondary(self):
        attrs, _, _ = self.sibling_sync_fixture()
        b = self.api.subnet_data['b']
        b['revision_number'] = None
        self.api.subnet_data['d'] = dict(b, id='d', name='other-secondary', cidr='192.168.4.0/24',
                                         allocation_pools=[dict(start='192.168.4.20', end='192.168.4.28')],
                                         gateway_ip='192.168.4.254', revision_number=24, host_routes=[])
        result = self.call('create', **attrs)['result']
        self.assertTrue(result['ok'], result)
        self.assertEqual([warning['code'] for warning in result['warnings']], ['SIBLING_ROUTES_SYNC_INCOMPLETE'])
        updated = [call['args'] for call in self.api.calls if call['op']=='update_subnet_settings']
        self.assertEqual([args[0] for args in updated], ['d'])
        self.assertIn(dict(destination='192.168.3.128/25', nexthop='192.168.4.254'),
                      self.api.subnet_data['d']['host_routes'])

    def test_route_generation_sorts_siblings_and_keeps_host_prefixes(self):
        from deploy_subnet import sibling_host_routes
        routes=sibling_host_routes('192.168.0.0/24','192.168.0.254',
                                   ['192.168.2.0/24','10.2.0.2/32','192.168.0.0/24','10.1.0.0/31'])
        self.assertEqual([row['destination'] for row in routes],
                         ['10.1.0.0/32','10.1.0.1/32','10.2.0.2/32','192.168.2.0/25','192.168.2.128/25'])
        self.assertTrue(all(row['nexthop']=='192.168.0.254' for row in routes))

    def test_secondary_gateway_change_repairs_sibling_routes_and_keeps_custom_routes(self):
        attrs=self.routed_secondary()
        result=self.call('create',**attrs,gatewayIp='192.168.0.254')['result']
        self.assertTrue(result['ok'],result)
        sid=result['subnet']['id']
        custom=dict(destination='10.40.0.0/16',nexthop='192.168.0.4')
        stored=self.api.subnet_data[sid]
        stored['host_routes']=[stored['host_routes'][0],custom]
        def update(**fields):
            before=self.call('read',subnetId=sid)['view']
            result=self.call('update',subnetId=sid,expectedPoolsDigest=before['poolsDigest'],pools=attrs['pools'],**fields)['result']
            self.assertTrue(result['ok'],result)
            return [call['args'][1] for call in self.api.calls if call['op']=='update_subnet_settings'][-1]
        def expected(gateway):
            return [custom,*[dict(destination=f'192.168.2.{suffix}/25',nexthop=gateway) for suffix in (0,128)]]
        self.assertEqual(update(dnsNameservers=[]),dict(host_routes=expected('192.168.0.254')))
        self.assertEqual(update(gatewayIp='192.168.0.253'),
                         dict(gateway_ip='192.168.0.253',host_routes=expected('192.168.0.253')))
        self.assertEqual(update(gatewayIp=None),dict(gateway_ip=None,host_routes=[custom]))
        self.assertEqual(stored['host_routes'],[custom])

    def test_secondary_route_readback_mismatch_is_uncertain(self):
        attrs=self.routed_secondary()
        created=self.call('create',**attrs,gatewayIp='192.168.0.254')['result']
        self.assertTrue(created['ok'],created)
        sid=created['subnet']['id']
        write=self.api.update_subnet_settings

        def drop_routes(subnet, changes, revision):
            self.assertIn('host_routes',changes)
            write(subnet,{key:value for key,value in changes.items() if key!='host_routes'},revision)

        with patch.object(self.api,'update_subnet_settings',side_effect=drop_routes) as submit:
            result=self.call('update',subnetId=sid,expectedPoolsDigest=created['poolsDigest'],
                             pools=attrs['pools'],gatewayIp='192.168.0.253')['result']
        self.assertFalse(result['ok'])
        self.assertEqual(result['errors'][0]['code'],'SYSTEM_PORT_PIN_UNCERTAIN')
        self.assertNotIn('verifiedNetwork',result)
        submit.assert_called_once()

    def test_primary_routes_are_observed_but_not_in_digest_or_updates(self):
        self.with_system_ports()
        custom=dict(destination='10.40.0.0/16',nexthop='192.0.2.4')
        self.subnet['host_routes']=[custom]
        view=self.call('read')['view']
        self.assertEqual(view['poolsDigest'],self.view['poolsDigest'])
        self.assertEqual(view['subnet']['hostRoutes'],[custom])
        self.mock_subnet_write()
        result=self.call('update',gatewayIp='192.0.2.7')['result']
        self.assertTrue(result['ok'],result)
        self.assertNotIn('host_routes',self.api.update_subnet_settings.call_args.args[1])
        self.assertEqual(self.subnet['host_routes'],[custom])

    def test_create_with_wrong_route_readback_stops_before_writing_ports(self):
        attrs=self.routed_secondary(ports_ready=False)
        get=self.api.get_subnet
        with patch.object(self.api,'get_subnet',side_effect=lambda sid:{**get(sid),'host_routes':[]}):
            result=self.call('create',**attrs,gatewayIp='192.168.0.254')['result']
        self.assertEqual(result['errors'][0]['code'],'SYSTEM_PORT_PIN_UNCERTAIN')
        self.assertIn(result['subnet']['id'],self.api.subnet_data)
        self.assertFalse(any(c['op']=='update_network_port_fixed_ips' for c in self.api.calls))

    def test_network_and_machine_projection(self):
        self.api.network_ports.assert_called_once_with(network_id='net')
        self.assertEqual(self.view['usage'],dict(poolSize=11,used=2,free=9))
        self.assertEqual([p['machine'] and p['machine']['nodeName'] for p in self.view['ports']],['A','A',None])
        self.assertEqual(self.view['subnet']['dnsNameservers'],['192.0.2.2'])
        self.assertTrue(self.view['machines'][0]['deployIpInPool'])

    def test_validation_rejects_before_sdk_write(self):
        for pools,code in [([pool(20,19)],'INVALID_POOL'),([pool(1,20)],'RESERVED_IP'),
                ([pool(0,20)],'RESERVED_IP'),([pool(10,255)],'RESERVED_IP'),([pool(5,20)],'RESERVED_IP'),
                ([pool(6,20)],'RESERVED_IP'),([pool(10,15),pool(15,20)],'OVERLAPPING_POOLS'),
                ([dict(start='192.0.1.1',end='192.0.2.20')],'INVALID_POOL'),([pool('abc',20)],'INVALID_POOL')]:
            with self.subTest(pools=pools):
                res=self.call('update',pools=pools)['result']
                self.assertFalse(res['ok'])
                self.assertIn(code,[e['code'] for e in res['errors']])
        self.api.update_subnet_settings.assert_not_called()

    def test_used_protected_and_outside_deploy_ip_warns_only(self):
        self.with_system_ports()
        preview=self.call('preview',pools=[pool(14,20)])['result']
        self.assertTrue(preview['ok'],preview)
        self.assertTrue(preview['requiresOutsideAck'])
        warning=next(w for w in preview['warnings'] if w['code']=='USED_IP_OUTSIDE_RANGE')
        self.assertEqual(warning['ips'],['192.0.2.12','192.0.2.13'])
        self.assertEqual(warning['machines'],[dict(ip='192.0.2.12',nodeName='A'),dict(ip='192.0.2.13',nodeName='A')])
        self.assertIn('A',warning['message'])
        denied=self.call('update',pools=[pool(14,20)])['result']
        self.assertEqual(denied['errors'][0]['code'],'OUTSIDE_RANGE_ACK_REQUIRED')
        self.api.update_network_port_fixed_ips.assert_not_called()
        preview=self.call('preview')['result']
        self.assertTrue(preview['ok'])
        self.assertEqual(preview['warnings'][0]['ips'],['192.0.2.19'])
        self.api.update_subnet_settings.assert_not_called()

    def test_ack_keeps_machine_ports_and_moves_only_system_ports(self):
        self.with_system_ports()
        self.mock_subnet_write()
        original=deepcopy(self.api.network_ports.return_value[:4])
        result=self.call('update',pools=[pool(14,20)],acknowledgeOutsideRange=True)['result']
        self.assertTrue(result['ok'],result)
        self.assertEqual(result['after'],[pool(14,18)])
        self.assertEqual(result['systemIps'],dict(dhcp='192.0.2.19',metadata='192.0.2.20'))
        self.assertEqual(self.api.network_ports.return_value[:4],original)
        self.assertEqual([c.args[0] for c in self.api.update_network_port_fixed_ips.call_args_list],['dhcp','metadata'])
        current=self.call('read')['view']
        self.assertTrue(current['subnet']['systemPinned'])
        preview=self.call('preview',pools=[pool(14,20)],expectedPoolsDigest=current['poolsDigest'])['result']
        self.assertTrue(preview['ok'],preview)
        self.assertFalse(preview['requiresOutsideAck'])

    def test_occupancy_drift_between_preview_and_confirmation_stops_before_writing(self):
        self.with_system_ports()
        preview=self.call('preview',pools=[pool(14,20)])['result']
        self.assertTrue(preview['requiresOutsideAck'])
        self.api.network_ports.return_value[0]['fixed_ips'].append(dict(subnet_id='s',ip_address='192.0.2.11'))
        result=self.call('update',pools=[pool(14,20)],acknowledgeOutsideRange=True)['result']
        self.assertEqual(result['errors'][0]['code'],'POOLS_CHANGED')
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()

    def test_outside_range_warning_is_scoped_to_the_selected_subnet(self):
        attrs=self.routed_secondary()
        created=self.call('create',**attrs,gatewayIp='192.168.0.254')['result']
        self.assertTrue(created['ok'],created)
        sid=created['subnet']['id']
        for port_id, subnet, ip in [('secondary-port',sid,'192.168.0.20'),('primary-port','s','192.168.2.12')]:
            self.api.network_port_data[port_id]=dict(id=port_id,network_id='net',device_owner='baremetal',status='DOWN',
                                                    fixed_ips=[dict(subnet_id=subnet,ip_address=ip)])
        pools=[dict(start='192.168.0.21',end='192.168.0.29')]
        old_ports=deepcopy({port_id:self.api.network_port_data[port_id] for port_id in ('secondary-port','primary-port')})
        digest=self.call('read',subnetId=sid)['view']['poolsDigest']
        args=dict(subnetId=sid,pools=pools,expectedPoolsDigest=digest)
        preview=self.call('preview',**args)['result']
        warning=next(w for w in preview['warnings'] if w['code']=='USED_IP_OUTSIDE_RANGE')
        self.assertEqual(warning['machines'],[dict(ip='192.168.0.20',nodeName=None)])
        result=self.call('update',**args,acknowledgeOutsideRange=True)['result']
        self.assertTrue(result['ok'],result)
        self.assertEqual({port_id:self.api.network_port_data[port_id] for port_id in old_ports},old_ports)

    def test_batch_ip_worker_allows_a_current_address_outside_the_pool_to_move(self):
        from test_batch_ip import BatchIpWorkerTests
        fixture=BatchIpWorkerTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        subnet=fixture.api.subnet_data[fixture.profile['subnet']]
        subnet['allocation_pools']=[dict(start='10.81.0.40',end='10.81.0.60')]
        rejected=fixture.preview('10.81.0.70')
        self.assertEqual(rejected['reason'],'IP_OUTSIDE_ALLOCATION_POOL')
        preview=fixture.preview()
        self.assertTrue(preview['ok'],preview)
        self.assertEqual(preview['observation']['oldIp'],'10.81.0.15')
        updated=fixture.execute(preview['observation'])
        self.assertTrue(updated['ok'],updated)
        self.assertEqual(updated['ip'],'10.81.0.51')

    def test_network_ready_reuses_vif_outside_the_pool(self):
        import remote
        from test_batch_ip import BatchIpWorkerTests
        from test_remote import inventory, node as ready_node
        from jobengine import JobEngine
        from uuid import uuid4

        fixture=BatchIpWorkerTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        p=dict(fixture.profile,kernel='SYN-K',ramdisk='SYN-R',storageApproval={},disks=[
            dict(wwn='eui.synthetic',serial='SYN',model='SYN NVMe',transport='nvme',size_bytes=10**12)])
        api=fixture.api
        api.subnet_data[p['subnet']]['allocation_pools']=[dict(start='10.81.0.40',end='10.81.0.60')]
        live=ready_node(p)
        api.node_data[p['nodeUuid']]['driver_info'].update(live.pop('driver_info'))
        api.node_data[p['nodeUuid']].update(live)
        api.network_port_data[fixture.vif].update(port_security_enabled=False,security_group_ids=[])
        fixed=deepcopy(api.network_port_data[fixture.vif]['fixed_ips'])
        engine=JobEngine(Path(fixture.temp.name)/'ready.sqlite',runs_dir=Path(fixture.temp.name)/'runs')
        self.addCleanup(engine.close)
        args=dict(api=api,engine=engine,emit=lambda _: None)
        expected=remote.run(dict(action='snapshot',profile=p),**args)
        self.assertTrue(expected['ok'],expected)
        with patch.object(remote,'tools'),patch.object(remote,'ensure_ipa'):
            result=remote.run(dict(action='ready',profile=p,inventory=inventory(p),expected=expected['snapshot'],
                                   jobId=str(uuid4()),authorized=True,exclusiveWindow=True),**args)
        self.assertTrue(result['ok'],result)
        self.assertEqual(result['result']['vif'],fixture.vif)
        self.assertEqual(api.network_port_data[fixture.vif]['fixed_ips'],fixed)
        self.assertEqual(fixture.mutations(),['set_node_provision_state'])

    def test_digest_drift_and_wrong_subnet(self):
        self.subnet['allocation_pools']=[pool(10,21)]
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
        self.subnet['id']='other'
        self.assertFalse(self.call('update')['ok'])
        self.api.update_subnet_settings.assert_not_called()

    def test_write_revision_and_readback(self):
        self.with_system_ports()
        def update(subnet,pools,revision):
            self.subnet.update(pools)
        self.api.update_subnet_settings.side_effect=update
        res=self.call('update',subnet='other')['result']
        self.api.update_subnet_settings.assert_called_once_with('s',{'allocation_pools':[pool(11,14)]},7)
        self.assertTrue(res['ok'])
        self.assertNotEqual(res['poolsDigest'],self.view['poolsDigest'])

    def test_neutron_rejection_reports_the_http_status(self):
        # Seen 2026-11-19/20: Neutron rejected the update and the code alone did not say why.
        self.with_system_ports()
        self.api.update_subnet_settings.side_effect=ApiFailure('http','update_subnet_settings',write=True,outcome='rejected',status=403)
        res=self.call('update')['result']
        self.assertEqual(res['errors'][0]['code'],'SYSTEM_PORT_PIN_REJECTED')
        self.assertIn('HTTP 403',res['errors'][0]['message'])
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_mismatched_readback_no_retry(self):
        self.with_system_ports()
        res=self.call('update')['result']
        self.assertFalse(res['ok'])
        self.assertEqual(res['errors'][0]['code'],'SYSTEM_PORT_PIN_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_new_port_allocated_during_write_requires_review(self):
        self.with_system_ports()
        def racing_update(subnet,pools,revision):
            self.subnet.update(pools)
            self.api.network_ports.return_value[0]['fixed_ips'].append(dict(subnet_id='s',ip_address='192.0.2.20'))
        self.api.update_subnet_settings.side_effect=racing_update
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'SYSTEM_PORT_PIN_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_gateway_and_dns_validation(self):
        self.with_system_ports()
        for gateway in ['foo','::1',None,'192.0.3.1','192.0.2.0','192.0.2.255','192.0.2.13',
                        '192.0.2.21','192.0.2.5','192.0.2.6']:
            with self.subTest(gateway=gateway):
                self.assertIn('INVALID_GATEWAY',[e['code'] for e in self.call('update',gatewayIp=gateway)['result']['errors']])
        for dns in [None,'192.0.2.2',['::1'],['1.2.3.456'],['1.1.1.1']*4]:
            self.assertIn('INVALID_DNS',[e['code'] for e in self.call('update',dnsNameservers=dns)['result']['errors']])
        router=next(p for p in self.api.network_ports.return_value if p['id']=='21')
        router['fixed_ips'][0]['ip_address']=self.subnet['gateway_ip']
        self.assertFalse(self.call('preview')['result']['ok'])
        router['device_owner']='network:router_interface'
        self.assertTrue(self.call('preview')['result']['ok'])
        self.api.update_subnet_settings.assert_not_called()

    def test_changed_fields_only_in_one_call_and_verified_network(self):
        self.with_system_ports()
        self.api.update_subnet_settings.side_effect=lambda subnet,changes,revision:self.subnet.update(changes)
        res=self.call('update',gatewayIp='192.0.2.7',dnsNameservers=[])['result']
        self.assertTrue(res['ok'])
        self.api.update_subnet_settings.assert_called_once_with('s',dict(allocation_pools=[pool(11,14)],gateway_ip='192.0.2.7',dns_nameservers=[]),7)
        self.assertIn('GATEWAY_CHANGED',[e['code'] for e in res['warnings']])
        self.assertEqual(res['verifiedNetwork'],dict(gateway='192.0.2.7',dns=[],netmask='255.255.255.0'))
        self.api.update_subnet_settings.reset_mock()
        r=self.call('update',expectedPoolsDigest=res['poolsDigest'],dnsNameservers=['192.0.2.9'])
        self.assertTrue(r['result']['ok'])
        self.api.update_subnet_settings.assert_called_once_with('s',dict(dns_nameservers=['192.0.2.9']),7)

    def test_digest_covers_dns_and_gateway(self):
        for field,value in [('gateway_ip','192.0.2.7'),('dns_nameservers',[])]:
            old=self.subnet[field]
            self.subnet[field]=value
            self.assertEqual(self.call('update')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
            self.subnet[field]=old
        self.api.update_subnet_settings.assert_not_called()

    def mock_subnet_write(self):
        self.api.update_subnet_settings.side_effect=lambda _id,changes,_revision:self.subnet.update(changes)

    def test_shrinking_releases_both_old_system_addresses(self):
        self.with_system_ports(19,20)
        self.mock_subnet_write()
        result=self.call('update')['result']
        self.assertTrue(result['ok'],result)
        self.assertEqual(result['after'],[pool(11,14)])
        self.assertEqual(result['afterOperatorPools'],[pool(11,16)])
        self.assertEqual(result['systemIps'],dict(dhcp='192.0.2.15',metadata='192.0.2.16'))
        view=self.call('read')['view']
        self.assertEqual(view['subnet']['operatorPools'],[pool(11,16)])
        self.assertTrue(view['subnet']['systemPinned'])
        self.assertEqual({row['ip'] for row in view['ports']},{'192.0.2.12','192.0.2.13','192.0.2.15','192.0.2.16','192.0.2.21'})

    def test_move_reorders_when_dhcp_target_is_metadata_current_ip(self):
        self.with_system_ports(23,15)
        self.mock_subnet_write()
        result=self.call('update')['result']
        self.assertTrue(result['ok'],result)
        moves=self.api.update_network_port_fixed_ips.call_args_list
        self.assertEqual([row.args[0] for row in moves],['metadata','dhcp'])
        self.assertEqual([row.args[1][0]['ip_address'] for row in moves],['192.0.2.16','192.0.2.15'])

    def test_swap_uses_unused_address_outside_pool_and_keeps_other_subnet_ip(self):
        self.with_system_ports(16,15)
        self.mock_subnet_write()
        metadata=self.api.network_ports.return_value[-1]
        other=dict(ip_address='198.51.100.17',subnet_id='other')
        metadata['fixed_ips'].append(other)
        result=self.call('update')['result']
        self.assertTrue(result['ok'],result)
        calls=self.api.update_network_port_fixed_ips.call_args_list
        self.assertEqual([row.args[0] for row in calls],['dhcp','metadata','dhcp'])
        # .1 is gateway, .2 DNS, .3 is free and outside the new pool.
        self.assertEqual([row.args[1][0]['ip_address'] for row in calls],['192.0.2.3','192.0.2.16','192.0.2.15'])
        self.assertEqual([row.kwargs['revision'] for row in calls],[3,3,4])
        self.assertEqual(metadata['fixed_ips'],[dict(subnet_id='s',ip_address='192.0.2.16'),other])

    def test_system_target_on_machine_port_blocks_before_any_write(self):
        self.with_system_ports()
        for suffix in (12,13):
            with self.subTest(ip=suffix):
                # Pool ends at .13, making .12 and .13 system targets.
                result=self.call('update',pools=[pool(10,13)])['result']
                self.assertEqual(result['errors'][0]['code'],'SYSTEM_IP_IN_USE')
                self.assertIn('192.0.2.'+str(suffix),result['errors'][0]['ips'])
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()

    def test_only_highest_range_loses_two_ips_and_it_needs_three(self):
        self.with_system_ports()
        valid=self.call('preview',pools=[pool(11,14),pool(25,27)])['result']
        self.assertTrue(valid['ok'],valid)
        self.assertEqual(valid['after'],[pool(11,14),pool(25,25)])
        invalid=self.call('update',pools=[pool(11,14),pool(25,26)])['result']
        self.assertEqual(invalid['errors'][0]['code'],'SYSTEM_RANGE_TOO_SMALL')
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()

    def test_pin_fixes_current_pool_once_with_confirmation_and_fresh_digest(self):
        self.with_system_ports()
        self.mock_subnet_write()
        preview=self.call('pin-preview',subnetId='s',confirmed=False)['result']
        self.assertTrue(preview['ok'],preview)
        self.assertEqual(preview['before'],[pool(10,20)])
        self.assertEqual(preview['after'],[pool(10,18)])
        self.assertEqual(preview['systemIps'],dict(dhcp='192.0.2.19',metadata='192.0.2.20'))
        self.assertEqual(self.call('pin',subnetId='s',confirmed=False)['result']['errors'][0]['code'],'CONFIRMATION_REQUIRED')
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()
        result=self.call('pin',subnetId='s')['result']
        self.assertTrue(result['ok'],result)
        self.assertEqual(self.call('pin',subnetId='s')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
        again=self.call('pin',subnetId='s',expectedPoolsDigest=result['poolsDigest'])['result']
        self.assertTrue(again['unchanged'])
        self.api.update_subnet_settings.assert_called_once()
        self.assertEqual(self.api.update_network_port_fixed_ips.call_count,2)

    def test_port_rejection_keeps_pool_and_stops_without_retry(self):
        self.with_system_ports()
        self.mock_subnet_write()
        apply=self.api.update_network_port_fixed_ips.side_effect
        def reject_metadata(port_id, fixed_ips, *, revision):
            if port_id=='metadata':
                raise ApiFailure('http','update_network_port_fixed_ips',write=True,outcome='rejected',status=403)
            apply(port_id,fixed_ips,revision=revision)
        self.api.update_network_port_fixed_ips.side_effect=reject_metadata
        error=self.call('update')['result']['errors'][0]
        self.assertEqual(error['code'],'SYSTEM_PORT_PIN_REJECTED')
        self.assertIn('HTTP 403',error['message'])
        self.assertIn('分配範圍、dhcp',error['message'])
        self.assertEqual(self.subnet['allocation_pools'],[pool(11,14)])
        self.api.update_subnet_settings.assert_called_once()
        self.assertEqual(self.api.update_network_port_fixed_ips.call_count,2)

    def test_create_preserves_subnet_when_system_ports_are_not_ready(self):
        attrs=self.secondary()
        with patch('deploy_subnet.SYSTEM_PORT_WAIT_SECONDS',0):
            result=self.call('create',**attrs)['result']
        self.assertEqual(result['errors'][0]['code'],'SYSTEM_PORTS_NOT_READY')
        self.assertIn('固定系統 port 位址',result['errors'][0]['message'])
        self.assertEqual(self.api.subnet_data[result['subnet']['id']]['allocation_pools'],
                         [dict(start='10.1.0.20',end='10.1.0.28')])
        self.assertEqual(self.api.network_port_data,{})

    def test_live_system_port_drift_and_unavailable_subnet_revision_block_writes(self):
        self.with_system_ports()
        metadata=self.api.network_ports.return_value[-1]
        metadata['fixed_ips'][0]['ip_address']='192.0.2.25'
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
        self.view=self.call('read')['view']
        self.subnet['revision_number']=None
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'SUBNET_REVISION_UNAVAILABLE')
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()

    def orphan(self):
        self.api.fleet_vif_ids.return_value=set()
        return dict(id='port',network_id='net',fixed_ips=[dict(subnet_id='s',ip_address='192.0.2.22')],
                    device_owner='',device_id='',binding_host_id='',status='DOWN',revision_number=8)

    def test_each_port_guard_and_read_projection(self):
        port=self.orphan()
        self.api.network_ports.return_value=[port]
        self.assertTrue(self.call('read')['view']['ports'][0]['deletable'])
        self.api.network_ports.return_value=[{**port,'device_owner':'compute:aidc-static'}]
        self.assertTrue(self.call('read')['view']['ports'][0]['deletable'])
        self.assertEqual(self.call('read')['view']['ports'][0]['deviceOwner'],'')
        self.api.network_ports.return_value=[port]
        for patch in [dict(device_owner=o) for o in ['network:dhcp','network:distributed','network:router_interface','network:floatingip','compute:nova']]+[
                dict(device_id='node'), dict(binding_host_id='node'),dict(status='ACTIVE'),dict(network_id='other'),
                dict(fixed_ips=[]),dict(fixed_ips=port['fixed_ips']*2),dict(revision_number=None)]:
            with self.subTest(patch=patch):
                self.api.get_port.return_value={**port,**patch}
                self.assertFalse(self.call('delete',portId='port',expectedIp='192.0.2.22')['result']['ok'])
        self.api.get_port.return_value=port
        self.assertFalse(self.call('delete',portId='port',expectedIp='192.0.2.23')['result']['ok'])
        self.m['deployIp']='192.0.2.22'
        self.assertFalse(self.call('delete',portId='port',expectedIp='192.0.2.22')['result']['ok'])
        self.m['deployIp']='192.0.2.19'
        self.api.fleet_vif_ids.return_value={'port'}
        self.assertFalse(self.call('delete',portId='port',expectedIp='192.0.2.22')['result']['ok'])
        self.api.fleet_vif_ids.side_effect=RuntimeError('private')
        self.assertTrue(self.call('read')['view']['ports'][0]['deleteBlockReason'])
        self.assertFalse(self.call('delete',portId='port',expectedIp='192.0.2.22')['result']['ok'])
        self.api.delete_network_port.assert_not_called()

    def test_delete_readback_no_retry(self):
        port=self.orphan()
        for after,code in [(None,None),(port,'PORT_DELETE_UNCERTAIN'),(TimeoutError(),'PORT_DELETE_UNCERTAIN')]:
            self.api.get_port.side_effect=[port,after]
            self.api.delete_network_port.reset_mock()
            r=self.call('delete',portId='port',expectedIp='192.0.2.22')['result']
            self.assertEqual(r['ok'],code is None)
            if code:
                self.assertEqual(r['errors'][0]['code'],code)
            self.api.delete_network_port.assert_called_once_with('port',revision=8)

    def test_controller_vip_reserved_for_update_and_pin_including_system_addresses(self):
        self.with_system_ports()
        self.api.controller_vip = '192.0.2.16'
        self.assertEqual(self.call('read')['view']['controllerVip'], '192.0.2.16')
        for action in ('preview','update','pin-preview','pin'):
            with self.subTest(action=action):
                result = self.call(action)['result']
                self.assertFalse(result['ok'])
                self.assertIn({'code':'CONTROLLER_VIP_IN_POOL', 'message':'分配範圍不能包含 OpenStack 控制節點 VIP',
                               'ips':['192.0.2.16']}, result['errors'])
        self.api.update_subnet_settings.assert_not_called()
        self.api.update_network_port_fixed_ips.assert_not_called()

    def test_controller_vip_reserved_when_creating_subnet(self):
        attrs = self.secondary()
        self.api.controller_vip = '10.1.0.25'
        for action in ('create-preview','create'):
            result = self.call(action,**attrs)['result']
            self.assertEqual(result['errors'][0]['code'], 'CONTROLLER_VIP_IN_POOL')
        self.assertFalse(any(call['write'] for call in self.api.calls))
