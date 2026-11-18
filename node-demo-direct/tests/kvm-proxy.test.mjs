import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from 'node:net'
import {createServer,request} from 'node:http'
import {Readable} from 'node:stream'
import {createHash,randomUUID} from 'node:crypto'
import {createApi,kvmTarget} from '../server/server.mjs'
import {createLanGateway} from '../server/lan.mjs'
import {createKvmRelay,parseBmcOrigin} from '../server/kvm-proxy.mjs'

// Synthetic only: a 127.0.0.1 fake BMC over plain TCP stands in for wss://<bmc>/kvm/0.
const USER='syn-operator',PASS='syn-secret-pw',KEY='dGhlIHNhbXBsZSBub25jZQ==',ORIGIN='http://127.0.0.1:5373'
const accept=key=>createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
const listen=(t,server)=>new Promise(ok=>server.listen(0,'127.0.0.1',()=>{t.after(()=>new Promise(done=>{server.closeAllConnections?.();server.close(done)}));ok(server.address().port)}))
async function until(fn,ms=3000){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw new Error('condition not reached');await new Promise(r=>setTimeout(r,10))}}

async function fakeBmc(t) {
  const log={sessions:[],deletes:[],upgrades:[]},mode={non101:false},sockets=new Set()
  const server=createServer((req,res)=>{
    const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
      if(req.method==='POST'&&req.url==='/redfish/v1/SessionService/Sessions') {
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));log.sessions.push(body)
        if(body.UserName!==USER||body.Password!==PASS){res.writeHead(401,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'SYN-BODY rejected '+body.Password}))}
        const id='s'+log.sessions.length
        res.writeHead(201,{'X-Auth-Token':'tok-'+id,Location:'/redfish/v1/SessionService/Sessions/'+id,'Content-Type':'application/json'});return res.end('{}')
      }
      if(req.method==='DELETE'){log.deletes.push({url:req.url,token:req.headers['x-auth-token']});res.writeHead(204);return res.end()}
      res.writeHead(404);res.end()
    })
  })
  server.on('upgrade',(req,socket,head)=>{
    sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket))
    log.upgrades.push({url:req.url,headers:req.headers})
    if(mode.non101)return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept(req.headers['sec-websocket-key'])+
      '\r\nX-Auth-Token: '+req.headers['x-auth-token']+'\r\nSet-Cookie: syn-bmc-cookie=hidden\r\n\r\nRFB 003.008\n')
    if(head.length)socket.write(head)
    socket.pipe(socket)
  })
  t.after(()=>{for(const s of sockets)s.destroy()})
  const port=await listen(t,server)
  return {log,mode,port,origin:'https://127.0.0.1:'+port}
}
// Plain TCP instead of TLS; `fingerprints` simulates the certificate seen per connection.
function plainConnect(fingerprints=()=> 'SYN-FP-1') {
  return ({host,port})=>new Promise((ok,no)=>{const s=connect(port,host);s.once('connect',()=>ok({socket:s,fingerprint:fingerprints()}));s.once('error',no)})
}
function http(port,path,headers={},body,method=body===undefined?'GET':'POST') {
  return new Promise((ok,fail)=>{
    const req=request({host:'127.0.0.1',port,path,method,headers:{Host:'127.0.0.1:5373',...headers}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>ok({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}))
    });req.on('error',fail);req.end(body)
  })
}
function upgrade(port,path,headers={},extra='') {
  return new Promise(ok=>{
    const socket=connect(port,'127.0.0.1');let buf=Buffer.alloc(0),done=false
    const finish=()=>{
      if(done)return;done=true;socket.off('data',data);socket.pause()
      const i=buf.indexOf('\r\n\r\n'),text=buf.toString('latin1')
      ok({socket,status:i<0?0:Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]??0),head:i<0?text:buf.subarray(0,i+4).toString('latin1'),rest:i<0?Buffer.alloc(0):buf.subarray(i+4)})
    }
    const data=c=>{buf=Buffer.concat([buf,c]);if(buf.includes('\r\n\r\n'))finish()}
    socket.on('data',data);socket.once('close',finish);socket.on('error',()=>finish())
    socket.once('connect',()=>socket.write('GET '+path+' HTTP/1.1\r\n'+Object.entries({Host:'127.0.0.1:5373',Upgrade:'websocket',Connection:'Upgrade','Sec-WebSocket-Key':KEY,'Sec-WebSocket-Version':'13',...headers}).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n'+extra))
  })
}
function collect(socket,initial,length) {
  return new Promise((ok,no)=>{
    let buf=initial;if(buf.length>=length)return ok(buf)
    const data=c=>{buf=Buffer.concat([buf,c]);if(buf.length>=length){socket.off('data',data);ok(buf)}}
    socket.on('data',data);socket.once('close',()=>no(new Error('closed early')));socket.resume()
  })
}
async function apiRig(t,{relay,auth}={}) {
  const bmc=await fakeBmc(t),A=randomUUID(),B=randomUUID()
  const controllers=new Map([A,B].map(id=>[id,{profile:{nodeUuid:id,bmcAddress:bmc.origin,verifyCa:false}}]))
  const fleet={controllers,forNode(id=A){if(!controllers.has(id))throw new Error('missing');return {state:()=>({synthetic:true})}}}
  const kvm=relay??createKvmRelay({connectTls:plainConnect()})
  const api=createApi(fleet,{port:0,kvm,auth})
  t.after(()=>kvm.shutdown(500))
  const port=await listen(t,api)
  const csrf=JSON.parse((await http(port,'/demo-api/bootstrap',{Origin:ORIGIN,...(auth?{Cookie:'syn-a'}:{})})).text).csrf
  const headers=node=>({'Content-Type':'application/json',Origin:ORIGIN,'X-Demo-CSRF':csrf,'X-Demo-Node':node})
  const session=(node=A,body={username:USER,password:PASS})=>http(port,'/demo-api/kvm/session',headers(node),JSON.stringify(body))
  return {bmc,A,B,controllers,kvm,api,port,csrf,headers,session}
}

