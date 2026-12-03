"""Fixed pilot controller; receives REQUEST from the local server, not a shell.

No operation on import. Snapshot is read-only. Mutating operations require the
local server's frozen plan and human confirmation; each intent is retained.
No credential/ConfigDrive contents or raw CLI stderr are ever emitted.
"""
import hashlib,json,os,re,stat,subprocess,sys,time,uuid,tempfile,base64
from contextlib import contextmanager, nullcontext
from datetime import datetime,timezone
from pathlib import Path
from urllib.parse import urlsplit
sys.path.insert(0,str(Path(__file__).resolve().parent))
from openstack_api import ApiFailure

WRITES=False
BATCH=None
SEQ=0

def cli_phase(kind,args):
    # Fixed verbs only; never expose raw argv, stderr, URLs or credentials.
    allowed={'baremetal','node','port','vif','image','show','list','set','manage','clean','provide','undeploy','power','off','on','reboot','maintenance','unset','attach','detach'}
    return '.'.join([kind]+[a for a in args[:5] if a in allowed])

class CliFailure(RuntimeError):
    def __init__(self,kind,args,write,timeout=False,outcome=None):
        super().__init__('CLI_WRITE_RESULT_UNCERTAIN' if write else 'CLI_READ_FAILED')
        self.outcome=outcome or ('unknown' if write else 'failed')
        self.context={'phase':cli_phase(kind,args),'writeRequested':write,'timeout':timeout,'outcome':self.outcome}

def require(value,reason):
    if not value:
        raise RuntimeError(reason)

def event(message,kind='info'):
    value={'message':redact_upload(message),'kind':kind}
    if _EMIT is not None:_EMIT(value)
    else:print('AIDC_DEMO_EVENT '+json.dumps(value,ensure_ascii=True),flush=True)

# Injected once per worker invocation; the legacy fixed-token mapper below is
# NOT a shell/CLI runner. It only maps this module's finite call vocabulary to I2.
_API = None
_RECOVERED_ERROR = None  # last_error of the failure state this job recovered from
_ENGINE = None
_EMIT = None
_REPORT_SOURCE = None
_JOB_ID = ''
_PROFILE = None
_STEP_SEQ = 0
_REPORT_UPLOAD = None
_CLEAN_STEPS = {}
_LAST_STEP = None
_UPLOAD_USED = set()

def api_required():
    require(_API is not None, 'OPENSTACK_API_REQUIRED')
    return _API

def field_value(args, flag, default=None):
    return args[args.index(flag)+1] if flag in args else default

def sdk_patch_value(text):
    try:return json.loads(text)
    except (ValueError,TypeError):return text

def audited_codes():
    # The storage-kit's audited fixed reason vocabulary; nothing else may name a failure.
    try:from aidc_storage.diagnostics import FIXED_CODES
    except Exception:return frozenset()
    return FIXED_CODES

_CLEAN_STOPPED=re.compile(r'\bAIDC disk-clean stopped:\s*([A-Z][A-Z0-9_]{1,63})\b')

def clean_stop_code(raw):
    """Only an audited FIXED_CODES literal leaves provider last_error; never its text."""
    if not isinstance(raw,str):return None
    m=_CLEAN_STOPPED.search(raw)
    return m.group(1) if m and m.group(1) in audited_codes() else None

def wait_state(node_id, expected, *, deadline_s, submit, name, power=False):
    global _STEP_SEQ,_LAST_STEP
    require(_ENGINE is not None, 'JOB_ENGINE_REQUIRED')
    _STEP_SEQ += 1
    def read():
        n=api_required().get_node(node_id)
        require(n.get('uuid',n.get('id'))==node_id, 'NODE_IDENTITY_CHANGED')
        if _PROFILE and _PROFILE.get('nodeUuid')==node_id:
            require(n.get('name')==_PROFILE['nodeName'], 'NODE_IDENTITY_CHANGED')
        observed={k:n.get(k) for k in ('uuid','id','name','provision_state','target_provision_state',
                                     'power_state','target_power_state','maintenance','reservation')}
        # C2 persists observations. Never pass driver_info, ConfigDrive or raw
        # provider last_error into its database/receipt.
        # Ironic keeps last_error on a direct manage from clean failed. Only the exact
        # failure this confirmed retry started from is treated as known; anything else counts.
        raw=n.get('last_error')
        known=bool(raw) and _RECOVERED_ERROR is not None and raw==_RECOVERED_ERROR
        observed['last_error']='RECOVERED' if known else 'PRESENT' if raw else None
        # IPA's aidc_disk_clean stops with 'AIDC disk-clean stopped: <CODE>; ...'. Keep
        # only that validated literal; the raw provider text stays in memory here.
        if name=='clean' and not power and not known:
            code=clean_stop_code(raw)
            if code:observed['clean_reason']=code
        return observed
    def failure_error(n):
        return n.get('last_error') not in (None,'RECOVERED')
    seen_target=[False]
    def done(n):
        state=n.get('power_state' if power else 'provision_state')
        target=n.get('target_power_state' if power else 'target_provision_state')
        if state==expected and not target and not failure_error(n):
            return True
        if power:
            # Power waits: a last_error only counts once this request was seen in progress;
            # one left by an earlier step otherwise ends in a timeout (unknown), never a false failure.
            if target:seen_target[0]=True;return False
            if failure_error(n) and seen_target[0]:return 'failed:CLI_WRITE_RESULT_UNCERTAIN'
            return False
        if failure_error(n) or (str(state).endswith('failed') or state=='error'):
            if expected=='active':return 'failed:DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE'
            # A clean that Ironic reports failed is deterministic, not an uncertain write.
            if name=='clean':
                code=n.get('clean_reason')
                return 'failed:'+(code if code in audited_codes() else 'CLEAN_STEP_FAILED')
            return 'failed:CLI_WRITE_RESULT_UNCERTAIN'
        return False
    last_state=[None]
    def on_poll(observed):
        state=observed.get('power_state' if power else 'provision_state')
        if state is not None and state!=last_state[0]:
            last_state[0]=state;event('Ironic 狀態：'+str(state))
    result=_ENGINE.step(_JOB_ID or str(node_id),str(_STEP_SEQ)+'-'+name,
        intent={'node_uuid':node_id,'operation':name,'expected':expected,'automatic_retry':False},
        submit=submit,read=read,done=done,deadline_s=deadline_s,poll_s=8 if expected=='active' else 15,on_poll=on_poll)
    _LAST_STEP=result
    if result.get('outcome')!='done':
        failure=CliFailure('ironic',('baremetal','node',name),True,
            timeout=result.get('outcome')=='timeout',
            outcome='rejected' if result.get('writeApplied') is False or result.get('reason')=='OPENSTACK_WRITE_REJECTED' else result.get('outcome','unknown'))
        if expected=='active':
            failure.args=('DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE' if result.get('outcome')=='failed' else 'DEPLOY_STATUS_WAIT_TIMEOUT_NO_RETRY',)
        elif name=='clean' and not power and failure.outcome=='failed':
            # Timeout/unknown/rejected keep CLI_WRITE_RESULT_UNCERTAIN; only a seen failure is named.
            code=result.get('reason')
            failure.args=(code if code in audited_codes() else 'CLEAN_STEP_FAILED',)
        raise failure
    # I3 completes await; lifecycle readback verification follows engine done.
    require(done(read()) is True,'DEPLOYMENT_STATE_DRIFTED' if expected=='active' else 'LIVE_STATE_DRIFTED')
    return result

def api_call(kind,*args,timeout=90,write=False,missing=False,pass_fds=()):
    global WRITES,SEQ
    # Fleet records the subnet write intent in SQLite before invoking this worker.
    # This operation has no node job directory. Keep its target and SDK attributes fixed.
    if kind=='neutron' and args[:2]==('subnet','set-settings'):
        require(write and len(args)==5 and _PROFILE and (args[2]==_PROFILE['subnet'] or any(
                    s['id']==args[2] and s['network_id']==_PROFILE['network'] and s['ip_version']==4
                    for s in api_required().network_subnets(network_id=_PROFILE['network'])))
                and isinstance(args[3],dict) and args[3] and not set(args[3])-{'name','allocation_pools','dns_nameservers','gateway_ip','host_routes'}
                and type(args[4]) is int, 'UNSUPPORTED_API_OPERATION')
        WRITES=True
        return api_required().update_subnet_settings(args[2], args[3], args[4])
    if write:require(BATCH is not None,'NO_OPERATION_RECEIPT')
    mutation=(kind=='ironic' and len(args)>2 and args[:2]==('baremetal','node') and
              args[2] in ('set','unset','manage','provide','clean','deploy','undeploy','power','maintenance','delete')) or (
              kind=='ironic' and args[:3]==('baremetal','node','vif') and args[3:4] in (('attach',),('detach',))) or (
              kind=='neutron' and args[:2] in (('port','create'),('port','delete')))
    require(bool(write)==bool(mutation),'API_OPERATION_CLASSIFICATION_CHANGED')
    api=api_required()
    deadline=field_value(args,'--wait')
    wait=None
    # This fixed mapper preserves legacy receipt metadata and field casing.
    if kind=='ironic' and args[:3]==('baremetal','node','show'):
        submit=lambda:api.get_node(args[3])
    elif kind=='ironic' and args[:3]==('baremetal','port','list'):
        submit=lambda:[{**p,'UUID':p.get('id',p.get('uuid')),'Address':p.get('address')} for p in api.ports(node_id=field_value(args,'--node'),details=True)]
    elif kind=='ironic' and args[:4]==('baremetal','node','vif','list'):
        submit=lambda:[{'ID':v.get('id',v.get('ID'))} for v in api.list_node_vifs(args[4])]
    elif kind=='ironic' and args[:4]==('baremetal','node','vif','attach'):
        submit=lambda:api.attach_vif_to_node(args[4],args[5],port_id=field_value(args,'--port-uuid'))
    elif kind=='ironic' and args[:4]==('baremetal','node','vif','detach'):
        submit=lambda:api.detach_vif_from_node(args[4],args[5])
    elif kind=='ironic' and args[:3]==('baremetal','node','delete'):
        submit=lambda:api.delete_node(args[3],ignore_missing=False)
    elif kind=='ironic' and args[:4]==('baremetal','node','maintenance','unset'):
        submit=lambda:api.unset_node_maintenance(args[4])
    elif kind=='ironic' and args[:3]==('baremetal','node','power') and args[3:4] in (('on',),('off',),('reboot',)):
        # Fixed mapping: --soft selects the graceful (ACPI) form, which Ironic bounds by
        # --power-timeout; hard targets carry no timeout. reboot ends in 'power on'.
        verb,soft=args[3],'--soft' in args
        target={('on',False):'power on',('off',False):'power off',('off',True):'soft power off',
                ('reboot',False):'rebooting',('reboot',True):'soft rebooting'}.get((verb,soft))
        require(target is not None,'UNSUPPORTED_API_OPERATION')
        # Bound now: the wait tuple's 'seconds' below is a different (local) value.
        soft_timeout=int(field_value(args,'--power-timeout','300')) if soft else None
        submit=lambda:api.set_node_power_state(args[4],target,timeout=soft_timeout)
        wait=(args[4],'power off' if verb=='off' else 'power on',(soft_timeout+60) if soft else 300,True)
    elif kind=='ironic' and args[:3]==('baremetal','node','validate'):
        def submit():
            result=api.validate_node(args[3],required=())
            return [{'Interface':k,'Result':v.get('result'),'Reason':v.get('reason')} for k,v in result.items()]
    elif kind=='ironic' and args[:2]==('baremetal','node') and args[2] in ('manage','provide','undeploy','clean','deploy'):
        verb,node_id=args[2:4]
        target={'manage':'manage','provide':'provide','undeploy':'deleted','clean':'clean','deploy':'active'}[verb]
        values={}
        if '--clean-steps' in args:
            step_file=field_value(args,'--clean-steps')
            values['clean_steps']=_CLEAN_STEPS.get(step_file) or json.loads(Path(step_file).read_text())
        if '--config-drive' in args:
            path=field_value(args,'--config-drive')
            fd=int(path.rsplit('/',1)[1])
            require(path=='/proc/self/fd/'+str(fd) and fd in pass_fds,'CONFIGDRIVE_FD_REQUIRED')
            # Duplicate the existing private descriptor; no path reopen or HTTP text log.
            with os.fdopen(os.dup(fd),'rb') as drive:values['config_drive']=json.loads(drive.read(256*1024+1))
        submit=lambda:api.set_node_provision_state(node_id,target,**values)
        if deadline is not None:wait=(node_id,{'manage':'manageable','provide':'available','undeploy':'available','clean':'manageable','deploy':'active'}[verb],int(deadline),False)
    elif kind=='ironic' and args[:2]==('baremetal','node') and args[2] in ('set','unset'):
        node_id=args[3];patches=[];raid=None;i=4
        while i<len(args):
            flag=args[i];i+=1
            simple={'--disable-power-off':('/disable_power_off',True),'--enable-power-off':('/disable_power_off',False),'--no-automated-clean':('/automated_clean',False)}
            if flag in simple:
                path,value=simple[flag];patches.append({'op':'add','path':path,'value':value});continue
            require(flag in ('--driver-info','--instance-info','--property','--raid-interface','--target-raid-config'),'UNSUPPORTED_API_OPERATION')
            value=args[i];i+=1
            if flag=='--target-raid-config':raid=json.loads(Path(value).read_text());continue
            if flag=='--raid-interface':patches.append({'op':'add','path':'/raid_interface','value':value});continue
            group={'--driver-info':'driver_info','--instance-info':'instance_info','--property':'properties'}[flag]
            key,sep,value=value.partition('=');key=key.replace('~','~0').replace('/','~1')
            patches.append({'op':'remove','path':'/'+group+'/'+key} if args[2]=='unset' else {'op':'add','path':'/'+group+'/'+key,'value':sdk_patch_value(value)})
        # The two requests have separate intents via recursive fixed calls.
        if patches and raid is not None:
            api_call(kind,'baremetal','node','set',node_id,*[a for a in args[4:args.index('--target-raid-config')] ],write=True)
            patches=[]
        submit=(lambda:api.set_node_raid_config(node_id,raid)) if raid is not None else (lambda:api.patch_node(node_id,patches,retry_on_conflict=False))
    elif kind=='neutron' and args[:2]==('port','show'):
        submit=lambda:api.get_port(args[2],missing=missing)
    elif kind=='neutron' and args[:2]==('port','list'):
        query=({'mac_address':field_value(args,'--mac-address')} if '--mac-address' in args
               else {'device_id':field_value(args,'--device-id')} if '--device-id' in args
               else {'fixed_ips':['ip_address='+field_value(args,'--fixed-ip').split('=',1)[1]]})
        submit=lambda:[{**p,'ID':p['id']} for p in api.network_ports(**query)]
    elif kind=='neutron' and args[:2]==('network','show'):
        def submit():
            n=api.get_network(args[2]);return {**n,'port_security_enabled':n.get('port_security_enabled',n.get('is_port_security_enabled')),'provider:network_type':n.get('provider:network_type',n.get('provider_network_type')),'provider:physical_network':n.get('provider:physical_network',n.get('provider_physical_network'))}
    elif kind=='neutron' and args[:2]==('port','create'):
        fixed=dict(x.split('=',1) for x in field_value(args,'--fixed-ip').split(','))
        submit=lambda:api.create_network_port(name=args[2],network_id=field_value(args,'--network'),project_id=field_value(args,'--project'),fixed_ips=[{'subnet_id':fixed['subnet'],'ip_address':fixed['ip-address']}],mac_address=field_value(args,'--mac-address'),binding_vnic_type='baremetal',security_group_ids=[],is_port_security_enabled=False,**subnet_port_owner(api,fixed['subnet']))
    elif kind=='neutron' and args[:2]==('port','delete'):
        submit=lambda:api.delete_network_port(args[2])
    elif kind=='glance' and args[:2]==('image','show'):
        submit=lambda:api.get_image(args[2])
    else:raise RuntimeError('UNSUPPORTED_API_OPERATION')
    if wait:require(_ENGINE is not None,'JOB_ENGINE_REQUIRED')
    if write:
        SEQ+=1
        save(BATCH/('%02d-intent.json'%SEQ),{'at':now(),'scope':kind,'args':list(args),'automatic_retry':False})
    def perform():
        global WRITES
        previous_write=WRITES
        if write:WRITES=True
        try:return submit()
        except ApiFailure as error:
            if error.outcome=='rejected':WRITES=previous_write
            raise CliFailure(kind,args,write,timeout=error.kind=='timeout',outcome=error.outcome) from None
    if wait:
        identifier,expected,seconds,power=wait
        # Preserve ApiFailure for C2's unknown handling, not an opaque CLI error.
        def submit_engine():
            global WRITES
            previous_write=WRITES
            if write:WRITES=True
            try:return submit()
            except ApiFailure as error:
                if error.outcome=='rejected':WRITES=previous_write
                raise
        return wait_state(identifier,expected,deadline_s=seconds,submit=submit_engine,name=args[2],power=power).get('submit')
    return perform()

def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00','Z')

def redact_upload(value):
    if isinstance(value,dict):return {redact_upload(k) if isinstance(k,str) else k:redact_upload(v) for k,v in value.items()}
    if isinstance(value,(list,tuple)):return [redact_upload(v) for v in value]
    if isinstance(value,str) and isinstance(_REPORT_UPLOAD,dict):
        runs=_REPORT_UPLOAD.get('runs')
        for run in runs.values() if isinstance(runs,dict) else ():
            tokens=run.get('tokens') if isinstance(run,dict) else None
            for token in tokens.values() if isinstance(tokens,dict) else ():
                if isinstance(token,str) and token:
                    value=value.replace(token,'sha256:'+hashlib.sha256(token.encode()).hexdigest()[:12])
    return value


def receipt_root():
    root=getattr(_ENGINE,'runs_dir',None)
    if root is None:
        require(_API is None,'RECEIPT_ROOT_REQUIRED')
        root='/root/ironic-lifecycle/runs'
    return Path(root)


def upload_run(run_kind):
    if not _REPORT_UPLOAD:return str(uuid.uuid4())
    item=_REPORT_UPLOAD.get('runs',{}).get(run_kind)
    require(isinstance(item,dict),'REPORT_UPLOAD_RUN_MISSING')
    run=item.get('runId')
    require(isinstance(run,str) and str(uuid.UUID(run))==run,'REPORT_UPLOAD_RUN_INVALID')
    require(run not in _UPLOAD_USED,'REPORT_UPLOAD_RUN_ALREADY_USED')
    _UPLOAD_USED.add(run)
    return run


_TOKEN_ARG=re.compile(r'(aidc\.report_token=)\S+')


def burnin_args_hash(args):
    """Ironic masks token-like values when it returns instance_info (`aidc.report_token=******`).
    Compare everything else exactly: hash the arguments with the token value masked the same way."""
    return hashlib.sha256(_TOKEN_ARG.sub(r'\g<1>******',args or '').encode()).hexdigest()


