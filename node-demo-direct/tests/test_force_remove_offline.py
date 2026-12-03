import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from uuid import uuid4

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from fake_openstack import FakeOpenStack
from openstack_api import ApiFailure
import remote


class ForceRemoveOffline(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.node, self.physical, self.fixed, self.orphan, self.job = [str(uuid4()) for _ in range(5)]
        self.profile = dict(nodeUuid=self.node, nodeName='synthetic-offline', mac='02:00:00:00:00:01',
                            registeredNode=True, inventoryOnly=True, ip='192.0.2.30',
                            network='SYN-NET', subnet='SYN-SUBNET', project='SYN-PROJECT', disks=[])
        self.engine = SimpleNamespace(runs_dir=directory.name)
        self.events = []
        self.api = FakeOpenStack(
            nodes=[dict(uuid=self.node, name=self.profile['nodeName'], provision_state='active',
                        power_state='power on', fault='power failure', maintenance=True, maintenance_reason='offline',
                        reservation=None, instance_uuid=None, allocation_uuid=None, protected=False, console_enabled=False)],
            ports=[dict(id=self.physical,node_id=self.node,address=self.profile['mac'])],
            network_ports=[
                dict(id=self.fixed,network_id='SYN-NET',project_id='SYN-PROJECT',
                     fixed_ips=[dict(subnet_id='SYN-SUBNET',ip_address=self.profile['ip'])],
                     binding_vnic_type='baremetal',binding_host_id=None,device_id='',description='old'),
                dict(id=self.orphan,network_id='SYN-SVC',project_id='SYN-OTHER',fixed_ips=[],
                     binding_vnic_type='baremetal',device_id=self.node,binding_host_id=None)])
        self.api.vifs[self.node] = [self.fixed]

    def call(self, action, **options):
        return remote.run({'profile':self.profile,'action':action,**options}, api=self.api,
                          engine=self.engine, emit=self.events.append)

    def request(self, release_ip=False, **options):
        result=self.call('force-remove-preview',**options)
        self.assertTrue(result['offlineRemoval']['available'],result)
        return dict(offlineSnapshot=result['offlineRemoval']['evidence'],snapshotDigest=result['snapshotDigest'],
                    releaseIp=release_ip,jobId=self.job,jobDate='2026-12-03',**options)

    def execute(self, request):
        return self.call('force_remove',**request,authorized=True,exclusiveWindow=True)

    def writes(self):
        return [row['op'] for row in self.api.calls if row['write']]

    def test_active_retains_ip_and_updates_description(self):
        request=self.request()
        self.assertEqual(request['offlineSnapshot']['node']['provision_state'],'active')
        self.assertNotIn('reservationDescription',request['offlineSnapshot']['fixedIpPort'])
        result=self.execute(request)
        self.assertTrue(result['ok'],result)
        self.assertEqual(result['result']['reservedPort'],{'id':self.fixed,'ip':self.profile['ip']})
        description=self.api.network_port_data[self.fixed]['description']
        self.assertEqual(description,'reserved: former synthetic-offline force-removed 2026-12-03 job '+self.job)
        self.assertNotIn(self.node,self.api.node_data)
        self.assertNotIn(self.orphan,self.api.network_port_data)
        self.assertEqual(self.writes(),['detach_vif_from_node','update_network_port_description',
                                       'delete_network_port','delete_node'])
        # Allow only record operations, including reads. No validation, power, console, clean or BMC driver.
        self.assertLessEqual({row['op'] for row in self.api.calls},{
            'get_node','ports','list_node_vifs','network_ports','get_port','detach_vif_from_node',
            'update_network_port_description','delete_network_port','delete_node','find_node'})
        delete_index=next(index for index,row in enumerate(self.api.calls) if row['op']=='delete_node')
        self.assertEqual(self.api.calls[delete_index-1]['op'],'get_node')
        self.assertGreaterEqual(len(self.events),6)
        receipt=Path(self.engine.runs_dir)/('demo-force-remove-'+self.job)/'completed.json'
        self.assertEqual(json.loads(receipt.read_text()),result['result'])
        self.assertTrue(remote.offline_reserved_port(self.api.network_port_data[self.fixed]))
        with self.assertRaisesRegex(RuntimeError,'IP_IN_USE_BY_PORT'):
            remote.owned_fixed_port(self.profile,self.api.network_port_data[self.fixed])

    def test_wait_state_without_initial_maintenance_releases_ip(self):
        self.api.external_change(self.node, provision_state='wait call-back',maintenance=False,
                                 target_provision_state='active',fault=None,power_state=None)
        self.api.network_port_data[self.orphan]['binding_host_id']=self.node
        result=self.execute(self.request(release_ip=True))
        self.assertTrue(result['ok'],result)
        self.assertEqual(self.writes(),['set_node_maintenance','detach_vif_from_node','delete_network_port',
                                       'delete_network_port','delete_node'])
        self.assertNotIn(self.fixed,self.api.network_port_data)
        self.assertEqual(result['result']['deletedPorts'],[self.fixed,self.orphan])
        self.assertIsNone(result['result']['reservedPort'])
        maintenance=next(row for row in self.api.calls if row['op']=='set_node_maintenance')
        self.assertEqual(maintenance['kwargs'],{'reason':'AIDC Demo offline force-remove job '+self.job})

    def test_generic_patch_conflicts_with_waiting_provision_target(self):
        for provision,target in [('wait call-back','active'),('clean wait','manageable')]:
            with self.subTest(provision=provision):
                self.api.external_change(self.node,provision_state=provision,target_provision_state=target,maintenance=False)
                with self.assertRaises(ApiFailure) as rejected:
                    self.api.patch_node(self.node,[{'op':'add','path':'/maintenance','value':True}])
                self.assertEqual((rejected.exception.status,rejected.exception.outcome),(409,'rejected'))
                self.assertFalse(self.api.get_node(self.node)['maintenance'])

    def test_deploy_failed_fixed_port_can_stay_bound_to_former_node(self):
        self.api.external_change(self.node,provision_state='deploy failed')
        self.api.network_port_data[self.fixed]['binding_host_id']=self.node
        result=self.execute(self.request())
        self.assertTrue(result['ok'],result)
        self.assertIn('detach_vif_from_node',self.writes())
        self.assertEqual(self.api.network_port_data[self.fixed]['binding_host_id'],self.node)
        self.assertEqual(result['result']['reservedPort']['id'],self.fixed)

    def test_unattached_fixed_port_with_own_binding_is_consistent(self):
        self.api.vifs[self.node]=[]
        self.api.network_port_data[self.fixed]['binding_host_id']=self.node
        result=self.execute(self.request(release_ip=True))
        self.assertTrue(result['ok'],result)
        self.assertNotIn(self.fixed,self.api.network_port_data)
        self.assertNotIn('detach_vif_from_node',self.writes())

    def test_foreign_binding_is_rejected_before_maintenance_for_fixed_and_orphan_ports(self):
        self.api.external_change(self.node,maintenance=False)
        self.api.vifs[self.node]=[]
        self.api.network_port_data[self.fixed]['binding_host_id']='other-host'
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'PORT_ALREADY_BOUND')
        self.api.network_port_data[self.fixed]['binding_host_id']=None
        self.api.network_port_data[self.orphan]['binding_host_id']='other-host'
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'ORPHAN_PORT_STILL_BOUND')
        self.assertEqual(self.writes(),[])

    def test_first_maintenance_write_rejection_can_be_replanned_cleanly(self):
        self.api.external_change(self.node,maintenance=False)
        self.api.inject('set_node_maintenance',status_code=403)
        result=self.execute(self.request())
        self.assertEqual((result['reason'],result['jobStatus'],result['writesStarted'],result['quarantine']),
                         ('OFFLINE_WRITE_REJECTED','failed',False,False))
        self.assertEqual(result['failure']['httpStatus'],403)
        self.assertIs(result['writeApplied'],False)
        self.assertFalse(self.api.node_data[self.node]['maintenance'])
        self.assertEqual(self.writes(),['set_node_maintenance'])
        self.job=str(uuid4())
        self.assertTrue(self.execute(self.request())['ok'])

    def test_first_vif_write_rejection_has_no_effect_or_fence(self):
        self.api.inject('detach_vif_from_node',status_code=409)
        result=self.execute(self.request())
        self.assertEqual((result['jobStatus'],result['writesStarted']),('failed',False))
        self.assertEqual(self.api.vifs[self.node],[self.fixed])
        self.assertEqual(self.writes(),['detach_vif_from_node'])

    def test_prewrite_read_403_is_failed_without_a_write_rejection(self):
        request=self.request()
        # Covers a direct SDK read and a read through the legacy call mapper.
        for operation in ('get_node','list_node_vifs'):
            with self.subTest(operation=operation):
                self.api.inject(operation,status_code=403)
                result=self.execute(request)
                self.assertEqual((result['jobStatus'],result['reason'],result['writesStarted'],result['quarantine']),
                                 ('failed','OFFLINE_FAILED_NO_WRITE',False,False))
                self.assertIs(result['failure']['writeRequested'],False)
                self.assertIs(result['writeApplied'],False)
                self.assertEqual(self.writes(),[])

    def test_retry_first_port_write_403_preserves_the_previous_reservation(self):
        old_job=str(uuid4())
        date='2026-12-03'
        old_description=remote.offline_removal_description(self.profile,old_job,date)
        self.api.vifs[self.node]=[]
        self.api.network_port_data[self.fixed]['description']=old_description
        source=dict(id=self.fixed,jobId=old_job,jobDate=date,priorDescription=None)
        request=self.request(retryOf=old_job,retryPort=source)
        self.api.inject('update_network_port_description',status_code=403)
        result=self.execute(request)
        self.assertEqual((result['jobStatus'],result['reason'],result['writesStarted']),
                         ('failed','OFFLINE_WRITE_REJECTED',False))
        self.assertIs(result['failure']['writeRequested'],True)
        self.assertEqual(result['failure']['httpStatus'],403)
        self.assertEqual(self.writes(),['update_network_port_description'])
        self.assertEqual(self.api.network_port_data[self.fixed]['description'],old_description)

    def test_failed_state_with_unattached_fixed_ip_keeps_port(self):
        self.api.external_change(self.node,provision_state='clean failed')
        self.api.vifs[self.node]=[]
        result=self.execute(self.request())
        self.assertTrue(result['ok'],result)
        self.assertNotIn('detach_vif_from_node',self.writes())
        self.assertEqual(result['result']['reservedPort']['id'],self.fixed)

    def test_node_rejection_reasons(self):
        baseline=self.api.node_data[self.node].copy()
        for changes, reason in [
            ({'fault':None},'OFFLINE_EVIDENCE_MISSING'),
            ({'fault':None,'power_state':'power off'},'OFFLINE_EVIDENCE_MISSING'),
            ({'reservation':'conductor'},'NODE_LOCKED'),
            ({'instance_uuid':str(uuid4())},'NODE_HAS_INSTANCE'),
            ({'allocation_uuid':str(uuid4())},'NODE_HAS_INSTANCE'),
            ({'console_enabled':True},'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE'),
            ({'protected':True},'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE'),
        ]:
            with self.subTest(changes=changes):
                self.api.node_data[self.node]={**baseline,**changes}
                view=self.call('force-remove-preview')['offlineRemoval']
                self.assertFalse(view['available'])
                self.assertEqual(view['reason'],reason)
                self.assertEqual(self.writes(),[])

    def test_network_rejection_reasons(self):
        self.api.port_data[self.physical]['address']='02:00:00:00:00:02'
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'PHYSICAL_PORT_SET_CHANGED')
        self.api.port_data[self.physical]['address']=self.profile['mac']
        self.api.vifs[self.node].append(str(uuid4()))
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'UNEXPECTED_VIFS')
        self.api.vifs[self.node].pop()
        self.api.network_port_data[self.fixed]['binding_host_id']='foreign'
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'PORT_ALREADY_BOUND')
        self.api.network_port_data[self.fixed]['binding_host_id']=None
        self.api.network_port_data[self.fixed]['project_id']='foreign'
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'VIF_IDENTITY_CHANGED')
        self.api.network_port_data.pop(self.fixed)
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],
                         'DANGLING_VIF_REQUIRES_OPERATOR_REPAIR')
        self.assertEqual(self.writes(),[])

    def test_plan_drift_and_missing_human_confirmation_never_write(self):
        request=self.request()
        result=self.call('force_remove',**request,authorized=False,exclusiveWindow=True)
        self.assertEqual(result['reason'],'AUTHORIZATION_REQUIRED')
        self.api.external_change(self.node,provision_state='deploy failed')
        result=self.execute(request)
        self.assertEqual(result['reason'],'LIVE_STATE_DRIFTED')
        self.assertEqual(self.writes(),[])

    def test_preview_propagates_node_identity_changed(self):
        self.api.external_change(self.node,name='synthetic-renamed')
        view=self.call('force-remove-preview')
        self.assertFalse(view['ok'])
        self.assertEqual(view['reason'],'NODE_IDENTITY_CHANGED')
        self.assertEqual(self.writes(),[])

    def test_readback_reports_recovered_node_and_partial_effects_without_writes(self):
        self.api.external_change(self.node,maintenance=False)
        self.api.inject('delete_network_port',kind='forbidden',status_code=403)
        request=self.request()
        update=self.api.update_network_port_description
        def recover_after_description(*args):
            update(*args)
            # An external power recovery also cleared this node's maintenance reason.
            self.api.external_change(self.node,fault=None,power_state='power on',maintenance=False,maintenance_reason=None)
        self.api.update_network_port_description=recover_after_description
        failed=self.execute(request)
        self.assertEqual((failed['jobStatus'],failed['reason']),('unknown','OFFLINE_EVIDENCE_MISSING'))
        self.assertNotIn('delete_node',self.writes())
        self.api.node_data[self.node].pop('fault')
        before=self.writes()
        receipt=self.call('force-remove-reconcile',**request)['result']
        self.assertTrue(receipt['nodePresent'])
        self.assertFalse(receipt['offlineEligible'])
        self.assertFalse(receipt['deleted'])
        self.assertEqual(receipt['partialEffects'],{
            'maintenanceSetByJob':True,'maintenanceActive':False,'vifDetached':True,
            'fixedPort':{'id':self.fixed,'status':'reserved',
                         'description':'reserved: former synthetic-offline force-removed 2026-12-03 job '+self.job},
            'leftoverPorts':[self.orphan]})
        self.assertEqual(self.writes(),before)

    def test_readback_reports_released_fixed_port(self):
        request=self.request(release_ip=True)
        self.api.inject('delete_node',timeout=True)
        self.assertEqual(self.execute(request)['jobStatus'],'unknown')
        writes=self.writes()
        result=self.call('force-remove-reconcile',**request)['result']
        self.assertTrue(result['offlineEligible'])
        self.assertEqual(result['partialEffects']['fixedPort'],{'id':self.fixed,'status':'released'})
        self.assertEqual(self.writes(),writes)

    def test_final_guard_stops_if_console_changes(self):
        request=self.request()
        update=self.api.update_network_port_description
        def change_console(*args):
            update(*args)
            self.api.external_change(self.node,console_enabled=True)
        self.api.update_network_port_description=change_console
        result=self.execute(request)
        self.assertEqual(result['reason'],'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE')
        self.assertEqual(result['jobStatus'],'unknown')
        self.assertNotIn('delete_node',self.writes())
        self.assertIn(self.node,self.api.node_data)
        self.api.update_network_port_description=update
        self.api.external_change(self.node,console_enabled=False)
        readback=self.call('force-remove-reconcile',**request)
        self.assertTrue(readback['result']['nodePresent'])
        self.assertFalse(readback['result']['deleted'])
        self.assertEqual(self.call('force-remove-preview')['offlineRemoval']['reason'],'IP_IN_USE_BY_PORT')
        previous_job=self.job
        self.job=str(uuid4())
        marker=self.api.network_port_data[self.fixed]['description']
        retry_port=dict(id=self.fixed,jobId=previous_job,jobDate=request['jobDate'],priorDescription=None)
        foreign={**retry_port,'id':str(uuid4())}
        self.assertEqual(self.call('force-remove-preview',retryPort=foreign)['offlineRemoval']['reason'],'IP_IN_USE_BY_PORT')
        retry=self.request(retryPort=retry_port,retryOf=previous_job)
        self.assertNotEqual(retry['snapshotDigest'],request['snapshotDigest'])
        self.assertEqual(retry['offlineSnapshot']['fixedIpPort']['reservationDescription'],marker)
        self.assertTrue(self.execute(retry)['ok'])
        self.assertEqual(self.writes().count('detach_vif_from_node'),1)
        self.assertEqual(self.writes().count('delete_node'),1)
        self.assertIn(self.job,self.api.network_port_data[self.fixed]['description'])

    def test_forbidden_orphan_does_not_block_removal(self):
        self.api.inject('delete_network_port',kind='forbidden',status_code=403)
        result=self.execute(self.request())
        self.assertTrue(result['ok'],result)
        self.assertIn(self.orphan,self.api.network_port_data)
        self.assertEqual(result['result']['leftoverPorts'],[self.orphan])
        self.assertNotIn(self.node,self.api.node_data)

    def check_unknown_delete(self, applied):
        request=self.request(release_ip=applied)
        self.api.inject('delete_node',timeout=True,after=applied)
        result=self.execute(request)
        self.assertEqual(result['jobStatus'],'unknown')
        writes=self.writes()
        checked=self.call('force-remove-reconcile',**request)
        self.assertEqual(checked['result']['deleted'],applied)
        self.assertEqual(checked['result']['differences'],
                         [] if applied else [{'code':'NODE_DELETE_NOT_CONFIRMED','id':self.node}])
        self.assertEqual(self.writes(),writes)

    def test_unknown_delete_still_present_remains_unknown(self):
        self.check_unknown_delete(False)

    def test_unknown_delete_applied_can_complete_by_readback(self):
        self.check_unknown_delete(True)

    def test_unknown_keeps_fence_when_node_gone_but_port_differs(self):
        request=self.request()
        self.api.inject('delete_node',timeout=True,after=True)
        self.assertEqual(self.execute(request)['jobStatus'],'unknown')
        self.api.network_port_data[self.fixed]['description']='not reserved'
        writes=self.writes()
        checked=self.call('force-remove-reconcile',**request)
        self.assertFalse(checked['result']['deleted'])
        self.assertFalse(checked['result']['nodePresent'])
        self.assertEqual(checked['result']['differences'],[{'code':'PORT_RESERVATION_NOT_CONFIRMED','id':self.fixed}])
        self.assertEqual(self.writes(),writes)
