import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {validateConfigDrive,saveConfigDriveVersion,readConfigDriveVersion,configDriveLimit} from '../server/configdrive.mjs'

test('ConfigDrive validates bounded JSON and fixed node identity without echoing secret content',()=>{
  const id=randomUUID(),text=JSON.stringify({meta_data:{uuid:id},user_data:'SYN-SECRET',network_data:{}})
  assert.equal(validateConfigDrive(text,id).sizeBytes,Buffer.byteLength(text))
  for(const invalid of ['{"SYN-SECRET"',JSON.stringify({meta_data:{uuid:randomUUID()},user_data:'SYN-SECRET'}),JSON.stringify({meta_data:{uuid:id},arbitrary:'SYN-SECRET'}),'x'.repeat(configDriveLimit+1)]) {
    assert.throws(()=>validateConfigDrive(invalid,id),e=>!e.message.includes('SYN-SECRET'))
  }
})
test('ConfigDrive versions are immutable, hash checked and cannot be selected through arbitrary paths',()=>{
  const directory=mkdtempSync(join(tmpdir(),'aidc-configdrive-')),id=randomUUID()
  const text=JSON.stringify({meta_data:{uuid:id},user_data:'#cloud-config\nhostname: SYN-ONE'})
  const one=saveConfigDriveVersion(directory,text,id),two=saveConfigDriveVersion(directory,text+'\n',id)
  assert.notEqual(one.id,two.id);assert.equal(readConfigDriveVersion(directory,one,id),text)
  assert.equal(readFileSync(join(directory,'configdrives',one.id+'.json'),'utf8'),text)
  assert.throws(()=>readConfigDriveVersion(directory,{...one,id:'../../other'},id),/識別碼/)
  writeFileSync(join(directory,'configdrives',one.id+'.json'),text+' ')
  assert.throws(()=>readConfigDriveVersion(directory,one,id),/已變更/)
})
