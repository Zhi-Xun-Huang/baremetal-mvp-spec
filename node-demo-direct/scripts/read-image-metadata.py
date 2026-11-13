"""Operator diagnostic: selected Glance metadata only; never write or emit credentials."""
import json,os,subprocess
def read(*args):
    result=subprocess.run(['bash','-c','source "$1" || exit; shift; exec /root/kolla/bin/openstack "$@"','_',
        '/etc/kolla/admin-openrc.sh',*args,'-f','json'],capture_output=True,text=True,timeout=60,
        env={k:v for k,v in os.environ.items() if not k.startswith('OS_')})
    if result.returncode:raise RuntimeError('GLANCE_READ_FAILED')
    return json.loads(result.stdout)
rows=[]
for ref in read('image','list','-c','ID'):
    image=read('image','show',ref['ID'])
    props=image.get('properties') or {}
    allow={'architecture','os_distro','os_version','os_hash_algo','os_hash_value','hw_firmware_type','img_type',
        'image_purpose','purpose','is_ipa','aidc_purpose','aidc_certified','aidc_certification_status',
        'aidc_qualification','aidc_validation_status','aidc_validation','aidc_certification','qualification',
        'qualification_status','certified','certification_status','validation_status','kernel_id','ramdisk_id'}
    rows.append({**{k:image.get(k) for k in ('id','name','status','disk_format','container_format','virtual_size','min_disk','updated_at')},
                 'property_keys':sorted(props),'properties':{k:v for k,v in props.items() if k in allow}})
print(json.dumps(rows,ensure_ascii=True,indent=2))
