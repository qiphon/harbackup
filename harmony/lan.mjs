import { forgetLibrary } from './lan-live.mjs'
import { createLibrary, libraryCommands } from './lan-library.mjs'
import { transferActivity } from './lan-activity.mjs'
import { sendInput, cancelInput, sendRemoteInput, stopRemoteInput } from './lan-input.mjs'
import { base64, createTransport, decode, encode, endpoint, token } from './lan-http.mjs'
import { pairing, trusts, forget, validName, incoming, outgoing, openFrame, sealFrame } from './lan-pair.mjs'
import { webConversation } from './lan-web.mjs'
import { history, safeName, room, validFrame, imagePreview } from './lan-room.mjs'

const commands=new Set([...libraryCommands,'mouse_send','mouse_cancel','input_send','input_cancel',
  'lan_resume','set_lan_resume','lan_sharing_status','lan_sharing_start','lan_sharing_stop','lan_sharing_connect',
  'lan_web_messages','lan_web_begin','lan_web_append','lan_web_send',
  'lan_answer_pair','lan_sharing_disconnect','lan_sharing_clipboard','lan_sharing_files','lan_messages','lan_send_message',
  'disable_auto_pair','forget_lan_device','lan_status','lan_history','lan_download','lan_start','lan_stop','lan_image_preview',
  'peer_file_start','peer_file_chunk','peer_file_finish','browser_file_start','browser_file_chunk','browser_file_finish',
  'browser_room','browser_cast_frame','screen_platform','screen_start','screen_stop','screen_read','screen_frame','screen_active'])
const protocol='autobackup-lan-v1'
const probe=new Uint8Array(512)
probe.set(encode(protocol))
function broadcast(ip,prefix){
  if(!Number.isInteger(prefix)||prefix<1||prefix>30) return
  const address=ip.split('.').reduce((n,b)=>(n<<8)|Number(b),0)|(-1>>>prefix)
  return [24,16,8,0].map(n=>(address>>>n)&255).join('.')
}
function log(peer,mine,text,file_bytes,id) {
  if(peer.history.length>=100) peer.history.shift()
  peer.history.push({timestamp:Date.now(),mine,text,file_bytes,...(mine?{sent_id:id}:{file_id:id})})
}

