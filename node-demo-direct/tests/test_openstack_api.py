"""W-14 pure synthetic I2/I1 contract tests. No SDK installation or network."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

APP=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(APP/'server'))
from openstack_api import OpenStackApi,ApiFailure,OPERATIONS,ONBOARD
from fake_openstack import FakeOpenStack

def load(name,file):
    spec=importlib.util.spec_from_file_location(name,APP/'server'/file)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module

remote=load('w14_remote','remote.py')
onboarding=load('w14_onboarding','onboarding_remote.py')

class HttpError(Exception):
    def __init__(self,status):
        super().__init__('SYN-SECRET https://secret.invalid/?token=SYN-SECRET')
        self.status_code=status

class Proxy:
    """Strict SDK call surface; unsupported methods cannot silently succeed."""
    def __init__(self):
        self.calls=[];self.fail=None;self.owner='a'*32;self.node_id='SYN';self.bad_owner=False
    def record(self,method,*args,**kw):
        self.calls.append((method,args,kw))
        if self.fail:raise self.fail
    def create_node(self,**attrs):self.record('create_node',**attrs);self.owner=attrs['owner'];self.node_id=attrs.get('id','SYN');return {'id':self.node_id}
    def get_node(self,node):self.record('get_node',node);return {'id':node,'owner':'OTHER' if self.bad_owner else self.owner}
    def patch_node(self,node,patch,retry_on_conflict=True):
        assert retry_on_conflict is False
        self.record('patch_node',node,patch,retry_on_conflict=retry_on_conflict)
    def patch_port(self,port,patch):self.record('patch_port',port,patch)
    def delete_node(self,node,ignore_missing=False):self.record('delete_node',node,ignore_missing=ignore_missing)
    def create_port(self,**attrs):self.record('create_port',**attrs);return {'id':'P',**attrs}
    def get_driver(self,driver):self.record('get_driver',driver);return {'name':driver}
    def set_node_provision_state(self,node,target,wait=False,**attrs):
        assert wait is False
        self.record('set_node_provision_state',node,target,wait=wait,**attrs)
    def unset_node_maintenance(self,node):self.record('unset_node_maintenance',node)
    # Mirrors openstacksdk 4.4 Proxy.attach_vif_to_node(node, vif_id, retry_on_conflict=True, *, port_id=None, port_group_id=None).
    def attach_vif_to_node(self,node,vif_id,retry_on_conflict=True,*,port_id=None,port_group_id=None):
        assert retry_on_conflict is False and port_group_id is None
        self.record('attach_vif_to_node',node,vif_id,port_id=port_id,retry_on_conflict=False)
    def detach_vif_from_node(self,node,vif,ignore_missing=False):self.record('detach_vif_from_node',node,vif,ignore_missing=ignore_missing)
    # Mirrors openstacksdk 4.4 network Proxy.delete_port(port, ignore_missing=True, if_revision=None).
    def delete_port(self,port,ignore_missing=True,if_revision=None):
        assert ignore_missing is False and if_revision is None
        self.record('delete_port',port,ignore_missing=ignore_missing)
    def update_port(self,port,**values):
        self.record('update_port',port,**values)
    def subnets(self,**query): self.record("subnets",**query); return []
    def create_subnet(self,**attrs): self.record("create_subnet",**attrs); return attrs
    def delete_subnet(self,subnet,**kwargs): self.record("delete_subnet",subnet,**kwargs)
    def update_subnet(self,subnet,*,allocation_pools,if_revision):
        self.record('update_subnet',subnet,allocation_pools=allocation_pools,if_revision=if_revision)
    def put(self,path,*,json,microversion,headers=None,raise_exc=True):
        extra={} if headers is None else {'headers':headers,'raise_exc':raise_exc}
        self.record('put',path,json=json,microversion=microversion,**extra)
        return SimpleNamespace(raise_for_status=lambda:None,status_code=self.status)
    # Raw Ironic REST (SDK 4.4.0 Node stops at 1.92 and drops disable_power_off).
    status=200
    def get(self,path,*,json=None,headers=None,microversion=None,raise_exc=True):
        self.record('get',path,microversion=microversion,raise_exc=raise_exc)
        node=path.rsplit('/',1)[-1]
        return SimpleNamespace(status_code=self.status,json=lambda:{'uuid':node,'owner':self.owner,'disable_power_off':True,'maintenance':False})
    def patch(self,path,*,json=None,headers=None,microversion=None,raise_exc=True):
        self.record('patch_node',path,json,microversion=microversion,raise_exc=raise_exc)
        return SimpleNamespace(status_code=self.status,json=lambda:{'driver_info':{'secret':'SYN-SECRET'}})

WRITES={
    "create_subnet":lambda a:a.create_subnet(name="test"), "delete_subnet":lambda a:a.delete_subnet("SYN",revision=0),
    'update_subnet_settings':lambda a:a.update_subnet_settings('SYN',{'allocation_pools':[]},1),
    'update_network_port_fixed_ips':lambda a:a.update_network_port_fixed_ips('P',[{'subnet_id':'SYN','ip_address':'192.0.2.19'}],revision=8),
    'update_network_port_description':lambda a:a.update_network_port_description('P','reserved: synthetic'),
    'create_node':lambda a:a.create_node(id='SYN',owner='a'*32),
    'delete_node':lambda a:a.delete_node('SYN'),
    'create_port':lambda a:a.create_port(address='02:00:00:00:00:01',node_id='SYN'),
    'patch_node':lambda a:a.patch_node('SYN',[{'op':'add','path':'/name','value':'SYN'}]),
    'patch_port':lambda a:a.patch_port('P',[{'op':'add','path':'/address','value':'02:00:00:00:00:01'}]),
    'set_node_provision_state':lambda a:a.set_node_provision_state('SYN','manage'),
    'set_node_power_state':lambda a:a.set_node_power_state('SYN','soft power off',timeout=300),
    'unset_node_maintenance':lambda a:a.unset_node_maintenance('SYN'),
    'set_node_maintenance':lambda a:a.set_node_maintenance('SYN','synthetic offline exit'),
    'set_node_raid_config':lambda a:a.set_node_raid_config('SYN',{'logical_disks':[]}),
    'attach_vif_to_node':lambda a:a.attach_vif_to_node('SYN','V',port_id='P'),
    'detach_vif_from_node':lambda a:a.detach_vif_from_node('SYN','V'),
    'create_network_port':lambda a:a.create_network_port(name='SYN'),
    'delete_network_port':lambda a:a.delete_network_port('P'),
}

class ApiContract(unittest.TestCase):
    def test_fixed_ip_write_uses_network_scope_and_revision(self):
        api,proxy,_,connections=self.api(network=True)
        ips=[{'subnet_id':'s','ip_address':'192.0.2.19'},{'subnet_id':'other','ip_address':'198.51.100.19'}]
        api.update_network_port_fixed_ips('P',ips,revision=8)
        self.assertEqual([c['session'].kind for c in connections],['network'])
        self.assertEqual(proxy.calls,[('update_port',('P',),dict(if_revision=8,fixed_ips=ips))])
        with self.assertRaises(ValueError):
            api.update_network_port_fixed_ips('P',ips,revision=None)
        self.assertEqual(len(proxy.calls),1)

    def test_deploy_subnet_sdk_scope_and_fields(self):
        api,proxy,_,connections=self.api(network=True)
        proxy.nodes=lambda:[{'uuid':'n1'},{'id':'n2'}]
        proxy.list_node_vifs=lambda n:[{'id':n+'-vif'}]
        self.assertEqual(api.fleet_vif_ids(),{'n1-vif','n2-vif'})
        self.assertTrue(all(c['session'].kind=='onboard' for c in connections))
        proxy.update_subnet=lambda *a,**kw:proxy.record('update_subnet',*a,**kw)
        api.update_subnet_settings('s',{'gateway_ip':'192.0.2.9','dns_nameservers':[]},2)
        self.assertEqual(connections[-1]['session'].kind,'network')
        self.assertEqual(proxy.calls[-1],('update_subnet',('s',),dict(if_revision=2,gateway_ip='192.0.2.9',dns_nameservers=[])))
        with self.assertRaises(ValueError):
            api.update_subnet_settings('s',{'cidr':'192.0.2.0/24'},2)
        proxy.delete_port=lambda *a,**kw:proxy.record('delete_port',*a,**kw)
        api.delete_network_port('p',revision=9)
        self.assertEqual(connections[-1]['session'].kind,'network')
        self.assertEqual(proxy.calls[-1],('delete_port',('p',),dict(ignore_missing=False,if_revision=9)))

    def api(self,network=False):
        proxy=Proxy();sessions=[];connections=[]
        def connection(**kw):
            connections.append(kw)
            return SimpleNamespace(baremetal=proxy,network=proxy,image=proxy,close=lambda:None)
        def factory(kind):
            if kind=='network' and not network:raise RuntimeError('CREDENTIAL_SECTION_MISSING:network')
            sessions.append(kind);return SimpleNamespace(kind=kind)
        api=OpenStackApi(factory,connection_factory=connection)
        return api,proxy,sessions,connections

    def test_neutron_port_ops_use_network_credential_when_configured(self):
        api,proxy,sessions,connections=self.api(network=True)
        api.create_network_port(name='SYN');api.create_network_port(name='SYN2');api.get_node('SYN')
        self.assertEqual([c['session'].kind for c in connections],['network','daily'])
        self.assertEqual(sessions.count('onboard'),0)
        api,_,sessions,connections=self.api(network=False)
        api.create_network_port(name='SYN')
        self.assertEqual([c['session'].kind for c in connections],['daily'])
        def broken(kind):
            if kind=='network':raise RuntimeError('CREDENTIAL_FILE_PERMISSIONS_INVALID')
            return SimpleNamespace(kind=kind)
        api=OpenStackApi(broken,connection_factory=lambda **kw:SimpleNamespace(baremetal=Proxy(),network=Proxy(),image=Proxy(),close=lambda:None))
        with self.assertRaises(ApiFailure):api.create_network_port(name='SYN')  # a misconfigured network credential never falls back

    def test_all_write_methods_are_tested_for_409_and_timeout_without_retry(self):
        self.assertEqual(set(WRITES),{k for k,v in OPERATIONS.items() if v})
        for op,call in WRITES.items():
            for error,expected in [(HttpError(409),'rejected'),(TimeoutError('SYN-SECRET'),'unknown'),(HttpError(503),'unknown')]:
                with self.subTest(op=op,error=type(error).__name__,expected=expected):
                    api,proxy,_,_=self.api();proxy.fail=error
                    with self.assertRaises(ApiFailure) as caught:call(api)
                    self.assertEqual(caught.exception.outcome,expected)
                    self.assertTrue(caught.exception.write)
                    self.assertEqual(caught.exception.op,op)
                    self.assertEqual(len(proxy.calls),1)
                    self.assertNotIn('SYN-SECRET',str(caught.exception)+repr(caught.exception.context))

    def test_scope_partition_and_retries_are_explicit(self):
        for op,call in WRITES.items():
            with self.subTest(op=op):
                api,proxy,sessions,connections=self.api();call(api)
                self.assertEqual(sessions,['onboard' if op in ONBOARD else 'daily'])
                self.assertEqual(connections[0]['baremetal_api_version'],'1.95')
                self.assertEqual(connections[0]['connect_retries'],0)
                self.assertEqual(connections[0]['status_code_retries'],0)
                self.assertEqual(proxy.connect_retries,0);self.assertEqual(proxy.status_code_retries,0)
        api,_,sessions,_=self.api();api.get_driver('redfish');self.assertEqual(sessions,['onboard'])
        api,_,sessions,_=self.api();api.get_node('SYN');api.get_node('SYN');self.assertEqual(sessions,['daily'])

    def test_maintenance_uses_dedicated_195_daily_endpoint(self):
        api,proxy,sessions,_=self.api()
        self.assertIsNone(api.set_node_maintenance('SYN/a','offline removal'))
        self.assertEqual(sessions,['daily'])
        self.assertEqual(proxy.calls[-1],('put',('/nodes/SYN%2Fa/maintenance',),{
            'json':{'reason':'offline removal'},'microversion':'1.95',
            'headers':{'Accept':'application/json'},'raise_exc':False}))

    def test_node_rest_uses_195_and_keeps_fields_sdk_drops(self):
        api,proxy,_,_=self.api()
        node=api.get_node('SYN/../x')
        self.assertEqual(proxy.calls[-1],('get',('/nodes/SYN%2F..%2Fx',),{'microversion':'1.95','raise_exc':False}))
        self.assertIs(node['disable_power_off'],True)
        self.assertIs(node['is_maintenance'],False)
        self.assertEqual(node['id'],node['uuid'])  # wire uuid gets the SDK-style alias
        patch=[{'op':'replace','path':'/disable_power_off','value':True}]
        self.assertIsNone(api.patch_node('SYN',patch))  # ACK carries no Node (driver_info secrets)
        self.assertEqual(proxy.calls[-1],('patch_node',('/nodes/SYN',patch),{'microversion':'1.95','raise_exc':False}))
        proxy.status=404
        self.assertIsNone(api.find_node('SYN'))
        with self.assertRaises(ApiFailure) as missing:api.get_node('SYN')
        self.assertEqual(missing.exception.outcome,'failed')
        for status,outcome in ((409,'rejected'),(503,'unknown')):
            proxy.status=status
            with self.assertRaises(ApiFailure) as caught:api.patch_node('SYN',patch)
            self.assertEqual(caught.exception.outcome,outcome)

    def test_disable_power_off_patch_uses_onboard_others_use_daily(self):
        api,proxy,sessions,_=self.api()
        api.patch_node('SYN',[{'op':'replace','path':'/automated_clean','value':False}])
        self.assertEqual(sessions,['daily'])
        api,proxy,sessions,_=self.api()
        api.patch_node('SYN',[{'op':'replace','path':'/automated_clean','value':False},{'op':'replace','path':'/disable_power_off','value':False}])
        self.assertEqual(sessions,['onboard'])

    def test_image_view_restores_glance_names_and_properties(self):
        class SdkImage:
            # What openstacksdk 4.4.0 returns: wire names only via original_names=True,
            # standard properties lifted to the top, custom ones left in properties.
            def to_dict(self,original_names=False):
                if not original_names:return {'id':'IMG','hash_algo':'sha512','hash_value':'h','os_distro':'ubuntu','properties':{'rootfs_uuid':'R'}}
                return {'id':'IMG','status':'active','disk_format':'qcow2','container_format':'bare','visibility':'shared',
                        'virtual_size':10,'min_disk':0,'os_hash_algo':'sha512','os_hash_value':'h','os_distro':'ubuntu',
                        'architecture':'x86_64','kernel_id':None,'properties':{'rootfs_uuid':'R','ipa_x':'1'}}
        api,proxy,_,_=self.api()
        proxy.get_image=lambda image:(proxy.record('get_image',image),SdkImage())[1]
        image=api.get_image('IMG')
        proxy.images=lambda:iter([SdkImage(),SdkImage()])
        self.assertEqual(api.list_images(),[image,image])
        props=image['properties']
        self.assertEqual((props['os_hash_algo'],props['os_hash_value']),('sha512','h'))
        self.assertEqual((props['os_distro'],props['architecture'],props['rootfs_uuid'],props['ipa_x']),('ubuntu','x86_64','R','1'))
        self.assertNotIn('kernel_id',props)  # unset stays absent, as in the CLI
        for core in ('id','status','disk_format','visibility','virtual_size','min_disk'):self.assertNotIn(core,props)
        self.assertEqual(image['status'],'active')

    def test_glance_approval_worker_redacts_properties_and_deploy_rechecks_pinned_bytes(self):
        image_id=str(uuid.uuid4())
        image={'id':image_id,'name':'synthetic','status':'active','disk_format':'raw','container_format':'bare',
               'min_disk':0,'virtual_size':100,'properties':{'os_hash_algo':'sha512','os_distro':'rocky',
               'os_hash_value':'a'*128,'secret':'SYN_PRIVATE','rootfs_uuid':str(uuid.uuid4())}}
        api=SimpleNamespace(list_images=lambda:[image],get_image=lambda key:image if key==image_id else None)
        req={'profile':{},'action':'glance-candidates'}
        for fields in ({},{'imageId':image_id}):
            reply=remote.run({**req,**fields},api=api,engine=None,emit=lambda event:None)
            self.assertTrue(reply['ok'])
            self.assertFalse(reply['writesStarted'])
            self.assertEqual(reply['images'][0]['sha512'],'a'*128)
            self.assertNotIn('SYN_PRIVATE',json.dumps(reply))
        bound={'id':image_id,'distro':'rocky','variant':'base','architecture':'x86_64','sha512':'a'*128,
               'diskFormat':'raw','rootfsUuid':image['properties']['rootfs_uuid'],'raidImageReady':True,'approvalSource':'Demo 操作者核准'}
        profile={'approvedImages':[bound]}
        self.assertTrue(remote.catalog_image(profile,image)['raidImageReady'])
        del image['properties']['rootfs_uuid']
        self.assertFalse(remote.catalog_image(profile,image)['raidImageReady'])
        image['properties']['os_hash_value']='b'*128
        self.assertIsNone(remote.catalog_image(profile,image))

    def test_owner_required_before_session_or_creation_and_mismatch_is_unknown(self):
        api,proxy,sessions,_=self.api()
        with self.assertRaises(ApiFailure) as error:api.create_node(id='SYN')
        self.assertEqual(error.exception.outcome,'rejected');self.assertEqual(sessions,[]);self.assertEqual(proxy.calls,[])
        proxy.bad_owner=True
        with self.assertRaises(ApiFailure) as error:api.create_node(id='SYN',owner='a'*32)
        self.assertEqual(error.exception.outcome,'unknown')
        self.assertEqual([c[0] for c in proxy.calls],['create_node','get_node'])

    def test_owner_readback_http_rejection_after_create_is_still_unknown(self):
        api,proxy,_,_=self.api()
        def read(node):raise HttpError(403)
        proxy.get_node=read
        with self.assertRaises(ApiFailure) as caught:api.create_node(id='SYN',owner='a'*32)
        self.assertEqual(caught.exception.outcome,'unknown')
        self.assertEqual([c[0] for c in proxy.calls],['create_node'])

    def test_raw_sdk_endpoints_preserve_soft_power_timeout_and_raid_body(self):
        api,proxy,_,_=self.api()
        api.set_node_power_state('SYN','soft power off',timeout=300)
        self.assertEqual(proxy.calls[-1],('put',('/nodes/SYN/states/power',),{'json':{'target':'soft power off','timeout':300},'microversion':'1.95'}))
        api.set_node_power_state('SYN','power on')
        self.assertEqual(proxy.calls[-1],('put',('/nodes/SYN/states/power',),{'json':{'target':'power on'},'microversion':'1.95'}))
        api.set_node_raid_config('SYN',{'logical_disks':[]})
        self.assertEqual(proxy.calls[-1][1],('/nodes/SYN/states/raid',))
        api.attach_vif_to_node('SYN','V',port_id='P')
        self.assertEqual(proxy.calls[-1][2],{'port_id':'P','retry_on_conflict':False})

    def test_no_api_wait_option(self):
        api,proxy,sessions,_=self.api()
        with self.assertRaises(ApiFailure):api.set_node_provision_state('SYN','clean',wait=True)
        self.assertEqual(proxy.calls,[]);self.assertEqual(sessions,[])

    def test_full_sdk_node_is_not_returned_as_engine_submit_receipt(self):
        api,proxy,_,_=self.api()
        proxy.set_node_provision_state=lambda *a,**kw:{'driver_info':{'password':'SYN-SECRET'},'instance_info':{'configdrive':'SYN-PRIVATE'}}
        self.assertIsNone(api.set_node_provision_state('SYN','manage'))

class SyncEngine:
    def __init__(self):self.calls=[]
    def step(self,job,name,**kw):
        self.calls.append({'job':job,'name':name,**kw})
        try:
            accepted=kw['submit']();observed=kw['read']()
            if kw.get('on_poll'):kw['on_poll'](observed)
            done=kw['done'](observed)
            return {'outcome':'done' if done is True else 'failed' if isinstance(done,str) else 'timeout',
                    'observed':observed,'submit':accepted,'reason':done if isinstance(done,str) else None,
                    'writeApplied':True,'writesStarted':True}
        except ApiFailure as e:return {'outcome':'failed' if e.outcome=='rejected' else 'unknown',
                    'observed':{},'submit':None,'reason':str(e),
                    'writeApplied':False if e.outcome=='rejected' else None,'writesStarted':e.outcome!='rejected'}

def node():
    return {'id':'SYN','uuid':'SYN','name':'SYN','provision_state':'manageable',
            'target_provision_state':None,'power_state':'power off','target_power_state':None,'last_error':None}

class FlowContract(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.api=FakeOpenStack(nodes=[node()]);self.engine=SyncEngine()
        for key,value in [('_API',self.api),('_ENGINE',self.engine),('_JOB_ID','SYN-JOB'),('_PROFILE',None),('_STEP_SEQ',0),('BATCH',Path(self.temp.name)),('SEQ',0),('WRITES',False)]:
            p=patch.object(remote,key,value);p.start();self.addCleanup(p.stop)

    def test_power_verbs_map_to_fixed_ironic_targets(self):
        sent=[]
        real=self.api.set_node_power_state
        def record(node,target,timeout=None):sent.append((target,timeout));return real(node,target,timeout=timeout)
        with patch.object(self.api,'set_node_power_state',record):
            for start,args,target,timeout,deadline,end in [
                ('power off',('on',),'power on',None,300,'power on'),
                ('power on',('reboot',),'rebooting',None,300,'power on'),
                ('power on',('reboot','--soft','--power-timeout','300'),'soft rebooting',300,360,'power on'),
                ('power on',('off',),'power off',None,300,'power off')]:
                self.api.external_change('SYN',power_state=start)
                remote.api_call('ironic','baremetal','node','power',args[0],'SYN',*args[1:],write=True)
                self.assertEqual(sent[-1],(target,timeout))
                self.assertEqual(self.engine.calls[-1]['deadline_s'],deadline)
                self.assertEqual(self.api.get_node('SYN')['power_state'],end)
        with self.assertRaises(RuntimeError):remote.api_call('ironic','baremetal','node','power','on','SYN','--soft',write=True)

    def test_power_change_guards_state_and_check_never_writes(self):
        p={'nodeUuid':'SYN','nodeName':'SYN'}
        with patch.object(remote,'_EMIT',lambda e:None):
            self.assertEqual(remote.power_change(p,'on')['power']['powerState'],'power on')
            self.assertEqual(remote.WRITES,True)
            with self.assertRaisesRegex(RuntimeError,'POWER_STATE_CHANGED'):remote.power_change(p,'on')
            # disable_power_off is lifted only around the power off and restored afterwards.
            self.api.external_change('SYN',disable_power_off=True)
            self.assertEqual(remote.power_change(p,'off')['power']['powerState'],'power off')
            self.assertIs(self.api.get_node('SYN')['disable_power_off'],True)
            patches=[c['args'][1] for c in self.api.calls if c['op']=='patch_node']
            self.assertEqual([x['value'] for patch_ in patches[-2:] for x in patch_ if x['path']=='/disable_power_off'],[False,True])
            self.assertEqual(remote.power_change(p,'on')['power']['powerState'],'power on')
            self.assertEqual(remote.power_change(p,'soft-reboot')['power']['powerState'],'power on')
            self.api.external_change('SYN',provision_state='deploying',target_provision_state='active')
            with self.assertRaisesRegex(RuntimeError,'POWER_NODE_NOT_IDLE'):remote.power_change(p,'reboot')
            self.api.external_change('SYN',target_power_state='power off')
            with self.assertRaisesRegex(RuntimeError,'POWER_TRANSITION_IN_PROGRESS'):remote.power_change(p,'check')
            self.api.external_change('SYN',target_power_state=None)
            calls=len(self.engine.calls);remote.WRITES=False
            self.assertEqual(remote.power_change(p,'check')['power']['powerState'],'power on')
            self.assertEqual((len(self.engine.calls),remote.WRITES),(calls,False))
            with self.assertRaisesRegex(RuntimeError,'POWER_TARGET_INVALID'):remote.power_change(p,'hibernate')

    def test_graceful_off_falls_back_to_hard_off_only_when_confirmed(self):
        p={'nodeUuid':'SYN','nodeName':'SYN'}
        real=self.api.set_node_power_state
        def ignore_acpi(node,target,timeout=None):
            # Ironic gives up on a soft power off the OS ignored: host stays on, last_error set.
            if target=='soft power off':return self.api._call('set_node_power_state',lambda:self.api._node(node).update(last_error='SYN soft power off timed out'),node,target,timeout=timeout)
            return real(node,target,timeout=timeout)
        with patch.object(self.api,'set_node_power_state',ignore_acpi),patch.object(remote,'_EMIT',lambda e:None):
            self.api.external_change('SYN',power_state='power on')
            with patch.object(remote,'_FORCE_OFF_FALLBACK',False),self.assertRaises(remote.CliFailure):remote.graceful_off(p,'')
            self.assertEqual(self.api.get_node('SYN')['power_state'],'power on')
            with patch.object(remote,'_FORCE_OFF_FALLBACK',True):remote.graceful_off(p,'')
            node=self.api.get_node('SYN')
            self.assertEqual((node['power_state'],node['last_error']),('power off',None))
            targets=[c['args'][1] for c in self.api.calls if c['op']=='set_node_power_state']
            self.assertEqual(targets[-3:],['soft power off','soft power off','power off'])

    def test_unlocked_power_off_failure_is_unknown_and_restores_the_lock(self):
        p={'nodeUuid':'SYN','nodeName':'SYN'}
        self.api.external_change('SYN',power_state='power on',provision_state='active',disable_power_off=True)
        def fail(node,target,timeout=None):
            raise ApiFailure('CLI_WRITE_RESULT_UNCERTAIN','set_node_power_state',write=True,outcome='unknown')
        with patch.object(self.api,'set_node_power_state',fail),patch.object(remote,'_EMIT',lambda e:None):
            with self.assertRaises(remote.CliFailure) as caught:remote.power_change(p,'off')
        self.assertEqual(caught.exception.outcome,'unknown')
        self.assertIsNone(remote._LAST_STEP)
        self.assertIs(self.api.get_node('SYN')['disable_power_off'],True)

    def test_lock_is_not_restored_mid_transition_and_check_restores_it_later(self):
        p={'nodeUuid':'SYN','nodeName':'SYN'}
        self.api.external_change('SYN',power_state='power on',provision_state='active',disable_power_off=True)
        def in_progress(node,target,timeout=None):
            return self.api._call('set_node_power_state',lambda:self.api._node(node).update(target_power_state='power off'),node,target,timeout=timeout)
        with patch.object(self.api,'set_node_power_state',in_progress),patch.object(remote,'_EMIT',lambda e:None):
            with self.assertRaises(remote.CliFailure) as caught:remote.power_change(p,'off')
        self.assertEqual(caught.exception.outcome,'unknown')
        self.assertIn('POWER_OFF_LOCK_RESTORE_UNCERTAIN',str(caught.exception))
        self.assertIs(self.api.get_node('SYN')['disable_power_off'],False)   # never patched mid-transition
        self.api.external_change('SYN',target_power_state=None,power_state='power off')
        with patch.object(remote,'_EMIT',lambda e:None):
            self.assertEqual(remote.power_change(p,'check')['power']['powerState'],'power off')
        self.assertIs(self.api.get_node('SYN')['disable_power_off'],True)

    def test_stale_last_error_does_not_fail_a_power_wait(self):
        # Ironic has not picked the request up yet: host still on, old error still set.
        self.api.external_change('SYN',power_state='power on',last_error='SYN earlier soft off timed out')
        def not_yet(node,target,timeout=None):return self.api._call('set_node_power_state',lambda:None,node,target,timeout=timeout)
        with patch.object(self.api,'set_node_power_state',not_yet),patch.object(remote,'_EMIT',lambda e:None):
            with self.assertRaises(remote.CliFailure) as caught:
                remote.api_call('ironic','baremetal','node','power','off','SYN',write=True)
        self.assertEqual(caught.exception.outcome,'timeout')   # unknown, not a false 'failed'

    def test_wait_deadlines_map_to_engine_only(self):
        for verb,deadline in [('manage',300),('provide',300),('undeploy',1800)]:
            remote.api_call('ironic','baremetal','node',verb,'SYN','--wait',str(deadline),write=True)
            self.assertEqual(self.engine.calls[-1]['deadline_s'],deadline)
            self.assertEqual(self.engine.calls[-1]['poll_s'],15)
        for deadline in (1800,5400,57600):
            path=Path(self.temp.name)/('clean-'+str(deadline)+'.json');path.write_text('[]')
            remote.api_call('ironic','baremetal','node','clean','SYN','--clean-steps',str(path),'--wait',str(deadline),write=True)
            self.assertEqual(self.engine.calls[-1]['deadline_s'],deadline)
        self.api.external_change('SYN',power_state='power on')
        remote.api_call('ironic','baremetal','node','power','off','SYN','--soft','--power-timeout','300',write=True)
        # Ironic's own 300 s soft-off timeout plus a minute to observe its outcome.
        self.assertEqual(self.engine.calls[-1]['deadline_s'],360)
        self.api.external_change('SYN',provision_state='active')
        remote.wait_deployed({'nodeUuid':'SYN'})
        self.assertEqual(self.engine.calls[-1]['deadline_s'],7200)
        self.assertEqual(self.engine.calls[-1]['poll_s'],8)

    def test_timeout_is_unknown_and_never_submits_twice(self):
        self.api.inject('set_node_provision_state',outcome='unknown',kind='timeout',after=True)
        with self.assertRaises(remote.CliFailure):remote.api_call('ironic','baremetal','node','manage','SYN','--wait','300',write=True)
        self.assertEqual(len([c for c in self.api.calls if c['write']]),1)
        self.assertEqual(len(self.engine.calls),1)
        self.assertTrue(remote.WRITES)
        self.assertFalse(self.engine.calls[0]['intent']['automatic_retry'])

    def test_missing_receipt_blocks_sdk_call(self):
        with patch.object(remote,'BATCH',None):
            with self.assertRaisesRegex(RuntimeError,'NO_OPERATION_RECEIPT'):remote.api_call('ironic','baremetal','node','set','SYN','--enable-power-off',write=True)
        self.assertFalse(self.api.calls)

    def test_fake_duplicate_creation_and_external_change_are_visible(self):
        self.api.create_node(id='NEW',owner='a'*32)
        with self.assertRaises(ApiFailure):self.api.create_node(id='NEW',owner='a'*32)
        self.api.external_change('SYN',name='DRIFT')
        with patch.object(remote,'_PROFILE',{'nodeUuid':'SYN','nodeName':'SYN'}):
            with self.assertRaisesRegex(RuntimeError,'NODE_IDENTITY_CHANGED'):
                remote.wait_state('SYN','manageable',deadline_s=300,submit=lambda:None,name='readback')

    def test_report_source_is_injected_and_direct_mode_cannot_ssh(self):
        source=SimpleNamespace(conductor=lambda p,code:b'SYNTHETIC')
        with patch.object(remote,'_REPORT_SOURCE',source):self.assertEqual(remote.conductor({},'SYN'),b'SYNTHETIC')
        with patch.object(remote,'_REPORT_SOURCE',None),patch.object(remote.subprocess,'run') as ssh:
            with self.assertRaisesRegex(RuntimeError,'REPORT_SOURCE_REQUIRED'):remote.conductor({},'SYN')
            ssh.assert_not_called()

    def test_engine_observation_cannot_persist_driver_secrets_or_configdrive(self):
        self.api.external_change('SYN',driver_info={'password':'SYN-SECRET'},
                                 instance_info={'configdrive':'SYN-PRIVATE'})
        result=remote.wait_state('SYN','manageable',deadline_s=300,submit=lambda:None,name='readback')
        self.assertNotIn('SYN-SECRET',json.dumps(result));self.assertNotIn('SYN-PRIVATE',json.dumps(result))
        self.assertNotIn('driver_info',result['observed']);self.assertNotIn('instance_info',result['observed'])

    def test_i1_snapshot_returns_payload_and_restores_injected_context(self):
        from test_remote import profile,node as complete_node
        p=profile();p.update(registeredNode=True,inventoryOnly=True,bmcAddress='https://192.0.2.12',redfishSystemId='/SYN')
        n=complete_node(p);n['driver_info'].update(redfish_address=p['bmcAddress'],redfish_system_id=p['redfishSystemId'])
        api=FakeOpenStack(nodes=[n],ports=[{'id':'SYN-P','node_id':p['nodeUuid'],'address':p['mac']}])
        events=[]
        result=remote.run({'profile':p,'action':'snapshot'},api=api,engine=self.engine,emit=events.append)
        self.assertTrue(result['ok'],result);self.assertFalse(result['writesStarted'])
        self.assertIs(remote._API,self.api)
        self.assertNotIn('DO-NOT-LEAK',json.dumps(result))
        expected=result['snapshot'];api.external_change(p['nodeUuid'],maintenance=True)
        result=remote.run({'profile':p,'action':'prepare','authorized':True,'exclusiveWindow':True,'expected':expected},api=api,engine=self.engine,emit=events.append)
        self.assertEqual(result['reason'],'LIVE_STATE_DRIFTED');self.assertFalse(result['writesStarted'])
        self.assertFalse(any(c['write'] for c in api.calls))

    def test_rest_node_console_and_protection_fields_reach_the_removal_check(self):
        # Ironic REST says console_enabled/protected; the removal check reads the SDK names.
        from openstack_api import normalize_node
        n=normalize_node({'uuid':'SYN','console_enabled':False,'protected':False})
        self.assertIs(n['is_console_enabled'],False);self.assertIs(n['is_protected'],False)
        n=normalize_node({'uuid':'SYN','console_enabled':True,'protected':True})
        self.assertIs(n['is_console_enabled'],True);self.assertIs(n['is_protected'],True)

    def decommission_rig(self,state='available',power='power off'):
        p={'nodeUuid':'SYN','nodeName':'SYN','mac':'02:00:00:00:00:30','ip':'192.0.2.30','network':'NET','subnet':'SUB','project':'PRJ'}
        self.api.node_data['SYN']={**node(),'provision_state':state,'power_state':power,'maintenance':False,'reservation':None,
            'allocation_uuid':None,'instance_uuid':None,'clean_step':{},'deploy_step':{},'raid_config':{},'target_raid_config':{},
            'automated_clean':False,'disable_power_off':False,'instance_info':{},'properties':{},'driver_info':{},'deploy_interface':'direct',
            'console_enabled':False,'protected':False}
        self.api.port_data['PP']={'id':'PP','node_id':'SYN','address':p['mac']}
        self.api.vifs['SYN']=['11111111-1111-4111-8111-111111111111']
        fixed={'network_id':'NET','project_id':'PRJ','fixed_ips':[{'subnet_id':'SUB','ip_address':p['ip']}],'binding_vnic_type':'baremetal','binding_host_id':None,'mac_address':p['mac']}
        self.api.network_port_data={
            '11111111-1111-4111-8111-111111111111':{'id':'11111111-1111-4111-8111-111111111111','device_id':'',**fixed},
            'CLEAN':{'id':'CLEAN','device_id':'SYN','network_id':'SVC','project_id':'SERVICE','fixed_ips':[{'subnet_id':'S2','ip_address':'192.0.2.27'}],'binding_vnic_type':'baremetal','binding_host_id':None},
            'OTHER':{'id':'OTHER','device_id':'OTHER-NODE','network_id':'NET','project_id':'PRJ','fixed_ips':[{'subnet_id':'SUB','ip_address':'192.0.2.31'}],'binding_vnic_type':'baremetal','binding_host_id':None}}
        return p

    def test_decommission_detaches_vif_deletes_node_ports_then_the_ironic_record(self):
        p=self.decommission_rig()
        states=[]
        real_delete=self.api.delete_node
        def delete(node,ignore_missing=False):
            n=self.api.node_data[node];states.append((n['provision_state'],n['power_state'],list(self.api.vifs.get(node,[]))))
            return real_delete(node,ignore_missing=ignore_missing)
        with patch.object(self.api,'delete_node',delete),patch.object(remote,'_EMIT',lambda e:None):result=remote.decommission(p)
        self.assertTrue(result['deleted'])
        self.assertEqual(states,[('manageable','power off',[])])   # deleted only once tidied up
        self.assertEqual(sorted(result['deletedPorts']),sorted(['11111111-1111-4111-8111-111111111111','CLEAN']))
        self.assertEqual(result['leftoverPorts'],[])
        self.assertEqual(list(self.api.network_port_data),['OTHER'])   # another node's port is untouched
        self.assertNotIn('SYN',self.api.node_data);self.assertEqual(self.api.port_data,{})
        self.assertNotIn('set_node_power_state',[c['op'] for c in self.api.calls])
        writes=[c['op'] for c in self.api.calls if c['write']]
        self.assertLess(writes.index('detach_vif_from_node'),writes.index('delete_network_port'))
        self.assertEqual(writes[-2:],['set_node_provision_state','delete_node'])

    def test_decommission_reports_a_forbidden_orphan_port_and_stops_on_foreign_or_busy_state(self):
        p=self.decommission_rig()
        real=self.api.delete_network_port
        def forbid_clean(port):
            if port=='CLEAN':raise ApiFailure('http','delete_network_port',write=True,outcome='rejected')
            return real(port)
        with patch.object(self.api,'delete_network_port',forbid_clean),patch.object(remote,'_EMIT',lambda e:None):
            result=remote.decommission(p)
        self.assertEqual(result['leftoverPorts'],['CLEAN'])
        self.assertNotIn('SYN',self.api.node_data)
        # A fixed-IP port bound to another host is never deleted.
        p=self.decommission_rig();self.api.network_port_data['11111111-1111-4111-8111-111111111111']['binding_host_id']='OTHER-HOST'
        with patch.object(remote,'_EMIT',lambda e:None),self.assertRaisesRegex(RuntimeError,'PORT_ALREADY_BOUND'):remote.decommission(p)
        self.assertIn('11111111-1111-4111-8111-111111111111',self.api.network_port_data)
        p=self.decommission_rig(power='power on')
        with patch.object(remote,'_EMIT',lambda e:None),self.assertRaisesRegex(RuntimeError,'DECOMMISSION_REQUIRES_IDLE_OFF'):remote.decommission(p)
        self.assertEqual(self.api.vifs['SYN'],['11111111-1111-4111-8111-111111111111'])

    def test_decommission_delete_is_unknown_when_absence_cannot_be_confirmed_and_enrollment_records_skip_tidy_up(self):
        p=self.decommission_rig()
        with patch.object(self.api,'delete_node',lambda node,ignore_missing=False:None),patch.object(remote,'_EMIT',lambda e:None):
            with self.assertRaises(remote.CliFailure) as caught:remote.decommission(p)
        self.assertEqual(caught.exception.outcome,'unknown')
        # Console or protection on: nothing is deleted.
        p=self.decommission_rig();self.api.node_data['SYN']['console_enabled']=True
        with patch.object(remote,'_EMIT',lambda e:None),self.assertRaisesRegex(RuntimeError,'NODE_CONSOLE_OR_PROTECTION_ACTIVE'):remote.decommission(p)
        self.assertIn('SYN',self.api.node_data)
        # A never-managed enrollment record of a discovery node: deleted without network steps.
        p=self.decommission_rig(state='enroll',power=None);self.api.vifs['SYN']=[];self.api.network_port_data={}
        with patch.object(remote,'_EMIT',lambda e:None):
            with self.assertRaisesRegex(RuntimeError,'NODE_'):remote.decommission(p)   # not allowed outside discovery
            self.assertTrue(remote.decommission(p,enrollment_allowed=True)['deleted'])
        self.assertNotIn('SYN',self.api.node_data)

    def test_deleted_node_port_query_404_is_rechecked_unfiltered(self):
        p=self.decommission_rig();self.api.node_data.pop('SYN');self.api.port_data={}
        def ports(details=False,**query):
            if query.get('node_id'):raise ApiFailure('http','ports')
            return []
        with patch.object(self.api,'ports',ports):self.assertTrue(remote.node_record_absent(p))

    def test_direct_deploy_uses_i2_and_stable_disk_hint_not_remote_kit_executor(self):
        p={'nodeUuid':'SYN','nodeName':'SYN','kernel':'K','ramdisk':'R',
           'disks':[{'wwn':'eui.SYN','serial':'SYN-SERIAL'}]}
        n={**node(),'provision_state':'available','maintenance':False,'reservation':None,'allocation_uuid':None,
           'instance_uuid':None,'clean_step':{},'deploy_step':{},'raid_config':{},'target_raid_config':{},
           'automated_clean':False,'disable_power_off':False,'instance_info':{},'properties':{},
           'driver_info':{'deploy_kernel':'K','deploy_ramdisk':'R'},'deploy_interface':'direct'}
        self.api.node_data['SYN']=n;self.api.vifs['SYN']=['V']
        image={'id':'IMAGE','sha512':'a'*128}
        with patch.object(remote,'read_image',return_value=image):
            result=remote.deploy_direct_api(p,image,n,[{'ID':'V'}],'eui.SYN',{'plan_sha256':'SYN-SHA'},b'{"meta_data":{"uuid":"SYN"}}')
        self.assertFalse(result['osAccepted'])
        self.assertEqual(self.api.node_data['SYN']['properties']['root_device'],{'wwn':'eui.SYN','serial':'SYN-SERIAL'})
        self.assertEqual(self.engine.calls[-1]['deadline_s'],7200)
        self.assertEqual([c['op'] for c in self.api.calls if c['write']],['patch_node','patch_node','set_node_provision_state'])

    def test_onboarding_i1_owner_is_checked_before_port_creation(self):
        identity={'nodeUuid':str(uuid.uuid4()),'nodeName':'syn-new','displayName':'SYN','mac':'02:00:00:00:11:22',
                  'bmcAddress':'https://192.168.100.12','bmcUsername':'SYN','bmcPassword':'SYN-SECRET',
                  'redfishSystemId':'/redfish/v1/Systems/Self','ip':'192.168.101.25','verifyCa':False,'bootInterface':'ipxe'}
        request={'action':'enroll-node','authorized':True,'identity':identity,'profile':{'kernel':str(uuid.uuid4()),'ramdisk':str(uuid.uuid4())},'receiptRoot':str(Path(self.temp.name)/'onboard')}
        api=FakeOpenStack(project_id='a'*32)
        result=onboarding.run(request,api=api,engine=self.engine,emit=lambda e:None)
        self.assertTrue(result['ok'],result)
        self.assertEqual(api.node_data[identity['nodeUuid']]['owner'],'a'*32)
        ops=[c['op'] for c in api.calls]
        self.assertLess(ops.index('create_node'),ops.index('create_port'))
        self.assertNotIn('SYN-SECRET',json.dumps(result))

    def test_onboarding_owner_is_credential_project_even_if_template_names_network_project(self):
        identity={'nodeUuid':str(uuid.uuid4()),'nodeName':'syn-tpl','displayName':'SYN','mac':'02:00:00:00:11:33',
                  'bmcAddress':'https://192.168.100.13','bmcUsername':'SYN','bmcPassword':'SYN-SECRET',
                  'redfishSystemId':'/redfish/v1/Systems/Self','ip':'192.168.101.26','verifyCa':False,'bootInterface':'ipxe'}
        profile={'kernel':str(uuid.uuid4()),'ramdisk':str(uuid.uuid4()),'project':'b'*32}  # network owner, not the node owner
        request={'action':'enroll-node','authorized':True,'identity':identity,'profile':profile,'receiptRoot':str(Path(self.temp.name)/'onboard2')}
        api=FakeOpenStack(project_id='a'*32)
        result=onboarding.run(request,api=api,engine=self.engine,emit=lambda e:None)
        self.assertTrue(result['ok'],result)
        self.assertEqual(api.node_data[identity['nodeUuid']]['owner'],'a'*32)
        self.assertEqual(profile['project'],'b'*32)  # caller's profile is not mutated

    def test_onboarding_reports_fixed_reason_codes_instead_of_generic_unavailable(self):
        class Broken:
            @property
            def project_id(self):raise onboarding.RegistrationError('ENROLLMENT_OWNER_REQUIRED')
        result=onboarding.run({'action':'resolve-enrollment','identity':{},'profile':{}},api=Broken(),engine=self.engine,emit=lambda e:None)
        self.assertEqual(result['reason'],'ENROLLMENT_OWNER_REQUIRED')
        class Exploding:
            @property
            def project_id(self):raise RuntimeError('provider says SYN-SECRET')
        result=onboarding.run({'action':'resolve-enrollment','identity':{},'profile':{}},api=Exploding(),engine=self.engine,emit=lambda e:None)
        self.assertEqual(result['reason'],'ENROLLMENT_SERVICE_UNAVAILABLE')
        self.assertNotIn('SYN-SECRET',json.dumps(result))


class RoundTwo(unittest.TestCase):
    setUp=FlowContract.setUp
    def upload(self):
        return {'endpoint':'http://reports.invalid','runs':{
            'inspect':{'runId':str(uuid.uuid4()),'tokens':{'inventory':uuid.uuid4().hex+uuid.uuid4().hex}},
            'erase':{'runId':str(uuid.uuid4()),'tokens':{'erase':uuid.uuid4().hex+uuid.uuid4().hex}}}}

    def execute_clean(self,source_factory,erase=True,extra_main=None):
        from test_remote import profile,node as complete_node,inventory
        p=profile();upload=self.upload();events=[];calls=[]
        self.engine.runs_dir=Path(self.temp.name)
        self.api.node_data[p['nodeUuid']]=complete_node(p)
        report=inventory(p)['report']
        report['run_id']=upload['runs']['erase']['runId'] if erase and 'inventory' in upload['runs']['erase']['tokens'] else upload['runs']['inspect']['runId']
        er={'node_uuid':p['nodeUuid'],'run_id':upload['runs']['erase']['runId'],
            'status':'completed','erase_executed':True,'results':[{'wwn':d['wwn'],'status':'completed',
            'method':'nvme_format_user_data_erase',  # test_remote.profile() disks are NVMe (T174)
            'evidence':{'command_exit':0,'partition_check':'empty','signature_check':'empty'}} for d in p['disks']]}
        source=source_factory(report,er,calls)
        def main(request):
            remote.BATCH=remote.receipt_root()/('job-'+str(uuid.uuid4()))
            remote.BATCH.mkdir()
            if extra_main:extra_main(upload)
            result=remote.clean(p,erase,inventory(p))
            return {'ok':True,'result':result,'receiptDirectory':str(remote.BATCH)}
        with patch.object(remote,'main',main),patch.object(remote,'manageable'),patch.object(remote,'release_recycle_vif'),patch.object(remote,'set_clean_policy'):
            result=remote.run({'profile':p,'jobId':str(uuid.uuid4()),'reportUpload':upload},api=self.api,engine=self.engine,emit=events.append,report_source=source)
        return result,upload,events,calls

    def test_upload_run_ids_and_tokens_only_reach_clean_api(self):
        source=lambda inv,er,calls:SimpleNamespace(read=lambda n,r,k:calls.append((n,r,k)) or (inv if k=='inventory' else er))
        result,upload,events,calls=self.execute_clean(source)
        self.assertTrue(result['ok'],result)
        submit=[c for c in self.api.calls if c['op']=='set_node_provision_state']
        self.assertEqual(len(submit),1)
        steps=submit[0]['kwargs']['clean_steps']
        self.assertEqual([x['args']['run_id'] for x in steps],[upload['runs']['erase']['runId'],upload['runs']['inspect']['runId']])
        self.assertEqual(steps[0]['args']['report_upload']['tokens'],upload['runs']['erase']['tokens'])
        self.assertEqual(steps[1]['args']['report_upload']['endpoint'],upload['endpoint'])
        self.assertNotIn('report_token',steps[0]['args']);self.assertNotIn('report_endpoint',steps[0]['args'])
        files=''.join(p.read_text() for p in Path(self.temp.name).rglob('*.json'))
        import hashlib
        for item in upload['runs'].values():
            for token in item['tokens'].values():
                self.assertNotIn(token,files+json.dumps(events)+json.dumps(result))
                self.assertIn(hashlib.sha256(token.encode()).hexdigest()[:12],files)
        self.assertEqual([x[2] for x in calls],['inventory','erase'])
        self.assertTrue(Path(result['receiptDirectory']).is_relative_to(self.engine.runs_dir))

    def test_missing_inventory_and_erase_keep_original_reason_codes(self):
        for kind,reason in [('inventory','MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND'),('erase','ERASE_COMPLETION_REPORT_MISSING')]:
            with self.subTest(kind=kind):
                source=lambda inv,er,calls:SimpleNamespace(read=lambda n,r,k:None if k==kind else inv if k=='inventory' else er)
                result,_,_,_=self.execute_clean(source)
                self.assertFalse(result['ok']);self.assertEqual(result['reason'],reason)
                self.assertTrue(result['writesStarted']);self.assertEqual(result['outcome'],'failed')

    def test_controller_erase_run_shares_upload_object_and_accepts_i6_envelope(self):
        from test_remote import digest
        upload=self.upload();upload['runs'].pop('inspect')
        upload['runs']['erase']['tokens']['inventory']=uuid.uuid4().hex+uuid.uuid4().hex
        source=lambda inv,er,calls:SimpleNamespace(read=lambda n,r,k:{'report':inv if k=='inventory' else er,
            'sha256':digest(inv if k=='inventory' else er),'channel':'upload'})
        with patch.object(self,'upload',return_value=upload):result,_,_,_=self.execute_clean(source)
        self.assertTrue(result['ok'],result)
        steps=[c for c in self.api.calls if c['op']=='set_node_provision_state'][0]['kwargs']['clean_steps']
        self.assertEqual(steps[0]['args']['run_id'],steps[1]['args']['run_id'])
        self.assertEqual(steps[0]['args']['report_upload'],steps[1]['args']['report_upload'])

    def test_upload_endpoint_uuid_and_token_format_rejected_before_main(self):
        for endpoint in ('http://host/path','http://u:p@host','http://host?x=1','http://host/#x','file:///tmp','http://host:bad'):
            upload=self.upload();upload['endpoint']=endpoint
            with self.subTest(endpoint=endpoint),patch.object(remote,'main') as main:
                result=remote.run({'reportUpload':upload},api=self.api,engine=self.engine,emit=lambda e:None)
                self.assertFalse(result['ok']);self.assertFalse(result['writesStarted']);main.assert_not_called()
        for key,value in [('runId',uuid.uuid4().hex),('tokens',{'inventory':'BAD'})]:
            upload=self.upload();upload['runs']['inspect'][key]=value
            with self.subTest(key=key),patch.object(remote,'main') as main:
                result=remote.run({'reportUpload':upload},api=self.api,engine=self.engine,emit=lambda e:None)
                self.assertFalse(result['ok']);main.assert_not_called()
        for malformed in ({'endpoint':'http://reports.invalid','runs':[]},
                          {'endpoint':'http://reports.invalid','runs':{'inspect':'BAD'}},
                          {'endpoint':'http://reports.invalid','runs':{'inspect':{'runId':str(uuid.uuid4()),'tokens':[]}}}):
            with self.subTest(malformed=malformed),patch.object(remote,'main') as main:
                result=remote.run({'reportUpload':malformed},api=self.api,engine=self.engine,emit=lambda e:None)
                self.assertFalse(result['ok']);main.assert_not_called()

    def test_retry_run_and_raid_run_use_preissued_upload_bindings(self):
        upload=self.upload();upload['runs']['retry_inspect']={'runId':str(uuid.uuid4()),'tokens':{'inventory':uuid.uuid4().hex+uuid.uuid4().hex}}
        upload['runs']['raid']={'runId':str(uuid.uuid4()),'tokens':{'inventory':uuid.uuid4().hex+uuid.uuid4().hex,'os_raid':uuid.uuid4().hex+uuid.uuid4().hex}}
        with patch.object(remote,'_REPORT_UPLOAD',upload),patch.object(remote,'_UPLOAD_USED',set()):
            for kind in ('retry_inspect','raid'):
                run=remote.upload_run(kind);args=remote.upload_args(kind,'inventory',run)
                self.assertEqual(run,upload['runs'][kind]['runId'])
                self.assertEqual(args['report_upload']['tokens'],upload['runs'][kind]['tokens'])
            with self.assertRaisesRegex(RuntimeError,'REPORT_UPLOAD_RUN_ALREADY_USED'):remote.upload_run('raid')

    def test_report_mismatch_records_suspected_forgery_without_exception_text(self):
        class ReportMismatch(RuntimeError):pass
        def source(inv,er,calls):
            def read(n,r,k):
                if k=='inventory':return inv
                raise ReportMismatch('SYN-PROVIDER-PRIVATE')
            return SimpleNamespace(read=read)
        result,_,_,_=self.execute_clean(source)
        self.assertFalse(result['ok']);self.assertIn('REPORT_MISMATCH',result['reason'])
        files=list(Path(self.temp.name).rglob('report-mismatch.json'))
        self.assertEqual(len(files),1)
        self.assertTrue(json.loads(files[0].read_text())['suspected_forgery_or_inconsistency'])
        self.assertNotIn('SYN-PROVIDER-PRIVATE',json.dumps(result)+files[0].read_text())

    def test_r12_unavailable_reader_fails_closed_with_explicit_reason_and_no_retry(self):
        from report_source import ReportMismatch
        def source(inv,er,calls):
            def read(n,r,k):
                calls.append((n,r,k))
                if k=='inventory':return inv
                raise ReportMismatch('REPORT_CROSS_CHECK_UNAVAILABLE',n,r,k)
            return SimpleNamespace(read=read,conductor_reader=None,cross_check=True)
        result,_,events,calls=self.execute_clean(source)
        self.assertFalse(result['ok']);self.assertEqual(result['reason'],'REPORT_CROSS_CHECK_UNAVAILABLE')
        self.assertFalse(result['automatic_retry'])
        self.assertEqual(len([c for c in self.api.calls if c['op']=='set_node_provision_state']),1)
        self.assertEqual([c[2] for c in calls],['inventory','erase'])
        self.assertTrue(any('HAProxy TLS' in e['message'] and e['kind']=='error' for e in events))
        files=list(Path(self.temp.name).rglob('report-cross-check-unavailable.json'))
        self.assertEqual(len(files),1)
        receipt=json.loads(files[0].read_text());self.assertTrue(receipt['verification_blocked'])
        self.assertFalse(receipt['automatic_retry'])
        self.assertEqual(list(Path(self.temp.name).rglob('report-mismatch.json')),[])

    def test_token_is_redacted_in_events_receipts_and_exception_string(self):
        source=lambda inv,er,calls:SimpleNamespace(read=lambda n,r,k:inv if k=='inventory' else er)
        def fail(upload):
            token=upload['runs']['inspect']['tokens']['inventory']
            remote.event('provider echoed '+token)
            remote.save(remote.BATCH/'test.json',{'nested':[token],token:'echoed-key'})
            raise RuntimeError('failure '+token)
        result,upload,events,_=self.execute_clean(source,extra_main=fail)
        evidence=''.join(p.read_text() for p in Path(self.temp.name).rglob('*.json'))+json.dumps(events)+json.dumps(result)
        self.assertFalse(result['ok'])
        for item in upload['runs'].values():
            for token in item['tokens'].values():self.assertNotIn(token,evidence)

    def test_upload_absent_retains_generated_uuid_and_legacy_report_source(self):
        from test_remote import profile,inventory
        p=profile();artifact=inventory(p);seen=[]
        with patch.object(remote,'_REPORT_UPLOAD',None),patch.object(remote,'_REPORT_SOURCE',SimpleNamespace(archive_inventory=lambda p,r,t:(artifact,'SYN.tar'))),patch.object(remote,'manageable'),patch.object(remote,'release_recycle_vif'),patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call',side_effect=lambda *a,**k:seen.append(a)):
            result=remote.clean(p)
        path=Path(seen[0][seen[0].index('--clean-steps')+1]);step=json.loads(path.read_text())[0]
        self.assertEqual(str(uuid.UUID(step['args']['run_id'])),step['args']['run_id'])
        self.assertNotIn('report_token',step['args']);self.assertEqual(result['inventory'],artifact)

    def test_r4_each_result_row_reaches_i1_with_no_resubmit(self):
        cases=[('rejected','failed',False,False),('failed','failed',True,True),('unknown','unknown',True,None),('timeout','unknown',True,None)]
        for outcome,job,started,applied in cases:
            with self.subTest(outcome=outcome):
                engine=SyncEngine();engine.runs_dir=Path(self.temp.name)
                def step(jobid,name,**kw):
                    remote.WRITES=started
                    return {'outcome':'failed' if outcome=='rejected' else outcome,'writeApplied':applied,
                        'submit':{'accepted':True} if outcome=='failed' else None,
                        'reason':'OPENSTACK_WRITE_REJECTED' if outcome=='rejected' else 'observed failure'}
                engine.step=step
                def main(request):
                    remote.BATCH=Path(self.temp.name)/str(uuid.uuid4());remote.BATCH.mkdir()
                    return remote.wait_state('SYN','manageable',deadline_s=300,submit=lambda:None,name='manage')
                with patch.object(remote,'main',main):result=remote.run({},api=self.api,engine=engine,emit=lambda e:None)
                self.assertFalse(result['ok']);self.assertEqual(result['outcome'],job)
                self.assertEqual(result['writesStarted'],started);self.assertEqual(result['writeApplied'],applied)
                self.assertFalse(result['automatic_retry'])
        self.assertFalse(any(c['write'] for c in self.api.calls))

    def test_on_poll_only_emits_on_state_change_and_verify_is_after_done(self):
        events=[];order=[]
        def step(job,name,**kw):
            for state in ('cleaning','cleaning','clean wait','clean wait','manageable'):
                kw['on_poll']({'provision_state':state})
            order.append('engine-done')
            return {'outcome':'done','submit':None}
        def read(n):order.append('verify');return node()
        with patch.object(self.engine,'step',step),patch.object(self.api,'get_node',read),patch.object(remote,'_EMIT',events.append):
            remote.wait_state('SYN','manageable',deadline_s=1800,submit=lambda:None,name='clean')
        self.assertEqual([e['message'] for e in events],['Ironic 狀態：cleaning','Ironic 狀態：clean wait','Ironic 狀態：manageable'])
        self.assertEqual(order,['engine-done','verify'])
        self.assertEqual(self.engine.calls,[])

    def test_manage_from_clean_failed_keeps_last_error_and_only_the_recovered_one_is_tolerated(self):
        # Observed 2026-11-17: Ironic reached manageable but kept the clean-timeout last_error,
        # so the wait judged the confirmed manage as uncertain although it had succeeded.
        for recovered,ok in [(None,False),('SYN-CLEAN-TIMEOUT',True),('SYN-OTHER',False)]:
            with self.subTest(recovered=recovered):
                self.api.external_change('SYN',provision_state='clean failed',target_provision_state='manageable',
                                         last_error='SYN-CLEAN-TIMEOUT')
                with patch.object(remote,'_RECOVERED_ERROR',recovered):
                    if ok:
                        result=remote.api_call('ironic','baremetal','node','manage','SYN','--wait','300',write=True)
                        self.assertNotIn('SYN-CLEAN-TIMEOUT',json.dumps(result))
                    else:
                        with self.assertRaises(remote.CliFailure):
                            remote.api_call('ironic','baremetal','node','manage','SYN','--wait','300',write=True)
                node_now=self.api.get_node('SYN')
                self.assertEqual(node_now['provision_state'],'manageable')
                self.assertEqual(node_now['last_error'],'SYN-CLEAN-TIMEOUT')

    def test_engine_done_with_drifted_readback_is_not_success(self):
        self.api.external_change('SYN',provision_state='cleaning')
        with patch.object(self.engine,'step',return_value={'outcome':'done','submit':None}):
            with self.assertRaisesRegex(RuntimeError,'LIVE_STATE_DRIFTED'):
                remote.wait_state('SYN','manageable',deadline_s=300,submit=lambda:None,name='clean')

    def test_instance_info_dict_and_bool_are_not_json_strings(self):
        remote.api_call('ironic','baremetal','node','set','SYN','--instance-info','capabilities={"boot_option":"local"}','--instance-info','flag=true',write=True)
        info=self.api.node_data['SYN']['instance_info']
        self.assertEqual(info['capabilities'],{'boot_option':'local'});self.assertIs(info['flag'],True)

    def test_shared_ipa_passes_and_public_community_are_rejected(self):
        from test_remote import profile,node as complete_node
        p=profile();p.update(ramdiskSha512='b'*128,previousRamdisks=['OLD'],raidTargetBindingVersion='aidc-os-raid-target/v1')
        n=complete_node(p);n['driver_info']['deploy_ramdisk']='OLD'
        image={'id':p['ramdisk'],'status':'active','disk_format':'ari','properties':{'os_hash_algo':'sha512','os_hash_value':p['ramdiskSha512'],'ipa_os_raid_target_binding':'aidc-os-raid-target/v1','ipa_storage_candidate_version':'0.3.5'}}
        for visibility in ('private','shared','public','community'):
            with self.subTest(visibility=visibility),patch.object(remote,'api_call',return_value={**image,'visibility':visibility}):
                if visibility in ('private','shared'):
                    self.assertTrue(remote.ipa_update_needed(p,n));remote.check_native_raid_topology(p)
                else:
                    with self.assertRaisesRegex(RuntimeError,'FIXED_IPA_HASH_MISMATCH'):remote.ipa_update_needed(p,n)
                    with self.assertRaisesRegex(RuntimeError,'RAID_TARGET_IPA_CAPABILITY_OR_HASH_MISMATCH'):remote.check_native_raid_topology(p)

    def test_proof_lookups_use_engine_runs_directory(self):
        self.engine.runs_dir=Path(self.temp.name)/'demo-runs';self.engine.runs_dir.mkdir()
        self.assertEqual(remote.receipt_root(),self.engine.runs_dir)
        source=str(uuid.uuid4())
        with self.assertRaisesRegex(RuntimeError,'RECYCLE_RECEIPT_NOT_FOUND'):remote.recycle_evidence({'nodeUuid':'SYN'},source)
        with self.assertRaisesRegex(RuntimeError,'DEPLOYMENT_RECEIPT_NOT_FOUND'):remote.deployment_proof({'nodeUuid':'SYN'},source)
        self.assertEqual(list(self.engine.runs_dir.iterdir()),[])

    def test_main_receipt_directory_is_engine_root_and_success_is_completed(self):
        from test_remote import profile,node as complete_node
        p=profile();p.update(registeredNode=True,inventoryOnly=True,bmcAddress='https://192.0.2.12',redfishSystemId='/SYN')
        n=complete_node(p);n['driver_info'].update(redfish_address=p['bmcAddress'],redfish_system_id=p['redfishSystemId'])
        api=FakeOpenStack(nodes=[n],ports=[{'id':'SYN-P','node_id':p['nodeUuid'],'address':p['mac']}])
        self.engine.runs_dir=Path(self.temp.name)/'demo-receipts'
        unwanted=Path(self.temp.name)/'request-root'
        request={'profile':p,'action':'prepare','jobId':str(uuid.uuid4()),'authorized':True,
            'exclusiveWindow':True,'expected':{'checkedAt':'SYN'},'receiptRoot':str(unwanted)}
        with patch.object(remote,'snapshot',return_value={'checkedAt':'SYN'}),patch.object(remote,'tools'),patch.object(remote,'ensure_ipa'),patch.object(remote,'retire'):
            result=remote.run(request,api=api,engine=self.engine,emit=lambda e:None)
        self.assertTrue(result['ok'],result);self.assertEqual(result['outcome'],'done')
        self.assertEqual(result['jobStatus'],'completed');self.assertFalse(result['quarantine'])
        directory=Path(result['result']['receiptDirectory'])
        self.assertEqual(directory.parent,self.engine.runs_dir);self.assertTrue((directory/'completed.json').is_file())
        self.assertFalse(unwanted.exists())

    def test_api_failure_phase_is_service_qualified_and_read_write_explicit(self):
        for op,service in [('patch_node','ironic'),('create_network_port','neutron'),('get_image','glance')]:
            error=ApiFailure('timeout',op,write=OPERATIONS[op],outcome='unknown')
            self.assertTrue(error.context['phase'].startswith(service+'.'))
            self.assertRegex(error.context['phase'],r'^(ironic|neutron|glance)(\.[a-z]+){1,6}$')
            self.assertEqual(error.context['writeRequested'],OPERATIONS[op])

if __name__=='__main__':unittest.main()