const post=(r,action,node=r.A,headers={})=>http(r.port,'/demo-api/kvm/'+action,{...r.headers(node),...headers},'{}')

test('session plus stream relays raw bytes, filters upstream token headers and retains login on disconnect',async t=>{
  const r=await apiRig(t)
  const reply=await r.session(),value=JSON.parse(reply.text)
  assert.equal(reply.status,200);assert.match(value.ticket,/^[0-9a-f]{64}$/);assert.equal(value.bmcHost,'127.0.0.1')
  assert.ok(Date.parse(value.expiresAt)>Date.now());assert.equal(reply.text.includes(PASS),false);assert.equal(reply.text.includes('tok-'),false)
  assert.deepEqual(r.bmc.log.sessions,[{UserName:USER,Password:PASS}])
  const ws=await upgrade(r.port,'/demo-api/kvm/stream?ticket='+value.ticket,{Origin:ORIGIN,Cookie:'syn-cookie=1','Sec-WebSocket-Protocol':'binary','Sec-WebSocket-Extensions':'permessage-deflate'},'EARLY')
  t.after(()=>ws.socket.destroy())
  assert.equal(ws.status,101);assert.ok(ws.head.includes('Sec-WebSocket-Accept: '+accept(KEY)))
  assert.doesNotMatch(ws.head,/tok-|syn-bmc-cookie|X-Auth-Token/i)
  // BMC bytes after its head plus the browser's `head` bytes (echoed) arrive first.
  const greeting='RFB 003.008\nEARLY'
  assert.equal((await collect(ws.socket,ws.rest,greeting.length)).toString('latin1'),greeting)
  const binary=Buffer.from([0,1,2,0x0d,0x0a,0xff,0x80])
  ws.socket.write(binary)
  assert.deepEqual(await collect(ws.socket,Buffer.alloc(0),binary.length),binary)
  const sent=r.bmc.log.upgrades[0]
  assert.equal(sent.url,'/kvm/0');assert.equal(sent.headers['x-auth-token'],'tok-s1');assert.equal(sent.headers['sec-websocket-key'],KEY)
  assert.equal(sent.headers['sec-websocket-protocol'],'binary');assert.equal(sent.headers.host,'127.0.0.1:'+r.bmc.port)
  for(const k of ['cookie','origin','sec-websocket-extensions','x-demo-csrf'])assert.equal(sent.headers[k],undefined,k)
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket='+value.ticket,{Origin:ORIGIN})).status,403)
  assert.equal(r.bmc.log.deletes.length,0)
  ws.socket.destroy()
  await until(()=>r.kvm.stats().relays===0)
  assert.equal(r.bmc.log.deletes.length,0)
  assert.equal(JSON.parse((await post(r,'status')).text).retained,true)
  const fresh=JSON.parse((await post(r,'resume')).text)
  assert.notEqual(fresh.ticket,value.ticket)
  assert.equal(r.bmc.log.sessions.length,1)
  assert.equal((await post(r,'logout')).status,200)
  assert.deepEqual(r.bmc.log.deletes,[{url:'/redfish/v1/SessionService/Sessions/s1',token:'tok-s1'}])
  assert.equal(JSON.parse((await post(r,'resume')).text).code,'KVM_LOGIN_REQUIRED')
})

