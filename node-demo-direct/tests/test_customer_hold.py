"""Customer hold worker and receipt tests with in-memory Ironic only."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from fake_openstack import FakeOpenStack
from jobengine import JobEngine
from openstack_api import OpenStackApi, ApiFailure
from remote import run
from worker import dispatch_request


class Crash(BaseException):
    pass


class CustomerHoldTest(unittest.TestCase):
    def rig(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        clock = [0]
        engine = JobEngine(folder / 'jobs.sqlite',time_fn=lambda:clock[0],
                           sleep_fn=lambda seconds:clock.__setitem__(0,clock[0]+seconds))
        self.addCleanup(engine.close)
        node = str(uuid.uuid4())
        vif = str(uuid.uuid4())
        p = dict(nodeUuid=node, nodeName='synthetic-node', registeredNode=True, inventoryOnly=True,
                 kernel='synthetic-kernel', ramdisk='synthetic-ramdisk', mac='02:00:00:00:00:01',
                 bmcAddress='https://synthetic.invalid', redfishSystemId='/redfish/v1/Systems/Synthetic')
        info = {'image_source':str(uuid.uuid4()),'root_device':{'wwn':'synthetic-wwn'},
                'image_checksum':'synthetic-image-checksum','configdrive':'SYN_CONFIGDRIVE_SECRET'}
        api = FakeOpenStack(nodes=[dict(uuid=node,name=p['nodeName'],provision_state='active',
            power_state='power on',automated_clean=True,disable_power_off=True,instance_info=info,
            target_provision_state=None,target_power_state=None,maintenance=False,last_error=None,reservation=None,
            raid_interface='agent',raid_config={},allocation_uuid=None,
            instance_uuid=str(uuid.uuid4()),deploy_interface='direct',boot_interface='ipxe',
            driver_info={'redfish_address':p['bmcAddress'],'redfish_system_id':p['redfishSystemId']},
            target_raid_config={'logical_disks':[{'raid_level':'1','size_gb':'MAX'}]})],
            ports=[dict(id=str(uuid.uuid4()),node_id=node,address=p['mac'])],retain_vifs_on_undeploy=True)
        api.vifs[node] = [vif]
        events = []
        invoke = lambda **req: run({'profile':p,**req},api=api,engine=engine,emit=events.append)
        observed = invoke(action='snapshot')
        self.assertTrue(observed['ok'],observed)
        expected = observed['snapshot']
        captured = invoke(action='hold_capture',expected=expected)
        self.assertTrue(captured['ok'],captured)
        backup = captured['backup']
        request = dict(action='hold_start',jobId=str(uuid.uuid4()),expected=expected,holdBackup=backup,
                       authorized=True,exclusiveWindow=True)
        return api, engine, invoke, node, vif, info, request, events

    @staticmethod
    def writes(api):
        return [(call['op'], call['args'][1]) for call in api.calls if call['write']]

    def restore_request(self, invoke, start, **options):
        return {**start,'action':'hold_restore','jobId':str(uuid.uuid4()),
                'expected':invoke(action='snapshot')['snapshot'],**options}

    def test_backup_and_exact_round_trip(self):
        for power_after in (False, True, None):
            with self.subTest(power_after=power_after):
                api,engine,invoke,node,vif,info,start,events = self.rig()
                sealed = start['holdBackup']
                backup = json.loads(sealed['payload'])
                self.assertEqual(sealed['sha256'],hashlib.sha256(sealed['payload'].encode()).hexdigest())
                self.assertEqual(backup['configdrive_sha256'],hashlib.sha256(info['configdrive'].encode()).hexdigest())
                self.assertNotIn(info['configdrive'],sealed['payload'])
                self.assertEqual(backup['instance_info'],{k:v for k,v in info.items() if k!='configdrive'})
                self.assertEqual(backup['vif_id'],vif)
                self.assertEqual(backup['provision_state'],'active')
                self.assertEqual(backup['power_state'],'power on')
                self.assertEqual(backup['boot_interface'],'ipxe')
                self.assertEqual(backup['deploy_interface'],'direct')
                self.assertTrue(backup['disable_power_off'])
                self.assertTrue(backup['saved_at'])
                self.assertEqual(backup['instance_uuid'],api.node_data[node]['instance_uuid'])
                self.assertEqual(self.writes(api),[])
                started = invoke(**start)
                self.assertTrue(started['ok'],started)
                self.assertEqual(started['result']['snapshot']['node']['provision_state'],'available')
                self.assertEqual(api.vifs[node],[vif])
                self.assertEqual(self.writes(api),[
                    ('patch_node',[{'op':'add','path':'/automated_clean','value':False},{'op':'add','path':'/disable_power_off','value':False}]),
                    ('set_node_power_state','soft power off'),('set_node_provision_state','deleted')])
                self.assertNotIn('holdBackup',engine.get_job_request(start['jobId']))
                api.calls.clear()
                restore = self.restore_request(invoke,start,**({'powerOnAfter':power_after} if power_after is not None else {}))
                result = invoke(**restore)
                self.assertTrue(result['ok'],result)
                expected = [('set_node_provision_state','manage'),
                    ('patch_node',[{'op':'add','path':'/instance_info','value':backup['instance_info']}]),
                    ('set_node_provision_state','adopt'),
                    ('patch_node',[{'op':'add','path':'/disable_power_off','value':True}])]
                if power_after is not False: expected.append(('set_node_power_state','power on'))
                self.assertEqual(self.writes(api),expected)
                self.assertEqual(api.vifs[node],[vif])
                self.assertEqual(api.node_data[node]['target_raid_config'],backup['target_raid_config'])
                self.assertNotIn(info['configdrive'],json.dumps(events)+json.dumps(result))

    def test_failed_adopt_can_retry_directly_or_from_manageable(self):
        for managed in (False,True):
            with self.subTest(managed=managed):
                api,_,invoke,node,_,_,start,_ = self.rig()
                self.assertTrue(invoke(**start)['ok'])
                restore = self.restore_request(invoke,start)
                api.adopt_failures.add(node)
                failed = invoke(**restore)
                self.assertEqual(failed['jobStatus'],'failed',failed)
                self.assertEqual(api.node_data[node]['provision_state'],'adopt failed')
                if managed: api.external_change(node,provision_state='manageable',target_provision_state=None,instance_info={})
                api.calls.clear()
                retry = self.restore_request(invoke,start,retryOf=restore['jobId'])
                self.assertTrue(invoke(**retry)['ok'])
                self.assertEqual([value for op,value in self.writes(api) if op=='set_node_provision_state'],['adopt'])

    def test_tamper_and_vif_drift_refuse_before_write(self):
        for mutation in ('hash','vif','unexpected-instance-info'):
            with self.subTest(mutation=mutation):
                api,_,invoke,node,_,_,start,_ = self.rig()
                self.assertTrue(invoke(**start)['ok'])
                if mutation=='vif': api.vifs[node]=[str(uuid.uuid4())]
                if mutation=='unexpected-instance-info': api.external_change(node,instance_info={'image_source':'other'})
                restore = self.restore_request(invoke,start)
                if mutation=='hash': restore['holdBackup']={**restore['holdBackup'],'payload':restore['holdBackup']['payload']+' '}
                api.calls.clear()
                self.assertFalse(invoke(**restore)['ok'])
                self.assertEqual(self.writes(api),[])

    def test_worker_resumes_at_each_submitted_write_without_repeating_it(self):
        steps = {
            'hold_start': ['hold-disable-cleaning','hold-soft-power-off','hold-undeploy'],
            'hold_restore': ['hold-manage','hold-restore-instance-info','hold-adopt','hold-restore-power-policy','hold-power-on'],
        }
        for action, names in steps.items():
            for name in names:
                with self.subTest(step=name):
                    api,engine,invoke,_,_,_,start,_ = self.rig()
                    request = start
                    if action=='hold_restore':
                        self.assertTrue(invoke(**start)['ok'])
                        request = self.restore_request(invoke,start)
                    api.calls.clear()
                    original = engine.step
                    def interrupt(job,step_name,**kwargs):
                        if step_name==name:
                            def crash():
                                raise Crash()
                            kwargs['read']=crash
                        return original(job,step_name,**kwargs)
                    with patch.object(engine,'step',side_effect=interrupt):
                        with self.assertRaises(Crash): invoke(**request)
                    self.assertEqual(engine.resume(request['jobId'])[-1]['phase'],'await')
                    clock = [0]
                    reopened = JobEngine(engine.db_path,time_fn=lambda:clock[0],
                                         sleep_fn=lambda seconds:clock.__setitem__(0,clock[0]+seconds))
                    try:
                        result = dispatch_request(dict(action='resume-job',jobId=request['jobId'],
                            holdBackup=request['holdBackup']),api=api,engine=reopened)
                    finally:
                        reopened.close()
                    self.assertTrue(result['ok'],result)
                    self.assertEqual(len(self.writes(api)),len(names))
                    self.assertEqual([row['name'] for row in engine.resume(request['jobId'])],names)

    def test_interrupted_submit_quarantines_without_replay(self):
        api,engine,invoke,_,_,_,request,_ = self.rig()
        original = api.patch_node
        def crash(*args,**kwargs):
            original(*args,**kwargs)
            raise Crash()
        with patch.object(api,'patch_node',side_effect=crash):
            with self.assertRaises(Crash): invoke(**request)
        before = self.writes(api)
        result = dispatch_request(dict(action='resume-job',jobId=request['jobId'],holdBackup=request['holdBackup']),
                                  api=api,engine=engine)
        self.assertEqual(result['jobStatus'],'unknown',result)
        self.assertTrue(result['quarantine'])
        self.assertEqual(self.writes(api),before)

    def test_force_off_only_for_explicit_fallback_and_known_soft_rejection(self):
        for fallback, uncertain in [(False,False),(True,False),(True,True)]:
            with self.subTest(fallback=fallback,uncertain=uncertain):
                api,_,invoke,_,_,_,request,_ = self.rig()
                api.inject('set_node_power_state',outcome='unknown' if uncertain else 'rejected')
                result = invoke(**request,forceOffFallback=fallback)
                expected = ['soft power off','power off'] if fallback and not uncertain else ['soft power off']
                self.assertEqual([value for op,value in self.writes(api) if op=='set_node_power_state'],expected)
                self.assertEqual(result['ok'],fallback and not uncertain)

    def test_adopt_api_uses_fixed_provision_put_and_rejects_deploy_options(self):
        api = OpenStackApi(lambda *_: None)
        with patch.object(api,'_rest') as put:
            api.set_node_provision_state('synthetic','adopt')
            put.assert_called_once_with('set_node_provision_state','put','/nodes/synthetic/states/provision',body={'target':'adopt'})
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state('synthetic','adopt',config_drive={})