def burnin_args_match(info,binding):
    live=(info or {}).get('ramdisk_kernel_arguments','')
    if binding.get('args_masked_sha256'):return burnin_args_hash(live)==binding['args_masked_sha256']
    if hashlib.sha256(live.encode()).hexdigest()==binding['args_sha256']:return True
    # Bindings written before 2026-11-04 only kept the raw hash, which a masked read-back never matches.
    # Accept them only when the read-back is masked and names exactly this run and node.
    words=live.split()
    return ('aidc.report_token=******' in words and words.count('aidc.run_id='+binding['run'])==1
            and words.count('aidc.node_uuid='+binding['node'])==1 and live.startswith('boot=live fetch='))


def validate_report_upload(upload):
    if upload is None:return
    require(isinstance(upload,dict) and isinstance(upload.get('endpoint'),str)
            and isinstance(upload.get('runs'),dict),'REPORT_UPLOAD_INVALID')
    try:
        u=urlsplit(upload['endpoint']);u.port  # Validate port syntax without making a connection.
        valid=u.scheme in ('http','https') and bool(u.hostname) and u.path in ('','/') and not re.search(r'\s',upload['endpoint']) and not (
            u.query or u.fragment or u.username is not None or u.password is not None
            or '?' in upload['endpoint'] or '#' in upload['endpoint'])
    except ValueError:valid=False
    require(valid,'REPORT_UPLOAD_ENDPOINT_INVALID')
    if 'ca_sha256' in upload:require(isinstance(upload['ca_sha256'],str) and re.fullmatch('[0-9a-f]{64}',upload['ca_sha256']),'REPORT_UPLOAD_CA_INVALID')
    for item in upload['runs'].values():
        require(isinstance(item,dict) and isinstance(item.get('runId'),str),'REPORT_UPLOAD_RUN_INVALID')
        try:valid=str(uuid.UUID(item['runId']))==item['runId']
        except ValueError:valid=False
        require(valid,'REPORT_UPLOAD_RUN_INVALID')
        tokens=item.get('tokens')
        require(isinstance(tokens,dict) and bool(tokens) and all(
            kind in ('inventory','diagnostic','preflight','erase','os_raid','burnin') and isinstance(token,str)
            and re.fullmatch('[0-9a-f]{64}',token) for kind,token in tokens.items()),'REPORT_UPLOAD_TOKEN_INVALID')


def upload_args(run_kind,report_kind,run):
    if not _REPORT_UPLOAD:return {}
    item=_REPORT_UPLOAD['runs'][run_kind]
    require(item['runId']==run and report_kind in item['tokens'],'REPORT_UPLOAD_TOKEN_MISSING')
    value={'endpoint':_REPORT_UPLOAD['endpoint'],'tokens':dict(item['tokens'])}
    if 'ca_sha256' in _REPORT_UPLOAD:value['ca_sha256']=_REPORT_UPLOAD['ca_sha256']
    return {'report_upload':value}


def uploaded_report(p,run,kind,missing_reason):
    try:r=_REPORT_SOURCE.read(p['nodeUuid'],run,kind)
    except Exception as error:
        if type(error).__name__!='ReportMismatch':raise RuntimeError('REPORT_READ_FAILED') from None
        if getattr(error,'reason',None)=='REPORT_CROSS_CHECK_UNAVAILABLE':
            if BATCH is not None and not (BATCH/'report-cross-check-unavailable.json').exists():
                save(BATCH/'report-cross-check-unavailable.json',{'node_uuid':p['nodeUuid'],
                    'run_id':run,'kind':kind,'reason':'REPORT_CROSS_CHECK_UNAVAILABLE',
                    'verification_blocked':True,'automatic_retry':False})
            event('擦除報告無法完成可信驗證；需 HAProxy TLS 上線並完成驗證後，才能使用新 Demo 擦除。不得自動重試。','error')
            raise RuntimeError('REPORT_CROSS_CHECK_UNAVAILABLE') from None
        if BATCH is not None and not (BATCH/'report-mismatch.json').exists():
            save(BATCH/'report-mismatch.json',{'node_uuid':p['nodeUuid'],'run_id':run,'kind':kind,
                'suspected_forgery_or_inconsistency':True,'automatic_retry':False})
        raise RuntimeError('REPORT_MISMATCH_SUSPECTED_FORGERY_OR_INCONSISTENCY') from None
    require(r is not None,missing_reason)
    if isinstance(r,dict) and isinstance(r.get('report'),dict):
        from aidc_storage.core import digest
        require(r.get('sha256')==digest(r['report']),'REPORT_DIGEST_CHANGED')
        r=r['report']
    require(isinstance(r,dict) and r.get('node_uuid')==p['nodeUuid'] and r.get('run_id')==run,'REPORT_IDENTITY_MISMATCH')
    return r


def save(path,value):
    with path.open('x',encoding='utf-8') as stream:
        json.dump(redact_upload(value),stream,ensure_ascii=True,indent=2)
        stream.flush();os.fsync(stream.fileno())

def validate_configdrive(data,p):
    require(isinstance(data,bytes) and len(data)<=256*1024,'CONFIGDRIVE_SIZE_BOUND')
    value=json.loads(data)
    require(isinstance(value,dict) and set(value)<={'meta_data','user_data','network_data'}
            and isinstance(value.get('meta_data'),dict) and value['meta_data'].get('uuid')==p['nodeUuid']
            and ('user_data' not in value or isinstance(value['user_data'],str))
            and ('network_data' not in value or isinstance(value['network_data'],dict)),'CONFIGDRIVE_NODE_OR_FORMAT_CHANGED')
    # Second line of defence behind the save-time check: cloud-init silently drops a
    # cloud-config that is not valid YAML, so never deploy one (PyYAML when installed).
    ud=value.get('user_data') or ''
    if ud.startswith('#cloud-config'):
        try:import yaml
        except ImportError:yaml=None
        if yaml is not None:
            try:parsed=yaml.safe_load(ud)
            except yaml.YAMLError:parsed=False
            require(parsed is None or isinstance(parsed,dict),'CONFIGDRIVE_USER_DATA_INVALID')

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
    n=api_call('ironic','baremetal','node','show',p['nodeUuid'],'-f','json',
          *[a for key in fields for a in ('-c',key)])
    require(n['uuid']==p['nodeUuid'] and n['name']==p['nodeName'],'NODE_IDENTITY_CHANGED')
    return n

def vifs(p):
    return api_call('ironic','baremetal','node','vif','list',p['nodeUuid'],'-f','json')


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
    public.update({key:n.get(key) for key in ('allocation_uuid','instance_uuid','clean_step','deploy_step','boot_interface','deploy_interface')})
    public['last_error']=sanitized_error(n['last_error'])
    instance_info=n.get('instance_info')
    public['instanceInfoHash']=hashlib.sha256(json.dumps(instance_info,sort_keys=True).encode()).hexdigest()
    public['image_source']=(instance_info or {}).get('image_source')
    public['root_device']=(instance_info or {}).get('root_device')
    info=n.get('driver_info') or {}
    def public_image(value):
        if value is None or value=='':return value
        if value in (p['kernel'],p['ramdisk']) or (isinstance(value,str) and re.fullmatch(r'[0-9a-f-]{36}',value)):return value
        return 'UNAPPROVED_IMAGE_REFERENCE'
    ipa={'kernel':public_image(info.get('deploy_kernel')),'ramdisk':public_image(info.get('deploy_ramdisk')),
         'expectedKernel':p['kernel'],'expectedRamdisk':p['ramdisk'],
         'hasEsp':bool(info.get('bootloader')),'hasDeployIso':bool(info.get('deploy_iso') or info.get('redfish_deploy_iso'))}
    return {'node':public,'vifs':vifs(p),'ipa':ipa,'checkedAt':now()}

def approval_candidate(image):
    props = image.get('properties') or {}
    name = image.get('name') or ''
    ipa = re.search(r'(^|[^a-z0-9])(ipa|initrd|initramfs|vmlinuz|burn[-_]?in)([^a-z0-9]|$)|ironic[-_]deploy[-_](kernel|ramdisk)', name.lower())
    return dict(id=image['id'], name=name, status=image.get('status'), diskFormat=image.get('disk_format'),
                containerFormat=image.get('container_format'), sizeBytes=image.get('size'), visibility=image.get('visibility'),
                createdAt=image.get('created_at'), updatedAt=image.get('updated_at'), hashAlgo=props.get('os_hash_algo'),
                sha512=props.get('os_hash_value'), osDistro=props.get('os_distro'), architecture=props.get('architecture'),
                rootfsUuid=props.get('rootfs_uuid'), nonOs=bool(ipa or any(k.startswith('ipa_') for k in props)
                or str(props.get('image_purpose',props.get('purpose',''))).lower().startswith(('ipa','burnin','burn-in'))),
                wholeDiskCompatible=props.get('os_type') in (None,'linux') and not props.get('kernel_id')
                and not props.get('ramdisk_id') and props.get('img_type') in (None,'whole-disk')
                and props.get('hw_firmware_type') in (None,'uefi') and type(image.get('virtual_size')) is int
                and image['virtual_size'] > 0 and type(image.get('min_disk')) is int and image['min_disk'] >= 0)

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
    database_approval = approved.get('approvalSource') == 'Demo 操作者核准'
    if database_approval and image['disk_format']!=approved.get('diskFormat'):return None
    root_uuid=approved.get('rootfsUuid')
    if database_approval:
        root_ok=bool(root_uuid and root_uuid==props.get('rootfs_uuid') and re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}',root_uuid))
    else:
        root_ok=isinstance(root_uuid,str) and re.fullmatch(r'[0-9a-f-]{36}',root_uuid) and props.get('rootfs_uuid') in (None,root_uuid)
    return {'id':image['id'],'name':name,'distro':approved['distro'],'variant':approved['variant'],
            'architecture':approved['architecture'],'sha512':approved['sha512'],
            'virtualSizeBytes':image['virtual_size'],'minDiskGiB':image['min_disk'],
            'approvalSource':approved.get('approvalSource','2026-10-19 操作者核准選用清單'),
            'architectureSource':'Glance metadata' if props.get('architecture') else 'x86_64 選用設定（Glance 未標記，須另行實機驗收）',
            'rootfsUuid':root_uuid if root_ok else None,
            'raidImageReady':bool(root_ok and approved.get('raidImageReady') is True),
            'raidImageReason':approved.get('raidImageReason','未提供與此映像 hash 綁定的 RAID 開機記錄') if root_ok else ('映像未提供 rootfs_uuid，只能單碟部署' if database_approval and not root_uuid else 'root filesystem UUID 缺失或與既有映像記錄不符')}

def read_image(p,image_id):
    require(any(x['id']==image_id for x in p.get('approvedImages',[])),'IMAGE_NOT_IN_APPROVED_CATALOG')
    image=api_call('glance','image','show',image_id,'-f','json')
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

def settled_target(n):
    # Ironic keeps the intended target on failure states although nothing runs.
    return (n['target_provision_state'] is None
            or (n['provision_state'],n['target_provision_state']) in (('clean failed','manageable'),('deploy failed','active')))

def retry_idle(n,allow_maintenance=False):
    require(n['provision_state'] in ('clean failed','deploy failed','manageable','available','active')
            and settled_target(n) and n['target_power_state'] is None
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
    image=api_call('glance','image','show',p['ramdisk'],'-f','json')
    require(image.get('id')==p['ramdisk'] and image.get('status')=='active'
            and image.get('disk_format')=='ari' and image.get('visibility') in ('private','shared')
            and image.get('properties',{}).get('os_hash_algo')=='sha512'
            and image['properties'].get('os_hash_value')==p.get('ramdiskSha512'), 'FIXED_IPA_HASH_MISMATCH')
    if current_kernel in (None,''):
        kernel=api_call('glance','image','show',p['kernel'],'-f','json')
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
    baseline=api_call('ironic','baremetal','node','show',source,'-f','json','-c','uuid','-c','name','-c','driver_info')
    data=baseline.get('driver_info') or {}
    # The ESP source may still carry an earlier approved ramdisk until its own next job.
    require(baseline.get('uuid')==source and baseline.get('name')==name
            and data.get('deploy_kernel')==p['kernel'] and data.get('deploy_ramdisk') in accepted_ramdisks(p), 'IPA_BASELINE_CHANGED')
    require(bool(data.get('bootloader')) and not data.get('deploy_iso') and not data.get('redfish_deploy_iso'),'ESP_PROFILE_REQUIRED')
    return checked_bootloader_reference(data['bootloader'])

def discovery_ipa_plan(p,n):
    """Pure reads, before any maintenance/IPA write in a confirmed new job."""
    require(n.get('deploy_interface')=='direct','DIRECT_INTERFACE_REQUIRED')
    # Ironic keeps target manageable on clean failed; accept only the same settled
    # failure targets as retry_idle, never a transition that is still running.
    require(not n.get('reservation') and not n.get('allocation_uuid') and not n.get('instance_uuid')
            and settled_target({**n,'target_provision_state':n.get('target_provision_state')})
            and not n.get('target_power_state')
            and not any(n.get(key) for key in ('clean_step','deploy_step','service_step')),
            'NEW_NODE_RETRY_REQUIRES_IDLE')
    info=n['driver_info']
    require(info.get('deploy_kernel') in (None,'',p['kernel']) and
            info.get('deploy_ramdisk') in {None,'',*accepted_ramdisks(p)},
            'UNEXPECTED_IPA_REQUIRES_OPERATOR')
    for key,fmt in (('kernel','aki'),('ramdisk','ari')):
        image=api_call('glance','image','show',p[key],'-f','json')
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
        api_call('ironic','baremetal','node','set',p['nodeUuid'],*[a for key,value in changes for a in ('--driver-info',key+'='+value)],write=True)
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
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--driver-info','deploy_kernel='+p['kernel'],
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
            api_call('ironic','baremetal','node','maintenance','unset',p['nodeUuid'],write=True)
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
        api_call('ironic','baremetal','node','maintenance','unset',p['nodeUuid'],write=True)
        require(read_node(p)['maintenance'] is False,'RETRY_MAINTENANCE_CLEAR_NOT_CONFIRMED')
        event('已回讀確認 maintenance 解除。','success')
    ensure_ipa(p)
    global _RECOVERED_ERROR
    if n['provision_state'] in ('manageable','available') and n.get('last_error') and _RECOVERED_ERROR is None:
        # The node already carries a last_error when this confirmed retry starts (for example an
        # earlier retry ran manage from clean failed and Ironic kept it). Tolerate only that exact
        # pre-existing text for this job; any different error still stops.
        _RECOVERED_ERROR=n['last_error']
        event('沿用上次失敗留下的 Ironic 錯誤紀錄；本次重試只容許這一則既有訊息，出現新錯誤仍會停止。')
    if n['provision_state']=='clean failed':
        _RECOVERED_ERROR=n.get('last_error')
        event('保留上次失敗工作；將 clean failed 恢復為 manageable，不重用舊 run。')
        api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    n=read_node(p)
    if action in ('inspect','erase','ready','deploy'):
        if n['provision_state']=='deploy failed':
            retire(p,storage_mode)
        elif n['power_state']=='power on':graceful_off(p,'重試前')
        n=read_node(p)
        require(n['power_state']=='power off' and n['target_power_state'] is None,'RETRY_POWER_OFF_NOT_CONFIRMED')
        if n['provision_state']=='available':
            api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)

def retry_inspection(p,action,storage_mode):
    n=read_node(p)
    actual_mode='raid1' if raid_matches(p,n) else 'direct'
    if actual_mode=='direct' and not raid_empty(n['target_raid_config']):
        require(action=='erase' and not n['raid_config'] and n['target_raid_config']==raid_target(p),
                'RETRY_RAID_SCOPE_NOT_OWNED')
        empty=BATCH/'retry-empty-target.json';save(empty,{})
        api_call('ironic','baremetal','node','set',p['nodeUuid'],'--target-raid-config',str(empty),write=True)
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
        api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    manageable(p,storage_mode)
    result=clean(p,storage_mode=storage_mode)
    if restore_available:result.update(network_ready(p,result['inventory'],storage_mode))
    result.update(refreshInventory=True,storageMode=storage_mode)
    return result

def manageable(p,storage_mode='direct'):
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    # A failure this job recovered from (clean failed → manage) leaves Ironic's last_error;
    # only that exact recorded message is tolerated, anything new still stops.
    require(n['provision_state']=='manageable' and n['power_state']=='power off'
            and (n['last_error'] is None or (_RECOVERED_ERROR is not None and n['last_error']==_RECOVERED_ERROR)),'REQUIRES_MANAGEABLE_OFF')
    require(not n['instance_info'],'INSTANCE_INFO_NOT_EMPTY')
    return n

def set_clean_policy(p):
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--no-automated-clean','--enable-power-off',write=True)
    n=read_node(p)
    require(n['automated_clean'] is False and n['disable_power_off'] is False,'CLEANING_POLICY_READBACK_FAILED')

_FORCE_OFF_FALLBACK=False  # set per run from the operator-confirmed request

def graceful_off(p,why):
    """ACPI soft power off; on timeout falls back to a hard power off only when the
    confirmed plan allowed it (some Ubuntu hosts ignore the ACPI request)."""
    event(why+('要求正常關機；OS 未回應時依本次確認改送強制關機。' if _FORCE_OFF_FALLBACK else '要求正常關機；若失敗會停止，不會自動改為強制關機。'))
    try:
        api_call('ironic','baremetal','node','power','off',p['nodeUuid'],'--soft','--power-timeout','300',timeout=360,write=True)
    except CliFailure:
        if not _FORCE_OFF_FALLBACK:raise
        global _LAST_STEP
        _LAST_STEP=None
        n=read_node(p)
        # Only when Ironic has settled with the host still on: never overlap a running transition.
        require(n['power_state']=='power on' and not n['target_power_state'],'GRACEFUL_SHUTDOWN_NOT_CONFIRMED')
        event('OS 沒有回應 ACPI 正常關機；依本次確認改送強制關機。','warning')
        api_call('ironic','baremetal','node','power','off',p['nodeUuid'],timeout=360,write=True)

def retire(p,storage_mode='direct',detach_vif=False):
    n=read_node(p);idle(n,p,storage_mode);selected_ipa(p,n)
    event('核對節點身分，停用自動清洗並恢復可正常關機的電源策略。')
    set_clean_policy(p)
    if n['power_state']=='power on':graceful_off(p,'')
    n=read_node(p)
    require(n['power_state']=='power off' and n['target_power_state'] is None,'GRACEFUL_SHUTDOWN_NOT_CONFIRMED')
    if detach_vif:release_recycle_vif(p,storage_mode)
    if n['provision_state'] in ('active','deploy failed'):
        event('退役舊部署；本階段不執行磁碟擦除。')
        api_call('ironic','baremetal','node','undeploy',p['nodeUuid'],'--wait','1800',timeout=1860,write=True)
    n=read_node(p)
    if n['provision_state']=='available':
        api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    manageable(p,storage_mode)
    event('已回到 manageable／關機，原部署資訊已清除。','success')

