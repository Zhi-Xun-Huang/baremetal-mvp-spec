import http from 'node:http'
import {networkInterfaces} from 'node:os'
import {resolve,sep,extname} from 'node:path'
import {readFileSync,realpathSync,statSync} from 'node:fs'
import {isIP,connect} from 'node:net'
import {refuseUpgrade} from './kvm-proxy.mjs'

export function privateIPv4(address) {
  if(typeof address!=='string'||isIP(address)!==4)return false
  const parts=address?.split('.').map(Number)
  return parts?.length===4 && parts.every(n=>Number.isInteger(n)&&n>=0&&n<=255)
    && (parts[0]===10 || (parts[0]===172&&parts[1]>=16&&parts[1]<=31) || (parts[0]===192&&parts[1]===168))
}
export function lanAddresses() {
  return [...new Set(Object.values(networkInterfaces()).flat().filter(n=>n&&!n.internal&&n.family==='IPv4'&&privateIPv4(n.address)).map(n=>n.address))]
}
export function onboardingPeerAllowed(peer){return ['127.0.0.1','::1'].includes(peer?.replace(/^::ffff:/,''))}
// Forwarded-* headers are kept only from a configured TLS-terminating proxy; from
// anyone else they are dropped so a LAN client cannot claim an HTTPS front end.
function forwardedHeaders(headers,peer,trustedProxies){
  if(trustedProxies.includes(peer))return {...headers}
  return Object.fromEntries(Object.entries(headers).filter(([k])=>!k.startsWith('x-forwarded-')))
}
const viaHttpsProxy=(headers,peer,trustedProxies)=>trustedProxies.includes(peer)&&String(headers['x-forwarded-proto']??'').split(',')[0].trim().toLowerCase()==='https'
// extraHosts: exact Host values a reverse proxy forwards (e.g. 'bmaas.example'); no port appended.
// trustedProxies: proxy IPs whose X-Forwarded-Proto=https lets enrollment and KVM through
// (BMC credentials then travel over TLS to that proxy). Empty keeps loopback-only.
export function createLanGateway({folder,addresses,port=5373,apiPort=5380,extraHosts=[],trustedProxies=[]}) {
  const root=realpathSync(folder),hosts=new Set([...['127.0.0.1','localhost',...addresses].map(ip=>ip+':'+port),...extraHosts])
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'}
  const gateway=http.createServer((req,res)=>{
    const peer=req.socket.remoteAddress?.replace(/^::ffff:/,'')
    const privatePeer=peer==='127.0.0.1'||peer==='::1'||privateIPv4(peer)
    let path
    try {path=decodeURIComponent(new URL(req.url,'http://localhost').pathname)} catch {res.writeHead(400);res.end();return}
    // IPA report uploads arrive via the report proxy with an IP Host; the bearer
    // token is their only credential, checked by the API's report receiver.
    if(path.startsWith('/ipa-reports/v1/')&&privatePeer&&req.method==='POST') {
      const proxy=http.request({host:'127.0.0.1',port:apiPort,path:req.url,method:'POST',headers:{...forwardedHeaders(req.headers,peer,trustedProxies),'x-demo-gateway-peer':peer}},reply=>{
        res.writeHead(reply.statusCode??502,reply.headers);reply.pipe(res)
      })
      proxy.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
      req.on('aborted',()=>proxy.destroy());req.pipe(proxy);return
    }
    if(!hosts.has(req.headers.host)||!privatePeer) {res.writeHead(403);res.end('LAN access only');return}
    const secureFront=onboardingPeerAllowed(req.socket.remoteAddress)||viaHttpsProxy(req.headers,peer,trustedProxies)
    if(path.startsWith('/demo-api/onboarding/')&&!secureFront){res.writeHead(403);res.end('Enrollment requires a local encrypted/private transport');return}
    if(path==='/demo-api/kvm/session'&&!secureFront){res.writeHead(403);res.end('KVM requires a local connection on the Demo host; BMC credentials never cross LAN HTTP');return}
    if(path==='/demo-api'||path.startsWith('/demo-api/')) {
      // Overwrite any client-supplied marker so the API sees the real LAN peer.
      const proxy=http.request({host:'127.0.0.1',port:apiPort,path:req.url,method:req.method,headers:{...forwardedHeaders(req.headers,peer,trustedProxies),'x-demo-gateway-peer':peer}},reply=>{
        res.writeHead(reply.statusCode??502,reply.headers);reply.pipe(res)
      })
      proxy.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end('API unavailable')})
      req.on('aborted',()=>proxy.destroy());req.pipe(proxy);return
    }
    if(!['GET','HEAD'].includes(req.method)||!(path==='/'||path==='/index.html'||path.startsWith('/assets/'))||path.includes('\\')||path.includes('\0')) {res.writeHead(404);res.end();return}
    try {
      const file=realpathSync(resolve(root,'.'+(path==='/'?'/index.html':path)))
      if(!file.startsWith(root+sep)||!types[extname(file)]||!statSync(file).isFile())throw new Error('Not public')
      const bytes=readFileSync(file)
      res.writeHead(200,{'Content-Type':types[extname(file)],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"frame-ancestors 'none'"})
      res.end(req.method==='HEAD'?undefined:bytes)
    } catch {res.writeHead(404);res.end()}
  })
  // Only the KVM stream may upgrade. It is relayed as raw TCP to the local API,
  // which re-applies the Host/Origin allowlist and consumes the one-time ticket.
  // Loopback peers only: the ticket is issued to loopback and RFB keystrokes
  // must not cross LAN HTTP either.
  gateway.on('upgrade',(req,socket,head)=>{
    socket.on('error',()=>{})
    let path
    try {path=new URL(req.url,'http://localhost').pathname} catch {}
    if(req.method!=='GET'||path!=='/demo-api/kvm/stream')return socket.destroy()
    const peer=req.socket.remoteAddress?.replace(/^::ffff:/,'')
    if(!hosts.has(req.headers.host)||!(peer==='127.0.0.1'||peer==='::1'||privateIPv4(peer))||!(onboardingPeerAllowed(req.socket.remoteAddress)||viaHttpsProxy(req.headers,peer,trustedProxies)))return refuseUpgrade(socket,403)
    const upstream=connect(apiPort,'127.0.0.1')
    upstream.on('error',()=>{upstream.destroy();socket.destroy()})
    socket.once('close',()=>upstream.destroy());upstream.once('close',()=>socket.destroy())
    upstream.once('connect',()=>{
      const keepForwarded=trustedProxies.includes(peer)
      const lines=['GET '+req.url+' HTTP/1.1'];for(let i=0;i<req.rawHeaders.length;i+=2){const k=req.rawHeaders[i].toLowerCase();if(k!=='x-demo-gateway-peer'&&(keepForwarded||!k.startsWith('x-forwarded-')))lines.push(req.rawHeaders[i]+': '+req.rawHeaders[i+1])}
      lines.push('x-demo-gateway-peer: '+peer)
      upstream.write(lines.join('\r\n')+'\r\n\r\n');if(head?.length)upstream.write(head)
      upstream.pipe(socket);socket.pipe(upstream)
    })
  })
  return gateway
}
