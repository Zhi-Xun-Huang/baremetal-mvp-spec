"""T18 synthetic orchestration. No sessions, credentials or real hosts."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from fake_openstack import FakeOpenStack
from jobengine import JobEngine
from remote import run
from test_burnin_verdict import make_report, expected_from_gpus


class Crash(BaseException):
    pass


class Source:
    def __init__(self, report):self.report=report
    def read(self, node, run_id, kind):return copy.deepcopy(self.report)


class BurninRemoteTests(unittest.TestCase):
    def rig(self, *, checkpoint='completed'):
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        clock=[0]
        engine=JobEngine(Path(folder.name)/'jobs.sqlite',time_fn=lambda:clock[0],sleep_fn=lambda _:clock.__setitem__(0,clock[0]+30000))
        self.addCleanup(engine.close)
        node=str(uuid.uuid4());job=str(uuid.uuid4());run_id=str(uuid.uuid4())
        image={'name':'synthetic-live','version':'1','kernelImageId':str(uuid.uuid4()),'kernelSha512':'a'*128,
               'initrdImageId':str(uuid.uuid4()),'initrdSha512':'b'*128,'squashfsSha256':'c'*64}
        api=FakeOpenStack(nodes=[{'uuid':node,'name':'synthetic-node','provision_state':'available','deploy_interface':'direct',
            'power_state':'power off','automated_clean':False,'instance_info':{}}],images=[
            {'id':image[k+'ImageId'],'status':'active','properties':{'os_hash_algo':'sha512','os_hash_value':image[k+'Sha512']}} for k in ('kernel','initrd')],
            ports=[{'id':str(uuid.uuid4()),'node_id':node,'node':node,'address':'02:AA:bb:00:00:01'}])
        vif=str(uuid.uuid4());net=str(uuid.uuid4());subnet=str(uuid.uuid4())
        api.vifs[node]=[vif]
        api.network_port_data[vif]={'id':vif,'network_id':net,'project_id':'SYN-PROJECT','device_id':'','binding_host_id':None,
            'fixed_ips':[{'subnet_id':subnet,'ip_address':'192.0.2.10'}]}
        report=make_report(checkpoint=checkpoint);report.update(node_uuid=node,run_id=run_id)
        source=Source(report)
        request={'action':'burnin','jobId':job,'profile':{'nodeUuid':node,'nodeName':'synthetic-node','inventoryOnly':False,
            'ip':'192.0.2.10','network':net,'subnet':subnet,'project':'SYN-PROJECT','mac':'02:aa:bb:00:00:01'},
            'authorized':True,'exclusiveWindow':True,'level':2,'burninImage':image,
            'reportUpload':{'endpoint':'http://reports.invalid','runs':{'burnin':{'runId':run_id,'tokens':{'burnin':'d'*64}}}},
            'expected_gpus':expected_from_gpus(report['gpus'])}
        events=[]
        invoke=lambda req=request:run(req,api=api,engine=engine,emit=events.append,report_source=source)
        return request,api,engine,source,events,invoke,Path(folder.name)

    def test_manual_level_zero_keeps_deployment_and_finish_never_calls_judge(self):
        import burnin_verdict
        for checkpoint in ('completed','failed'):
            with self.subTest(checkpoint=checkpoint):
                req,api,engine,source,events,invoke,_=self.rig(checkpoint=checkpoint)
                original_provision=api.set_node_provision_state
                def provision(node,target,**kwargs):
                    value=original_provision(node,target,**kwargs)
                    if target in ('active','deleted'):api.external_change(node,power_state='power on' if target=='active' else 'power off')
                    return value
                api.set_node_provision_state=provision
                req['level']=0;source.report['level']=0
                source.report['diag'].update(exit_code=None,results=[])
                source.report['timings'].update(diag_started_at=None,diag_finished_at=None)
                source.report['xid']['after']=[]
                if checkpoint=='failed':source.report['failure']={'reason':'DRIVER_LOAD_FAILED','detail':'synthetic failure'}
                with mock.patch.object(burnin_verdict,'judge',side_effect=AssertionError('manual mode must not judge')) as judge:
                    result=invoke();self.assertTrue(result['ok'],result)
                    self.assertIsNone(result['result']['burnin']['verdict'])
                    self.assertIs(result['result']['burnin']['finished'],False)
                    self.assertIn('aidc.level=0',self.kernel_args(api).split())
                    text=json.dumps(events,ensure_ascii=False)
                    if checkpoint=='failed':
                        self.assertIn('手動模式環境回報失敗（DRIVER_LOAD_FAILED）',text);self.assertNotIn('手動模式環境已回報',text)
                    else:
                        self.assertIn('手動模式環境已回報',text);self.assertNotIn('回報失敗',text)
                    node=req['profile']['nodeUuid']
                    self.assertEqual(api.get_node(node)['deploy_interface'],'ramdisk')
                    self.assertEqual(api.get_node(node)['power_state'],'power on')
                    self.assertEqual([c['args'][1] for c in api.calls if c['op']=='set_node_provision_state'],['active'])
                    count=len([c for c in api.calls if c['write']])
                    self.assertEqual(invoke(),result)
                    self.assertEqual(len([c for c in api.calls if c['write']]),count)
                    finish={**req,'jobId':str(uuid.uuid4()),'action':'burnin_finish','burninSourceJobId':req['jobId'],
                            'burninRunId':req['reportUpload']['runs']['burnin']['runId']}
                    finish.pop('reportUpload')
                    finished=invoke(finish);self.assertTrue(finished['ok'],finished)
                    self.assertIsNone(finished['result']['burnin']['verdict'])
                    self.assertEqual(api.get_node(node)['deploy_interface'],'direct')
                    self.assertEqual(api.get_node(node)['power_state'],'power off')
                    judge.assert_not_called()

    def test_invalid_levels_stop_before_any_mutation(self):
        for level in (5,-1,'0'):
            with self.subTest(level=level):
                req,api,_,_,_,invoke,_=self.rig();req['level']=level
                self.assertEqual(invoke()['reason'],'BURNIN_LEVEL_INVALID')
                self.assertFalse(any(c['write'] for c in api.calls))

    def test_pass_warn_fail_and_completed_call_never_replays(self):
        for verdict in ('pass','warn','fail'):
            with self.subTest(verdict=verdict):
                req,api,eng,source,events,invoke,_=self.rig()
                source.report['diag']['results']=[{'test':'memory','gpu_index':0,'status':verdict,'info':''}]
                result=invoke()
                self.assertTrue(result['ok'],result)
                self.assertEqual(result['result']['burnin']['verdict']['verdict'],verdict)
                node=api.get_node(req['profile']['nodeUuid'])
                self.assertEqual((node['deploy_interface'],node['provision_state'],node.get('instance_info') or None),('direct','available',None))
                count=len([c for c in api.calls if c['write']]);self.assertEqual(count,5)
                self.assertEqual(api.vifs[req['profile']['nodeUuid']],[api.calls[[c['op'] for c in api.calls].index('attach_vif_to_node')]['args'][1]])
                self.assertEqual(invoke(),result)
                self.assertEqual(len([c for c in api.calls if c['write']]),count)

    def test_every_mutation_interrupted_before_and_after_never_replays(self):
        for index in range(1,6):
            for after in (False,True):
                with self.subTest(index=index,after=after):
                    req,api,eng,source,events,invoke,_=self.rig()
                    original=api._call;counter=[0]
                    def call(op,action,*args,**kwargs):
                        if api.operations[op]:
                            counter[0]+=1
                            if counter[0]==index:
                                if after:original(op,action,*args,**kwargs)
                                raise Crash()
                        return original(op,action,*args,**kwargs)
                    api._call=call
                    with self.assertRaises(Crash):invoke()
                    count=len([c for c in api.calls if c['write']]);api._call=original
                    result=invoke()
                    self.assertFalse(result['ok'],result)
                    self.assertEqual(result['outcome'],'unknown',result)
                    self.assertEqual(len([c for c in api.calls if c['write']]),count)

    def test_timeout_retains_ramdisk_then_explicit_finish_cleans_up(self):
        req,api,engine,source,_,invoke,_=self.rig(checkpoint='booted')
        result=invoke();self.assertEqual(result['reason'],'BURNIN_REPORT_TIMEOUT')
        self.assertEqual(result['outcome'],'unknown')
        self.assertEqual([c['args'][1] for c in api.calls if c['op']=='set_node_provision_state'],['active'])
        finish={**req,'jobId':str(uuid.uuid4()),'action':'burnin_finish','burninSourceJobId':req['jobId'],
                'burninRunId':req['reportUpload']['runs']['burnin']['runId']}
        finish.pop('reportUpload')
        result=invoke(finish);self.assertTrue(result['ok'],result)
        self.assertIsNone(result['result']['burnin']['verdict'])
        self.assertEqual(api.get_node(req['profile']['nodeUuid'])['deploy_interface'],'direct')

    def test_interrupted_report_wait_continues_without_redeploy(self):
        req,api,engine,source,events,invoke,_=self.rig()
        original=source.read
        source.read=lambda *args:(_ for _ in ()).throw(Crash())
        with self.assertRaises(Crash):invoke()
        source.read=original
        result=invoke();self.assertTrue(result['ok'],result)
        provision=[c['args'][1] for c in api.calls if c['op']=='set_node_provision_state']
        self.assertEqual(provision,['active','deleted'])
        self.assertEqual(len([c for c in api.calls if c['op']=='patch_node']),2)

    def test_success_receipts_and_result_contain_no_plaintext_token_or_arguments(self):
        req,api,engine,source,events,invoke,folder=self.rig()
        token=req['reportUpload']['runs']['burnin']['tokens']['burnin']
        source.report['diag']['raw']=token
        result=invoke();self.assertTrue(result['ok'],result)
        payload=json.dumps([result,events,engine.list_receipts(req['jobId'])])
        self.assertNotIn(token,payload);self.assertNotIn('ramdisk_kernel_arguments',payload)
        self.assertEqual(len(engine.get_receipt(req['jobId'],'burnin-binding.json')['token_sha256']),12)
        for path in folder.rglob('*'):
            if path.is_file():self.assertNotIn(token.encode(),path.read_bytes())

    def test_power_not_off_leaves_interface_and_never_forces_power(self):
        req,api,_,_,_,invoke,_=self.rig()
        original=api.set_node_provision_state
        def provision(node,target,**kw):
            result=original(node,target,**kw)
            if target=='deleted':api.external_change(node,power_state='power on')
            return result
        api.set_node_provision_state=provision
        result=invoke();self.assertEqual(result['reason'],'BURNIN_POWER_NOT_OFF')
        self.assertEqual(result['outcome'],'unknown')
        self.assertEqual(api.get_node(req['profile']['nodeUuid'])['deploy_interface'],'ramdisk')
        self.assertFalse(any(c['op']=='set_node_power_state' for c in api.calls))

    def test_policy_rejection_is_known_and_does_not_start_deploy(self):
        req,api,_,_,_,invoke,_=self.rig();api.inject('patch_node',status_code=403)
        result=invoke();self.assertEqual(result['reason'],'BURNIN_INTERFACE_POLICY_DENIED')
        self.assertFalse(result['writesStarted']);self.assertFalse(result['writeApplied'])
        self.assertFalse(any(c['op']=='set_node_provision_state' for c in api.calls))

    def test_report_binding_failure_cannot_trigger_cleanup(self):
        _,api,_,source,_,invoke,_=self.rig();source.report['node_uuid']=str(uuid.uuid4())
        result=invoke();self.assertEqual(result['reason'],'BURNIN_REPORT_TIMEOUT')
        self.assertFalse(any(c['op']=='set_node_provision_state' and c['args'][1]=='deleted' for c in api.calls))

    def test_secrets_not_in_any_durable_output_even_provider_raises_them(self):
        req,api,engine,source,events,invoke,folder=self.rig()
        token=req['reportUpload']['runs']['burnin']['tokens']['burnin']
        def fail(*args,**kwargs):raise RuntimeError('ramdisk_kernel_arguments='+token)
        api.patch_node=fail
        result=invoke()
        payload=json.dumps([result,events,engine.list_receipts(req['jobId'])])
        self.assertNotIn(token,payload);self.assertNotIn('ramdisk_kernel_arguments',payload)
        for path in folder.rglob('*'):
            if path.is_file():self.assertNotIn(token.encode(),path.read_bytes())

    def test_readiness_and_image_hash_rejected_before_mutation(self):
        for field,value in [('provision_state','active'),('deploy_interface','ramdisk'),('maintenance',True),('automated_clean',True),('instance_uuid',str(uuid.uuid4()))]:
            with self.subTest(field=field):
                req,api,_,_,_,invoke,_=self.rig();api.external_change(req['profile']['nodeUuid'],**{field:value})
                self.assertFalse(invoke()['ok']);self.assertFalse(any(c['write'] for c in api.calls))
        req,api,_,_,_,invoke,_=self.rig();req['burninImage']['kernelSha512']='f'*128
        self.assertEqual(invoke()['reason'],'BURNIN_IMAGE_MISMATCH');self.assertFalse(any(c['write'] for c in api.calls))

    def test_shared_reader_without_burnin_kind_is_fail_closed(self):
        import report_source
        req,api,engine,_,events,_,folder=self.rig()
        with mock.patch.object(report_source,'KINDS',tuple(k for k in report_source.KINDS if k!='burnin')):
            result=run(req,api=api,engine=engine,emit=events.append,report_source=report_source.ReportSource(str(folder/'nonexistent.sqlite')))
        self.assertEqual(result['reason'],'BURNIN_REPORT_SOURCE_UNSUPPORTED')
        self.assertFalse(any(c['write'] for c in api.calls))

    def kernel_args(self,api):
        for c in api.calls:
            if c['op']=='patch_node':
                for op in c['args'][1]:
                    if op.get('path')=='/instance_info' and 'ramdisk_kernel_arguments' in op.get('value',{}):
                        return op['value']['ramdisk_kernel_arguments']
        self.fail('no kernel arguments patch')

    def test_squashfs_url_and_report_pin_reach_kernel_arguments(self):
        req,api,_,_,_,invoke,_=self.rig()
        url='http://conductor.invalid:8089/aidc-burnin/'+'c'*64+'.squashfs'
        req['burninImage']['squashfsUrl']=url
        req['reportUpload']['endpoint']='https://reports.invalid';req['reportUpload']['ca_sha256']='e'*64
        self.assertTrue(invoke()['ok'])
        args=self.kernel_args(api)
        self.assertIn(' fetch='+url+' ',' '+args+' ')
        self.assertIn('aidc.report_ca_sha256='+'e'*64,args)

    def test_default_fetch_uses_report_endpoint_and_no_pin(self):
        req,api,_,_,_,invoke,_=self.rig()
        self.assertTrue(invoke()['ok'])
        args=self.kernel_args(api)
        self.assertIn('fetch=http://reports.invalid/burnin-images/'+'c'*64+'.squashfs',args)
        self.assertNotIn('report_ca_sha256',args)

    def test_bad_squashfs_url_or_pin_is_rejected_before_any_write(self):
        for field,value in (('squashfsUrl','http://conductor.invalid/other.squashfs'),('squashfsUrl','http://u:p@c.invalid/'+'c'*64+'.squashfs'),
                            ('pin','e'*64)):
            with self.subTest(field=field,value=value):
                req,api,_,_,_,invoke,_=self.rig()
                if field=='pin':req['reportUpload']['ca_sha256']=value  # endpoint is http: pin not allowed
                else:req['burninImage']['squashfsUrl']=value
                result=invoke();self.assertFalse(result['ok'])
                self.assertFalse(any(c['write'] for c in api.calls))

    def test_legacy_binding_without_masked_hash_finishes_only_for_its_own_run(self):
        req,api,engine,source,_,invoke,_=self.rig(checkpoint='booted')
        self.assertEqual(invoke()['reason'],'BURNIN_REPORT_TIMEOUT')
        receipt=engine.get_receipt(req['jobId'],'burnin-binding.json')
        legacy={k:v for k,v in receipt.items() if k!='args_masked_sha256'}
        finish={**req,'jobId':str(uuid.uuid4()),'action':'burnin_finish','burninSourceJobId':req['jobId'],
                'burninRunId':req['reportUpload']['runs']['burnin']['runId']};finish.pop('reportUpload')
        other=dict(legacy,run=str(uuid.uuid4()))
        import remote
        node=api.get_node(req['profile']['nodeUuid'])
        self.assertTrue(remote.burnin_args_match(node['instance_info'],legacy))
        self.assertFalse(remote.burnin_args_match(node['instance_info'],other))
        engine.save_receipt(req['jobId'],'burnin-binding.json',legacy)
        result=invoke(finish);self.assertTrue(result['ok'],result)
        self.assertEqual(api.get_node(req['profile']['nodeUuid'])['deploy_interface'],'direct')

    def test_boot_nic_blacklist_and_optional_debug_in_kernel_arguments(self):
        for debug in (False,True):
            with self.subTest(debug=debug):
                req,api,_,_,_,invoke,_=self.rig()
                if debug:req['burninImage']['bootDebug']=True
                self.assertTrue(invoke()['ok'])
                words=self.kernel_args(api).split()
                self.assertIn('BOOTIF=01-02-aa-bb-00-00-01',words)
                self.assertIn('modprobe.blacklist=mlx5_core,mlx5_ib,mlx_compat',words)
                self.assertEqual('debug' in words,debug)

    def test_zero_or_two_boot_ports_stop_before_any_write(self):
        for count in (0,2):
            with self.subTest(count=count):
                req,api,_,_,_,invoke,_=self.rig()
                node=req['profile']['nodeUuid']
                api.port_data={str(i):{'id':str(i),'node_id':node,'node':node,'address':'02:00:00:00:00:0%d'%i} for i in range(count)}
                result=invoke();self.assertEqual(result['reason'],'BURNIN_BOOT_NIC_AMBIGUOUS')
                self.assertFalse(any(c['write'] for c in api.calls))

    def test_finish_after_teardown_cleared_instance_info_restores_interface_only(self):
        req,api,engine,source,_,invoke,_=self.rig(checkpoint='booted')
        self.assertEqual(invoke()['reason'],'BURNIN_REPORT_TIMEOUT')
        node=req['profile']['nodeUuid']
        api.set_node_provision_state(node,'deleted')  # operator/Ironic teardown already emptied instance_info
        api.calls.clear()
        finish={**req,'jobId':str(uuid.uuid4()),'action':'burnin_finish','burninSourceJobId':req['jobId'],
                'burninRunId':req['reportUpload']['runs']['burnin']['runId']};finish.pop('reportUpload')
        result=invoke(finish);self.assertTrue(result['ok'],result)
        patches=[c['args'][1] for c in api.calls if c['op']=='patch_node']
        self.assertEqual(patches,[[{'op':'add','path':'/deploy_interface','value':'direct'}]])
        self.assertEqual(api.get_node(node)['deploy_interface'],'direct')

    def test_finish_refuses_to_attach_a_port_whose_identity_changed(self):
        req,api,engine,source,_,invoke,_=self.rig(checkpoint='booted')
        self.assertEqual(invoke()['reason'],'BURNIN_REPORT_TIMEOUT')
        node=req['profile']['nodeUuid'];vif=engine.get_receipt(req['jobId'],'burnin-binding.json')['vif']
        api.set_node_provision_state(node,'deleted')
        api.network_port_data[vif]['fixed_ips']=[{'subnet_id':req['profile']['subnet'],'ip_address':'192.0.2.99'}]
        finish={**req,'jobId':str(uuid.uuid4()),'action':'burnin_finish','burninSourceJobId':req['jobId'],
                'burninRunId':req['reportUpload']['runs']['burnin']['runId']};finish.pop('reportUpload')
        result=invoke(finish);self.assertFalse(result['ok'])
        self.assertFalse(any(c['op']=='attach_vif_to_node' for c in api.calls))
        self.assertEqual(api.vifs[node],[])

    def test_progress_is_logged_like_lifecycle_stages(self):
        req,api,eng,source,events,invoke,_=self.rig()
        self.assertTrue(invoke()['ok'])
        text=[e['message'] for e in events]
        for needle in ('跑測前檢查通過','切換為 ramdisk','送出部署','Ironic 狀態：active','等待機器回報','GPU 跑測：completed',
                       '已收到最終跑測報告','解除跑測部署','Ironic 狀態：available','已還原為 direct','網路 VIF 已核對掛回'):
            self.assertTrue(any(needle in m for m in text),(needle,text))
        token=req['reportUpload']['runs']['burnin']['tokens']['burnin']
        self.assertFalse(any(token in m for m in text))

    def test_image_log_lines_are_relayed_once_in_order_and_sanitised(self):
        req,api,eng,source,events,invoke,_=self.rig()
        source.report['log']=[{'n':1,'at':'2026-11-05T00:00:00Z','msg':'NVIDIA driver 615.71.09'},
                              {'n':2,'at':'2026-11-05T00:00:01Z','msg':'GPU 0 a\tb'},
                              {'n':2,'at':'2026-11-05T00:00:01Z','msg':'duplicate n'},'junk',{'n':'3','msg':'bad n'}]
        self.assertTrue(invoke()['ok'])
        relayed=[e['message'] for e in events if e['message'].startswith('映像：')]
        self.assertEqual(relayed,['映像：NVIDIA driver 615.71.09','映像：GPU 0 a b'])
        self.assertLess([e['message'] for e in events].index(relayed[-1]),[e['message'] for e in events].index('GPU 跑測：completed'))
