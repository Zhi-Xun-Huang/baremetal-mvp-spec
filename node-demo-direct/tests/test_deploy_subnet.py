import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from remote import run


def pool(start, end):
    return dict(start='192.0.2.'+str(start), end='192.0.2.'+str(end))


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

    def test_secondary_lifecycle(self):
        from fake_openstack import FakeOpenStack
        self.api=FakeOpenStack(networks=[dict(id='net',subnets=['s'])],subnets=[self.subnet])
        attrs=dict(profile=dict(network='net',subnet='s',project='owner'),cidr='10.1.0.0/24',
                   name='secondary',pools=[dict(start='10.1.0.20',end='10.1.0.30')])
        self.assertTrue(self.call('create-preview',**attrs)['result']['ok'])
        result=self.call('create',**attrs)['result']
        self.assertTrue(result['ok'],result)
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
        err=self.call('update',pools=[pool(14,20)])['result']['errors'][0]
        self.assertEqual(err['ips'],['192.0.2.12','192.0.2.13'])
        self.assertIn('A',err['message'])
        preview=self.call('preview')['result']
        self.assertTrue(preview['ok'])
        self.assertEqual(preview['warnings'][0]['ips'],['192.0.2.19'])
        self.api.update_subnet_settings.assert_not_called()

    def test_digest_drift_and_wrong_subnet(self):
        self.subnet['allocation_pools']=[pool(10,21)]
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
        self.subnet['id']='other'
        self.assertFalse(self.call('update')['ok'])
        self.api.update_subnet_settings.assert_not_called()

    def test_write_revision_and_readback(self):
        def update(subnet,pools,revision):
            self.subnet.update(pools)
        self.api.update_subnet_settings.side_effect=update
        res=self.call('update',subnet='other')['result']
        self.api.update_subnet_settings.assert_called_once_with('s',{'allocation_pools':[pool(11,16)]},7)
        self.assertTrue(res['ok'])
        self.assertNotEqual(res['poolsDigest'],self.view['poolsDigest'])

    def test_neutron_rejection_reports_the_http_status(self):
        # Seen 2026-11-19/20: Neutron rejected the update and the code alone did not say why.
        from openstack_api import ApiFailure
        self.api.update_subnet_settings.side_effect=ApiFailure('http','update_subnet_settings',write=True,outcome='rejected',status=403)
        res=self.call('update')['result']
        self.assertEqual(res['errors'][0]['code'],'SUBNET_UPDATE_REJECTED')
        self.assertIn('HTTP 403',res['errors'][0]['message'])
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_mismatched_readback_no_retry(self):
        res=self.call('update')['result']
        self.assertFalse(res['ok'])
        self.assertEqual(res['errors'][0]['code'],'SUBNET_RESULT_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_new_port_allocated_during_write_requires_review(self):
        def racing_update(subnet,pools,revision):
            self.subnet.update(pools)
            self.api.network_ports.return_value[0]['fixed_ips'].append(dict(subnet_id='s',ip_address='192.0.2.20'))
        self.api.update_subnet_settings.side_effect=racing_update
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'SUBNET_RESULT_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_settings.call_count,1)

    def test_gateway_and_dns_validation(self):
        for gateway in ['foo','::1',None,'192.0.3.1','192.0.2.0','192.0.2.255','192.0.2.13',
                        '192.0.2.21','192.0.2.5','192.0.2.6']:
            with self.subTest(gateway=gateway):
                self.assertIn('INVALID_GATEWAY',[e['code'] for e in self.call('update',gatewayIp=gateway)['result']['errors']])
        for dns in [None,'192.0.2.2',['::1'],['1.2.3.456'],['1.1.1.1']*4]:
            self.assertIn('INVALID_DNS',[e['code'] for e in self.call('update',dnsNameservers=dns)['result']['errors']])
        router=self.api.network_ports.return_value[-1]
        router['fixed_ips'][0]['ip_address']=self.subnet['gateway_ip']
        self.assertFalse(self.call('preview')['result']['ok'])
        router['device_owner']='network:router_interface'
        self.assertTrue(self.call('preview')['result']['ok'])
        self.api.update_subnet_settings.assert_not_called()

    def test_changed_fields_only_in_one_call_and_verified_network(self):
        self.api.update_subnet_settings.side_effect=lambda subnet,changes,revision:self.subnet.update(changes)
        res=self.call('update',gatewayIp='192.0.2.7',dnsNameservers=[])['result']
        self.assertTrue(res['ok'])
        self.api.update_subnet_settings.assert_called_once_with('s',dict(allocation_pools=[pool(11,16)],gateway_ip='192.0.2.7',dns_nameservers=[]),7)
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
