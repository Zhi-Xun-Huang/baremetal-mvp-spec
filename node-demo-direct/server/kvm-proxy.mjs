import tls from 'node:tls'
import {isIP} from 'node:net'
import {createHash,randomBytes} from 'node:crypto'

// Embedded KVM relay (2026-10-28). The BMC UI cannot be framed, so the Demo
// creates a Redfish session with operator-typed credentials (used once, never
// stored), hands the browser a one-time ticket, and relays the browser's RFB
// WebSocket bytes to wss://<bmc>/kvm/0 unchanged. No WebSocket framing is parsed
// here: only the required 101 handshake fields are returned before piping.
// Certificate rule: the fingerprint seen when the session was created is pinned
// for that session's upgrade and DELETE (trust on first use when verifyCa=false;
// normal CA/hostname verification plus the same pin when verifyCa=true).
// Sec-WebSocket-Extensions is deliberately dropped so the BMC never negotiates
// compression the relay did not see; noVNC works without permessage-deflate.
const HEAD_LIMIT=16*1024,TIMEOUT=15_000,TTL=60_000,IDLE=15*60_000,MAX_LIVE=8,MAX_RETAINED=8,SESSIONS='/redfish/v1/SessionService/Sessions'
const NET_CODES=new Set(['KVM_TIMEOUT','ECONNREFUSED','ECONNRESET','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH','ENOTFOUND','EAI_AGAIN','EPIPE'])
const STATUS={400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',502:'Bad Gateway',503:'Service Unavailable'}
const TOKEN=/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const fail=(message,code='KVM_ERROR')=>Object.assign(new Error(message),{code})

export function parseBmcOrigin(value) {
  let u;try{u=new URL(value)}catch{throw fail('BMC 位址無效')}
  if(u.protocol!=='https:'||u.username||u.password||!u.hostname||!['','/'].includes(u.pathname)||u.search||u.hash||String(value).replace(/\/$/,'')!==u.origin)throw fail('BMC 位址無效')
  const host=u.hostname.replace(/^\[|\]$/g,'')
  return {origin:u.origin,host,port:Number(u.port||443),hostHeader:u.host,servername:isIP(host)?undefined:host}
}
// Plain refusal for an upgrade socket; the status line is all the browser sees.
export function refuseUpgrade(socket,status=403) {
  if(socket.destroyed)return
  socket.end(`HTTP/1.1 ${status} ${STATUS[status]??'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  setTimeout(()=>socket.destroy(),1000).unref()
}
function tlsConnect({host,port,servername,verifyCa,timeoutMs}) {
  return new Promise((ok,no)=>{
    const s=tls.connect({host,port,servername,rejectUnauthorized:verifyCa,ALPNProtocols:['http/1.1']})
    const t=setTimeout(()=>{s.destroy();no(fail('timeout','KVM_TIMEOUT'))},timeoutMs)
    s.once('secureConnect',()=>{clearTimeout(t);const fingerprint=s.getPeerCertificate()?.fingerprint256
      if(!fingerprint){s.destroy();return no(fail('no certificate','KVM_PIN'))}
      ok({socket:s,fingerprint})})
    s.once('error',e=>{clearTimeout(t);s.destroy();no(e)})
  })
}
// Reads one HTTP/1.x response head. Leaves the socket paused with any extra bytes in `rest`.
export function readHead(socket,{limit=HEAD_LIMIT,timeoutMs=TIMEOUT}={}) {
  return new Promise((ok,no)=>{
    let buf=Buffer.alloc(0),finished=false
    const done=(error,value)=>{
      if(finished)return;finished=true;clearTimeout(timer)
      socket.off('data',data);socket.off('end',cut);socket.off('close',cut);socket.off('error',cut);socket.pause()
      error?no(error):ok(value)
    }
    const cut=()=>done(fail('BMC 回應中斷','KVM_CUT'))
    const data=chunk=>{
      buf=Buffer.concat([buf,chunk]);const i=buf.indexOf('\r\n\r\n')
      if(i<0||i+4>limit)return buf.length>limit?done(fail('BMC 回應標頭過大','KVM_HEAD')):undefined
      const head=buf.subarray(0,i+4),lines=head.toString('latin1').split('\r\n'),m=/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(lines[0])
      if(!m)return done(fail('BMC 回應格式無效','KVM_HEAD'))
      const headers={}
      for(const line of lines.slice(1)){const k=line.indexOf(':');if(k<1)continue;const name=line.slice(0,k).trim().toLowerCase();if(!(name in headers))headers[name]=line.slice(k+1).trim()}
      done(null,{status:Number(m[1]),headers,head,rest:buf.subarray(i+4)})
    }
    const timer=setTimeout(()=>done(fail('BMC 無法連線','KVM_TIMEOUT')),timeoutMs)
    socket.on('data',data);socket.once('end',cut);socket.once('close',cut);socket.once('error',cut)
  })
}
const certificateError=code=>code==='KVM_PIN'||/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|ERR_TLS/.test(String(code))
// The fixed error code (never the message) is appended so field failures can be diagnosed.
function connectMessage(error) {
  const code=String(error?.code??''),tag=/^[A-Z0-9_]{1,64}$/.test(code)?'（'+code+'）':''
  if(NET_CODES.has(code))return 'BMC 無法連線'+tag
  if(certificateError(code))return 'BMC 憑證無法驗證'+tag
  return 'BMC 建立工作階段失敗'+tag
}

const loginRequired=()=>fail('BMC 工作階段已失效，請重新登入。','KVM_LOGIN_REQUIRED')
const sessionKey=({operator=null,nodeUuid,origin})=>JSON.stringify([operator,nodeUuid,origin])

export function createKvmRelay({connectTls=tlsConnect,now=Date.now,ttlMs=TTL,timeoutMs=TIMEOUT,headLimit=HEAD_LIMIT,maxLive=MAX_LIVE,
  idleMs=IDLE,scheduleIdle=setTimeout,cancelIdle=clearTimeout}={}) {
  const tickets=new Map(),relays=new Map(),sessions=new Map(),logins=new Map(),pending=new Set()
  let profileCheck,profileTimer
  let stopped=false,reserved=0
  async function open(t) {
    let timer,late=false
    const attempt=Promise.resolve().then(()=>connectTls({host:t.host,port:t.port,servername:t.servername,verifyCa:t.verifyCa,timeoutMs}))
    attempt.then(c=>{if(late)c?.socket?.destroy()},()=>{})
    const conn=await Promise.race([attempt,new Promise((_,no)=>{timer=setTimeout(()=>{late=true;no(fail('timeout','KVM_TIMEOUT'))},timeoutMs)})]).finally(()=>clearTimeout(timer))
    conn.socket.on('error',()=>{})
    if(t.pin&&conn.fingerprint!==t.pin){conn.socket.destroy();throw fail('BMC 憑證與建立工作階段時不同','KVM_PIN')}
    return conn
  }
  async function call(t,method,path,headers,body) {
    const {socket,fingerprint}=await open(t)
    try {
      socket.write([`${method} ${path} HTTP/1.1`,`Host: ${t.hostHeader}`,...headers,'Connection: close',`Content-Length: ${body?Buffer.byteLength(body):0}`].join('\r\n')+'\r\n\r\n'+(body??''))
      return {...await readHead(socket,{limit:headLimit,timeoutMs}),fingerprint}
    } finally {socket.destroy()}
  }
  function dropSession(entry) {
    if(entry.dropped)return entry.dropped
    if(sessions.get(entry.key)===entry)sessions.delete(entry.key)
    cancelIdle(entry.timer)
    const p=call(entry,'DELETE',entry.location,[`X-Auth-Token: ${entry.token}`,'Accept: application/json']).then(()=>{},()=>{})
      .finally(()=>{entry.token=null;pending.delete(p)})
    entry.dropped=p;pending.add(p)
    for(const [ticket,issued] of tickets)if(issued.entry===entry)expire(ticket)
    for(const relay of relays.values())if(relay.entry===entry)teardown(relay)
    return p
  }
  function teardown(relay,status) {
    if(relay.closed)return
    relay.closed=true;relays.delete(relay.ticket)
    relay.bmc?.destroy()
    if(status)refuseUpgrade(relay.browser,status);else relay.browser.destroy()
    relay.entry.live--
    if(!relay.entry.dropped)touch(relay.entry)
  }
  function expire(ticket) {
    const issued=tickets.get(ticket)
    if(!issued)return
    tickets.delete(ticket);clearTimeout(issued.timer)
  }
  function touch(entry) {
    sessions.delete(entry.key);sessions.set(entry.key,entry)
    cancelIdle(entry.timer)
    entry.expiresAtMs=now()+idleMs
    if(entry.live===0){
      entry.timer=scheduleIdle(()=>{if(!entry.dropped&&entry.live===0)void dropSession(entry)},idleMs)
      entry.timer?.unref?.()
    }
  }
  function profileMatches(entry,check=profileCheck) {
    try{return !check||check({nodeUuid:entry.nodeUuid,bmcOrigin:entry.origin,verifyCa:entry.verifyCa})===true}
    catch{return false}
  }
  function sweep() {
    for(const entry of sessions.values()){
      if(!profileMatches(entry)||(entry.live===0&&entry.expiresAtMs<=now()))void dropSession(entry)
    }
  }
  function find(target) {
    sweep()
    const origin=parseBmcOrigin(target.bmcOrigin).origin
    const entry=sessions.get(sessionKey({...target,origin}))
    if(entry&&entry.verifyCa!==(target.verifyCa!==false)){void dropSession(entry);return}
    return entry
  }
  function requireSlot() {
    if(stopped)throw fail('KVM 服務已停止')
    if(tickets.size+relays.size+reserved>=maxLive)throw fail('KVM 連線數已達上限，請先關閉其他 KVM')
  }
  function issueTicket(entry) {
    const ticket=randomBytes(32).toString('hex'),expiresAtMs=now()+ttlMs
    const timer=setTimeout(()=>expire(ticket),ttlMs);timer.unref()
    tickets.set(ticket,{entry,expiresAtMs,timer})
    touch(entry)
    return {ticket,expiresAt:new Date(expiresAtMs).toISOString(),bmcHost:entry.host,nodeUuid:entry.nodeUuid}
  }
  return {
    bindProfiles(check) {
      profileCheck=check
      clearInterval(profileTimer)
      profileTimer=setInterval(sweep,15_000);profileTimer.unref()
    },
    sessionStatus(target) {
      const entry=find(target),idleMinutes=idleMs/60_000
      if(!entry)return {retained:false,idleMinutes,code:'KVM_LOGIN_REQUIRED'}
      return {retained:true,idleMinutes,idleRemainingMs:entry.live?null:Math.max(0,entry.expiresAtMs-now())}
    },
    async resumeSession(target) {
      const entry=find(target)
      if(!entry)throw loginRequired()
      requireSlot()
      reserved++
      try {
        try {
          const {socket}=await open(entry)
          socket.destroy()
        } catch(error) {
          if(certificateError(error?.code)) {
            void dropSession(entry)
            throw loginRequired()
          }
          throw fail(connectMessage(error))
        }
        if(entry.dropped||stopped||find(target)!==entry)throw loginRequired()
        return issueTicket(entry)
      } finally {reserved--}
    },
    async createSession({bmcOrigin,verifyCa=true,username,password,nodeUuid,operator=null}) {
      const t=parseBmcOrigin(bmcOrigin)
      if(typeof username!=='string'||typeof password!=='string'||!username||!password||username.length>128||password.length>128)throw fail('請輸入 BMC 帳號與密碼')
      if(typeof nodeUuid!=='string'||!nodeUuid)throw fail('找不到指定節點，不會改用其他機器')
      sweep();requireSlot()
      const key=sessionKey({operator,nodeUuid,origin:t.origin})
      if(logins.has(key))throw fail('此節點正在登入 BMC，請稍候')
      const target={...t,verifyCa:verifyCa!==false,pin:null}
      const login={cancelled:false}
      logins.set(key,login)
      reserved++
      const task=(async()=>{
        let r
        try {r=await call(target,'POST',SESSIONS,['Content-Type: application/json','Accept: application/json'],JSON.stringify({UserName:username,Password:password}))}
        catch(error){throw fail(connectMessage(error))}
        if(r.status===401||r.status===403)throw fail('BMC 帳號或密碼錯誤')
        const token=r.headers['x-auth-token']
        let location
        try{location=new URL(r.headers.location,t.origin)}catch{}
        if(![200,201].includes(r.status)||!/^[\x21-\x7e]{1,1024}$/.test(token??''))throw fail('BMC 建立工作階段失敗')
        // A session elsewhere cannot be deleted with this token; leave it to the BMC timeout.
        if(!location||location.origin!==t.origin||!location.pathname.startsWith(SESSIONS+'/'))throw fail('BMC 建立工作階段失敗')
        const entry={...target,pin:r.fingerprint,token,location:location.pathname,nodeUuid,operator,key,live:0,dropped:null}
        if(stopped||login.cancelled||!profileMatches(entry)){await dropSession(entry);throw loginRequired()}
        const prior=sessions.get(key)
        if(prior)void dropSession(prior)
        if(sessions.size>=MAX_RETAINED)void dropSession(sessions.values().next().value)
        return issueTicket(entry)
      })()
      login.done=task
      try{return await task}
      finally{reserved--;logins.delete(key)}
    },
    // Upgrade socket from an http server. `nodeUuid` (optional) must equal the
    // ticket's binding; `check(binding)` re-validates it against current profiles.
    async attachUpgrade(req,socket,head,{nodeUuid,operator=null,check}={}) {
      socket.on('error',()=>{})
      let ticket;try{ticket=new URL(req.url,'http://localhost').searchParams.get('ticket')}catch{}
      const issued=typeof ticket==='string'?tickets.get(ticket):undefined
      if(!issued||issued.entry.operator!==operator)return refuseUpgrade(socket,403)
      const {entry}=issued
      expire(ticket)
      if(!profileMatches(entry,check)){void dropSession(entry);return refuseUpgrade(socket,403)}
      if(issued.expiresAtMs<=now()||entry.dropped||stopped||(nodeUuid!==undefined&&nodeUuid!==entry.nodeUuid))return refuseUpgrade(socket,403)
      const h=req.headers,key=h['sec-websocket-key'],protocol=h['sec-websocket-protocol']
      if(!/^websocket$/i.test(h.upgrade??'')||!/^[A-Za-z0-9+/]{22}==$/.test(key??'')||h['sec-websocket-version']!=='13'
        ||(protocol!==undefined&&(protocol.length>256||!protocol.split(',').every(p=>TOKEN.test(p.trim())))))return refuseUpgrade(socket,400)
      const relay={ticket,entry,browser:socket,bmc:null,closed:false}
      entry.live++;touch(entry)
      relays.set(ticket,relay)
      socket.once('close',()=>teardown(relay));socket.once('error',()=>teardown(relay))
      try {
        const {socket:bmc}=await open(entry)
        if(relay.closed)return bmc.destroy()
        relay.bmc=bmc
        if(!profileMatches(entry,check)){teardown(relay,401);void dropSession(entry);return}
        const lines=['GET /kvm/0 HTTP/1.1',`Host: ${entry.hostHeader}`,'Upgrade: websocket','Connection: Upgrade',`Sec-WebSocket-Key: ${key}`,'Sec-WebSocket-Version: 13']
        if(protocol!==undefined)lines.push(`Sec-WebSocket-Protocol: ${protocol}`)
        lines.push(`X-Auth-Token: ${entry.token}`)
        bmc.write(lines.join('\r\n')+'\r\n\r\n')
        const r=await readHead(bmc,{limit:headLimit,timeoutMs})
        if(relay.closed)return
        if(r.status===401||r.status===403){teardown(relay,401);void dropSession(entry);return}
        const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        const selected=r.headers['sec-websocket-protocol']
        if(r.status!==101||r.headers['sec-websocket-accept']!==accept||r.headers['sec-websocket-extensions']||
          (selected&&!protocol?.split(',').some(p=>p.trim()===selected)))return void teardown(relay,502)
        bmc.once('close',()=>teardown(relay))
        if(bmc.destroyed)return void teardown(relay)
        // WebSocket has no useful half-close here; either FIN ends the session.
        bmc.once('end',()=>teardown(relay));socket.once('end',()=>teardown(relay))
        socket.setNoDelay?.(true);bmc.setNoDelay?.(true);socket.setTimeout?.(0)
        // Return only WebSocket handshake fields, never upstream auth or cookies.
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+
          (selected?'\r\nSec-WebSocket-Protocol: '+selected:'')+'\r\n\r\n')
        if(r.rest.length)socket.write(r.rest)
        if(head?.length)bmc.write(head)
        bmc.pipe(socket);socket.pipe(bmc)
      } catch(error) {
        if(certificateError(error?.code)){teardown(relay,401);void dropSession(entry)}
        else teardown(relay,502)
      }
    },
    close(ticket,operator=null) {
      const issued=tickets.get(ticket)
      if(issued?.entry.operator===operator)expire(ticket)
      const relay=relays.get(ticket)
      if(relay?.entry.operator===operator)teardown(relay)
    },
    async logout(target) {
      const origin=parseBmcOrigin(target.bmcOrigin).origin
      const login=logins.get(sessionKey({...target,origin}))
      if(login)login.cancelled=true
      const entry=find(target)
      if(entry)await dropSession(entry)
    },
    async shutdown(waitMs=3000) {
      stopped=true
      clearInterval(profileTimer)
      for(const entry of sessions.values())void dropSession(entry)
      let timer
      await Promise.race([Promise.allSettled([...pending,...[...logins.values()].map(login=>login.done)]),new Promise(ok=>{timer=setTimeout(ok,waitMs);timer.unref?.()})])
      clearTimeout(timer)
    },
    stats(){return {tickets:tickets.size,relays:relays.size,pending:pending.size,sessions:sessions.size}}
  }
}