test('a ticket bound to node A cannot open node B and is consumed; changed BMC profile also refuses',async t=>{
  const r=await apiRig(t)
  const first=JSON.parse((await r.session(r.A)).text).ticket
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?node='+r.B+'&ticket='+first,{Origin:ORIGIN})).status,403)
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?node='+r.A+'&ticket='+first,{Origin:ORIGIN})).status,403)
  assert.equal(r.bmc.log.deletes.length,0)
  const second=JSON.parse((await r.session(r.A)).text).ticket
  r.controllers.get(r.A).profile={...r.controllers.get(r.A).profile,bmcAddress:'https://192.0.2.10'}
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket='+second,{Origin:ORIGIN})).status,403)
  await until(()=>r.bmc.log.deletes.length===2)
  assert.equal(r.bmc.log.upgrades.length,0)
  for(const path of ['/demo-api/kvm/stream','/demo-api/kvm/stream?ticket='+'0'.repeat(64),'/demo-api/state'])assert.notEqual((await upgrade(r.port,path,{Origin:ORIGIN})).status,101)
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket=x',{Origin:'https://evil.invalid'})).status,403)
})

test('unused tickets expire without deleting the retained session',async t=>{
  const bmc=await fakeBmc(t),kvm=createKvmRelay({connectTls:plainConnect(),ttlMs:60})
  t.after(()=>kvm.shutdown(200))
  const ticket=await kvm.createSession({bmcOrigin:bmc.origin,verifyCa:false,username:USER,password:PASS,nodeUuid:'node-a'})
  assert.equal(Date.parse(ticket.expiresAt)-Date.now()<=60,true)
  assert.equal(kvm.stats().tickets,1)
  await until(()=>kvm.stats().tickets===0)
  assert.equal(bmc.log.deletes.length,0)
  const binding={bmcOrigin:bmc.origin,verifyCa:false,nodeUuid:'node-a'}
  const other=await kvm.resumeSession(binding)
  await kvm.close(other.ticket);await kvm.close(other.ticket)
  assert.equal(bmc.log.deletes.length,0)
  await kvm.logout(binding)
  assert.equal(bmc.log.deletes.length,1)
})

