// One request per TCP connection. No redirects, environment proxies or cookies.
// File bodies are streamed separately from bounded protocol messages.
import { parseEndpoint } from '../src/lanPairing.ts'

export const encode = text => new TextEncoder().encode(text)
export const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes)
export const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('')
export function base64(bytes) {
  let s=''
  for(let i=0;i<bytes.length;i+=16384) s+=String.fromCharCode(...bytes.subarray(i,i+16384))
  return btoa(s)
}
export const unbase64 = text => Uint8Array.from(atob(text),c=>c.charCodeAt(0))
export function endpoint(ip,port) {
  const parsed=parseEndpoint(ip+':'+port)
  if(parsed.ip!==ip || parsed.port!==port || ip.endsWith('.255')) throw '设备地址无效'
  return parsed
}

export function parseHead(bytes,response) {
  const [first,...fields]=decode(bytes).split('\r\n')
  const match=response ? /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(first)
    : /^(GET|POST|PUT|DELETE) (\/[\x21-\x7e]*) HTTP\/1\.[01]$/.exec(first)
  if(!match) throw 400
  const headers=Object.create(null)
  for(const field of fields){
    const at=field.indexOf(':'), name=field.slice(0,at).toLowerCase()
    if(at<1 || !/^[a-z0-9_-]+$/.test(name) || name in headers) throw 400
    headers[name]=field.slice(at+1).trim()
  }
  const raw=headers['content-length']??'0', size=Number(raw)
  if('transfer-encoding' in headers || !/^\d+$/.test(raw) || size>10*1024**3) throw 400
  return response ? {status:Number(match[1]),headers,size} : {method:match[1],path:match[2],headers,size}
}

