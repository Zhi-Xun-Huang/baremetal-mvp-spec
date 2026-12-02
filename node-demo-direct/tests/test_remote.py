"""Local synthetic/fake tests only. No SSH, BMC, OpenStack, power or disk I/O."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timezone
import uuid

APP=Path(__file__).resolve().parents[1]
ROOT=APP.parents[1]
sys.path[:0]=[str(ROOT/'ironic-lifecycle/storage-tools'),str(ROOT/'ironic-lifecycle/inventory-tools'),str(ROOT/'baremetal-mvp-spec/storage-kit')]
spec=importlib.util.spec_from_file_location('demo_remote',APP/'server/remote.py')
remote=importlib.util.module_from_spec(spec);spec.loader.exec_module(remote)
from aidc_storage.core import digest

def profile():
    return {'nodeUuid':str(uuid.uuid4()),'nodeName':'SYN-NODE','mac':'02:00:00:00:00:01','kernel':'SYN-K','ramdisk':'SYN-R',
            'disks':[{'wwn':'eui.synthetic'+str(i),'serial':'SYN-'+str(i),'model':'Synthetic NVMe','transport':'nvme','size_bytes':1000000000000} for i in range(2)]}

def node(p):
    return dict(uuid=p['nodeUuid'],name=p['nodeName'],provision_state='manageable',target_provision_state=None,
        power_state='power off',target_power_state=None,maintenance=False,last_error=None,reservation=None,
        allocation_uuid=None,instance_uuid=None,clean_step={},deploy_step={},automated_clean=False,
        disable_power_off=False,raid_config={},target_raid_config={},raid_interface='redfish',properties={},instance_info={},
        driver_info={'deploy_kernel':p['kernel'],'deploy_ramdisk':p['ramdisk'],'redfish_password':'DO-NOT-LEAK'},deploy_interface='direct')

def inventory(p):
    r={'schema_version':'aidc-hardware-inventory/v1','node_uuid':p['nodeUuid'],'run_id':str(uuid.uuid4()),
       'captured_at':datetime.now(timezone.utc).isoformat(),'cpu':{'architecture':'x86_64'},'coverage':{'disks':'complete'},
       'disks':{'status':'complete','devices':[{**d,'status':'complete','read_only':False,'removable':False} for d in p['disks']]}}
    return {'report':r,'report_sha256':digest(r)}

class Safety(unittest.TestCase):
    def setUp(self):
        self.p=profile();self.n=node(self.p);remote.WRITES=False;remote.BATCH=None;remote.SEQ=0
        clean_vif_patch=patch.object(remote,'release_recycle_vif')
        self.clean_vif=clean_vif_patch.start()
        self.addCleanup(clean_vif_patch.stop)
    def test_mixed_erase_evidence(self):
        from contextlib import ExitStack
        from copy import deepcopy

        sata, nvme = 'ata_sanitize_block_erase', 'nvme_format_user_data_erase'
        self.p['disks'] += [dict(d, transport='sata', model='Synthetic SATA', serial='SATA-'+str(i), wwn='0xsynthetic'+str(i))
                            for i, d in enumerate(self.p['disks'])]
        results = []
        for disk in reversed(self.p['disks']):
            ata = disk['transport'] == 'sata'
            evidence = dict(status='SD0', last_success=True) if ata else dict(command_exit=0)
            results.append(dict(wwn=disk['wwn'], method=sata if ata else nvme, status='completed',
                                evidence=dict(evidence, partition_check='empty', signature_check='empty')))
        cases = [
            (0, 'last_success', False), (0, 'last_success', None), (0, 'status', 'SD2'),
            (0, 'evidence', results[2]['evidence']), (2, 'command_exit', None),
            (2, 'command_exit', False), (2, 'command_exit', 1), (2, 'method', 'unknown'),
            (2, 'method', None), (1, 'signature_check', 'present'), (0, 'evidence', []),
            (0, 'row', dict(results[2], wwn=results[0]['wwn'])),
            (2, 'row', dict(results[0], wwn=results[2]['wwn'])),
        ]
        for case in [None, *cases]:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
                rows = deepcopy(results)
                if case:
                    i, key, value = case
                    if key == 'row':
                        rows[i] = value
                    else:
                        target = rows[i] if key in ('method', 'evidence') else rows[i]['evidence']
                        if value is None:
                            del target[key]
                        else:
                            target[key] = value
                report = dict(node_uuid=self.p['nodeUuid'], run_id='synthetic', erase_executed=True,
                              status='completed', results=rows)
                stack.enter_context(patch.multiple(remote, BATCH=Path(folder), _REPORT_SOURCE=type('Source', (), {'read': lambda: None})()))
                for name, value in [('manageable', self.n), ('set_clean_policy', None), ('api_call', None),
                                    ('archive_inventory', (inventory(self.p), None)), ('uploaded_report', report)]:
                    stack.enter_context(patch.object(remote, name, return_value=value))
                path = Path(folder)/'disk-clean-report.json'
                if case:
                    with self.assertRaisesRegex(RuntimeError, '^ERASE_EVIDENCE_INCOMPLETE$'):
                        remote.clean(self.p, True, inventory(self.p))
                    self.assertFalse(path.exists())
                else:
                    remote.clean(self.p, True, inventory(self.p))
                    self.assertEqual(json.loads(path.read_text()), report)

    def test_import_does_not_execute(self):
        self.assertFalse(remote.WRITES);self.assertIsNone(remote.BATCH)
    def test_storage_selection_binds_only_known_stable_identities(self):
        for disk in self.p['disks']:
            bound=remote.bind_storage_target(self.p,{'kind':'disk','memberWwns':[disk['wwn']]},'direct')
            self.assertEqual(bound['deployDiskWwn'],disk['wwn'])
        target={'kind':'raid','memberWwns':[d['wwn'] for d in reversed(self.p['disks'])]}
        bound=remote.bind_storage_target(self.p,target,'raid1')
        self.assertEqual(remote.raid_target(bound),remote.raid_target(self.p))
        for target,mode in [({'kind':'disk','memberWwns':['/dev/nvme0n1']},'direct'),
            ({'kind':'raid','memberWwns':[self.p['disks'][0]['wwn']]*2},'raid1'),
            ({'kind':'disk','memberWwns':[self.p['disks'][0]['wwn']]},'raid1')]:
            with self.assertRaisesRegex(RuntimeError,'INVALID_STORAGE_TARGET'):remote.bind_storage_target(self.p,target,mode)
    def test_direct_os_plan_uses_selected_second_disk_and_excludes_the_first(self):
        from types import SimpleNamespace
        chosen={'id':'SYN-IMG','sha512':'a'*128,'architecture':'x86_64','virtualSizeBytes':10**10,'architectureSource':'SYN'}
        p=remote.bind_storage_target({**self.p,'configDrive':'SYN','configDriveSha256':'b'*64},
            {'kind':'disk','memberWwns':[self.p['disks'][1]['wwn']]},'direct')
        fake=SimpleNamespace(OpenStack=lambda:None,config_snapshot=lambda *a:b'SYN',check=lambda *a,**kw:(_ for _ in ()).throw(RuntimeError('SYN-STOP-BEFORE-WRITE')),execute=lambda *a,**kw:self.fail('unexpected execution'))
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.dict(sys.modules,{'os_deploy_ctl':fake}),patch('aidc_storage.os_deploy.prepare_os_deploy',return_value={'plan_sha256':'SYN'}) as prepare,\
                 patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'read_image',return_value=chosen),patch.object(remote,'validate_inventory',return_value={}),\
                 patch.object(remote,'vifs',return_value=[{'ID':'SYN-VIF'}]),patch.object(remote,'api_call') as cli:
                with self.assertRaisesRegex(RuntimeError,'SYN-STOP-BEFORE-WRITE'):remote.deploy(p,{},chosen)
                self.assertEqual(prepare.call_args.args[2],[self.p['disks'][1]['wwn']])
                self.assertEqual(prepare.call_args.args[3],[self.p['disks'][0]['wwn']]);cli.assert_not_called()
    def test_switching_disk_clears_only_exact_owned_old_hint_and_requires_readback(self):
        old={k:self.p['disks'][0][k] for k in ('wwn','serial')}
        n={**self.n,'provision_state':'available','properties':{'root_device':old}}
        with patch.object(remote,'api_call') as cli,patch.object(remote,'read_node',side_effect=[n,{**n,'properties':{}}]):
            remote.clear_owned_direct_hint(self.p,n,self.p['disks'][1]['wwn'])
            self.assertEqual(cli.call_args.args[3],'unset');self.assertTrue(cli.call_args.kwargs['write'])
        n['properties']={'root_device':{'name':'/dev/sda'}}
        with patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'CONFLICTING_PHYSICAL_ROOT_HINT'):remote.clear_owned_direct_hint(self.p,n,self.p['disks'][1]['wwn'])
            cli.assert_not_called()
    def test_snapshot_excludes_credentials_and_configdrive(self):
        self.n['instance_info']={'configdrive':'PRIVATE-BYTES','image_source':'SYN-IMAGE'}
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'vifs',return_value=[]):
            data=json.dumps(remote.snapshot(self.p))
        self.assertNotIn('DO-NOT-LEAK',data);self.assertNotIn('PRIVATE-BYTES',data)
        self.assertNotIn('driver_info',data)
    def test_inventory_exact_identity_and_freshness(self):
        artifact=inventory(self.p)
        remote.validate_inventory(self.p,artifact)
        artifact['report']['disks']['devices'][0]['serial']='REPLACED'
        artifact['report_sha256']=digest(artifact['report'])
        with self.assertRaisesRegex(RuntimeError,'IDENTITIES'):remote.validate_inventory(self.p,artifact)
        artifact=inventory(self.p);artifact['report']['captured_at']='2000-01-01T00:00:00Z';artifact['report_sha256']=digest(artifact['report'])
        with self.assertRaisesRegex(ValueError,'Stale'):remote.validate_inventory(self.p,artifact)
    def image_fixture(self):
        approved={'id':str(uuid.uuid4()),'sha512':'a'*128,'architecture':'x86_64','distro':'ubuntu','variant':'純 OS'}
        self.p['approvedImages']=[approved]
        return {'id':approved['id'],'name':'synthetic-ubuntu-pure','status':'active','disk_format':'qcow2','container_format':'bare','virtual_size':10**10,'min_disk':0,
                'properties':{'os_hash_algo':'sha512','os_hash_value':'a'*128,'architecture':'x86_64','os_distro':'ubuntu'}}
    def test_catalog_only_approved_non_ipa_exact_digest(self):
        from copy import deepcopy
        image=self.image_fixture()
        self.assertIsNotNone(remote.catalog_image(self.p,image))
        changes=[lambda x:x.update(id=str(uuid.uuid4())),lambda x:x.update(name='IPA-initramfs'),lambda x:x.update(disk_format='ari'),lambda x:x.update(status='queued'),lambda x:x['properties'].update(os_hash_value='b'*128),lambda x:x['properties'].update(ipa_profile='candidate'),lambda x:x['properties'].update(architecture='aarch64'),lambda x:x['properties'].update(kernel_id='SYN-K')]
        for change in changes:
            with self.subTest(change=change):
                altered=deepcopy(image);change(altered)
                self.assertIsNone(remote.catalog_image(self.p,altered))
        image['properties'].pop('architecture')
        self.assertIn('Glance 未標記',remote.catalog_image(self.p,image)['architectureSource'])
    def test_catalog_uses_read_only_scoped_calls(self):
        image=self.image_fixture()
        with patch.object(remote,'api_call',return_value=image) as cli:
            result=remote.catalog(self.p)
            self.assertEqual(len(result['images']),1)
            self.assertEqual(cli.call_args.args[:3],('glance','image','show'))
            self.assertNotIn('write',cli.call_args.kwargs)
    def test_deploy_image_drift_stops_before_any_mutation(self):
        image=self.image_fixture();selection=remote.catalog_image(self.p,image)
        changed={**selection,'sha512':'b'*128}
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'read_image',return_value=changed),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'DRIFTED'):remote.deploy(self.p,{},selection)
            cli.assert_not_called()
    def test_active_allocated_or_raid_nodes_block(self):
        for key,val in [('maintenance',True),('reservation','worker'),('allocation_uuid',str(uuid.uuid4())),('target_raid_config',{'logical_disks':[{}]}),('clean_step',{'step':'active'})]:
            with self.subTest(key=key):
                n={**self.n,key:val}
                with self.assertRaises(RuntimeError):remote.idle(n)
    def test_no_mutation_without_new_private_receipt(self):
        with patch.object(remote.subprocess,'run') as run:
            with self.assertRaisesRegex(RuntimeError,'RECEIPT'):remote.api_call('ironic','baremetal','node','set','SYN',write=True)
            run.assert_not_called()
    def test_clean_steps_explicit_all_disks_and_supported_timeout(self):
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            seen=[]
            with patch.object(remote,'manageable'),patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call',side_effect=lambda *a,**kw:seen.append(a)),patch.object(remote,'archive_inventory',side_effect=RuntimeError('SYNTHETIC-STOP')):
                with self.assertRaisesRegex(RuntimeError,'SYNTHETIC-STOP'):remote.clean(self.p,True,inventory(self.p))
            steps=json.loads(next(remote.BATCH.glob('disk-clean.DESTRUCTIVE-*.json')).read_text())
            args=steps[0]['args']
            self.assertEqual(args['expected_devices'],self.p['disks'])
            self.assertEqual(args['timeout'],7200)
            self.assertTrue(args['execution_authorized'] and args['exclusive_window_confirmed'] and args['storage_retired_confirmed'])
            self.assertEqual(args['destructive_confirmation'],'ERASE ALL LISTED DISKS ON '+self.p['nodeUuid'])
            self.assertEqual(steps[1]['step'],'aidc_collect_hardware_inventory')
            self.assertEqual(sum('clean' in c for c in seen),1)
            self.clean_vif.assert_called_once_with(self.p,'direct')
    def test_inspection_contains_no_erase(self):
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'manageable'),patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call'),patch.object(remote,'archive_inventory',side_effect=RuntimeError('STOP')):
                with self.assertRaises(RuntimeError):remote.clean(self.p)
            steps=json.loads(next(remote.BATCH.glob('inspection-only-*.json')).read_text())
            self.assertEqual([s['step'] for s in steps],['aidc_collect_hardware_inventory'])
            self.clean_vif.assert_called_once_with(self.p,'direct')
    def test_recycle_retains_both_inventory_artifacts_without_overwrite(self):
        import time
        name=self.p['nodeUuid']+'_'+self.p['nodeName']+'_cleaning_2026-10-19-00-00-00.tar.gz'
        def conductor(p,code):
            return json.dumps([{'name':name,'mtime':time.time(),'size':4}]).encode() if 'print(json.dumps' in code else b'FAKE'
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'conductor',side_effect=conductor),patch('inventory_ctl.extract_report',side_effect=lambda *a:inventory(self.p)):
                remote.archive_inventory(self.p,str(uuid.uuid4()),time.time())
                remote.archive_inventory(self.p,str(uuid.uuid4()),time.time())
            self.assertEqual(len(list(remote.BATCH.glob('inventory-artifact-*.json'))),2)
    def test_soft_shutdown_failure_never_falls_back_to_hard(self):
        self.n['power_state']='power on';self.n['provision_state']='active'
        calls=[]
        def cli(*args,**kwargs):
            calls.append(args)
            if 'off' in args:raise RuntimeError('SOFT-FAIL')
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call',side_effect=cli):
            with self.assertRaisesRegex(RuntimeError,'SOFT-FAIL'):remote.retire(self.p)
        self.assertEqual(len(calls),1);self.assertIn('--soft',calls[0])
    def test_live_drift_stops_before_receipt_or_tools(self):
        p={**self.p,'nodeUuid':'109ee51b-ae23-4b76-9e20-6adf6bbb8596','nodeName':'aidchela01'}
        with patch.object(remote,'snapshot',return_value={'node':{'changed':True},'vifs':[]}),patch.object(remote,'tools') as tools:
            with self.assertRaisesRegex(RuntimeError,'DRIFTED'):remote.main({'profile':p,'action':'erase','authorized':True,'exclusiveWindow':True,'expected':{'node':{},'vifs':[]},'jobId':str(uuid.uuid4())})
            self.assertIsNone(remote.BATCH);tools.assert_not_called()
    def test_workaround_readback_required_before_deploy_execute(self):
        from types import SimpleNamespace
        p={**self.p,'configDrive':'SYN','configDriveSha256':'0'*64,'image':{},'deployDiskWwn':self.p['disks'][0]['wwn']}
        fake=SimpleNamespace(OpenStack=lambda:None,config_snapshot=lambda *a:b'SYN',check=lambda *a,**kw:None,execute=lambda *a,**kw:self.fail('execute before readback'))
        selection={'id':'SYN-IMAGE','sha512':'a'*128,'architecture':'x86_64','virtualSizeBytes':10**10,'architectureSource':'SYNTHETIC'}
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.dict(sys.modules,{'os_deploy_ctl':fake}),patch('aidc_storage.os_deploy.prepare_os_deploy',return_value={'plan_sha256':'SYN'}),patch.object(remote,'validate_inventory',return_value={}),patch.object(remote,'vifs',return_value=[{'ID':'SYN'}]),patch.object(remote,'api_call') as cli,patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'read_image',return_value=selection):
                with self.assertRaisesRegex(RuntimeError,'WORKAROUND'):remote.deploy(p,{},selection)
                self.assertIn('--disable-power-off',cli.call_args.args)

    def raid_node(self):
        from copy import deepcopy
        target=remote.raid_target(self.p)
        return {**deepcopy(self.n),'raid_interface':'agent','raid_config':{**deepcopy(target),'last_updated':'SYN-LIVE'},'target_raid_config':deepcopy(target)}

    def test_native_raid_only_matches_exact_members_and_one_os_array(self):
        n=self.raid_node()
        remote.idle(n,self.p,'raid1')
        with self.assertRaises(RuntimeError):remote.idle(n,self.p,'direct')
        n['target_raid_config']['logical_disks'][0]['physical_disks'][0]['serial']='REPLACED'
        with self.assertRaises(RuntimeError):remote.idle(n,self.p,'raid1')
        from copy import deepcopy
        p=deepcopy(self.p);p['disks'].append({**p['disks'][0],'wwn':'eui.extra','serial':'SYN-EXTRA'})
        with self.assertRaises(RuntimeError):remote.raid_target(p)

    def test_native_creation_uses_original_steps_and_never_claims_sync(self):
        target=remote.raid_target(self.p);n=self.raid_node();artifact=inventory(self.p)
        staged={**self.n,'raid_interface':'agent','target_raid_config':target}
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'manageable',side_effect=[self.n,n]),patch.object(remote,'set_clean_policy'),patch.object(remote,'read_node',return_value=staged),patch.object(remote,'archive_inventory',return_value=(artifact,None)),patch.object(remote,'api_call') as cli:
                result=remote.create_native_raid(self.p,artifact)
            steps=json.loads((Path(temp)/'os-raid1-create.DESTRUCTIVE.json').read_text())
            self.assertEqual([s['step'] for s in steps],['erase_devices_metadata','create_configuration','aidc_collect_hardware_inventory'])
            self.assertTrue(result['raidCreated']);self.assertFalse(result['raidReceipt']['syncVerified'])
            self.assertNotIn('md_uuid',result['raidReceipt'])
            self.assertEqual(sum('clean' in c.args for c in cli.call_args_list),1)
            self.assertEqual(json.loads((Path(temp)/'target-os-raid1.json').read_text()),target)

    def test_creation_target_readback_failure_does_not_clean_or_retry(self):
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'manageable'),patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call') as cli:
                with self.assertRaisesRegex(RuntimeError,'TARGET_READBACK'):remote.create_native_raid(self.p,inventory(self.p))
            self.assertEqual(cli.call_count,1)

    def test_delete_native_raid_readback_and_empty_target(self):
        from copy import deepcopy
        n={**self.n,'raid_interface':'agent','raid_config':{'logical_disks':[]},'target_raid_config':remote.raid_target(self.p)}
        cleared=deepcopy(n);cleared['target_raid_config']={}
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'manageable'),patch.object(remote,'set_clean_policy'),patch.object(remote,'read_node',side_effect=[n,cleared]),patch.object(remote,'api_call') as cli:
                remote.remove_native_raid(self.p,inventory(self.p))
            steps=json.loads((Path(temp)/'os-raid1-delete.DESTRUCTIVE.json').read_text())
            self.assertEqual(steps,[{'interface':'raid','step':'delete_configuration'}])
            self.assertEqual(cli.call_count,2)
            remote.idle(cleared,self.p,'direct')

    def native_image(self):
        return dict(id=str(uuid.uuid4()),name='Synthetic OS',sha512='a'*128,architecture='x86_64',
                    virtualSizeBytes=10**10,minDiskGiB=0,raidImageReady=True,rootfsUuid=str(uuid.uuid4()))

    def test_native_check_is_image_specific_and_blocks_bad_image_or_unowned_hint(self):
        n=self.raid_node();n['provision_state']='available'
        selected=self.native_image();attached=[{'ID':str(uuid.uuid4())}]
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'read_image',return_value=selected),patch.object(remote,'vifs',return_value=attached),patch.object(remote,'api_call') as cli:
            remote.native_raid_check(self.p,inventory(self.p),selected)
            selected['raidImageReady']=False
            with self.assertRaisesRegex(RuntimeError,'IMAGE_CHANGED_OR_UNVERIFIED'):remote.native_raid_check(self.p,inventory(self.p),selected)
            selected['raidImageReady']=True;n['properties']={'root_device':{'name':'/dev/sda'}}
            with self.assertRaisesRegex(RuntimeError,'ROOT_HINT'):remote.native_raid_check(self.p,inventory(self.p),selected)
            cli.assert_not_called()

    def test_mixed_disk_raid_is_blocked_before_any_read_recovery_or_write(self):
        p={**self.p,'disks':self.p['disks']+[{'wwn':'eui.synthetic-small','serial':'SYN-SMALL','size_bytes':480000000000}]}
        with patch.object(remote,'read_node') as read,patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'RAID_RUNTIME_TARGET_BINDING_REQUIRED'):
                remote.native_raid_check(p,inventory(p),self.native_image())
            with self.assertRaisesRegex(RuntimeError,'RAID_RUNTIME_TARGET_BINDING_REQUIRED'):
                remote.deploy_native_raid(p,inventory(p),self.native_image())
            read.assert_not_called();cli.assert_not_called()

    def test_new_raid_target_feature_requires_actual_private_ramdisk_hash_and_capability(self):
        p={**self.p,'raidTargetBindingVersion':'aidc-os-raid-target/v1','ramdiskSha512':'a'*128}
        good={'id':p['ramdisk'],'status':'active','disk_format':'ari','visibility':'private',
              'properties':{'ipa_os_raid_target_binding':'aidc-os-raid-target/v1',
                            'ipa_storage_candidate_version':'0.3.5','os_hash_algo':'sha512','os_hash_value':'a'*128}}
        with patch.object(remote,'api_call',return_value=good):remote.check_native_raid_topology(p)
        for key,value in [('ipa_os_raid_target_binding',None),('ipa_storage_candidate_version','0.3.4'),('os_hash_value','b'*128)]:
            changed={**good,'properties':{**good['properties'],key:value}}
            with patch.object(remote,'api_call',return_value=changed),self.assertRaisesRegex(RuntimeError,'CAPABILITY_OR_HASH'):
                remote.check_native_raid_topology(p)

    def test_binding_target_contains_only_selected_full_identities_not_smaller_excluded_disk(self):
        p={**self.p,'disks':self.p['disks']+[{'wwn':'eui.synthetic-small','serial':'SYN-SMALL',
            'model':'Synthetic Small SSD','size_bytes':480000000000,'transport':'nvme'}],
            'osMemberWwns':[d['wwn'] for d in self.p['disks']]}
        target=remote.os_raid_binding_target(p)
        self.assertEqual(target['node_uuid'],p['nodeUuid'])
        self.assertEqual(target['members'],self.p['disks'])
        self.assertEqual(target['min_size_bytes'],10**12-4*1024**3)

    def test_main_stops_mixed_disk_raid_before_retry_network_or_ipa_actions(self):
        p={**self.p,'nodeUuid':'109ee51b-ae23-4b76-9e20-6adf6bbb8596','nodeName':'aidchela01',
           'disks':self.p['disks']+[{'wwn':'eui.synthetic-small','serial':'SYN-SMALL','size_bytes':480000000000}]}
        with patch.object(remote,'recover_retry') as recover,patch.object(remote,'network_ready') as network,\
             patch.object(remote,'ensure_ipa') as ipa,patch.object(remote,'snapshot') as snapshot,patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'RAID_RUNTIME_TARGET_BINDING_REQUIRED'):
                remote.main({'profile':p,'action':'deploy','storageMode':'raid1','retryOf':str(uuid.uuid4())})
            for call in (recover,network,ipa,snapshot,cli):call.assert_not_called()
            self.assertFalse(remote.WRITES);self.assertIsNone(remote.BATCH)

    def test_native_deploy_follows_selected_root_uuid_not_distro_or_physical_disk(self):
        import os_deploy_ctl
        for distro in ('rocky','ubuntu'):
            with self.subTest(distro=distro),tempfile.TemporaryDirectory() as temp:
                remote.BATCH=Path(temp);n=self.raid_node();n['provision_state']='available'
                selected={**self.native_image(),'distro':distro};attached=[{'ID':str(uuid.uuid4())}]
                p={**self.p,'configDrive':'SYN-DRIVE','configDriveSha256':'0'*64}
                calls=[]
                def cli(*args,**kwargs):
                    calls.append((args,kwargs))
                    if '--disable-power-off' in args:n['disable_power_off']=True
                    if '--instance-info' in args:
                        for i,v in enumerate(args):
                            if v=='--instance-info':
                                key,value=args[i+1].split('=',1)
                                n['instance_info'][key]=json.loads(value) if value.startswith('{') else value
                    if 'validate' in args:return [{'Interface':name,'Result':True} for name in ('boot','deploy','management','network','power','raid','storage')]
                with patch.object(remote,'read_node',return_value=n),patch.object(remote,'read_image',return_value=selected),patch.object(remote,'vifs',return_value=attached),patch.object(os_deploy_ctl,'config_snapshot',return_value=b'SYN-PRIVATE'),patch.object(remote,'wait_deployed'),patch.object(remote,'api_call',side_effect=cli):
                    result=remote.deploy(p,inventory(p),selected,'raid1')
                self.assertEqual(n['instance_info']['image_source'],selected['id'])
                self.assertEqual(n['instance_info']['image_rootfs_uuid'],selected['rootfsUuid'])
                self.assertNotIn('root_device',n['instance_info'])
                sent=[(a,k) for a,k in calls if 'deploy' in a]
                self.assertEqual(len(sent),1);self.assertTrue(sent[0][1]['pass_fds'])
                self.assertFalse(result['raidHealthVerified'])
                plan=json.loads((Path(temp)/'native-raid-deploy-plan.json').read_text())
                self.assertNotIn('raid_observation',plan)
                self.assertFalse(plan['raid_health_verified'])

    def test_catalog_root_uuid_is_bound_to_image_hash_and_metadata(self):
        image=self.image_fixture();approved=self.p['approvedImages'][0]
        approved.update(rootfsUuid=str(uuid.uuid4()),raidImageReady=True)
        got=remote.catalog_image(self.p,image)
        self.assertEqual(got['rootfsUuid'],approved['rootfsUuid']);self.assertTrue(got['raidImageReady'])
        image['properties']['rootfs_uuid']=str(uuid.uuid4())
        got=remote.catalog_image(self.p,image)
        self.assertFalse(got['raidImageReady']);self.assertIsNone(got['rootfsUuid'])
        image['properties']['os_hash_value']='b'*128
        self.assertIsNone(remote.catalog_image(self.p,image))

    def test_raid_recycle_orders_retire_inspect_delete_full_erase_then_provide(self):
        seen=[];artifact=inventory(self.p)
        def clean(p,erase=False,artifact=None,storage_mode='direct'):
            seen.append('full-erase' if erase else 'inspect-'+storage_mode)
            return {'inventory':inventory(p)}
        with patch.object(remote,'retire',side_effect=lambda p,m,**kw:seen.append('retire-'+m) if kw=={'detach_vif':True} else self.fail('missing detach')),patch.object(remote,'clean',side_effect=clean),patch.object(remote,'remove_native_raid',side_effect=lambda *a:seen.append('delete-raid')),patch.object(remote,'network_ready',side_effect=lambda *a:(seen.append('provide') or {'vif':'SYN'})):
            result=remote.recycle(self.p,'raid1')
        self.assertEqual(seen,['retire-raid1','inspect-raid1','delete-raid','full-erase','provide'])
        self.assertEqual(result['storageMode'],'direct')

class RetryTests(unittest.TestCase):
    def setUp(self):
        self.p=profile();self.n=node(self.p)
    def test_busy_retry_never_mutates(self):
        for key,value in [('provision_state','cleaning'),('reservation','SYN'),
                          ('target_provision_state','manageable'),('target_power_state','power off'),
                          ('allocation_uuid','SYN')]:
            with self.subTest(key=key),patch.object(remote,'read_node',return_value={**self.n,key:value}),patch.object(remote,'api_call') as cli:
                with self.assertRaisesRegex(RuntimeError,'IDLE'):remote.recover_retry(self.p,'erase','raid1')
                cli.assert_not_called()
    def test_maintenance_is_only_cleared_inside_confirmed_retry_execution(self):
        self.n['maintenance']=True
        calls=[]
        def cli(*args,**kwargs):
            calls.append(args)
            self.assertEqual(args,('ironic','baremetal','node','maintenance','unset',self.p['nodeUuid']))
            self.assertTrue(kwargs.get('write'))
            self.n['maintenance']=False
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'ensure_ipa'),patch.object(remote,'api_call',side_effect=cli):
            remote.recover_retry(self.p,'erase','raid1')
        self.assertEqual(len(calls),1);self.assertIn('unset',calls[0])
    def test_recovery_manages_clean_failed_and_only_soft_powers_off(self):
        self.n.update(provision_state='clean failed',power_state='power on',last_error='SYN',clean_step={'step':'failed'})
        calls=[]
        def cli(*args,**kwargs):
            calls.append(args)
            if 'manage' in args:self.n.update(provision_state='manageable',last_error=None,clean_step={})
            if 'off' in args:self.n.update(power_state='power off')
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'ensure_ipa'),patch.object(remote,'api_call',side_effect=cli):
            remote.recover_retry(self.p,'erase','raid1')
        self.assertEqual(len(calls),2);self.assertIn('manage',calls[0]);self.assertIn('--soft',calls[1])
    def test_real_ironic_clean_failed_keeps_target_and_last_error_until_retry_inspection(self):
        # Observed 2026-10-30: clean failed carries target=manageable, and manage keeps last_error.
        self.n.update(provision_state='clean failed',target_provision_state='manageable',power_state='power off',
                      last_error='SYN-CLEAN-FAILED',clean_step={})
        def cli(*args,**kwargs):
            if 'manage' in args:self.n.update(provision_state='manageable',target_provision_state=None)
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'ensure_ipa'),patch.object(remote,'api_call',side_effect=cli):
            remote._RECOVERED_ERROR=None
            remote.recover_retry(self.p,'inspect','direct')
            self.assertEqual(remote._RECOVERED_ERROR,'SYN-CLEAN-FAILED')
            self.n['instance_info']={}
            with patch.object(remote,'idle'),patch.object(remote,'selected_ipa'):
                remote.manageable(self.p)  # the recorded failure is tolerated
                self.n['last_error']='SYN-SOMETHING-NEW'
                with self.assertRaisesRegex(RuntimeError,'REQUIRES_MANAGEABLE_OFF'):remote.manageable(self.p)
        remote._RECOVERED_ERROR=None
    def test_next_retry_after_an_earlier_manage_tolerates_only_the_kept_last_error(self):
        # Observed 2026-11-17: job A ran manage from clean failed and stopped; job B (a new
        # confirmed retry) found manageable with the same kept last_error.
        self.n.update(provision_state='manageable',target_provision_state=None,power_state='power off',
                      last_error='SYN-CLEAN-TIMEOUT',clean_step={},instance_info={})
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'ensure_ipa'), \
                patch.object(remote,'api_call',side_effect=lambda *a,**k:self.fail('no write expected')):
            remote._RECOVERED_ERROR=None
            remote.recover_retry(self.p,'recycle','raid1')
            self.assertEqual(remote._RECOVERED_ERROR,'SYN-CLEAN-TIMEOUT')
            with patch.object(remote,'idle'),patch.object(remote,'selected_ipa'):
                remote.manageable(self.p)
                self.n['last_error']='SYN-SOMETHING-NEW'
                with self.assertRaisesRegex(RuntimeError,'REQUIRES_MANAGEABLE_OFF'):remote.manageable(self.p)
            # Without a kept error nothing is recorded as recovered.
            remote._RECOVERED_ERROR=None
            self.n['last_error']=None
            remote.recover_retry(self.p,'recycle','raid1')
            self.assertIsNone(remote._RECOVERED_ERROR)
        remote._RECOVERED_ERROR=None

    def test_failure_state_targets_are_settled_but_others_are_not(self):
        base={'target_power_state':None,'reservation':None,'maintenance':False,'allocation_uuid':None,'instance_uuid':None}
        remote.retry_idle({**base,'provision_state':'clean failed','target_provision_state':'manageable'})
        remote.retry_idle({**base,'provision_state':'deploy failed','target_provision_state':'active'})
        for state,target in [('clean failed','available'),('manageable','manageable'),('available','active')]:
            with self.assertRaisesRegex(RuntimeError,'RETRY_REQUIRES_IDLE_NODE'):
                remote.retry_idle({**base,'provision_state':state,'target_provision_state':target})
    def test_soft_shutdown_failure_does_not_trigger_clean_or_force(self):
        self.n.update(power_state='power on')
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'ensure_ipa'),patch.object(remote,'api_call',side_effect=RuntimeError('SYN-SOFT-FAILED')) as cli:
            with self.assertRaisesRegex(RuntimeError,'SOFT-FAILED'):remote.recover_retry(self.p,'erase','direct')
        self.assertEqual(cli.call_count,1);self.assertIn('--soft',cli.call_args.args)
    def test_active_deploy_retry_never_silently_redeploys(self):
        self.n.update(provision_state='active')
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'ALREADY_ACTIVE'):remote.recover_retry(self.p,'deploy','direct')
            cli.assert_not_called()
    def test_new_ipa_requires_exact_hash_and_only_changes_after_explicit_call(self):
        self.p.update(previousRamdisk='SYN-OLD',ramdiskSha512='a'*128)
        self.n['driver_info']['deploy_ramdisk']='SYN-OLD'
        image={'id':self.p['ramdisk'],'status':'active','visibility':'private','disk_format':'ari',
               'properties':{'os_hash_algo':'sha512','os_hash_value':'a'*128}}
        writes=[]
        def cli(*args,**kwargs):
            if kwargs.get('write'):
                writes.append(args);self.n['driver_info']['deploy_ramdisk']=self.p['ramdisk']
            else:return image
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call',side_effect=cli):
            remote.ensure_ipa(self.p)
            remote.ensure_ipa(self.p)
        self.assertEqual(len(writes),1)
        self.assertIn('deploy_ramdisk='+self.p['ramdisk'],writes[0])
    def test_any_previously_assigned_ramdisk_upgrades_to_the_shared_baseline(self):
        for old in ('SYN-OLDER','SYN-OLDEST'):
            with self.subTest(old=old):
                p=profile();n=node(p)
                p.update(previousRamdisks=['SYN-OLDER','SYN-OLDEST'],ramdiskSha512='a'*128)
                n['driver_info']['deploy_ramdisk']=old
                image={'id':p['ramdisk'],'status':'active','visibility':'private','disk_format':'ari',
                       'properties':{'os_hash_algo':'sha512','os_hash_value':'a'*128}}
                writes=[]
                def cli(*args,**kwargs):
                    if kwargs.get('write'):writes.append(args);n['driver_info']['deploy_ramdisk']=p['ramdisk']
                    else:return image
                with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call',side_effect=cli):
                    remote.ensure_ipa(p)
                self.assertEqual(len(writes),1);self.assertIn('deploy_ramdisk='+p['ramdisk'],writes[0])
    def test_shared_baseline_list_must_be_well_formed(self):
        self.p.update(previousRamdisks='SYN-OLD')
        self.n['driver_info']['deploy_ramdisk']='SYN-OLD'
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'IPA_BASELINE_INVALID'):remote.ensure_ipa(self.p)
            cli.assert_not_called()
    def test_wrong_new_ipa_hash_or_unknown_old_ipa_never_writes(self):
        self.p.update(previousRamdisk='SYN-OLD',ramdiskSha512='a'*128)
        self.n['driver_info']['deploy_ramdisk']='SYN-OLD'
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call',return_value={}) as cli:
            with self.assertRaisesRegex(RuntimeError,'HASH'):remote.ensure_ipa(self.p)
            self.assertFalse(any(c.kwargs.get('write') for c in cli.call_args_list))
        self.n['driver_info']['deploy_ramdisk']='SYN-UNEXPECTED'
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'UNEXPECTED_IPA'):remote.ensure_ipa(self.p)
            cli.assert_not_called()
    def test_empty_kernel_with_known_ramdisk_is_repaired_after_both_hashes_pass(self):
        for missing in ('',None):
            for ramdisk in ('SYN-R','SYN-OLD'):
                with self.subTest(kernel=missing,ramdisk=ramdisk):
                    p=profile();n=node(p)
                    p.update(previousRamdisk='SYN-OLD',ramdiskSha512='a'*128,kernelSha512='b'*128)
                    n['driver_info'].update(deploy_kernel=missing,deploy_ramdisk=ramdisk)
                    reads=[];writes=[]
                    def cli(*args,**kwargs):
                        if kwargs.get('write'):
                            writes.append(args)
                            self.assertEqual(reads,[p['ramdisk'],p['kernel']])
                            n['driver_info'].update(deploy_kernel=p['kernel'],deploy_ramdisk=p['ramdisk'])
                            return
                        image_id=args[3];reads.append(image_id)
                        is_kernel=image_id==p['kernel']
                        return {'id':image_id,'status':'active','visibility':'private','disk_format':'aki' if is_kernel else 'ari',
                                'properties':{'os_hash_algo':'sha512','os_hash_value':p['kernelSha512'] if is_kernel else p['ramdiskSha512']}}
                    with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call',side_effect=cli):
                        remote.ensure_ipa(p)
                    self.assertEqual(len(writes),1)
                    self.assertIn('deploy_kernel='+p['kernel'],writes[0])
    def test_missing_kernel_with_bad_hash_never_writes(self):
        self.p.update(ramdiskSha512='a'*128,kernelSha512='b'*128)
        self.n['driver_info']['deploy_kernel']=''
        def cli(*args,**kwargs):
            self.assertFalse(kwargs.get('write'))
            image_id=args[3]
            return {'id':image_id,'status':'active','visibility':'private','disk_format':'ari' if image_id==self.p['ramdisk'] else 'aki',
                    'properties':{'os_hash_algo':'sha512','os_hash_value':'a'*128}}
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call',side_effect=cli):
            with self.assertRaisesRegex(RuntimeError,'KERNEL_HASH'):remote.ensure_ipa(self.p)
    def test_unknown_nonempty_kernel_or_blank_ramdisk_never_autocorrected(self):
        for changes in ({'deploy_kernel':'SYN-UNKNOWN-K'}, {'deploy_kernel':'','deploy_ramdisk':None}):
            n=node(self.p);n['driver_info'].update(changes)
            with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call') as cli:
                with self.assertRaisesRegex(RuntimeError,'UNEXPECTED_IPA'):remote.ensure_ipa(self.p)
                cli.assert_not_called()
    def test_missing_kernel_readback_failure_does_not_claim_success(self):
        self.p.update(ramdiskSha512='a'*128,kernelSha512='b'*128)
        self.n['driver_info']['deploy_kernel']=''
        writes=[]
        def cli(*args,**kwargs):
            if kwargs.get('write'):writes.append(args);return
            image_id=args[3];is_kernel=image_id==self.p['kernel']
            return {'id':image_id,'status':'active','visibility':'private','disk_format':'aki' if is_kernel else 'ari',
                    'properties':{'os_hash_algo':'sha512','os_hash_value':self.p['kernelSha512'] if is_kernel else self.p['ramdiskSha512']}}
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call',side_effect=cli):
            with self.assertRaisesRegex(RuntimeError,'IPA_CHANGED'):remote.ensure_ipa(self.p)
        self.assertEqual(len(writes),1)
    def test_maintenance_not_cleared_has_no_success_event_or_later_action(self):
        self.n['maintenance']=True
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'api_call'),patch.object(remote,'event') as event,patch.object(remote,'ensure_ipa') as ipa:
            with self.assertRaisesRegex(RuntimeError,'MAINTENANCE_CLEAR'):remote.recover_retry(self.p,'erase','direct')
            ipa.assert_not_called()
            self.assertFalse(any(c.args[1:]==('success',) for c in event.call_args_list))
    def test_retry_erase_reinspects_and_only_removes_exact_owned_raid(self):
        target=remote.raid_target(self.p)
        self.n.update(raid_interface='agent',raid_config=target,target_raid_config=target)
        artifact=inventory(self.p)
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'clean',return_value={'inventory':artifact}) as clean,patch.object(remote,'remove_native_raid') as remove:
            self.assertEqual(remote.retry_inspection(self.p,'erase','raid1'),artifact)
            clean.assert_called_once_with(self.p,storage_mode='raid1')
            remove.assert_called_once_with(self.p,artifact)
    def test_retry_inspections_use_new_run_ids_and_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'release_recycle_vif'),patch.object(remote,'manageable'),patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call'),patch.object(remote,'archive_inventory',return_value=(inventory(self.p),None)):
                remote.clean(self.p);remote.clean(self.p)
            files=list(remote.BATCH.glob('inspection-only-*.json'))
            self.assertEqual(len(files),2)
            runs=[json.loads(p.read_text())[0]['args']['run_id'] for p in files]
            self.assertEqual(len(set(runs)),2)

class DeploymentProofTests(unittest.TestCase):
    def test_active_native_raid_proof_requires_original_receipts_and_live_image_members(self):
        from copy import deepcopy
        p=profile();source=str(uuid.uuid4());image_id=str(uuid.uuid4());root_uuid=str(uuid.uuid4())
        p['approvedImages']=[{'id':image_id,'sha512':'a'*128}]
        n=node(p);target=remote.raid_target(p)
        n.update(provision_state='active',power_state='power on',raid_interface='agent',raid_config=deepcopy(target),target_raid_config=deepcopy(target),instance_info={'image_source':image_id,'image_rootfs_uuid':root_uuid})
        observed={'checkedAt':remote.now(),'node':{**n,'image_source':image_id},'vifs':[]}
        with tempfile.TemporaryDirectory() as temp:
            folder=Path(temp)/('demo-20261021-'+source);folder.mkdir()
            files={'intent.json':{'job_id':source,'node_uuid':p['nodeUuid'],'action':'deploy','operator_authorized':True},
                'native-raid-deploy-plan.json':{'schema_version':'aidc-demo-native-raid-deploy/v1','node_uuid':p['nodeUuid'],'storage_mode':'raid1',
                    'image':{'id':image_id,'sha512':'a'*128},'instance_info':{'image_rootfs_uuid':root_uuid},'raid_config_readback':[deepcopy(target),deepcopy(target)],'config_drive_sha256':'b'*64},
                'native-raid-request-accepted.json':{'node_uuid':p['nodeUuid'],'image_id':image_id,'storageMode':'raid1'}}
            for name,value in files.items():(folder/name).write_text(json.dumps(value))
            real_path=Path
            with patch.object(remote,'Path',side_effect=lambda x:real_path(temp) if str(x)=='/root/ironic-lifecycle/runs' else real_path(x)),\
                 patch.object(remote,'read_node',return_value=n),patch.object(remote,'snapshot',return_value=observed),patch.object(remote,'api_call') as cli:
                proof=remote.deployment_proof(p,source)
                self.assertFalse(proof['osAccepted']);self.assertEqual(proof['configDriveSha256'],'b'*64);cli.assert_not_called()
                n['instance_info']['image_source']=str(uuid.uuid4())
                with self.assertRaisesRegex(RuntimeError,'IMAGE_MISMATCH'):remote.deployment_proof(p,source)
                cli.assert_not_called()

class ConfigDriveTests(unittest.TestCase):
    def test_baseline_read_is_hash_bound_and_has_no_cli_writes(self):
        import hashlib,os
        p=profile();data=json.dumps({'meta_data':{'uuid':p['nodeUuid']},'user_data':'SYN-PRIVATE','network_data':{}}).encode()
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'baseline.json';path.write_bytes(data);os.chmod(path,0o600)
            p.update(configDrive=str(path),configDriveSha256=hashlib.sha256(data).hexdigest())
            with patch.object(remote,'api_call') as cli:
                self.assertEqual(remote.read_configdrive(p)['text'],data.decode());cli.assert_not_called()
                p['configDriveSha256']='0'*64
                with self.assertRaisesRegex(RuntimeError,'HASH_CHANGED'):remote.read_configdrive(p)
    def test_selected_configdrive_is_new_private_file_and_rejects_changed_hash_or_node(self):
        import hashlib,base64
        p=profile();data=json.dumps({'meta_data':{'uuid':p['nodeUuid']},'user_data':'SYN-PRIVATE','network_data':{}}).encode()
        selection={'id':str(uuid.uuid4()),'sha256':hashlib.sha256(data).hexdigest(),'dataBase64':base64.b64encode(data).decode()}
        with tempfile.TemporaryDirectory() as temp:
            remote.BATCH=Path(temp)
            with patch.object(remote,'api_call') as cli:
                bound=remote.bind_configdrive(p,selection)
                self.assertEqual(Path(bound['configDrive']).read_bytes(),data);self.assertEqual(bound['configDriveSha256'],selection['sha256']);cli.assert_not_called()
                with self.assertRaisesRegex(RuntimeError,'HASH_CHANGED'):remote.bind_configdrive(p,{**selection,'sha256':'0'*64})
                with self.assertRaisesRegex(RuntimeError,'NODE_OR_FORMAT'):remote.bind_configdrive({**p,'nodeUuid':str(uuid.uuid4())},selection)
    def test_main_routes_new_config_bytes_to_both_direct_and_raid_deployment(self):
        import hashlib,base64
        from contextlib import ExitStack
        for mode in ('direct','raid1'):
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
                p=profile();p.update(nodeUuid='109ee51b-ae23-4b76-9e20-6adf6bbb8596',nodeName='aidchela01')
                data=json.dumps({'meta_data':{'uuid':p['nodeUuid']},'user_data':'SYN-NEW','network_data':{}}).encode()
                live={'node':{'provision_state':'available'},'vifs':[]}
                request={'profile':p,'action':'deploy','authorized':True,'exclusiveWindow':True,'jobId':str(uuid.uuid4()),'storageMode':mode,'expected':live,
                    'storageTarget':{'kind':'raid' if mode=='raid1' else 'disk','memberWwns':[d['wwn'] for d in p['disks']][:2 if mode=='raid1' else 1]},
                    'configDriveSelection':{'id':str(uuid.uuid4()),'sha256':hashlib.sha256(data).hexdigest(),'dataBase64':base64.b64encode(data).decode()},'imageSelection':{'id':'SYN'}}
                real_path=Path
                stack.enter_context(patch.object(remote,'Path',side_effect=lambda x:real_path(temp) if str(x)=='/root/ironic-lifecycle/runs' else real_path(x)))
                for name in ('tools','ensure_ipa'):stack.enter_context(patch.object(remote,name))
                stack.enter_context(patch.object(remote,'snapshot',return_value=live))
                deploy=stack.enter_context(patch.object(remote,'deploy',return_value={}))
                remote.main(request)
                bound=deploy.call_args.args[0]
                self.assertEqual(real_path(bound['configDrive']).read_bytes(),data)
                self.assertEqual(bound['configDriveSha256'],request['configDriveSelection']['sha256'])
                intent=json.loads(next(real_path(temp).rglob('intent.json')).read_text())
                self.assertNotIn('SYN-NEW',json.dumps(intent));self.assertNotIn('dataBase64',json.dumps(intent))

class InventoryRefreshTests(unittest.TestCase):
    def test_available_and_manageable_refresh_preserve_direct_or_raid_storage(self):
        for mode in ('direct','raid1'):
            for initial in ('manageable','available'):
                with self.subTest(mode=mode,state=initial):
                    p=profile();n=node(p);n['provision_state']=initial
                    if mode=='raid1':n.update(raid_interface='agent',raid_config=remote.raid_target(p),target_raid_config=remote.raid_target(p))
                    observed=inventory(p);seen=[]
                    with patch.object(remote,'read_node',return_value=n),patch.object(remote,'manageable'),\
                         patch.object(remote,'api_call',side_effect=lambda *a,**kw:seen.append(a[3])),\
                         patch.object(remote,'clean',side_effect=lambda *a,**kw:(seen.append('inspect') or {'inventory':observed})) as clean,\
                         patch.object(remote,'network_ready',side_effect=lambda *a:(seen.append('network') or {'vif':'SYN'})),\
                         patch.object(remote,'remove_native_raid') as remove,patch.object(remote,'create_native_raid') as create:
                        result=remote.refresh_inventory(p,mode)
                        clean.assert_called_once_with(p,storage_mode=mode);remove.assert_not_called();create.assert_not_called()
                    self.assertEqual(seen,['manage','inspect','network'] if initial=='available' else ['inspect'])
                    self.assertEqual(result['inventory'],observed);self.assertTrue(result['refreshInventory']);self.assertEqual(result['storageMode'],mode)
    def test_failed_refresh_never_falls_back_to_erase_and_retry_can_restore_available(self):
        p=profile();n=node(p)
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'manageable'),\
             patch.object(remote,'clean',side_effect=RuntimeError('SYN-INSPECT-FAILED')) as clean,patch.object(remote,'network_ready') as ready:
            with self.assertRaisesRegex(RuntimeError,'SYN-INSPECT-FAILED'):remote.refresh_inventory(p,'direct',True)
            clean.assert_called_once_with(p,storage_mode='direct');ready.assert_not_called()
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'manageable'),\
             patch.object(remote,'clean',return_value={'inventory':inventory(p)}),patch.object(remote,'network_ready',return_value={}) as ready:
            remote.refresh_inventory(p,'direct',True);ready.assert_called_once()
    def test_active_powered_on_or_unowned_raid_never_enters_clean(self):
        p=profile()
        for change in ({'provision_state':'active'},{'power_state':'power on'},{'target_raid_config':{'logical_disks':[{}]}},{'maintenance':True}):
            with self.subTest(change=change),patch.object(remote,'read_node',return_value={**node(p),**change}),patch.object(remote,'clean') as clean,patch.object(remote,'api_call') as cli:
                with self.assertRaises(RuntimeError):remote.refresh_inventory(p,'direct')
                clean.assert_not_called();cli.assert_not_called()
    def test_main_refresh_branch_bypasses_generic_retry_and_storage_actions(self):
        from contextlib import ExitStack
        p=profile();p.update(nodeUuid='109ee51b-ae23-4b76-9e20-6adf6bbb8596',nodeName='aidchela01')
        live={'node':{'provision_state':'available'},'vifs':[]}
        request={'profile':p,'action':'inspect','refreshInventory':True,'restoreAvailable':True,'authorized':True,'exclusiveWindow':True,
            'expected':live,'jobId':str(uuid.uuid4()),'retryOf':str(uuid.uuid4()),'storageMode':'direct'}
        real_path=Path
        with tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
            stack.enter_context(patch.object(remote,'Path',side_effect=lambda x:real_path(temp) if str(x)=='/root/ironic-lifecycle/runs' else real_path(x)))
            stack.enter_context(patch.object(remote,'snapshot',return_value=live));stack.enter_context(patch.object(remote,'tools'))
            order=[]
            refresh=stack.enter_context(patch.object(remote,'refresh_inventory',side_effect=lambda *a:order.append('refresh') or {'refreshInventory':True,'inventory':inventory(p)}))
            # The shared IPA baseline is applied first; nothing else from the generic paths runs.
            ipa=stack.enter_context(patch.object(remote,'ensure_ipa',side_effect=lambda *a:order.append('ipa')))
            blocked=[stack.enter_context(patch.object(remote,name,side_effect=AssertionError(name))) for name in ('recover_retry','clean','recycle','deploy')]
            self.assertTrue(remote.main(request)['ok']);refresh.assert_called_once_with(p,'direct',True)
            ipa.assert_called_once_with(p);self.assertEqual(order,['ipa','refresh'])
            for mock in blocked:mock.assert_not_called()

class RetryInventoryPropagationTests(unittest.TestCase):
    def invoke(self,action,action_result=None,failure=False):
        from contextlib import ExitStack
        from copy import deepcopy
        p=profile();p.update(nodeUuid='109ee51b-ae23-4b76-9e20-6adf6bbb8596',nodeName='aidchela01')
        observed=inventory(p)
        live={'node':{'provision_state':'available'},'vifs':[],'checkedAt':'SYN'}
        request={'profile':p,'action':action,'authorized':True,'exclusiveWindow':True,
                 'expected':live,'jobId':str(uuid.uuid4()),'retryOf':str(uuid.uuid4()),'storageMode':'direct',
                 'inventory':{'SYNTHETIC_OLD':True}}
        if action=='deploy':request['storageTarget']={'kind':'disk','memberWwns':[p['disks'][1]['wwn']]}
        real_path=Path
        with tempfile.TemporaryDirectory() as tmp,ExitStack() as stack:
            stack.enter_context(patch.object(remote,'Path',side_effect=lambda x:real_path(tmp) if str(x)=='/root/ironic-lifecycle/runs' else real_path(x)))
            for name in ('tools','recover_retry','ensure_ipa'):stack.enter_context(patch.object(remote,name))
            stack.enter_context(patch.object(remote,'snapshot',return_value=deepcopy(live)))
            stack.enter_context(patch.object(remote,'retry_inspection',return_value=observed))
            network=stack.enter_context(patch.object(remote,'network_ready',return_value=action_result or {'vif':'SYN-VIF'}))
            stack.enter_context(patch.object(remote,'deploy',return_value=action_result or {'deployReceipt':'SYN'}))
            stack.enter_context(patch.object(remote,'clean',return_value=action_result or {'storageMode':'direct'}))
            if failure:network.side_effect=RuntimeError('SYN-NETWORK-FAILED')
            if failure:
                with self.assertRaisesRegex(RuntimeError,'SYN-NETWORK-FAILED'):remote.main(request)
                self.assertFalse(list(real_path(tmp).rglob('completed.json')))
                return
            result=remote.main(request)
            self.assertEqual(network.call_args.args[1],observed) if action in ('ready','deploy') else None
            self.assertEqual(result['result']['inventory']['report']['captured_at'],
                             (action_result or {}).get('inventory',observed)['report']['captured_at'])
            return result,observed
    def test_ready_retry_propagates_the_actual_new_inventory(self):
        result,observed=self.invoke('ready')
        self.assertEqual(result['result']['inventory'],observed)
    def test_deploy_retry_propagates_the_actual_new_inventory(self):
        result,observed=self.invoke('deploy')
        self.assertEqual(result['result']['inventory'],observed)
    def test_later_erase_inventory_is_not_replaced(self):
        later=inventory(profile())
        result,_=self.invoke('erase',{'storageMode':'direct','inventory':later})
        self.assertEqual(result['result']['inventory'],later)
    def test_failure_never_returns_a_successful_refreshed_result(self):
        self.invoke('ready',failure=True)

class NetworkReadyAttachTests(unittest.TestCase):
    """Pure fake CLI: attach may replace a generated Neutron MAC, never real I/O."""
    def setUp(self):
        from copy import deepcopy
        self.copy=deepcopy
        self.p=profile()
        self.p.update(ip='192.0.2.30',network='SYN-NET',subnet='SYN-SUBNET',project='SYN-PROJECT')
        self.n=node(self.p);self.vif=str(uuid.uuid4());self.physical=str(uuid.uuid4())
        self.port={'id':self.vif,'network_id':self.p['network'],'project_id':self.p['project'],
            'fixed_ips':[{'subnet_id':self.p['subnet'],'ip_address':self.p['ip']}],
            'mac_address':'fa:16:3e:00:00:01','binding_vnic_type':'baremetal',
            'port_security_enabled':False,'security_group_ids':[],'device_id':'','binding_host_id':''}
        self.attached=[];self.writes=[];self.calls=[];self.exists=True
        self.mac_updates=True;self.attach_visible=True;self.duplicate_ip=False;self.other_mac=False;self.drift=None
        remote.WRITES=False;remote.BATCH=None
    def cli(self,*args,**kwargs):
        self.calls.append((args,kwargs))
        if kwargs.get('write'):self.writes.append(args)
        if args[:3]==('neutron','port','list'):
            if '--fixed-ip' in args:
                return ([{'ID':self.vif}]+([{'ID':'SYN-DUPLICATE'}] if self.duplicate_ip else [])) if self.exists else []
            return [{'ID':'SYN-OTHER'}] if self.other_mac else ([{'ID':self.vif}] if self.exists and self.port['mac_address']==self.p['mac'] else [])
        if args[:3]==('neutron','port','show'):return self.copy(self.port) if self.exists else None
        if args[:3]==('neutron','network','show'):
            return {'port_security_enabled':False,'provider:network_type':'flat','provider:physical_network':'physnet1','project_id':self.p['project'],**getattr(self,'net_change',{})}
        if args[:3]==('neutron','port','create'):
            self.exists=True;self.port['mac_address']=self.p['mac'];return self.copy(self.port)
        if args[:3]==('ironic','baremetal','port'):
            return [{'UUID':self.physical,'Address':self.p['mac']}]
        if args[:5]==('ironic','baremetal','node','vif','attach'):
            if self.mac_updates:self.port['mac_address']=self.p['mac']
            if self.attach_visible:self.attached=[{'ID':self.vif}]
            if self.drift:self.port.update(self.drift)
            return
        if args[:5]==('ironic','baremetal','node','vif','detach'):
            self.attached=[];return
        if args[:4]==('ironic','baremetal','node','provide'):
            self.n['provision_state']='available';return
        raise AssertionError('Unexpected fake CLI call: '+repr(args))
    def run_network(self):
        with patch.object(remote,'manageable',return_value=self.n),patch.object(remote,'read_node',side_effect=lambda p:self.copy(self.n)),\
             patch.object(remote,'vifs',side_effect=lambda p:self.copy(self.attached)),patch.object(remote,'api_call',side_effect=self.cli),patch.object(remote,'event') as events:
            self.events = events
            return remote.network_ready(self.p,inventory(self.p))
    def test_generated_mac_is_attached_to_exact_physical_port_then_reread_before_provide(self):
        self.assertEqual(self.run_network(),{'vif':self.vif})
        self.assertEqual([c[:5] for c in self.writes],
                         [('ironic','baremetal','node','vif','attach'),('ironic','baremetal','node','provide',self.p['nodeUuid'])])
        self.assertIn('--port-uuid',self.writes[0]);self.assertIn(self.physical,self.writes[0])
        attach=next(i for i,(c,k) in enumerate(self.calls) if c[:5]==('ironic','baremetal','node','vif','attach'))
        provide=next(i for i,(c,k) in enumerate(self.calls) if c[:4]==('ironic','baremetal','node','provide'))
        self.assertTrue(any(c[:3]==('neutron','port','show') for c,k in self.calls[attach+1:provide]))
        self.assertFalse(any(c[:3] in [('neutron','port','set'),('neutron','port','delete'),('neutron','port','create')] for c in self.writes))
    def test_matching_unattached_mac_and_new_port_paths_still_work(self):
        self.port['mac_address']=self.p['mac'];self.run_network()
        self.setUp();self.exists=False;self.run_network()
        self.assertEqual(self.writes[0][:3],('neutron','port','create'))
    def test_already_attached_port_is_not_attached_again(self):
        self.attached=[{'ID':self.vif}];self.port['mac_address']=self.p['mac']
        self.run_network()
        self.assertEqual(len(self.writes),1);self.assertEqual(self.writes[0][3],'provide')
    def test_unattached_ip_conflicts_return_fixed_reason_and_write_nothing(self):
        for change in [
            {'device_owner': 'network:distributed', 'binding_vnic_type': 'normal',
             'fixed_ips': [*self.port['fixed_ips'], {'subnet_id': 'SYN-OTHER', 'ip_address': '192.0.2.99'}]},
            {'device_owner': 'network:dhcp'},
            {'fixed_ips': []},
            {'binding_vnic_type': 'normal'},
        ]:
            with self.subTest(change=change):
                self.setUp()
                self.port.update(device_id='SYN-PRIVATE-DEVICE-ID', **change)
                with patch.object(remote, 'main', side_effect=lambda _: self.run_network()):
                    result = remote.run({'action': 'ready', 'profile': self.p}, api=None, engine=None, emit=lambda _: None)
                self.assertEqual(result['reason'], 'IP_IN_USE_BY_PORT')
                self.assertFalse(result['writesStarted'])
                self.assertEqual(self.writes, [])
                message = self.events.call_args.args[0]
                if 'device_owner' in change:
                    self.assertIn(change['device_owner'], message)
                self.assertIn(self.vif[:8], message)
                self.assertIn('未做任何寫入', message)
                self.assertNotIn(self.vif, message)
                self.assertNotIn(self.p['ip'], message)
                self.assertNotIn('SYN-PRIVATE-DEVICE-ID', message)

    def test_real_ip_or_mac_conflicts_stop_before_any_write(self):
        for field in ['duplicate_ip','other_mac']:
            with self.subTest(field=field):
                self.setUp();setattr(self,field,True)
                with self.assertRaisesRegex(RuntimeError,'IP_OR_MAC_CONFLICT'):self.run_network()
                self.assertEqual(self.writes,[])
    def test_wrong_identity_owner_or_security_is_not_reused(self):
        for change,reason in [({'network_id':'SYN-OTHER'},'VIF_IDENTITY_CHANGED'),
                ({'project_id':'SYN-OTHER'},'VIF_IDENTITY_CHANGED'),
                ({'fixed_ips':[]},'VIF_IDENTITY_CHANGED'),
                ({'device_id':'SYN-OTHER'},'PORT_ALREADY_BOUND'),
                ({'binding_host_id':'SYN-OTHER'},'PORT_ALREADY_BOUND'),
                ({'binding_vnic_type':'normal'},'NETWORK_POLICY_CHANGED'),
                ({'port_security_enabled':True},'NETWORK_POLICY_CHANGED'),
                ({'security_group_ids':['SYN-GROUP']},'NETWORK_POLICY_CHANGED')]:
            with self.subTest(change=change):
                self.setUp();self.port.update(change)
                if 'fixed_ips' in change or 'binding_vnic_type' in change:
                    self.attached = [{'ID': self.vif}]
                    self.port['mac_address'] = self.p['mac']
                with self.assertRaisesRegex(RuntimeError,reason):self.run_network()
                self.assertEqual(self.writes,[])
    def test_policy_hidden_neutron_fields_are_accepted_but_visible_mismatch_stops(self):
        # Owner-project member credentials cannot read provider:* or binding:host_id (admin-only).
        self.setUp();self.exists=False;self.net_change={'provider:network_type':None,'provider:physical_network':None}
        self.port['binding_host_id']=None
        self.assertEqual(self.run_network(),{'vif':self.vif})
        self.assertIn(('neutron','port','create'),[c[:3] for c in self.writes])
        for change in [{'provider:network_type':'vlan'},{'provider:physical_network':'physnet9'},{'port_security_enabled':True}]:
            with self.subTest(change=change):
                self.setUp();self.exists=False;self.net_change=change
                with self.assertRaisesRegex(RuntimeError,'NETWORK_POLICY_CHANGED'):self.run_network()
                self.assertNotIn(('neutron','port','create'),[c[:3] for c in self.writes])
    def test_attach_without_mac_update_or_with_identity_drift_never_provides(self):
        for change in [None,{'network_id':'SYN-OTHER'},{'project_id':'SYN-OTHER'},{'fixed_ips':[]}]:
            with self.subTest(change=change):
                self.setUp();self.mac_updates=change is not None;self.drift=change
                with self.assertRaisesRegex(RuntimeError,'VIF_IDENTITY_CHANGED'):self.run_network()
                self.assertEqual(len(self.writes),1);self.assertEqual(self.writes[0][4],'attach')
    def test_attach_must_be_visible_and_missing_port_is_repaired_without_storage_writes(self):
        self.attach_visible=False
        with self.assertRaisesRegex(RuntimeError,'VIF_NOT_ATTACHED'):self.run_network()
        self.assertEqual(len(self.writes),1)
        self.setUp();self.attached=[{'ID':self.vif}];self.exists=False
        self.assertEqual(self.run_network(),{'vif':self.vif})
        self.assertEqual([c[:3] for c in self.writes],[('ironic','baremetal','node'),('neutron','port','create'),('ironic','baremetal','node'),('ironic','baremetal','node')])
        self.assertEqual(self.writes[0][3:5],('vif','detach'));self.assertEqual(self.writes[2][3:5],('vif','attach'))
        self.assertFalse(any('clean' in c or 'delete' in c for c in self.writes))
    def test_neutron_read_failure_never_means_missing_or_triggers_detach(self):
        self.attached=[{'ID':self.vif}]
        original=self.cli
        def fail(*args,**kw):
            if args[:3]==('neutron','port','show'):raise RuntimeError('CLI_FAILED_OR_UNCERTAIN_NO_RETRY')
            return original(*args,**kw)
        with patch.object(self,'cli',side_effect=fail),patch.object(remote,'release_recycle_vif') as detach:
            with self.assertRaisesRegex(RuntimeError,'CLI_FAILED'):self.run_network()
            detach.assert_not_called()
        self.assertEqual(self.writes,[])
    def test_owner_or_security_drift_after_attach_blocks_provide(self):
        for change,reason in [({'device_id':'SYN-OTHER'},'PORT_ALREADY_BOUND'),
                ({'binding_host_id':'SYN-OTHER'},'PORT_ALREADY_BOUND'),
                ({'security_group_ids':['SYN-GROUP']},'NETWORK_POLICY_CHANGED')]:
            with self.subTest(change=change):
                self.setUp();self.drift=change
                with self.assertRaisesRegex(RuntimeError,reason):self.run_network()
                self.assertEqual(len(self.writes),1);self.assertEqual(self.writes[0][4],'attach')

class RecycleEvidenceTests(unittest.TestCase):
    def test_main_continuation_dispatch_never_enters_full_recycle_or_generic_retry(self):
        from contextlib import ExitStack
        p=profile();p.update(nodeUuid='109ee51b-ae23-4b76-9e20-6adf6bbb8596',nodeName='aidchela01')
        live={'node':{'provision_state':'manageable'},'vifs':[],'checkedAt':'SYN'}
        request={'profile':p,'action':'recycle','authorized':True,'exclusiveWindow':True,'expected':live,
            'jobId':str(uuid.uuid4()),'retryOf':str(uuid.uuid4()),'storageMode':'direct',
            'resumeNetworkOnly':True,'recycleSourceJobId':str(uuid.uuid4()),'recycleReceiptDigest':'a'*64}
        with tempfile.TemporaryDirectory() as tmp,ExitStack() as stack:
            real_path=Path
            stack.enter_context(patch.object(remote,'Path',side_effect=lambda x:real_path(tmp) if str(x)=='/root/ironic-lifecycle/runs' else real_path(x)))
            stack.enter_context(patch.object(remote,'snapshot',return_value=live))
            stack.enter_context(patch.object(remote,'tools'))
            blocked=[stack.enter_context(patch.object(remote,name,side_effect=AssertionError(name))) for name in ('recover_retry','recycle','clean','retire','remove_native_raid')]
            ipa=stack.enter_context(patch.object(remote,'ensure_ipa'))
            resume=stack.enter_context(patch.object(remote,'resume_recycle_network',return_value={'networkOnly':True}))
            result=remote.main(request)
            self.assertTrue(result['ok']);resume.assert_called_once_with(p,request['recycleSourceJobId'],'a'*64)
            ipa.assert_called_once_with(p)
            for mock in blocked:mock.assert_not_called()
            request['jobId']=str(uuid.uuid4());resume.side_effect=RuntimeError('RECYCLE_RECEIPT_CHANGED')
            with self.assertRaisesRegex(RuntimeError,'RECEIPT_CHANGED'):remote.main(request)
            self.assertEqual(len(list(real_path(tmp).rglob('completed.json'))),1)
            for mock in blocked:mock.assert_not_called()

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.p=profile();self.source=str(uuid.uuid4())
        self.folder=self.root/('demo-20261020-'+self.source);self.folder.mkdir()
        self.erase_run=str(uuid.uuid4());self.inspect_run=str(uuid.uuid4())
        self.intent={'action':'recycle','job_id':self.source,'node_uuid':self.p['nodeUuid'],'storageMode':'raid1','operator_authorized':True}
        self.steps=[{'interface':'deploy','step':'aidc_disk_clean','args':{'run_id':self.erase_run,'expected_node_uuid':self.p['nodeUuid'],
            'expected_macs':[self.p['mac']],'expected_devices':remote.role_disks(self.p),'execution_authorized':True,
            'exclusive_window_confirmed':True,'storage_retired_confirmed':True,'destructive_confirmation':'ERASE ALL LISTED DISKS ON '+self.p['nodeUuid']}},
            {'interface':'deploy','step':'aidc_collect_hardware_inventory','args':{'run_id':self.inspect_run,'expected_node_uuid':self.p['nodeUuid'],'expected_macs':[self.p['mac']]}}]
        self.report={'node_uuid':self.p['nodeUuid'],'run_id':self.erase_run,'status':'completed','erase_executed':True,
            'results':[{'wwn':d['wwn'],'status':'completed','method':'nvme_format_user_data_erase',  # profile() disks are NVMe
                        'evidence':{'command_exit':0,'partition_check':'empty','signature_check':'empty'}} for d in self.p['disks']]}
        self.artifact=inventory(self.p);self.artifact['report']['run_id']=self.inspect_run
        self.artifact['report']['captured_at']='2000-01-01T00:00:00Z'
        self.artifact['report_sha256']=digest(self.artifact['report'])
        self.write('intent.json',self.intent)
        self.write('failed-or-uncertain.json',{'reason':'DANGLING_VIF_REQUIRES_OPERATOR_REPAIR','writesStarted':True})
        self.write('disk-clean.DESTRUCTIVE-'+self.inspect_run+'.json',self.steps)
        self.write('disk-clean-report.json',self.report)
        self.write('inventory-artifact-'+self.inspect_run+'.json',self.artifact)
        real_path=Path
        self.path_patch=patch.object(remote,'Path',side_effect=lambda x: self.root if str(x)=='/root/ironic-lifecycle/runs' else real_path(x))
        self.path_patch.start();self.addCleanup(self.path_patch.stop)
    def write(self,name,value):
        (self.folder/name).write_text(json.dumps(value),encoding='utf8')
    def test_old_verified_erase_receipt_is_read_without_refreshing_timestamp_or_running_cli(self):
        with patch.object(remote,'api_call') as cli:
            result=remote.recycle_evidence(self.p,self.source)
        self.assertEqual(result['sourceJobId'],self.source);self.assertEqual(len(result['receiptDigest']),64)
        self.assertEqual(self.artifact['report']['captured_at'],'2000-01-01T00:00:00Z');cli.assert_not_called()
    def test_sata_sanitize_receipt_is_accepted_and_method_bound_to_transport(self):
        # Real recycle receipts mix SATA (ATA Sanitize: SD0 + last_success, no command_exit) and NVMe disks.
        first=self.p['disks'][0]
        sata=dict(first,transport='sata',model='Synthetic SATA',serial='SATA-0',wwn='0xsyntheticsata0')
        self.p['disks'].append(sata)
        self.steps[0]['args']['expected_devices']=remote.role_disks(self.p)
        self.write('disk-clean.DESTRUCTIVE-'+self.inspect_run+'.json',self.steps)
        self.artifact=inventory(self.p);self.artifact['report']['run_id']=self.inspect_run
        self.artifact['report_sha256']=digest(self.artifact['report'])
        self.write('inventory-artifact-'+self.inspect_run+'.json',self.artifact)
        good={'wwn':sata['wwn'],'status':'completed','method':'ata_sanitize_block_erase',
              'evidence':{'status':'SD0','last_success':True,'method':'ATA Sanitize Block Erase','partition_check':'empty','signature_check':'empty'}}
        self.report['results'].append(good);self.write('disk-clean-report.json',self.report)
        self.assertEqual(remote.recycle_evidence(self.p,self.source)['erasedDiskCount'],len(self.p['disks']))
        for change in ({'last_success':False},{'status':'SD2'},{'last_success':None}):
            self.report['results'][-1]=dict(good,evidence=dict(good['evidence'],**change));self.write('disk-clean-report.json',self.report)
            with self.assertRaisesRegex(RuntimeError,'ERASE_NOT_COMPLETE'):remote.recycle_evidence(self.p,self.source)
        self.report['results'][-1]=dict(good,method='nvme_format_user_data_erase');self.write('disk-clean-report.json',self.report)
        with self.assertRaisesRegex(RuntimeError,'ERASE_NOT_COMPLETE'):remote.recycle_evidence(self.p,self.source)
        self.report['results'][-1]=good;self.report['results'][0]=dict(self.report['results'][0],method='ata_sanitize_block_erase')
        self.write('disk-clean-report.json',self.report)
        with self.assertRaisesRegex(RuntimeError,'ERASE_NOT_COMPLETE'):remote.recycle_evidence(self.p,self.source)
    def test_receipt_accepts_only_a_bare_leading_agent_raid_delete_step(self):
        # Agent-RAID nodes erase with [raid delete_configuration, aidc_disk_clean, inventory].
        raid={'interface':'raid','step':'delete_configuration'}
        self.write('disk-clean.DESTRUCTIVE-'+self.inspect_run+'.json',[raid]+self.steps)
        self.assertEqual(remote.recycle_evidence(self.p,self.source)['sourceJobId'],self.source)
        for first in ({'interface':'raid','step':'create_configuration'},dict(raid,args={'x':1}),self.steps[1]):
            self.write('disk-clean.DESTRUCTIVE-'+self.inspect_run+'.json',[first]+self.steps)
            with self.assertRaisesRegex(RuntimeError,'STEPS_CHANGED'):remote.recycle_evidence(self.p,self.source)
        self.write('disk-clean.DESTRUCTIVE-'+self.inspect_run+'.json',[raid,raid]+self.steps)
        with self.assertRaisesRegex(RuntimeError,'STEPS_CHANGED'):remote.recycle_evidence(self.p,self.source)
    def test_receipt_rejects_partial_wrong_node_or_disk_and_completed_source(self):
        self.report['results'][0]['evidence']['partition_check']='present';self.write('disk-clean-report.json',self.report)
        with self.assertRaisesRegex(RuntimeError,'ERASE_NOT_COMPLETE'):remote.recycle_evidence(self.p,self.source)
        self.report['results'][0]['evidence']['partition_check']='empty';self.report['node_uuid']=str(uuid.uuid4());self.write('disk-clean-report.json',self.report)
        with self.assertRaisesRegex(RuntimeError,'ERASE_NOT_COMPLETE'):remote.recycle_evidence(self.p,self.source)
        self.write('completed.json',{})
        with self.assertRaisesRegex(RuntimeError,'NOT_NETWORK_ONLY'):remote.recycle_evidence(self.p,self.source)
    def test_missing_or_changed_proof_never_falls_back_to_erase(self):
        proof=remote.recycle_evidence(self.p,self.source)
        self.write('failed-or-uncertain.json',{'reason':'IP_OR_MAC_CONFLICT','writesStarted':True})
        with patch.object(remote,'clean') as clean,patch.object(remote,'release_recycle_vif') as detach:
            with self.assertRaisesRegex(RuntimeError,'RECEIPT_CHANGED'):remote.resume_recycle_network(self.p,self.source,proof['receiptDigest'])
            clean.assert_not_called();detach.assert_not_called()
        (self.folder/'disk-clean-report.json').unlink()
        with self.assertRaisesRegex(RuntimeError,'FILE_INVALID'):remote.recycle_evidence(self.p,self.source)
    def test_network_resume_only_inspects_and_provides_with_no_retire_raid_or_erase(self):
        proof=remote.recycle_evidence(self.p,self.source);fresh=inventory(self.p)
        with patch.object(remote,'manageable') as manageable,patch.object(remote,'release_recycle_vif') as detach,\
             patch.object(remote,'clean',return_value={'inventory':fresh}) as clean,patch.object(remote,'network_ready',return_value={'vif':'SYN'}) as ready,\
             patch.object(remote,'retire') as retire,patch.object(remote,'remove_native_raid') as raid:
            result=remote.resume_recycle_network(self.p,self.source,proof['receiptDigest'])
            clean.assert_called_once_with(self.p,storage_mode='direct');detach.assert_called_once_with(self.p,'direct')
            ready.assert_called_once_with(self.p,fresh,'direct');retire.assert_not_called();raid.assert_not_called()
        self.assertTrue(result['networkOnly']);self.assertEqual(result['storageMode'],'direct')

class RecycleDetachTests(unittest.TestCase):
    setUp=NetworkReadyAttachTests.setUp
    def test_inspection_and_erase_detach_before_clean_and_abort_if_detach_is_unconfirmed(self):
        for erase in (False,True):
            seen=[]
            with self.subTest(erase=erase),tempfile.TemporaryDirectory() as temp:
                remote.BATCH=Path(temp)
                with patch.object(remote,'manageable'),patch.object(remote,'release_recycle_vif',side_effect=lambda *a:seen.append('detach')) as detach,\
                     patch.object(remote,'set_clean_policy'),patch.object(remote,'api_call',side_effect=lambda *a,**kw:seen.append('clean')),\
                     patch.object(remote,'archive_inventory',side_effect=RuntimeError('SYN-ARCHIVE-STOP')):
                    with self.assertRaisesRegex(RuntimeError,'SYN-ARCHIVE-STOP'):remote.clean(self.p,erase,inventory(self.p))
                    self.assertEqual(seen,['detach','clean'])
                    detach.assert_called_once_with(self.p,'direct')
                with patch.object(remote,'manageable'),patch.object(remote,'release_recycle_vif',side_effect=RuntimeError('DETACH_NOT_CONFIRMED')),patch.object(remote,'api_call') as cli:
                    with self.assertRaisesRegex(RuntimeError,'DETACH_NOT_CONFIRMED'):remote.clean(self.p,erase,inventory(self.p))
                    cli.assert_not_called()
    def cli(self,*args,**kw):
        if args[:5]==('ironic','baremetal','node','vif','detach'):
            self.calls.append((args,kw));self.writes.append(args);self.attached=[]
            self.port['mac_address']='fa:16:3e:00:00:01';return
        return NetworkReadyAttachTests.cli(self,*args,**kw)
    def test_live_or_missing_old_vif_is_detached_but_no_neutron_port_is_deleted(self):
        for missing in [False,True]:
            with self.subTest(missing=missing):
                self.setUp();self.attached=[{'ID':self.vif}];self.exists=not missing;self.port['mac_address']=self.p['mac']
                with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'vifs',side_effect=lambda p:self.copy(self.attached)),\
                     patch.object(remote,'api_call',side_effect=self.cli),patch.object(remote,'event'):
                    remote.release_recycle_vif(self.p)
                self.assertEqual(self.attached,[]);self.assertEqual(len(self.writes),1)
                self.assertEqual(self.writes[0][4],'detach')
    def test_deploy_retry_handles_reset_unbound_mac_but_refuses_conflicts(self):
        for case in ('unbound-reset','foreign-mac-owner','bound-mac-mismatch','malformed-mac'):
            with self.subTest(case=case),tempfile.TemporaryDirectory() as temp:
                self.setUp()
                p=self.p
                self.n.update(provision_state='deploy failed',target_provision_state='active',last_error='SYN-FAILED')
                self.attached=[{'ID':self.vif}]
                self.port.update(mac_address=p['mac'],binding_host_id=p['nodeUuid'])
                archived=inventory(p)
                expected={'node':{'provision_state':'deploy failed'},'vifs':self.copy(self.attached)}
                request={'action':'deploy','profile':p,'jobId':str(uuid.uuid4()),'retryOf':str(uuid.uuid4()),
                         'authorized':True,'exclusiveWindow':True,'expected':expected,'receiptRoot':temp,
                         'storageTarget':{'kind':'disk','memberWwns':[p['disks'][0]['wwn']]}}

                def cli(*args,**kw):
                    if args[:3]==('ironic','baremetal','node') and args[3] in ('set','undeploy','manage','clean'):
                        self.assertTrue(kw.get('write'))
                        self.writes.append(args)
                        if args[3]=='undeploy':
                            self.n.update(provision_state='available',target_provision_state=None,last_error=None)
                            self.port.update(mac_address='invalid' if case=='malformed-mac' else 'fa:16:3e:00:11:22',
                                             binding_host_id=p['nodeUuid'] if case=='bound-mac-mismatch' else '')
                            self.other_mac=case=='foreign-mac-owner'
                        if args[3]=='manage':
                            self.n['provision_state']='manageable'
                        return
                    return self.cli(*args,**kw)

                with patch.object(remote,'enrolled_profile',return_value=(False,False,False)),\
                     patch.object(remote,'snapshot',return_value=expected),patch.object(remote,'tools'),\
                     patch.object(remote,'_API',None),patch.object(remote,'BATCH',None),\
                     patch.object(remote,'read_node',side_effect=lambda _:self.copy(self.n)),\
                     patch.object(remote,'vifs',side_effect=lambda _:self.copy(self.attached)),\
                     patch.object(remote,'api_call',side_effect=cli),patch.object(remote,'event'),\
                     patch.object(remote,'archive_inventory',return_value=(archived,None)),\
                     patch.object(remote,'deploy',return_value={'deployReceipt':'SYN'}) as deploy:
                    if case=='unbound-reset':
                        self.assertTrue(remote.main(request)['ok'])
                        self.assertEqual(deploy.call_args.args[1],archived)
                        steps=[(call[3],call[4]) if call[3]=='vif' else call[3] for call in self.writes]
                        self.assertLess(steps.index('undeploy'),steps.index(('vif','detach')))
                        self.assertLess(steps.index(('vif','detach')),steps.index('clean'))
                        self.assertLess(steps.index('clean'),steps.index(('vif','attach')))
                        self.assertEqual(self.attached,[{'ID':self.vif}])
                        self.assertEqual(self.port['mac_address'],p['mac'])
                    else:
                        with self.assertRaisesRegex(RuntimeError,'VIF_IDENTITY_CHANGED'):
                            remote.main(request)
                        deploy.assert_not_called()
                        self.assertEqual(self.attached,[{'ID':self.vif}])
                        self.assertFalse(any(call[3] in ('vif','clean') for call in self.writes))

    def test_foreign_port_or_busy_node_is_not_detached(self):
        self.attached=[{'ID':self.vif}];self.port['mac_address']=self.p['mac'];self.port['project_id']='SYN-OTHER'
        with patch.object(remote,'read_node',return_value=self.n),patch.object(remote,'vifs',return_value=self.attached),\
             patch.object(remote,'api_call',side_effect=self.cli):
            with self.assertRaisesRegex(RuntimeError,'VIF_IDENTITY'):remote.release_recycle_vif(self.p)
        self.assertEqual(self.writes,[])

class NewNodeDiscovery(unittest.TestCase):
    def test_discovery_accepts_new_disk_counts_but_never_authorizes_storage(self):
        p=profile();p.update(inventoryOnly=True,registeredNode=True)
        for count in (0,1,3,6):
            a=inventory(p);a['report']['disks']['devices']=[{'model':'NEW-'+str(i)} for i in range(count)]
            a['report_sha256']=digest(a['report'])
            self.assertEqual(len(remote.validate_inventory(p,a)['disks']['devices']),count)
        for action in ('erase','ready','deploy','recycle','configdrive-read'):
            with patch.object(remote,'read_node') as read:
                with self.assertRaisesRegex(RuntimeError,'NEW_NODE_INSPECTION_ONLY'):
                    remote.main({'profile':p,'action':action})
                read.assert_not_called()
    def test_new_enroll_can_validate_selected_ipa_without_existing_disk_allowlist(self):
        p=profile();p.update(inventoryOnly=True,registeredNode=True,kernelSha512='a'*128,ramdiskSha512='b'*128)
        n=node(p);n['provision_state']='enroll';n['power_state']=None
        n['driver_info']['bootloader']='file:///synthetic/esp.img'
        def image(*args,**kwargs):
            self.assertFalse(kwargs.get('write'))
            key='kernel' if args[3]==p['kernel'] else 'ramdisk'
            return {'id':p[key],'status':'active','disk_format':'aki' if key=='kernel' else 'ari',
                    'properties':{'os_hash_algo':'sha512','os_hash_value':p[key+'Sha512']}}
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call',side_effect=image) as cli:
            remote.ensure_ipa(p)
            self.assertEqual(cli.call_count,2)
        n['provision_state']='manage failed'
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call',side_effect=image) as cli:
            remote.recover_retry(p,'prepare','direct')
            self.assertEqual(cli.call_count,2)
            n['target_provision_state']='manageable'
            with self.assertRaisesRegex(RuntimeError,'NEW_NODE_NOT_IDLE'):remote.recover_retry(p,'prepare','direct')
    def test_new_bmc_or_port_identity_drift_is_rejected_before_snapshot(self):
        p=profile();p.update(inventoryOnly=True,registeredNode=True,bmcAddress='https://192.168.100.243',redfishSystemId='/redfish/v1/Systems/1')
        n=node(p)
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'NEW_NODE_BMC_IDENTITY_CHANGED'):
                remote.main({'profile':p,'action':'snapshot'})
            cli.assert_not_called()
        n['driver_info'].update(redfish_address=p['bmcAddress'],redfish_system_id=p['redfishSystemId'])
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call',return_value=[{'Address':'02:ff:ff:ff:ff:ff'}]),patch.object(remote,'snapshot') as snap:
            with self.assertRaisesRegex(RuntimeError,'NEW_NODE_PHYSICAL_IDENTITY_CHANGED'):
                remote.main({'profile':p,'action':'snapshot'})
            snap.assert_not_called()

class ApprovedNewNode(unittest.TestCase):
    def approved(self,count=6):
        p=profile();p.update(registeredNode=True,inventoryOnly=False,bmcAddress='https://192.168.100.243',redfishSystemId='/redfish/v1/Systems/1',
            storageApproval={'planId':str(uuid.uuid4()),'approvedAt':'2026-10-27T00:00:00Z'},
            disks=[{'wwn':'eui.approved'+str(i),'serial':'SYN-A'+str(i),'model':'Synthetic SATA','transport':'sata','size_bytes':960*10**9} for i in range(count)])
        return p
    def test_approved_disk_set_must_match_exactly_for_any_count(self):
        p=self.approved()
        self.assertEqual(len(remote.validate_inventory(p,inventory(p))['disks']['devices']),6)
        extra=inventory({**p,'disks':p['disks']+[{**p['disks'][0],'wwn':'eui.extra','serial':'SYN-EXTRA'}]})
        with self.assertRaisesRegex(RuntimeError,'EXACT_DISK_IDENTITIES_REQUIRED'):remote.validate_inventory(p,extra)
    def test_registered_node_without_valid_approval_never_leaves_discovery(self):
        for broken in ({'storageApproval':None},{'disks':[]},{'disks':[{'wwn':'eui.x','serial':'S','model':'M','transport':'sata','size_bytes':1}]*2}):
            p={**self.approved(),**broken}
            with patch.object(remote,'read_node') as read:
                with self.assertRaisesRegex(RuntimeError,'PILOT_ONLY'):remote.main({'profile':p,'action':'erase'})
                read.assert_not_called()
    def test_three_disk_node_without_raid_is_direct_for_idle_and_retry(self):
        p=self.approved(3);n=node(p)
        for empty in ({},None,{'logical_disks':[]}):
            n['raid_config']=empty;n['target_raid_config']=empty
            self.assertFalse(remote.raid_matches(p,n))
            remote.idle(n,p,'direct')
        target=remote.bind_storage_target(p,{'kind':'disk','memberWwns':[p['disks'][2]['wwn']]},'direct')
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'clean',return_value={'inventory':'SYN-INV'}) as clean:
            self.assertEqual(remote.retry_inspection(target,'deploy','direct'),'SYN-INV')
            clean.assert_called_once()
        n['raid_config']={'logical_disks':[{'raid_level':'1'}]}
        with self.assertRaisesRegex(RuntimeError,'EXACT_TWO_OS_MEMBERS_REQUIRED|RAID_NOT_OWNED'):remote.idle(n,p,'direct')
    def test_deployment_proof_stays_pilot_only(self):
        with patch.object(remote,'read_node') as read:
            with self.assertRaisesRegex(RuntimeError,'DEPLOYMENT_PROOF_PILOT_ONLY'):
                remote.main({'profile':self.approved(),'action':'deployment-proof','sourceJobId':str(uuid.uuid4())})
            read.assert_not_called()
    def test_approved_node_requires_its_own_configdrive_and_keeps_identity_fence(self):
        p=self.approved()
        for action,reason in (('deploy','CONFIGDRIVE_SELECTION_REQUIRED'),('configdrive-read','CONFIGDRIVE_BASELINE_NOT_AVAILABLE')):
            with patch.object(remote,'read_node') as read:
                with self.assertRaisesRegex(RuntimeError,reason):remote.main({'profile':p,'action':action})
                read.assert_not_called()
        n=node(p)
        with patch.object(remote,'read_node',return_value=n),patch.object(remote,'api_call') as cli:
            with self.assertRaisesRegex(RuntimeError,'NEW_NODE_BMC_IDENTITY_CHANGED'):remote.main({'profile':p,'action':'erase'})
            cli.assert_not_called()

class CleanFailedReasonTests(unittest.TestCase):
    """T167: a deterministic Ironic `clean failed` names an audited reason, never raw last_error.
    Real remote.run + real JobEngine (fake clock) + FakeOpenStack, as in test_w14_integration."""
    SATA='SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED'
    def harness(self,erase=True):
        import test_w14_integration as w14  # lazy: that module imports this one
        h=w14.Harness(erase=erase);self.addCleanup(h.stack.close)
        return h
    def fail_clean(self,h,last_error,*,stuck=False):
        api=h.api;original=api.set_node_provision_state
        def set_state(node_id,target,**kw):
            value=original(node_id,target,**kw)
            if target=='clean':
                api.node_data[node_id].update(**({'provision_state':'clean wait','target_provision_state':'manageable','last_error':None} if stuck
                    else {'provision_state':'clean failed','target_provision_state':None,'last_error':last_error}))
            return value
        api.set_node_provision_state=set_state
    def source(self,report=None,error=None):
        class Source:
            def __init__(s):s.reads=[]
            def read(s,node,run,kind):
                s.reads.append(kind)
                if error is not None:raise error
                return {'report':report,'sha256':digest(report)} if report is not None and kind=='erase' else None
        return Source()
    def persisted(self,h):
        # Every SQLite row and run file the engine wrote (C2 secret boundary).
        import sqlite3
        conn=sqlite3.connect(h.runs_dir/'jobengine.sqlite')
        try:
            tables=[r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")]
            rows=[repr(row) for t in tables for row in conn.execute('SELECT * FROM '+t)]
        finally:conn.close()
        files=[f.read_text(encoding='utf-8',errors='replace') for f in h.runs_dir.rglob('*') if f.is_file() and f.suffix=='.json']
        return '\n'.join(rows+files)
    def blocked_report(self,h,**change):
        p=h.p;run=h.upload['runs']['erase']['runId']
        r={'schema_version':'aidc-disk-clean/v1','node_uuid':p['nodeUuid'],'run_id':run,'status':'blocked-before-mutation',
           'erase_executed':False,'storage_deactivated':False,'diagnostic_stage':'native-probe','probe_index':1,'reason':self.SATA,
           'plan':{'members':{'data':[{'wwn':d['wwn'],'serial':d['serial'],'model':d['model']} for d in sorted(p['disks'],key=lambda d:d['wwn'])]}},
           'inventory_before':{'node_uuid':p['nodeUuid']},'results':[]}
        r.update(change);return r
    def errors(self,h):
        return [e['message'] for e in h.events if e['kind']=='error']

    def test_blocked_before_mutation_report_names_reason_stage_and_disk(self):
        h=self.harness();report=self.blocked_report(h);h.source=self.source(report)
        secret='SYN-PROVIDER-SECRET-'+uuid.uuid4().hex
        self.fail_clean(h,'Clean step deploy.aidc_disk_clean failed on node %s: AIDC disk-clean stopped: %s; inspect retained report; no automatic retry %s'
                        %(h.p['nodeUuid'],self.SATA,secret))
        result=h.run(seed=False)
        self.assertIs(result['ok'],False);self.assertEqual(result['jobStatus'],'failed')
        self.assertIs(result['quarantine'],False);self.assertEqual(result['reason'],self.SATA)
        self.assertIs(result['writeApplied'],True);self.assertFalse(result['automatic_retry'])
        self.assertEqual(len(h.clean_writes()),1,'never resubmits the clean')
        saved=list(h.runs_dir.rglob('disk-clean-failed-report.json'))
        self.assertEqual(len(saved),1)
        self.assertEqual(json.loads(saved[0].read_text())['reason'],self.SATA)
        self.assertFalse((saved[0].parent/'disk-clean-report.json').exists())
        self.assertEqual(json.loads((saved[0].parent/'failed-or-uncertain.json').read_text())['reason'],self.SATA)
        message=[m for m in self.errors(h) if '寫入前安全阻擋' in m]
        self.assertEqual(len(message),1)
        first=sorted(h.p['disks'],key=lambda d:d['wwn'])[0]
        for part in (self.SATA,'native-probe',first['wwn'],first['model'],'尚未對任何磁碟執行寫入'):self.assertIn(part,message[0])
        blob=self.persisted(h)+json.dumps(result,ensure_ascii=False)+json.dumps(h.events,ensure_ascii=False)
        self.assertNotIn(secret,blob);self.assertNotIn('inspect retained report',blob)
        self.assertNotIn('CLI_WRITE_RESULT_UNCERTAIN',result['reason'])

    def test_partial_erase_report_warns_not_to_retry_and_untrusted_disk_is_not_shown(self):
        h=self.harness()
        report=self.blocked_report(h,status='failed-or-uncertain',erase_executed=True,reason='NATIVE_TIMEOUT_OR_UNCERTAIN',
                                   diagnostic_stage='ERASE;rm -rf',plan={'members':{'data':[{'wwn':'eui.not-in-profile'}]}})
        h.source=self.source(report)
        self.fail_clean(h,'AIDC disk-clean stopped: NATIVE_TIMEOUT_OR_UNCERTAIN; inspect retained report')
        result=h.run(seed=False)
        self.assertEqual(result['reason'],'NATIVE_TIMEOUT_OR_UNCERTAIN');self.assertEqual(result['jobStatus'],'failed')
        message=[m for m in self.errors(h) if '中途停止' in m]
        self.assertEqual(len(message),1);self.assertIn('切勿直接重試',message[0])
        self.assertNotIn('eui.not-in-profile',message[0]);self.assertNotIn('rm -rf',message[0])

    def test_unreadable_report_falls_back_to_audited_last_error_code_without_persisting_text(self):
        from report_source import ReportMismatch
        code='SHARED_NAMESPACE_NOT_ALLOWED';secret='SYN-LEAK-'+uuid.uuid4().hex
        for name,source in (('mismatch',lambda h:self.source(error=ReportMismatch('REPORT_CROSS_CHECK_UNAVAILABLE',h.p['nodeUuid'],'r','erase'))),
                            ('missing',lambda h:self.source()),('wrong-schema',lambda h:self.source(self.blocked_report(h,schema_version='other/v1')))):
            with self.subTest(name):
                h=self.harness();h.source=source(h)
                self.fail_clean(h,'Clean step failed: AIDC disk-clean stopped: %s; %s'%(code,secret))
                result=h.run(seed=False)
                self.assertEqual(result['reason'],code);self.assertEqual(result['jobStatus'],'failed')
                self.assertIs(result['quarantine'],False)
                self.assertEqual(list(h.runs_dir.rglob('disk-clean-failed-report.json')),[])
                self.assertTrue(any('Ironic 清洗步驟回報擦除阻擋（%s）'%code in m for m in self.errors(h)))
                blob=self.persisted(h)
                self.assertNotIn(secret,blob);self.assertNotIn('AIDC disk-clean stopped',blob)
                self.assertIn('"clean_reason": "%s"'%code,blob.replace('"clean_reason":"','"clean_reason": "'))
                self.assertNotIn(secret,json.dumps(result)+json.dumps(h.events,ensure_ascii=False))

    def test_generic_or_unaudited_last_error_is_clean_step_failed_and_never_leaks(self):
        for erase,last_error in ((True,'PXE boot failed: secret token xyz'),(True,'AIDC disk-clean stopped: MADE_UP_CODE; secret token xyz'),
                                 (False,'PXE boot failed: secret token xyz')):
            with self.subTest(erase=erase,last_error=last_error):
                h=self.harness(erase);h.source=self.source()
                self.fail_clean(h,last_error)
                result=h.run(seed=False)
                self.assertIs(result['ok'],False);self.assertEqual(result['reason'],'CLEAN_STEP_FAILED')
                self.assertEqual(result['jobStatus'],'failed');self.assertIs(result['quarantine'],False)
                blob=self.persisted(h)+json.dumps(result)+json.dumps(h.events,ensure_ascii=False)
                self.assertNotIn('secret token xyz',blob);self.assertNotIn('MADE_UP_CODE',blob)
                self.assertFalse(any('擦除阻擋' in m for m in self.errors(h)))

    def test_genuine_clean_poll_timeout_stays_uncertain_and_quarantined(self):
        h=self.harness();report=self.blocked_report(h);source=self.source(report);h.source=source
        self.fail_clean(h,None,stuck=True)
        result=h.run(seed=False)
        self.assertIs(result['ok'],False);self.assertEqual(result['reason'],'CLI_WRITE_RESULT_UNCERTAIN')
        self.assertEqual(result['jobStatus'],'unknown');self.assertIs(result['quarantine'],True)
        self.assertEqual(result['failure']['outcome'],'timeout')
        self.assertNotIn('erase',source.reads,'an uncertain clean never reads the failure report')
        self.assertEqual(list(h.runs_dir.rglob('disk-clean-failed-report.json')),[])
        self.assertEqual(len(h.clean_writes()),1)

if __name__=='__main__':unittest.main()
