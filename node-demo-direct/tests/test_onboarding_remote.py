"""Synthetic registration tests; never create an OpenStack or BMC connection."""
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
from types import SimpleNamespace


APP = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'onboarding_remote', APP / 'server/onboarding_remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


def request():
    return {'action': 'enroll-node', 'authorized': True,
            'identity': {'nodeUuid': str(uuid.uuid4()), 'nodeName': 'syn-new-node',
                         'displayName': '合成新機', 'mac': '02:00:00:00:11:22',
                         'bmcAddress': 'https://192.168.50.12',
                         'bmcUsername': 'SYN-USER-NOT-FOR-LOGS',
                         'bmcPassword': 'SYN-SECRET-NOT-FOR-LOGS',
                         'redfishSystemId': '/redfish/v1/Systems/Self',
                         'ip': '192.168.60.25', 'verifyCa': False},
            'profile': {'project':'a'*32, 'kernel': str(uuid.uuid4()), 'ramdisk': str(uuid.uuid4()),
                        'bootloader': 'file:///synthetic/approved-esp.img'}}


class FakeBaremetal:
    def __init__(self):
        self.all_nodes = []
        self.all_ports = []
        self.neutron_ports = []
        self.network_queries = []
        self.writes = []
        self.fail = None
        self.vifs = []
        self.groups = []
        self.queries = []

    def find_node(self, value, ignore_missing=True):
        return next((node for node in self.all_nodes if
                     value in (node['id'], node['name'])), None)

    def nodes(self, details=False):
        return iter(self.all_nodes)

    def get_driver(self, driver):
        assert driver == 'redfish'
        return {'enabled_boot_interfaces':['redfish-virtual-media','ipxe','pxe']}

    def ports(self, details=False, **query):
        assert set(query) <= {'address', 'node_id'}, 'Unexpected SDK port query key'
        self.queries.append(('ports', details, copy.deepcopy(query)))
        found = [port for port in self.all_ports if
                 all(port.get(key) == value for key, value in query.items())]
        return iter(found if details else [
            {key: port[key] for key in ('id', 'address')} for port in found])

    def network_ports(self, *, fixed_ips):
        self.network_queries.append(fixed_ips)
        self_ip, = fixed_ips
        assert self_ip.startswith('ip_address=')
        ip = self_ip.removeprefix('ip_address=')
        return [port for port in self.neutron_ports
                if any(fixed['ip_address'] == ip for fixed in port['fixed_ips'])]

    def create_node(self, **attrs):
        self.writes.append(('node', copy.deepcopy(attrs)))
        if self.fail == 'node':
            raise RuntimeError('provider leaked SYN-SECRET-NOT-FOR-LOGS')
        node = copy.deepcopy(attrs)
        node['provision_state'] = 'enroll'
        self.all_nodes.append(node)
        if self.fail == 'node-timeout':
            raise RuntimeError('provider timeout SYN-SECRET-NOT-FOR-LOGS')
        return node

    def create_port(self, **attrs):
        self.writes.append(('port', copy.deepcopy(attrs)))
        if self.fail == 'port':
            raise RuntimeError('provider error SYN-SECRET-NOT-FOR-LOGS')
        port = {'id': str(uuid.uuid4()), **copy.deepcopy(attrs)}
        self.all_ports.append(port)
        if self.fail == 'port-timeout':
            raise RuntimeError('provider timeout SYN-SECRET-NOT-FOR-LOGS')
        return port

    def list_node_vifs(self, node):
        self.queries.append(('list_node_vifs', node))
        return self.vifs

    def port_groups(self, details=False, **query):
        assert set(query) <= {'node'}, 'SDK port_groups uses node, not node_id'
        self.queries.append(('port_groups', details, copy.deepcopy(query)))
        return self.groups

    def delete_node(self, node, ignore_missing=True):
        self.writes.append(('delete-node', node))
        if self.fail == 'delete':
            raise RuntimeError('SYN-SECRET-NOT-FOR-LOGS')
        self.all_nodes = [value for value in self.all_nodes if value['id'] != node]
        self.all_ports = [value for value in self.all_ports if value['node_id'] != node]
        if self.fail == 'delete-timeout':
            raise RuntimeError('SYN-SECRET-NOT-FOR-LOGS')

    def patch_node(self, node, patch, retry_on_conflict=True):
        assert retry_on_conflict is False
        target = self.find_node(node)
        self.writes.append(('patch', copy.deepcopy(patch)))
        # Ironic's JSON Patch schema accepts only add/replace/remove.
        assert all(item['op'] in ('add', 'replace', 'remove') for item in patch), 'Ironic rejects JSON Patch op'
        for item in patch:
            parts = item['path'].strip('/').split('/')
            parent = target
            for key in parts[:-1]:
                parent = parent[key]
            parent[parts[-1]] = item['value']
        if self.fail == 'patch-timeout':
            raise RuntimeError('SYN-SECRET-NOT-FOR-LOGS')

    def patch_port(self, port, patch):
        assert all(item['op'] in ('add', 'replace', 'remove') for item in patch), 'Ironic rejects JSON Patch op'
        self.writes.append(('patch-port', port, copy.deepcopy(patch)))
        target = next(value for value in self.all_ports if value['id'] == port)
        for item in patch:
            target[item['path'].strip('/')] = item['value']
        if self.fail == 'port-patch-timeout':
            raise RuntimeError('SYN-SECRET-NOT-FOR-LOGS')