export function createTransport(call,route,receiveFile,beacon) {
  const sockets=new Map()
  let local
  function ensureLive(id){
    const s=sockets.get(id)
    if(!s || s.signal?.aborted) throw '连接已取消'
    if(s.until!==undefined && Date.now()>=s.until) {
      close(s,'请求超时')
      throw '请求超时'
    }
  }
  const send=async (id,bytes)=>{
    for(let i=0;i<bytes.length;i+=262144){
      ensureLive(id)
      await call('send',{id,data:base64(bytes.subarray(i,i+262144))})
    }
  }
  function close(s,reason='局域网连接中断，请重试'){
    if(!sockets.delete(s.id)) return
    clearTimeout(s.timer)
    clearTimeout(s.deadline)
    void local?.activity?.end(s.id)
    s.signal?.removeEventListener('abort',s.abort)
    s.reject?.(reason)
    if(s.file) void s.file.abort().catch(()=>{})
    void call('close',{id:s.id}).catch(()=>{})
  }
  function refresh(s) {
    clearTimeout(s.timer)
    if(sockets.has(s.id)) s.timer=setTimeout(()=>close(s),s.timeout)
  }
  async function reply(s,{status=200,body='',type='text/plain; charset=utf-8',attachment,file,transfer}) {
    if(s.replied || !sockets.has(s.id)) return
    s.replied=true
    if(file?.bytes||transfer) local?.activity?.begin(s.id)
    const bytes=typeof body==='string'?encode(body):body
    const lines=['HTTP/1.1 '+status+' Response','Connection: close','Cache-Control: no-store',
      'Referrer-Policy: same-origin','X-Content-Type-Options: nosniff',
      "Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src blob:; img-src blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Content-Type: '+type,'Content-Length: '+(file?file.bytes:bytes.length)]
    if(attachment) lines.push("Content-Disposition: attachment; filename*=UTF-8''"+encodeURIComponent(attachment))
    await send(s.id,encode(lines.join('\r\n')+'\r\n\r\n'))
    if(!file) await send(s.id,bytes)
    else {
      for(let offset=0;offset<file.bytes;){
        if(!sockets.has(s.id) || !file.active()) throw 410
        const chunk=unbase64(await call('read',{id:file.id,offset,temporary:file.temporary}))
        if(!chunk.length || offset+chunk.length>file.bytes) throw 400
        await send(s.id,chunk)
        offset+=chunk.length
        refresh(s)
      }
    }
  }
  async function feed(s,bytes,receipt) {
    ensureLive(s.id)
    if(!s.head){
      if(!s.prefix) s.prefix=new Uint8Array(16384)
      for(let i=0;i<bytes.length;i++){
        const p=s.prefix,n=s.count
        if(n>=p.length) throw 400
        p[n]=bytes[i]; s.count++
        if(n<3||p[n-3]!==13||p[n-2]!==10||p[n-1]!==13||p[n]!==10) continue
        const head=s.head=parseHead(p.subarray(0,n-3),!!s.resolve)
        if(!s.resolve){
          if(head.headers.host!==local.address || (head.headers.origin && head.headers.origin!=='http://'+local.address)) throw 403
          head.ip=s.ip
          if(head.method==='PUT' && /^\/([\da-f]{32}\/files|room\/upload)\//.test(head.path)) {
            if(!('content-length' in head.headers)) throw 411
            if(local.direct){
              // Native already streamed this body to its own cache id.
              // Validate the original header and live grant again before rename.
              if(!receipt||!/^rx-[a-f0-9]{32}$/.test(s.id)||bytes.length!==i+1) throw 400
              head.localId=s.id.slice(3)
              s.offset=head.size
            }
            s.file=await receiveFile(head)
            if(!receipt&&head.size&&sockets.has(s.id)) local?.activity?.begin(s.id)
          }
        }
        if(receipt&&!s.file) throw 400
        if(!s.file) {
          const limit=s.resolve || head.path==='/room/cast'?1500028:
            /^\/[a-f0-9]{32}\/messages$/.test(head.path)?394240:65536
          if(head.size>limit) throw 413
          s.body=new Uint8Array(head.size)
        }
        bytes=bytes.subarray(i+1)
        break
      }
      if(!s.head) return
    }
    if(s.offset+bytes.length>s.head.size) throw 400
    if(s.file){
      if(bytes.length) await s.file.append(bytes,s.offset)
    }else s.body.set(bytes,s.offset)
    s.offset+=bytes.length
    if(s.offset!==s.head.size) return
    if(s.resolve) s.resolve({...s.head,body:s.body})
    else if(s.file) {
      await s.file.commit()
      s.file=null
      await reply(s,{status:201})
    } else await reply(s,await route({...s.head,body:s.body}))
    close(s)
  }
  function add(id,ip,timeout=55000) {
    const s={id,ip,count:0,offset:0,queue:Promise.resolve(),timeout,queued:0}
    sockets.set(id,s)
    refresh(s)
    return s
  }
  function event({kind,id,ip,data}){
    if(!local) return
    if(kind==='udp') {
      try{ beacon(endpoint(ip,45873).ip,unbase64(data)) }catch{}
      return
    }
    if(kind==='receiving'){
      if(local.direct&&/^rx-[a-f0-9]{32}$/.test(id)) local.activity?.begin(id)
      return
    }
    let s=sockets.get(id)
    if(!s) {
      if(kind==='closed') void local.activity?.end(id)
      if(kind!=='incoming' && !(kind==='receipt'&&local.direct)) return
      try{ endpoint(ip,1) }catch{ void call('close',{id}).catch(()=>{});return }
      s=add(id,ip)
    }
    if(kind==='closed') {
      void s.queue.finally(()=>close(s))
      return
    }
    if(kind==='receipt') s.receipt=true
    if(!data || (s.queued+=data.length)>12*1024**2) return close(s)
    refresh(s)
    s.queue=s.queue.then(async()=>{
      if(sockets.get(id)!==s) return
      s.queued-=data.length
      await feed(s,unbase64(data),kind==='receipt')
    }).catch(async status=>{
      if(!s.resolve) await reply(s,{status:Number.isInteger(status)?status:400}).catch(()=>{})
      close(s)
    })
  }
  async function open(url,method,size,json=false,deadlineMs,signal){
    if(signal?.aborted) throw '连接已取消'
    if(deadlineMs!==undefined&&(!Number.isFinite(deadlineMs)||deadlineMs<=0)) throw '请求超时'
    const match=/^http:\/\/([\d.]+):(\d+)(\/[\x21-\x7e]*)$/.exec(url)
    if(!match || !local) throw '共享未开启或地址无效'
    const {ip,port}=endpoint(match[1],Number(match[2])),path=match[3]
    if(ip===local.ip) throw '请选择另一台设备'
    const id=token()
    const s=add(id,ip,path==='/pair/request'?51000:path.includes('/files/')?45000:6000)
    const result=new Promise((resolve,reject)=>{s.resolve=resolve;s.reject=reject})
    result.catch(()=>{})
    // A total budget, independent of the idle timer that chunks refresh.
    if(deadlineMs!==undefined) {
      s.until=Date.now()+deadlineMs
      s.deadline=setTimeout(()=>close(s,'请求超时'),deadlineMs)
    }
    s.signal=signal
    s.abort=()=>close(s,'连接已取消')
    signal?.addEventListener('abort',s.abort,{once:true})
    const write=async bytes=>{
      if(!bytes.length) return
      ensureLive(id)
      refresh(s)
      await Promise.race([send(id,bytes),result])
    }
    try{
      await Promise.race([call('connect',{id,ip,port}),result])
      ensureLive(id)
      if(method==='PUT'&&size&&path.includes('/files/')) local.activity?.begin(id)
      const headers=[method+' '+path+' HTTP/1.1','Host: '+ip+':'+port,'Connection: close',
        'Content-Type: '+(json?'application/json':'application/octet-stream'),'Content-Length: '+size]
      await write(encode(headers.join('\r\n')+'\r\n\r\n'))
      return {write,result,close:()=>close(s)}
    }catch(e){close(s);throw e}
  }
  async function request(url,method='GET',body,deadlineMs,signal) {
    const json=!!body && !(body instanceof Uint8Array)
    const bytes=json?encode(JSON.stringify(body)):body||new Uint8Array()
    const connection=await open(url,method,bytes.length,json,deadlineMs,signal)
    try{
      await connection.write(bytes)
      return await connection.result
    }finally{connection.close()}
  }
  return {request,open,event,
    committing:()=>[...sockets.values()].some(s=>s.receipt||s.file),
    start(value){local=value;globalThis.harmonyLanEvent=event},
    stop(){local=null;for(const s of sockets.values()) close(s)
      if(globalThis.harmonyLanEvent===event) delete globalThis.harmonyLanEvent}
  }
}