test('BMC 401 maps to a fixed message without echoing credentials or the BMC body',async t=>{
  const r=await apiRig(t),lines=[],saved={}
  for(const k of ['log','error','warn','info','debug']){saved[k]=console[k];console[k]=(...a)=>lines.push(a.map(String).join(' '))}
  let reply
  try {reply=await r.session(r.A,{username:USER,password:'syn-wrong-pw'})} finally {Object.assign(console,saved)}
  assert.equal(reply.status,409);assert.equal(JSON.parse(reply.text).error,'BMC 帳號或密碼錯誤')
  for(const text of [reply.text,...lines])for(const secret of ['syn-wrong-pw',PASS,'SYN-BODY',USER])assert.equal(text.includes(secret),false,secret)
  assert.equal(r.kvm.stats().tickets,0)
  await assert.rejects(createKvmRelay({connectTls:()=>new Promise(()=>{}),timeoutMs:50}).createSession({bmcOrigin:r.bmc.origin,verifyCa:false,username:USER,password:PASS,nodeUuid:'n'}),{message:'BMC 無法連線（KVM_TIMEOUT）'})
  await assert.rejects(createKvmRelay({connectTls:()=>Promise.reject(Object.assign(new Error('connect ECONNREFUSED '+PASS),{code:'ECONNREFUSED'}))}).createSession({bmcOrigin:r.bmc.origin,verifyCa:false,username:USER,password:PASS,nodeUuid:'n'}),{message:'BMC 無法連線（ECONNREFUSED）'})
})

test('an unauthorized BMC upgrade drops the session; a changed certificate never receives the token',async t=>{
  const r=await apiRig(t)
  r.bmc.mode.non101=true
  const ticket=JSON.parse((await r.session()).text).ticket
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket='+ticket,{Origin:ORIGIN})).status,401)
  await until(()=>r.bmc.log.deletes.length===1)
  assert.equal(JSON.parse((await post(r,'status')).text).code,'KVM_LOGIN_REQUIRED')
  assert.equal(JSON.parse((await post(r,'resume')).text).code,'KVM_LOGIN_REQUIRED')
  let n=0
  const pinned=createKvmRelay({connectTls:plainConnect(()=>++n===1?'SYN-FP-1':'SYN-FP-OTHER')})
  const r2=await apiRig(t,{relay:pinned})
  const t2=JSON.parse((await r2.session()).text).ticket
  assert.equal((await upgrade(r2.port,'/demo-api/kvm/stream?ticket='+t2,{Origin:ORIGIN})).status,401)
  await new Promise(ok=>setTimeout(ok,100))
  assert.equal(r2.bmc.log.upgrades.length,0);assert.equal(r2.bmc.log.deletes.length,0)
})

test('HTTP API requires CSRF, a loopback peer and a localhost Host for KVM credentials',async t=>{
  const r=await apiRig(t)
  const body=JSON.stringify({username:USER,password:PASS})
  assert.equal((await http(r.port,'/demo-api/kvm/session',{'Content-Type':'application/json',Origin:ORIGIN,'X-Demo-Node':r.A},body)).status,403)
  assert.equal((await r.session(r.A,{username:USER,password:PASS,host:'https://192.0.2.1'})).status,409)
  assert.equal((await r.session(r.A,{username:USER,password:'x'.repeat(129)})).status,409)
  assert.equal(r.bmc.log.sessions.length,0)
  const fake=(remoteAddress,host)=>new Promise(ok=>{
    const req=Object.assign(Readable.from([Buffer.from(body)]),{method:'POST',url:'/demo-api/kvm/session',socket:{remoteAddress},
      headers:{host,'x-demo-csrf':r.csrf,'content-type':'application/json','x-demo-node':r.A}})
    r.api.emit('request',req,{writeHead(status){this.status=status},end(text){ok({status:this.status,text})}})
  })
  const lan=await fake('::ffff:192.168.100.55','127.0.0.1:5373')
  assert.equal(lan.status,403);assert.match(JSON.parse(lan.text).error,/KVM/)
  assert.equal((await fake('127.0.0.1','10.23.0.1:5373')).status,403)
  assert.equal(r.bmc.log.sessions.length,0)
  assert.equal((await http(r.port,'/demo-api/kvm/close',r.headers(r.A),JSON.stringify({ticket:'0'.repeat(64)}))).status,200)
  assert.equal((await http(r.port,'/demo-api/kvm/close',r.headers(r.A),JSON.stringify({ticket:'bad'}))).status,409)
})