def conductor(p,code):
    if _REPORT_SOURCE is not None:return _REPORT_SOURCE.conductor(p,code)
    require(_API is None,'REPORT_SOURCE_REQUIRED')
    r=subprocess.run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8','-o','StrictHostKeyChecking=yes',
                      p['conductorHost'],'python3 -'],input=code.encode(),capture_output=True,timeout=80)
    require(r.returncode==0 and len(r.stdout)<=20*1024**2,'CONDUCTOR_READ_FAILED')
    return r.stdout

def archive_inventory(p,run_id,started):
    if _REPORT_SOURCE is not None and callable(getattr(_REPORT_SOURCE,'read',None)):
        report=uploaded_report(p,run_id,'inventory','MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND')
        from aidc_storage.core import digest
        artifact={'report':report,'report_sha256':digest(report)}
        validate_inventory(p,artifact)
        path=BATCH/('inventory-artifact-'+run_id+'.json');save(path,artifact)
        return artifact,path
    if _REPORT_SOURCE is not None:
        artifact,path=_REPORT_SOURCE.archive_inventory(p,run_id,started)
        validate_inventory(p,artifact)
        save(BATCH/('inventory-artifact-'+run_id+'.json'),artifact)
        return artifact,Path(path)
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

def failed_erase_report(p,erase_run):
    """Best-effort read of the uploaded aidc-disk-clean/v1 checkpoint; never raises."""
    if _REPORT_SOURCE is None or not callable(getattr(_REPORT_SOURCE,'read',None)):return None
    try:
        r=_REPORT_SOURCE.read(p['nodeUuid'],erase_run,'erase')
        if isinstance(r,dict) and isinstance(r.get('report'),dict):
            from aidc_storage.core import digest
            r=r['report'] if r.get('sha256')==digest(r['report']) else None
    except Exception:
        return None  # Missing, unverified or mismatched: fall back to the Ironic code.
    if (isinstance(r,dict) and r.get('node_uuid')==p['nodeUuid'] and r.get('run_id')==erase_run
            and r.get('schema_version')=='aidc-disk-clean/v1'):
        return r
    return None

def explain_erase_failure(p,erase_run,failure):
    codes=audited_codes()
    report=failed_erase_report(p,erase_run)
    if report is not None:
        reason=report.get('reason') if report.get('reason') in codes else None
        if BATCH is not None and not (BATCH/'disk-clean-failed-report.json').exists():
            save(BATCH/'disk-clean-failed-report.json',report)
        stage=report.get('diagnostic_stage')
        stage=stage if isinstance(stage,str) and re.fullmatch(r'[a-z0-9-]{1,32}',stage) else None
        plan=report.get('plan');members=plan.get('members') if isinstance(plan,dict) else None
        members=members.get('data') if isinstance(members,dict) else None
        index=report.get('probe_index');disk=None
        if type(index) is int and isinstance(members,list) and 1<=index<=len(members) and isinstance(members[index-1],dict):
            # Display only the trusted profile entry for a WWN the plan named.
            disk=next((d for d in p['disks'] if d['wwn']==members[index-1].get('wwn')),None)
        detail=[x for x in (reason,('階段 '+stage+('#%d'%index if type(index) is int else '')) if stage else None,
                            ' '.join(str(v) for v in (disk.get('model'),disk['wwn']) if v) if disk else None) if x]
        text='；'.join(detail)
        if report.get('status')=='blocked-before-mutation' and report.get('erase_executed') is False:
            event('磁碟擦除於寫入前安全阻擋（%s）；尚未對任何磁碟執行寫入，排除原因後可重新執行擦除。'%(text or '原因未分類'),'error')
        else:
            event('磁碟擦除中途停止（%s）；部分磁碟可能已開始寫入，請先核對保留報告，切勿直接重試。'%(text or '原因未分類'),'error')
        if reason:failure.args=(reason,)
        return
    if failure.args and failure.args[0] in codes:
        event('Ironic 清洗步驟回報擦除阻擋（%s）；請檢視報告與硬碟狀態。'%failure.args[0],'error')

def clean(p,erase=False,artifact=None,storage_mode='direct'):
    require(not erase or storage_mode=='direct','REMOVE_OWNED_RAID_BEFORE_FULL_ERASE')
    # Validate the complete upload binding before any cleanup/policy write.
    if _REPORT_UPLOAD:validate_report_upload(_REPORT_UPLOAD)
    inspect_kind='inspect'
    if _REPORT_UPLOAD:
        runs=_REPORT_UPLOAD['runs']
        if erase and 'inventory' in runs.get('erase',{}).get('tokens',{}):inspect_kind='erase'
        elif not erase and 'retry_inspect' in runs and runs['retry_inspect']['runId'] not in _UPLOAD_USED:inspect_kind='retry_inspect'
    erase_run=upload_run('erase') if erase else None
    run=erase_run if inspect_kind=='erase' else upload_run(inspect_kind)
    inspect_upload=upload_args(inspect_kind,'inventory',run)
    erase_upload=upload_args('erase','erase',erase_run) if erase else {}
    current=manageable(p,storage_mode)
    if erase:validate_inventory(p,artifact)
    # Flat service-network cleanup can delete an attached tenant port. Never
    # start an IPA clean with the old VIF reference still attached.
    release_recycle_vif(p,storage_mode)
    set_clean_policy(p)
    inspect={'interface':'deploy','step':'aidc_collect_hardware_inventory','args':{
        'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':run}}
    steps=[]
    if erase:
        # The AIDC teardown only handles disk/part/LVM; leftover software RAID from an
        # earlier deployment (invisible to inventory and to a re-enrolled node's empty
        # raid_config) stops it with UNSUPPORTED_ACTIVE_STACK. IPA's agent RAID
        # delete_configuration stops md arrays and clears superblocks first; it is a
        # no-op without RAID and removes nothing the full erase would keep (2026-11-02).
        if current.get('raid_interface')=='agent':
            steps.append({'interface':'raid','step':'delete_configuration'})
        disk_clean={'interface':'deploy','step':'aidc_disk_clean','args':{
            'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':erase_run,
            'expected_devices':role_disks(p),'execution_authorized':True,
            'destructive_confirmation':'ERASE ALL LISTED DISKS ON '+p['nodeUuid'],
            'exclusive_window_confirmed':True,'storage_retired_confirmed':True,'timeout':7200}}
        disk_clean['args'].update(erase_upload)
        steps.append(disk_clean)
    inspect['args'].update(inspect_upload)
    steps.append(inspect)
    step_path=BATCH/(('disk-clean.DESTRUCTIVE-' if erase else 'inspection-only-')+run+'.json')
    save(step_path,steps)
    if _REPORT_UPLOAD:_CLEAN_STEPS[str(step_path)]=steps
    started=time.time()
    event('送出全機 %d 顆已核定磁碟擦除；完成後重新採集盤點。'%len(p['disks']) if erase else '啟動 IPA，開始硬體盤點。')
    try:
        api_call('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(step_path),
            '--wait','57600' if erase else '1800',timeout=57660 if erase else 1860,write=True)
    except CliFailure as failure:
        # Only a failure Ironic reported; a timeout/unknown write stays uncertain.
        if erase and getattr(failure,'outcome',None)=='failed':explain_erase_failure(p,erase_run,failure)
        raise
    manageable(p,storage_mode)
    artifact,path=archive_inventory(p,run,started)
    result={'inventory':artifact}
    if erase:
        if _REPORT_SOURCE is not None and callable(getattr(_REPORT_SOURCE,'read',None)):
            r=uploaded_report(p,erase_run,'erase','ERASE_COMPLETION_REPORT_MISSING')
            require(r.get('status')=='completed','ERASE_COMPLETION_REPORT_MISSING')
        else:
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
        transports = {disk['wwn']: disk.get('transport') for disk in p['disks']}
        require(all(erase_evidence_ok(row, transports) for row in r['results']), 'ERASE_EVIDENCE_INCOMPLETE')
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
    run=upload_run('raid')
    report_args=upload_args('raid','inventory',run)
    validate_inventory(p,artifact)
    manageable(p)
    release_recycle_vif(p)
    target=raid_target(p)
    target_path=BATCH/'target-os-raid1.json';save(target_path,target)
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--raid-interface','agent',
        '--target-raid-config',str(target_path),write=True)
    n=read_node(p)
    require(n['raid_interface']=='agent' and n['target_raid_config']==target and not n['raid_config'],'RAID_TARGET_READBACK_FAILED')
    set_clean_policy(p)
    steps=[{'interface':'deploy','step':'erase_devices_metadata'},
           {'interface':'raid','step':'create_configuration'},
           {'interface':'deploy','step':'aidc_collect_hardware_inventory','args':{
             'expected_node_uuid':p['nodeUuid'],'expected_macs':[p['mac']],'run_id':run}}]
    steps[-1]['args'].update(report_args)
    path=BATCH/'os-raid1-create.DESTRUCTIVE.json';save(path,steps)
    if _REPORT_UPLOAD:_CLEAN_STEPS[str(path)]=steps
    started=time.time()
    event('兩顆磁碟完整擦除已核對；以 agent 原生步驟清除版面並建立 OS RAID1。')
    api_call('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(path),'--wait','5400',timeout=5460,write=True)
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
    api_call('ironic','baremetal','node','clean',p['nodeUuid'],'--clean-steps',str(path),'--wait','5400',timeout=5460,write=True)
    n=read_node(p)
    require(not n['raid_config'] or n['raid_config'].get('logical_disks')==[],'RAID_DELETE_READBACK_FAILED')
    empty=BATCH/'empty-target-raid.json';save(empty,{})
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--target-raid-config',str(empty),write=True)
    n=read_node(p)
    require(not n['target_raid_config'],'RAID_TARGET_NOT_CLEARED')
    # API can represent an empty current config as logical_disks:[]; normalize
    # this representation only in the empty-config predicate, never fake data.
    manageable(p)

def network_ready(p,artifact,storage_mode='direct'):
    validate_inventory(p,artifact)
    n=manageable(p,storage_mode)
    require(n['automated_clean'] is False,'AUTOMATED_CLEAN_MUST_BE_FALSE')
    vif=network_vif(p,storage_mode)
    api_call('ironic','baremetal','node','provide',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    verify_provided(p,vif)
    return {'vif':vif}


def verify_provided(p,vif):
    n=read_node(p)
    require(n['provision_state']=='available' and n['power_state']=='power off'
            and n['automated_clean'] is False and n['last_error'] is None,'PROVIDE_NOT_CONFIRMED')
    require(vifs(p)==[{'ID':vif}],'VIF_NOT_ATTACHED')
    event('已 available／關機，固定 IP 與 VIF 核對完成。','success')


def subnet_port_owner(api, subnet_id):
    try: types = (api.get_subnet(subnet_id).get('service_types') or [])
    except Exception: types = []
    return {'device_owner':'compute:aidc-static'} if 'compute:aidc-static' in types else {}


def network_vif(p,storage_mode='direct',*,mutate=None):
    event('核對固定 IP／VIF；不改 provider network 或安全群組策略。')
    attached=vifs(p)
    require(len(attached)<=1,'UNEXPECTED_VIFS')
    by_ip=api_call('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json')
    by_mac=api_call('neutron','port','list','--mac-address',p['mac'],'-f','json')
    if attached:
        vif=attached[0]['ID']
        port=api_call('neutron','port','show',vif,'-f','json',missing=True)
        if port is None:
            require(mutate is None,'DANGLING_VIF_REQUIRES_OPERATOR_REPAIR')
            # Only under this newly confirmed network operation, for this
            # idle/off node. Missing is explicit 404, never a transport error.
            event('舊 VIF 指向已不存在的 Neutron port；核對節點後解除孤兒參照，再重新準備網路。不重擦或重組 RAID。')
            release_recycle_vif(p,storage_mode)
            attached=vifs(p);require(attached==[],'RECYCLE_VIF_DETACH_NOT_CONFIRMED')
            by_ip=api_call('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json')
            by_mac=api_call('neutron','port','list','--mac-address',p['mac'],'-f','json')
    if not attached and by_ip:
        # An unbound Neutron VIF may have a generated MAC: Ironic sets the
        # physical MAC during attach and resets it during unbind. Only a
        # *different* port already using our physical MAC is a conflict here.
        require(len(by_ip)==1 and len(by_mac)<=1
                and (not by_mac or by_ip[0]['ID']==by_mac[0]['ID']),'IP_OR_MAC_CONFLICT')
        vif=by_ip[0]['ID'];port=api_call('neutron','port','show',vif,'-f','json')
        owner = port.get('device_owner') or ''
        if (owner.startswith('network:')
                or port.get('fixed_ips') != [{'subnet_id': p['subnet'], 'ip_address': p['ip']}]
                or port.get('binding_vnic_type') != 'baremetal'):
            owner_label = owner if re.fullmatch(r'[A-Za-z0-9_.:-]{1,255}', owner) else '未設定或無法顯示'
            write_status = '已停止後續網路寫入。' if WRITES else '未做任何寫入。'
            event(f'預定部署 IP 已被其他 Neutron port 使用（device_owner＝{owner_label}，port＝{vif[:8]}）；'
                  f'{write_status}請以批次「設定部署 IP」改用 pool 內未使用的位址後，再重新做網路準備。')
            require(False, 'IP_IN_USE_BY_PORT')
    elif not attached:
        require(not by_mac,'MAC_ALREADY_USED')
        network=api_call('neutron','network','show',p['network'],'-f','json')
        # Provider attributes are admin-only in Neutron policy; the network credential
        # (owner-project member) reads None. Hidden is accepted; a visible value must match.
        require(network['port_security_enabled'] is False and network.get('provider:network_type') in ('flat',None)
                and network.get('provider:physical_network') in ('physnet1',None) and network['project_id']==p['project'],'NETWORK_POLICY_CHANGED')
        name=p['nodeName']+'-demo-'+str(uuid.uuid4())[:8]
        if mutate:
            def observe_port():
                ports=api_call('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json')
                require(len(ports)<=1,'IP_OR_MAC_CONFLICT')
                return api_call('neutron','port','show',ports[0]['ID'],'-f','json') if ports else {}
            def create_port():
                return _API.create_network_port(name=name,network_id=p['network'],project_id=p['project'],
                    fixed_ips=[{'subnet_id':p['subnet'],'ip_address':p['ip']}],mac_address=p['mac'],
                    binding_vnic_type='baremetal',security_group_ids=[],is_port_security_enabled=False,
                    **subnet_port_owner(_API,p['subnet']))
            port=mutate('network-port',create_port,observe_port,lambda data:bool(data.get('id')))['observed']
        else:
            port=api_call('neutron','port','create',name,
                     '--network',p['network'],'--project',p['project'],'--fixed-ip','subnet='+p['subnet']+',ip-address='+p['ip'],
                     '--mac-address',p['mac'],'--vnic-type','baremetal','--no-security-group','--disable-port-security','-f','json',write=True)
        vif=port['id']
    require(port['network_id']==p['network'] and port.get('project_id')==p['project']
            and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}],'VIF_IDENTITY_CHANGED')
    require(not offline_reserved_port(port),'IP_IN_USE_BY_PORT')
    require(port.get('binding_vnic_type')=='baremetal' and port.get('port_security_enabled') is False
            and port.get('security_group_ids')==[],'NETWORK_POLICY_CHANGED')
    require(port.get('device_id') in ('',p['nodeUuid'])
            and port.get('binding_host_id') in ('',None,p['nodeUuid']),'PORT_ALREADY_BOUND')
    if not attached:
        ports=api_call('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
        require(len(ports)==1 and ports[0]['Address']==p['mac'],'PHYSICAL_PORT_SET_CHANGED')
        if mutate:
            mutate('network-attach',lambda:_API.attach_vif_to_node(p['nodeUuid'],vif,port_id=ports[0]['UUID']),
                   lambda:{'vifs':hold_vifs(p)},lambda data:data['vifs']==[vif])
        else:
            api_call('ironic','baremetal','node','vif','attach',p['nodeUuid'],vif,'--port-uuid',ports[0]['UUID'],write=True)
    # Re-read after attach (also for an already attached VIF). Never call
    # provide until Ironic's physical-MAC update and exact attachment are seen.
    port=api_call('neutron','port','show',vif,'-f','json',missing=True)
    require(port is not None and port['network_id']==p['network'] and port.get('project_id')==p['project']
            and port['mac_address']==p['mac']
            and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}],'VIF_IDENTITY_CHANGED')
    require(port.get('binding_vnic_type')=='baremetal' and port.get('port_security_enabled') is False
            and port.get('security_group_ids')==[],'NETWORK_POLICY_CHANGED')
    require(port.get('device_id') in ('',p['nodeUuid'])
            and port.get('binding_host_id') in ('',None,p['nodeUuid']),'PORT_ALREADY_BOUND')
    require(vifs(p)==[{'ID':vif}],'VIF_NOT_ATTACHED')
    return vif

def check_native_raid_topology(p):
    # Contain the confirmed smallest-physical-disk fallback. This does NOT
    # establish a runtime md binding; mixed-disk RAID deployment stays disabled
    # until the IPA writer and EFI path both enforce UUID/member-bound selection.
    if p.get('raidTargetBindingVersion')=='aidc-os-raid-target/v1':
        image=api_call('glance','image','show',p['ramdisk'],'-f','json')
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
        api_call('ironic','baremetal','node','unset',p['nodeUuid'],'--property','root_device',write=True)
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
    require(read_node(p)['disable_power_off'] is True,'REBOOT_WORKAROUND_NOT_CONFIRMED')
    args=[]
    for key,value in info.items():
        args+=['--instance-info',key+'='+(json.dumps(value,separators=(',',':')) if isinstance(value,(dict,list,bool)) else value)]
    api_call('ironic','baremetal','node','set',p['nodeUuid'],*args,write=True)
    native_raid_check(p,artifact,selection,info,frozen,attached)
    validation=api_call('ironic','baremetal','node','validate',p['nodeUuid'],'-f','json')
    for name in ('boot','deploy','management','network','power','raid','storage'):
        rows=[r for r in validation if r.get('Interface')==name]
        require(len(rows)==1 and rows[0].get('Result') is True,'NATIVE_RAID_INTERFACE_VALIDATION_FAILED')
    native_raid_check(p,artifact,selection,info,frozen,attached)
    event('依所選映像 root filesystem UUID，部署至原生 OS RAID1；不重建陣列、不改為單碟。')
    with tempfile.TemporaryFile(dir=BATCH,mode='w+b') as drive:
        drive.write(data);drive.flush();drive.seek(0)
        api_call('ironic','baremetal','node','deploy',p['nodeUuid'],'--config-drive','/proc/self/fd/'+str(drive.fileno()),
            *(['--wait','7200'] if _API is not None else []),
            pass_fds=(drive.fileno(),),write=True)
    save(BATCH/'native-raid-request-accepted.json',{'node_uuid':p['nodeUuid'],'image_id':selection['id'],
         'storageMode':'raid1','osAccepted':False,'raidHealthVerified':False,'automatic_retry':False})
    if _API is None:wait_deployed(p)
    return {'storageMode':'raid1','osAccepted':False,'raidHealthVerified':False}

