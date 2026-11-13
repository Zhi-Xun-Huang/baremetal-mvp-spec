"""Fixed pilot controller; receives REQUEST from the local server, not a shell.

No operation on import. Snapshot is read-only. Mutating operations require the
local server's frozen plan and human confirmation; each intent is retained.
No credential/ConfigDrive contents or raw CLI stderr are ever emitted.
"""
import hashlib,json,os,re,stat,subprocess,sys,time,uuid,tempfile,base64
from datetime import datetime,timezone
from pathlib import Path

WRITES=False
BATCH=None
SEQ=0

def cli_phase(kind,args):
    # Fixed verbs only; never expose raw argv, stderr, URLs or credentials.
    allowed={'baremetal','node','port','vif','image','show','list','set','manage','clean','provide','undeploy','power','off','on','maintenance','unset','attach','detach'}
    return '.'.join([kind]+[a for a in args[:5] if a in allowed])

class CliFailure(RuntimeError):
    def __init__(self,kind,args,write,timeout=False):
        super().__init__('CLI_WRITE_RESULT_UNCERTAIN' if write else 'CLI_READ_FAILED')
        self.context={'phase':cli_phase(kind,args),'writeRequested':write,'timeout':timeout}

def require(value,reason):
    if not value:
        raise RuntimeError(reason)

def event(message,kind='info'):
    print('AIDC_DEMO_EVENT '+json.dumps({'message':message,'kind':kind},ensure_ascii=True),flush=True)

def cli(kind,*args,timeout=90,write=False,missing=False,pass_fds=()):
    global WRITES,SEQ
    scope='/etc/kolla/admin-openrc-system.sh' if kind=='ironic' else '/etc/kolla/admin-openrc.sh'
    command=['bash','-c','source "$1" || exit; shift; exec /root/kolla/bin/openstack "$@"','_',scope]
    if kind=='ironic':
        command+=['--os-baremetal-api-version','1.95']
    if write:
        require(BATCH is not None,'NO_OPERATION_RECEIPT')
        SEQ+=1
        # Paths and fixed metadata only: never ConfigDrive bytes, OpenRC or tokens.
        save(BATCH/('%02d-intent.json'%SEQ),{'at':now(),'scope':kind,'args':list(args),'automatic_retry':False})
        WRITES=True
    environment={k:v for k,v in os.environ.items() if not k.startswith('OS_')}
    try:
        r=subprocess.run([*command,*args],capture_output=True,text=True,timeout=timeout,env=environment,pass_fds=pass_fds)
    except subprocess.TimeoutExpired:
        raise CliFailure(kind,args,write,timeout=True) from None
    if r.returncode:
        if missing and ('No Port found' in r.stderr or 'could not be found' in r.stderr):
            return None
        raise CliFailure(kind,args,write)
    require(len(r.stdout)<=8*1024**2,'CLI_OUTPUT_TOO_LARGE')
    return json.loads(r.stdout) if '-f' in args else None

def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00','Z')

def save(path,value):
    with path.open('x',encoding='utf-8') as stream:
        json.dump(value,stream,ensure_ascii=True,indent=2)
        stream.flush();os.fsync(stream.fileno())

def validate_configdrive(data,p):
    require(isinstance(data,bytes) and len(data)<=256*1024,'CONFIGDRIVE_SIZE_BOUND')
    value=json.loads(data)
    require(isinstance(value,dict) and set(value)<={'meta_data','user_data','network_data'}
            and isinstance(value.get('meta_data'),dict) and value['meta_data'].get('uuid')==p['nodeUuid']
            and ('user_data' not in value or isinstance(value['user_data'],str))
            and ('network_data' not in value or isinstance(value['network_data'],dict)),'CONFIGDRIVE_NODE_OR_FORMAT_CHANGED')

def read_configdrive(p):
    path=Path(p['configDrive'])
    require(path.is_file() and not path.is_symlink(),'CONFIGDRIVE_FILE_INVALID')
    with path.open('rb') as stream:
        info=os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size<=256*1024 and (os.name!='posix' or stat.S_IMODE(info.st_mode)==0o600),'CONFIGDRIVE_FILE_INVALID')
        data=stream.read(256*1024+1)
    validate_configdrive(data,p)
    require(hashlib.sha256(data).hexdigest()==p['configDriveSha256'],'CONFIGDRIVE_HASH_CHANGED')
    return {'text':data.decode('utf8')}

def bind_configdrive(p,selection):
    require(BATCH is not None and isinstance(selection,dict) and set(selection)=={'id','sha256','dataBase64'},'CONFIGDRIVE_SELECTION_INVALID')
    require(isinstance(selection['id'],str) and str(uuid.UUID(selection['id']))==selection['id']
            and isinstance(selection['sha256'],str) and re.fullmatch('[0-9a-f]{64}',selection['sha256'])
            and isinstance(selection['dataBase64'],str) and len(selection['dataBase64'])<=350000,'CONFIGDRIVE_SELECTION_INVALID')
    data=base64.b64decode(selection['dataBase64'],validate=True)
    validate_configdrive(data,p)
    require(hashlib.sha256(data).hexdigest()==selection['sha256'],'CONFIGDRIVE_HASH_CHANGED')
    path=BATCH/'selected-configdrive.json'
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as stream:
        stream.write(data);stream.flush();os.fsync(stream.fileno())
    return {**p,'configDrive':str(path),'configDriveSha256':selection['sha256']}

def read_node(p):
    fields=('uuid','name','provision_state','target_provision_state','power_state','target_power_state',
            'maintenance','last_error','reservation','allocation_uuid','instance_uuid','clean_step','deploy_step',
            'automated_clean','disable_power_off','raid_config','target_raid_config','raid_interface',
            'properties','instance_info','driver_info','deploy_interface','boot_interface')
    n=cli('ironic','baremetal','node','show',p['nodeUuid'],'-f','json',
          *[a for key in fields for a in ('-c',key)])
    require(n['uuid']==p['nodeUuid'] and n['name']==p['nodeName'],'NODE_IDENTITY_CHANGED')
    return n

def vifs(p):
    return cli('ironic','baremetal','node','vif','list',p['nodeUuid'],'-f','json')


def sanitized_error(value):
    if not value:return None
    text=str(value)
    text=re.sub(r'(https?://)[^\s/@:]+:[^\s/@]+@',r'\1[redacted]@',text)
    text=re.sub(r'(?i)(password|token|authorization|secret)\s*[=:]\s*\S+',r'\1=[redacted]',text)
    return text[:1600]

def snapshot(p):
    n=read_node(p)
    public={k:n[k] for k in ('uuid','name','provision_state','target_provision_state','power_state','target_power_state',
        'maintenance','reservation','automated_clean','disable_power_off','raid_interface','raid_config','target_raid_config')}
    public.update({key:n.get(key) for key in ('allocation_uuid','instance_uuid','clean_step','deploy_step','boot_interface')})
    public['last_error']=sanitized_error(n['last_error'])
    public['instanceInfoHash']=hashlib.sha256(json.dumps(n['instance_info'],sort_keys=True).encode()).hexdigest()
    public['image_source']=(n['instance_info'] or {}).get('image_source')
    public['root_device']=(n['instance_info'] or {}).get('root_device')
    info=n.get('driver_info') or {}
    def public_image(value):
        if value is None or value=='':return value
        if value in (p['kernel'],p['ramdisk']) or (isinstance(value,str) and re.fullmatch(r'[0-9a-f-]{36}',value)):return value
        return 'UNAPPROVED_IMAGE_REFERENCE'
    ipa={'kernel':public_image(info.get('deploy_kernel')),'ramdisk':public_image(info.get('deploy_ramdisk')),
         'expectedKernel':p['kernel'],'expectedRamdisk':p['ramdisk'],
         'hasEsp':bool(info.get('bootloader')),'hasDeployIso':bool(info.get('deploy_iso') or info.get('redfish_deploy_iso'))}
    return {'node':public,'vifs':vifs(p),'ipa':ipa,'checkedAt':now()}

def catalog_image(p,image):
    """Exact user-approved bytes + live Glance readiness, never active=approved."""
    approved=next((x for x in p.get('approvedImages',[]) if x['id']==image.get('id')),None)
    if not approved:return None
    props=image.get('properties') or {}
    name=str(image.get('name',''))
    ipa=re.search(r'(^|[^a-z0-9])(ipa|initrd|initramfs|vmlinuz)([^a-z0-9]|$)|ironic[-_]deploy[-_](kernel|ramdisk)',name.lower())
    if ipa or any(k.startswith('ipa_') for k in props) or str(props.get('image_purpose',props.get('purpose',''))).lower().startswith('ipa'):return None
    if (image.get('status')!='active' or image.get('disk_format') not in ('raw','qcow2')
        or image.get('container_format')!='bare' or props.get('os_hash_algo')!='sha512'
        or props.get('os_hash_value')!=approved['sha512']
        or not re.fullmatch(r'[0-9a-f]{128}',approved['sha512'])
        or props.get('architecture') not in (None,approved['architecture'])
        or props.get('os_distro')!=approved['distro']
        or props.get('os_type') not in (None,'linux')
        or props.get('kernel_id') or props.get('ramdisk_id')
        or props.get('img_type') not in (None,'whole-disk')
        or props.get('hw_firmware_type') not in (None,'uefi')
        or type(image.get('virtual_size')) is not int or image['virtual_size']<=0
        or type(image.get('min_disk')) is not int or image['min_disk']<0):return None
    root_uuid=approved.get('rootfsUuid')
    root_ok=isinstance(root_uuid,str) and re.fullmatch(r'[0-9a-f-]{36}',root_uuid) and props.get('rootfs_uuid') in (None,root_uuid)
    return {'id':image['id'],'name':name,'distro':approved['distro'],'variant':approved['variant'],
            'architecture':approved['architecture'],'sha512':approved['sha512'],
            'virtualSizeBytes':image['virtual_size'],'minDiskGiB':image['min_disk'],
            'approvalSource':'2026-10-19 操作者核准選用清單',
            'architectureSource':'Glance metadata' if props.get('architecture') else 'x86_64 選用設定（Glance 未標記，須另行實機驗收）',
            'rootfsUuid':root_uuid if root_ok else None,
            'raidImageReady':bool(root_ok and approved.get('raidImageReady') is True),
            'raidImageReason':approved.get('raidImageReason','未提供與此映像 hash 綁定的 RAID 開機記錄') if root_ok else 'root filesystem UUID 缺失或與既有映像記錄不符'}