export function createLan(native,storage,devices,name,background){
  // Forget applies to explicit revocation and to replacement/eviction of an
  // old pairing. Revoke its live grants before awaiting disk or asset I/O.
  const call=async(op,params)=>{
    if(op==='forget'){
      const s=current
      if(s) for(const peer of peers(s)) if(peer.trustId===params.id) drop(s,peer,false)
      await forgetLibrary(storage,call,params.id)
    }
    return native('lan',{op,...params})
  }
  let current,starting=false,serial=0
  async function adapters(){
    const list=await call('interfaces').catch(()=>[])
    return Array.isArray(list)?list:[]
  }
  // Restored public devices are never sufficient to start a listener. Require a
  // local opt-in, an enrolled peer and a matching adapter and subnet. Device
  // identity is verified separately by the authenticated resume handshake.
  function networkKey(adapter){
    if(!adapter?.name) return null
    const address=broadcast(adapter.ip,adapter.prefix)
    return address?JSON.stringify([adapter.name,adapter.prefix,address]):null
  }
  function preference(){
    return trusts(storage).length ? storage.getItem('lan.resume') : null
  }
  async function restore(){
    if(current) return current.enabled?'active':'inactive'
    const network=preference(),attempt=serial
    if(!network) return 'inactive'
    if(starting) return 'waiting'
    const adapter=(await adapters()).find(row=>networkKey(row)===network)
    if(attempt!==serial||preference()!==network) return current?.enabled?'active':'inactive'
    if(!adapter) return 'waiting'
    const s=await start(true,name(),adapter.ip,network)
    return s?'active':'waiting'
  }
  function peers(s){ return [...s.peers.values()] }
  function revoke(s,grant){
    if(s.direct && grant) void call('revoke',{id:grant}).catch(()=>{})
  }
  function drop(s,p,pause){
    if(!p||s.peers.get(p.link)!==p) return
    cancelInput(p)
    s.peers.delete(p.link)
    revoke(s,p.grant)
    s.room.cancel(p)
    s.library.drop(p)
    if(s.screen?.peer===p) s.screen=undefined
    if(pause&&p.trustId) s.paused.add(p.trustId)
  }
  async function remember(s,p) {
    if(s.direct) await call('grant',{id:p.grant,ip:p.ip,until:0})
    try{
      if(!s.alive || (p.trustId && (s.paused.has(p.trustId)||!trusts(storage).some(t=>t.id===p.trustId)))) throw 410
      for(const old of peers(s)){
        if(old.ip===p.ip&&old.port===p.port || p.trustId&&old.trustId===p.trustId) drop(s,old,false)
      }
      if(s.peers.size>=32) throw 429
      const recent=[{ip:p.ip,name:p.name},...devices().filter(d=>d.ip!==p.ip||d.name!==p.name)]
      storage.setItem('lan.known',JSON.stringify(recent.slice(0,32)))
      s.peers.set(p.link,p)
      // Slow folder permission checks must not delay the pairing handshake.
      void s.library.restore(p).catch(()=>{if(s.peers.get(p.link)===p) drop(s,p,false)})
    }catch(error){
      revoke(s,p.grant)
      throw error
    }
  }
  function find(s,grant,ip){
    const p=peers(s).find(p=>p.grant===grant&&p.ip===ip)
    if(!p) throw 410
    return p
  }
  async function route(s,req){
    const {method,path,body,ip}=req
    if(!s.alive) throw 410
    if(!s.enabled) return s.room.route(req)
    if(method==='POST'&&['/pair','/pair/request','/pair/resume'].includes(path)) return s.pair.proposal(req)
    const route=/^\/([a-f0-9]{32})\/(peer|session|clipboard|message|screen|library)$/.exec(path)
    if(!route) return s.room.route(req)
    const [,grant,op]=route
    if(op==='peer'&&method==='POST') return s.pair.register(req,grant)
    const p=find(s,grant,ip)
    switch(method+' '+op){
      case 'POST library': return s.library.serve(p,body)
      case 'GET session': break
      case 'DELETE session': drop(s,p,true); break
      case 'POST message': log(p,false,incoming(p,body)); break
      case 'PUT clipboard':
        if(!body.length||body.length>65536) throw 400
        s.clipboard=decode(body)
        break
      case 'GET screen':
        if(s.screen?.peer!==p||!s.screen.frame||Date.now()-s.screen.at>3000) throw 404
        return {body:s.screen.frame,type:'application/octet-stream'}
      default: throw 404
    }
    return {status:204}
  }
  function announce(s,ip,bytes) {
    if(ip&&s.alive&&s.enabled&&s.discovery) void call('announce',{ip,data:base64(bytes)}).catch(()=>{})
  }
  function receiveBeacon(s,ip,bytes) {
    if(!s.enabled||ip===s.ip||bytes.length>512) return
    if(bytes.length===probe.length&&bytes.every((b,i)=>b===probe[i])){
      if(s.nextReply<=Date.now()) {s.nextReply=Date.now()+100;announce(s,ip,s.packet)}
      return
    }
    const data=JSON.parse(decode(bytes))
    if(data.protocol!==protocol||!validName(data.name)||Object.keys(data).length!==3) return
    const key=ip+':'+data.port
    if(s.nearby.size<128||s.nearby.has(key)) s.nearby.set(key,{
      device:{...endpoint(ip,data.port),name:data.name},time:Date.now()})
  }
  async function nearby(s) {
    const found=new Map()
    if(s.bonjour) {
      const services=await call('nearby').catch(()=>[])
      for(const {name,ip,port} of services) {
        if(ip===s.ip||!validName(name)) continue
        try { found.set(ip+':'+port,{...endpoint(ip,port),name}) } catch {}
      }
    }
    for(const [key,{device}] of s.nearby) if(!found.has(key)) found.set(key,device)
    return [...found.values()]
  }
  async function resume(s,row,discovered){
    if(!row.dial||s.paused.has(row.id)||s.dialing.has(row.id)) return
    if(peers(s).some(p=>p.missed<2&&(p.trustId===row.id||p.ip===row.ip&&p.port===row.port))) return
    s.dialing.add(row.id)
    try{
      const hints=discovered.filter(d=>d.name===row.name&&
        (d.ip!==row.ip||d.port!==row.port)).slice(0,3)
      for(const device of [row,...hints]){
        if(!s.alive||s.paused.has(row.id)) return
        try{await s.pair.connect({device},row.id);return}catch{}
      }
    }finally{s.dialing.delete(row.id)}
  }
  // A slow batch keeps its place across ticks. Refill each of the four
  // slots as it finishes, skipping any peer revoked while waiting.
  async function reconnect(s){
    if(s.reconnecting) return
    const queue=trusts(storage).filter(row=>row.dial)
    if(!queue.length) return
    s.reconnecting=true
    try {
      const discovered=await nearby(s)
      const run=async()=>{
        while(s.alive && queue.length){
          const row=queue.shift()
          if(trusts(storage).some(t=>t.dial&&t.id===row.id)) await resume(s,row,discovered)
        }
      }
      await Promise.all(Array.from({length:Math.min(4,queue.length)},run))
    } finally {s.reconnecting=false}
  }
  async function heartbeat(s,p){
    if(p.checking) return
    p.checking=true
    const result=await s.transport.request(p.link+'/session').catch(()=>null)
    p.checking=false
    if(result?.status===204) p.missed=0
    else if(result?.status===410||++p.missed>=24) drop(s,p,false)
  }
  async function rebind(s){
    if(!s.network||s.rebinding||preference()!==s.network) return
    s.rebinding=true
    try{
      const list=await adapters()
      if(!s.alive||current!==s||preference()!==s.network||list.some(a=>a.ip===s.ip&&networkKey(a)===s.network)) return
      const next=list.find(a=>networkKey(a)===s.network)
      // Let completed receipts finish their atomic rename and history entry.
      // A new address gets a fresh listener, code, PIN and authenticated links.
      if(next && !s.transport.committing()) await start(true,s.name,next.ip,s.network)
    }finally{s.rebinding=false}
  }
  function update(s){
    if(!s.alive) return
    if(s.receive&&!s.room.temporaryLink()){
      s.receive.web.close()
      revoke(s,s.receive.grant)
      s.receive=undefined
      if(!s.enabled) {void stop().catch(()=>{});return}
    }
    if(!s.enabled) return
    for(const [key,value] of s.nearby) if(Date.now()-value.time>14000) s.nearby.delete(key)
    announce(s,s.broadcast,s.packet)
    for(const peer of peers(s)) void heartbeat(s,peer)
    if(s.tick++%3===0){
      void reconnect(s).catch(()=>{})
      if(s.tick>1) void rebind(s).catch(()=>{})
      for(const ip of new Set(devices().map(d=>d.ip))) if(ip!==s.ip) announce(s,ip,probe)
    }
  }
  async function start(enabled,username,localIp,resuming){
    if(starting) throw '正在开启共享'
    if(!validName(username)) throw '请输入有效的用户名，最多 96 字节'
    starting=true
    const attempt=++serial
    const paused=resuming&&current?current.paused:new Set()
    try{
      if(current) await stop(false)
      const list=await adapters()
      const adapter=localIp?list.find(row=>row.ip===localIp):list[0]
      if(resuming && (resuming!==networkKey(adapter)||resuming!==preference()||attempt!==serial)) return
      if(!adapter||attempt!==serial) throw '请先连接局域网'
      const ip=adapter.ip
      endpoint(ip,45873)
      const code=token().slice(0,12)
      const {port,discovery,bonjour,direct}=await call('start',{ip,data:enabled?code:'',name:enabled?username:''})
      if(attempt!==serial || (resuming&&preference()!==resuming)) throw '启动已取消'
      endpoint(ip,port)
      const s={alive:true,native,enabled,ip,network:networkKey(adapter),address:ip+':'+port,name:username,discovery,bonjour,
        code,direct,pin:token().slice(0,12),nearby:new Map(),peers:new Map(),clipboard:null,
        paused,dialing:new Set(),tick:0,nextReply:0,broadcast:broadcast(ip,adapter.prefix),
        packet:encode(JSON.stringify({protocol,name:username,port}))}
      s.activity=transferActivity(background)
      s.transport=createTransport(call,r=>route(s,r),r=>s.room.receive(r),(ip,data)=>receiveBeacon(s,ip,data))
      s.library=createLibrary(s,call,storage)
      s.room=room(s,call,storage,s.transport,(grant,ip)=>find(s,grant,ip),log)
      s.pair=pairing(call,storage,s,s.transport.request,p=>remember(s,p))
      if(enabled) {
        storage.setItem('lan.name',username)
        if(preference()!==s.network) storage.removeItem('lan.resume')
      }
      current=s
      s.transport.start(s)
      s.timer=setInterval(()=>update(s),5000)
      update(s)
      return s
    }catch(error){
      await stop()
      throw error
    }finally{starting=false}
  }
  async function stop(invalidate=true){
    if(invalidate) serial++
    const s=current
    current=undefined
    if(s){
      s.alive=false
      clearInterval(s.timer)
      s.decide?.(false,false)
      s.receive?.web.close()
      s.room.cancel()
      s.transport.stop()
      for (const p of s.peers.values()) { cancelInput(p); s.library.drop(p) }
      s.peers.clear()
      await s.activity.stop()
    }
    await call('stop')
  }
  async function snapshot(){
    const interfaces=await adapters()
    const s=current?.enabled?current:null
    const base={input_sender_only:true,known:devices(),auto_paired:trusts(storage).map(({name,ip,port})=>({name,ip,port})),
      interfaces,enabled:!!s,name:name(),devices:[],connections:[],error:null,clipboard:null}
    if(!s) return base
    const discovered=await nearby(s)
    if(!s.alive) return snapshot()
    return {...base,name:s.name,pin:s.pin,address:s.address,scanner:true,clipboard:s.clipboard,
      error:s.discovery||s.bonjour?null:'附近设备发现不可用，请扫码或输入地址连接。',
      invitation:s.invitation,browser_code:s.code,browser_entries:s.room.entries.slice(),browser_cast:s.room.source(),
      resume_available:!!s.network&&base.auto_paired.length>0,resume:!!s.network&&preference()===s.network,
      network_changed:!interfaces.some(i=>i.ip===s.ip&&networkKey(i)===s.network),devices:discovered,
      connections:peers(s).map(({name,link})=>({name,link})),
      reconnecting:peers(s).filter(p=>p.missed>=2).map(p=>p.link)}
  }
  async function invoke(command,a={},options){
    const s=current
    switch(command){
      case 'lan_resume': return restore()
      case 'set_lan_resume':
        if(a.enabled!==true){storage.removeItem('lan.resume');return}
        if(!s?.enabled||!s.network||!trusts(storage).length) throw '请先在当前网络与设备开启自动配对'
        storage.setItem('lan.resume',s.network)
        return
      case 'lan_sharing_status': return snapshot()
      case 'lan_sharing_start': await start(true,a.name.trim(),a.localIp);return
      case 'lan_sharing_stop': storage.removeItem('lan.resume');return stop()
      case 'screen_platform': return 'harmonyos'
      case 'screen_stop': if(s) s.screen=undefined;return
      case 'screen_active': return !!s?.screen
      case 'lan_history': return history(storage)
      case 'lan_image_preview': return imagePreview(call,storage,a.id)
      case 'lan_download': {
        const item=history(storage).find(row=>row.id===a.id)
        if(!item) throw '文件记录不存在'
        if(!await call('save',{id:item.id,name:item.name})) throw '已取消保存'
        return '所选文件夹'
      }
      case 'disable_auto_pair':
      case 'forget_lan_device':
        await forget(call,storage,a.device)
        if(!trusts(storage).length) storage.removeItem('lan.resume')
        if(command==='forget_lan_device') storage.setItem('lan.known',JSON.stringify(devices().filter(
          d=>d.name!==a.device.name||d.ip!==a.device.ip)))
        return
      case 'lan_web_messages': case 'lan_web_send': case 'lan_web_begin': case 'lan_web_append':
        if(!s?.room.temporaryLink()||a.link!=='http://'+s.address+'/'+s.receive.grant) throw '网页分享链接已失效'
        return s.receive.web.command(command,command==='lan_web_begin'?{...a,name:safeName(a.name)}:a)
      case 'lan_status': return s?.room.temporaryLink()?'http://'+s.address+'/'+s.receive.grant:null
      case 'lan_start': {
        const receiver=s||await start(false,name())
        const grant=token(),until=Date.now()+900000
        revoke(receiver,receiver.receive?.grant)
        receiver.receive?.web.close()
        const web=webConversation(call,()=>receiver.alive&&receiver.room.temporaryLink()===grant)
        receiver.receive={grant,until,web}
        if(receiver.direct){
          try{
            await call('grant',{id:grant,ip:'',until})
            if(!receiver.alive||receiver.receive?.grant!==grant) throw '接收已关闭'
          }catch(error){
            if(receiver.receive?.grant===grant){
              web.close()
              receiver.receive=undefined
              if(!receiver.enabled&&receiver.alive) await stop()
            }
            throw error
          }
        }
        return invoke('lan_status')
      }
      case 'lan_stop':
        if(s){
          s.receive?.web.close()
          revoke(s,s.receive?.grant)
          s.receive=undefined
          if(!s.enabled) await stop()
        }
        return
    }
    if(!s?.enabled) throw '请先开启共享'
    const peer=s.peers.get(a.link)
    if(a.link!==undefined&&!peer) throw '设备已断开'
    if(libraryCommands.has(command)) return s.library.invoke(command,peer,a,options)
    switch(command){
      case 'mouse_send': return sendInput(s,peer,a)
      case 'mouse_cancel': return cancelInput(peer)
      case 'input_send': return sendRemoteInput(s,peer,a)
      case 'input_cancel': return stopRemoteInput(s,peer)
      case 'lan_answer_pair': return s.pair.answer(a)
      case 'lan_sharing_connect': return s.pair.connect(a)
      case 'lan_sharing_disconnect':
        drop(s,peer,true)
        await s.transport.request(peer.link+'/session','DELETE').catch(()=>{})
        return
      case 'lan_sharing_files': return native('open',{url:peer.link+(a.images?'?images=1':'')})
      case 'lan_messages': return peer.history.slice()
      case 'lan_send_message': {
        const result=await s.transport.request(peer.link+'/message','POST',outgoing(peer,a.text))
        if(result.status!==204) throw '发送失败，请重新配对'
        log(peer,true,a.text)
        return
      }
      case 'lan_sharing_clipboard': {
        const bytes=encode(a.text)
        if(!bytes.length||bytes.length>65536) throw '剪贴板文本需要在 1 到 65536 字节之间'
        const result=await s.transport.request(peer.link+'/clipboard','PUT',bytes)
        if(result.status!==204) throw '未收到发送确认'
        return
      }
      case 'browser_room':
        if(a.text==null) return native('open',{url:'http://'+s.address+'/?code='+s.code})
        s.room.publish(s.name,a.text);return
      case 'browser_cast_frame': return s.room.read(a.stop)
      case 'screen_start':
        if(![960,1440,1920,2560].includes(a.edge)||s.screen) throw '请检查投屏设置'
        s.screen={peer};return
      case 'screen_frame':
        if(!s.screen||!validFrame(a.frame)) throw '画面无效或投屏已结束'
        s.screen.frame=sealFrame(s.screen.peer,a.frame)
        s.screen.at=Date.now()
        return
      case 'screen_read': {
        const response=await s.transport.request(peer.link+'/screen')
        if(response.status!==200) throw '等待对方向本机投屏…'
        const frame=openFrame(peer,response.body)
        if(!validFrame(frame)) throw '画面无效'
        return frame
      }
      case 'peer_file_start': case 'browser_file_start': return s.room.start(a,command==='browser_file_start')
      case 'peer_file_chunk': case 'browser_file_chunk': return s.room.chunk(a,options.headers,command==='browser_file_chunk')
      case 'peer_file_finish': case 'browser_file_finish': return s.room.finish(a)
    }
  }
  return {handles:command=>commands.has(command),invoke}
}
