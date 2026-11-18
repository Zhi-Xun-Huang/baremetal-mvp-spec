import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthStore } from '../server/auth.mjs'
import { BatchConfigDriveTemplates } from '../server/batch-configdrive-templates.mjs'
import { Store } from '../server/store.mjs'
import { createApi } from '../server/server.mjs'

const marker = 'SYN_TEMPLATE_PAYLOAD_92'
const text = '#cloud-config\n# ' + marker + '\n'
const hash = value => createHash('sha256').update(value).digest('hex')
function library(t) {
  const folder = mkdtempSync(join(tmpdir(),'aidc-template-tests-'))
  const file = join(folder,'test.sqlite'), store = new Store(file)
  t.after(() => { store.close(); rmSync(folder,{recursive:true}) })
  return { folder, file, library: new BatchConfigDriveTemplates(store.db) }
}

test('T121 CRUD preserves IDs, fetches contents separately and survives reopening the SQLite store', t => {
  const { library:lib, file } = library(t)
  assert.deepEqual(lib.list(),{templates:[],lastUsedId:null})
  const created=lib.mutate('create',undefined,{name:'  My Profile  ',text})
  assert.equal(created.name,'My Profile')
  assert.equal(created.sha256,hash(text))
  assert.ok(Number.isFinite(Date.parse(created.createdAt)))
  assert.equal(created.createdAt,created.updatedAt)
  assert.deepEqual(lib.list().templates,[created])
  assert.equal(hash(lib.read(created.id).text),created.sha256)
  const renamed=lib.mutate('rename',created.id,{name:'Renamed'})
  assert.equal(renamed.sha256,created.sha256)
  const next=text+'# revision\n'
  const updated=lib.mutate('update',created.id,{text:next,expectedSha256:created.sha256})
  assert.equal(updated.name,'Renamed')
  assert.equal(updated.id,created.id)
  assert.equal(updated.sha256,hash(next))
  assert.equal(updated.createdAt,created.createdAt)
  assert.throws(()=>lib.mutate('update',created.id,{text,expectedSha256:created.sha256}),{code:'BATCH_TEMPLATE_CHANGED'})
  const reopened=new Store(file)
  try { assert.equal(hash(new BatchConfigDriveTemplates(reopened.db).read(created.id).text),updated.sha256) }
  finally { reopened.close() }
  assert.deepEqual(lib.mutate('delete',created.id,{}),{deleted:true})
  assert.throws(()=>lib.read(created.id),{code:'BATCH_TEMPLATE_NOT_FOUND'})
})

test('T121 enforces unique names, name length, 50 saved slots and content validation', t => {
  const { library:lib }=library(t)
  const save=(name,content=text)=>lib.mutate('create',undefined,{name,text:content})
  const first=save('First'), second=save('Second')
  for(const name of ['', 'x'.repeat(61), 'a\nb']) assert.throws(()=>save(name),{code:'BATCH_TEMPLATE_NAME_INVALID'})
  assert.throws(()=>save(' FIRST '),{code:'BATCH_TEMPLATE_NAME_EXISTS'})
  assert.throws(()=>lib.mutate('rename',second.id,{name:'first'}),{code:'BATCH_TEMPLATE_NAME_EXISTS'})
  assert.throws(()=>save('Big','#cloud-config\n#'+'界'.repeat(90_000)),{code:'BATCH_TEMPLATE_SIZE_INVALID'})
  for(const invalid of ['users: []',text+'users: [{name: ""}]',text+'users: [',text+'network: {}',
    text+'chpasswd: {list: "synthetic:plain-test-password"}']) {
    assert.throws(()=>save('Bad',invalid),{code:'BATCH_TEMPLATE_CONTENT_INVALID'})
    assert.throws(()=>lib.mutate('update',first.id,{text:invalid,expectedSha256:first.sha256}),{code:'BATCH_TEMPLATE_CONTENT_INVALID'})
  }
  for(let i=2;i<50;i++) save('Template '+i)
  assert.throws(()=>save('Overflow'),{code:'BATCH_TEMPLATE_LIMIT'})
  lib.mutate('delete',second.id,{})
  assert.ok(save('Now fits').id)
  assert.equal(lib.list().templates.length,50)
})

test('T121 API is fleet-scoped, authenticated and CSRF protected, with scrubbed errors', async t => {
  const { folder, library:lib }=library(t)
  const auth = new AuthStore({usersFile:join(folder,'synthetic-auth.json')})
  auth.upsertUser('synthetic', 'TestOnlyPassword123!')
  const controller={batchConfigDriveTemplates:()=>lib,forNode:()=>assert.fail('template API must not select a node')}
  const server=createApi(controller,{port:0,auth,batchEnabled:true})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
  const origin='http://127.0.0.1:'+server.address().port, base='/demo-api/batch-deploy/templates'
  let headers={'Content-Type':'application/json',Origin:'http://127.0.0.1:5373'}
  const get=path=>fetch(origin+path,{headers})
  const post=(path,body)=>fetch(origin+path,{method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await get(base)).status,401)
  assert.equal((await post(base,{name:'synthetic',text})).status,401)
  const login=await post('/demo-api/auth/login',{username:'synthetic',password:'TestOnlyPassword123!'})
  assert.equal(login.status,200)
  headers={...headers,Cookie:login.headers.get('set-cookie').split(';')[0],'X-Demo-Node':randomUUID()}
  assert.equal((await post(base,{name:'synthetic',text})).status,403)
  headers['X-Demo-CSRF']=(await login.json()).csrf
  const created=await post(base,{name:'synthetic',text})
  assert.equal(created.status,201)
  const {id,sha256}=await created.json()
  const list=await get(base)
  assert.equal(list.headers.get('cache-control'),'no-store')
  assert.equal((await list.text()).includes(marker),false)
  const detail=await get(base+'/'+id)
  assert.equal(detail.headers.get('cache-control'),'no-store')
  assert.equal(hash((await detail.json()).text),sha256)
  for(const [op,input] of [['rename',{name:'Changed'}],['update',{text:text+'# change',expectedSha256:sha256}]]) {
    const res=await post(base+'/'+id+'/'+op,input)
    assert.equal(res.status,200)
    assert.equal((await res.text()).includes(marker),false)
  }
  const invalid=await post(base,{name:'Bad',text:text+'users: ['})
  assert.equal(invalid.status,400)
  assert.equal(JSON.stringify(await invalid.json()).includes(marker),false)
  t.mock.method(lib,'read',()=>{throw new Error(marker)})
  const failure=await get(base+'/'+id)
  assert.equal(failure.status,500)
  assert.equal((await failure.text()).includes(marker),false)
  assert.equal((await post(base+'/'+id+'/delete',{})).status,200)
})
