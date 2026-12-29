import roomHtml from '../crates/lan-transfer/src/room.html?raw'
import sendHtml from '../crates/lan-transfer/src/send.html?raw'
import castHtml from '../crates/lan-transfer/src/cast.html?raw'
import { base64, unbase64, decode, encode, token } from './lan-http.mjs'
import { isPhoto } from '../src/photo.ts'

export const history=storage=>JSON.parse(storage.getItem('lan.received')||'[]')
export function validFrame(value){
  return typeof value==='string'&&value.length<=1500000&&value.length%4===0&&/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value)
}
function matchesPhoto(name,b){
  const at=(n,s)=>Array.from(s).every((c,i)=>b[n+i]===c.charCodeAt(0))
  switch(name.trimEnd().split('.').pop().toLowerCase()){
    case 'jpg': case 'jpeg': return b.length>4&&at(0,'\xff\xd8\xff')
    case 'png': return b.length>=33&&at(0,'\x89PNG\r\n\x1a\n\0\0\0\rIHDR')
    case 'gif': return b.length>13&&(at(0,'GIF87a')||at(0,'GIF89a'))
    case 'bmp': return b.length>=26&&at(0,'BM')
    case 'webp': return b.length>20&&at(0,'RIFF')&&['WEBPVP8 ','WEBPVP8L','WEBPVP8X'].some(s=>at(8,s))
    case 'tiff': case 'tif': case 'dng':
      return b.length>=8&&(at(0,'II*\x00')||at(0,'MM\x00*'))
    case 'avif': case 'heic': case 'heif': {
      if(!at(4,'ftyp')) return false
      const size=new DataView(b.buffer).getUint32(0)
      if(size<16||size>=b.length||size%4) return false
      const brands=/\.avif$/i.test(name.trimEnd())?['avif','avis']:['heic','heix','hevc','hevx','mif1','msf1']
      for(let i=8;i<size;i+=4) if(i!==12&&brands.some(brand=>at(i,brand))) return true
    }
  }
  return false
}
export async function imagePreview(call,storage,id){
  const f=history(storage).find(row=>row.id===id)
  if(!f||!isPhoto(f.name)||!Number.isSafeInteger(f.bytes)||f.bytes<1||f.bytes>20*1024**2) throw '图片不可预览'
  const bytes=new Uint8Array(f.bytes)
  for(let offset=0;offset<f.bytes;){
    const part=unbase64(await call('read',{id,offset}))
    if(!part.length||part.length+offset>f.bytes) throw '文件大小已变化'
    bytes.set(part,offset)
    offset+=part.length
  }
  if(await call('read',{id,offset:f.bytes})||!matchesPhoto(f.name,bytes)) throw '图片格式不符'
  return bytes.buffer
}
export function safeName(name){
  name=name.trim()
  if(!name||name==='.'||name==='..'||/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name)||encode(name).length>255) throw '文件名无效'
  return name
}
function record(id,name,bytes){
  return {id,name,bytes,received_at:Math.floor(Date.now()/1000)}
}
export function room(session,call,storage,transport,findPeer,log) {
  const uploads=new Map(),temporary=new Set(),entries=[]
  const discard=id=>call('discard',{id}).catch(()=>{})
  let cast
  function publish(sender,text,file) {
    if(!text.trim()||encode(text).length>4096) throw '消息为空或超过 4096 字节'
    if(entries.length>=100) {
      const expired=entries.shift().file
      if(expired && temporary.delete(expired.id)) void discard(expired.id)
    }
    entries.push({sender,text,file})
  }
  function liveCast(){
    if(cast && Date.now()-cast.at>(cast.jpeg?10000:180000)) cast=undefined
    return cast
  }
  function temporaryLink(){
    return session.receive && session.receive.until>Date.now()?session.receive.grant:undefined
  }
  function grantPeer(grant,ip){
    if(grant===temporaryLink()) return null
    return findPeer(grant,ip)
  }
  function route({ip,path,headers,method,body}){
    const grant=temporaryLink()
    if(grant && (path==='/'+grant || path.startsWith('/'+grant+'/')))
      return session.receive.web.route(path.slice(33),method,headers,body)
    const page=/^\/([a-f0-9]{32})(?:\?images=1)?$/.exec(path)
    if(page && method==='GET') {
      grantPeer(page[1],ip)
      return {body:sendHtml,type:'text/html; charset=utf-8'}
    }
    if(!session.enabled) throw 404
    if(method==='GET'&&/^\/(?:\?code=[a-f0-9]{12})?$/.test(path))
      return {body:roomHtml,type:'text/html; charset=utf-8'}
    if(path==='/room/cast' && method==='PUT'){
      if(!liveCast()||cast.ip!==ip||headers['x-cast-key']!==cast.key) throw 401
      const jpeg=decode(body)
      if(!jpeg) cast=undefined
      else if(validFrame(jpeg)) Object.assign(cast,{jpeg,at:Date.now()})
      else throw 400
      return {status:204}
    }
    const download=/^\/room\/download\/([a-f0-9]{32})$/.exec(path)
    if(method==='POST'&&download){
      if(new URLSearchParams(decode(body)).get('code')!==session.code) throw 401
      const entry=entries.find(row=>row.file?.id===download[1])
      if(!entry) throw 404
      return {file:{...entry.file,temporary:temporary.has(entry.file.id),active:()=>session.alive&&entries.includes(entry)},
        type:'application/octet-stream',attachment:entry.file.name}
    }
    if(headers['x-room-code']!==session.code) throw 401
    if(path==='/room/events'){
      if(method==='GET') return {body:JSON.stringify(entries),type:'application/json'}
      if(method==='POST'){publish(ip,decode(body));return {status:201}}
    }
    if(path==='/room/cast' && method==='POST'){
      if(liveCast()&&(cast.jpeg||cast.ip!==ip)) throw 409
      cast={ip,key:token(),at:Date.now()}
      if(headers.accept==='application/json') return {body:JSON.stringify(cast.key),type:'application/json'}
      return {body:castHtml.replaceAll('__HOST__',session.address).replaceAll('__KEY__',cast.key),
        type:'text/html; charset=utf-8',attachment:'AutoBackup-Cast.html'}
    }
    throw 404
  }
  async function receive({ip,path,headers,size,localId}){
    const m=/^\/([a-f0-9]{32}\/files|room\/upload)\/([^/?#]+)$/.exec(path)
    if(!m) throw 400
    const browser=m[1]==='room/upload'
    const grant=m[1].split('/')[0]
    const check=()=>{
      if(!session.alive) throw 410
      if(!browser) return grantPeer(grant,ip)
      if(!session.enabled||headers['x-room-code']!==session.code) throw 401
    }
    const peer=check(), item=record(localId||token(),safeName(decodeURIComponent(m[2])),size)
    const id=item.id
    return {
      async append(bytes,offset){
        check()
        await call('write',{id,offset,data:base64(bytes)})
      },
      async commit(){
        check()
        if(!size&&!localId) await call('write',{id,offset:0,data:''})
        await call('commit',{id,offset:size})
        storage.setItem('lan.received',JSON.stringify([item,...history(storage)]))
        if(browser) publish(ip,item.name,item)
        else if(peer) log(peer,false,item.name,size,id)
        else if(grant===temporaryLink()) session.receive.web.received(item)
      },
      abort:()=>discard(id)
    }
  }
  async function start({link,name,size,code},browser){
    name=safeName(name)
    if(!Number.isSafeInteger(size)||size<0||size>10*1024**3) throw '单个文件不能超过 10 GiB'
    const peer=browser?undefined:session.peers.get(link)
    if(browser?code!==session.code:!peer) throw '当前连接已失效'
    if([...uploads.values()].some(row=>row.peer===peer)) throw '有其他文件正在发送'
    const id=token()
    uploads.set(id,{peer,id,name,size,offset:0})
    return id
  }
  function valid(u){
    if(!u||!session.alive||u.peer&&session.peers.get(u.peer.link)!==u.peer) throw '设备已断开'
  }
  async function chunk(buffer,headers,browser){
    const u=uploads.get(headers['x-file-id'])
    valid(u)
    const bytes=new Uint8Array(buffer)
    if(browser===!!u.peer||String(u.offset)!==headers['x-file-offset']||!bytes.length||
       bytes.length>262144||u.offset+bytes.length>u.size) throw '分片位置或长度无效'
    if(!u.peer) await call('write',{id:u.id,offset:u.offset,data:base64(bytes)})
    else if(u.offset+bytes.length===u.size) u.tail=bytes
    else {
      u.connection??=await transport.open(u.peer.link+'/files/'+encodeURIComponent(u.name),'PUT',u.size)
      valid(u)
      await u.connection.write(bytes)
    }
    u.offset+=bytes.length
  }
  async function finish({id,cancel}){
    const u=uploads.get(id)
    if(!u) {if(cancel)return;throw '文件任务已结束'}
    try{
      if(cancel) return
      valid(u)
      if(u.offset!==u.size) throw '文件不完整，请重试'
      if(u.peer){
        u.connection??=await transport.open(u.peer.link+'/files/'+encodeURIComponent(u.name),'PUT',u.size)
        valid(u)
        if(u.tail) await u.connection.write(u.tail)
        if((await u.connection.result).status!==201) throw '对方未能保存文件'
        log(u.peer,true,u.name,u.size,id)
      }else{
        if(!u.size) await call('write',{id,offset:0,data:''})
        valid(u)
        temporary.add(id)
        publish('AutoBackup',u.name,record(id,u.name,u.size))
      }
    }finally{
      uploads.delete(id)
      u.connection?.close()
      if(!u.peer&&!temporary.has(id)) await discard(id)
    }
  }
  function cancel(peer){
    for(const u of uploads.values()) if(!peer||u.peer===peer) void finish({id:u.id,cancel:true})
    if(!peer) for(const id of temporary) void discard(id)
  }
  return {receive,route,entries,publish,start,chunk,finish,cancel,temporaryLink,
    source:()=>liveCast()?.jpeg?cast.ip:undefined,
    read:stop=>{if(stop) cast=undefined;return liveCast()?.jpeg||null}}
}
