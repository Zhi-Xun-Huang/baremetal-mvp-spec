// Files-only publication to the existing Kolla destination. Never invokes an
// OpenStack write, changes node flags, starts IPA or executes hardware actions.
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pilot, workspaceRoot, appRoot } from '../server/pilot-config.mjs'
const files = [
  'ironic-lifecycle/storage-tools/os_deploy_ctl.py',
  'ironic-lifecycle/storage-tools/aidc_storage_ipa/__init__.py',
  'ironic-lifecycle/storage-tools/aidc_storage_ipa/transport.py',
  'ironic-lifecycle/inventory-tools/inventory_ctl.py',
  'ironic-lifecycle/inventory-tools/protocol.py',
  ...['__init__', 'core', 'direct_deploy', 'os_deploy', 'raid_target'].map(n => `baremetal-mvp-spec/storage-kit/aidc_storage/${n}.py`),
]
const data = {}, hashes = {}
for (const name of files) {
  const bytes = await readFile(resolve(workspaceRoot, name))
  const target = 'tools/' + name
  data[target] = bytes.toString('base64')
  hashes[target] = createHash('sha256').update(bytes).digest('hex')
}
const request = { destination: pilot.remoteKit, files: data, hashes }
const code = `import json,base64,hashlib,os,py_compile\nfrom pathlib import Path\nr=json.loads(${JSON.stringify(JSON.stringify(request))})\np=Path(r['destination'])\nassert str(p)=='/root/ironic-lifecycle/runs/20261028-node-demo-kit-v3'\nassert not p.exists() and p.parent.resolve()==p.parent\nos.umask(0o077)\np.mkdir(mode=0o700,exist_ok=False)\nfor name,encoded in r['files'].items():\n t=p/name\n assert name.startswith('tools/') and '..' not in Path(name).parts\n t.parent.mkdir(parents=True,exist_ok=True)\n b=base64.b64decode(encoded,validate=True)\n assert hashlib.sha256(b).hexdigest()==r['hashes'][name]\n with t.open('xb') as s:s.write(b)\n py_compile.compile(str(t),doraise=True)\nwith (p/'file-manifest.json').open('x') as s:json.dump(r['hashes'],s,sort_keys=True,indent=2)\nprint(json.dumps({'result':'files-published-no-hardware-actions','destination':str(p),'hashes':r['hashes']}))\n`
if (!process.argv.includes('--publish')) {
  console.log(JSON.stringify({ result: 'prepared-no-upload', destination: pilot.remoteKit, hashes }, null, 2))
} else {
  const output = await new Promise((ok, fail) => {
    const child = spawn('ssh', ['-F', pilot.sshConfig, pilot.sshHost, '/root/kolla/bin/python3 -'], { shell: false, windowsHide: true })
    let output = ''; child.stdout.on('data', b => { output += b })
    child.stderr.on('data', () => {})
    const timer = setTimeout(() => { child.kill(); fail(new Error('Publication uncertain; inspect destination, no automatic retry.')) }, 90000)
    child.on('error', fail); child.on('close', code => { clearTimeout(timer); code === 0 ? ok(output) : fail(new Error('Publication failed/uncertain; retain existing destination, no retry.')) })
    child.stdin.end(code)
  })
  const receipt = JSON.parse(output)
  await mkdir(resolve(appRoot, 'private'), { recursive: true })
  await writeFile(resolve(appRoot, 'private/kit-publication-receipt-v3.json'), JSON.stringify({ ...receipt, at: new Date().toISOString() }, null, 2), { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify({ result: receipt.result, files: Object.keys(hashes).length, destination: receipt.destination }))
}
