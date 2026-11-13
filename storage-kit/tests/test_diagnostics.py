"""Synthetic IO only; never imports a hardware adapter or contacts a host."""
from copy import deepcopy
from datetime import datetime, timezone, timedelta
import unittest
import uuid

from aidc_storage.core import Blocked, IDENTITY, digest
from aidc_storage.demo import erase_inputs
from aidc_storage.diagnostics import DiagnosticRunner, failure_fields, reason_code, FIXED_CODES

NOW = datetime(2030, 1, 2, 3, 4, 5, tzinfo=timezone.utc)


class ReadOnlyFake:
    def __init__(self, count=5):
        self.report, _, _ = erase_inputs(count, NOW)
        self.calls, self.saved = [], []
        self.probe_failures = {}
        self.runtime_error = None
        self.usage_error = None
        self.persist_fail_at = None
        self.devices = []
        for index, disk in enumerate(self.report['disks']['devices']):
            disk['path'] = '/dev/nvme%dn1' % index if disk['transport']=='nvme' else '/dev/sd'+chr(97+index)
            self.devices.append({'kname': disk['path'].split('/')[-1], 'path': disk['path'],
                'kind':'disk', 'majmin':'259:'+str(index), 'parents':[], 'holders':[], 'mountpoints':[]})

    def collect(self, node, run):
        self.calls.append('collect')
        value=deepcopy(self.report)
        value.update(node_uuid=node, run_id=run)
        return value

    def runtime(self):
        self.calls.append('runtime')
        if self.runtime_error:
            raise self.runtime_error
        return {'synthetic': True}

    def native_probe(self, member, report, check_usage=True):
        assert check_usage is False
        self.calls.append('probe:'+member['wwn'])
        if member['wwn'] in self.probe_failures:
            raise self.probe_failures[member['wwn']]
        return {'synthetic':True, 'allocated_namespace_ids':[1]}

    def usage_snapshot(self):
        self.calls.append('usage')
        if self.usage_error:
            raise self.usage_error
        return {'devices':self.devices, 'swap_active':False, 'open_devices':[],
                'active_workloads':[], 'imported_pools':[], 'vgs':[]}

    def persist(self, report):
        if len(self.saved)+1==self.persist_fail_at:
            raise OSError('SYN-SECRET-PERSIST')
        self.saved.append(deepcopy(report))

    def __getattr__(self, name):
        if name in ('exclusive','erase','erase_disk','deactivate','verify_blank','create_raid',
                    'run','wipefs','mount','create_namespace','stop_service','os_raid'):
            self.calls.append('FORBIDDEN:'+name)
            raise AssertionError('Mutation callback accessed')
        raise AttributeError(name)


