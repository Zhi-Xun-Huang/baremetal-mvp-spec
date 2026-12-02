import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createApi } from '../server/server.mjs'
import { Fleet } from '../server/fleet.mjs'
import { Store } from '../server/store.mjs'
import { SshBridge } from '../server/bridge.mjs'

const path = '/demo-api/openstack-endpoint'
const original = 'https://192.168.0.20:5000/v3'
const host = '192.168.0.30'
const updated = 'https://' + host + ':5000/v3'
const changedAt = '2026-01-01T00:00:00+00:00'

function fixture(t, auth = true) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let current = original, previous = null, blocked = false
  const calls = []
  const fleet = Object.assign(Object.create(Fleet.prototype), {
    store, hardwareEnabled: true, controllers: new Map(), executingNodes: new Set(), claimed: false,
    batchStore: {active: () => blocked},
    legacy:{bridge:{async invoke(action, input) {
      calls.push({action, input})
      if (action.endsWith('-read')) return {ok:true,view:{authUrl:current,canEdit:true,previous}}
      const before = {authUrl:current}
      const after = {authUrl:action.endsWith('-restore') ? original : updated}
      const result = {ok:true,before,after,errors:[],warnings:[],catalog:[],plan:null}
      if (!action.endsWith('-preview')) {
        assert.equal(fleet.claimed, true)
        previous = {host:new URL(current).hostname, changedAt}
        current = after.authUrl
        result.changedAt = changedAt
      }
      return {ok:true,result}
    }}},
  })
  const api = createApi(fleet,{auth:auth ? {
    getSessionFromRequest: req => req.headers.cookie
      ? {username:req.headers.cookie, csrf:'token'} : null,
  } : null})
  const route = api.listeners('request')[0]
  const request = async (method, suffix='', body, headers={}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, {method,url:path+suffix,socket:{remoteAddress:'127.0.0.1'},
      headers:{host:'127.0.0.1:5373',cookie:'operator','x-demo-csrf':'token','content-type':'application/json',...headers}})
    let status, data
    await route(req, {writeHead:code=>{status=code},end:text=>{data=JSON.parse(text)}})
    return {status,data}
  }
  const preview = async () => (await request('POST','/preview',{host})).data.plan
  const apply = ({id,digest,confirmation}, headers) => request('POST','',{planId:id,digest,confirmation},headers)
  return {store,fleet,calls,request,preview,apply,setBatchBlocked:value=>{blocked=value}}
}

test('all endpoint methods require a session and CSRF', async t => {
  const {request,calls} = fixture(t)
  for (const [method,suffix] of [['GET',''],['POST',''],['POST','/preview'],['POST','/restore']]) {
    assert.equal((await request(method,suffix,{}, {cookie:undefined})).status,401)
    assert.equal((await request(method,suffix,{}, {'x-demo-csrf':undefined})).status,403)
  }
  assert.equal((await request('GET','',undefined,{origin:'https://synthetic.invalid'})).status,403)
  assert.equal((await fixture(t,false).request('GET')).status,401)
  assert.deepEqual(calls,[])
})

test('endpoint confirmation is operator-bound, rechecks the worker and audits apply and restore', async t => {
  const {request,calls,preview,apply,store} = fixture(t)
  const plan = await preview()
  assert.equal(plan.confirmation,'ENDPOINT '+host)
  assert.match(plan.digest,/^[a-f0-9]{64}$/)
  assert.equal((await apply({...plan,digest:'invalid'})).data.errors[0].code,'ENDPOINT_PLAN_CHANGED')
  assert.equal((await apply(plan,{cookie:'other'})).data.errors[0].code,'ENDPOINT_PLAN_CHANGED')
  assert.equal((await apply(plan)).status,200)
  assert.deepEqual(calls[1],{action:'openstack-endpoint-apply',input:{
    host,expectedAuthUrl:original,expiresAtMs:Date.parse(plan.expiresAt),
  }})
  assert.deepEqual({...store.db.prepare('SELECT * FROM openstack_endpoint_audit').get()},{
    who:'operator',at:changedAt,before_url:original,after_url:updated,result:'verified',
  })
  const read = (await request('GET')).data
  assert.equal(read.authUrl,updated)
  assert.deepEqual(read.previous,{host:'192.168.0.20',changedAt,operator:'operator'})
  const restore = await request('POST','/restore',{confirmation:'RESTORE 192.168.0.20'})
  assert.equal(restore.status,200)
  assert.deepEqual(calls.at(-1),{action:'openstack-endpoint-restore',input:{confirmation:'RESTORE 192.168.0.20'}})
  assert.equal(store.db.prepare('SELECT count(*) n FROM openstack_endpoint_audit').get().n,2)
  assert.equal((await apply(plan)).data.errors[0].code,'ENDPOINT_PLAN_EXPIRED')
})

test('endpoint writes reject batch, node jobs, onboarding and expired plans before worker submission', async t => {
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const {request,calls,preview,apply,fleet,setBatchBlocked} = fixture(t)
  const plan = await preview()
  const restore = () => request('POST','/restore',{confirmation:'RESTORE 192.168.0.20'})
  setBatchBlocked(true)
  assert.equal((await apply(plan)).data.errors[0].code,'ENDPOINT_BUSY')
  assert.equal((await restore()).data.errors[0].code,'ENDPOINT_BUSY')
  setBatchBlocked(false)
  fleet.controllers.set('node',{store:{unresolved:()=>({status:'unknown'})}})
  assert.equal((await apply(plan)).data.errors[0].code,'ENDPOINT_BUSY')
  fleet.controllers.clear()
  fleet.claimed = true
  assert.equal((await apply(plan)).data.errors[0].code,'ENDPOINT_BUSY')
  fleet.claimed = false
  now += 120_000
  assert.equal((await apply(plan)).data.errors[0].code,'ENDPOINT_PLAN_EXPIRED')
  assert.deepEqual(calls.map(call=>call.action),['openstack-endpoint-preview'])
})

test('endpoint lookup is local-worker only', async t => {
  const {fleet,request} = fixture(t)
  let reached = false
  fleet.legacy.bridge = new SshBridge({transport:()=>{reached=true}})
  assert.equal((await request('GET')).data.errors[0].code,'ENDPOINT_CONFIG_UNREADABLE')
  await assert.rejects(fleet.legacy.bridge.invoke('openstack-endpoint-preview'),/不支援/)
  assert.equal(reached,false)
})