def read_image(p,image_id):
    require(any(x['id']==image_id for x in p.get('approvedImages',[])),'IMAGE_NOT_IN_APPROVED_CATALOG')
    image=cli('glance','image','show',image_id,'-f','json')
    selected=catalog_image(p,image)
    require(selected is not None,'IMAGE_UNAPPROVED_CHANGED_OR_IPA')
    return selected

def catalog(p):
    images=[]
    for approved in p.get('approvedImages',[]):
        try:images.append(read_image(p,approved['id']))
        except RuntimeError:continue
    return {'images':images,'checkedAt':now(),'error':None,
            'notice':'僅列操作者指定、UUID＋SHA512 吻合的非 IPA 映像；刪除、變更、非 active 或不相容時不放行。'}

def bind_storage_target(p,target,mode):
    require(isinstance(target,dict) and set(target)=={'kind','memberWwns'},'EXPLICIT_STORAGE_TARGET_REQUIRED')
    members=target.get('memberWwns')
    require(target['kind']==('raid' if mode=='raid1' else 'disk') and isinstance(members,list)
            and len(members)==(2 if mode=='raid1' else 1) and all(isinstance(w,str) for w in members)
            and len(set(members))==len(members) and set(members)<={d['wwn'] for d in p['disks']},'INVALID_STORAGE_TARGET')
    return {**p,**({'osMemberWwns':sorted(members)} if mode=='raid1' else {'deployDiskWwn':members[0]})}

def os_disks(p):
    members=p.get('osMemberWwns',[d['wwn'] for d in p['disks']])
    return [d for d in p['disks'] if d['wwn'] in members]

def raid_target(p):
    members=os_disks(p)
    require(len(members)==2 and len({d['wwn'] for d in members})==2 and len({d['serial'] for d in members})==2,'EXACT_TWO_OS_MEMBERS_REQUIRED')
    return {'logical_disks':[{'size_gb':'MAX','raid_level':'1','controller':'software',
            'physical_disks':sorted([{k:d[k] for k in ('wwn','serial')} for d in members],key=lambda d:d['wwn'])}]}

def raid_empty(value):
    return value in (None,{}) or (isinstance(value,dict) and set(value)<={'logical_disks','last_updated'} and value.get('logical_disks')==[])

def raid_matches(p,n):
    from aidc_storage.os_deploy import logical_matches
    # No RAID on the node means direct mode; never derive a 2-member target from an N-disk set.
    if raid_empty(n.get('raid_config')) and raid_empty(n.get('target_raid_config')):return False
    expected=raid_target(p)['logical_disks']
    return (n.get('raid_interface')=='agent' and isinstance(n.get('raid_config'),dict)
            and isinstance(n.get('target_raid_config'),dict)
            and logical_matches(n['raid_config'].get('logical_disks'),expected)
            and logical_matches(n['target_raid_config'].get('logical_disks'),expected))

def idle(n,p=None,storage_mode='direct'):
    require(n['maintenance'] is False and n['reservation'] is None and n['target_power_state'] is None,'NODE_BUSY_OR_MAINTENANCE')
    require(n['provision_state'] in ('active','deploy failed','manageable','available'),'NODE_STATE_NOT_ALLOWED')
    require(not n['clean_step'] and not n['deploy_step'],'NODE_OPERATION_IN_PROGRESS')
    require(n['allocation_uuid'] is None and n['instance_uuid'] in (None,''),'NODE_ALLOCATION_PRESENT')
    require(storage_mode in ('direct','raid1'),'STORAGE_MODE_REQUIRED')
    if not raid_empty(n['raid_config']) or not raid_empty(n['target_raid_config']):
        require(storage_mode=='raid1' and p is not None and raid_matches(p,n),'RAID_NOT_OWNED_BY_THIS_PLAN')

def tools(p):
    root=Path(p['remoteKit'])
    manifest=json.loads((root/'file-manifest.json').read_text())
    for name,sha in manifest.items():
        require(hashlib.sha256((root/name).read_bytes()).hexdigest()==sha,'DEMO_KIT_CHANGED')
    sys.path[:0]=[str(root/'tools/ironic-lifecycle/storage-tools'),
                 str(root/'tools/ironic-lifecycle/inventory-tools'),
                 str(root/'tools/baremetal-mvp-spec/storage-kit')]

def approved_disks_valid(p):
    """A registered node leaves discovery only with an operator-approved full disk set."""
    disks=p.get('disks')
    return (isinstance(p.get('storageApproval'),dict) and isinstance(disks,list) and len(disks)>=1
            and all(isinstance(d,dict) and all(isinstance(d.get(k),str) and d[k].strip() for k in ('wwn','serial','model','transport'))
                    and type(d.get('size_bytes')) is int and d['size_bytes']>0 for d in disks)
            and len({d['wwn'] for d in disks})==len(disks) and len({d['serial'] for d in disks})==len(disks))

def role_disks(p):
    return [{k:d[k] for k in ('wwn','serial','model','transport','size_bytes')} for d in p['disks']]

def validate_inventory(p,artifact,fresh=True):
    from aidc_storage.core import digest,inventory_disks
    require(artifact['report_sha256']==digest(artifact['report']),'INVENTORY_DIGEST_CHANGED')
    r=artifact['report']
    require(r['node_uuid']==p['nodeUuid'],'INVENTORY_NODE_MISMATCH')
    if p.get('inventoryOnly') is True:
        at=datetime.fromisoformat(r['captured_at'].replace('Z','+00:00'))
        age=(datetime.now(timezone.utc)-at).total_seconds()
        require(-60<=age<=1800 and isinstance(r.get('disks',{}).get('devices'),list),'DISCOVERY_REPORT_INVALID_OR_STALE')
        # First inspection observes identities; no pre-existing disk allowlist is
        # used, and discovery never authorizes an erase or deployment.
        return r
    require(r['cpu']['architecture']=='x86_64','INVENTORY_ARCH_CHANGED')
    disks=inventory_disks(r,datetime.now(timezone.utc)) if fresh else r['disks']['devices']
    actual=sorted([{k:d[k] for k in ('wwn','serial','model','transport','size_bytes')} for d in disks],key=lambda d:d['wwn'])
    require(actual==sorted(role_disks(p),key=lambda d:d['wwn']),'EXACT_DISK_IDENTITIES_REQUIRED')
    return r

def selected_ipa(p,n):
    require(n['driver_info'].get('deploy_kernel')==p['kernel'] and n['driver_info'].get('deploy_ramdisk')==p['ramdisk'],'IPA_CHANGED')
    require(n['deploy_interface']=='direct','DIRECT_INTERFACE_REQUIRED')

def retry_idle(n,allow_maintenance=False):
    require(n['provision_state'] in ('clean failed','deploy failed','manageable','available','active')
            and n['target_provision_state'] is None and n['target_power_state'] is None
            and n['reservation'] is None and (allow_maintenance or n['maintenance'] is False)
            and n['allocation_uuid'] is None and n['instance_uuid'] in (None,''),
            'RETRY_REQUIRES_IDLE_NODE')

def accepted_ramdisks(p):
    """The current baseline plus ramdisks this project assigned before (ipa-baseline.mjs)."""
    previous=p.get('previousRamdisks') or []
    require(isinstance(previous,list) and all(isinstance(x,str) for x in previous),'IPA_BASELINE_INVALID')
    return {p['ramdisk'],*previous,*([p['previousRamdisk']] if p.get('previousRamdisk') else [])}

def ipa_update_needed(p,n):
    """Read-only validation; must pass before changing maintenance or IPA."""
    if n['driver_info'].get('deploy_kernel')==p['kernel'] and n['driver_info'].get('deploy_ramdisk')==p['ramdisk']:
        selected_ipa(p,n);return False
    current_kernel=n['driver_info'].get('deploy_kernel')
    require(current_kernel in (None,'',p['kernel'])
            and n['driver_info'].get('deploy_ramdisk') in accepted_ramdisks(p),
            'UNEXPECTED_IPA_REQUIRES_OPERATOR')
    image=cli('glance','image','show',p['ramdisk'],'-f','json')
    require(image.get('id')==p['ramdisk'] and image.get('status')=='active'
            and image.get('disk_format')=='ari' and image.get('visibility') in ('private','shared')
            and image.get('properties',{}).get('os_hash_algo')=='sha512'
            and image['properties'].get('os_hash_value')==p.get('ramdiskSha512'), 'FIXED_IPA_HASH_MISMATCH')
    if current_kernel in (None,''):
        kernel=cli('glance','image','show',p['kernel'],'-f','json')
        require(kernel.get('id')==p['kernel'] and kernel.get('status')=='active'
                and kernel.get('disk_format')=='aki'
                and kernel.get('properties',{}).get('os_hash_algo')=='sha512'
                and bool(p.get('kernelSha512'))
                and kernel['properties'].get('os_hash_value')==p['kernelSha512'],
                'FIXED_IPA_KERNEL_HASH_MISMATCH')
    return True