def wait_deployed(p):
    event('API 已接受部署；等待 Ironic active，不等同 OS／RAID 驗收。')
    wait_state(p['nodeUuid'],'active',deadline_s=7200,submit=lambda:None,name='observe-deployment')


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
    api_call('ironic','baremetal','node','unset',p['nodeUuid'],'--property','root_device',write=True)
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
    if _API is not None:
        return deploy_direct_api(p,chosen,n,vs,target_wwn,plan,data)
    clear_owned_direct_hint(p,n,target_wwn)
    api=OpenStack();check(plan,api,datetime.now(timezone.utc),r,approved_architecture=attestation)
    event('準備指定單碟部署計畫，核對映像、ConfigDrive、WWN 與序號。')
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
    require(read_node(p)['disable_power_off'] is True,'REBOOT_WORKAROUND_NOT_CONFIRMED')
    event('已用 API 1.95 讀回 reboot workaround，送出所選作業系統部署。')
    # Persist outer write intent before the existing controller's own intent.
    save(BATCH/'deploy-intent.json',{'plan_sha256':plan['plan_sha256'],'os_wwn':target_wwn,'no_retry':True})
    receipt=execute(plan,api,data,r,'/root/ironic-lifecycle/runs/'+datetime.now(timezone.utc).strftime('%Y%m%d')+'-os-deploy-'+plan['plan_id'][:8],
                    'DEPLOY OS ON '+p['nodeUuid'],True,True,approved_architecture=attestation)
    event('API 已接受作業系統部署，等待 Ironic 完成；尚非 OS 驗收。')
    wait_deployed(p)
    event('Ironic active; independent OS acceptance remains required.','success')
    return {'deployReceipt':receipt,'osAccepted':False}