class RegistrationBase(unittest.TestCase):
    def setUp(self):
        self.request = request()
        self.bm = FakeBaremetal()
        self.connection = SimpleNamespace(baremetal=self.bm)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'receipts'

    def run_request(self, value=None):
        return remote.run_request(value or self.request,
                                  connection_factory=lambda: self.connection,
                                  receipt_root=self.root)

    def resolve(self):
        value = copy.deepcopy(self.request)
        value['action'] = 'resolve-enrollment'
        value.pop('authorized')
        value['identity'].pop('bmcUsername')
        value['identity'].pop('bmcPassword')
        return self.run_request(value)

    def assert_no_secrets(self, result):
        rendered = json.dumps(result)
        for path in self.root.rglob('*') if self.root.exists() else []:
            if path.is_file():
                rendered += path.read_text(encoding='utf-8')
        self.assertNotIn('SYN-SECRET-NOT-FOR-LOGS', rendered)
        self.assertNotIn('SYN-USER-NOT-FOR-LOGS', rendered)


class RegistrationEdit(RegistrationBase):
    def test_boot_interface_edit_is_frozen_and_read_back(self):
        value=self.edit_request()
        value['identity']['bootInterface']='ipxe'
        result=self.run_request(value)
        self.assertTrue(result['ok'],result)
        node=self.bm.find_node(value['identity']['nodeUuid'])
        self.assertEqual(node['boot_interface'],'ipxe')
        patches=[x[1] for x in self.bm.writes if x[0]=='patch']
        self.assertTrue(any(p['path']=='/boot_interface' and p['op']=='add' and p['value']=='ipxe' for p in patches[0]))
        self.assertEqual(node['driver_info']['deploy_kernel'],value['profile']['kernel'])

    def edit_request(self):
        self.assertTrue(self.run_request()['ok'])
        identity = copy.deepcopy(self.request['identity'])
        identity.pop('bmcUsername')
        identity.pop('bmcPassword')
        self.request['profile'].update(identity)
        self.request['profile'].update(registeredNode=True, inventoryOnly=True)
        identity['redfishSystemId'] = '/redfish/v1/Systems/Corrected'
        value = {'action': 'registration-preview', 'identity': identity,
                 'profile': self.request['profile']}
        preview = self.run_request(value)
        self.assertTrue(preview['ok'], preview)
        value.update(action='registration-edit', expectedDigest=preview['snapshotDigest'],
                     operationId=str(uuid.uuid4()), authorized=True)
        return value

    def test_edit_readback_tolerates_a_newer_service_ipa_and_keeps_node_deploy_settings(self):
        value = self.edit_request()
        node = self.bm.find_node(value['identity']['nodeUuid'])
        before = dict(node['driver_info'])
        # The Demo baseline moved to a newer ramdisk; the node switches only in its next job.
        value['profile'] = {**value['profile'], 'ramdisk': str(uuid.uuid4())}
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        self.assertEqual(node['driver_info']['deploy_ramdisk'], before['deploy_ramdisk'])
        self.assertEqual(node['driver_info']['redfish_system_id'], '/redfish/v1/Systems/Corrected')

    def test_deployed_node_accepts_only_credential_and_ca_edits(self):
        value = self.edit_request()
        node = self.bm.find_node(value['identity']['nodeUuid'])
        node['provision_state'] = 'active'
        node['instance_id'] = str(uuid.uuid4())
        value['identity']['redfishSystemId'] = node['driver_info']['redfish_system_id']
        value['identity']['verifyCa'] = True
        value['credentials'] = {'bmcUsername': 'SYN-USER-NOT-FOR-LOGS', 'bmcPassword': 'SYN-SECRET-NOT-FOR-LOGS'}
        for change, reason in (({'redfishSystemId': '/redfish/v1/Systems/Other'}, 'REGISTRATION_NODE_IN_USE'),
                               ({'bmcAddress': 'https://192.168.50.99'}, 'REGISTRATION_NODE_IN_USE'),
                               ({'bootInterface': 'ipxe'}, 'REGISTRATION_NODE_IN_USE')):
            attempt = copy.deepcopy(value)
            attempt['identity'].update(change)
            attempt['expectedDigest'] = self.run_request({**attempt, 'action': 'registration-preview'})['snapshotDigest']
            attempt['operationId'] = str(uuid.uuid4())
            result = self.run_request(attempt)
            self.assertEqual((result['ok'], result['reason'], result['writesStarted']), (False, reason, False))
        value['expectedDigest'] = self.run_request({**value, 'action': 'registration-preview'})['snapshotDigest']
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        self.assertEqual(node['driver_info']['redfish_verify_ca'], True)
        self.assert_no_secrets(result)

    def test_busy_node_is_still_refused(self):
        value = self.edit_request()
        self.bm.find_node(value['identity']['nodeUuid'])['target_provision_state'] = 'deploying'
        result = self.run_request({**value, 'action': 'registration-preview'})
        self.assertEqual((result['ok'], result['reason']), (False, 'REGISTRATION_NODE_BUSY'))

    def test_fixed_pilot_can_edit_bmc_settings_but_not_its_network_identity(self):
        value = self.edit_request()
        node = self.bm.find_node(value['identity']['nodeUuid'])
        pilot_uuid, pilot_name = remote.PILOT_NODE
        node.update(id=pilot_uuid, name=pilot_name)
        for port in self.bm.all_ports:
            port['node_id'] = pilot_uuid
        value['identity'].update(nodeUuid=pilot_uuid, nodeName=pilot_name)
        value['profile'] = {k: v for k, v in value['profile'].items() if k not in ('registeredNode', 'inventoryOnly')}
        value['profile'].update(nodeUuid=pilot_uuid, nodeName=pilot_name)
        moved = copy.deepcopy(value)
        moved['identity']['mac'] = '02:00:00:00:11:99'
        moved['expectedDigest'] = self.run_request({**moved, 'action': 'registration-preview'})['snapshotDigest']
        result = self.run_request(moved)
        self.assertEqual((result['ok'], result['reason'], result['writesStarted']), (False, 'PILOT_NETWORK_IDENTITY_FIXED', False))
        value['expectedDigest'] = self.run_request({**value, 'action': 'registration-preview'})['snapshotDigest']
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        self.assertEqual(node['driver_info']['redfish_system_id'], '/redfish/v1/Systems/Corrected')

    def test_correction_preserves_other_driver_fields_and_secret_receipts(self):
        value = self.edit_request()
        value['credentials'] = {'bmcUsername': 'SYN-USER-NOT-FOR-LOGS',
                                'bmcPassword': 'SYN-SECRET-NOT-FOR-LOGS'}
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        info = self.bm.all_nodes[0]['driver_info']
        self.assertEqual(info['redfish_system_id'], '/redfish/v1/Systems/Corrected')
        self.assertEqual(info['deploy_kernel'], self.request['profile']['kernel'])
        self.assert_no_secrets(result)
        self.assertFalse(self.run_request(value)['ok'])
        self.assertEqual(len([w for w in self.bm.writes if w[0] == 'patch']), 1)

    def test_cli_correction_can_be_reconciled_without_old_system_id(self):
        value = self.edit_request()
        self.bm.all_nodes[0]['driver_info']['redfish_system_id'] = value['identity']['redfishSystemId']
        value['action'] = 'registration-preview'
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['registration']['redfishSystemId'], value['identity']['redfishSystemId'])

    def test_edit_drift_busy_and_cross_node_fail_without_write(self):
        for kind in ('drift', 'busy', 'wrong-node'):
            with self.subTest(kind=kind):
                self.bm = FakeBaremetal()
                self.connection = SimpleNamespace(baremetal=self.bm)
                self.request = request()
                value = self.edit_request()
                if kind == 'drift':
                    self.bm.all_nodes[0]['driver_info']['redfish_system_id'] = '/redfish/v1/Systems/Other'
                elif kind == 'busy':
                    self.bm.all_nodes[0]['reservation'] = 'SYN-CONDUCTOR'
                else:
                    value['identity']['nodeUuid'] = str(uuid.uuid4())
                result = self.run_request(value)
                self.assertFalse(result['ok'])
                self.assertFalse(result['writesStarted'])
                self.assertEqual(len([w for w in self.bm.writes if w[0] == 'patch']), 0)

    def identity_edit(self, **changes):
        value = self.edit_request()
        value['identity'].update(changes)
        preview = self.run_request({**value, 'action': 'registration-preview'})
        self.assertTrue(preview['ok'], preview)
        value['expectedDigest'] = preview['snapshotDigest']
        return value

    def test_edit_rejects_occupied_ip_without_writing(self):
        new_ip = '192.168.60.30'
        value = self.identity_edit(ip=new_ip)
        self.bm.writes.clear()
        self.bm.neutron_ports.append({'device_owner': 'network:dhcp', 'fixed_ips': [{'ip_address': new_ip}]})
        self.assertEqual(self.run_request(value), {
            'ok': False, 'writesStarted': False, 'reason': 'IP_IN_USE_BY_PORT'})
        self.assertEqual(self.bm.network_queries[-1], ['ip_address=' + new_ip])
        self.assertEqual(self.bm.writes, [])
        self.assertFalse((self.root / 'edits').exists())

    def test_mac_and_bmc_correction_updates_port_and_driver_info(self):
        value = self.identity_edit(mac='02:00:00:00:99:88', bmcAddress='https://192.168.50.99')
        result = self.run_request(value)
        self.assertTrue(result['ok'], result)
        node = self.bm.all_nodes[0]
        self.assertEqual(node['driver_info']['redfish_address'], 'https://192.168.50.99')
        self.assertEqual(self.bm.all_ports[0]['address'], '02:00:00:00:99:88')
        self.assertEqual(len([w for w in self.bm.writes if w[0] == 'patch-port']), 1)
        self.assert_no_secrets(result)

    def test_port_patch_failure_leaves_node_record_untouched_and_unknown(self):
        value = self.identity_edit(mac='02:00:00:00:99:88', bmcAddress='https://192.168.50.99')
        before = copy.deepcopy(self.bm.all_nodes[0])
        self.bm.fail = 'port-patch-timeout'
        result = self.run_request(value)
        self.assertFalse(result['ok'])
        self.assertTrue(result['writesStarted'])
        self.assertEqual(self.bm.all_nodes[0], before)
        self.assertEqual([w for w in self.bm.writes if w[0] == 'patch'], [])
        receipts = sorted(path.name for path in (self.root / 'edits').rglob('*.json'))
        self.assertEqual(receipts, ['01-port-address-intent.json', 'intent.json'])
        self.assertFalse(self.run_request(value)['ok'])
        self.assertEqual(len([w for w in self.bm.writes if w[0] == 'patch-port']), 1)

    def test_preview_reports_live_cli_corrected_mac(self):
        value = self.edit_request()
        self.bm.all_ports[0]['address'] = '02:00:00:00:77:66'
        preview = self.run_request({**value, 'action': 'registration-preview'})
        self.assertTrue(preview['ok'], preview)
        self.assertEqual(preview['registration']['mac'], '02:00:00:00:77:66')

    def test_identity_change_with_vif_or_conflict_fails_without_write(self):
        for kind in ('vif', 'mac-conflict', 'bmc-conflict'):
            with self.subTest(kind=kind):
                self.bm = FakeBaremetal()
                self.connection = SimpleNamespace(baremetal=self.bm)
                self.request = request()
                value = self.identity_edit(mac='02:00:00:00:99:88', bmcAddress='https://192.168.50.99')
                if kind == 'vif':
                    self.bm.vifs = [{'id': str(uuid.uuid4())}]
                    preview = self.run_request({**value, 'action': 'registration-preview'})
                    value['expectedDigest'] = preview['snapshotDigest']
                elif kind == 'mac-conflict':
                    self.bm.all_ports.append({'id': str(uuid.uuid4()), 'address': '02:00:00:00:99:88', 'node_id': str(uuid.uuid4())})
                else:
                    self.bm.all_nodes.append({'id': str(uuid.uuid4()), 'name': 'other',
                                              'driver_info': {'redfish_address': 'https://192.168.50.99'}})
                result = self.run_request(value)
                self.assertFalse(result['ok'], result)
                self.assertFalse(result['writesStarted'])
                self.assertEqual([w for w in self.bm.writes if w[0] in ('patch', 'patch-port')], [])

    def test_timeout_is_unknown_no_retry_and_does_not_leak_password(self):
        value = self.edit_request()
        self.bm.fail = 'patch-timeout'
        result = self.run_request(value)
        self.assertFalse(result['ok'])
        self.assertTrue(result['writesStarted'])
        self.assert_no_secrets(result)
        self.assertFalse(self.run_request(value)['ok'])
        self.assertEqual(len([w for w in self.bm.writes if w[0] == 'patch']), 1)