def new_node_idle(n,allow_maintenance=False):
    require(n['provision_state'] in ('enroll','manage failed','manageable')
            and not n['reservation'] and not n['allocation_uuid'] and not n['instance_uuid']
            and not n['target_provision_state'] and not n['target_power_state'] and (allow_maintenance or not n['maintenance'])
            and not n['clean_step'] and not n['deploy_step'],'NEW_NODE_NOT_IDLE')

def checked_bootloader_reference(value):
    require(isinstance(value,str) and value and not re.search(r'[\s\x00-\x1f]',value),'ESP_REFERENCE_INVALID')
    from urllib.parse import urlsplit
    try:
        if str(uuid.UUID(value))==value:return value
    except (ValueError,TypeError,AttributeError):pass
    parts=urlsplit(value)
    require(parts.scheme in ('http','https','file') and not parts.username and not parts.password
            and not parts.query and not parts.fragment and parts.path.startswith('/')
            and (parts.scheme=='file' or parts.hostname),'ESP_REFERENCE_INVALID')
    return value

def discovery_bootloader(p,n):
    info=n['driver_info']
    require(not info.get('deploy_iso') and not info.get('redfish_deploy_iso'),'PREBUILT_ISO_REQUIRES_OPERATOR')
    if info.get('bootloader'):return checked_bootloader_reference(info['bootloader'])
    source=p.get('ipaSourceNodeUuid');name=p.get('ipaSourceNodeName')
    require(source and source!=p['nodeUuid'] and str(uuid.UUID(source))==source and name,'ESP_PROFILE_REQUIRED')
    baseline=cli('ironic','baremetal','node','show',source,'-f','json','-c','uuid','-c','name','-c','driver_info')
    data=baseline.get('driver_info') or {}
    # The ESP source may still carry an earlier approved ramdisk until its own next job.
    require(baseline.get('uuid')==source and baseline.get('name')==name
            and data.get('deploy_kernel')==p['kernel'] and data.get('deploy_ramdisk') in accepted_ramdisks(p), 'IPA_BASELINE_CHANGED')
    require(bool(data.get('bootloader')) and not data.get('deploy_iso') and not data.get('redfish_deploy_iso'),'ESP_PROFILE_REQUIRED')
    return checked_bootloader_reference(data['bootloader'])

def discovery_ipa_plan(p,n):
    """Pure reads, before any maintenance/IPA write in a confirmed new job."""
    require(n.get('deploy_interface')=='direct','DIRECT_INTERFACE_REQUIRED')
    require(not n.get('reservation') and not n.get('allocation_uuid') and not n.get('instance_uuid')
            and not n.get('target_provision_state') and not n.get('target_power_state')
            and not any(n.get(key) for key in ('clean_step','deploy_step','service_step')),
            'NEW_NODE_RETRY_REQUIRES_IDLE')
    info=n['driver_info']
    require(info.get('deploy_kernel') in (None,'',p['kernel']) and
            info.get('deploy_ramdisk') in {None,'',*accepted_ramdisks(p)},
            'UNEXPECTED_IPA_REQUIRES_OPERATOR')
    for key,fmt in (('kernel','aki'),('ramdisk','ari')):
        image=cli('glance','image','show',p[key],'-f','json')
        require(image.get('id')==p[key] and image.get('status')=='active' and image.get('disk_format')==fmt
                and image.get('properties',{}).get('os_hash_algo')=='sha512'
                and isinstance(p.get(key+'Sha512'),str) and re.fullmatch(r'[0-9a-f]{128}',p[key+'Sha512'])
                and image['properties'].get('os_hash_value')==p[key+'Sha512'],'FIXED_IPA_HASH_MISMATCH')
    boot=n.get('boot_interface') or p.get('bootInterface','redfish-virtual-media')
    require(boot in ('redfish-virtual-media','ipxe','pxe'),'UNSUPPORTED_BOOT_INTERFACE')
    if p.get('bootInterface'):require(boot==p['bootInterface'],'BOOT_INTERFACE_CHANGED_SYNC_REQUIRED')
    desired={'deploy_kernel':p['kernel'],'deploy_ramdisk':p['ramdisk']}
    if boot=='redfish-virtual-media':desired['bootloader']=discovery_bootloader(p,n)
    return desired

def configure_discovery_ipa(p,n,desired):
    changes=[(key,value) for key,value in desired.items() if n['driver_info'].get(key)!=value]
    if changes:
        event('本次確認後補齊已核准 IPA kernel／ramdisk 與 UEFI ESP；不會自行執行盤點或擦除。')
        cli('ironic','baremetal','node','set',p['nodeUuid'],*[a for key,value in changes for a in ('--driver-info',key+'='+value)],write=True)
    current=read_node(p)
    require(all(current['driver_info'].get(key)==value for key,value in desired.items()),'IPA_CONFIGURATION_READBACK_FAILED')
    selected_ipa(p,current)

def ensure_ipa(p):
    n=read_node(p)
    if p.get('registeredNode') is True:
        if n['provision_state'] in ('enroll','manage failed','manageable'):new_node_idle(n)
        else:retry_idle(n)
        configure_discovery_ipa(p,n,discovery_ipa_plan(p,n))
        return
    retry_idle(n)
    if not ipa_update_needed(p,n):return
    event('套用目前核准的最新 IPA（'+p.get('ipaBaselineRevision','ramdisk '+p['ramdisk'])+'）；本次確認後才更新節點設定。')
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--driver-info','deploy_kernel='+p['kernel'],
        '--driver-info','deploy_ramdisk='+p['ramdisk'],write=True)
    selected_ipa(p,read_node(p))
    event('已回讀確認 IPA kernel 與 ramdisk 設定完整。','success')

