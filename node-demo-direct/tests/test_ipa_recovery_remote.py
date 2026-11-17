"""Synthetic IPA recovery and fake subprocess classification; no remote connections."""
import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

APP = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('ipa_recovery_remote', APP / 'server/remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


class DiscoveryIpaRecovery(unittest.TestCase):
    def test_network_boot_keeps_ipa_without_virtual_media_esp_requirement(self):
        for interface in ('ipxe','pxe'):
            self.n['boot_interface']=interface;self.p['bootInterface']=interface
            self.baseline['driver_info'].pop('bootloader',None)
            desired=remote.discovery_ipa_plan(self.p,self.n)
            self.assertEqual(desired,{'deploy_kernel':self.p['kernel'],'deploy_ramdisk':self.p['ramdisk']})
            self.assertFalse(self.writes())
        self.n['boot_interface']='redfish-virtual-media'
        with self.assertRaisesRegex(RuntimeError,'BOOT_INTERFACE_CHANGED_SYNC_REQUIRED'):
            remote.discovery_ipa_plan(self.p,self.n)

    def setUp(self):
        self.p = dict(nodeUuid=str(uuid.uuid4()), nodeName='synthetic-new',
                      kernel=str(uuid.uuid4()), ramdisk=str(uuid.uuid4()),
                      kernelSha512='a' * 128, ramdiskSha512='b' * 128,
                      ipaSourceNodeUuid=str(uuid.uuid4()), ipaSourceNodeName='synthetic-source',
                      inventoryOnly=True, registeredNode=True)
        self.n = dict(uuid=self.p['nodeUuid'], name=self.p['nodeName'],
                      provision_state='enroll', target_provision_state=None,
                      power_state='power off', target_power_state=None,
                      maintenance=False, reservation=None, allocation_uuid=None,
                      instance_uuid=None, clean_step={}, deploy_step={},
                      driver_info={}, deploy_interface='direct')
        self.esp = 'https://192.168.100.50/images/synthetic-esp.img'
        self.baseline = dict(uuid=self.p['ipaSourceNodeUuid'], name=self.p['ipaSourceNodeName'],
                             driver_info=dict(deploy_kernel=self.p['kernel'],
                                              deploy_ramdisk=self.p['ramdisk'], bootloader=self.esp))
        self.images = {self.p[key]: dict(id=self.p[key], status='active', disk_format=fmt,
                       properties=dict(os_hash_algo='sha512', os_hash_value=self.p[key + 'Sha512']))
                       for key, fmt in [('kernel', 'aki'), ('ramdisk', 'ari')]}
        self.calls = []
        self.confirm_unset = True
        self.confirm_set = True
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        remote.WRITES = False
        remote.SEQ = 0
        # A fresh retained batch represents an explicitly confirmed new job.
        remote.BATCH = Path(self.temp.name)
        for name, replacement in [('read_node', lambda p: copy.deepcopy(self.n)),
                                  ('api_call', self.cli), ('event', lambda *args: None)]:
            mocked = patch.object(remote, name, replacement)
            mocked.start()
            self.addCleanup(mocked.stop)

    def cli(self, kind, *args, **kwargs):
        self.calls.append((kind, args, kwargs))
        if kwargs.get('write'):
            remote.WRITES = True
            if args[:3] == ('baremetal', 'node', 'maintenance'):
                if self.confirm_unset:
                    self.n['maintenance'] = False
                return
            if args[:3] == ('baremetal', 'node', 'set'):
                if self.confirm_set:
                    for index, arg in enumerate(args):
                        if arg == '--driver-info':
                            key, value = args[index + 1].split('=', 1)
                            self.n['driver_info'][key] = value
                return
            if args[:3] == ('baremetal', 'node', 'manage'):
                self.n['provision_state'] = 'manageable'
                return
            self.fail('unexpected synthetic write')
        if kind == 'glance':
            return copy.deepcopy(self.images[args[2]])
        if kind == 'ironic' and args[:3] == ('baremetal', 'node', 'show'):
            self.assertEqual(args[3], self.p['ipaSourceNodeUuid'])
            return copy.deepcopy(self.baseline)
        self.fail('unexpected synthetic read')

    def writes(self):
        return [args for _, args, kwargs in self.calls if kwargs.get('write')]

    def test_missing_ipa_and_esp_are_read_only_planned_then_written_and_read_back(self):
        desired = remote.discovery_ipa_plan(self.p, self.n)
        self.assertEqual(desired, dict(deploy_kernel=self.p['kernel'],
                                      deploy_ramdisk=self.p['ramdisk'], bootloader=self.esp))
        self.assertEqual(self.writes(), [])
        self.assertFalse(remote.WRITES)
        remote.ensure_ipa(self.p)
        self.assertEqual(self.n['driver_info'], desired)
        self.assertEqual(len(self.writes()), 1)
        first_write = next(i for i, call in enumerate(self.calls) if call[2].get('write'))
        self.assertTrue(all(not call[2].get('write') for call in self.calls[:first_write]))

    def test_source_uuid_name_and_exact_ipa_pair_must_match(self):
        for key, value in [('uuid', str(uuid.uuid4())), ('name', 'other-source'),
                           ('deploy_kernel', str(uuid.uuid4())), ('deploy_ramdisk', str(uuid.uuid4()))]:
            baseline = copy.deepcopy(self.baseline)
            if key in ('uuid', 'name'):
                self.baseline[key] = value
            else:
                self.baseline['driver_info'][key] = value
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, 'IPA_BASELINE_CHANGED'):
                remote.ensure_ipa(self.p)
            self.assertEqual(self.writes(), [])
            self.baseline = baseline

    def test_esp_source_on_an_earlier_approved_ramdisk_is_accepted(self):
        old = str(uuid.uuid4())
        self.p['previousRamdisks'] = [old]
        self.baseline['driver_info']['deploy_ramdisk'] = old
        desired = remote.discovery_ipa_plan(self.p, self.n)
        self.assertEqual(desired['deploy_ramdisk'], self.p['ramdisk'])
        self.assertEqual(desired['bootloader'], self.esp)
        self.assertEqual(self.writes(), [])

    def test_foreign_ipa_is_not_adopted_or_overwritten(self):
        for key in ('deploy_kernel', 'deploy_ramdisk'):
            self.n['driver_info'] = {key: str(uuid.uuid4())}
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, 'UNEXPECTED_IPA'):
                remote.ensure_ipa(self.p)
        self.assertEqual(self.writes(), [])

    def test_hash_or_esp_preflight_failure_never_unsets_maintenance(self):
        for action, state in [('prepare', 'manage failed'), ('inspect', 'clean failed')]:
            for fault in ('hash', 'esp'):
                self.calls.clear()
                self.n.update(provision_state=state, maintenance=True)
                self.images[self.p['kernel']]['properties']['os_hash_value'] = 'bad' if fault == 'hash' else self.p['kernelSha512']
                self.baseline['driver_info']['bootloader'] = None if fault == 'esp' else self.esp
                with self.subTest(action=action, fault=fault), self.assertRaises(RuntimeError):
                    remote.recover_retry(self.p, action, 'direct')
                self.assertEqual(self.writes(), [])
                self.assertTrue(self.n['maintenance'])

    def test_confirmed_prepare_and_inspect_recovery_unset_read_back_then_configure(self):
        for action, state in [('prepare', 'manage failed'), ('inspect', 'clean failed')]:
            self.calls.clear()
            self.n.update(provision_state=state, maintenance=True, driver_info={})
            remote.recover_retry(self.p, action, 'direct')
            writes = self.writes()
            self.assertEqual(writes[0][:4], ('baremetal', 'node', 'maintenance', 'unset'))
            self.assertEqual(writes[1][:3], ('baremetal', 'node', 'set'))
            self.assertFalse(self.n['maintenance'])
            self.assertEqual(self.n['driver_info']['bootloader'], self.esp)
            if action == 'inspect':
                self.assertEqual(writes[2][:3], ('baremetal', 'node', 'manage'))

    def test_clean_failed_keeps_ironic_target_manageable_and_retry_recovers(self):
        # Real Ironic leaves target_provision_state=manageable after a clean timeout.
        for action in ('inspect', 'erase'):
            self.calls.clear()
            self.n.update(provision_state='clean failed', target_provision_state='manageable',
                          maintenance=False, driver_info={}, clean_step={},
                          last_error='Timeout reached while cleaning the node.')
            with self.subTest(action=action):
                desired = remote.discovery_ipa_plan(self.p, self.n)
                self.assertEqual(desired['deploy_ramdisk'], self.p['ramdisk'])
                remote.recover_retry(self.p, action, 'direct')
                writes = self.writes()
                self.assertEqual(writes[0][:3], ('baremetal', 'node', 'set'))
                self.assertEqual(writes[-1][:3], ('baremetal', 'node', 'manage'))
                self.assertEqual(self.n['provision_state'], 'manageable')

    def test_unsettled_targets_still_stop_before_any_write(self):
        for state, target in [('clean failed', 'available'), ('manageable', 'available'),
                              ('cleaning', 'manageable'), ('enroll', 'manageable')]:
            self.calls.clear()
            self.n.update(provision_state=state, target_provision_state=target, maintenance=False)
            with self.subTest(state=state, target=target), \
                    self.assertRaisesRegex(RuntimeError, 'NEW_NODE_RETRY_REQUIRES_IDLE'):
                remote.discovery_ipa_plan(self.p, self.n)
            self.assertEqual(self.writes(), [])

    def test_unconfirmed_maintenance_or_ipa_write_stops_before_next_action(self):
        self.n.update(provision_state='manage failed', maintenance=True)
        self.confirm_unset = False
        with self.assertRaisesRegex(RuntimeError, 'RETRY_MAINTENANCE_CLEAR_NOT_CONFIRMED'):
            remote.recover_retry(self.p, 'prepare', 'direct')
        self.assertEqual(len(self.writes()), 1)
        self.calls.clear()
        self.n['maintenance'] = False
        self.confirm_set = False
        with self.assertRaisesRegex(RuntimeError, 'IPA_CONFIGURATION_READBACK_FAILED'):
            remote.ensure_ipa(self.p)
        self.assertEqual(len(self.writes()), 1)

    def test_wrong_interface_or_active_steps_stop_before_maintenance_or_ipa_writes(self):
        for change in ({'deploy_interface':'ramdisk'}, {'clean_step':{'step':'collect'}},
                       {'deploy_step':{'step':'deploy'}}, {'service_step':{'step':'service'}}):
            original=copy.deepcopy(self.n)
            self.n.update(provision_state='clean failed',maintenance=True,**change)
            with self.subTest(change=change),self.assertRaises(RuntimeError):
                remote.recover_retry(self.p,'inspect','direct')
            self.assertEqual(self.writes(),[])
            self.n=original


