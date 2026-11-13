import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {request} from 'node:http'
import {createApi} from '../server/server.mjs'
import {createLanGateway,privateIPv4,onboardingPeerAllowed} from '../server/lan.mjs'

function http(port,path,headers={},body,method=body===undefined?'GET':'POST') {
  return new Promise((ok,fail)=>{
    const req=request({host:'127.0.0.1',port,path,method,headers:{Host:'10.23.0.1:5373',...headers}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>ok({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}))
    });req.on('error',fail);req.end(body)
  })
}
test('LAN API opens without a code or cookie and retains Host/Origin/CSRF restrictions',async t=>{
  let calls=0
  const api=createApi({state:()=>({synthetic:true}),refresh:async()=>{calls++;return {synthetic:true}},readConfigDrive:async()=>({syntheticConfig:true})},{port:0,lanHosts:['10.23.0.1']})
  await new Promise(ok=>api.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>api.close(ok)))
  const port=api.address().port,headers={'Content-Type':'application/json',Origin:'http://10.23.0.1:5373'}
  assert.equal((await http(port,'/demo-api/state')).status,200)
  assert.equal((await http(port,'/demo-api/configdrive/read',headers,'{}')).status,403)
  const boot=await http(port,'/demo-api/bootstrap',headers),value=JSON.parse(boot.text)
  assert.equal(boot.status,200);assert.equal(value.state.synthetic,true);assert.equal(calls,0)
  assert.equal(boot.headers['set-cookie'],undefined)
  const protectedHeaders={...headers,'X-Demo-CSRF':value.csrf}
  assert.equal((await http(port,'/demo-api/refresh',headers,'{}')).status,403)
  assert.equal((await http(port,'/demo-api/refresh',protectedHeaders,'{}')).status,200)
  const config=await http(port,'/demo-api/configdrive/read',protectedHeaders,'{}')
  assert.equal(config.status,200);assert.equal(JSON.parse(config.text).syntheticConfig,true)
  assert.equal(calls,1)
  assert.equal((await http(port,'/demo-api/state',{...headers,Host:'attacker.invalid'})).status,403)
  assert.equal((await http(port,'/demo-api/state',{...headers,Origin:'http://10.23.0.2:5373'})).status,403)
  assert.equal((await http(port,'/demo-api/login',protectedHeaders,'{}')).status,404)
})
test('LAN gateway serves only bundled public files, proxies API protection and denies project/private/traversal paths',async t=>{
  const root=mkdtempSync(join(tmpdir(),'aidc-lan-')),dist=join(root,'dist');mkdirSync(join(dist,'assets'),{recursive:true})
  writeFileSync(join(dist,'index.html'),'<p>SYN PUBLIC</p>');writeFileSync(join(dist,'assets','app.js'),'// SYN PUBLIC JS')
  mkdirSync(join(root,'.state'));writeFileSync(join(root,'.state','demo.sqlite'),'SYN PRIVATE')
  const api=createApi({state:()=>({synthetic:true})},{port:0,lanHosts:['10.23.0.1']})
  await new Promise(ok=>api.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>api.close(ok)))
  const gateway=createLanGateway({folder:dist,addresses:['10.23.0.1'],apiPort:api.address().port})
  await new Promise(ok=>gateway.listen(0,'127.0.0.1',ok));t.after(()=>new Promise(ok=>gateway.close(ok)))
  const port=gateway.address().port
  assert.equal((await http(port,'/')).status,200);assert.equal((await http(port,'/assets/app.js')).status,200)
  for(const path of ['/.state/demo.sqlite','/server/pilot-config.mjs','/private/keys','/assets/%2e%2e%2f%2e%2e%2f.state/demo.sqlite']) {
    const reply=await http(port,path);assert.equal(reply.status,404);assert.equal(reply.text.includes('SYN PRIVATE'),false)
  }
  assert.equal((await http(port,'/',{Host:'attacker.invalid'})).status,403)
  assert.equal((await http(port,'/demo-api/bootstrap')).status,200)
  assert.equal((await http(port,'/demo-api/bootstrap',{Origin:'https://evil.invalid'})).status,403)
})
test('only canonical RFC1918 IPv4 addresses count as LAN peers',()=>{
  for(const ip of ['10.1.2.3','172.16.0.1','172.31.0.1','192.168.1.2'])assert.equal(privateIPv4(ip),true)
  for(const ip of ['8.8.8.8','172.32.0.1','169.254.1.1','127.0.0.1','10..0.1','10.999.0.1',undefined])assert.equal(privateIPv4(ip),false)
})
test('spoofed localhost Host from a real LAN peer cannot proxy credential enrollment',()=>{
  const root=mkdtempSync(join(tmpdir(),'aidc-enrollment-peer-'))
  writeFileSync(join(root,'index.html'),'SYN PUBLIC')
  const gateway=createLanGateway({folder:root,addresses:['192.168.100.29']})
  let status=null,body=''
  gateway.emit('request',{socket:{remoteAddress:'::ffff:192.168.100.55'},headers:{host:'localhost:5373'},url:'/demo-api/onboarding/execute',method:'POST'},
    {writeHead:code=>{status=code},end:text=>{body=text??''}})
  assert.equal(status,403);assert.ok(body.includes('Enrollment'))
  assert.equal(onboardingPeerAllowed('::ffff:127.0.0.1'),true)
  assert.equal(onboardingPeerAllowed('192.168.100.55'),false)
})
