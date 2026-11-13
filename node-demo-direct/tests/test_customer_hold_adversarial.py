"""T69 checks provider mutations against synthetic Ironic and temporary receipts."""
import hashlib
import json
import unittest
import uuid
from unittest.mock import patch

import test_customer_hold as base
from jobengine import JobEngine
from onboarding_remote import no_existing_identity, RegistrationError
import remote
from worker import dispatch_request


class Interrupted(BaseException):
    pass


class CustomerHoldAdversarial(unittest.TestCase):
    def rig(self):
        return base.CustomerHoldTest.rig(self)

    def restore_request(self, invoke, start, **options):
        return base.CustomerHoldTest.restore_request(self, invoke, start, **options)

    @staticmethod
    def writes(api):
        return base.CustomerHoldTest.writes(api)

    @staticmethod
    def seal(data):
        payload=json.dumps(data,sort_keys=True,separators=(',',':'),ensure_ascii=True)
        return {'payload':payload,'sha256':hashlib.sha256(payload.encode()).hexdigest()}

    def assert_no_destructive_calls(self, api):
        allowed={'patch_node','set_node_power_state','set_node_provision_state'}
        for op,value in self.writes(api):
            self.assertIn(op,allowed)
            if op=='set_node_provision_state':
                self.assertIn(value,('deleted','manage','adopt'))
            if op=='patch_node':
                self.assertTrue({p['path'] for p in value} <= {'/automated_clean','/disable_power_off','/instance_info'})

    def test_resume_after_terminal_receipt_does_not_replay_any_write(self):
        api,engine,invoke,_,_,info,start,events=self.rig()
        for req in (start,None):
            req=req or self.restore_request(invoke,start)
            result=invoke(**req)
            self.assertTrue(result['ok'],result)
            prior=self.writes(api)
            replay=dispatch_request(dict(action='resume-job',jobId=req['jobId'],holdBackup=req['holdBackup']),
                                    api=api,engine=engine)
            self.assertTrue(replay['ok'],replay)
            self.assertEqual(self.writes(api),prior)
            self.assert_no_destructive_calls(api)
        self.assertNotIn(info['configdrive'],json.dumps(events)+json.dumps(engine.get_job_request(start['jobId'])))

    def test_resume_after_unconfirmed_undeploy_does_not_resubmit_or_begin_other_steps(self):
        api,engine,invoke,node,_,_,start,_=self.rig()
        real=api.set_node_provision_state
        def interrupted(node_id,target,**kw):
            real(node_id,target,**kw)
            raise Interrupted()
        with patch.object(api,'set_node_provision_state',side_effect=interrupted):
            with self.assertRaises(Interrupted):invoke(**start)
        self.assertEqual(api.node_data[node]['provision_state'],'available')
        prior=self.writes(api)
        # Reopening models a replacement process with no in-memory step state.
        reopened=JobEngine(engine.db_path)
        try:
            result=dispatch_request(dict(action='resume-job',jobId=start['jobId'],holdBackup=start['holdBackup']),
                                    api=api,engine=reopened)
        finally:
            reopened.close()
        self.assertEqual(result['jobStatus'],'unknown',result)
        self.assertEqual(self.writes(api),prior)
        self.assert_no_destructive_calls(api)

    def test_vif_loss_caused_by_undeploy_stops_without_network_repair_or_more_writes(self):
        api,_,invoke,node,_,_,start,_=self.rig()
        api.retain_vifs_on_undeploy=False
        result=invoke(**start)
        self.assertFalse(result['ok'],result)
        self.assertEqual(api.vifs[node],[])
        self.assertEqual(self.writes(api)[-1],('set_node_provision_state','deleted'))
        self.assert_no_destructive_calls(api)

    def test_valid_whole_hash_does_not_override_live_configdrive_hash_or_original_instance_info(self):
        for field in ('configdrive','extra-key','missing-key'):
            with self.subTest(field=field):
                api,_,invoke,_,_,_,start,_=self.rig()
                data=json.loads(start['holdBackup']['payload'])
                if field=='configdrive':
                    data['configdrive_sha256']='0'*64
                elif field=='extra-key':
                    data['instance_info']['synthetic_extra']=True
                else:
                    del data['instance_info']['image_checksum']
                result=invoke(**{**start,'holdBackup':self.seal(data)})
                self.assertEqual(result['reason'],'CUSTOMER_HOLD_SOURCE_CHANGED',result)
                self.assertEqual(self.writes(api),[])

    def test_adopt_is_refused_after_instance_info_patch_reads_back_with_extra_or_missing_field(self):
        for field in ('extra','missing'):
            with self.subTest(field=field):
                api,_,invoke,node,_,_,start,_=self.rig()
                self.assertTrue(invoke(**start)['ok'])
                restore=self.restore_request(invoke,start)
                api.calls.clear()
                real=api.patch_node
                def altered(node_id,ops,**kw):
                    result=real(node_id,ops,**kw)
                    if any(op['path']=='/instance_info' for op in ops):
                        info=api.node_data[node]['instance_info']
                        if field=='extra':info['unexpected']='synthetic'
                        else:info.pop('image_checksum')
                    return result
                with patch.object(api,'patch_node',side_effect=altered):
                    result=invoke(**restore)
                self.assertFalse(result['ok'],result)
                self.assertEqual([value for op,value in self.writes(api) if op=='set_node_provision_state'],['manage'])
                self.assert_no_destructive_calls(api)

    def test_adopt_retry_rejects_altered_backup_in_manageable_and_adopt_failed(self):
        for state in ('manageable','adopt failed'):
            with self.subTest(state=state):
                api,_,invoke,node,_,_,start,_=self.rig()
                self.assertTrue(invoke(**start)['ok'])
                restore=self.restore_request(invoke,start)
                api.adopt_failures.add(node)
                self.assertEqual(invoke(**restore)['jobStatus'],'failed')
                if state=='manageable':
                    api.external_change(node,provision_state=state,target_provision_state=None,instance_info={})
                data=json.loads(start['holdBackup']['payload'])
                data['instance_info']['image_checksum']='replaced-synthetic'
                candidate=self.restore_request(invoke,start,retryOf=restore['jobId'],holdBackup=self.seal(data))
                api.calls.clear()
                self.assertFalse(invoke(**candidate)['ok'])
                self.assertEqual(self.writes(api),[])

    def test_restore_refuses_unknown_instance_info_on_available_even_when_other_fields_match(self):
        api,_,invoke,node,_,_,start,_=self.rig()
        self.assertTrue(invoke(**start)['ok'])
        api.external_change(node,instance_info={'root_device':{'wwn':'other-synthetic'}})
        restore=self.restore_request(invoke,start)
        api.calls.clear()
        result=invoke(**restore)
        self.assertFalse(result['ok'],result)
        self.assertEqual(self.writes(api),[])

    def test_retry_source_does_not_make_other_provision_states_eligible(self):
        for state in ('active','deploy failed','clean failed','enroll'):
            with self.subTest(state=state):
                api,_,invoke,node,_,_,start,_=self.rig()
                self.assertTrue(invoke(**start)['ok'])
                restore=self.restore_request(invoke,start)
                api.adopt_failures.add(node)
                self.assertEqual(invoke(**restore)['jobStatus'],'failed')
                api.external_change(node,provision_state=state,target_provision_state=None)
                retry=self.restore_request(invoke,start,retryOf=restore['jobId'])
                api.calls.clear()
                self.assertFalse(invoke(**retry)['ok'])
                self.assertEqual(self.writes(api),[])

    def test_same_bmc_alias_cannot_register_a_second_node(self):
        api,_,_,node,_,_,_,_=self.rig()
        api.node_data[node]['driver_info']['redfish_address']='https://192.168.255.250'
        identity=dict(nodeUuid=str(uuid.uuid4()),nodeName='synthetic-alias',mac='02:00:00:00:00:99',
                      bmcAddress='https://192.168.255.250:8443')
        with self.assertRaisesRegex(RegistrationError,'BMC_ADDRESS_CONFLICT'):
            no_existing_identity(api,identity)
        self.assertEqual(self.writes(api),[])

    def test_restore_power_uses_original_policy_and_explicit_no_power_option(self):
        for original_policy in (False,True):
            for power_option in ({},{'powerOnAfter':False}):
                with self.subTest(original_policy=original_policy,power_option=power_option):
                    api,_,invoke,node,_,_,start,_=self.rig()
                    api.external_change(node,disable_power_off=original_policy)
                    start['expected']=invoke(action='snapshot')['snapshot']
                    start['holdBackup']=invoke(action='hold_capture',expected=start['expected'])['backup']
                    self.assertTrue(invoke(**start)['ok'])
                    api.calls.clear()
                    result=invoke(**self.restore_request(invoke,start,**power_option))
                    self.assertTrue(result['ok'],result)
                    final=result['result']['snapshot']['node']
                    self.assertIs(final['disable_power_off'],original_policy)
                    self.assertEqual(final['power_state'],'power on' if not power_option else 'power off')
                    self.assertEqual([v for op,v in self.writes(api) if op=='set_node_power_state'],
                                     ['power on'] if not power_option else [])
                    self.assert_no_destructive_calls(api)

    def test_force_off_never_sent_after_uncertain_soft_shutdown_even_with_opt_in(self):
        api,_,invoke,_,_,_,start,_=self.rig()
        api.inject('set_node_power_state',outcome='unknown',after=True)
        result=invoke(**start,forceOffFallback=True)
        self.assertEqual(result['jobStatus'],'unknown',result)
        self.assertEqual([v for op,v in self.writes(api) if op=='set_node_power_state'],['soft power off'])
        self.assertFalse(any(op=='set_node_provision_state' for op,_ in self.writes(api)))

    def test_hard_off_follows_a_proven_soft_rejection_only_with_boolean_opt_in(self):
        for fallback in (False,'true',True):
            with self.subTest(fallback=fallback):
                api,_,invoke,_,_,_,start,_=self.rig()
                api.inject('set_node_power_state',outcome='rejected')
                result=invoke(**start,forceOffFallback=fallback)
                expected=['soft power off','power off'] if fallback is True else ['soft power off']
                self.assertEqual([v for op,v in self.writes(api) if op=='set_node_power_state'],expected)
                self.assertEqual(result['ok'],fallback is True)

    def test_final_restore_snapshot_must_still_prove_original_power_policy(self):
        api,_,invoke,node,_,_,start,_=self.rig()
        self.assertTrue(invoke(**start)['ok'])
        restore=self.restore_request(invoke,start,powerOnAfter=False)
        original=remote.snapshot
        def drift(p):
            if api.node_data[node]['provision_state']=='active':
                api.external_change(node,disable_power_off=False)
            return original(p)
        with patch.object(remote,'snapshot',side_effect=drift):
            result=invoke(**restore)
        self.assertFalse(api.node_data[node]['disable_power_off'])
        self.assertFalse(result['ok'],result)

    def test_final_start_snapshot_must_still_prove_automated_clean_disabled(self):
        api,_,invoke,node,_,_,start,_=self.rig()
        original=remote.snapshot
        def drift(p):
            if api.node_data[node]['provision_state']=='available':
                api.external_change(node,automated_clean=True)
            return original(p)
        with patch.object(remote,'snapshot',side_effect=drift):
            result=invoke(**start)
        self.assertTrue(api.node_data[node]['automated_clean'])
        self.assertFalse(result['ok'],result)

    def test_final_snapshot_refuses_drift_across_both_workflows(self):
        changes = {
            'boot_interface':'redfish-virtual-media','deploy_interface':'ramdisk','maintenance':True,
            'reservation':'synthetic-owner','target_provision_state':'manageable','target_power_state':'power off',
            'instanceInfoHash':'0'*64,'uuid':'synthetic-other','name':'synthetic-other',
            'provision_state':'error','power_state':'unknown','vifs':[],
        }
        for action in ('hold_start','hold_restore'):
            for key,value in changes.items():
                with self.subTest(action=action,field=key):
                    api,_,invoke,node,_,_,start,_=self.rig()
                    req=start
                    if action=='hold_restore':
                        self.assertTrue(invoke(**start)['ok'])
                        req=self.restore_request(invoke,start,powerOnAfter=False)
                    original=remote.snapshot
                    final_state='available' if action=='hold_start' else 'active'
                    def drift(p):
                        snap=original(p)
                        if api.node_data[node]['provision_state']==final_state:
                            target=snap if key=='vifs' else snap['node']
                            target[key]=value
                        return snap
                    with patch.object(remote,'snapshot',side_effect=drift):
                        result=invoke(**req)
                    self.assertFalse(result['ok'],result)
                    self.assertEqual(result['reason'],'CUSTOMER_HOLD_FINAL_DRIFT',result)
                    self.assert_no_destructive_calls(api)

    def test_worker_rejects_prior_generation_even_with_a_self_consistent_backup(self):
        api,_,invoke,node,_,_,first,_=self.rig()
        self.assertTrue(invoke(**first)['ok'])
        self.assertTrue(invoke(**self.restore_request(invoke,first))['ok'])
        info=api.node_data[node]['instance_info']
        info['image_checksum']='synthetic-new-generation'
        expected=invoke(action='snapshot')['snapshot']
        backup=invoke(action='hold_capture',expected=expected)['backup']
        second={**first,'jobId':str(uuid.uuid4()),'expected':expected,'holdBackup':backup}
        self.assertTrue(invoke(**second)['ok'])
        api.calls.clear()
        for source in (first['jobId'],second['jobId']):
            req=self.restore_request(invoke,second,holdId=source,holdBackup=first['holdBackup'])
            result=invoke(**req)
            self.assertFalse(result['ok'],result)
            self.assertEqual(result['reason'],'CUSTOMER_HOLD_BACKUP_GENERATION_MISMATCH',result)
        self.assertEqual(self.writes(api),[])
