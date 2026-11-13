"""Emit shape/compatibility flags only; no credentials, keys or command contents."""
import json
from pathlib import Path
import yaml
p=Path('/root/ironic-lifecycle/runs/20261016-os-deploy-targets-9b6fcff4/configdrive/configdrive-ubuntu24-aidchela01.json')
v=json.loads(p.read_text());user=yaml.safe_load(v.get('user_data','')) or {}
text=v.get('user_data','').lower()
print(json.dumps({'top_level_keys':sorted(v),'cloud_config_keys':sorted(user),
    'has_runcmd':'runcmd' in user,'has_bootcmd':'bootcmd' in user,
    'has_apt_specific':any(x in text for x in ('apt-get','apt:','netplan apply')),
    'has_dnf_specific':'dnf ' in text,'contains_network_data':'network_data' in v}))