def recover_retry(p,action,storage_mode):
    """Executed only inside a new human-confirmed job, never from prepare/GET."""
    n=read_node(p)
    if p.get('inventoryOnly') is True and action=='prepare' and n['provision_state'] in ('enroll','manage failed'):
        new_node_idle(n,allow_maintenance=True)
        desired=discovery_ipa_plan(p,n)
        if n['maintenance'] is True:
            event('操作者確認新的重試計畫：核准 IPA 與閒置狀態已核對，解除 maintenance 後回讀。')
            cli('ironic','baremetal','node','maintenance','unset',p['nodeUuid'],write=True)
            n=read_node(p);require(n['maintenance'] is False,'RETRY_MAINTENANCE_CLEAR_NOT_CONFIRMED')
        configure_discovery_ipa(p,n,desired)
        return
    retry_idle(n,allow_maintenance=True)
    if action in ('inspect','erase','ready'):
        require(n['provision_state'] in ('manageable','available','clean failed'), 'RETRY_STATE_REQUIRES_PREPARE')
    if action=='deploy':
        require(n['provision_state'] in ('available','deploy failed','manageable','clean failed'),
                'DEPLOY_ALREADY_ACTIVE_REQUIRES_ACCEPTANCE')
    if n['maintenance'] is True:
        if p.get('registeredNode') is True:discovery_ipa_plan(p,n)
        else:ipa_update_needed(p,n)  # Unknown IPA/hash mismatch cannot clear maintenance.
        event('依本次已確認的重試計畫要求解除 maintenance；原失敗紀錄保留。')
        cli('ironic','baremetal','node','maintenance','unset',p['nodeUuid'],write=True)
        require(read_node(p)['maintenance'] is False,'RETRY_MAINTENANCE_CLEAR_NOT_CONFIRMED')
        event('已回讀確認 maintenance 解除。','success')
    ensure_ipa(p)
    if n['provision_state']=='clean failed':
        event('保留上次失敗工作；將 clean failed 恢復為 manageable，不重用舊 run。')
        cli('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    n=read_node(p)
    if action in ('inspect','erase','ready','deploy'):
        if n['provision_state']=='deploy failed':
            retire(p,storage_mode)
        elif n['power_state']=='power on':
            event('重試前要求正常關機；失敗即停止，不補送強制關機。')
            cli('ironic','baremetal','node','power','off',p['nodeUuid'],'--soft','--power-timeout','300',timeout=360,write=True)
        n=read_node(p)
        require(n['power_state']=='power off' and n['target_power_state'] is None,'RETRY_POWER_OFF_NOT_CONFIRMED')
        if n['provision_state']=='available':
            cli('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)

def retry_inspection(p,action,storage_mode):
    n=read_node(p)
    actual_mode='raid1' if raid_matches(p,n) else 'direct'
    if actual_mode=='direct' and not raid_empty(n['target_raid_config']):
        require(action=='erase' and not n['raid_config'] and n['target_raid_config']==raid_target(p),
                'RETRY_RAID_SCOPE_NOT_OWNED')
        empty=BATCH/'retry-empty-target.json';save(empty,{})
        cli('ironic','baremetal','node','set',p['nodeUuid'],'--target-raid-config',str(empty),write=True)
    artifact=clean(p,storage_mode=actual_mode)['inventory']
    if action=='erase' and actual_mode=='raid1':
        remove_native_raid(p,artifact)
    elif action in ('ready','deploy'):
        require(actual_mode==storage_mode,'RETRY_STORAGE_MODE_DRIFT')
    return artifact

def refresh_inventory(p,storage_mode,restore_available=False):
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    require(n['provision_state'] in ('manageable','available') and n['power_state']=='power off'
            and n['target_provision_state'] is None and not n['instance_info'],'REFRESH_REQUIRES_IDLE_OFF_NODE')
    restore_available=restore_available or n['provision_state']=='available'
    event('重新採集硬體盤點；保留磁碟內容、RAID 設定與原有擦除證據。')
    if n['provision_state']=='available':
        cli('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    manageable(p,storage_mode)
    result=clean(p,storage_mode=storage_mode)
    if restore_available:result.update(network_ready(p,result['inventory'],storage_mode))
    result.update(refreshInventory=True,storageMode=storage_mode)
    return result

def manageable(p,storage_mode='direct'):
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    require(n['provision_state']=='manageable' and n['power_state']=='power off' and n['last_error'] is None,'REQUIRES_MANAGEABLE_OFF')
    require(not n['instance_info'],'INSTANCE_INFO_NOT_EMPTY')
    return n

def set_clean_policy(p):
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--no-automated-clean','--enable-power-off',write=True)
    n=read_node(p)
    require(n['automated_clean'] is False and n['disable_power_off'] is False,'CLEANING_POLICY_READBACK_FAILED')

def retire(p,storage_mode='direct',detach_vif=False):
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    event('核對節點身分，停用自動清洗並恢復可正常關機的電源策略。')
    set_clean_policy(p)
    if n['power_state']=='power on':
        event('要求正常關機；若失敗會停止，不會自動改為強制關機。')
        cli('ironic','baremetal','node','power','off',p['nodeUuid'],'--soft','--power-timeout','300',timeout=360,write=True)
    n=read_node(p)
    require(n['power_state']=='power off' and n['target_power_state'] is None,'GRACEFUL_SHUTDOWN_NOT_CONFIRMED')
    if detach_vif:release_recycle_vif(p,storage_mode)
    if n['provision_state'] in ('active','deploy failed'):
        event('退役舊部署；本階段不執行磁碟擦除。')
        cli('ironic','baremetal','node','undeploy',p['nodeUuid'],'--wait','1800',timeout=1860,write=True)
    n=read_node(p)
    if n['provision_state']=='available':
        cli('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    manageable(p,storage_mode)
    event('已回到 manageable／關機，原部署資訊已清除。','success')

def conductor(p,code):
    r=subprocess.run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','StrictHostKeyChecking=yes',
                      p['conductorHost'],'python3 -'],input=code.encode(),capture_output=True,timeout=80)
    require(r.returncode==0 and len(r.stdout)<=20*1024**2,'CONDUCTOR_READ_FAILED')
    return r.stdout

def archive_inventory(p,run_id,started):
    from inventory_ctl import extract_report
    prefix=p['nodeUuid']+'_'+p['nodeName']+'_cleaning_'
    require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,62}',p['nodeName']),'NODE_NAME_INVALID')
    code="from pathlib import Path; import json; print(json.dumps([{'name':x.name,'mtime':x.stat().st_mtime,'size':x.stat().st_size} for x in Path('/var/log/kolla/ironic').glob("+repr(prefix+'*.tar.gz')+")]))"
    candidates=json.loads(conductor(p,code))
    candidates=sorted([c for c in candidates if c['mtime']>=started-5 and c['size']<=16*1024**2],key=lambda c:c['mtime'],reverse=True)[:6]
    for c in candidates:
        require(re.fullmatch(re.escape(prefix)+r'[0-9-]+\.tar\.gz',c['name']),'ARCHIVE_NAME_INVALID')
        src='/var/log/kolla/ironic/'+c['name']
        code="from pathlib import Path; import sys; p=Path("+repr(src)+"); assert p.is_file() and not p.is_symlink() and p.stat().st_size<=16*1024**2; sys.stdout.buffer.write(p.read_bytes())"
        data=conductor(p,code)
        local=BATCH/(run_id+'-'+c['name'])
        with local.open('xb') as stream:stream.write(data)
        try:
            artifact=extract_report(local,{'node_uuid':p['nodeUuid'],'run_id':run_id})
            validate_inventory(p,artifact)
            save(BATCH/('inventory-artifact-'+run_id+'.json'),artifact)
            return artifact,local
        except (ValueError,RuntimeError):
            continue
    raise RuntimeError('MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND')

def clean(p,erase=False,artifact=None,storage_mode='direct'):
    require(not erase or storage_mode=='direct','REMOVE_OWNED_RAID_BEFORE_FULL_ERASE')
    manageable(p,storage_mode)
    if erase:validate_inventory(p,artifact)
    # Flat service-network cleanup can delete an attached tenant port. Never
    # start an IPA clean with the old VIF reference still attached.
    release_recycle_vif(p,storage_mode)
    set_clean_policy(p)
    run=str(uuid.uuid4());erase_run=str(uuid.uuid4())
    inspect={'interface':'deploy','step':'aidc_collect_hardware_inventory','args':{
        'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':run}}
    steps=[]
    if erase:
        steps.append({'interface':'deploy','step':'aidc_disk_clean','args':{
            'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':erase_run,
            'expected_devices':role_disks(p),'execution_authorized':True,
            'destructive_confirmation':'ERASE ALL LISTED DISKS ON '+p['nodeUuid'],
            'exclusive_window_confirmed':True,'storage_retired_confirmed':True,'timeout':7200}})
    steps.append(inspect)
    step_path=BATCH/(('disk-clean.DESTRUCTIVE-' if erase else 'inspection-only-')+run+'.json')
    save(step_path,steps)
    started=time.time()
    event('送出全機 %d 顆已核定磁碟擦除；完成後重新採集盤點。'%len(p['disks']) if erase else '啟動 IPA，開始硬體盤點。')
    cli('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(step_path),
        '--wait','57600' if erase else '1800',timeout=57660 if erase else 1860,write=True)
    manageable(p,storage_mode)
    artifact,path=archive_inventory(p,run,started)
    result={'inventory':artifact}
    if erase:
        from inventory_ctl import source_lines_stream
        from aidc_storage_ipa.transport import decode
        with path.open('rb') as stream: lines=list(source_lines_stream(stream))
        markers=[]
        for line in lines:
            if 'AIDC_STORAGE_REPORT ' in line and ('run='+erase_run) in line:
                m=re.search(r'sha256=([0-9a-f]{64})',line)
                if m and m[1] not in markers:markers.append(m[1])
        reports=[]
        for sha in markers:
            r=decode(lines,p['nodeUuid'],erase_run,sha)
            if r.get('status')=='completed':reports.append(r)
        require(len(reports)==1,'ERASE_COMPLETION_REPORT_MISSING')
        r=reports[0]
        require(r.get('erase_executed') is True and len(r.get('results',[]))==len(p['disks']),'ERASE_RESULT_NOT_COMPLETE')
        require({x.get('wwn') for x in r['results']}=={d['wwn'] for d in p['disks']},'ERASE_RESULT_DISKS_CHANGED')
        require(all(x.get('status')=='completed' and x.get('evidence',{}).get('command_exit')==0
                    and x['evidence'].get('partition_check')=='empty'
                    and x['evidence'].get('signature_check')=='empty' for x in r['results']),'ERASE_EVIDENCE_INCOMPLETE')
        save(BATCH/'disk-clean-report.json',r)
        result['eraseReport']={'node_uuid':r['node_uuid'],'run_id':r['run_id'],'status':r['status'],
                              'erase_executed':True,'disk_count':len(p['disks']),'report_sha256':hashlib.sha256(json.dumps(r,sort_keys=True).encode()).hexdigest()}
    event('擦除報告與新盤點已核對完成。' if erase else '本次新機硬體盤點完成。' if p.get('inventoryOnly') else '本次盤點完成，%d 顆磁碟身分均吻合。'%len(p['disks']),'success')
    return result

def create_native_raid(p,artifact):
    """Native CLI path, not the locked custom aidc_storage_os_raid step.

    Config readback proves configuration only. No synthetic md UUID/health or
    sync-complete observation is invented for the prebuilt-verified contract.
    """
    validate_inventory(p,artifact)
    manageable(p)
    release_recycle_vif(p)
    target=raid_target(p)
    target_path=BATCH/'target-os-raid1.json';save(target_path,target)
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--raid-interface','agent',
        '--target-raid-config',str(target_path),write=True)
    n=read_node(p)
    require(n['raid_interface']=='agent' and n['target_raid_config']==target and not n['raid_config'],'RAID_TARGET_READBACK_FAILED')
    set_clean_policy(p)
    run=str(uuid.uuid4())
    steps=[{'interface':'deploy','step':'erase_devices_metadata'},
           {'interface':'raid','step':'create_configuration'},
           {'interface':'deploy','step':'aidc_collect_hardware_inventory','args':{
             'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':run}}]
    path=BATCH/'os-raid1-create.DESTRUCTIVE.json';save(path,steps)
    started=time.time()
    event('兩顆磁碟完整擦除已核對；以 agent 原生步驟清除版面並建立 OS RAID1。')
    cli('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(path),'--wait','5400',timeout=5460,write=True)
    n=manageable(p,'raid1')
    require(raid_matches(p,n),'RAID_CREATE_READBACK_FAILED')
    artifact,_=archive_inventory(p,run,started)
    receipt={'mode':'raid1','raidCreated':True,'syncVerified':False,'node_uuid':p['nodeUuid'],
             'configuredAt':now(),'raid_config':n['raid_config'],'target_raid_config':n['target_raid_config']}
    save(BATCH/'native-raid-created.json',receipt)
    event('OS RAID1 建立及成員配置已回讀；同步、非降級與重啟仍須在 OS 驗收。','success')
    return {'inventory':artifact,'storageMode':'raid1','raidCreated':True,'raidReceipt':receipt}

def remove_native_raid(p,artifact):
    validate_inventory(p,artifact)
    manageable(p,'raid1')
    release_recycle_vif(p,'raid1')
    set_clean_policy(p)
    path=BATCH/'os-raid1-delete.DESTRUCTIVE.json'
    save(path,[{'interface':'raid','step':'delete_configuration'}])
    event('回收已核對的兩顆 OS 成員：移除原生 software RAID，再完整擦除；不保留 RAID 配置。')
    cli('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(path),'--wait','5400',timeout=5460,write=True)
    n=read_node(p)
    require(not n['raid_config'] or n['raid_config'].get('logical_disks')==[],'RAID_DELETE_READBACK_FAILED')
    empty=BATCH/'empty-target-raid.json';save(empty,{})
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--target-raid-config',str(empty),write=True)
    n=read_node(p)
    require(not n['target_raid_config'],'RAID_TARGET_NOT_CLEARED')
    # API can represent an empty current config as logical_disks:[]; normalize
    # this representation only in the empty-config predicate, never fake data.
    manageable(p)

def network_ready(p,artifact,storage_mode='direct'):
    validate_inventory(p,artifact)
    n=manageable(p,storage_mode)
    require(n['automated_clean'] is False,'AUTOMATED_CLEAN_MUST_BE_FALSE')
    event('核對固定 IP／VIF；不改 provider network 或安全群組策略。')
    attached=vifs(p)
    require(len(attached)<=1,'UNEXPECTED_VIFS')
    by_ip=cli('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json')
    by_mac=cli('neutron','port','list','--mac-address',p['mac'],'-f','json')
    if attached:
        vif=attached[0]['ID']
        port=cli('neutron','port','show',vif,'-f','json',missing=True)
        if port is None:
            # Only under this newly confirmed network operation, for this
            # idle/off node. Missing is explicit 404, never a transport error.
            event('舊 VIF 指向已不存在的 Neutron port；核對節點後解除孤兒參照，再重新準備網路。不重擦或重組 RAID。')
            release_recycle_vif(p,storage_mode)
            attached=vifs(p);require(attached==[],'RECYCLE_VIF_DETACH_NOT_CONFIRMED')
            by_ip=cli('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json')
            by_mac=cli('neutron','port','list','--mac-address',p['mac'],'-f','json')
    if not attached and by_ip:
        # An unbound Neutron VIF may have a generated MAC: Ironic sets the
        # physical MAC during attach and resets it during unbind. Only a
        # *different* port already using our physical MAC is a conflict here.
        require(len(by_ip)==1 and len(by_mac)<=1
                and (not by_mac or by_ip[0]['ID']==by_mac[0]['ID']),'IP_OR_MAC_CONFLICT')
        vif=by_ip[0]['ID'];port=cli('neutron','port','show',vif,'-f','json')
    elif not attached:
        require(not by_mac,'MAC_ALREADY_USED')
        network=cli('neutron','network','show',p['network'],'-f','json')
        require(network['port_security_enabled'] is False and network['provider:network_type']=='flat'
                and network['provider:physical_network']=='physnet1' and network['project_id']==p['project'],'NETWORK_POLICY_CHANGED')
        port=cli('neutron','port','create',p['nodeName']+'-demo-'+str(uuid.uuid4())[:8],
                 '--network',p['network'],'--project',p['project'],'--fixed-ip','subnet='+p['subnet']+',ip-address='+p['ip'],
                 '--mac-address',p['mac'],'--vnic-type','baremetal','--no-security-group','--disable-port-security','-f','json',write=True)
        vif=port['id']
    require(port['network_id']==p['network'] and port.get('project_id')==p['project']
            and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}],'VIF_IDENTITY_CHANGED')
    require(port.get('binding_vnic_type')=='baremetal' and port.get('port_security_enabled') is False
            and port.get('security_group_ids')==[],'NETWORK_POLICY_CHANGED')
    require(port.get('device_id') in ('',p['nodeUuid'])
            and port.get('binding_host_id') in ('',p['nodeUuid']),'PORT_ALREADY_BOUND')
    if not attached:
        ports=cli('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
        require(len(ports)==1 and ports[0]['Address']==p['mac'],'PHYSICAL_PORT_SET_CHANGED')
        cli('ironic','baremetal','node','vif','attach',p['nodeUuid'],vif,'--port-uuid',ports[0]['UUID'],write=True)
    # Re-read after attach (also for an already attached VIF). Never call
    # provide until Ironic's physical-MAC update and exact attachment are seen.
    port=cli('neutron','port','show',vif,'-f','json',missing=True)
    require(port is not None and port['network_id']==p['network'] and port.get('project_id')==p['project']
            and port['mac_address']==p['mac']
            and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}],'VIF_IDENTITY_CHANGED')
    require(port.get('binding_vnic_type')=='baremetal' and port.get('port_security_enabled') is False
            and port.get('security_group_ids')==[],'NETWORK_POLICY_CHANGED')
    require(port.get('device_id') in ('',p['nodeUuid'])
            and port.get('binding_host_id') in ('',p['nodeUuid']),'PORT_ALREADY_BOUND')
    require(vifs(p)==[{'ID':vif}],'VIF_NOT_ATTACHED')
    cli('ironic','baremetal','node','provide',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    n=read_node(p)
    require(n['provision_state']=='available' and n['power_state']=='power off'
            and n['automated_clean'] is False and n['last_error'] is None,'PROVIDE_NOT_CONFIRMED')
    require(vifs(p)==[{'ID':vif}],'VIF_NOT_ATTACHED')
    event('已 available／關機，固定 IP 與 VIF 核對完成。','success')
    return {'vif':vif}

def check_native_raid_topology(p):
    # Contain the confirmed smallest-physical-disk fallback. This does NOT
    # establish a runtime md binding; mixed-disk RAID deployment stays disabled
    # until the IPA writer and EFI path both enforce UUID/member-bound selection.
    if p.get('raidTargetBindingVersion')=='aidc-os-raid-target/v1':
        image=cli('glance','image','show',p['ramdisk'],'-f','json')
        props=image.get('properties') or {}
        require(image.get('id')==p['ramdisk'] and image.get('status')=='active'
                and image.get('disk_format')=='ari' and image.get('visibility') in ('private','shared')
                and props.get('ipa_os_raid_target_binding')=='aidc-os-raid-target/v1'
                and props.get('ipa_storage_candidate_version')=='0.3.5'
                and props.get('os_hash_algo')=='sha512' and bool(p.get('ramdiskSha512'))
                and props.get('os_hash_value')==p['ramdiskSha512'], 'RAID_TARGET_IPA_CAPABILITY_OR_HASH_MISMATCH')
        return
    require(isinstance(p.get('disks'),list) and len(p['disks'])==2, 'RAID_RUNTIME_TARGET_BINDING_REQUIRED')


def os_raid_binding_target(p):
    from aidc_storage.raid_target import validate_target
    members=[{k:d[k] for k in ('wwn','serial','model','size_bytes','transport')} for d in os_disks(p)]
    require(len(members)==2,'EXACT_TWO_OS_MEMBERS_REQUIRED')
    smallest=min(d['size_bytes'] for d in members)
    return validate_target({'schema_version':'aidc-os-raid-target/v1','node_uuid':p['nodeUuid'],
        'members':members,'raid_level':'1','min_size_bytes':smallest-4*1024**3,'max_size_bytes':smallest})


def native_raid_check(p,artifact,selection,expected_info=None,expected_raid=None,expected_vifs=None):
    """Read-only boundary for the original native Ironic RAID deploy workflow.

    Intentionally separate from prebuilt/sync-verified os_deploy.py: configuration
    readback is never promoted into a fabricated md health observation.
    """
    check_native_raid_topology(p)
    validate_inventory(p,artifact)
    n=read_node(p);idle(n,p,'raid1');selected_ipa(p,n)
    require(raid_matches(p,n),'RAID_CONFIG_CHANGED')
    require(n['provision_state']=='available' and n['target_provision_state'] is None
            and n['power_state']=='power off' and n['automated_clean'] is False
            and n['last_error'] is None,'RAID_DEPLOY_REQUIRES_AVAILABLE_OFF')
    require((n['instance_info'] or {})==(expected_info or {}),'RAID_INSTANCE_INFO_DRIFTED')
    require(not n['properties'].get('skip_block_devices'),'UNKNOWN_SKIPPED_DEVICES')
    caps=n['properties'].get('capabilities','')
    require(isinstance(caps,str) and not any(c.strip().startswith('boot_mode:') and c.strip()!='boot_mode:uefi' for c in caps.split(',')),'UEFI_REQUIRED')
    hint=n['properties'].get('root_device')
    if hint:
        require(expected_info is None and hint in [{k:d[k] for k in ('wwn','serial')} for d in p['disks']],
                'CONFLICTING_PHYSICAL_ROOT_HINT')
    live=read_image(p,selection['id'])
    require(live==selection and selection.get('raidImageReady') is True,'RAID_IMAGE_CHANGED_OR_UNVERIFIED')
    root=selection.get('rootfsUuid')
    require(isinstance(root,str) and str(uuid.UUID(root))==root,'IMAGE_ROOTFS_UUID_REQUIRED')
    capacity=min(d['size_bytes'] for d in os_disks(p))-4*1024**3
    require(0<selection['virtualSizeBytes']<=capacity
            and selection['minDiskGiB']*1024**3<=capacity,'RAID_IMAGE_DOES_NOT_FIT')
    attached=vifs(p)
    require(len(attached)==1 and (expected_vifs is None or attached==expected_vifs),'RAID_VIF_DRIFTED')
    if expected_raid is not None:
        require([n['raid_config'],n['target_raid_config']]==expected_raid,'RAID_STATE_DRIFTED')
    return n,attached

def deploy_native_raid(p,artifact,selection):
    from os_deploy_ctl import config_snapshot
    n,attached=native_raid_check(p,artifact,selection)
    frozen=[n['raid_config'],n['target_raid_config']]
    info={'image_source':selection['id'],'image_rootfs_uuid':selection['rootfsUuid'],
          'capabilities':{'boot_mode':'uefi'}}
    if p.get('raidTargetBindingVersion')=='aidc-os-raid-target/v1':
        info.update(aidc_os_raid_target=os_raid_binding_target(p),aidc_raid_target_required=True)
    plan={'schema_version':'aidc-demo-native-raid-deploy/v1','node_uuid':p['nodeUuid'],
          'storage_mode':'raid1','instance_info':info,'image':selection,
          'config_drive_sha256':p['configDriveSha256'],'vifs':attached,'raid_config_readback':frozen,
          'raid_health_verified':False,'automatic_retry':False,'created_at':now()}
    data=config_snapshot(p['configDrive'],plan)
    save(BATCH/'native-raid-deploy-plan.json',plan)
    # Do not pin an unstable /dev/mdN or leave the old physical root hint.
    # Historical two-member-only path. An extra eligible disk can make generic
    # IPA root guessing choose a physical disk; check_native_raid_topology blocks
    # that known unsafe topology until a live array binding is implemented.
    if n['properties'].get('root_device'):
        cli('ironic','baremetal','node','unset',p['nodeUuid'],'--property','root_device',write=True)
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
    require(read_node(p)['disable_power_off'] is True,'REBOOT_WORKAROUND_NOT_CONFIRMED')
    args=[]
    for key,value in info.items():
        args+=['--instance-info',key+'='+(json.dumps(value,separators=(',',':')) if isinstance(value,(dict,list,bool)) else value)]
    cli('ironic','baremetal','node','set',p['nodeUuid'],*args,write=True)
    native_raid_check(p,artifact,selection,info,frozen,attached)
    validation=cli('ironic','baremetal','node','validate',p['nodeUuid'],'-f','json')
    for name in ('boot','deploy','management','network','power','raid','storage'):
        rows=[r for r in validation if r.get('Interface')==name]
        require(len(rows)==1 and rows[0].get('Result') is True,'NATIVE_RAID_INTERFACE_VALIDATION_FAILED')
    native_raid_check(p,artifact,selection,info,frozen,attached)
    event('依所選映像 root filesystem UUID，部署至原生 OS RAID1；不重建陣列、不改為單碟。')
    with tempfile.TemporaryFile(dir=BATCH,mode='w+b') as drive:
        drive.write(data);drive.flush();drive.seek(0)
        cli('ironic','baremetal','node','deploy',p['nodeUuid'],'--config-drive','/proc/self/fd/'+str(drive.fileno()),
            pass_fds=(drive.fileno(),),write=True)
    save(BATCH/'native-raid-request-accepted.json',{'node_uuid':p['nodeUuid'],'image_id':selection['id'],
         'storageMode':'raid1','osAccepted':False,'raidHealthVerified':False,'automatic_retry':False})
    wait_deployed(p)
    return {'storageMode':'raid1','osAccepted':False,'raidHealthVerified':False}

def wait_deployed(p):
    event('API 已接受部署；等待 Ironic active，不等同 OS／RAID 驗收。')
    deadline=time.monotonic()+7200;previous=None
    while time.monotonic()<deadline:
        n=read_node(p)
        if n['provision_state']!=previous:
            previous=n['provision_state'];event('Ironic 狀態：'+previous)
        if n['provision_state']=='active' and n['target_provision_state'] is None and n['last_error'] is None:
            return
        require(n['provision_state'] not in ('deploy failed','error'),'DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE')
        time.sleep(8)
    raise RuntimeError('DEPLOY_STATUS_WAIT_TIMEOUT_NO_RETRY')

def clear_owned_direct_hint(p,n,target_wwn):
    hint=n['properties'].get('root_device')
    chosen=next({k:d[k] for k in ('wwn','serial')} for d in p['disks'] if d['wwn']==target_wwn)
    if hint in (None,{},chosen):return
    require(hint in [{k:d[k] for k in ('wwn','serial')} for d in p['disks']], 'CONFLICTING_PHYSICAL_ROOT_HINT')
    require(n['provision_state']=='available' and n['power_state']=='power off' and n['target_provision_state'] is None
            and not n['instance_info'],'DIRECT_REQUIRES_AVAILABLE_OFF_NODE')
    current=read_node(p);idle(current,p,'direct')
    require(current['properties'].get('root_device')==hint and current['provision_state']=='available'
            and current['power_state']=='power off' and current['target_provision_state'] is None
            and not current['instance_info'],'ROOT_HINT_STATE_DRIFTED')
    event('依本次選定磁碟解除已核對的舊實體 root hint；OS 目標由新計畫的 WWN／序號指定。')
    cli('ironic','baremetal','node','unset',p['nodeUuid'],'--property','root_device',write=True)
    require(not read_node(p)['properties'].get('root_device'),'ROOT_HINT_CLEAR_NOT_CONFIRMED')

def deploy(p,artifact,selection=None,storage_mode='direct'):
    from aidc_storage.os_deploy import prepare_os_deploy
    from os_deploy_ctl import OpenStack,config_snapshot,check,execute
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    require(isinstance(selection,dict),'EXPLICIT_OS_IMAGE_SELECTION_REQUIRED')
    chosen=read_image(p,selection.get('id'))
    require(chosen==selection,'APPROVED_IMAGE_DRIFTED')
    if storage_mode=='raid1':
        return deploy_native_raid(p,artifact,chosen)
    image={'id':chosen['id'],'sha512':chosen['sha512'],'architecture':chosen['architecture'],'virtual_size_bytes':chosen['virtualSizeBytes']}
    attestation={'image_id':chosen['id'],'sha512':chosen['sha512'],'architecture':chosen['architecture'],'source':chosen['architectureSource']}
    save(BATCH/'selected-image.json',chosen)
    r=validate_inventory(p,artifact)
    vs=vifs(p);require(len(vs)==1,'SINGLE_VIF_REQUIRED')
    target_wwn=p.get('deployDiskWwn')
    require(target_wwn in {d['wwn'] for d in p['disks']},'EXPLICIT_STORAGE_TARGET_REQUIRED')
    plan=prepare_os_deploy(r,'direct',[target_wwn],[d['wwn'] for d in p['disks'] if d['wwn']!=target_wwn],
                          image,vs[0]['ID'],p['configDriveSha256'])
    save(BATCH/'os-deploy-plan.json',plan)
    data=config_snapshot(p['configDrive'],plan)
    clear_owned_direct_hint(p,n,target_wwn)
    api=OpenStack();check(plan,api,datetime.now(timezone.utc),r,approved_architecture=attestation)
    event('準備指定單碟部署計畫，核對映像、ConfigDrive、WWN 與序號。')
    cli('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
    require(read_node(p)['disable_power_off'] is True,'REBOOT_WORKAROUND_NOT_CONFIRMED')
    event('已用 API 1.95 讀回 reboot workaround，送出所選作業系統部署。')
    # Persist outer write intent before the existing controller's own intent.
    save(BATCH/'deploy-intent.json',{'plan_sha256':plan['plan_sha256'],'os_wwn':target_wwn,'no_retry':True})
    receipt=execute(plan,api,data,r,'/root/ironic-lifecycle/runs/'+datetime.now(timezone.utc).strftime('%Y%m%d')+'-os-deploy-'+plan['plan_id'][:8],
                    'DEPLOY OS ON '+p['nodeUuid'],True,True,approved_architecture=attestation)
    event('API 已接受作業系統部署，等待 Ironic 完成；尚非 OS 驗收。')
    deadline=time.monotonic()+7200
    previous=None
    while time.monotonic()<deadline:
        n=read_node(p)
        if n['provision_state']!=previous:
            previous=n['provision_state'];event('Ironic 狀態：'+previous)
        if n['provision_state']=='active' and n['target_provision_state'] is None and n['last_error'] is None:
            event('Ironic 部署完成。請到 KVM／OS 做獨立開機驗收。','success')
            return {'deployReceipt':receipt,'osAccepted':False}
        require(n['provision_state'] not in ('deploy failed','error'),'DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE')
        time.sleep(8)
    raise RuntimeError('DEPLOY_STATUS_WAIT_TIMEOUT_NO_RETRY')

RECYCLE_NETWORK_ERRORS=frozenset(('DANGLING_VIF_REQUIRES_OPERATOR_REPAIR','IP_OR_MAC_CONFLICT',
    'MAC_ALREADY_USED','PORT_ALREADY_BOUND','NETWORK_POLICY_CHANGED','VIF_IDENTITY_CHANGED',
    'VIF_NOT_ATTACHED','UNEXPECTED_VIFS','PHYSICAL_PORT_SET_CHANGED','PROVIDE_NOT_CONFIRMED'))

def release_recycle_vif(p,storage_mode='direct'):
    """Only under a newly confirmed operation, before service-network cleaning."""
    n=read_node(p);idle(n,p,storage_mode)
    require(n['power_state']=='power off' and n['target_provision_state'] is None,'RECYCLE_NETWORK_REQUIRES_IDLE_OFF')
    attached=vifs(p);require(len(attached)<=1,'UNEXPECTED_VIFS')
    physical=cli('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
    require(len(physical)==1 and physical[0]['Address']==p['mac'],'PHYSICAL_PORT_SET_CHANGED')
    if not attached:return
    vif=str(uuid.UUID(attached[0]['ID']))
    port=cli('neutron','port','show',vif,'-f','json',missing=True)
    if port is not None:
        require(port['network_id']==p['network'] and port.get('project_id')==p['project']
            and port['mac_address']==p['mac'] and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}]
            and port.get('binding_vnic_type')=='baremetal','VIF_IDENTITY_CHANGED')
        require(port.get('device_id') in ('',p['nodeUuid']) and port.get('binding_host_id') in ('',p['nodeUuid']),'PORT_ALREADY_BOUND')
    event('清洗前解除此節點已核對的舊 VIF 參照；不刪除 Neutron port。')
    cli('ironic','baremetal','node','vif','detach',p['nodeUuid'],vif,write=True)
    require(vifs(p)==[],'RECYCLE_VIF_DETACH_NOT_CONFIRMED')

def recycle_evidence(p,source_job):
    """Read-only proof lookup for an old recycle that stopped AFTER verified erase.

    No caller-supplied paths, no log-text inference, no fallback to another run.
    Old observations may be stale; continuation collects a NEW inspection.
    """
    source=str(uuid.UUID(source_job));require(source==source_job,'RECYCLE_SOURCE_INVALID')
    runs=Path('/root/ironic-lifecycle/runs')
    folders=list(runs.glob('demo-????????-'+source))
    require(len(folders)==1,'RECYCLE_RECEIPT_NOT_FOUND')
    folder=folders[0]
    require(not folder.is_symlink() and folder.resolve().parent==runs.resolve()
            and re.fullmatch(r'demo-[0-9]{8}-'+re.escape(source),folder.name),'RECYCLE_RECEIPT_PATH_INVALID')
    def load(path):
        require(not path.is_symlink() and path.is_file() and path.stat().st_size<=8*1024**2,'RECYCLE_RECEIPT_FILE_INVALID')
        return json.loads(path.read_text())
    intent=load(folder/'intent.json');failed=load(folder/'failed-or-uncertain.json')
    require(intent.get('action')=='recycle' and intent.get('job_id')==source
            and intent.get('node_uuid')==p['nodeUuid'] and intent.get('operator_authorized') is True and not (folder/'completed.json').exists()
            and failed.get('writesStarted') is True and failed.get('reason') in RECYCLE_NETWORK_ERRORS,'RECYCLE_NOT_NETWORK_ONLY_FAILURE')
    paths=list(folder.glob('disk-clean.DESTRUCTIVE-*.json'))
    require(len(paths)==1,'RECYCLE_ERASE_STEPS_AMBIGUOUS')
    steps=load(paths[0]);require(isinstance(steps,list) and len(steps)==2,'RECYCLE_ERASE_STEPS_CHANGED')
    erase,inspect=steps
    require(erase.get('interface')=='deploy' and erase.get('step')=='aidc_disk_clean'
            and inspect.get('interface')=='deploy' and inspect.get('step')=='aidc_collect_hardware_inventory','RECYCLE_ERASE_STEPS_CHANGED')
    args=erase['args'];ia=inspect['args']
    require(args.get('expected_node_uuid')==p['nodeUuid'] and args.get('expected_macs')==[p['mac']]
            and args.get('expected_devices')==role_disks(p) and args.get('execution_authorized') is True
            and args.get('exclusive_window_confirmed') is True and args.get('storage_retired_confirmed') is True
            and args.get('destructive_confirmation')=='ERASE ALL LISTED DISKS ON '+p['nodeUuid']
            and ia.get('expected_node_uuid')==p['nodeUuid']
            and ia.get('expected_macs')==[p['mac']],'RECYCLE_DISK_BINDING_CHANGED')
    run=str(uuid.UUID(ia['run_id']))
    artifact=load(folder/('inventory-artifact-'+run+'.json'))
    validate_inventory(p,artifact,fresh=False)
    require(artifact['report']['run_id']==run,'RECYCLE_INVENTORY_RUN_CHANGED')
    report=load(folder/'disk-clean-report.json')
    require(report.get('node_uuid')==p['nodeUuid'] and report.get('run_id')==args['run_id']
            and report.get('status')=='completed' and report.get('erase_executed') is True
            and len(report.get('results',[]))==len(p['disks']),'RECYCLE_ERASE_NOT_COMPLETE')
    require({r.get('wwn') for r in report['results']}=={d['wwn'] for d in p['disks']}
            and all(r.get('status')=='completed' and r.get('evidence',{}).get('command_exit')==0
                    and r['evidence'].get('partition_check')=='empty' and r['evidence'].get('signature_check')=='empty'
                    for r in report['results']),'RECYCLE_ERASE_NOT_COMPLETE')
    proof_hash=hashlib.sha256(json.dumps({'intent':intent,'failed':failed,'steps':steps,'inventory':artifact,'erase':report},sort_keys=True).encode()).hexdigest()
    return {'sourceJobId':source,'receiptDigest':proof_hash,'erasedDiskCount':len(p['disks'])}

def resume_recycle_network(p,source_job,receipt_digest):
    proof=recycle_evidence(p,source_job)
    require(proof['receiptDigest']==receipt_digest,'RECYCLE_RECEIPT_CHANGED')
    manageable(p,'direct')
    release_recycle_vif(p,'direct')
    event('已核對原回收擦除證據；本次只重新盤點及修復網路，不重擦、不組 RAID、不部署 OS。')
    result=clean(p,storage_mode='direct')
    result.update(network_ready(p,result['inventory'],'direct'))
    result.update(storageMode='direct',networkOnly=True,recycleSourceJobId=source_job)
    return result

def recycle(p,storage_mode):
    retire(p,storage_mode,detach_vif=True)
    first=clean(p,storage_mode=storage_mode)
    if storage_mode=='raid1':remove_native_raid(p,first['inventory'])
    result=clean(p,True,first['inventory'])
    result.update(network_ready(p,result['inventory']))
    result['storageMode']='direct'
    return result

def deployment_proof(p,source_job):
    """Read-only, receipt-bound recovery for an interrupted native RAID deploy.

    Does NOT declare OS acceptance, issue deploy, or change node/network/power.
    Only metadata is returned: never ConfigDrive, user_data, or credentials.
    """
    source=str(uuid.UUID(source_job));require(source==source_job,'DEPLOYMENT_SOURCE_INVALID')
    root=Path('/root/ironic-lifecycle/runs')
    folders=list(root.glob('demo-????????-'+source));require(len(folders)==1,'DEPLOYMENT_RECEIPT_NOT_FOUND')
    folder=folders[0]
    require(not folder.is_symlink() and folder.resolve().parent==root.resolve()
        and re.fullmatch(r'demo-[0-9]{8}-'+re.escape(source),folder.name),'DEPLOYMENT_RECEIPT_PATH_INVALID')
    def load(name):
        path=folder/name
        require(path.is_file() and not path.is_symlink() and path.stat().st_size<=1024**2,'DEPLOYMENT_RECEIPT_FILE_INVALID')
        return json.loads(path.read_text())
    intent=load('intent.json');plan=load('native-raid-deploy-plan.json');accepted=load('native-raid-request-accepted.json')
    require(intent.get('job_id')==source and intent.get('node_uuid')==p['nodeUuid'] and intent.get('action')=='deploy'
            and intent.get('operator_authorized') is True,'DEPLOYMENT_INTENT_MISMATCH')
    require(plan.get('schema_version')=='aidc-demo-native-raid-deploy/v1' and plan.get('node_uuid')==p['nodeUuid']
            and plan.get('storage_mode')=='raid1' and accepted.get('node_uuid')==p['nodeUuid']
            and accepted.get('image_id')==plan['image']['id'] and accepted.get('storageMode')=='raid1','DEPLOYMENT_ACCEPTED_RECEIPT_MISMATCH')
    require(any(i['id']==plan['image']['id'] and i['sha512']==plan['image']['sha512'] for i in p['approvedImages']), 'DEPLOYMENT_IMAGE_MISMATCH')
    n=read_node(p);idle(n,p,'raid1')
    require(n['provision_state']=='active' and n['power_state']=='power on' and n['target_provision_state'] is None
            and n['last_error'] is None,'DEPLOYMENT_NOT_ACTIVE')
    require([n['raid_config'],n['target_raid_config']]==plan.get('raid_config_readback')
            and raid_matches(p,n),'DEPLOYMENT_RAID_MISMATCH')
    require(n['instance_info'].get('image_source')==plan['image']['id']
        and n['instance_info'].get('image_rootfs_uuid')==plan['instance_info']['image_rootfs_uuid'],'DEPLOYMENT_IMAGE_MISMATCH')
    observed=snapshot(p)
    require(observed['node']['image_source']==plan['image']['id'] and observed['node']['provision_state']=='active'
        and observed['node']['power_state']=='power on' and observed['node']['last_error'] is None
        and observed['node']['target_provision_state'] is None
        and [observed['node']['raid_config'],observed['node']['target_raid_config']]==plan['raid_config_readback'],'DEPLOYMENT_STATE_DRIFTED')
    return {'sourceJobId':source,'nodeUuid':p['nodeUuid'],'imageId':plan['image']['id'],'storageMode':'raid1',
        'memberWwns':sorted(d['wwn'] for d in p['disks']),'configDriveSha256':plan['config_drive_sha256'],
        'snapshot':observed,'osAccepted':False}

def main(request):
    global BATCH
    p=request['profile'];action=request['action']
    legacy=p['nodeUuid']=='109ee51b-ae23-4b76-9e20-6adf6bbb8596' and p['nodeName']=='aidchela01'
    registered=not legacy and p.get('registeredNode') is True and str(uuid.UUID(p['nodeUuid']))==p['nodeUuid']
    discovery=registered and p.get('inventoryOnly') is True
    approved=registered and p.get('inventoryOnly') is False and approved_disks_valid(p)
    require(legacy or discovery or approved,'PILOT_ONLY')
    if discovery:
        require(action in ('snapshot','catalog','prepare','inspect') and not request.get('refreshInventory') and not request.get('resumeNetworkOnly'),'NEW_NODE_INSPECTION_ONLY')
    if approved:
        require(action!='configdrive-read','CONFIGDRIVE_BASELINE_NOT_AVAILABLE')
        require(action!='deployment-proof','DEPLOYMENT_PROOF_PILOT_ONLY')
        require(action!='deploy' or request.get('configDriveSelection') is not None,'CONFIGDRIVE_SELECTION_REQUIRED')
    if registered:
        n=read_node(p)
        require((n['driver_info'].get('redfish_address') or '').rstrip('/')==p['bmcAddress'].rstrip('/')
                and n['driver_info'].get('redfish_system_id')==p['redfishSystemId'],'NEW_NODE_BMC_IDENTITY_CHANGED')
        physical=cli('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
        require(len(physical)==1 and physical[0].get('Address','').lower()==p['mac'].lower(),'NEW_NODE_PHYSICAL_IDENTITY_CHANGED')
    if action=='snapshot':return {'ok':True,'snapshot':snapshot(p),'writesStarted':False}
    if action=='catalog':return {'ok':True,'catalog':catalog(p),'writesStarted':False}
    if action=='configdrive-read':return {'ok':True,'configDrive':read_configdrive(p),'writesStarted':False}
    if action=='deployment-proof':
        tools(p)
        return {'ok':True,'deploymentProof':deployment_proof(p,request.get('sourceJobId')),'writesStarted':False}
    if action=='recycle-evidence':
        tools(p)
        return {'ok':True,'recycleEvidence':recycle_evidence(p,request.get('sourceJobId')),'writesStarted':False}
    require(action in ('prepare','inspect','erase','ready','deploy','recycle'),'ACTION_NOT_ALLOWED')
    storage_mode=request.get('storageMode','direct')
    require(storage_mode in ('direct','raid1'),'STORAGE_MODE_REQUIRED')
    if action=='deploy' and storage_mode=='raid1':check_native_raid_topology(p)
    target=request.get('storageTarget')
    if target is not None:p=bind_storage_target(p,target,storage_mode)
    if action=='deploy' or (action=='erase' and storage_mode=='raid1'):
        require(target is not None,'EXPLICIT_STORAGE_TARGET_REQUIRED')
    require(request.get('authorized') is True and request.get('exclusiveWindow') is True,'AUTHORIZATION_REQUIRED')
    current=snapshot(p)
    require({k:v for k,v in current.items() if k!='checkedAt'}==
            {k:v for k,v in request['expected'].items() if k!='checkedAt'},'LIVE_STATE_DRIFTED')
    job=str(uuid.UUID(request['jobId']))
    os.umask(0o077)
    BATCH=Path('/root/ironic-lifecycle/runs')/('demo-'+datetime.now(timezone.utc).strftime('%Y%m%d')+'-'+job)
    BATCH.mkdir(mode=0o700,exist_ok=False)
    retry_of=request.get('retryOf')
    if retry_of is not None:
        require(str(uuid.UUID(retry_of))==retry_of and retry_of!=job,'RETRY_SOURCE_INVALID')
    save(BATCH/'intent.json',{'action':action,'node_uuid':p['nodeUuid'],'job_id':job,'storageMode':storage_mode,
        'retry_of':retry_of,'operator_authorized':True,'no_retry':True,'storage_target':target,
        'resume_network_only':request.get('resumeNetworkOnly') is True,'refresh_inventory':request.get('refreshInventory') is True,
        'restore_available':request.get('restoreAvailable') is True,
        'recycle_source_job':request.get('recycleSourceJobId'),'recycle_receipt_digest':request.get('recycleReceiptDigest'),
        'configdrive_version':({k:request['configDriveSelection'].get(k) for k in ('id','sha256')} if isinstance(request.get('configDriveSelection'),dict) else None)})
    if request.get('configDriveSelection') is not None:
        require(action=='deploy','CONFIGDRIVE_ONLY_FOR_DEPLOY')
        p=bind_configdrive(p,request['configDriveSelection'])
    tools(p)
    refreshed_inventory=None
    network_only=request.get('resumeNetworkOnly') is True
    refresh=request.get('refreshInventory') is True
    if refresh:
        require(action=='inspect' and not network_only,'REFRESH_ACTION_INVALID')
        ensure_ipa(p)  # A node on an earlier approved ramdisk moves to the shared baseline first.
        result=refresh_inventory(p,storage_mode,request.get('restoreAvailable') is True)
    elif network_only:
        require(action=='recycle' and retry_of is not None,'RECYCLE_CONTINUATION_REQUIRES_RETRY')
        # A continuation is deliberately NOT the generic retry/recycle path.
        # No retire, delete_configuration, erase, maintenance clearing or fallback.
        ensure_ipa(p)
        result=resume_recycle_network(p,request['recycleSourceJobId'],request['recycleReceiptDigest'])
    elif retry_of:
        recover_retry(p,action,storage_mode)
        if action in ('erase','ready','deploy'):
            request['inventory']=retry_inspection(p,action,storage_mode)
            refreshed_inventory=request['inventory']
        if action=='deploy':network_ready(p,request['inventory'],storage_mode)
    else:ensure_ipa(p)
    if network_only or refresh:pass
    elif action=='prepare':
        if discovery and read_node(p)['provision_state'] in ('enroll','manage failed'):
            n=read_node(p)
            new_node_idle(n)
            event('確認新節點身分，轉為 manageable；不執行擦除。')
            cli('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
        retire(p,storage_mode);result={}
    elif action=='inspect':result=clean(p,storage_mode=storage_mode)
    elif action=='erase':
        # Erase initially requires no existing array; the new requested mode is
        # frozen, not a permission to delete arbitrary pre-existing RAID.
        result=clean(p,True,request.get('inventory'))
        if storage_mode=='raid1':result.update(create_native_raid(p,result['inventory']))
        else:result['storageMode']='direct'
    elif action=='ready':result=network_ready(p,request.get('inventory'),storage_mode)
    elif action=='deploy':result=deploy(p,request.get('inventory'),request.get('imageSelection'),storage_mode)
    elif action=='recycle':result=recycle(p,storage_mode)
    # A successful ready/deploy retry must return the observation it actually
    # validated, not leave the controller using an older cached inventory.
    # Erase/RAID may produce an even later observation: never replace that one.
    if refreshed_inventory is not None and 'inventory' not in result:
        result['inventory']=refreshed_inventory
    result.update(snapshot=snapshot(p),receiptDirectory=str(BATCH))
    save(BATCH/'completed.json',{'action':action,'completed_at':now(),'node_uuid':p['nodeUuid']})
    return {'ok':True,'result':result,'writesStarted':WRITES}

if __name__=='__main__':
    try:result=main(REQUEST)
    except Exception as error:
        reason=str(error) if isinstance(error,RuntimeError) else type(error).__name__
        if BATCH is not None:
            save(BATCH/'failed-or-uncertain.json',{'reason':reason,'writesStarted':WRITES,'no_retry':True})
        result={'ok':False,'reason':reason,'writesStarted':WRITES}
        if isinstance(error,CliFailure):result['failure']=error.context
    print('AIDC_DEMO_RESULT '+json.dumps(result,ensure_ascii=True),flush=True)