test('LAN gateway relays only the KVM stream upgrade and only for loopback peers',async t=>{
  const r=await apiRig(t),root=mkdtempSync(join(tmpdir(),'aidc-kvm-lan-'))
  writeFileSync(join(root,'index.html'),'SYN PUBLIC')
  const gateway=createLanGateway({folder:root,addresses:['10.23.0.1'],apiPort:r.port})
  const port=await listen(t,gateway)
  for(const path of ['/demo-api/state','/demo-api/kvm/streamx','/','/kvm/0']) {
    const reply=await upgrade(port,path,{Origin:ORIGIN});assert.equal(reply.status,0,path);assert.equal(reply.head,'')
  }
  const ticket=JSON.parse((await r.session()).text).ticket
  const ws=await upgrade(port,'/demo-api/kvm/stream?ticket='+ticket,{Origin:ORIGIN},'EARLY')
  t.after(()=>ws.socket.destroy())
  assert.equal(ws.status,101)
  assert.equal((await collect(ws.socket,ws.rest,17)).toString('latin1'),'RFB 003.008\nEARLY')
  ws.socket.write('PING');assert.equal((await collect(ws.socket,Buffer.alloc(0),4)).toString(),'PING')
  ws.socket.destroy();await until(()=>r.kvm.stats().relays===0)
  assert.equal(r.bmc.log.deletes.length,0)
  let status=null,body=''
  gateway.emit('request',{socket:{remoteAddress:'::ffff:192.168.100.55'},headers:{host:'10.23.0.1:5373'},url:'/demo-api/kvm/session',method:'POST'},
    {writeHead:code=>{status=code},end:text=>{body=text??''}})
  assert.equal(status,403);assert.ok(body.includes('KVM'))
  const socket={destroyed:false,text:'',on(){},end(text){this.text=text},destroy(){this.destroyed=true}}
  gateway.emit('upgrade',{method:'GET',url:'/demo-api/kvm/stream?ticket='+'0'.repeat(64),headers:{host:'10.23.0.1:5373'},rawHeaders:[],socket:{remoteAddress:'::ffff:192.168.100.55'}},socket,Buffer.alloc(0))
  assert.match(socket.text,/^HTTP\/1\.1 403/)
})

test('BMC origin and node profile resolution refuse non-HTTPS, paths and credentials',()=>{
  assert.deepEqual(parseBmcOrigin('https://192.168.1.244'),{origin:'https://192.168.1.244',host:'192.168.1.244',port:443,hostHeader:'192.168.1.244',servername:undefined})
  assert.equal(parseBmcOrigin('https://bmc.example.test:8443').servername,'bmc.example.test')
  for(const bad of ['http://192.168.1.244','https://192.168.1.244/kvm','https://u:p@192.168.1.244','https://192.168.1.244/?a=1','not a url'])assert.throws(()=>parseBmcOrigin(bad),/BMC 位址無效/)
  const legacy={profile:{nodeUuid:'n1',bmcUrl:'https://192.168.1.243/#/console/kvm'}}
  assert.deepEqual(kvmTarget(legacy),{nodeUuid:'n1',bmcOrigin:'https://192.168.1.243',verifyCa:true})
  assert.equal(kvmTarget({profile:{nodeUuid:'n2',bmcAddress:'https://192.168.1.244',bmcUrl:'https://192.168.1.1',verifyCa:false}}).bmcOrigin,'https://192.168.1.244')
  assert.throws(()=>kvmTarget({profile:{nodeUuid:'n3',bmcUrl:''}}),/BMC HTTPS/)
  assert.throws(()=>kvmTarget({controllers:new Map()},'missing'),/找不到/)
})