class CliFailureClassification(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        remote.BATCH = Path(self.temp.name)
        remote.WRITES = False
        remote.SEQ = 0

    def check_failure(self, write, timeout):
        # Raw provider errors are deliberately secret-bearing and must not leak.
        secret = 'https://user:RAW-SECRET@example.invalid/unsafe?token=RAW-SECRET'
        from openstack_api import ApiFailure
        from unittest.mock import Mock
        failure = ApiFailure('timeout' if timeout else 'transport','patch_node' if write else 'get_node',write=write)
        operation=Mock(side_effect=failure)
        api=SimpleNamespace(get_node=operation,patch_node=operation)
        with patch.object(remote,'_API',api),patch.object(remote.subprocess, 'run') as shell:
            with self.assertRaises(remote.CliFailure) as raised:
                remote.api_call('ironic', 'baremetal', 'node', 'set' if write else 'show',
                           str(uuid.uuid4()), write=write)
            operation.assert_called_once();shell.assert_not_called()
        error = raised.exception
        self.assertEqual(str(error), 'CLI_WRITE_RESULT_UNCERTAIN' if write else 'CLI_READ_FAILED')
        self.assertEqual(error.context['writeRequested'], write)
        self.assertEqual(error.context['timeout'], timeout)
        self.assertEqual(remote.WRITES, write)
        self.assertNotIn('RAW-SECRET', str(error) + json.dumps(error.context))
        self.assertNotIn('example.invalid', json.dumps(error.context))
        intents = list(Path(self.temp.name).glob('*-intent.json'))
        self.assertEqual(len(intents), 1 if write else 0)

    def test_read_nonzero_is_retryable_read_failure_without_write_context(self):
        self.check_failure(False, False)

    def test_write_nonzero_retains_uncertain_write_context(self):
        self.check_failure(True, False)

    def test_read_timeout_is_classified_without_secrets(self):
        self.check_failure(False, True)

    def test_write_timeout_retains_uncertain_context_without_secrets(self):
        self.check_failure(True, True)


if __name__ == '__main__':
    unittest.main()