class Registration(RegistrationBase):
    def test_network_boot_enrollment_does_not_require_or_copy_esp(self):
        for interface in ('ipxe','pxe'):
            self.bm=FakeBaremetal();self.connection=SimpleNamespace(baremetal=self.bm)
            self.request=request()
            self.request['identity']['bootInterface']=interface
            self.request['profile'].pop('bootloader')
            result=self.run_request()
            self.assertTrue(result['ok'],result)
            created=self.bm.find_node(self.request['identity']['nodeUuid'])
            self.assertEqual(created['boot_interface'],interface)
            self.assertNotIn('bootloader',created['driver_info'])
            self.assertTrue(self.resolve()['ok'])

    def test_pending_enrollment_resolves_after_the_ipa_baseline_moves(self):
        self.assertTrue(self.run_request()['ok'])
        old = self.request['profile']['ramdisk']
        self.request['profile'] = {**self.request['profile'], 'ramdisk': str(uuid.uuid4()), 'previousRamdisks': [str(uuid.uuid4()), old]}
        self.assertTrue(self.resolve()['ok'])
        self.request['profile']['previousRamdisks'] = [str(uuid.uuid4())]
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_IDENTITY_CHANGED')

    def test_disabled_boot_interface_is_rejected_before_api_writes(self):
        self.request['identity']['bootInterface']='ipxe'
        with patch.object(self.bm,'get_driver',return_value={'enabled_boot_interfaces':['redfish-virtual-media']}):
            result=self.run_request()
        self.assertEqual(result['reason'],'BOOT_INTERFACE_NOT_ENABLED')
        self.assertFalse(result['writesStarted']);self.assertFalse(self.bm.writes)

    def test_uefi_esp_is_inherited_with_kernel_ramdisk_and_never_copies_bmc_secrets(self):
        self.assertTrue(self.run_request()['ok'])
        created=self.bm.find_node(self.request['identity']['nodeUuid'])
        self.assertEqual(created['driver_info']['bootloader'],self.request['profile']['bootloader'])
        self.assert_no_secrets({'bootloader':created['driver_info']['bootloader']})

    def test_esp_baseline_requires_exact_source_and_same_ipa_pair(self):
        p=self.request['profile'];p.pop('bootloader')
        p.update(nodeUuid=str(uuid.uuid4()),nodeName='syn-service-baseline')
        baseline={'id':p['nodeUuid'],'name':p['nodeName'],'driver_info':{
            'deploy_kernel':p['kernel'],'deploy_ramdisk':p['ramdisk'],'bootloader':'file:///synthetic/esp.img',
            'redfish_password':'SYN-SECRET-NOT-FOR-LOGS'}}
        self.bm.all_nodes.append(baseline)
        self.assertEqual(remote.enrollment_bootloader(self.bm,p),'file:///synthetic/esp.img')
        # The source may still carry an earlier approved ramdisk until its own next job.
        earlier=str(uuid.uuid4());p['previousRamdisks']=[earlier]
        baseline['driver_info']['deploy_ramdisk']=earlier
        self.assertEqual(remote.enrollment_bootloader(self.bm,p),'file:///synthetic/esp.img')
        baseline['driver_info']['deploy_ramdisk']=str(uuid.uuid4())
        with self.assertRaisesRegex(remote.RegistrationError,'IPA_BASELINE_CHANGED'):
            remote.enrollment_bootloader(self.bm,p)
        self.assertFalse(self.bm.writes)

    def test_import_and_bad_action_do_not_connect(self):
        with patch.object(remote, 'sdk_connection') as connect:
            result = remote.run_request({'action': 'deploy'})
        connect.assert_not_called()
        self.assertFalse(result['ok'])

    def test_enrollment_rejects_ip_owned_by_neutron_port(self):
        ip = self.request['identity']['ip']
        self.bm.neutron_ports.append({'device_owner': 'compute:synthetic', 'fixed_ips': [{'ip_address': ip}]})
        result = self.run_request()
        self.assertEqual(result['reason'], 'IP_IN_USE_BY_PORT')
        self.assertFalse(result['writesStarted'])
        self.assertEqual(self.bm.network_queries, [['ip_address=' + ip]])
        self.assertEqual(self.bm.writes, [])

    def test_enrollment_port_lookup_uses_network_project_credential(self):
        from openstack_api import OpenStackApi

        ip = self.request['identity']['ip']
        queried = []

        def connect(*, session, **_kwargs):
            def ports(**query):
                queried.append((session.scope, query))
                if session.scope != 'network':
                    return []
                return [{'device_owner': 'network:distributed',
                         'fixed_ips': [{'ip_address': ip}, {'ip_address': '192.168.61.21'}]}]
            return SimpleNamespace(network=SimpleNamespace(ports=ports))

        api = OpenStackApi(lambda scope: SimpleNamespace(scope=scope), connection_factory=connect)
        with patch.object(self.bm, 'network_ports', api.network_ports):
            result = self.run_request()
        self.assertEqual(result['reason'], 'IP_IN_USE_BY_PORT')
        self.assertEqual(queried, [('network', {'fixed_ips': ['ip_address=' + ip]})])
        self.assertFalse(result['writesStarted'])
        self.assertEqual(self.bm.writes, [])

    def test_enrollment_registers_only_node_and_one_port(self):
        result = self.run_request()
        self.assertEqual(self.bm.network_queries, [['ip_address=' + self.request['identity']['ip']]])
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['registered'])
        self.assertEqual(result['provisionState'], 'enroll')
        self.assertEqual([action for action, _ in self.bm.writes], ['node', 'port'])
        created = self.bm.writes[0][1]
        self.assertEqual(created['id'], self.request['identity']['nodeUuid'])
        self.assertFalse(created['is_automated_clean_enabled'])
        self.assertEqual(created['raid_interface'], 'agent')
        self.assertEqual(created['boot_interface'], 'redfish-virtual-media')
        self.assertEqual(created['inspect_interface'], 'no-inspect')
        self.assertEqual(created['driver_info']['redfish_password'],
                         self.request['identity']['bmcPassword'])
        self.assertEqual(self.bm.writes[1][1], {
            'address': self.request['identity']['mac'],
            'node_id': self.request['identity']['nodeUuid'], 'is_pxe_enabled': True})
        self.assert_no_secrets(result)
        receipt = json.loads((self.root / result['nodeUuid'] / 'intent.json').read_text())
        self.assertNotIn('bmcAddress', receipt['identity'])
        self.assertFalse(receipt['hardwareOperations'])

    def test_enrollment_uses_sdk_port_node_id_alias_and_detailed_readback(self):
        self.assertTrue(self.run_request()['ok'])
        self.assertEqual(self.bm.queries, [
            ('ports', False, {'address': self.request['identity']['mac']}),
            ('ports', True, {'node_id': self.request['identity']['nodeUuid']})])

    def test_explicit_authorization_required(self):
        for value in (None, False, 1, 'true'):
            self.request['authorized'] = value
            self.assertEqual(self.run_request()['reason'], 'ENROLLMENT_NOT_AUTHORIZED')
        self.assertFalse(self.bm.writes)

    def test_no_retries_even_after_success(self):
        self.assertTrue(self.run_request()['ok'])
        original = (self.root / self.request['identity']['nodeUuid'] / 'result.json').read_bytes()
        result = self.run_request()
        self.assertEqual(result['reason'], 'ENROLLMENT_ALREADY_ATTEMPTED_RECONCILE')
        self.assertEqual(len(self.bm.writes), 2)
        self.assertEqual((self.root / self.request['identity']['nodeUuid'] / 'result.json').read_bytes(), original)

    def test_name_collision_preserves_old_node_and_writes_nothing(self):
        old = {'id': str(uuid.uuid4()), 'name': 'syn-new-node',
               'driver_info': {'redfish_password': 'OLD-SECRET'}}
        self.bm.all_nodes.append(old)
        before = copy.deepcopy(old)
        result = self.run_request()
        self.assertEqual(result['reason'], 'NAME_CONFLICT')
        self.assertFalse(result['writesStarted'])
        self.assertFalse(self.bm.writes)
        self.assertEqual(self.bm.all_nodes, [before])
        self.assert_no_secrets(result)

    def test_uuid_collision_writes_nothing(self):
        self.bm.all_nodes.append({'id': self.request['identity']['nodeUuid'],
                                  'name': 'unrelated-node'})
        self.assertEqual(self.run_request()['reason'], 'NODE_UUID_CONFLICT')
        self.assertFalse(self.bm.writes)

    def test_mac_collision_writes_nothing(self):
        self.bm.all_ports.append({'id': str(uuid.uuid4()), 'node_id': str(uuid.uuid4()),
                                  'address': self.request['identity']['mac']})
        self.assertEqual(self.run_request()['reason'], 'MAC_CONFLICT')
        self.assertFalse(self.bm.writes)

    def test_bmc_collision_normalizes_default_port(self):
        self.bm.all_nodes.append({'id': str(uuid.uuid4()), 'name': 'another-node',
            'driver_info': {'redfish_address': 'https://192.168.50.12:443/'}})
        self.assertEqual(self.run_request()['reason'], 'BMC_ADDRESS_CONFLICT')
        self.assertFalse(self.bm.writes)

    def test_bmc_collision_also_blocks_legacy_http_or_other_port(self):
        for address in ('http://192.168.50.12', 'https://192.168.50.12:9443'):
            with self.subTest(address=address):
                self.bm.all_nodes = [{'id': str(uuid.uuid4()), 'name': 'another-node',
                                      'driver_info': {'redfish_address': address}}]
                self.request['identity']['nodeUuid'] = str(uuid.uuid4())
                self.assertEqual(self.run_request()['reason'], 'BMC_ADDRESS_CONFLICT')
                self.assertFalse(self.bm.writes)

    def test_partial_node_failure_retains_intent_no_delete_or_second_attempt(self):
        self.bm.fail = 'node-timeout'
        result = self.run_request()
        self.assertEqual(result['reason'], 'ENROLLMENT_RESULT_UNKNOWN_RECONCILE')
        self.assertTrue(result['writesStarted'])
        self.assertEqual(len(self.bm.writes), 1)
        self.assertEqual(len(self.bm.all_nodes), 1)
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_PORT_MISSING_OR_CHANGED')
        self.assertEqual(self.run_request()['reason'], 'ENROLLMENT_ALREADY_ATTEMPTED_RECONCILE')
        self.assertEqual(len(self.bm.writes), 1)
        self.assert_no_secrets(result)

    def test_partial_port_failure_does_not_mutate_during_resolve(self):
        self.bm.fail = 'port'
        result = self.run_request()
        self.assertTrue(result['writesStarted'])
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_PORT_MISSING_OR_CHANGED')
        self.assertEqual(len(self.bm.writes), 2)
        self.assert_no_secrets(result)

    def test_resolve_completed_but_timed_out_port_without_secret_or_writes(self):
        self.bm.fail = 'port-timeout'
        self.assertFalse(self.run_request()['ok'])
        result = self.resolve()
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['writesStarted'])
        self.assertEqual(len(self.bm.writes), 2)
        self.assert_no_secrets(result)

    def test_resolve_success_is_read_only_including_receipts(self):
        self.assertTrue(self.run_request()['ok'])
        before = {path.name: path.read_bytes() for path in
                  (self.root / self.request['identity']['nodeUuid']).iterdir()}
        self.assertTrue(self.resolve()['ok'])
        after = {path.name: path.read_bytes() for path in
                 (self.root / self.request['identity']['nodeUuid']).iterdir()}
        self.assertEqual(before, after)
        self.assertEqual(len(self.bm.writes), 2)

    def test_resolve_does_not_adopt_changed_identity(self):
        self.assertTrue(self.run_request()['ok'])
        self.bm.all_nodes[0]['driver_info']['redfish_system_id'] = '/redfish/v1/Systems/Other'
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_IDENTITY_CHANGED')
        self.assertEqual(len(self.bm.writes), 2)

    def test_resolve_does_not_accept_incomplete_or_extra_ports(self):
        self.assertTrue(self.run_request()['ok'])
        self.bm.all_ports.append({'id': str(uuid.uuid4()),
                                 'node_id': self.request['identity']['nodeUuid'],
                                 'address': '02:00:00:00:00:33', 'is_pxe_enabled': True})
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_PORT_MISSING_OR_CHANGED')
        self.assertEqual(len(self.bm.writes), 2)

    def test_resolve_changed_receipt_identity_and_missing_intent_do_not_connect(self):
        self.assertTrue(self.run_request()['ok'])
        self.request['identity']['ip'] = '192.168.60.26'
        self.assertEqual(self.resolve()['reason'], 'ENROLLMENT_IDENTITY_CHANGED')
        other = request()
        other['action'] = 'resolve-enrollment'
        self.assertFalse(self.run_request(other)['ok'])
        self.assertEqual(len(self.bm.writes), 2)

    def test_invalid_fields_fail_before_connection_or_receipt(self):
        invalid = {'nodeUuid': ['../bad', str(uuid.uuid4()).upper(), '0' * 36],
                   'nodeName': ['name with spaces', '--flag', '../node', '中文'],
                   'displayName': ['', 'bad\nname'],
                   'bmcAddress': ['http://192.168.50.12', 'https://user:pw@192.168.50.12',
                                  'https://bmc.local', 'https://192.168.50.12/path',
                                  'https://192.168.50.12?password=x',
                                  'https://192.168.50.12/#x', 'https://127.0.0.1',
                                  'https://169.254.0.1', 'https://8.8.8.8',
                                  'https://192.168.50.12:0', 'https://192.168.50.12:99999'],
                   'mac': ['00:00:00:00:00:00', '01:00:00:00:00:01', 'AA:BB:CC:DD:EE:FF',
                           '02:00:00:00:00:01;touch /tmp/bad'],
                   'ip': ['127.0.0.1', '8.8.8.8', '192.168.1.3/24', '::1'],
                   'redfishSystemId': ['/redfish/v1/Systems/', '/redfish/v1/Systems/..',
                                       '/redfish/v1/Systems/x?secret=z', 'http://evil'],
                   'bmcPassword': ['', 'secret\ncommand'], 'verifyCa': ['false', 0]}
        for key, values in invalid.items():
            for value in values:
                with self.subTest(key=key, value=value):
                    body = copy.deepcopy(self.request)
                    body['identity'][key] = value
                    with patch.object(remote, 'sdk_connection') as factory:
                        result = remote.run_request(body, receipt_root=self.root)
                    self.assertFalse(result['ok'])
                    factory.assert_not_called()
                    self.assertFalse(self.root.exists())

    def test_unknown_identity_key_and_non_uuid_ipa_rejected(self):
        self.request['identity']['shellCommand'] = 'ignored?'
        self.assertEqual(self.run_request()['reason'], 'INVALID_ENROLLMENT_IDENTITY')
        self.request['identity'].pop('shellCommand')
        self.request['profile']['kernel'] = 'https://example.test/kernel'
        self.assertEqual(self.run_request()['reason'], 'INVALID_SERVICE_PROFILE')
        self.assertFalse(self.bm.writes)

    def test_openrc_uses_fixed_command_not_credential_arguments(self):
        # Replacement invariant: no shell/OpenRC invocation, no credential argv.
        factory_calls=[]
        modules={'os_credentials':SimpleNamespace(session_factory=lambda path:factory_calls.append(path) or 'SYN-FACTORY'),
                 'openstack_api':SimpleNamespace(OpenStackApi=lambda factory:self.bm)}
        with patch.dict(sys.modules,modules),patch.object(remote.subprocess,'run') as shell:
            connection=remote.sdk_connection('SYN-CONFIG-PATH')
        self.assertIs(connection.baremetal,self.bm)
        self.assertEqual(factory_calls,['SYN-CONFIG-PATH']);shell.assert_not_called()

    def test_openrc_error_does_not_include_output_or_exception(self):
        modules={'os_credentials':SimpleNamespace(session_factory=lambda path:(_ for _ in ()).throw(RuntimeError('SYN-SECRET')))}
        with patch.dict(sys.modules,modules):
            with self.assertRaisesRegex(remote.RegistrationError,'^OPENSTACK_AUTH_ENVIRONMENT_UNAVAILABLE$') as error:
                remote.sdk_connection()
        self.assertNotIn('SYN-SECRET',str(error.exception))

    def test_sdk_factory_uses_system_scope_and_disables_write_retries(self):
        from openstack_api import OpenStackApi
        sessions=[];connections=[]
        class Proxy:
            def get_driver(self,driver):return {'name':driver}
        def session(kind):sessions.append(kind);return SimpleNamespace()
        def connection(**kw):
            connections.append(kw)
            return SimpleNamespace(baremetal=Proxy(),network=Proxy(),image=Proxy())
        api=OpenStackApi(session,connection_factory=connection)
        api.get_driver('redfish')
        self.assertEqual(sessions,['onboard'])
        self.assertEqual(connections[0]['connect_retries'],0)
        self.assertEqual(connections[0]['status_code_retries'],0)
        self.assertEqual(connections[0]['baremetal_api_version'],'1.95')
        self.assertNotIn('SYN-AUTH-PASSWORD',repr(connections))