test('review fixes: echoed node, gateway peer marker, parallel cap and browser half-close teardown',async t=>{
  const r=await apiRig(t)
  // Session reply names the bound node so the UI can reject a mismatch.
  const first=JSON.parse((await r.session(r.B)).text)
  assert.equal(first.nodeUuid,r.B)
  await r.kvm.close(first.ticket)
  // A request relayed by the LAN gateway carries the real peer; a non-loopback marker is refused.
  const viaGateway=await http(r.port,'/demo-api/kvm/session',{...r.headers(r.A),'x-demo-gateway-peer':'192.168.100.55'},JSON.stringify({username:USER,password:PASS}))
  assert.equal(viaGateway.status,403)
  const sessionsBefore=r.bmc.log.sessions.length
  const issued=JSON.parse((await r.session()).text)
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket='+issued.ticket,{Origin:ORIGIN,'x-demo-gateway-peer':'10.0.0.9'})).status,403)
  assert.equal(r.bmc.log.sessions.length,sessionsBefore+1)
  // The live cap is reserved before the BMC round-trip, so parallel requests cannot exceed it.
  const capped=createKvmRelay({connectTls:plainConnect(),maxLive:2})
  t.after(()=>capped.shutdown(500))
  const results=await Promise.allSettled([1,2,3,4].map(i=>capped.createSession({bmcOrigin:r.bmc.origin,verifyCa:false,username:USER,password:PASS,nodeUuid:r.A+i})))
  assert.equal(results.filter(x=>x.status==='fulfilled').length,2)
  // Browser FIN tears down both sockets and retains the Redfish session.
  const live=JSON.parse((await r.session()).text)
  const ws=await upgrade(r.port,'/demo-api/kvm/stream?ticket='+live.ticket,{Origin:ORIGIN})
  assert.equal(ws.status,101)
  const deletes=r.bmc.log.deletes.length
  ws.socket.end()
  await until(()=>r.kvm.stats().relays===0)
  assert.equal(r.bmc.log.deletes.length,deletes)
})

test('idle timer resets on reuse and deletes exactly at fifteen minutes of idle time',async t=>{
  let time=0
  const timers=new Map()
  const kvm=createKvmRelay({connectTls:plainConnect(),now:()=>time,
    scheduleIdle(fn,delay){const id=Symbol();timers.set(id,{fn,at:time+delay});return id},
    cancelIdle:id=>timers.delete(id)})
  const bmc=await fakeBmc(t), target={bmcOrigin:bmc.origin,verifyCa:false,nodeUuid:'n'}
  t.after(()=>kvm.shutdown())
  const advance=ms=>{
    time+=ms
    for(const [id,timer] of timers)if(timer.at<=time){timers.delete(id);timer.fn()}
  }
  await kvm.close((await kvm.createSession({...target,username:USER,password:PASS})).ticket)
  advance(14*60_000)
  await kvm.close((await kvm.resumeSession(target)).ticket)
  advance(15*60_000-1)
  assert.equal(kvm.sessionStatus(target).retained,true)
  assert.equal(bmc.log.deletes.length,0)
  advance(1)
  await until(()=>bmc.log.deletes.length===1)
  await assert.rejects(kvm.resumeSession(target),{code:'KVM_LOGIN_REQUIRED'})
})

