import sys
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from fake_openstack import FakeOpenStack
from jobengine import JobEngine
from onboarding_remote import run
import remote
from test_remote import inventory, node as ready_node


class BatchIpWorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.job, node, physical, self.vif = (str(uuid.uuid4()) for _ in range(4))
        self.profile = dict(nodeUuid=node, nodeName='synthetic-ip-node', registeredNode=True, inventoryOnly=False,
                            bmcAddress='https://10.81.1.10', redfishSystemId='/redfish/v1/Systems/SYN',
                            bootInterface='ipxe', mac='02:00:00:00:81:01', ip='10.81.0.15',
                            subnet='00000000-0000-4000-8000-000000000081', network='syn-net', project='syn-project')
        p = self.profile
        self.api = FakeOpenStack(
            nodes=[dict(id=node, name=p['nodeName'], provision_state='available', power_state='power off',
                        maintenance=False, boot_interface='ipxe', instance_info={}, automated_clean=False,
                        deploy_interface='direct',
                        driver_info=dict(redfish_address=p['bmcAddress'], redfish_system_id=p['redfishSystemId']))],
            ports=[dict(id=physical, node_id=node, address=p['mac'])],
            network_ports=[dict(id=self.vif, network_id=p['network'], project_id=p['project'], mac_address=p['mac'],
                                binding_vnic_type='baremetal', device_id=node,
                                fixed_ips=[dict(subnet_id=p['subnet'], ip_address=p['ip'])])],
            subnets=[dict(id=p['subnet'], ip_version=4, network_id=p['network'], cidr='10.81.0.0/24', gateway_ip='10.81.0.1',
                          allocation_pools=[dict(start='10.81.0.10', end='10.81.0.200')])],
            networks=[{'id': p['network'], 'project_id': p['project'], 'port_security_enabled': False,
                       'provider:network_type': 'flat', 'provider:physical_network': 'physnet1'}],
        )
        self.api.vifs[node] = [self.vif]
        self.new_ip = '10.81.0.51'

    def invoke(self, action, **args):
        return run(dict(action=action, profile=self.profile, **args), api=self.api,
                   engine=SimpleNamespace(runs_dir=self.temp.name), emit=lambda event: None)

    def preview(self, ip=None):
        return self.invoke('ip-preview', newIp=self.new_ip if ip is None else ip)

    def execute(self, expected=None):
        return self.invoke('set_ip', jobId=self.job, expected=expected or self.preview()['observation'],
                           authorized=True, exclusiveWindow=True, releaseNetwork=True)

    def test_cross_subnet_auto_match_and_release(self):
        target=str(uuid.uuid4())
        ip='10.82.0.15'
        self.api.subnet_data[target]=dict(id=target,network_id=self.profile['network'],ip_version=4,
            cidr='10.82.0.0/24',gateway_ip=None,allocation_pools=[dict(start=ip,end=ip)])
        observed=self.preview(ip)['observation']
        self.assertEqual(observed['subnetId'],target)
        self.assertEqual(self.invoke('ip-preview',newIp=ip,newSubnetId=target)['observation'],observed)
        self.assertEqual(self.execute(observed)['subnetId'],target)

    def mutations(self):
        return [call['op'] for call in self.api.calls if call['write']]

    def test_releases_only_the_owned_port_and_reconciles_by_readback(self):
        expected = self.preview()['observation']
        result = self.execute(expected)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['ip'], self.new_ip)
        self.assertEqual(self.mutations(), ['detach_vif_from_node', 'delete_network_port', 'set_node_provision_state'])
        self.assertEqual(self.api.vifs[self.profile['nodeUuid']], [])
        self.assertNotIn(self.vif, self.api.network_port_data)
        self.assertEqual(self.api.node_data[self.profile['nodeUuid']]['provision_state'], 'manageable')
        self.assertEqual(self.invoke('ip-receipt', jobId=self.job, expected=expected), result)
        retry = self.execute(expected)
        self.assertEqual((retry['jobStatus'], retry['reason']), ('unknown', 'IP_ALREADY_ATTEMPTED'))
        self.assertEqual(len(self.mutations()), 3)

    def test_existing_network_ready_creates_a_port_with_the_new_profile_ip(self):
        self.assertTrue(self.execute()['ok'])
        kit = Path(self.temp.name) / 'kit'
        kit.mkdir()
        (kit / 'file-manifest.json').write_text(json.dumps({}), encoding='utf-8')
        profile = dict(self.profile, ip=self.new_ip, kernel='SYN-K', ramdisk='SYN-R', remoteKit=str(kit),
                       kernelSha512='b' * 128, ramdiskSha512='c' * 128,
                       storageApproval={}, disks=[dict(wwn='eui.synthetic', serial='SYN', model='SYN NVMe',
                                                       transport='nvme', size_bytes=1000000000000)])
        for kind, fmt in [('kernel', 'aki'), ('ramdisk', 'ari')]:
            image_id = profile[kind]
            self.api.image_data[image_id] = dict(id=image_id, status='active', disk_format=fmt,
                properties=dict(os_hash_algo='sha512', os_hash_value=profile[kind + 'Sha512']))
        node = profile['nodeUuid']
        ready_fields = ready_node(profile)
        ready_fields['driver_info'].update(self.api.node_data[node]['driver_info'])
        self.api.node_data[node].update(ready_fields)
        engine = JobEngine(Path(self.temp.name) / 'jobs.sqlite', runs_dir=Path(self.temp.name) / 'runs')
        self.addCleanup(engine.close)
        args = dict(api=self.api, engine=engine, emit=lambda event: None)
        expected = remote.run(dict(action='snapshot', profile=profile), **args)
        self.assertTrue(expected['ok'], expected)
        create = self.api.create_network_port
        # The real Neutron create response includes an empty device_id for an unbound port.
        with patch.object(self.api, 'create_network_port', side_effect=lambda **attrs: create(device_id='', **attrs)):
            ready = remote.run(dict(action='ready', profile=profile, inventory=inventory(profile),
                                    expected=expected['snapshot'], jobId=str(uuid.uuid4()),
                                    authorized=True, exclusiveWindow=True), **args)
        self.assertTrue(ready['ok'], ready)
        vif = ready['result']['vif']
        self.assertEqual(self.api.vifs[node], [vif])
        self.assertEqual(self.api.get_port(vif)['fixed_ips'], [dict(subnet_id=profile['subnet'], ip_address=self.new_ip)])
        self.assertEqual(self.mutations(), ['detach_vif_from_node', 'delete_network_port', 'set_node_provision_state',
                                            'create_network_port', 'attach_vif_to_node', 'set_node_provision_state'])

    def test_unattached_node_writes_only_the_worker_receipt(self):
        self.api.vifs.clear()
        self.api.network_port_data.clear()
        self.api.external_change(self.profile['nodeUuid'], provision_state='manageable')
        result = self.execute()
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['writesStarted'])
        self.assertEqual(self.mutations(), [])

    def test_enroll_is_allowed_only_for_discovery_profiles(self):
        self.api.vifs.clear()
        self.api.network_port_data.clear()
        self.api.external_change(self.profile['nodeUuid'], provision_state='enroll')
        self.assertEqual(self.preview()['reason'], 'IP_REQUIRES_IDLE_NODE')
        self.profile['inventoryOnly'] = True
        result = self.execute()
        self.assertTrue(result['ok'], result)
        self.assertEqual(self.mutations(), [])

    def test_transport_loss_without_success_receipt_cannot_be_replayed(self):
        expected = self.preview()['observation']
        self.api.inject('detach_vif_from_node', after=True, timeout=True)
        self.assertEqual(self.execute(expected)['jobStatus'], 'unknown')
        self.assertEqual(self.invoke('ip-receipt', jobId=self.job, expected=expected)['jobStatus'], 'unknown')
        self.assertEqual(self.execute(expected)['jobStatus'], 'unknown')
        self.assertEqual(self.mutations(), ['detach_vif_from_node'])
        self.assertIn(self.vif, self.api.network_port_data)

    def test_rejects_invalid_ip_classes(self):
        for ip, reason in [('8.8.8.8', 'IP_INVALID'), ('10.82.0.12', 'IP_OUTSIDE_SUBNET'),
                           ('10.81.0.0', 'IP_RESERVED_ADDRESS'), ('10.81.0.255', 'IP_RESERVED_ADDRESS'),
                           ('10.81.0.1', 'IP_RESERVED_ADDRESS'), ('10.81.0.9', 'IP_OUTSIDE_ALLOCATION_POOL')]:
            with self.subTest(ip=ip):
                self.assertEqual(self.preview(ip)['reason'], reason)
        self.api.subnet_data.clear()
        self.assertEqual(self.preview()['reason'], 'IP_SUBNET_UNAVAILABLE')
        self.assertEqual(self.mutations(), [])

    def test_conflicting_new_port_and_unchanged_own_port(self):
        self.assertTrue(self.preview(self.profile['ip'])['ok'])
        conflict = str(uuid.uuid4())
        port = dict(self.api.network_port_data[self.vif], id=conflict,
                    fixed_ips=[dict(subnet_id='00000000-0000-4000-8000-000000000081', ip_address=self.new_ip)])
        self.api.network_port_data[conflict] = port
        self.assertEqual(self.preview()['reason'], 'IP_IN_USE_BY_PORT')
        self.assertEqual(self.mutations(), [])

    def test_mismatching_old_port_never_mutates(self):
        expected = self.preview()['observation']
        port = self.api.network_port_data[self.vif]
        for key, value in [('mac_address', '02:00:00:00:00:aa'), ('project_id', 'other-project'),
                           ('fixed_ips', [dict(subnet_id='other-subnet', ip_address=self.profile['ip'])]),
                           ('fixed_ips', [dict(subnet_id=self.profile['subnet'], ip_address=self.new_ip)])]:
            with self.subTest(key=key, value=value):
                original = port[key]
                port[key] = value
                result = self.execute(expected)
                self.assertEqual(result['reason'], 'IP_OLD_PORT_IDENTITY_CHANGED')
                self.assertEqual(self.mutations(), [])
                port[key] = original

    def test_failed_detach_readback_cannot_delete_port(self):
        expected = self.preview()['observation']
        with patch.object(self.api, 'detach_vif_from_node', return_value=None) as detach:
            result = self.execute(expected)
        detach.assert_called_once_with(self.profile['nodeUuid'], self.vif)
        self.assertEqual(result['reason'], 'IP_VIF_DETACH_NOT_CONFIRMED')
        self.assertEqual(result['jobStatus'], 'failed')
        self.assertIn(self.vif, self.api.network_port_data)

    def test_changed_port_after_detach_is_not_deleted(self):
        expected = self.preview()['observation']
        detach = self.api.detach_vif_from_node

        def detach_and_change_mac(node, vif):
            detach(node, vif)
            self.api.network_port_data[vif]['mac_address'] = '02:00:00:00:00:aa'

        with patch.object(self.api, 'detach_vif_from_node', side_effect=detach_and_change_mac):
            result = self.execute(expected)
        self.assertEqual(result['reason'], 'IP_OLD_PORT_IDENTITY_CHANGED')
        self.assertEqual(result['jobStatus'], 'failed')
        self.assertEqual(self.mutations(), ['detach_vif_from_node'])
        self.assertIn(self.vif, self.api.network_port_data)

    def test_occupied_ip_after_plan_stops_before_detach(self):
        expected = self.preview()['observation']
        conflict = str(uuid.uuid4())
        self.api.network_port_data[conflict] = dict(id=conflict,
            fixed_ips=[dict(subnet_id=self.profile['subnet'], ip_address=self.new_ip)])
        self.assertEqual(self.execute(expected)['reason'], 'IP_IN_USE_BY_PORT')
        self.assertEqual(self.mutations(), [])