class OldRecordRemoval(RegistrationBase):
    def setUp(self):
        super().setUp()
        old = {'nodeUuid': str(uuid.uuid4()), 'nodeName': 'syn-archived-node',
               'mac': '02:00:00:00:22:33'}
        self.old = old
        self.old_node = {'id': old['nodeUuid'], 'name': old['nodeName'],
                         'provision_state': 'manageable', 'power_state': 'power off',
                         'is_maintenance': False, 'is_console_enabled': False,
                         'instance_id': None, 'allocation_id': None, 'reservation': None,
                         'target_provision_state': None, 'target_power_state': None,
                         'clean_step': {}, 'deploy_step': {}, 'service_step': {},
                         'driver_info': {'redfish_password': 'SYN-SECRET-NOT-FOR-LOGS'}}
        self.old_port = {'id': str(uuid.uuid4()), 'node_id': old['nodeUuid'],
                         'address': old['mac'], 'is_pxe_enabled': True,
                         'internal_info': {}, 'extra': {}, 'port_group_id': None}
        self.bm.all_nodes.append(self.old_node)
        self.bm.all_ports.append(self.old_port)
        self.old_request = {'action': 'old-node-preview',
                            'profile': {'nodeUuid': self.request['identity']['nodeUuid'],
                                        'oldNode': old}}

    def preview(self):
        return self.run_request(self.old_request)

    def removal(self, preview=None, **updates):
        value = {**copy.deepcopy(self.old_request), 'action': 'remove-old-node',
                 'authorized': True, 'operationId': str(uuid.uuid4()),
                 'expectedDigest': (preview or self.preview())['oldNode']['snapshotDigest']}
        value.update(updates)
        return value

    def test_old_preview_is_sanitized_and_read_only(self):
        result = self.preview()
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['oldNode']['eligible'])
        self.assertEqual(result['oldNode']['portIds'], [self.old_port['id']])
        self.assertFalse(result['writesStarted'])
        self.assertFalse(self.bm.writes)
        self.assertFalse(self.root.exists())
        self.assert_no_secrets(result)

    def test_unused_enrollment_record_with_broken_bmc_can_be_removed_without_power_operation(self):
        self.old_node.update(provision_state='enroll', power_state=None)
        self.assertFalse(self.preview()['oldNode']['eligible'])
        self.old_request['enrollmentOnly'] = True
        preview = self.preview()
        self.assertTrue(preview['oldNode']['eligible'], preview)
        self.assertTrue(preview['oldNode']['enrollmentRecordOnly'])
        result = self.run_request(self.removal(preview))
        self.assertTrue(result['deleted'], result)
        self.assertEqual(self.bm.writes, [('delete-node', self.old['nodeUuid'])])

    def test_enrollment_exception_never_bypasses_live_use_or_normal_lifecycle_power_guard(self):
        self.old_request['enrollmentOnly'] = True
        self.old_node.update(provision_state='enroll', power_state=None, reservation='SYN-BUSY')
        self.assertFalse(self.preview()['oldNode']['eligible'])
        self.old_node.update(reservation=None, instance_id=str(uuid.uuid4()))
        self.assertFalse(self.preview()['oldNode']['eligible'])
        self.old_node.update(instance_id=None, provision_state='active')
        self.assertFalse(self.preview()['oldNode']['eligible'])
        self.old_node.update(provision_state='manageable')
        self.assertFalse(self.preview()['oldNode']['eligible'])
        self.assertFalse(self.bm.writes)

    def test_old_preview_uses_exact_documented_query_keys(self):
        self.assertTrue(self.preview()['oldNode']['eligible'])
        self.assertEqual(self.bm.queries, [
            ('ports', True, {'node_id': self.old['nodeUuid']}),
            ('list_node_vifs', self.old['nodeUuid']),
            ('port_groups', True, {'node': self.old['nodeUuid']})])

    def test_old_remove_exact_record_once_and_preserve_other_nodes(self):
        other = {'id': str(uuid.uuid4()), 'name': 'syn-unrelated-node'}
        self.bm.all_nodes.append(other)
        body = self.removal()
        result = self.run_request(body)
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['deleted'])
        self.assertEqual(self.bm.writes, [('delete-node', self.old['nodeUuid'])])
        self.assertEqual(self.bm.all_nodes, [other])
        self.assertFalse(self.bm.all_ports)
        again = self.run_request(body)
        self.assertTrue(again['ok'], again)
        self.assertTrue(again['reconciled'])
        self.assertEqual(len(self.bm.writes), 1)
        self.assert_no_secrets(result)

    def test_old_remove_succeeds_when_ironic_404s_a_port_list_for_the_deleted_node(self):
        # Real Ironic: GET /ports?node_uuid=<deleted node> answers 404, not an empty list.
        real = self.bm.ports
        def ports(details=False, **query):
            if query.get('node_id') and not self.bm.find_node(query['node_id']):
                raise RuntimeError('SYN 404 node not found')
            return real(details, **query)
        self.bm.ports = ports
        body = self.removal()
        result = self.run_request(body)
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['deleted'])
        self.assertTrue(self.run_request(body)['reconciled'])
        self.assertEqual(len(self.bm.writes), 1)

    def test_old_remove_requires_authorization_and_digest(self):
        for update, reason in [({'authorized': False}, 'OLD_NODE_REMOVAL_NOT_AUTHORIZED'),
                               ({'expectedDigest': None}, 'OLD_NODE_PREVIEW_REQUIRED'),
                               ({'expectedDigest': 'a' * 64}, 'OLD_NODE_PREVIEW_CHANGED')]:
            body = self.removal(**update)
            self.assertEqual(self.run_request(body)['reason'], reason)
        self.assertFalse(self.bm.writes)

    def test_old_preview_state_changes_invalidate_frozen_digest(self):
        body = self.removal()
        self.old_node['is_maintenance'] = True
        self.assertEqual(self.run_request(body)['reason'], 'OLD_NODE_PREVIEW_CHANGED')
        self.assertFalse(self.bm.writes)

    def test_old_preview_blocks_power_busy_vif_groups_and_console(self):
        baseline = copy.deepcopy(self.old_node)
        for key, value in [('power_state', 'power on'), ('provision_state', 'active'),
                           ('instance_id', str(uuid.uuid4())),
                           ('allocation_id', str(uuid.uuid4())),
                           ('reservation', 'syn-conductor'),
                           ('target_provision_state', 'cleaning'),
                           ('target_power_state', 'power off'),
                           ('clean_step', {'step': 'erase_devices'}),
                           ('deploy_step', {'step': 'deploy'}),
                           ('service_step', {'step': 'reboot'}),
                           ('is_console_enabled', True), ('is_console_enabled', None),
                           ('is_protected', True)]:
            with self.subTest(key=key, value=value):
                self.old_node.clear()
                self.old_node.update(copy.deepcopy(baseline))
                self.old_node[key] = value
                preview = self.preview()
                self.assertFalse(preview['oldNode']['eligible'])
                result = self.run_request(self.removal(preview))
                self.assertFalse(result['ok'])
                self.assertFalse(self.bm.writes)
        self.old_node.clear()
        self.old_node.update(baseline)
        self.bm.vifs = [str(uuid.uuid4())]
        self.assertEqual(self.preview()['oldNode']['reason'], 'OLD_NODE_STILL_IN_USE')
        self.bm.vifs = []
        self.bm.groups = [{'id': str(uuid.uuid4())}]
        self.assertEqual(self.preview()['oldNode']['reason'], 'OLD_NODE_STILL_IN_USE')
        self.bm.groups = []
        self.old_port['internal_info'] = {'tenant_vif_port_id': str(uuid.uuid4())}
        self.assertEqual(self.preview()['oldNode']['reason'], 'OLD_NODE_STILL_IN_USE')

    def test_old_available_requires_existing_maintenance_no_forcing(self):
        self.old_node['provision_state'] = 'available'
        self.assertEqual(self.preview()['oldNode']['reason'],
                         'OLD_AVAILABLE_NODE_REQUIRES_MAINTENANCE')
        self.old_node['is_maintenance'] = True
        self.assertTrue(self.preview()['oldNode']['eligible'])
        self.assertFalse(self.bm.writes)

    def test_old_known_identity_and_one_port_are_required(self):
        self.old_port['address'] = '02:00:00:00:99:88'
        self.assertEqual(self.preview()['reason'], 'OLD_NODE_PORT_IDENTITY_CHANGED')
        self.old_port['address'] = self.old['mac']
        self.old_node['name'] = 'syn-renamed-node'
        self.assertEqual(self.preview()['reason'], 'OLD_NODE_IDENTITY_CHANGED')
        self.assertFalse(self.bm.writes)

    def test_old_pilot_uuid_cannot_be_removed(self):
        self.old_request['profile']['nodeUuid'] = self.old['nodeUuid']
        self.assertEqual(self.preview()['reason'], 'OLD_NODE_PROFILE_INVALID')
        self.assertFalse(self.bm.writes)

    def test_old_missing_not_silently_accepted_without_receipt(self):
        body = self.removal()
        self.bm.all_nodes.clear()
        self.bm.all_ports.clear()
        self.assertEqual(self.run_request(body)['reason'], 'OLD_NODE_ABSENT')
        self.assertFalse(self.bm.writes)

    def test_old_unknown_delete_not_replayed_even_if_node_now_missing(self):
        body = self.removal()
        self.bm.fail = 'delete-timeout'
        result = self.run_request(body)
        self.assertEqual(result['reason'], 'OLD_NODE_REMOVAL_UNKNOWN_RECONCILE')
        self.assertTrue(result['writesStarted'])
        self.assertFalse(self.bm.all_nodes)
        self.bm.fail = None
        repeated = self.run_request(body)
        self.assertEqual(repeated['reason'], 'OLD_NODE_REMOVAL_UNKNOWN_RECONCILE')
        self.assertEqual(len(self.bm.writes), 1)
        self.assert_no_secrets(result)

    def test_old_accepted_delete_resolves_absence_without_writing(self):
        body = self.removal()
        self.assertTrue(self.run_request(body)['ok'])
        before = {str(path): path.read_bytes() for path in self.root.rglob('*.json')}
        self.assertTrue(self.run_request(body)['reconciled'])
        after = {str(path): path.read_bytes() for path in self.root.rglob('*.json')}
        self.assertEqual(before, after)
        self.assertEqual(len(self.bm.writes), 1)


if __name__ == '__main__':
    unittest.main()