test('eight retained sessions evict least recent use and shutdown logs out those still retained',async t=>{
  const bmc=await fakeBmc(t),kvm=createKvmRelay({connectTls:plainConnect()})
  t.after(()=>kvm.shutdown())
  const target=i=>({bmcOrigin:bmc.origin,verifyCa:false,nodeUuid:'node-'+i})
  const login=async i=>kvm.close((await kvm.createSession({...target(i),username:USER,password:PASS})).ticket)
  for(let i=0;i<8;i++)await login(i)
  await kvm.close((await kvm.resumeSession(target(0))).ticket)
  await login(8)
  await until(()=>bmc.log.deletes.length===1)
  assert.equal(bmc.log.deletes[0].token,'tok-s2')
  assert.equal(kvm.stats().sessions,8)
  assert.equal(kvm.sessionStatus(target(0)).retained,true)
  await kvm.shutdown()
  assert.equal(kvm.stats().sessions,0)
  assert.equal(new Set(bmc.log.deletes.map(d=>d.token)).size,9)
})

test('profile changes and deleted nodes invalidate retained logins without a WebSocket',async t=>{
  const r=await apiRig(t)
  assert.equal((await r.session(r.A)).status,200)
  assert.equal((await r.session(r.B)).status,200)
  r.controllers.delete(r.A)
  r.controllers.get(r.B).profile.bmcAddress='https://192.0.2.10'
  // Any retained-session lookup revalidates all retained bindings.
  assert.equal(JSON.parse((await post(r,'resume',r.B)).text).code,'KVM_LOGIN_REQUIRED')
  await until(()=>r.bmc.log.deletes.length===2)
  assert.equal(r.kvm.stats().sessions,0)
})

test('resume rechecks certificate pin before issuing a ticket without sending the old token',async t=>{
  let pin='SYN-FIRST'
  const relay=createKvmRelay({connectTls:plainConnect(()=>pin)})
  const r=await apiRig(t,{relay})
  assert.equal((await r.session()).status,200)
  pin='SYN-REPLACEMENT'
  assert.equal(JSON.parse((await post(r,'resume')).text).code,'KVM_LOGIN_REQUIRED')
  assert.equal(relay.stats().sessions,0)
  await relay.shutdown()
  assert.equal(r.bmc.log.upgrades.length,0)
  assert.equal(r.bmc.log.deletes.length,0)
})

test('retention routes and stream tickets are scoped to the authenticated Demo operator',async t=>{
  const auth={getSessionFromRequest(req){
    const cookie=req.headers.cookie
    return ['syn-a','syn-b'].includes(cookie)?{username:cookie,csrf:'csrf-'+cookie}:null
  }}
  const r=await apiRig(t,{auth})
  for(const action of ['status','resume','logout']){
    assert.equal((await post(r,action)).status,401)
    assert.equal((await post(r,action,r.A,{Cookie:'syn-a','X-Demo-CSRF':'wrong'})).status,403)
    assert.equal((await post(r,action,r.A,{Cookie:'syn-a','X-Demo-Gateway-Peer':'192.0.2.44'})).status,403)
  }
  const a={Cookie:'syn-a'}, b={Cookie:'syn-b','X-Demo-CSRF':'csrf-syn-b'}
  const login=await http(r.port,'/demo-api/kvm/session',{...r.headers(r.A),...a},JSON.stringify({username:USER,password:PASS}))
  assert.equal(login.status,200)
  const {ticket}=JSON.parse(login.text)
  assert.equal(JSON.parse((await post(r,'status',r.A,b)).text).retained,false)
  assert.equal(JSON.parse((await post(r,'resume',r.A,b)).text).code,'KVM_LOGIN_REQUIRED')
  assert.equal((await post(r,'logout',r.A,b)).status,200)
  assert.equal((await upgrade(r.port,'/demo-api/kvm/stream?ticket='+ticket,{Origin:ORIGIN,...b})).status,403)
  const ws=await upgrade(r.port,'/demo-api/kvm/stream?ticket='+ticket,{Origin:ORIGIN,...a})
  t.after(()=>ws.socket.destroy())
  assert.equal(ws.status,101)
  assert.equal((await post(r,'logout',r.A,a)).status,200)
  assert.equal(r.kvm.stats().relays,0)
  assert.equal(r.bmc.log.deletes.length,1)
})