def deploy_direct_api(p,selection,before,attached,target_wwn,plan,data):
    """Direct writer via I2; no os_deploy_ctl.OpenStack/check/execute calls.

    The existing pure plan/config_snapshot helpers are retained. The physical
    root hint and image bytes are rechecked at every write boundary, and all
    effects have the same immutable outer receipt and engine submission fence.
    """
    require(before['provision_state']=='available' and before['power_state']=='power off'
            and not before['target_provision_state'] and not before['instance_info'] and before['automated_clean'] is False,
            'DIRECT_REQUIRES_AVAILABLE_OFF_NODE')
    disk=next(d for d in p['disks'] if d['wwn']==target_wwn)
    hint={k:disk[k] for k in ('wwn','serial')}
    info={'image_source':selection['id'],'image_os_hash_algo':'sha512',
          'image_os_hash_value':selection['sha512'],'capabilities':{'boot_mode':'uefi'}}
    def check(expected_hint,expected_info):
        n=read_node(p);idle(n,p,'direct');selected_ipa(p,n)
        require(n['provision_state']=='available' and n['power_state']=='power off'
                and not n['target_provision_state'] and n['automated_clean'] is False and n['instance_info']==expected_info
                and n['properties'].get('root_device')==expected_hint,'DIRECT_DEPLOY_STATE_DRIFTED')
        require(vifs(p)==attached and read_image(p,selection['id'])==selection,'APPROVED_IMAGE_DRIFTED')
        return n
    check(before['properties'].get('root_device'),{})
    clear_owned_direct_hint(p,before,target_wwn)
    current=read_node(p)
    check(current['properties'].get('root_device'),{})
    api_call('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
    require(check(current['properties'].get('root_device'),{})['disable_power_off'] is True,
            'REBOOT_WORKAROUND_NOT_CONFIRMED')
    args=['--property','root_device='+json.dumps(hint,separators=(',',':'))]
    for key,value in info.items():
        args+=['--instance-info',key+'='+json.dumps(value,separators=(',',':'))]
    api_call('ironic','baremetal','node','set',p['nodeUuid'],*args,write=True)
    check(hint,info)
    validation=api_call('ironic','baremetal','node','validate',p['nodeUuid'],'-f','json')
    for name in ('boot','deploy','management','network','power','storage'):
        rows=[r for r in validation if r.get('Interface')==name]
        require(len(rows)==1 and rows[0].get('Result') is True,'DIRECT_INTERFACE_VALIDATION_FAILED')
    check(hint,info)
    save(BATCH/'deploy-intent.json',{'plan_sha256':plan['plan_sha256'],'os_wwn':target_wwn,'no_retry':True})
    event('API image and selected WWN/serial verified; submitting direct OS deployment.')
    with tempfile.TemporaryFile(dir=BATCH,mode='w+b') as drive:
        drive.write(data);drive.flush();drive.seek(0)
        api_call('ironic','baremetal','node','deploy',p['nodeUuid'],
                 '--config-drive','/proc/self/fd/'+str(drive.fileno()),'--wait','7200',
                 pass_fds=(drive.fileno(),),write=True)
    receipt={'node_uuid':p['nodeUuid'],'image_id':selection['id'],'plan_sha256':plan['plan_sha256'],
             'storage_mode':'direct','os_wwn':target_wwn,'os_accepted':False,'automatic_retry':False}
    save(BATCH/'direct-deploy-request-accepted.json',receipt)
    return {'deployReceipt':receipt,'osAccepted':False}

RECYCLE_NETWORK_ERRORS=frozenset(('DANGLING_VIF_REQUIRES_OPERATOR_REPAIR','IP_OR_MAC_CONFLICT','IP_IN_USE_BY_PORT',
    'MAC_ALREADY_USED','PORT_ALREADY_BOUND','NETWORK_POLICY_CHANGED','VIF_IDENTITY_CHANGED',
    'VIF_NOT_ATTACHED','UNEXPECTED_VIFS','PHYSICAL_PORT_SET_CHANGED','PROVIDE_NOT_CONFIRMED'))

# KVM power control. Each target names the power state it requires first and the one
# it must end in; 'check' writes nothing and only reads back (used to resolve an
# earlier power job whose result was unknown).
POWER_TARGETS={'on':('power off','power on',('power','on')),
               'off':('power on','power off',('power','off')),
               'soft-off':('power on','power off',('power','off','--soft','--power-timeout','300')),
               'reboot':('power on','power on',('power','reboot')),
               'soft-reboot':('power on','power on',('power','reboot','--soft','--power-timeout','300')),
               'check':(None,None,None)}
POWER_PROVISION_STATES=('active','available','manageable','enroll','deploy failed','clean failed','inspect failed','manage failed','error')
POWER_LABELS={'on':'開機','off':'強制關機','soft-off':'正常關機（ACPI）','reboot':'強制重新開機','soft-reboot':'正常重新開機（ACPI）'}

def power_uncertain(reason):
    # Fixed classification for run(): unknown, regardless of an earlier step's record.
    global _LAST_STEP
    _LAST_STEP=None
    failure=CliFailure('ironic',('baremetal','node','power'),True,outcome='unknown')
    failure.args=(reason or 'CLI_WRITE_RESULT_UNCERTAIN',)
    return failure

def restore_power_off_lock(p):
    """Re-sets disable_power_off once Ironic has settled; True only when read back."""
    try:
        n=read_node(p)
        if n['target_power_state'] or n.get('reservation'):
            event('Ironic 仍在變更電源，暫不恢復 disable_power_off；請稍後在 KVM 分頁按「核對電源狀態」補回。','warning')
            return False
        if n.get('disable_power_off') is not True:
            api_call('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
        if read_node(p).get('disable_power_off') is True:
            event('已恢復 disable_power_off。');return True
    except (CliFailure,RuntimeError):pass
    event('disable_power_off 恢復未確認；請在 KVM 分頁按「核對電源狀態」補回。','warning')
    return False

def power_settled(n):
    t=n.get('target_provision_state')
    return not t or (n['provision_state']=='clean failed' and t=='manageable') or (n['provision_state']=='deploy failed' and t=='active')

def power_change(p,target):
    require(target in POWER_TARGETS,'POWER_TARGET_INVALID')
    before,after,args=POWER_TARGETS[target]
    n=read_node(p)
    require(not n['target_power_state'] and not n.get('reservation'),'POWER_TRANSITION_IN_PROGRESS')
    if target=='check':
        event('核對目前電源狀態（不送出電源指令）：'+str(n['power_state'])+'。','success')
        # A deployed node left unlocked by an interrupted power off gets its protection back.
        if n['provision_state']=='active' and n.get('disable_power_off') is False:
            event('已部署節點的 disable_power_off 目前為 false（上次電源操作未恢復）；本次核對補回。','warning')
            require(restore_power_off_lock(p),'POWER_OFF_LOCK_RESTORE_UNCERTAIN')
        return {'power':{'target':target,'powerState':n['power_state']}}
    require(n['provision_state'] in POWER_PROVISION_STATES and power_settled(n),'POWER_NODE_NOT_IDLE')
    require(n['power_state']==before,'POWER_STATE_CHANGED')
    # disable_power_off (set at deploy) makes Ironic refuse any power off. An operator-confirmed
    # power off lifts it for this request only and restores it afterwards, whatever the outcome.
    lift=after=='power off' and n.get('disable_power_off') is True
    verb,*flags=args[1:]  # node UUID goes right after the verb: baremetal node power <verb> <uuid> [--soft ...]
    def send():
        event('送出電源指令：'+POWER_LABELS[target]+'；不重送，結果以 Ironic 回讀為準。')
        api_call('ironic','baremetal','node','power',verb,p['nodeUuid'],*flags,timeout=420 if '--soft' in flags else 360,write=True)
    if not lift:send()
    else:
        event('暫時解除 disable_power_off 以執行關機；完成後恢復原設定。')
        api_call('ironic','baremetal','node','set',p['nodeUuid'],'--enable-power-off',write=True)
        primary=None
        try:
            require(read_node(p)['disable_power_off'] is False,'POWER_OFF_UNLOCK_NOT_CONFIRMED')
            send()
        except Exception as error:primary=error
        restored=restore_power_off_lock(p)
        if primary is not None or not restored:
            # The node was unlocked and power may have changed: never a plain failure.
            reason=(str(primary) if primary is not None else '')+('' if restored else ('；' if primary else '')+'POWER_OFF_LOCK_RESTORE_UNCERTAIN')
            raise power_uncertain(reason)
    n=read_node(p)
    require(n['power_state']==after and not n['target_power_state'],'POWER_NOT_CONFIRMED')
    event('電源狀態已回讀：'+n['power_state']+'。','success')
    return {'power':{'target':target,'powerState':n['power_state']}}

def release_recycle_vif(p,storage_mode='direct'):
    """Only under a newly confirmed operation, before service-network cleaning."""
    n=read_node(p);idle(n,p,storage_mode)
    require(n['power_state']=='power off' and n['target_provision_state'] is None,'RECYCLE_NETWORK_REQUIRES_IDLE_OFF')
    attached=vifs(p);require(len(attached)<=1,'UNEXPECTED_VIFS')
    physical=api_call('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
    require(len(physical)==1 and physical[0]['Address']==p['mac'],'PHYSICAL_PORT_SET_CHANGED')
    if not attached:return
    vif=str(uuid.UUID(attached[0]['ID']))
    port=api_call('neutron','port','show',vif,'-f','json',missing=True)
    if port is not None:
        owned_fixed_port(p,port)
        mac = str(port.get('mac_address') or '').lower()
        if port.get('binding_host_id') not in ('',None):
            require(mac==p['mac'].lower(),'VIF_IDENTITY_CHANGED')
        else:
            # Ironic may reset the MAC on undeploy while keeping the VIF reference.
            require(re.fullmatch(r'[0-9a-f]{2}(?::[0-9a-f]{2}){5}',mac),'VIF_IDENTITY_CHANGED')
            by_mac=api_call('neutron','port','list','--mac-address',p['mac'],'-f','json')
            require(all(row['ID']==vif for row in by_mac),'VIF_IDENTITY_CHANGED')
    event('清洗前解除此節點已核對的舊 VIF 參照；不刪除 Neutron port。')
    api_call('ironic','baremetal','node','vif','detach',p['nodeUuid'],vif,write=True)
    require(vifs(p)==[],'RECYCLE_VIF_DETACH_NOT_CONFIRMED')

def owned_fixed_port(p,port,*,reservation_description=None):
    """The node's own fixed-IP VIF port: exact network/project/IP, baremetal, not bound elsewhere."""
    require(port['network_id']==p['network'] and port.get('project_id')==p['project']
        and port['fixed_ips']==[{'subnet_id':p['subnet'],'ip_address':p['ip']}]
        and port.get('binding_vnic_type')=='baremetal','VIF_IDENTITY_CHANGED')
    require(port.get('device_id') in ('',None,p['nodeUuid']) and port.get('binding_host_id') in ('',None,p['nodeUuid']),'PORT_ALREADY_BOUND')
    require(not offline_reserved_port(port) or port.get('description')==reservation_description,'IP_IN_USE_BY_PORT')

def delete_port_confirmed(port_id):
    api_call('neutron','port','delete',port_id,write=True)
    require(api_call('neutron','port','show',port_id,'-f','json',missing=True) is None,'PORT_DELETE_NOT_CONFIRMED')

def node_record_absent(p):
    """Node and its Ironic ports are gone. Ironic answers 404 to a port list filtered by a
    deleted node, so that case is re-checked with an unfiltered list."""
    api=api_required()
    if api.find_node(p['nodeUuid'],ignore_missing=True) is not None:return False
    try:return not list(api.ports(node_id=p['nodeUuid']))
    except ApiFailure:
        return not any((x.get('node_id') or x.get('node_uuid'))==p['nodeUuid'] for x in api.ports(details=True))

def delete_node_record(p):
    raw=api_required().get_node(p['nodeUuid'])
    require(raw.get('console_enabled',raw.get('is_console_enabled')) is False
            and raw.get('protected',raw.get('is_protected')) is False,'NODE_CONSOLE_OR_PROTECTION_ACTIVE')
    require(vifs(p)==[],'UNEXPECTED_VIFS')
    event('刪除 Ironic 節點紀錄（含網卡登錄）；不擦除、不開關機。')
    api_call('ironic','baremetal','node','delete',p['nodeUuid'],write=True)
    try:absent=node_record_absent(p)
    except (ApiFailure,CliFailure,RuntimeError):absent=False
    if not absent:
        global _LAST_STEP
        _LAST_STEP=None
        raise CliFailure('ironic',('baremetal','node','delete'),True,outcome='unknown')
    event('Ironic 節點紀錄已刪除，讀回確認不存在。','success')

def decommission(p,enrollment_allowed=False):
    """Stage 9: detach the VIF, delete the node's Neutron ports, return to manageable/off,
    then delete the Ironic record. Power is never changed here; recycle shut the host down.
    A never-managed enrollment record (discovery only) has no network and goes straight to delete."""
    global _LAST_STEP
    n=read_node(p)
    if enrollment_allowed and n['provision_state'] in ('enroll','manage failed'):
        require(n['reservation'] is None and n['target_provision_state'] is None and n['target_power_state'] is None
                and n['allocation_uuid'] is None and n['instance_uuid'] in (None,''),'NODE_BUSY_OR_MAINTENANCE')
        delete_node_record(p)
        return {'deletedPorts':[],'leftoverPorts':[],'decommissioned':True,'deleted':True}
    idle(n,p,'direct')
    require(n['provision_state'] in ('available','manageable') and n['power_state']=='power off'
            and n['target_provision_state'] is None,'DECOMMISSION_REQUIRES_IDLE_OFF')
    physical=api_call('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
    require(len(physical)==1 and physical[0]['Address']==p['mac'],'PHYSICAL_PORT_SET_CHANGED')
    attached=vifs(p);require(len(attached)<=1,'UNEXPECTED_VIFS')
    fixed=[]
    if attached:
        vif=str(uuid.UUID(attached[0]['ID']))
        port=api_call('neutron','port','show',vif,'-f','json',missing=True)
        if port is not None:owned_fixed_port(p,port);fixed.append(vif)
        event('解除此節點已核對的 VIF 參照。')
        api_call('ironic','baremetal','node','vif','detach',p['nodeUuid'],vif,write=True)
        require(vifs(p)==[],'DECOMMISSION_VIF_DETACH_NOT_CONFIRMED')
    # An earlier unattached port holding this node's fixed IP is removed as well.
    for port in api_call('neutron','port','list','--fixed-ip','ip-address='+p['ip'],'-f','json'):
        if port['ID'] in fixed:continue
        owned_fixed_port(p,port);fixed.append(port['ID'])
    deleted=[]
    for port_id in fixed:
        event('刪除固定 IP '+p['ip']+' 的 Neutron port '+port_id+'。')
        delete_port_confirmed(port_id);deleted.append(port_id)
    # Ports Ironic created for this node (cleaning/provisioning) that it never removed.
    leftover=[]
    for port in api_call('neutron','port','list','--device-id',p['nodeUuid'],'-f','json'):
        if port['ID'] in deleted:continue
        require(port.get('device_id')==p['nodeUuid'] and port.get('binding_host_id') in ('',None)
                and port.get('binding_vnic_type')=='baremetal','ORPHAN_PORT_STILL_BOUND')
        event('刪除 Ironic 留下的未綁定 port '+port['ID']+'（device_id 為此節點）。')
        try:delete_port_confirmed(port['ID']);deleted.append(port['ID'])
        except CliFailure as error:
            if error.outcome!='rejected':raise
            _LAST_STEP=None
            leftover.append(port['ID'])
            event('權限不足，無法刪除 port '+port['ID']+'；請由管理員刪除。','warning')
    n=read_node(p)
    if n['provision_state']=='available':
        api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
    n=read_node(p)
    require(n['provision_state']=='manageable' and n['power_state']=='power off' and n['target_provision_state'] is None
            and vifs(p)==[],'DECOMMISSION_NOT_CONFIRMED')
    event('已 manageable／關機，VIF 已解除'+('；仍有 '+str(len(leftover))+' 個 port 待管理員刪除' if leftover else '，Neutron port 已刪除')+'。',
          'success' if not leftover else 'warning')
    delete_node_record(p)
    return {'deletedPorts':deleted,'leftoverPorts':leftover,'decommissioned':True,'deleted':True}

def offline_reserved_port(port):
    return re.fullmatch(r'reserved: former .+ force-removed \d{4}-\d{2}-\d{2} job [a-f0-9-]{36}',
                        port.get('description') or '') is not None

def offline_removal_node(p, node):
    require(node.get('uuid')==p['nodeUuid'] and node.get('name')==p['nodeName'],'NODE_IDENTITY_CHANGED')
    return {key:node.get(key) for key in ('uuid','name','provision_state','power_state','fault','maintenance')} | {
        'maintenance_reason':sanitized_error(node.get('maintenance_reason')),
    }

def offline_evidence(node):
    return node.get('fault')=='power failure' or ('power_state' in node and node['power_state'] is None)

def offline_removal_guards(node):
    require(not node.get('reservation'),'NODE_LOCKED')
    require(not (node.get('instance_uuid') or node.get('allocation_uuid')),'NODE_HAS_INSTANCE')
    require(node.get('console_enabled') is False and node.get('protected') is False,
            'OLD_NODE_CONSOLE_OR_PROTECTION_ACTIVE')
    require(offline_evidence(node),'OFFLINE_EVIDENCE_MISSING')

def offline_port_id(port):
    value=port.get('id')
    try: valid=isinstance(value,str) and str(uuid.UUID(value))==value
    except ValueError: valid=False
    require(valid,'VIF_IDENTITY_CHANGED')
    return value

def offline_orphan_port(p, port):
    require(port.get('device_id')==p['nodeUuid'] and port.get('binding_host_id') in ('',None,p['nodeUuid'])
            and port.get('binding_vnic_type')=='baremetal' and not offline_reserved_port(port),
            'ORPHAN_PORT_STILL_BOUND')

def offline_owned_fixed_port(p, port, port_id, retry_port):
    require(offline_port_id(port)==port_id,'VIF_IDENTITY_CHANGED')
    description=port.get('description') if offline_reserved_port(port) else None
    accepted=None
    if description and retry_port and retry_port['id']==port_id and description in (
            offline_removal_description(p,retry_port['jobId'],retry_port['jobDate']),retry_port.get('priorDescription')):
        accepted=description
    owned_fixed_port(p,port,reservation_description=accepted)
    return description

def offline_removal_snapshot(p, retry_port=None):
    api=api_required()
    node=api.get_node(p['nodeUuid'])
    evidence={'node':offline_removal_node(p,node)}
    try:
        offline_removal_guards(node)
        require(type(node.get('maintenance')) is bool,'OFFLINE_STATE_UNAVAILABLE')
        physical=list(api.ports(node_id=p['nodeUuid'],details=True))
        require(len(physical)==1 and (physical[0].get('address') or '').lower()==p['mac'].lower(),
                'PHYSICAL_PORT_SET_CHANGED')
        evidence['physicalPortId']=offline_port_id(physical[0])
        attached=vifs(p)
        require(len(attached)<=1,'UNEXPECTED_VIFS')
        vif=offline_port_id({'id':attached[0]['ID']}) if attached else None
        evidence['vifId']=vif
        fixed=api.network_ports(network_id=p['network'],fixed_ips=['ip_address='+p['ip']])
        require(len(fixed)<=1,'IP_OR_MAC_CONFLICT')
        if vif:
            port=api.get_port(vif,missing=True)
            require(port is not None,'DANGLING_VIF_REQUIRES_OPERATOR_REPAIR')
            require(offline_port_id(port)==vif,'VIF_IDENTITY_CHANGED')
            require(not fixed or offline_port_id(fixed[0])==vif,'IP_OR_MAC_CONFLICT')
        else:
            target_id=offline_port_id(fixed[0]) if fixed else None
            port=api.get_port(target_id,missing=True) if target_id else None
            require(not target_id or (port is not None and offline_port_id(port)==target_id),'VIF_IDENTITY_CHANGED')
        fixed_id=None
        if port is not None:
            fixed_id=offline_port_id(port)
            reservation=offline_owned_fixed_port(p,port,fixed_id,retry_port)
        evidence['fixedIpPort']=None if not fixed_id else {'id':fixed_id,'ip':p['ip'],
            'revision':port.get('revision_number'),'mac':port.get('mac_address'),
            'deviceId':port.get('device_id'),'bindingHostId':port.get('binding_host_id')}
        if fixed_id and reservation is not None:
            evidence['fixedIpPort']['reservationDescription']=reservation
        orphan=[]
        for port in api.network_ports(device_id=p['nodeUuid']):
            port_id=offline_port_id(port)
            if port_id!=fixed_id:
                full=api.get_port(port_id)
                require(offline_port_id(full)==port_id,'VIF_IDENTITY_CHANGED')
                offline_orphan_port(p,full)
                orphan.append(port_id)
        evidence['orphanPortIds']=sorted(orphan)
        return {'available':True,'reason':None,'evidence':evidence}
    except (ApiFailure,CliFailure):
        raise
    except RuntimeError as error:
        return {'available':False,'reason':str(error),'evidence':evidence}

def offline_removal_digest(snapshot):
    return hashlib.sha256(json.dumps(snapshot,sort_keys=True,separators=(',',':')).encode()).hexdigest()

def offline_removal_description(p, job, date):
    return 'reserved: former %s force-removed %s job %s'%(p['nodeName'],date,job)

def offline_maintenance_reason(job):
    return 'AIDC Demo offline force-remove job '+job

def offline_fixed_readback_matches(p, current):
    return bool(current and current.get('network_id')==p['network'] and current.get('project_id')==p['project']
        and current.get('fixed_ips')==[{'subnet_id':p['subnet'],'ip_address':p['ip']}]
        and current.get('binding_vnic_type')=='baremetal'
        and current.get('binding_host_id') in ('',None,p['nodeUuid'])
        and current.get('device_id') in ('',None,p['nodeUuid']))

def offline_removal_readback(p, snapshot, release_ip, job, date, leftovers, maintenance_applied=False):
    api=api_required()
    differences=[]
    node=api.find_node(p['nodeUuid'],ignore_missing=True)
    offline_eligible=None
    original_vif=snapshot['vifId']
    effects={'maintenanceSetByJob':maintenance_applied,
             'maintenanceActive':None,'vifDetached':None,'fixedPort':None,'leftoverPorts':[]}
    if node is not None:
        offline_removal_node(p,node)
        if offline_evidence(node):
            offline_eligible=True
        elif isinstance(node.get('power_state'),str) and node['power_state']:
            offline_eligible=False
        effects['maintenanceActive']=node.get('maintenance')
        effects['maintenanceSetByJob'] |= (snapshot['node']['maintenance'] is False and
                                           node.get('maintenance_reason')==offline_maintenance_reason(job))
        if original_vif:
            effects['vifDetached']={'ID':original_vif} not in vifs(p)
    if node is not None or not node_record_absent(p):
        differences.append({'code':'NODE_DELETE_NOT_CONFIRMED','id':p['nodeUuid']})
    fixed=snapshot['fixedIpPort']
    if fixed:
        current=api.get_port(fixed['id'],missing=True)
        mark=offline_removal_description(p,job,date)
        owned=bool(current and current.get('id')==fixed['id'] and offline_fixed_readback_matches(p,current))
        description=current.get('description') if current else None
        reserved=owned and description is not None and description in (mark,fixed.get('reservationDescription'))
        status=('released' if release_ip else 'missing') if current is None else (
            'reserved' if reserved else 'present' if owned else 'mismatch')
        effects['fixedPort']={'id':fixed['id'],'status':status}
        if reserved:
            effects['fixedPort']['description']=description
        if release_ip and current is not None:
            differences.append({'code':'PORT_DELETE_NOT_CONFIRMED','id':fixed['id']})
        if not release_ip and (not owned or description!=mark):
            differences.append({'code':'PORT_RESERVATION_NOT_CONFIRMED','id':fixed['id']})
    remaining=[]
    deleted_ports=[fixed['id']] if fixed and release_ip else []
    for port_id in snapshot['orphanPortIds']:
        row=api.get_port(port_id,missing=True)
        if row is None:
            deleted_ports.append(port_id)
            continue
        try:
            offline_orphan_port(p,row)
            effects['leftoverPorts'].append(port_id)
            if port_id in leftovers:
                remaining.append(port_id)
                continue
        except RuntimeError:
            pass
        differences.append({'code':'ORPHAN_PORT_NOT_CONFIRMED','id':port_id})
    return {'forced':True,'releaseIp':release_ip,'deleted':not differences,'leftoverPorts':remaining,
            'deletedPorts':deleted_ports,'reservedPort':{'id':fixed['id'],'ip':fixed['ip']} if fixed and not release_ip else None,
            'differences':differences,'nodePresent':node is not None,'offlineEligible':offline_eligible,
            'partialEffects':effects}

def offline_removal_receipt(directory,name,binding):
    path=directory/name
    require(not (directory.parent.is_symlink() or directory.is_symlink() or path.is_symlink()),'INVALID_RECEIPT_ROOT')
    if path.exists():
        saved=json.loads(path.read_text(encoding='utf-8'))
        require(all(saved.get(key)==value for key,value in binding.items()),'OFFLINE_RECEIPT_MISMATCH')
        return saved
    return None

def offline_write(label, submit, *, check=None):
    global WRITES,SEQ
    SEQ+=1
    save(BATCH/('%02d-intent.json'%SEQ),{'at':now(),'operation':label,'automatic_retry':False})
    if check is not None:
        check()
    try:
        result=submit()
    except ApiFailure as error:
        if error.outcome!='rejected':
            WRITES=True
        raise
    except Exception:
        WRITES=True  # No response classification proves this submission did not apply.
        raise
    WRITES=True
    return result

def offline_removal(p, action, request):
    global BATCH
    retry_port=request.get('retryPort')
    if action=='force-remove-preview':
        view=offline_removal_snapshot(p,retry_port)
        return {'ok':True,'writesStarted':False,'offlineRemoval':view,
                'snapshotDigest':offline_removal_digest(view['evidence']) if view['available'] else None}
    snapshot=request['offlineSnapshot']
    require(snapshot['node']['uuid']==p['nodeUuid'] and snapshot['node']['name']==p['nodeName']
            and offline_removal_digest(snapshot)==request['snapshotDigest'],'LIVE_STATE_DRIFTED')
    job=str(uuid.UUID(request['jobId']))
    date=request['jobDate']
    require(datetime.strptime(date,'%Y-%m-%d').strftime('%Y-%m-%d')==date,'OFFLINE_REQUEST_INVALID')
    release_ip=request['releaseIp']
    require(type(release_ip) is bool,'OFFLINE_REQUEST_INVALID')
    root=receipt_root()
    directory=root/('demo-force-remove-'+job)
    binding={'nodeUuid':p['nodeUuid'],'jobId':job,'snapshotDigest':request['snapshotDigest'],'releaseIp':release_ip}
    if action=='force-remove-reconcile':
        saved=offline_removal_receipt(directory,'network-outcome.json',binding)
        maintenance=offline_removal_receipt(directory,'maintenance-applied.json',binding)
        result=offline_removal_readback(p,snapshot,release_ip,job,date,
                                        saved['leftoverPorts'] if saved else [],maintenance is not None)
        return {'ok':True,'writesStarted':False,'result':result}
    require(request.get('authorized') is True and request.get('exclusiveWindow') is True,'AUTHORIZATION_REQUIRED')
    current=offline_removal_snapshot(p,retry_port)
    require(current['available'] and offline_removal_digest(current['evidence'])==request['snapshotDigest'],
            'LIVE_STATE_DRIFTED')
    require(not root.is_symlink(),'INVALID_RECEIPT_ROOT')
    root.mkdir(parents=True,mode=0o700,exist_ok=True)
    directory.mkdir(mode=0o700)
    BATCH=directory
    save(BATCH/'intent.json',{**binding,'action':action,'offlineSnapshot':snapshot,'retryOf':request.get('retryOf'),'automatic_retry':False})
    api=api_required()
    node_id=p['nodeUuid']
    if snapshot['node']['maintenance'] is False:
        reason=offline_maintenance_reason(job)
        event('設定 Ironic maintenance 並記錄退出工作 ID。')
        offline_write('set-maintenance',lambda:api.set_node_maintenance(node_id,reason))
        maintained=api.get_node(node_id)
        require(maintained.get('maintenance') is True and maintained.get('maintenance_reason')==reason,
                'OFFLINE_MAINTENANCE_NOT_CONFIRMED')
        offline_removal_node(p,maintained)
        save(BATCH/'maintenance-applied.json',binding)
        offline_removal_guards(maintained)
    else:
        event('Ironic 已在 maintenance，保留原原因。')
    vif=snapshot['vifId']
    if vif:
        require(vifs(p)==[{'ID':vif}],'LIVE_STATE_DRIFTED')
        port=api.get_port(vif)
        offline_owned_fixed_port(p,port,vif,retry_port)
        event('解除已核對的 VIF '+vif+'。')
        offline_write('detach-vif',lambda:api.detach_vif_from_node(node_id,vif))
    require(not vifs(p),'OFFLINE_VIF_DETACH_NOT_CONFIRMED')
    fixed=snapshot['fixedIpPort']
    if fixed:
        port_id=fixed['id']
        port=api.get_port(port_id)
        offline_owned_fixed_port(p,port,port_id,retry_port)
        if release_ip:
            event('刪除固定 IP '+fixed['ip']+' 的 Neutron port '+port_id+'。')
            offline_write('release-fixed-port',lambda:api.delete_network_port(port_id))
        else:
            event('保留固定 IP '+fixed['ip']+' 並更新 Neutron port 說明。')
            description=offline_removal_description(p,job,date)
            offline_write('reserve-fixed-port',lambda:api.update_network_port_description(port_id,description))
    else:
        event('目前無固定 IP port 需要處理。')
    leftovers=[]
    for port_id in snapshot['orphanPortIds']:
        port=api.get_port(port_id)
        require(offline_port_id(port)==port_id,'VIF_IDENTITY_CHANGED')
        offline_orphan_port(p,port)
        event('刪除已核對的 Ironic 遺留 port '+port_id+'。')
        try:
            offline_write('delete-orphan-port',lambda:api.delete_network_port(port_id))
        except ApiFailure as error:
            if error.outcome!='rejected' or (error.status not in (401,403) and error.kind!='forbidden'):
                raise
            leftovers.append(port_id)
            event('權限不足，保留遺留 port '+port_id+' 供管理員核對。','warning')
    save(BATCH/'network-outcome.json',{**binding,'leftoverPorts':leftovers})
    require(not vifs(p),'OFFLINE_VIF_DETACH_NOT_CONFIRMED')
    event('最後核對節點後刪除 Ironic 登錄紀錄。')
    def final_check():
        # Like stage 9, an external Ironic writer can still race this last read.
        # If console is opened in that window, Ironic itself can call stop_console.
        final=api.get_node(node_id)
        offline_removal_node(p,final)
        offline_removal_guards(final)
        require(final.get('maintenance') is True,'OFFLINE_MAINTENANCE_NOT_CONFIRMED')
    offline_write('delete-node',lambda:api.delete_node(node_id,ignore_missing=False),check=final_check)
    event('讀回驗證 Ironic 節點和 Neutron port。')
    result=offline_removal_readback(p,snapshot,release_ip,job,date,leftovers,snapshot['node']['maintenance'] is False)
    if result['differences']:
        return {'ok':False,'reason':'OFFLINE_READBACK_MISMATCH','writesStarted':True,
                'jobStatus':'unknown','automatic_retry':False,'result':result}
    save(BATCH/'completed.json',result)
    event('Ironic 節點已刪除，Neutron port 狀態符合計畫。','success')
    return {'ok':True,'writesStarted':True,'jobStatus':'completed','result':result}

def erase_evidence_ok(row,transports):
    """Per-method proof that one disk was erased and left empty.

    The method must fit the disk transport: SATA uses ATA Sanitize (SD0 and
    last_success), NVMe uses Format (integer exit code 0). Anything else fails.
    """
    if not isinstance(row,dict):return False
    evidence=row.get('evidence')
    if (row.get('status')!='completed' or not isinstance(evidence,dict)
            or evidence.get('partition_check')!='empty' or evidence.get('signature_check')!='empty'):
        return False
    method=row.get('method');transport=transports.get(row.get('wwn'))
    if transport=='sata' and method=='ata_sanitize_block_erase':
        return evidence.get('status')=='SD0' and evidence.get('last_success') is True
    if transport=='nvme' and method=='nvme_format_user_data_erase':
        code=evidence.get('command_exit')
        return type(code) is int and code==0
    return False

def recycle_evidence(p,source_job):
    """Read-only proof lookup for an old recycle that stopped AFTER verified erase.

    No caller-supplied paths, no log-text inference, no fallback to another run.
    Old observations may be stale; continuation collects a NEW inspection.
    """
    source=str(uuid.UUID(source_job));require(source==source_job,'RECYCLE_SOURCE_INVALID')
    runs=receipt_root()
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
    steps=load(paths[0]);require(isinstance(steps,list),'RECYCLE_ERASE_STEPS_CHANGED')
    # clean() prepends IPA's agent RAID delete_configuration on agent-RAID nodes
    # (2026-11-02). Accept exactly that bare step first; the proof still hashes all steps.
    core=steps[1:] if len(steps)==3 and steps[0]=={'interface':'raid','step':'delete_configuration'} else steps
    require(len(core)==2,'RECYCLE_ERASE_STEPS_CHANGED')
    erase,inspect=core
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
    transports={d['wwn']:d.get('transport') for d in p['disks']}
    require({r.get('wwn') for r in report['results']}=={d['wwn'] for d in p['disks']}
            and all(erase_evidence_ok(r,transports) for r in report['results']),'RECYCLE_ERASE_NOT_COMPLETE')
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
    root=receipt_root()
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

def hold_json(value):
    return json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True)


def hold_sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def hold_snapshot_matches(p, expected):
    current=snapshot(p)
    require(isinstance(expected,dict) and
            {k:v for k,v in current.items() if k!='checkedAt'}==
            {k:v for k,v in expected.items() if k!='checkedAt'},'LIVE_STATE_DRIFTED')
    return current


def hold_vifs(p):
    return [v['ID'] for v in vifs(p)]


def hold_idle(n, *, adopt_failed=False):
    require(not any(n.get(k) for k in ('maintenance','reservation','target_power_state'))
            and (not n.get('target_provision_state') or
                 (adopt_failed and n['provision_state']=='adopt failed' and n['target_provision_state']=='active')),
            'CUSTOMER_HOLD_NODE_BUSY')


def hold_capture(p, expected):
    current=hold_snapshot_matches(p,expected)
    n=read_node(p); hold_idle(n)
    vif_ids=hold_vifs(p)
    info=n.get('instance_info')
    require(n['provision_state']=='active' and n['deploy_interface']=='direct'
            and isinstance(n.get('disable_power_off'),bool) and n.get('boot_interface')
            and n['power_state'] in ('power on','power off')
            and len(vif_ids)==1 and isinstance(vif_ids[0],str) and vif_ids[0]
            and isinstance(info,dict) and any(k!='configdrive' for k in info)
            and hashlib.sha256(json.dumps(info,sort_keys=True).encode()).hexdigest()==current['node']['instanceInfoHash']
            and vif_ids==[v['ID'] for v in current['vifs']],'CUSTOMER_HOLD_CAPTURE_INVALID')
    backup={k:n.get(k) for k in ('instance_uuid','disable_power_off','deploy_interface','boot_interface',
                                'power_state','provision_state','target_raid_config')}
    config=info.get('configdrive')
    backup.update(node_uuid=p['nodeUuid'],vif_id=vif_ids[0],saved_at=now(),
                  instance_info={k:v for k,v in info.items() if k!='configdrive'},
                  configdrive_sha256=(hold_sha(config if isinstance(config,str) else hold_json(config))
                                      if 'configdrive' in info else None))
    payload=hold_json(backup)
    return {'ok':True,'writesStarted':False,'backup':{'payload':payload,'sha256':hold_sha(payload)}}


@contextmanager
def hold_worker_lock(p):
    # A worker may survive the Node process. Never reconcile or advance its
    # ledger from a second worker while it still owns this node.
    node=str(uuid.UUID(p['nodeUuid']))
    directory=receipt_root()
    directory.mkdir(parents=True,exist_ok=True,mode=0o700)
    fd=os.open(directory/('.customer-hold-'+node+'.lock'),os.O_CREAT|os.O_RDWR|getattr(os,'O_NOFOLLOW',0),0o600)
    try:
        try:
            if os.name=='nt':
                import msvcrt
                msvcrt.locking(fd,msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError:
            raise CliFailure('ironic',('baremetal','node'),True,outcome='unknown') from None
        yield
    finally:
        os.close(fd)


def hold_workflow(p, request, *, composite=False):
    global WRITES,_LAST_STEP
    action=request['action']; job=str(uuid.UUID(request['jobId']))
    require(request.get('authorized') is True and request.get('exclusiveWindow') is True,'AUTHORIZATION_REQUIRED')
    sealed=request.get('holdBackup') or {}
    payload=sealed.get('payload')
    require(isinstance(payload,str) and hold_sha(payload)==sealed.get('sha256'),'CUSTOMER_HOLD_BACKUP_INVALID')
    backup=json.loads(payload)
    original=backup.get('instance_info')
    require(backup.get('node_uuid')==p['nodeUuid'] and backup.get('provision_state')=='active'
            and backup.get('deploy_interface')=='direct' and isinstance(backup.get('disable_power_off'),bool)
            and backup.get('boot_interface') and backup.get('vif_id')
            and isinstance(original,dict) and original and 'configdrive' not in original,'CUSTOMER_HOLD_BACKUP_INVALID')
    digest=sealed['sha256']
    retry_id=request.get('retryOf')
    retry=False
    with (nullcontext() if composite else hold_worker_lock(p)):
        recorded=_ENGINE.get_job_request(job)
        if action=='hold_restore' or request.get('holdResume'):
            # The start receipt independently binds this node's latest generation
            # to the backup hash before any of its Ironic writes.
            latest=_ENGINE._conn.execute(
                """SELECT job_id FROM job_runs WHERE node_uuid=? AND
                   (action='hold_start' OR (action='burnin' AND json_extract(request_json,'$.origin')='active'))
                   ORDER BY rowid DESC LIMIT 1""",
                (p['nodeUuid'],)).fetchone()
            generation=latest['job_id'] if latest else None
            source=_ENGINE.get_job_request(generation) if generation else None
            require(source and source.get('holdDigest')==digest and
                    request.get('holdId',generation)==generation and
                    (action!='hold_start' or job==generation),'CUSTOMER_HOLD_BACKUP_GENERATION_MISMATCH')
        else:
            generation=job
            require(request.get('holdId',job)==job,'CUSTOMER_HOLD_BACKUP_GENERATION_MISMATCH')
        if request.get('holdResume') or composite:
            ledger_action=('burnin' if action=='hold_start' else 'burnin_finish') if composite else action
            require(recorded and recorded.get('holdDigest')==digest and recorded.get('action')==ledger_action
                    and recorded.get('holdId',generation)==generation,
                    'CUSTOMER_HOLD_RESUME_INVALID')
            previous={step['name']:step for step in _ENGINE.resume(job) if step['name'].startswith('hold-')}
            if any(step.get('outcome') in ('unknown','timeout') for step in previous.values()):
                raise CliFailure('ironic',('baremetal','node'),True,outcome='unknown')
            WRITES=WRITES or any(step.get('writesStarted') for step in previous.values())
        else:
            require(recorded is None,'CUSTOMER_HOLD_JOB_ALREADY_SUBMITTED')
            previous={}
            # Only the digest and the authorized intent are retained in the worker ledger.
            _ENGINE.record_job_request(job,{**{k:v for k,v in request.items() if k!='holdBackup'},
                                            'holdId':generation,'holdDigest':digest})
        if action=='hold_restore' and isinstance(retry_id,str) and retry_id!=job:
            source=_ENGINE.get_job_request(retry_id) or {}
            retry=(source.get('action')==('burnin_finish' if composite else 'hold_restore') and source.get('holdDigest')==digest
                   and source.get('holdId',generation)==generation
                   and source.get('profile',{}).get('nodeUuid')==p['nodeUuid'])
        def read(allow_detached_vif=False):
            n=read_node(p)
            now_vifs=hold_vifs(p)
            require(now_vifs==[backup['vif_id']] or (allow_detached_vif and now_vifs==[]),'CUSTOMER_HOLD_VIF_CHANGED')
            require(n.get('deploy_interface')==backup['deploy_interface'] and n.get('boot_interface')==backup['boot_interface'],
                    'CUSTOMER_HOLD_INTERFACE_CHANGED')
            return n
        def info_matches(n):
            info=n.get('instance_info') or {}
            return hold_json({k:v for k,v in info.items() if k!='configdrive'})==hold_json(original)
        def source_matches(n):
            info=n.get('instance_info') or {}; config=info.get('configdrive')
            config_hash=hold_sha(config if isinstance(config,str) else hold_json(config)) if 'configdrive' in info else None
            return (n['provision_state']=='active' and n.get('instance_uuid')==backup.get('instance_uuid')
                    and config_hash==backup.get('configdrive_sha256') and info_matches(n))
        def ready_node(n):
            return (n['provision_state']=='available' and n['power_state']=='power off' and
                    n.get('automated_clean') is False and n.get('disable_power_off') is False and
                    not any(n.get(k) for k in ('instance_info','instance_uuid','allocation_uuid')))
        def step(name, submit, matches, *, deadline=300, terminal_failure=None, skip=False, allow_detached_vif=False):
            global WRITES,_LAST_STEP
            if previous.get(name,{}).get('outcome')=='done':return
            if skip and name not in previous and matches(read(allow_detached_vif=allow_detached_vif)):return
            event('跑測原系統處理：'+name)
            def send():
                global WRITES
                WRITES=True
                submit()
                return {'accepted':True}
            def observe():
                n=read(allow_detached_vif=allow_detached_vif)
                return {'matched':bool(matches(n)), 'failed':bool(terminal_failure and terminal_failure(n)),
                        'state':n['provision_state'],'power':n['power_state']}
            _LAST_STEP=_ENGINE.step(job,name,intent={'operation':name,'node_uuid':p['nodeUuid'],'hold_digest':digest},
                submit=send,read=observe,done=lambda observed: True if observed['matched'] else
                'failed:CUSTOMER_HOLD_STEP_FAILED' if observed['failed'] else False,deadline_s=deadline,poll_s=5)
            if _LAST_STEP.get('outcome')!='done':
                failure=CliFailure('ironic',('baremetal','node'),True,outcome=_LAST_STEP.get('outcome','unknown'))
                if name=='hold-adopt' and _LAST_STEP.get('observed',{}).get('state')=='adopt failed':
                    failure.args=('CUSTOMER_HOLD_ADOPT_FAILED',)
                raise failure
        def patch(values):
            api_required().patch_node(p['nodeUuid'],[{'op':'add','path':'/'+key,'value':value} for key,value in values.items()])
        def provision(target):
            api_required().set_node_provision_state(p['nodeUuid'],target)
        def power(target, timeout=None):
            api_required().set_node_power_state(p['nodeUuid'],target,timeout=timeout)
        def settled(n):
            return not any(n.get(k) for k in ('maintenance','reservation','target_provision_state','target_power_state'))
        def at_state(state):
            return lambda n: settled(n) and n['provision_state']==state
        def provision_failed(n):
            return n['provision_state'] in ('adopt failed','deploy failed','manage failed','error')
        def power_off(n):
            return settled(n) and n['power_state']=='power off'
        def verify_reattachable_vif():
            if _API is not None:
                port=_API.get_port(backup['vif_id'],missing=True)
                require(port is not None and p.get('network') and port.get('network_id')==p.get('network')
                    and port.get('project_id')==p.get('project')
                    and port.get('fixed_ips')==[{'subnet_id':p.get('subnet'),'ip_address':p.get('ip')}]
                    and port.get('device_id') in ('',None,p['nodeUuid'])
                    and port.get('binding_host_id') in ('',None,p['nodeUuid']),'CUSTOMER_HOLD_VIF_CHANGED')
                physical=list(_API.ports(node=p['nodeUuid'],details=True))
                require(len(physical)==1 and str(physical[0].get('address','')).lower()==str(p.get('mac','')).lower(),'CUSTOMER_HOLD_VIF_CHANGED')
                return physical[0].get('id') or physical[0].get('uuid')
            ports=api_call('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
            require(len(ports)==1 and str(ports[0].get('Address','')).lower()==str(p.get('mac','')).lower(),'CUSTOMER_HOLD_VIF_CHANGED')
            return ports[0]['UUID']
        def ensure_vif_attached():
            if 'hold-reattach-vif' not in previous and hold_vifs(p)==[]:
                verify_reattachable_vif()
            def reattach_vif():
                n=read(allow_detached_vif=True);hold_idle(n)
                require(ready_node(n),'CUSTOMER_HOLD_UNDEPLOY_NOT_READY')
                now=hold_vifs(p)
                if now==[backup['vif_id']]:return
                require(not now,'CUSTOMER_HOLD_VIF_CHANGED')
                port_id=verify_reattachable_vif()
                if _API is not None:
                    _API.attach_vif_to_node(p['nodeUuid'],backup['vif_id'],port_id=port_id)
                else:
                    api_call('ironic','baremetal','node','vif','attach',p['nodeUuid'],backup['vif_id'],'--port-uuid',port_id,write=True)
            step('hold-reattach-vif',reattach_vif,lambda n: at_state('available')(n) and hold_vifs(p)==[backup['vif_id']],
                 skip=True,allow_detached_vif=True)

        if not previous:
            hold_snapshot_matches(p,request.get('expected'))
            n=read(allow_detached_vif=(action=='hold_restore' and composite and not retry))
            hold_idle(n,adopt_failed=action=='hold_restore' and retry)
            if action=='hold_start':
                require(source_matches(n) and n['power_state']==backup['power_state']
                        and n['disable_power_off']==backup['disable_power_off'],'CUSTOMER_HOLD_SOURCE_CHANGED')
            else:
                state=n['provision_state']
                active_interrupted=(composite and not retry and source_matches(n)
                                    and n['power_state'] in ('power on','power off')
                                    and n.get('automated_clean') is False
                                    and hold_vifs(p)==[backup['vif_id']])
                require(active_interrupted or (n['power_state']=='power off' and n.get('automated_clean') is False
                        and (ready_node(n) or (retry and state in ('manageable','adopt failed')
                            and (info_matches(n) or (state=='manageable' and not n.get('instance_info')))))),
                        'CUSTOMER_HOLD_RESTORE_NOT_ELIGIBLE')

        if action=='hold_start':
            def check_active():
                n=read();hold_idle(n)
                require(source_matches(n),'CUSTOMER_HOLD_SOURCE_CHANGED')
                return n
            policy={'automated_clean':False,'disable_power_off':False}
            def clean_policy():
                check_active();patch(policy)
            step('hold-disable-cleaning',clean_policy,lambda n: all(n.get(k) is v for k,v in policy.items()),skip=True)
            def soft_off():
                check_active();power('soft power off',300)
            try:
                initial_error=(request.get('expected') or {}).get('node',{}).get('last_error')
                step('hold-soft-power-off',soft_off,power_off,deadline=360,skip=True,
                     terminal_failure=lambda n: settled(n) and n['power_state']=='power on'
                     and bool(n.get('last_error')) and sanitized_error(n['last_error'])!=initial_error)
            except CliFailure as error:
                if request.get('forceOffFallback') is not True or error.outcome not in ('failed','rejected'):raise
                _LAST_STEP=None
                def hard_off():
                    n=check_active()
                    require(n['power_state']=='power on','GRACEFUL_SHUTDOWN_NOT_CONFIRMED')
                    power('power off')
                step('hold-hard-power-off',hard_off,power_off,skip=True)
            def undeploy():
                n=check_active()
                require(power_off(n) and all(n.get(k) is v for k,v in policy.items()),'CUSTOMER_HOLD_UNDEPLOY_NOT_READY')
                provision('deleted')
            step('hold-undeploy',undeploy,at_state('available'),deadline=1800,terminal_failure=provision_failed,allow_detached_vif=True)
            ensure_vif_attached()
            expected_state,expected_power,expected_policy,expected_info='available','power off',False,{}
        else:
            active_interrupted=(composite and not retry and not previous
                                and source_matches(read(allow_detached_vif=True)))
            if not active_interrupted:
                if 'hold-reattach-vif' in previous or (composite and not retry and not previous and hold_vifs(p)==[]):
                    ensure_vif_attached()
                def manage():
                    n=read();hold_idle(n)
                    require(ready_node(n),'CUSTOMER_HOLD_RESTORE_NOT_ELIGIBLE')
                    provision('manage')
                if 'hold-manage' in previous or (not (set(previous)-{'hold-reattach-vif'}) and read()['provision_state']=='available'):
                    step('hold-manage',manage,at_state('manageable'),terminal_failure=provision_failed)
                def restore_info():
                    n=read();hold_idle(n)
                    require(n['provision_state']=='manageable' and n['power_state']=='power off'
                            and n.get('automated_clean') is False and not n.get('instance_info'),
                            'CUSTOMER_HOLD_RESTORE_NOT_ELIGIBLE')
                    patch({'instance_info':original})
                step('hold-restore-instance-info',restore_info,info_matches,skip=True)
                def adopt():
                    n=read();hold_idle(n,adopt_failed=retry)
                    require(n['power_state']=='power off' and n.get('automated_clean') is False and n['provision_state'] in
                            (('manageable','adopt failed') if retry else ('manageable',)) and info_matches(n),
                            'CUSTOMER_HOLD_RESTORE_NOT_ELIGIBLE')
                    provision('adopt')
                step('hold-adopt',adopt,at_state('active'),deadline=1800,terminal_failure=provision_failed)
            def check_adopted():
                n=read()
                require(at_state('active')(n) and info_matches(n),'CUSTOMER_HOLD_ADOPT_READBACK')
                return n
            check_adopted()
            def restore_policy():
                check_adopted();patch({'disable_power_off':backup['disable_power_off']})
            step('hold-restore-power-policy',restore_policy,lambda n: n.get('disable_power_off') is backup['disable_power_off'],skip=True)
            power_after=request.get('powerOnAfter') is not False
            if power_after:
                def power_on():
                    require(check_adopted()['power_state']=='power off','CUSTOMER_HOLD_POWER_CHANGED')
                    power('power on')
                step('hold-power-on',power_on,lambda n: at_state('active')(n) and n['power_state']=='power on',skip=True)
            expected_state,expected_power='active','power on' if power_after else 'power off'
            expected_policy=backup['disable_power_off']
            if active_interrupted:
                live_node=read_node(p)
                require(source_matches(live_node),'CUSTOMER_HOLD_FINAL_DRIFT')
                expected_info=live_node.get('instance_info') or {}
            else:
                expected_info=original
        final=snapshot(p)
        n=final['node']
        require(n['uuid']==p['nodeUuid'] and n['name']==p['nodeName'] and settled(n) and not n.get('last_error')
                and n['provision_state']==expected_state and n['power_state']==expected_power
                and n['automated_clean'] is False and n['disable_power_off'] is expected_policy
                and n['deploy_interface']==backup['deploy_interface'] and n['boot_interface']==backup['boot_interface']
                and (action!='hold_start' or not (n.get('instance_uuid') or n.get('allocation_uuid')))
                and n['instanceInfoHash'] in ([hashlib.sha256(json.dumps(v,sort_keys=True).encode()).hexdigest() for v in ({},None)] if expected_info=={} else [hashlib.sha256(json.dumps(expected_info,sort_keys=True).encode()).hexdigest()])
                and [v['ID'] for v in final['vifs']]==[backup['vif_id']],'CUSTOMER_HOLD_FINAL_DRIFT')
        if not composite:
            _ENGINE.record_job_completed(job,action=action,node_uuid=p['nodeUuid'])
        return {'ok':True,'writesStarted':WRITES,'result':{'customerHold':digest,'snapshot':final}}


def enrolled_profile(p):
    legacy=p['nodeUuid']=='109ee51b-ae23-4b76-9e20-6adf6bbb8596' and p['nodeName']=='aidchela01'
    registered=not legacy and p.get('registeredNode') is True and str(uuid.UUID(p['nodeUuid']))==p['nodeUuid']
    discovery=registered and p.get('inventoryOnly') is True
    approved=registered and p.get('inventoryOnly') is False and approved_disks_valid(p)
    require(legacy or discovery or approved,'PILOT_ONLY')
    return registered,discovery,approved


def registered_identity(p):
    n=read_node(p)
    require((n['driver_info'].get('redfish_address') or '').rstrip('/')==p['bmcAddress'].rstrip('/')
            and n['driver_info'].get('redfish_system_id')==p['redfishSystemId'],'NEW_NODE_BMC_IDENTITY_CHANGED')
    physical=api_call('ironic','baremetal','port','list','--node',p['nodeUuid'],'--long','-f','json')
    require(len(physical)==1 and physical[0].get('Address','').lower()==p['mac'].lower(),'NEW_NODE_PHYSICAL_IDENTITY_CHANGED')


def main(request):
    global BATCH
    p=request['profile'];action=request['action']
    if action in ('openstack-endpoint-read','openstack-endpoint-preview','openstack-endpoint-apply','openstack-endpoint-restore'):
        from openstack_endpoint import handle
        return handle(request)
    if action in ('deploy-subnet-read','deploy-subnet-preview','deploy-subnet-update','deploy-subnet-delete','deploy-subnet-create-preview','deploy-subnet-create','deploy-subnet-subnet-delete','deploy-subnet-pin-preview','deploy-subnet-pin'):
        from deploy_subnet import handle
        return handle(api_required(), p, request, lambda changes,revision:
                      api_call('neutron','subnet','set-settings',request.get('subnetId') or p['subnet'],changes,revision,write=True))
    if action=='glance-candidates':
        api=api_required()
        image_id=request.get('imageId')
        if image_id is not None:
            require(isinstance(image_id,str) and str(uuid.UUID(image_id))==image_id.lower(),'INVALID_IMAGE_ID')
            images=[api.get_image(image_id)]
        else:
            images=api.list_images()
        return {'ok':True,'images':[approval_candidate(i) for i in images],'writesStarted':False}
    registered,discovery,approved=enrolled_profile(p)
    if action in ('force-remove-preview','force_remove','force-remove-reconcile'):
        require(registered or action=='force-remove-reconcile','NOT_REMOVABLE')
        return offline_removal(p,action,request)
    if discovery:
        require(action in ('snapshot','catalog','prepare','inspect','power','decommission','hold_capture','hold_start','hold_restore') and not request.get('refreshInventory') and not request.get('resumeNetworkOnly'),'NEW_NODE_INSPECTION_ONLY')
    if registered and action=='decommission' and request.get('retryOf') and request.get('authorized') is True \
            and _API is not None and _API.find_node(p['nodeUuid'],ignore_missing=True) is None:
        # Retry of a removal whose delete result was unknown: confirm absence, never delete again.
        require(node_record_absent(p),'NODE_DELETE_NOT_CONFIRMED')
        event('Ironic 節點紀錄已不存在；確認上次刪除已完成，沒有重送刪除。','success')
        return {'ok':True,'result':{'deleted':True,'decommissioned':True,'reconciled':True,'deletedPorts':[],'leftoverPorts':[]},
                'writesStarted':False,'outcome':'done','jobStatus':'completed','quarantine':False,'writeApplied':False,'automatic_retry':False}
    if approved:
        require(action!='configdrive-read','CONFIGDRIVE_BASELINE_NOT_AVAILABLE')
        require(action!='deployment-proof','DEPLOYMENT_PROOF_PILOT_ONLY')
        require(action!='deploy' or request.get('configDriveSelection') is not None,'CONFIGDRIVE_SELECTION_REQUIRED')
    if registered:
        registered_identity(p)
    if action=='hold_capture':return hold_capture(p,request.get('expected'))
    if action in ('hold_start','hold_restore'):return hold_workflow(p,request)
    if action=='snapshot':return {'ok':True,'snapshot':snapshot(p),'writesStarted':False}
    if action=='catalog':return {'ok':True,'catalog':catalog(p),'writesStarted':False}
    if action=='configdrive-read':return {'ok':True,'configDrive':read_configdrive(p),'writesStarted':False}
    if action=='deployment-proof':
        tools(p)
        return {'ok':True,'deploymentProof':deployment_proof(p,request.get('sourceJobId')),'writesStarted':False}
    if action=='recycle-evidence':
        tools(p)
        return {'ok':True,'recycleEvidence':recycle_evidence(p,request.get('sourceJobId')),'writesStarted':False}
    require(action in ('prepare','inspect','erase','ready','deploy','recycle','power','decommission'),'ACTION_NOT_ALLOWED')
    if _API is not None and (action in ('inspect','erase','recycle') or request.get('refreshInventory')
                            or (request.get('retryOf') and action in ('ready','deploy'))):
        require(_REPORT_SOURCE is not None,'REPORT_SOURCE_REQUIRED')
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
    root=receipt_root() if _API is not None else Path(request.get('receiptRoot') or getattr(_ENGINE,'runs_dir',None) or '/root/ironic-lifecycle/runs')
    require(not root.is_symlink(),'INVALID_RECEIPT_ROOT')
    root.mkdir(parents=True,mode=0o700,exist_ok=True)
    batch=root/('demo-'+datetime.now(timezone.utc).strftime('%Y%m%d')+'-'+job)
    batch.mkdir(mode=0o700,exist_ok=False)
    BATCH=batch
    retry_of=request.get('retryOf')
    if retry_of is not None:
        require(str(uuid.UUID(retry_of))==retry_of and retry_of!=job,'RETRY_SOURCE_INVALID')
    save(BATCH/'intent.json',{'action':action,'node_uuid':p['nodeUuid'],'job_id':job,'storageMode':storage_mode,
        'retry_of':retry_of,'operator_authorized':True,'no_retry':True,'storage_target':target,
        'resume_network_only':request.get('resumeNetworkOnly') is True,'refresh_inventory':request.get('refreshInventory') is True,
        'restore_available':request.get('restoreAvailable') is True,'power_target':request.get('powerTarget'),'force_off_fallback':request.get('forceOffFallback') is True,
        'recycle_source_job':request.get('recycleSourceJobId'),'recycle_receipt_digest':request.get('recycleReceiptDigest'),
        'configdrive_version':({k:request['configDriveSelection'].get(k) for k in ('id','sha256')} if isinstance(request.get('configDriveSelection'),dict) else None)})
    if request.get('configDriveSelection') is not None:
        require(action=='deploy','CONFIGDRIVE_ONLY_FOR_DEPLOY')
        p=bind_configdrive(p,request['configDriveSelection'])
    if action=='power':
        # Operator power control from the KVM tab: no IPA switch, clean or network change.
        require(request.get('configDriveSelection') is None and target is None,'POWER_REQUEST_INVALID')
        result=power_change(p,request.get('powerTarget'))
        result.update(snapshot=snapshot(p),receiptDirectory=str(BATCH))
        save(BATCH/'completed.json',{'action':action,'completed_at':now(),'node_uuid':p['nodeUuid'],
            'outcome':'done','writeApplied':WRITES,'automatic_retry':False})
        return {'ok':True,'result':result,'writesStarted':WRITES,'outcome':'done',
                'jobStatus':'completed','quarantine':False,'writeApplied':WRITES,'automatic_retry':False}
    if action=='decommission':
        # Pre-removal tidy-up: no IPA, clean or power change; a retry simply re-checks live state.
        require(request.get('configDriveSelection') is None and target is None and not request.get('refreshInventory')
                and not request.get('resumeNetworkOnly'),'DECOMMISSION_REQUEST_INVALID')
        result=decommission(p,enrollment_allowed=discovery)
        result.update(receiptDirectory=str(BATCH))   # the node no longer exists: no snapshot
        save(BATCH/'completed.json',{'action':action,'completed_at':now(),'node_uuid':p['nodeUuid'],
            'outcome':'done','writeApplied':WRITES,'automatic_retry':False})
        return {'ok':True,'result':result,'writesStarted':WRITES,'outcome':'done',
                'jobStatus':'completed','quarantine':False,'writeApplied':WRITES,'automatic_retry':False}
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
            api_call('ironic','baremetal','node','manage',p['nodeUuid'],'--wait','300',timeout=360,write=True)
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
    save(BATCH/'completed.json',{'action':action,'completed_at':now(),'node_uuid':p['nodeUuid'],
        'outcome':'done','writeApplied':WRITES,'automatic_retry':False})
    return {'ok':True,'result':result,'writesStarted':WRITES,'outcome':'done',
            'jobStatus':'completed','quarantine':False,'writeApplied':WRITES,'automatic_retry':False}


class BurninError(RuntimeError):
    def __init__(self,reason,outcome='unknown'):
        super().__init__(reason);self.outcome=outcome


def burnin_step(job,name,submit,read,done,deadline=300):
    global WRITES
    def send():
        global WRITES
        before=WRITES;WRITES=True
        try:
            submit()
            return {'accepted':True}
        except Exception as error:
            rejected=getattr(error,'outcome',None)=='rejected'
            if rejected:WRITES=before
            raise BurninError('BURNIN_WRITE_REJECTED' if rejected else 'BURNIN_WRITE_UNCERTAIN',
                              'rejected' if rejected else 'unknown') from None
    result=_ENGINE.step(job,'burnin-'+name,intent={'node_uuid':_PROFILE['nodeUuid'],'operation':name,'automatic_retry':False},
        submit=send,read=read,done=done,deadline_s=deadline,poll_s=8)
    WRITES=WRITES or result.get('writesStarted',False)
    if result.get('outcome')!='done':
        rejected=result.get('writeApplied') is False and result.get('outcome')=='failed'
        reason=('BURNIN_INTERFACE_POLICY_DENIED' if name=='configure' else 'BURNIN_STEP_REJECTED') if rejected else 'BURNIN_STEP_UNCERTAIN'
        raise BurninError(reason,'rejected' if rejected else 'unknown')
    return result


def burnin_network_prepare(request, previous):
    p=request['profile'];node=p['nodeUuid'];job=request['jobId']
    def read():
        n=read_node(p)
        hold_idle(n)
        require(n['power_state']=='power off' and n['deploy_interface']=='direct'
                and not any(n.get(k) for k in ('instance_info','instance_uuid','allocation_uuid','last_error')),
                'BURNIN_NODE_NOT_ELIGIBLE')
        return n
    def step(name,*args):
        return burnin_step(job,name,*args)
    if not previous:
        hold_snapshot_matches(p,request.get('expected'))
    if 'burnin-network-provide' not in previous:
        n=read()
        require(n['provision_state']=='manageable','BURNIN_NODE_NOT_ELIGIBLE')
        if n.get('automated_clean') is not False:
            step('network-clean-policy',lambda:_API.patch_node(node,[{'op':'add','path':'/automated_clean','value':False}]),
                 lambda:{'clean':read().get('automated_clean')},lambda n:n['clean'] is False)
        require(read()['automated_clean'] is False,'AUTOMATED_CLEAN_MUST_BE_FALSE')
        vif=network_vif(p,mutate=step)
        _ENGINE.save_receipt(job,'burnin-network-vif.json',{'vif':vif})
    else:
        vif=(_ENGINE.get_receipt(job,'burnin-network-vif.json') or {}).get('vif')
        require(vif and hold_vifs(p)==[vif],'VIF_IDENTITY_CHANGED')
    def provide():
        n=read()
        require(n['provision_state']=='manageable' and n['automated_clean'] is False and hold_vifs(p)==[vif],
                'BURNIN_NODE_NOT_ELIGIBLE')
        _API.set_node_provision_state(node,'provide')
    def state():
        n=read_node(p)
        return {k:n.get(k) for k in ('provision_state','target_provision_state')}
    step('network-provide',provide,state,lambda n:n['provision_state']=='available' and not n['target_provision_state'])
    verify_provided(p,vif)
    read()
    return snapshot(p)


def unified_burnin(request):
    global WRITES,_LAST_STEP
    p=request['profile'];node=p['nodeUuid'];job=str(uuid.UUID(request['jobId']))
    action=request['action'];origin=request['origin'];start=action=='burnin'
    require(request.get('authorized') is True and request.get('exclusiveWindow') is True,'AUTHORIZATION_REQUIRED')
    require(_ENGINE is not None and _API is not None and _REPORT_SOURCE is not None,'REPORT_SOURCE_REQUIRED')
    require(type(request.get('level')) is int and request['level'] in (0,1,2,3,4),'BURNIN_LEVEL_INVALID')
    if type(_REPORT_SOURCE).__module__=='report_source':
        from report_source import KINDS
        require('burnin' in KINDS,'BURNIN_REPORT_SOURCE_UNSUPPORTED')
    require(origin in ('active','manageable'),'BURNIN_ORIGIN_INVALID')
    with hold_worker_lock(p):
        registered,_,_=enrolled_profile(p)
        if registered:
            registered_identity(p)
        recorded=_ENGINE.get_job_request(job)
        sealed=request.get('holdBackup')
        digest=sealed.get('sha256') if isinstance(sealed,dict) else None
        if origin=='active':
            require(isinstance(sealed,dict) and isinstance(sealed.get('payload'),str)
                    and hold_sha(sealed['payload'])==digest,'CUSTOMER_HOLD_BACKUP_INVALID')
        if request.get('burninResume'):
            require(recorded and recorded.get('action')==action and recorded.get('origin')==origin
                    and recorded.get('holdDigest')==digest,'BURNIN_RESUME_INVALID')
        else:
            require(recorded is None,'BURNIN_JOB_ALREADY_SUBMITTED')
            _ENGINE.record_job_request(job,{**{k:v for k,v in request.items() if k!='holdBackup'},'holdDigest':digest})
        previous={step['name']:step for step in _ENGINE.resume(job)}
        WRITES=any(step.get('writesStarted') for step in previous.values())
        if any(step.get('outcome') in ('unknown','timeout') for step in previous.values()):
            raise BurninError('BURNIN_STEP_UNCERTAIN','unknown')
        complete=_ENGINE.get_receipt(job,'unified-burnin-completed.json')
        if complete:return complete
        source=job if start else request.get('burninSourceJobId')
        run_id=request['burninRunId']
        if start:
            prepared=_ENGINE.get_receipt(job,'burnin-origin-ready.json')
            if not prepared:
                if origin=='active':
                    phase=hold_workflow(p,{**request,'action':'hold_start','holdResume':True},composite=True)
                    prepared=phase['result']['snapshot']
                else:
                    prepared=burnin_network_prepare(request,previous)
                _ENGINE.save_receipt(job,'burnin-origin-ready.json',prepared)
            # Tokens are never stored in the ledger. Only before configure
            # has an intent may resume replace the report run with a new one.
            if request.get('burninResume') and 'burnin-configure' not in previous:
                run_id=request['reportUpload']['runs']['burnin']['runId']
            tool=burnin_run({**request,'inventoryOnlyBurnin':True,'expected':prepared,'burninRunId':run_id,
                             'replaceBinding':request.get('burninResume') and 'burnin-configure' not in previous})
            result=tool['result']
        else:
            source_request=_ENGINE.get_job_request(source)
            require(source_request and source_request.get('origin')==origin and source_request.get('action')=='burnin'
                    and source_request.get('profile',{}).get('nodeUuid')==node,'BURNIN_FINISH_BINDING_REQUIRED')
            if origin=='active':
                require(source==request.get('holdId') and source_request.get('holdDigest')==digest,
                        'CUSTOMER_HOLD_BACKUP_GENERATION_MISMATCH')
            cleanup=_ENGINE.get_receipt(job,'burnin-cleanup.json')
            if not cleanup and request.get('restoreOnly'):
                cleanup=_ENGINE.get_receipt(request.get('previousJobId'),'burnin-cleanup.json')
                require(cleanup and cleanup.get('source')==source and cleanup.get('run')==run_id
                        and cleanup.get('holdDigest')==digest,'BURNIN_CLEANUP_BINDING_REQUIRED')
                _ENGINE.save_receipt(job,'burnin-cleanup.json',cleanup)
            if not cleanup:
                source_binding=_ENGINE.get_receipt(source,'burnin-binding.json')
                if source_binding:
                    result=burnin_run({**request,'inventoryOnlyBurnin':True})['result']
                else:
                    prepared=_ENGINE.get_receipt(source,'burnin-origin-ready.json')
                    if prepared is not None:
                        hold_snapshot_matches(p,prepared)
                    else:
                        require(origin=='active' and any(step.get('writesStarted') for step in _ENGINE.resume(source) if step['name'].startswith('hold-')),
                                'BURNIN_FINISH_BINDING_REQUIRED')
                        hold_snapshot_matches(p,request.get('expected'))
                    result={'burnin':{'report':None,'verdict':None,'finished':True}}
                cleanup={'source':source,'run':run_id,'holdDigest':digest,'result':result,'snapshot':snapshot(p)}
                _ENGINE.save_receipt(job,'burnin-cleanup.json',cleanup)
            result=cleanup['result']
            if origin=='active':
                expected=request.get('expected') if request.get('restoreOnly') else cleanup['snapshot']
                phase=hold_workflow(p,{**request,'action':'hold_restore','holdResume':True,
                    'expected':expected,'retryOf':request.get('previousJobId') if request.get('restoreOnly') else None},composite=True)
                result={**result,**phase['result']}
            else:
                vif=(_ENGINE.get_receipt(source,'burnin-network-vif.json') or {}).get('vif')
                def observe():
                    n=read_node(p)
                    return {'state':n['provision_state'],'settled':not n.get('target_provision_state')}
                def manage():
                    verify_provided(p,vif)
                    n=read_node(p);hold_idle(n)
                    require(n['deploy_interface']=='direct' and not n.get('instance_info'),'BURNIN_NODE_NOT_ELIGIBLE')
                    _API.set_node_provision_state(node,'manage')
                burnin_step(job,'network-return-manageable',manage,observe,lambda n:n['state']=='manageable' and n['settled'])
                final=snapshot(p);n=final['node'];hold_idle(n)
                require(n['provision_state']=='manageable' and n['power_state']=='power off' and n['deploy_interface']=='direct'
                        and n['automated_clean'] is False and not n['last_error'] and hold_vifs(p)==[vif],
                        'BURNIN_MANAGEABLE_NOT_CONFIRMED')
                result={**result,'snapshot':final}
        response={'ok':True,'writesStarted':WRITES,'result':result,'burninRunId':run_id}
        if start:
            binding=_ENGINE.get_receipt(job,'burnin-binding.json')
            response['burninRunId']=binding['run']
        _ENGINE.save_receipt(job,'unified-burnin-completed.json',response)
        _ENGINE.record_job_completed(job,action=action,node_uuid=node)
        return response


def burnin_run(request):
    """Non-stage ramdisk tool. Stable step names make mutations non-replayable."""
    from burnin_verdict import judge
    p=request['profile'];node=p['nodeUuid'];action=request['action'];job=request['jobId']
    require(request.get('authorized') is True and request.get('exclusiveWindow') is True,'AUTHORIZATION_REQUIRED')
    require(str(uuid.UUID(job))==job and (not p.get('inventoryOnly') or request.get('inventoryOnlyBurnin')),'BURNIN_NODE_NOT_ELIGIBLE')
    require(_ENGINE is not None and _REPORT_SOURCE is not None and _API is not None,'REPORT_SOURCE_REQUIRED')
    # The shared report reader is owned by a different work package. Fail before
    # any mutation if that deployed reader has not yet enabled the new kind.
    if type(_REPORT_SOURCE).__module__=='report_source':
        from report_source import KINDS
        require('burnin' in KINDS,'BURNIN_REPORT_SOURCE_UNSUPPORTED')
    completed=_ENGINE.get_receipt(job,'burnin-completed.json')
    if completed:return completed
    def observe():
        try:n=_API.get_node(node)
        except Exception:raise BurninError('BURNIN_NODE_READ_FAILED') from None
        require(n.get('uuid',n.get('id'))==node and n.get('name')==p['nodeName'],'NODE_IDENTITY_CHANGED')
        return n
    def safe(n):
        return {k:n.get(k) for k in ('provision_state','power_state','target_provision_state','target_power_state','reservation','maintenance','deploy_interface')}
    seen=[None]
    def watched():
        # Same 'Ironic 狀態' log lines as the lifecycle stages, once per change.
        v=safe(observe());state=v.get('provision_state')
        if state and state!=seen[0]:
            seen[0]=state;event('Ironic 狀態：'+str(state))
        return v
    def step(name,*args):
        return burnin_step(job,name,*args)
    def report_read(run_id):
        try:r=_REPORT_SOURCE.read(node,run_id,'burnin')
        except Exception:raise BurninError('BURNIN_REPORT_READ_FAILED') from None
        if r is None:return {}
        r=r.get('report',r)
        require(r.get('node_uuid')==node and r.get('run_id')==run_id,'BURNIN_REPORT_BINDING_MISMATCH')
        # Treat report text as untrusted; the receiver validates its schema.
        return redact_upload(r)
    def idle(n):
        require(not any(n.get(k) for k in ('maintenance','reservation','target_provision_state',
                'target_power_state','instance_uuid','allocation_uuid')) and n.get('automated_clean') is False,
                'BURNIN_NODE_NOT_ELIGIBLE')
    binding=_ENGINE.get_receipt(job,'burnin-binding.json')
    terminal=_ENGINE.get_receipt(job,'burnin-terminal-report.json')
    level=request.get('level',2)
    require(type(level) is int and level in (0,1,2,3,4),'BURNIN_LEVEL_INVALID')
    if action=='burnin':
        image=request['burninImage']
        budget={0:1800,1:1200,2:2700,3:9000,4:21600}[level]
        if not binding or request.get('replaceBinding'):
            n=observe()
            idle(n)
            require(n.get('provision_state')=='available' and n.get('deploy_interface')=='direct' and n.get('power_state')=='power off'
                and not n.get('instance_info') and len(_API.list_node_vifs(node))==1,'BURNIN_NODE_NOT_ELIGIBLE')
            expected=request.get('expected',{}).get('node')
            if expected:
                require(all(expected.get(k)==n.get(k) for k in ('uuid','name','provision_state','power_state',
                    'deploy_interface','instance_uuid','allocation_uuid','automated_clean','maintenance','reservation')),'LIVE_STATE_DRIFTED')
            for kind in ('kernel','initrd'):
                img=_API.get_image(image[kind+'ImageId']);props=img.get('properties') or {}
                require(img.get('id')==image[kind+'ImageId'] and img.get('status')=='active' and props.get('os_hash_algo')=='sha512'
                    and props.get('os_hash_value')==image[kind+'Sha512'],'BURNIN_IMAGE_MISMATCH')
            ru=request['reportUpload'];run_id=ru['runs']['burnin']['runId'];token=ru['runs']['burnin']['tokens']['burnin']
            endpoint=ru['endpoint'].rstrip('/');require(re.fullmatch('[0-9a-f]{64}',image['squashfsSha256']),'BURNIN_IMAGE_MISMATCH')
            fetch=image.get('squashfsUrl') or endpoint+'/burnin-images/'+image['squashfsSha256']+'.squashfs'
            fu=urlsplit(fetch)
            require(fu.scheme in ('http','https') and bool(fu.hostname) and not (fu.query or fu.fragment or fu.username or fu.password)
                and not re.search(r'\s',fetch) and fu.path.endswith('/'+image['squashfsSha256']+'.squashfs'),'BURNIN_IMAGE_MISMATCH')
            pin=ru.get('ca_sha256')
            require(pin is None or (isinstance(pin,str) and re.fullmatch('[0-9a-f]{64}',pin) and endpoint.startswith('https://')),'REPORT_UPLOAD_CA_INVALID')
            # Boot NIC: the node's single Ironic port. BOOTIF lets live-boot pick it instead of probing every card.
            macs=[str(x.get('address') or '').lower() for x in _API.ports(node=node,details=True)
                  if (x.get('node_id') or x.get('node_uuid') or node)==node]
            require(len(macs)==1 and re.fullmatch(r'([0-9a-f]{2}:){5}[0-9a-f]{2}',macs[0]),'BURNIN_BOOT_NIC_AMBIGUOUS')
            # Burn-in needs no Mellanox stack; keep its slow probe out of the initramfs device wait.
            args=('boot=live fetch='+fetch+' ip=dhcp BOOTIF=01-'+macs[0].replace(':','-')+' nopersistence'
                  +' modprobe.blacklist=mlx5_core,mlx5_ib,mlx_compat'+(' debug' if image.get('bootDebug') is True else '')
                  +' aidc.report_endpoint='+endpoint+' aidc.report_token='+token
                  +' aidc.run_id='+run_id+' aidc.node_uuid='+node+' aidc.level='+str(level)+(' aidc.report_ca_sha256='+pin if pin else ''))
            vifs=[v.get('id') for v in _API.list_node_vifs(node)]
            require(len(vifs)==1 and vifs[0],'BURNIN_NODE_NOT_ELIGIBLE')
            if request.get('origin') in ('active','manageable'):
                require(vifs==[v['ID'] for v in request['expected']['vifs']],'BURNIN_VIF_CHANGED')
            binding={'node':node,'run':run_id,'vif':vifs[0],'args_sha256':hashlib.sha256(args.encode()).hexdigest(),'args_masked_sha256':burnin_args_hash(args),'token_sha256':hashlib.sha256(token.encode()).hexdigest()[:12],
                'deadline_at':time.time()+budget,'level':level,'image':{'name':image['name'],'version':image['version']}}
            _ENGINE.save_receipt(job,'burnin-binding.json',binding)
            event('跑測前檢查通過：映像 %s（%s），Level %d；開機網卡 %s。'%(image['name'],image['version'],level,macs[0]))
        else:
            require(binding['node']==node,'NODE_IDENTITY_CHANGED');args=None
            event('接續本工作既有的跑測綁定，不重送已完成的步驟。')
        def patch():
            if args is None:raise BurninError('BURNIN_CONFIGURATION_REQUIRES_OPERATOR')
            n=observe();idle(n)
            require(n.get('deploy_interface')=='direct' and n.get('provision_state')=='available' and n.get('power_state')=='power off' and not n.get('instance_info'),'LIVE_STATE_DRIFTED')
            _API.patch_node(node,[{'op':'add','path':'/deploy_interface','value':'ramdisk'},
                {'op':'add','path':'/instance_info','value':{'kernel':image['kernelImageId'],'ramdisk':image['initrdImageId'],'ramdisk_kernel_arguments':args}}])
        def configured():
            n=observe();info=n.get('instance_info') or {}
            return {'interface':n.get('deploy_interface'),'args_ok':burnin_args_match(info,binding),
                'kernel':info.get('kernel'),'ramdisk':info.get('ramdisk')}
        matches=lambda n:n['interface']=='ramdisk' and n['args_ok'] and n['kernel']==image['kernelImageId'] and n['ramdisk']==image['initrdImageId']
        if terminal:
            report=terminal
        else:
            event('切換為 ramdisk 開機，寫入跑測映像與核心參數。')
            step('configure',patch,configured,matches)
            require(matches(configured()),'BURNIN_CONFIGURATION_CHANGED')
            event('ramdisk 設定已讀回核對。')
            def deploy():
                n=observe();idle(n)
                require(n.get('provision_state')=='available' and matches(configured()),'LIVE_STATE_DRIFTED')
                _API.set_node_provision_state(node,'active')
            event('送出部署：開機並載入跑測映像。')
            step('deploy',deploy,watched,lambda n:n['provision_state']=='active' and not n['target_provision_state'],600)
            event('跑測映像已開機（Ironic active），等待機器回報；截止 %s。'%time.strftime('%Y-%m-%d %H:%M (UTC+8)',time.gmtime(binding['deadline_at']+8*3600)))
            last=[None]
            seen_n=[0]
            def read_checkpoint():
                r=report_read(binding['run'])
                # Relay the image's own verbose lines once each, in order; report text is untrusted.
                entries=r.get('log') if isinstance(r.get('log'),list) else []
                for item in entries[-300:]:
                    n=item.get('n') if isinstance(item,dict) else None
                    if type(n) is int and n>seen_n[0] and isinstance(item.get('msg'),str):
                        seen_n[0]=n;event('映像：'+re.sub(r'[\x00-\x1f\x7f]',' ',item['msg'])[:200])
                checkpoint=r.get('checkpoint')
                if checkpoint and last[0]!=checkpoint:
                    last[0]=checkpoint;event('GPU 跑測：'+str(checkpoint))
                return r
            # No hardware submission in this await step, even when resumed.
            result=_ENGINE.step(job,'burnin-report',intent={'node_uuid':node,'run_id':binding['run'],'automatic_retry':False},
                submit=lambda:None,read=read_checkpoint,done=lambda r:r.get('checkpoint') in ('completed','failed'),
                deadline_s=max(0,binding['deadline_at']-time.time()),poll_s=15)
            if result.get('outcome')!='done':raise BurninError('BURNIN_REPORT_TIMEOUT')
            report=result['observed'];_ENGINE.save_receipt(job,'burnin-terminal-report.json',report)
            event('已收到最終跑測報告（%s）。'%report.get('checkpoint'),'success' if report.get('checkpoint')=='completed' else 'warning')
    else:
        require(request.get('burninSourceJobId') and request.get('burninRunId'),'BURNIN_FINISH_BINDING_REQUIRED')
        binding=_ENGINE.get_receipt(request['burninSourceJobId'],'burnin-binding.json')
        require(binding and binding['node']==node and binding['run']==request['burninRunId'],'BURNIN_FINISH_BINDING_REQUIRED')
        _ENGINE.save_receipt(job,'burnin-binding.json',binding)
        report=report_read(binding['run']) or None
        event('收尾：%s，開始解除部署與還原。'%('已讀到跑測報告（%s）'%report.get('checkpoint') if report else '尚無跑測報告'))
        info=observe().get('instance_info') or {}
        require(not info or burnin_args_match(info,binding),'BURNIN_CONFIGURATION_CHANGED')
    manual=binding.get('level',level)==0
    if action=='burnin' and (level==0 or request.get('origin') in ('active','manageable')):
        # completed means the manual environment is ready, not an automatic
        # diagnostic verdict. Keep the deployment alive until explicit finish.
        if level!=0:
            verdict=judge(report,request.get('expected_gpus',[]))
            result={'ok':True,'writesStarted':WRITES,'result':{'burnin':{'report':report,'verdict':verdict,'finished':False}}}
            _ENGINE.save_receipt(job,'burnin-completed.json',result)
            return result
        if report.get('checkpoint')=='failed':
            reason=str((report.get('failure') or {}).get('reason') or 'UNKNOWN')
            reason=reason if re.fullmatch(r'[A-Z0-9_]{1,64}',reason) else 'UNKNOWN'
            event('手動模式環境回報失敗（%s）；機器保留開機，可到 KVM 檢查，完成後請在 Demo 收尾。'%reason,'warning')
        else:
            event('手動模式環境已回報；保留開機狀態，完成主控台操作後請在 Demo 收尾。')
        result={'ok':True,'writesStarted':WRITES,'result':{'burnin':{'report':report,'verdict':None,'finished':False}}}
        _ENGINE.save_receipt(job,'burnin-completed.json',result)
        return result
    def undeploy():
        n=observe();idle(n)
        info=n.get('instance_info') or {}
        require(not info or burnin_args_match(info,binding),'BURNIN_CONFIGURATION_CHANGED')
        if n.get('provision_state')=='available':return
        require(n.get('deploy_interface')=='ramdisk','BURNIN_FINISH_NOT_ELIGIBLE')
        _API.set_node_provision_state(node,'deleted')
    event('解除跑測部署並關機。')
    step('undeploy',undeploy,watched,lambda n:n['provision_state']=='available' and not n['target_provision_state'],1800)
    if observe().get('power_state')!='power off':raise BurninError('BURNIN_POWER_NOT_OFF')
    def restore():
        n=observe();idle(n)
        require(n.get('provision_state')=='available' and n.get('power_state')=='power off','BURNIN_FINISH_NOT_ELIGIBLE')
        if n.get('deploy_interface')=='direct' and not n.get('instance_info'):return
        require(n.get('deploy_interface')=='ramdisk','BURNIN_CONFIGURATION_CHANGED')
        info=n.get('instance_info') or {}
        # Ironic empties instance_info itself when the ramdisk deployment is torn down.
        if not info:
            _API.patch_node(node,[{'op':'add','path':'/deploy_interface','value':'direct'}]);return
        require(burnin_args_match(info,binding),'BURNIN_CONFIGURATION_CHANGED')
        _API.patch_node(node,[{'op':'add','path':'/deploy_interface','value':'direct'},{'op':'remove','path':'/instance_info'}])
    def restored():
        n=observe();return {'interface':n.get('deploy_interface'),'empty':not n.get('instance_info'),'power':n.get('power_state'),'state':n.get('provision_state')}
    done=lambda n:n['interface']=='direct' and n['empty'] and n['power']=='power off' and n['state']=='available'
    step('restore',restore,restored,done)
    require(done(restored()),'BURNIN_RESTORE_NOT_CONFIRMED')
    event('已還原為 direct 開機、關機、available。')
    # Ironic drops the VIF attachment when it tears the ramdisk deployment down (the Neutron port
    # itself stays, unbound). Put back exactly the VIF recorded at start, after checking its identity.
    def current_vifs():
        return [v.get('id') for v in _API.list_node_vifs(node)]
    def reattach():
        n=observe();idle(n)
        require(n.get('provision_state')=='available' and n.get('power_state')=='power off' and n.get('deploy_interface')=='direct','BURNIN_FINISH_NOT_ELIGIBLE')
        now=current_vifs()
        if now==[binding['vif']]:return
        require(not now,'BURNIN_VIF_CHANGED')
        port=_API.get_port(binding['vif'],missing=True)
        require(port is not None and port.get('network_id')==p.get('network') and port.get('project_id')==p.get('project')
            and port.get('fixed_ips')==[{'subnet_id':p.get('subnet'),'ip_address':p.get('ip')}]
            and port.get('device_id') in ('',None,node) and port.get('binding_host_id') in ('',None,node),'BURNIN_VIF_CHANGED')
        physical=list(_API.ports(node=node,details=True))
        require(len(physical)==1 and str(physical[0].get('address','')).lower()==str(p.get('mac','')).lower(),'BURNIN_VIF_CHANGED')
        _API.attach_vif_to_node(node,binding['vif'],port_id=physical[0].get('id') or physical[0].get('uuid'))
    if binding.get('vif'):
        step('reattach',reattach,lambda:{'vifs':current_vifs()},lambda r:r['vifs']==[binding['vif']])
        require(current_vifs()==[binding['vif']],'BURNIN_VIF_NOT_RESTORED')
        event('網路 VIF 已核對掛回。')
    verdict=judge(report,request.get('expected_gpus',[])) if not manual and report and report.get('checkpoint') in ('completed','failed') else None
    result={'ok':True,'writesStarted':WRITES,'result':{'burnin':{'report':report,'verdict':verdict,'finished':True}}}
    _ENGINE.save_receipt(job,'burnin-completed.json',result)
    return result


def run(request, *, api, engine, emit, report_source=None):
    """I1 entry. One process/worker owns one invocation; never replay a write."""
    global _API,_ENGINE,_EMIT,_REPORT_SOURCE,_JOB_ID,_PROFILE,_STEP_SEQ,WRITES,BATCH,SEQ,_REPORT_UPLOAD,_CLEAN_STEPS,_LAST_STEP,_UPLOAD_USED,_RECOVERED_ERROR,_FORCE_OFF_FALLBACK
    previous=(_API,_ENGINE,_EMIT,_REPORT_SOURCE,_JOB_ID,_PROFILE,_STEP_SEQ,WRITES,BATCH,SEQ,_REPORT_UPLOAD,_CLEAN_STEPS,_LAST_STEP,_UPLOAD_USED,_RECOVERED_ERROR,_FORCE_OFF_FALLBACK)
    _API,_ENGINE,_EMIT=api,engine,emit
    _REPORT_SOURCE=report_source or getattr(engine,'report_source',None) or getattr(api,'report_source',None)
    _JOB_ID=request.get('jobId') or request.get('operationId') or 'read-only'
    _PROFILE=request.get('profile');_STEP_SEQ=0;WRITES=False;BATCH=None;SEQ=0
    _REPORT_UPLOAD=request.get('reportUpload');_CLEAN_STEPS={};_LAST_STEP=None;_UPLOAD_USED=set();_RECOVERED_ERROR=None
    _FORCE_OFF_FALLBACK=request.get('forceOffFallback') is True
    try:
        validate_report_upload(_REPORT_UPLOAD)
        if request.get('action') in ('burnin','burnin_finish'):
            return unified_burnin(request) if request.get('origin') in ('active','manageable') else burnin_run(request)
        return main(request)
    except Exception as error:
        reason=redact_upload(str(error)) if isinstance(error,RuntimeError) else type(error).__name__
        # API failures themselves carry fixed strings, never provider text.
        outcome=getattr(error,'outcome',None)
        if _LAST_STEP and _LAST_STEP.get('outcome')!='done':
            outcome='rejected' if _LAST_STEP.get('writeApplied') is False else _LAST_STEP.get('outcome')
        if request.get('holdResume') and not WRITES and not _LAST_STEP:
            outcome='unknown'
        forced=request.get('action')=='force_remove'
        if forced and not WRITES:
            if isinstance(error,(CliFailure,ApiFailure)) and not error.context['writeRequested']:
                outcome='failed'
                reason='OFFLINE_FAILED_NO_WRITE'
            elif isinstance(error,ApiFailure) and error.write and outcome=='rejected':
                reason='OFFLINE_WRITE_REJECTED'
        job_outcome='unknown' if outcome in ('unknown','timeout') or (forced and WRITES) else 'failed'
        write_applied=False if outcome=='rejected' else None if job_outcome=='unknown' else WRITES
        if forced and job_outcome=='unknown':
            write_applied=None
        result={'ok':False,'reason':reason,'writesStarted':WRITES,'outcome':job_outcome,
                'jobStatus':job_outcome,'quarantine':job_outcome=='unknown',
                'writeApplied':write_applied,
                'automatic_retry':False}
        if isinstance(error,(CliFailure,ApiFailure)):result['failure']=error.context
        if request.get('origin') in ('active','manageable') and _ENGINE is not None:
            binding=_ENGINE.get_receipt(_JOB_ID,'burnin-binding.json')
            if binding:result['burninRunId']=binding['run']
            if _ENGINE.get_receipt(_JOB_ID,'burnin-cleanup.json'):result['cleanupDone']=True
        if BATCH is not None:
            path=BATCH/'failed-or-uncertain.json'
            if not path.exists():save(path,{**result,'no_retry':True})
        return result
    finally:
        (_API,_ENGINE,_EMIT,_REPORT_SOURCE,_JOB_ID,_PROFILE,_STEP_SEQ,WRITES,BATCH,SEQ,_REPORT_UPLOAD,_CLEAN_STEPS,_LAST_STEP,_UPLOAD_USED,_RECOVERED_ERROR,_FORCE_OFF_FALLBACK)=previous


def stdin_main():
    request=globals().get('REQUEST')
    if request is None:request=json.loads(sys.stdin.readline())
    from openstack_api import OpenStackApi
    from os_credentials import session_factory
    from jobengine import JobEngine
    api=OpenStackApi(session_factory(request.get('_credentialsConfig') or request.get('apiConfig','/etc/aidc-demo/credentials/openstack.json')))
    engine=JobEngine(request.get('jobDb','/var/lib/aidc-demo/jobs.sqlite'))
    result=run(request,api=api,engine=engine,emit=lambda value:print('AIDC_DEMO_EVENT '+json.dumps(value,ensure_ascii=True),flush=True))
    print('AIDC_DEMO_RESULT '+json.dumps(result,ensure_ascii=True),flush=True)

if __name__=='__main__':
    stdin_main()
