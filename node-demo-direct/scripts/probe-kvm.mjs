// Bounded public-resource diagnostic only. No credentials/cookies/login/API
// mutations. TLS verification is bypassed ONLY in this one fixed public probe
// to read the self-signed device's headers, never in browser or control traffic.
import https from 'node:https'
import { mkdir, writeFile } from 'node:fs/promises'
const host='192.168.1.243'
function get(path,limit=6*1024**2){
  if(!/^\/[A-Za-z0-9_.\/-]*$/.test(path))throw new Error('Unexpected probe resource')
  return new Promise((ok,fail)=>{
    const req=https.get({hostname:host,path,port:443,rejectUnauthorized:false,headers:{'User-Agent':'AIDC-public-embedding-diagnostic'}},res=>{
      const chunks=[];let size=0
      const cert=res.socket.getPeerCertificate()
      res.on('data',b=>{size+=b.length;if(size>limit){req.destroy(new Error('Resource too large'));return}chunks.push(b)})
      res.on('end',()=>ok({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8'),certificate:{fingerprint256:cert.fingerprint256,subject:cert.subject,issuer:cert.issuer}}))
    });req.setTimeout(15000,()=>req.destroy(new Error('Probe timeout')));req.on('error',fail)
  })
}
const root=await get('/')
const assets=[...root.body.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map(m=>m[1].startsWith('/')?m[1]:'/'+m[1]).filter(p=>/^\/[A-Za-z0-9_.\/-]+\.js$/.test(p)).slice(0,6)
const bundles=[]
for(const path of assets){
  try{
    const r=await get(path)
    bundles.push({path,status:r.status,bytes:Buffer.byteLength(r.body),features:{novnc:/novnc|noVNC|RFB\(/.test(r.body),websocket:/WebSocket|websockify/.test(r.body),kvm:/console\/kvm|kvmConsole|ikvm/i.test(r.body)},
      endpointHints:[...new Set([...r.body.matchAll(/["'](\/[A-Za-z0-9_./-]*(?:kvm|vnc|websockify)[A-Za-z0-9_./-]*)["']/gi)].map(m=>m[1]))].slice(0,20)})
  }catch(error){bundles.push({path,error:error.message})}
}
const result={at:new Date().toISOString(),status:root.status,headers:Object.fromEntries(['content-security-policy','x-frame-options','strict-transport-security','content-type'].filter(k=>root.headers[k]).map(k=>[k,root.headers[k]])),
  cookieAttributes:(root.headers['set-cookie']??[]).map(c=>c.split(';').slice(1).map(a=>a.trim())),certificate:root.certificate,assets:bundles,authenticated:false,hardwareActionsExecuted:false}
await mkdir('private',{recursive:true})
await writeFile('private/kvm-embedding-diagnostic.json',JSON.stringify(result,null,2),{flag:'wx',mode:0o600})
console.log(JSON.stringify(result,null,2))
