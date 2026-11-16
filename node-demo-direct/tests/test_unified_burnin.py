"""Unified burn-in orchestration against an entirely synthetic Ironic/Neutron."""
import hashlib
import json
import unittest
from unittest.mock import patch
import uuid

import test_burnin_remote as fixtures
from openstack_api import ApiFailure
from worker import dispatch_request


class UnifiedBurninTest(unittest.TestCase):
    def rig(self, origin):
        req, api, engine, source, events, invoke, _ = fixtures.BurninRemoteTests.rig(self)
        p=req['profile'];node=p['nodeUuid']
        p.update(kernel='synthetic-kernel',ramdisk='synthetic-ramdisk',registeredNode=True,inventoryOnly=True,
                 bmcAddress='https://synthetic.invalid',redfishSystemId='/redfish/v1/Systems/Synthetic')
        api.port_data[next(iter(api.port_data))]['address']=p['mac']
        api.external_change(node,provision_state=origin,boot_interface='ipxe',disable_power_off=origin=='active',
                            target_provision_state=None,target_power_state=None,maintenance=False,reservation=None,
                            raid_interface='agent',raid_config={},target_raid_config={},last_error=None,
                            driver_info={'redfish_address':p['bmcAddress'],'redfish_system_id':p['redfishSystemId']})
        if origin=='active':
            api.retain_vifs_on_undeploy=True
            api.external_change(node,automated_clean=True,power_state='power on',instance_uuid=str(uuid.uuid4()),
                                instance_info={'image_source':'synthetic-image','configdrive':'SYN_CONFIGDRIVE'})
        elif origin=='manageable':
            api.vifs[node]=[]
            api.network_port_data.clear()
            api.network_data[p['network']]={'id':p['network'],'project_id':p['project'],
                'port_security_enabled':False,'provider:network_type':'flat','provider:physical_network':'physnet1'}
            api.external_change(node,automated_clean=True)
            create_port=api.create_network_port
            api.create_network_port=lambda **attrs:create_port(device_id='',binding_host_id=None,**attrs)
        observed=invoke({'profile':p,'action':'snapshot'})
        self.assertTrue(observed['ok'],observed)
        expected=observed['snapshot']
        run_id=req['reportUpload']['runs']['burnin']['runId']
        req.update(origin=origin,burninRunId=run_id,expected=expected)
        if origin=='active':
            result=invoke({'profile':p,'action':'hold_capture','expected':expected})
            self.assertTrue(result['ok'],result)
            req.update(holdBackup=result['backup'],holdId=req['jobId'])
        return req,api,engine,source,events,invoke

    def finish(self, start, invoke, **updates):
        p=start['profile']
        request={**start,'action':'burnin_finish','jobId':str(uuid.uuid4()),'burninSourceJobId':start['jobId'],
                 'expected':invoke({'profile':p,'action':'snapshot'})['snapshot'],**updates}
        request.pop('reportUpload',None)
        return request

    @staticmethod
    def writes(api):
        return [call for call in api.calls if call['write']]

    def test_active_roundtrip_exact_writes_and_power_choice(self):
        for power in [True,False,None]:
            with self.subTest(power=power):
                req,api,engine,_,_,invoke=self.rig('active')
                node=req['profile']['nodeUuid'];vif=api.vifs[node][0]
                started=invoke(req);self.assertTrue(started['ok'],started)
                self.assertFalse(started['result']['burnin']['finished'])
                self.assertEqual(api.get_node(node)['deploy_interface'],'ramdisk')
                self.assertNotIn('holdBackup',engine.get_job_request(req['jobId']))
                options={'powerOnAfter':power} if power is not None else {}
                finished=invoke(self.finish(req,invoke,**options));self.assertTrue(finished['ok'],finished)
                n=api.get_node(node)
                self.assertEqual(n['provision_state'],'active')
                self.assertEqual(n['power_state'],'power off' if power is False else 'power on')
                self.assertTrue(n['disable_power_off'])
                self.assertEqual(n['instance_info'],{'image_source':'synthetic-image'})
                self.assertEqual(api.vifs[node],[vif])
                operations=self.writes(api)
                self.assertEqual([c['args'][1] for c in operations if c['op']=='set_node_provision_state'],
                                 ['deleted','active','deleted','manage','adopt'])
                self.assertEqual([c['op'] for c in operations],['patch_node','set_node_power_state',
                    'set_node_provision_state','patch_node','set_node_provision_state','set_node_provision_state',
                    'patch_node','set_node_provision_state','patch_node','set_node_provision_state','patch_node']
                    +([] if power is False else ['set_node_power_state']))

    def test_manageable_prepares_network_and_returns_without_removing_port(self):
        req,api,_,_,_,invoke=self.rig('manageable')
        node=req['profile']['nodeUuid']
        started=invoke(req);self.assertTrue(started['ok'],started)
        vif=api.vifs[node][0]
        finished=invoke(self.finish(req,invoke));self.assertTrue(finished['ok'],finished)
        self.assertEqual(api.get_node(node)['provision_state'],'manageable')
        self.assertEqual(api.get_node(node)['power_state'],'power off')
        self.assertEqual(api.vifs[node],[vif])
        self.assertIn(vif,api.network_port_data)
        self.assertEqual([c['args'][1] for c in self.writes(api) if c['op']=='set_node_provision_state'],
                         ['provide','active','deleted','manage'])
        self.assertEqual(len([c for c in api.calls if c['op']=='create_network_port']),1)
        self.assertNotIn('detach_vif_from_node',[c['op'] for c in self.writes(api)])
        self.assertNotIn('delete_network_port',[c['op'] for c in self.writes(api)])

    def test_explicit_retry_of_adopt_does_not_repeat_cleanup_and_rejects_foreign_digest(self):
        req,api,_,_,_,invoke=self.rig('active')
        node=req['profile']['nodeUuid']
        self.assertTrue(invoke(req)['ok'])
        api.adopt_failures.add(node)
        finish=self.finish(req,invoke)
        result=invoke(finish)
        self.assertEqual(result['reason'],'CUSTOMER_HOLD_ADOPT_FAILED')
        self.assertTrue(result['cleanupDone'])
        retry=self.finish(req,invoke,restoreOnly=True,previousJobId=finish['jobId'])
        wrong=json.loads(req['holdBackup']['payload'])
        wrong['saved_at']='different-generation'
        text=json.dumps(wrong)
        count=len(self.writes(api))
        bad=invoke({**retry,'jobId':str(uuid.uuid4()),'holdBackup':{'payload':text,'sha256':hashlib.sha256(text.encode()).hexdigest()}})
        self.assertFalse(bad['ok'])
        self.assertEqual(len(self.writes(api)),count)
        self.assertTrue(invoke(retry)['ok'])
        self.assertEqual([c['args'][1] for c in self.writes(api)[count:] if c['op']=='set_node_provision_state'],['adopt'])

    def test_failure_after_original_shutdown_before_ramdisk_can_restore(self):
        req,api,_,_,_,invoke=self.rig('active')
        api.image_data[req['burninImage']['kernelImageId']]['status']='killed'
        failed=invoke(req)
        self.assertEqual(failed['reason'],'BURNIN_IMAGE_MISMATCH')
        self.assertTrue(failed['writesStarted'])
        self.assertTrue(invoke(self.finish(req,invoke))['ok'])
        self.assertEqual([c['args'][1] for c in self.writes(api) if c['op']=='set_node_provision_state'],
                         ['deleted','manage','adopt'])

    def test_rejected_ramdisk_boot_can_restore_from_available(self):
        req,api,_,_,_,invoke=self.rig('active')
        node=req['profile']['nodeUuid']
        provision=api.set_node_provision_state
        def reject_deploy(node_id,target,**attrs):
            if target=='active':
                raise ApiFailure('conflict','set_node_provision_state',write=True,outcome='rejected')
            return provision(node_id,target,**attrs)
        with patch.object(api,'set_node_provision_state',side_effect=reject_deploy):
            failed=invoke(req)
        self.assertFalse(failed['ok'])
        self.assertTrue(failed['writesStarted'])
        self.assertEqual(api.get_node(node)['provision_state'],'available')
        self.assertEqual(api.get_node(node)['deploy_interface'],'ramdisk')
        result=invoke(self.finish(req,invoke))
        self.assertTrue(result['ok'],result)
        self.assertEqual(api.get_node(node)['instance_info'],{'image_source':'synthetic-image'})

    def test_resume_at_each_composite_phase_boundary(self):
        cases=[
            ('active',True,'hold-disable-cleaning'),('active',True,'hold-soft-power-off'),
            ('active',True,'hold-undeploy'),('active',True,'burnin-configure'),('active',True,'burnin-deploy'),
            ('active',True,'burnin-report'),('active',False,'burnin-undeploy'),
            ('active',False,'burnin-restore'),('active',False,'hold-manage'),('active',False,'hold-adopt'),
            ('active',False,'hold-restore-instance-info'),('active',False,'hold-restore-power-policy'),
            ('active',False,'hold-power-on'),('manageable',True,'burnin-network-clean-policy'),
            ('manageable',True,'burnin-network-port'),('manageable',True,'burnin-network-attach'),
            ('manageable',True,'burnin-network-provide'),('manageable',False,'burnin-network-return-manageable'),
        ]
        for origin,start,step_name in cases:
            with self.subTest(origin=origin,start=start,step=step_name):
                req,api,engine,source,events,invoke=self.rig(origin)
                if start:
                    interrupted=req
                else:
                    result=invoke(req);self.assertTrue(result['ok'],result)
                    interrupted=self.finish(req,invoke)
                original_step=engine.step
                def crash(job,name,**kwargs):
                    result=original_step(job,name,**kwargs)
                    if name==step_name and result['outcome']=='done':
                        raise fixtures.Crash()
                    return result
                with patch.object(engine,'step',side_effect=crash):
                    with self.assertRaises(fixtures.Crash):invoke(interrupted)
                before=len(self.writes(api))
                old=list(self.writes(api))
                resume={'action':'resume-job','jobId':interrupted['jobId']}
                if origin=='active':resume['holdBackup']=req['holdBackup']
                if start:
                    next_run=str(uuid.uuid4())
                    resume['reportUpload']={'endpoint':'http://reports.invalid','runs':{'burnin':{
                        'runId':next_run,'tokens':{'burnin':'e'*64}}}}
                    if step_name.startswith('hold-') or step_name.startswith('burnin-network-'):
                        source.report['run_id']=next_run
                resumed=dispatch_request(resume,api=api,engine=engine,emit=events.append,report_source=source)
                self.assertTrue(resumed['ok'],resumed)
                for write in self.writes(api)[before:]:
                    self.assertNotIn(write,old)
                self.assertEqual(api.get_node(req['profile']['nodeUuid'])['provision_state'],
                                 'active' if start or origin=='active' else 'manageable')

    def test_active_roundtrip_reattaches_vif_when_undeploy_detaches_it(self):
        req,api,engine,_,_,invoke=self.rig('active')
        node=req['profile']['nodeUuid'];vif=api.vifs[node][0]
        api.retain_vifs_on_undeploy=False
        started=invoke(req)
        self.assertTrue(started['ok'],started)
        self.assertEqual(api.vifs[node],[vif])
        self.assertEqual(api.get_node(node)['deploy_interface'],'ramdisk')
        finished=invoke(self.finish(req,invoke))
        self.assertTrue(finished['ok'],finished)
        n=api.get_node(node)
        self.assertEqual(n['provision_state'],'active')
        self.assertEqual(n['power_state'],'power on')
        self.assertTrue(n['disable_power_off'])
        self.assertEqual(api.vifs[node],[vif])
        self.assertEqual([c['op'] for c in self.writes(api) if c['op']=='attach_vif_to_node'],['attach_vif_to_node','attach_vif_to_node'])

    def test_interrupted_hold_start_before_origin_ready_can_finish_and_restore(self):
        # 1) Interrupted after hold-undeploy detached VIF (before burnin-origin-ready.json).
        req,api,engine,_,_,invoke=self.rig('active')
        node=req['profile']['nodeUuid'];vif=api.vifs[node][0]
        api.retain_vifs_on_undeploy=False
        api.inject('attach_vif_to_node',outcome='rejected')
        failed=invoke(req)
        self.assertFalse(failed['ok'])
        self.assertEqual(api.get_node(node)['provision_state'],'available')
        self.assertEqual(api.vifs[node],[])
        self.assertIsNone(engine.get_receipt(req['jobId'],'burnin-origin-ready.json'))
        finished=invoke(self.finish(req,invoke))
        self.assertTrue(finished['ok'],finished)
        n=api.get_node(node)
        self.assertEqual(n['provision_state'],'active')
        self.assertEqual(n['power_state'],'power on')
        self.assertTrue(n['disable_power_off'])
        self.assertEqual(api.vifs[node],[vif])
        # 2) Interrupted while still active (e.g. soft power-off failed without hard fallback).
        req2,api2,engine2,_,_,invoke2=self.rig('active')
        node2=req2['profile']['nodeUuid']
        api2.inject('set_node_power_state',outcome='rejected')
        failed2=invoke2(req2)
        self.assertFalse(failed2['ok'])
        self.assertEqual(api2.get_node(node2)['provision_state'],'active')
        self.assertIs(api2.get_node(node2)['disable_power_off'],False)
        finished2=invoke2(self.finish(req2,invoke2))
        self.assertTrue(finished2['ok'],finished2)
        n2=api2.get_node(node2)
        self.assertEqual(n2['provision_state'],'active')
        self.assertEqual(n2['power_state'],'power on')
        self.assertTrue(n2['disable_power_off'])
