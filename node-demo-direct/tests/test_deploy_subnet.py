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

    def test_network_and_machine_projection(self):
        self.api.network_ports.assert_called_once_with(network_id='net')
        self.assertEqual(self.view['usage'],dict(poolSize=11,used=2,free=9))
        self.assertEqual([p['machine'] and p['machine']['nodeName'] for p in self.view['ports']],['A','A',None,None])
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
        self.api.update_subnet_pools.assert_not_called()

    def test_used_protected_and_outside_deploy_ip_warns_only(self):
        err=self.call('update',pools=[pool(14,20)])['result']['errors'][0]
        self.assertEqual(err['ips'],['192.0.2.12','192.0.2.13'])
        self.assertIn('A',err['message'])
        preview=self.call('preview')['result']
        self.assertTrue(preview['ok'])
        self.assertEqual(preview['warnings'][0]['ips'],['192.0.2.19'])
        self.api.update_subnet_pools.assert_not_called()

    def test_digest_drift_and_wrong_subnet(self):
        self.subnet['allocation_pools']=[pool(10,21)]
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'POOLS_DIGEST_CHANGED')
        self.subnet['id']='other'
        self.assertFalse(self.call('update')['ok'])
        self.api.update_subnet_pools.assert_not_called()

    def test_write_revision_and_readback(self):
        def update(subnet,pools,revision):
            self.subnet['allocation_pools']=pools
        self.api.update_subnet_pools.side_effect=update
        res=self.call('update',subnet='other')['result']
        self.api.update_subnet_pools.assert_called_once_with('s',[pool(11,16)],7)
        self.assertTrue(res['ok'])
        self.assertNotEqual(res['poolsDigest'],self.view['poolsDigest'])

    def test_neutron_rejection_reports_the_http_status(self):
        # Seen 2026-11-19/20: Neutron rejected the update and the code alone did not say why.
        from openstack_api import ApiFailure
        self.api.update_subnet_pools.side_effect=ApiFailure('http','update_subnet_pools',write=True,outcome='rejected',status=403)
        res=self.call('update')['result']
        self.assertEqual(res['errors'][0]['code'],'SUBNET_UPDATE_REJECTED')
        self.assertIn('HTTP 403',res['errors'][0]['message'])
        self.assertEqual(self.api.update_subnet_pools.call_count,1)

    def test_mismatched_readback_no_retry(self):
        res=self.call('update')['result']
        self.assertFalse(res['ok'])
        self.assertEqual(res['errors'][0]['code'],'SUBNET_RESULT_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_pools.call_count,1)

    def test_new_port_allocated_during_write_requires_review(self):
        def racing_update(subnet,pools,revision):
            self.subnet['allocation_pools']=pools
            self.api.network_ports.return_value[0]['fixed_ips'].append(dict(subnet_id='s',ip_address='192.0.2.20'))
        self.api.update_subnet_pools.side_effect=racing_update
        self.assertEqual(self.call('update')['result']['errors'][0]['code'],'SUBNET_RESULT_UNCERTAIN')
        self.assertEqual(self.api.update_subnet_pools.call_count,1)
