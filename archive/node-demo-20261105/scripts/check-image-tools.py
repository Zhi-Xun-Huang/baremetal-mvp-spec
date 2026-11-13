import json,shutil,subprocess
print(json.dumps({'kolla_tools':{x:shutil.which(x) for x in ('virt-inspector','guestfish','qemu-img')}}))
code="import json,shutil; print(json.dumps({'conductor_tools':{x:shutil.which(x) for x in ('virt-inspector','guestfish','qemu-img')}}))"
r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','root@192.168.2.21','python3 -'],input=code,text=True,capture_output=True,timeout=20)
if r.returncode==0:print(r.stdout)
