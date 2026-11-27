"""T87 worker checks using only a temporary directory and in-memory OpenStack."""

from copy import deepcopy
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from fake_openstack import FakeOpenStack
from jobengine import JobEngine
from worker import dispatch_request
import remote
from test_remote import inventory, node as ready_node


class BatchIpAdversarialTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.node, self.vif, self.physical = (str(uuid4()) for _ in range(3))
        self.ip = '10.87.0.51'
        p = self.profile = dict(nodeUuid=self.node, nodeName='t87-fixture', registeredNode=True,
                                inventoryOnly=False, bootInterface='ipxe', bmcAddress='https://10.87.1.18',
                                redfishSystemId='/redfish/v1/Systems/Fixture', mac='02:00:00:87:00:01',
                                ip='10.87.0.15', project='t87-project', subnet='00000000-0000-4000-8000-000000000087', network='t87-network')
        self.api = FakeOpenStack(
            nodes=[dict(id=self.node, name=p['nodeName'], boot_interface=p['bootInterface'],
                        provision_state='available', power_state='power off', maintenance=False, instance_info={},
                        driver_info=dict(redfish_address=p['bmcAddress'], redfish_system_id=p['redfishSystemId']))],
            ports=[dict(id=self.physical, node_id=self.node, address=p['mac'])],
            network_ports=[dict(id=self.vif, network_id=p['network'], project_id=p['project'], mac_address=p['mac'],
                                binding_vnic_type='baremetal', device_id=self.node,
                                fixed_ips=[dict(subnet_id=p['subnet'], ip_address=p['ip'])])],
            subnets=[dict(id=p['subnet'], ip_version=4, network_id=p['network'], cidr='10.87.0.0/24', gateway_ip='10.87.0.1',
                          allocation_pools=[dict(start='10.87.0.10', end='10.87.0.200')])],
        )
        self.api.vifs[self.node] = [self.vif]
        self.subnet = self.api.subnet_data[p['subnet']]

    def call(self, action, **args):
        req = dict(action=action, profile=self.profile, _dbPath=str(self.root / 'jobs.db'),
                   _runsDir=str(self.root / 'runs'), **args)
        return dispatch_request(req, api=self.api, emit=lambda _: None)

    def preview(self, ip):
        return self.call('ip-preview', newIp=ip)

    def freeze(self):
        result = self.preview(self.ip)
        self.assertTrue(result['ok'], result)
        return dict(jobId=str(uuid4()), expected=result['observation'])

    def execute(self, frozen, **overrides):
        return self.call('set_ip', **{**frozen, 'authorized': True, 'exclusiveWindow': True,
                                     'releaseNetwork': True, **overrides})

    def writes(self):
        return [call['op'] for call in self.api.calls if call['write']]

    def assert_stopped(self, result, reason, writes=()):
        self.assertFalse(result['ok'], result)
        self.assertEqual(result['reason'], reason)
        self.assertEqual(self.writes(), list(writes))
        self.assertIn(self.vif, self.api.network_port_data)
        self.assertFalse(list(self.root.glob('runs/onboarding/batch-ip/*/result.json')))

    def add_port(self, ip, mac='02:00:00:87:00:99'):
        new = str(uuid4())
        self.api.network_port_data[new] = dict(id=new, network_id=self.profile['network'],
            project_id=self.profile['project'], mac_address=mac, binding_vnic_type='baremetal',
            fixed_ips=[dict(subnet_id=self.profile['subnet'], ip_address=ip)])
        return new

    def test_old_vif_must_match_every_ownership_field(self):
        frozen = self.freeze()
        port = self.api.network_port_data[self.vif]
        for key, value in [
            ('mac_address', '02:00:00:87:00:02'), ('network_id', 'foreign-network'),
            ('project_id', 'foreign-project'), ('binding_vnic_type', 'normal'),
            ('device_id', str(uuid4())), ('binding_host_id', str(uuid4())),
            ('fixed_ips', [dict(subnet_id='foreign-subnet', ip_address=self.profile['ip'])]),
            ('fixed_ips', [dict(subnet_id=self.profile['subnet'], ip_address='10.87.0.88')]),
        ]:
            with self.subTest(key=key, value=value), patch.dict(port, {key: value}):
                self.assert_stopped(self.execute(frozen), 'IP_OLD_PORT_IDENTITY_CHANGED')
                self.assertEqual(self.api.vifs[self.node], [self.vif])

    def test_missing_or_multiple_vifs_cannot_release_another_port(self):
        frozen = self.freeze()
        second = self.add_port('10.87.0.94')
        self.api.vifs[self.node].append(second)
        self.assert_stopped(self.execute(frozen), 'IP_VIF_IDENTITY_CHANGED')
        self.assertIn(second, self.api.network_port_data)
        self.api.vifs[self.node] = [second]
        self.assert_stopped(self.execute(frozen), 'IP_OLD_PORT_IDENTITY_CHANGED')
        self.api.vifs[self.node] = []
        self.assert_stopped(self.execute(frozen), 'IP_NETWORK_DRIFT')

    def test_ambiguous_old_mac_must_stop_before_release(self):
        frozen = self.freeze()
        second = self.add_port('10.87.0.94', self.profile['mac'])
        self.assert_stopped(self.preview(self.ip), 'IP_OLD_PORT_AMBIGUOUS')
        self.assert_stopped(self.execute(frozen), 'IP_OLD_PORT_AMBIGUOUS')
        self.assertIn(second, self.api.network_port_data)
        self.api.network_port_data[second]['network_id'] = 'other-network'
        self.assertTrue(self.preview(self.ip)['ok'])
        list_ports = self.api.network_ports
        checked = False
        # The duplicate appears between the initial worker check and the final check before detach.
        def change_before_detach(**query):
            nonlocal checked
            result = list_ports(**query)
            if query.get('mac_address') and not checked:
                self.api.network_port_data[second]['network_id'] = self.profile['network']
                checked = True
            return result

        with patch.object(self.api, 'network_ports', side_effect=change_before_detach):
            self.assert_stopped(self.execute(frozen), 'IP_OLD_PORT_AMBIGUOUS')
        self.assertEqual(self.api.vifs[self.node], [self.vif])

    def test_detach_readback_checks_vif_and_internal_reference(self):
        frozen = self.freeze()
        with patch.object(self.api, 'detach_vif_from_node') as detach:
            self.assert_stopped(self.execute(frozen), 'IP_VIF_DETACH_NOT_CONFIRMED')
        detach.assert_called_once_with(self.node, self.vif)
        self.assertEqual(self.api.vifs[self.node], [self.vif])
        fresh = self.freeze()
        self.api.port_data[self.physical]['internal_info'] = {'tenant_vif_port_id': self.vif}
        self.assert_stopped(self.execute(fresh), 'IP_VIF_DETACH_NOT_CONFIRMED', ['detach_vif_from_node'])
        self.assertEqual(self.api.vifs[self.node], [])

    def test_mac_reset_after_detach_stops_and_requires_a_new_intent(self):
        frozen = self.freeze()
        detach = self.api.detach_vif_from_node

        def unbind(node, vif):
            detach(node, vif)
            self.api.network_port_data[vif]['mac_address'] = '02:00:00:87:ff:01'

        with patch.object(self.api, 'detach_vif_from_node', side_effect=unbind):
            result = self.execute(frozen)
        self.assert_stopped(result, 'IP_OLD_PORT_IDENTITY_CHANGED', ['detach_vif_from_node'])
        self.assertEqual((result['writesStarted'], result['jobStatus']), (True, 'failed'))
        self.assertEqual(self.api.vifs[self.node], [])
        self.assertEqual(self.api.node_data[self.node]['provision_state'], 'available')
        self.assertEqual(self.execute(frozen)['reason'], 'IP_ALREADY_ATTEMPTED')
        self.assertTrue(result['networkInvalidated'])
        self.assertEqual(result['expected'], frozen['expected'])
        self.assertEqual(self.call('ip-receipt', **frozen), result)
        self.assertEqual(self.writes(), ['detach_vif_from_node'])

        repair = dict(jobId=str(uuid4()), repairReadyFrom=frozen['jobId'], expectedVifs=[],
                      authorized=True, exclusiveWindow=True)
        bad = self.call('set_ip', **{**repair, 'repairReadyFrom': str(uuid4())})
        self.assertFalse(bad['ok'], bad)
        bad = self.call('set_ip', **{**repair, 'expectedVifs': [self.vif]})
        self.assertFalse(bad['ok'], bad)
        self.assertEqual(self.writes(), ['detach_vif_from_node'])
        managed = self.call('set_ip', **repair)
        self.assertTrue(managed['ok'], managed)
        self.assertEqual(self.api.node_data[self.node]['provision_state'], 'manageable')
        self.assertEqual(self.call('set_ip', **repair)['reason'], 'IP_ALREADY_ATTEMPTED')

        profile = dict(self.profile, kernel='synthetic-kernel', ramdisk='synthetic-ramdisk', storageApproval={},
                       disks=[dict(wwn='eui.synthetic', serial='SYN', model='SYN NVMe', transport='nvme', size_bytes=10**12)])
        fields = ready_node(profile)
        fields['driver_info'].update(self.api.node_data[self.node]['driver_info'])
        self.api.node_data[self.node].update(fields)
        # Simulate Ironic restoring the physical MAC on attach, as Neutron does for an unbound port.
        port = self.api.network_port_data[self.vif]
        port.update(device_id='', port_security_enabled=False, security_group_ids=[])
        attach = self.api.attach_vif_to_node

        def reattach(node, vif, port_id=None):
            attach(node, vif, port_id=port_id)
            self.api.network_port_data[vif]['mac_address'] = profile['mac']

        engine = JobEngine(self.root / 'ready.db', runs_dir=self.root / 'ready-runs')
        self.addCleanup(engine.close)
        with patch.multiple(remote, _API=self.api, _ENGINE=engine, _JOB_ID=repair['jobId'], _STEP_SEQ=0,
                               _EMIT=lambda _: None, BATCH=self.root, SEQ=0, WRITES=False), \
                patch.object(self.api, 'attach_vif_to_node', side_effect=reattach):
            ready = remote.network_ready(profile, inventory(profile))
        self.assertEqual(ready['vif'], self.vif)
        self.assertEqual(port['fixed_ips'], [dict(subnet_id=profile['subnet'], ip_address=profile['ip'])])
        self.assertEqual(self.writes(), ['detach_vif_from_node', 'set_node_provision_state',
                                         'attach_vif_to_node', 'set_node_provision_state'])

    def test_port_rebound_to_another_node_after_detach_is_retained(self):
        frozen = self.freeze()
        detach = self.api.detach_vif_from_node
        other_node = str(uuid4())

        def unbind_then_rebind(node, vif):
            detach(node, vif)
            self.api.network_port_data[vif]['device_id'] = other_node

        with patch.object(self.api, 'detach_vif_from_node', side_effect=unbind_then_rebind):
            self.assert_stopped(self.execute(frozen), 'IP_OLD_PORT_IDENTITY_CHANGED', ['detach_vif_from_node'])
        self.assertEqual(self.api.network_port_data[self.vif]['device_id'], other_node)

    def test_occupancy_appearing_after_dispatch_prevents_release(self):
        frozen = self.freeze()
        foreign = self.add_port(self.ip)
        self.assert_stopped(self.execute(frozen), 'IP_IN_USE_BY_PORT')
        self.assertIn(foreign, self.api.network_port_data)

    def test_occupancy_appearing_during_release_prevents_success_receipt(self):
        frozen = self.freeze()
        detach = self.api.detach_vif_from_node

        def detach_then_allocate(node, vif):
            detach(node, vif)
            self.add_port(self.ip)

        with patch.object(self.api, 'detach_vif_from_node', side_effect=detach_then_allocate):
            result = self.execute(frozen)
        self.assertEqual((result['ok'], result['jobStatus'], result['reason']), (False, 'failed', 'IP_IN_USE_BY_PORT'))
        self.assertFalse(list(self.root.glob('runs/onboarding/batch-ip/*/result.json')))
        self.assertEqual(self.writes(), ['detach_vif_from_node', 'delete_network_port', 'set_node_provision_state'])
        self.assertEqual(len(self.api.network_port_data), 1)
        self.assertNotIn(self.vif, self.api.network_port_data)

    def test_receipt_readback_rejects_later_conflict_without_mutation(self):
        frozen = self.freeze()
        result = self.execute(frozen)
        self.assertTrue(result['ok'], result)
        self.assertEqual(self.call('ip-receipt', **frozen), result)
        foreign = self.add_port(self.ip)
        self.assertEqual(self.call('ip-receipt', **frozen)['jobStatus'], 'unknown')
        self.assertEqual(self.writes(), ['detach_vif_from_node', 'delete_network_port', 'set_node_provision_state'])
        self.assertIn(foreign, self.api.network_port_data)

    def test_subnet_unavailable_or_changed_after_intent_stops_before_detach(self):
        get_subnet = self.api.get_subnet
        for error in (True, False):
            with self.subTest(error=error):
                frozen = self.freeze()
                first = get_subnet(self.profile['subnet'])
                changed = deepcopy(first)
                changed['cidr'] = '10.87.0.0/23'
                second = RuntimeError('SYN-PRIVATE-PATH') if error else changed
                with patch.object(self.api, 'get_subnet', side_effect=[first, second]):
                    self.assert_stopped(self.execute(frozen), 'IP_SUBNET_UNAVAILABLE' if error else 'IP_NETWORK_DRIFT')

    def test_ipv4_pool_edges_gaps_gateway_and_text_format(self):
        self.subnet['allocation_pools'] = []
        self.assertEqual(self.preview('10.87.0.254')['reason'], 'IP_OUTSIDE_ALLOCATION_POOL')
        self.subnet.update(gateway_ip='10.87.0.20', allocation_pools=[
            dict(start='10.87.0.50', end='10.87.0.70'), dict(start='10.87.0.10', end='10.87.0.20')])
        for ip in ('10.87.0.10', '10.87.0.19', '10.87.0.50', '10.87.0.70'):
            with self.subTest(ip=ip):
                self.assertTrue(self.preview(ip)['ok'])
        for ip, reason in [('10.87.0.20', 'IP_RESERVED_ADDRESS'), ('10.87.0.0', 'IP_RESERVED_ADDRESS'),
                           ('10.87.0.255', 'IP_RESERVED_ADDRESS'), ('10.87.0.49', 'IP_OUTSIDE_ALLOCATION_POOL'),
                           ('10.87.0.71', 'IP_OUTSIDE_ALLOCATION_POOL'), ('10.87.0.050', 'IP_INVALID'),
                           ('0X0A.87.0.50', 'IP_INVALID'), ('::FFFF:10.87.0.50', 'IP_INVALID')]:
            with self.subTest(ip=ip):
                self.assertEqual(self.preview(ip)['reason'], reason)
        self.assertEqual(self.writes(), [])

    def test_worker_revalidates_admission_flags_and_provision_state(self):
        frozen = self.freeze()
        for flags, reason in [({'authorized': False}, 'IP_NOT_AUTHORIZED'),
                              ({'exclusiveWindow': False}, 'IP_NOT_AUTHORIZED'),
                              ({'releaseNetwork': False}, 'IP_RELEASE_CONSENT_REQUIRED')]:
            with self.subTest(flags=flags):
                self.assert_stopped(self.execute(frozen, **flags), reason)
        for patch_fields in [dict(provision_state='active'), dict(provision_state='deploying'),
                             dict(power_state='power on'), dict(is_maintenance=True),
                             dict(provision_state='enroll'), dict(target_provision_state='active')]:
            with self.subTest(fields=patch_fields), patch.dict(self.api.node_data[self.node], patch_fields):
                result = self.execute(frozen)
                self.assertIn(result['reason'], ('IP_REQUIRES_IDLE_NODE', 'REGISTRATION_NODE_BUSY'))
                self.assert_stopped(result, result['reason'])