class DiagnosticTests(unittest.TestCase):
    def run_fake(self, io):
        expected=[{k:d[k] for k in IDENTITY} for d in io.report['disks']['devices']]
        return DiagnosticRunner(io, now=lambda:NOW).execute(io.report['node_uuid'],str(uuid.uuid4()),expected)

    def assert_safe(self, io, result):
        self.assertFalse(any(c.startswith('FORBIDDEN:') for c in io.calls))
        for value in io.saved+[result]:
            self.assertFalse(value['erase_executed'])
            self.assertFalse(value['storage_deactivated'])
            self.assertFalse(value['writes_authorized'])
            self.assertFalse(value['qualified'])
            self.assertEqual(value['sha256'],digest({k:v for k,v in value.items() if k!='sha256'}))

    def test_single_mixed_many_are_readonly_and_never_authorize_mutation(self):
        for count in (1,5,18):
            io=ReadOnlyFake(count)
            result=self.run_fake(io)
            self.assertTrue(result['ready'])
            self.assertEqual(count,len(result['device_probes']))
            self.assertEqual('diagnostic-complete',result['status'])
            self.assert_safe(io,result)

    def test_one_probe_failure_retains_all_other_disk_results(self):
        io=ReadOnlyFake(5)
        io.probe_failures[io.report['disks']['devices'][1]['wwn']]=Blocked('Other/unknown allocated namespaces')
        result=self.run_fake(io)
        self.assertFalse(result['ready'])
        self.assertEqual(5,len(result['device_probes']))
        self.assertEqual(1,len(result['issues']))
        self.assertEqual('NVME_ALLOCATED_NAMESPACE_SCOPE_UNCONFIRMED',result['issues'][0]['reason'])
        self.assertEqual('native-probe',result['issues'][0]['stage'])
        self.assertTrue(all(p['status']=='passed' for p in result['device_probes'] if p['status']!='blocked'))
        self.assert_safe(io,result)

    def test_missing_runtime_does_not_hide_independent_probes(self):
        io=ReadOnlyFake()
        io.runtime_error=Blocked('Native command failed or completion uncertain; do not retry')
        result=self.run_fake(io)
        self.assertEqual('runtime',result['issues'][0]['stage'])
        self.assertNotIn('probe_index',result['issues'][0])
        self.assertEqual(5,len(result['device_probes']))
        self.assertFalse(result['ready'])
        self.assert_safe(io,result)

    def test_stale_empty_duplicate_incomplete_foreign_or_partial_scope_stops(self):
        mutations=[lambda r:r.update(captured_at=(NOW-timedelta(hours=1)).isoformat()),
                   lambda r:r['disks'].update(devices=[]),
                   lambda r:r['coverage'].update(disks='partial'),
                   lambda r:r['disks']['devices'][0].update(wwn=r['disks']['devices'][1]['wwn']),
                   lambda r:r['disks']['devices'][0].update(serial='')]
        for change in mutations:
            io=ReadOnlyFake();change(io.report)
            result=self.run_fake(io)
            self.assertFalse(result['ready']);self.assertEqual([],result['device_probes'])
            self.assert_safe(io,result)
        for field in ('node_uuid','run_id'):
            io=ReadOnlyFake();original=io.collect
            def foreign(*args,field=field):
                value=original(*args);value[field]=str(uuid.uuid4());return value
            io.collect=foreign
            result=self.run_fake(io)
            self.assertEqual('INVENTORY_CONTEXT_MISMATCH',result['issues'][0]['reason'])
        io=ReadOnlyFake()
        expected=[{k:d[k] for k in IDENTITY} for d in io.report['disks']['devices'][:-1]]
        result=DiagnosticRunner(io,now=lambda:NOW).execute(io.report['node_uuid'],str(uuid.uuid4()),expected)
        self.assertEqual('EXPECTED_DISK_SET_OR_IDENTITY_MISMATCH',result['issues'][0]['reason'])

    def test_unknown_exception_and_busy_usage_fail_closed_without_error_text(self):
        io=ReadOnlyFake()
        io.probe_failures[io.report['disks']['devices'][0]['wwn']]=RuntimeError('password=SYN-SECRET https://user:pass@example.invalid')
        io.usage_error=Blocked('USAGE_GRAPH_UNKNOWN')
        result=self.run_fake(io)
        self.assertEqual(2,len(result['issues']))
        self.assertNotIn('SYN-SECRET',str(io.saved))
        self.assertFalse(result['ready']);self.assert_safe(io,result)

    def test_persistence_failure_stops_before_next_io(self):
        for at in (1,3,7):
            io=ReadOnlyFake();io.persist_fail_at=at
            with self.assertRaises(OSError):self.run_fake(io)
            self.assertFalse(any(c.startswith('FORBIDDEN:') for c in io.calls))
            if at==1:self.assertEqual([],io.calls)

    def test_known_and_unknown_reason_encoder_never_exports_exception_text(self):
        self.assertEqual('LIVE_DISK_IDENTITY_MISMATCH',reason_code(Blocked('Live disk identity mismatch')))
        self.assertEqual('BLOCKED_UNCLASSIFIED',reason_code(Blocked('SYN_SECRET_TOKEN')))
        self.assertEqual('BLOCKED_UNCLASSIFIED',reason_code(Blocked('Live disk identity mismatch password=SYN')))
        self.assertEqual('NATIVE_TIMEOUT_OR_UNCERTAIN',reason_code(TimeoutError('SYN-SECRET')))
        private=type('SYN_SECRET_EXCEPTION',(Exception,),{})('SYN')
        self.assertEqual({'reason':'DIAGNOSTIC_UNEXPECTED_ERROR','error_type':'Exception'},failure_fields(private))

    def test_process_control_exceptions_not_swallowed(self):
        io=ReadOnlyFake();io.runtime_error=KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):self.run_fake(io)

    def test_one_unsupported_method_keeps_other_device_results_without_partial_plan(self):
        io=ReadOnlyFake(5)
        methods=io.report['disks']['devices'][1]['erase_capabilities']['methods']
        for name in methods:methods[name]='unsupported'
        result=self.run_fake(io)
        self.assertFalse(result['ready']);self.assertNotIn('plan',result)
        self.assertEqual(5,len(result['device_probes']))
        self.assertEqual(1,len(result['issues']))
        self.assertEqual('ERASE_METHOD_NOT_ALLOWED_OR_SUPPORTED',result['issues'][0]['reason'])
        self.assert_safe(io,result)

    def test_broken_exception_string_does_not_break_error_encoder(self):
        class Broken(Blocked):
            def __str__(self):raise ValueError('SYN-SECRET')
        self.assertEqual('BLOCKED_UNCLASSIFIED',reason_code(Broken()))

    def test_malformed_io_evidence_does_not_poison_saved_reports(self):
        for method in ('runtime','native_probe','usage_snapshot'):
            for value in ({'bad':float('nan')},{'bad':object()},None,{}):
                io=ReadOnlyFake(2)
                setattr(io,method,lambda *a,value=value,**k:value)
                result=self.run_fake(io)
                self.assertFalse(result['ready'])
                self.assertTrue(result['issues'])
                self.assert_safe(io,result)
                if method=='runtime':self.assertEqual(2,len(result['device_probes']))

    def test_busy_usage_retains_specific_fixed_reasons(self):
        for field,value,reason in [('swap_active',True,'ACTIVE_OR_UNKNOWN_SWAP'),
                                   ('active_workloads',['syn'],'ACTIVE_STORAGE_WORKLOAD'),
                                   ('imported_pools',['syn'],'IMPORTED_OR_UNKNOWN_POOL')]:
            io=ReadOnlyFake();original=io.usage_snapshot
            io.usage_snapshot=lambda field=field,value=value:{**original(),field:value}
            result=self.run_fake(io)
            self.assertEqual(reason,result['issues'][-1]['reason'])
            self.assertFalse(result['ready']);self.assert_safe(io,result)
        io=ReadOnlyFake();io.devices[0]['mountpoints']=['/syn-data']
        self.assertEqual('MOUNTED_TARGET_OR_DESCENDANT',self.run_fake(io)['issues'][-1]['reason'])

    def test_all_reason_outputs_are_registered_fixed_codes(self):
        errors=[Blocked('private'),ValueError('private'),KeyError('private'),RuntimeError('private'),OSError(),TimeoutError()]
        self.assertTrue(all(reason_code(error) in FIXED_CODES for error in errors))

    def test_expected_field_types_are_strict_and_foreign_disk_not_accepted(self):
        io=ReadOnlyFake()
        expected=[{k:d[k] for k in IDENTITY} for d in io.report['disks']['devices']]
        expected[0]['serial']='FOREIGN'
        result=DiagnosticRunner(io,now=lambda:NOW).execute(io.report['node_uuid'],str(uuid.uuid4()),expected)
        self.assertEqual('EXPECTED_DISK_SET_OR_IDENTITY_MISMATCH',result['issues'][0]['reason'])
        expected[0]['serial']=io.report['disks']['devices'][0]['serial']
        expected[0]['size_bytes']=float(expected[0]['size_bytes'])
        result=DiagnosticRunner(io,now=lambda:NOW).execute(io.report['node_uuid'],str(uuid.uuid4()),expected)
        self.assertEqual('EXPECTED_DEVICES_INVALID',result['issues'][0]['reason'])

    def test_transient_checkpoint_failure_is_not_caught_as_probe_error_or_retried(self):
        io=ReadOnlyFake(2);original=io.persist
        attempts=[]
        def persist(report):
            attempts.append(report['checkpoint_sequence'])
            if report['diagnostic_stage']=='native-probe' and report['stage_status']=='completed':
                raise OSError('SYN once')
            original(report)
        io.persist=persist
        with self.assertRaises(OSError):self.run_fake(io)
        self.assertEqual(1,len([call for call in io.calls if call.startswith('probe:')]))
        self.assertNotIn('usage',io.calls)

    def test_checkpoints_are_detached_even_when_publisher_keeps_references(self):
        io=ReadOnlyFake(2)
        io.persist=lambda report:io.saved.append(report)
        result=self.run_fake(io)
        self.assert_safe(io,result)
        self.assertEqual([],io.saved[0]['device_probes'])
        self.assertEqual(list(range(1,len(io.saved)+1)),[r['checkpoint_sequence'] for r in io.saved])

    def test_mac_failure_and_missing_tool_have_fixed_results(self):
        for code in ('REGISTERED_MAC_MISMATCH','OBSERVED_MAC_MISMATCH'):
            io=ReadOnlyFake()
            io.collect=lambda *a,code=code:(_ for _ in ()).throw(Blocked(code))
            result=self.run_fake(io)
            self.assertEqual('diagnostic-incomplete',result['status'])
            self.assertEqual(code,result['issues'][0]['reason'])
            self.assertFalse(result['ready']);self.assertNotIn('runtime',io.calls)
        for code in ('REQUIRED_TOOL_MISSING','REQUIRED_TOOL_NOT_REGULAR'):
            io=ReadOnlyFake(2);io.runtime_error=Blocked(code)
            result=self.run_fake(io)
            self.assertEqual(code,result['issues'][0]['reason']);self.assertEqual(2,len(result['device_probes']))

    def test_foreign_inventory_is_not_persisted(self):
        io=ReadOnlyFake();original=io.collect
        def collect(*args):
            value=original(*args);value['node_uuid']=str(uuid.uuid4());return value
        io.collect=collect
        result=self.run_fake(io)
        self.assertNotIn('inventory_before',result)
        self.assertFalse(any('inventory_before' in report for report in io.saved))

    def test_oversized_collect_is_rejected_before_attaching(self):
        io=ReadOnlyFake();original=io.collect
        io.collect=lambda *a:{**original(*a),'oversize':'x'*(512*1024)}
        result=self.run_fake(io)
        self.assertEqual('EVIDENCE_TOO_LARGE',result['issues'][0]['reason'])
        self.assertNotIn('inventory_before',result)


if __name__=='__main__':unittest.main()
