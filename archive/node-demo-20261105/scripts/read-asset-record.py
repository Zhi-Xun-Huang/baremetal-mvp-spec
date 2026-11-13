"""Read exactly the requested stored Ironic asset; do not contact its BMC/OS."""
import json,os,subprocess
fields=('uuid','name','properties','extra','provision_state','power_state','maintenance','updated_at','inspection_finished_at')
args=['baremetal','node','show','aidchulk03','-f','json',*[a for f in fields for a in ('-c',f)]]
r=subprocess.run(['bash','-c','source "$1" || exit; shift; exec /root/kolla/bin/openstack --os-baremetal-api-version 1.95 "$@"','_',
    '/etc/kolla/admin-openrc-system.sh',*args],capture_output=True,text=True,timeout=60,
    env={k:v for k,v in os.environ.items() if not k.startswith('OS_')})
if r.returncode:raise RuntimeError('ASSET_READ_FAILED')
n=json.loads(r.stdout)
assert n['name']=='aidchulk03' and n['uuid']=='6c6bcdc0-f16c-4937-bd91-e8fd60f2075b'
p=n['properties'] or {};extra=n['extra'] or {}
public={k:n[k] for k in fields if k not in ('extra','properties')}
public['property_keys']=sorted(p);public['extra_keys']=sorted(extra)
public['properties']={k:v for k,v in p.items() if k in ('cpus','cpu_arch','memory_mb','local_gb','capabilities','vendor','model','serial','gpu_count','gpu_model')}
print(json.dumps(public,ensure_ascii=True,indent=2))
def read_more(arguments):
    r=subprocess.run(['bash','-c','source "$1" || exit; shift; exec /root/kolla/bin/openstack --os-baremetal-api-version 1.95 "$@"','_',
        '/etc/kolla/admin-openrc-system.sh',*arguments],capture_output=True,text=True,timeout=60,
        env={k:v for k,v in os.environ.items() if not k.startswith('OS_')})
    if r.returncode:return {'available':False}
    return json.loads(r.stdout)
ports=read_more(['baremetal','port','list','--node',n['uuid'],'--long','-f','json'])
print(json.dumps({'ports':[{k:x.get(k) for k in ('UUID','Address','PXE boot enabled')} for x in ports]}))
inv=read_more(['baremetal','node','inventory','save',n['uuid']])
print(json.dumps({'inventory_root_keys':sorted(inv),'inventory_keys':sorted(inv.get('inventory') or {})}))
