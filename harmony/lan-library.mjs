// Wire format shared with crates/lan-transfer/src/sharing/library.rs. A catalog
// belongs to a single pairing. Only trusted peers can resume selected roots.
import { grantStore, lookup, offsetOK, validPage, pageOf, videoName } from './lan-live.mjs'
import { openLanVideo, closeLanVideo } from './lan-video.mjs'
import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { concatBytes } from '@noble/ciphers/utils'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { base64, unbase64, encode, decode, token } from './lan-http.mjs'
import { safeName, history } from './lan-room.mjs'
import { isPhoto } from '../src/photo.ts'

const block=1024*1024, chunk=256*1024, max=10*1024**3
const closed='连接或共享已关闭。'
const invalid='无法读取共享内容，请检查连接。'
const missing='文件已移除或对方已停止同步。'
const validId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id)
const integer=n=>Number.isSafeInteger(n)&&n>=0
const json=value=>encode(JSON.stringify(value))
const sections=['photos','files']

// Each response authenticates the exact encrypted request including its nonce.
// Message and screen channels use other keys, even within the same pairing.
function cipher(secret,grant,nonce,request){
  const key=hmac(sha256,secret,concatBytes(encode('autobackup/library/v1'),
    Uint8Array.of(request?1:0),encode(grant)))
  return chacha20poly1305(key,nonce,request)
}
function seal(secret,grant,plain,request){
  const nonce=crypto.getRandomValues(new Uint8Array(12))
  return concatBytes(cipher(secret,grant,nonce,request).encrypt(plain),nonce)
}
function open(secret,grant,body,request){
  if(!(body instanceof Uint8Array)||body.length<28||body.length>block+28) throw invalid
  return cipher(secret,grant,body.slice(-12),request).decrypt(body.subarray(0,-12))
}
function metadata(item){
  if(!validId(item?.id)||!integer(item.bytes)||typeof item.name!=='string'||
    safeName(item.name)!==item.name||/[\x80-\x9f]/.test(item.name)) throw invalid
  // Never serialize a native key, root handle or local persistence setting.
  const row={id:item.id,name:item.name,bytes:item.bytes}
  for(const flag of ['folder','video','thumbnail']){
    if(item[flag]!==undefined&&typeof item[flag]!=='boolean') throw invalid
    if(item[flag]) row[flag]=true
  }
  return row
}
function catalog(data){
  if(!integer(data?.revision)) throw invalid
  const result={revision:data.revision}, seen=new Set()
  for(const kind of sections){
    const entries=data[kind]
    if(entries===null){result[kind]=null;continue}
    if(!Array.isArray(entries)||entries.length>512) throw invalid
    result[kind]=entries.map(item=>{
      const row=metadata(item)
      if(row.bytes>max||seen.has(row.id)) throw invalid
      seen.add(row.id)
      return row
    })
  }
  return result
}
function jpeg(bytes){
  if(bytes.length>block||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255) throw invalid
  return bytes
}

export const libraryCommands=new Set(['lan_library','library_file_start','library_file_chunk',
  'library_file_finish','lan_library_page','lan_library_video','lan_library_remote','lan_library_preview','lan_library_save'])

export function createLibrary(session,call,storage){
  const pending=new Map()
  let serving=0,playing
  const grants=grantStore(call,storage,live)
  function live(peer){
    return session.alive&&peer&&session.peers.get(peer.link)===peer
  }
  function local(peer){
    if(!live(peer)) throw closed
    return peer.library??={revision:0,photos:null,files:null,pages:new Map()}
  }
  async function restore(peer){
    if(!peer.trustId) return
    const lib=local(peer)
    peer.restoring=grants.restore(peer,lib)
    try {await peer.restoring} finally {peer.restoring=null}
  }
  const discard=id=>call('discard',{id}).catch(()=>{})
  function cancel(upload){
    pending.delete(upload.id)
    return discard(upload.id)
  }
  async function revoke(peer,kind,disconnect=false){
    const lib=peer.library
    if(!lib) return
    const items=lib[kind]||[]
    lib[kind]=null
    lib.revision++
    const cleanup=items.map(item=>grants.remove(lib,item,disconnect))
    for(const upload of [...pending.values()]) if(upload.peer===peer&&upload.kind===kind) cleanup.push(cancel(upload))
    if(!disconnect&&items.some(row=>row.persistent)) grants.persist(peer)
    await Promise.all(cleanup)
  }
  function drop(peer){
    if(playing?.peer===peer) void stopVideo()
    for(const kind of sections) void revoke(peer,kind,true)
  }
  async function update(peer,{action,kind,enabled,id}){
    const lib=local(peer)
    if(action==='choose'){
      if(!sections.includes(kind)) throw '共享设置无效'
      await grants.choose(peer,lib,kind)
    }else if(action==='set'){
      if(!sections.includes(kind)||typeof enabled!=='boolean') throw '共享设置无效'
      if(enabled!==!!lib[kind]){
        if(enabled){lib[kind]=[];lib.revision++}
        else await revoke(peer,kind)
      }
    }else if(action==='remove'){
      const item=sections.flatMap(key=>lib[key]||[]).find(item=>item.id===id)
      if(!item) throw missing
      for(const key of sections) if(lib[key]) lib[key]=lib[key].filter(entry=>entry!==item)
      lib.revision++
      const cleanup=grants.remove(lib,item,false)
      if(item.persistent) grants.persist(peer)
      await cleanup
    }else if(action!=='status') throw '共享操作无效'
    const state=catalog(local(peer))
    for(const key of sections){
      state[key]?.forEach((item,i)=>{if(item.folder) item.persistent=lib[key][i].persistent})
    }
    return {...state,mobile:true,persistent:!!peer.trustId}
  }
  function start(peer,{kind,name,size}){
    const lib=local(peer)
    if(!sections.includes(kind)||!lib[kind]) throw closed
    if(lib[kind].length>=512) throw '每类最多共享 512 项，请先移除部分内容。'
    if(!integer(size)||size>max) throw '单个文件不能超过 10 GiB。'
    const id=token(), item=metadata({id,name:safeName(name),bytes:size})
    if(videoName(item.name)) item.video=true
    if(kind==='photos'&&!isPhoto(item.name)&&!item.video) throw '同步相册只能选择图片和视频。'
    for(const upload of pending.values()) if(upload.peer===peer) void cancel(upload)
    pending.set(id,{peer,id,item,kind,offset:0})
    return id
  }
  async function append(input,headers){
    const upload=pending.get(headers?.['x-file-id'])
    if(!upload||!live(upload.peer)) throw closed
    const {id,offset,item}=upload
    const bytes=new Uint8Array(input)
    if(upload.busy||String(offset)!==headers['x-file-offset']||bytes.length>chunk||
       !bytes.length||offset+bytes.length>item.bytes) throw '文件分片无效。'
    upload.busy=true
    try{
      await call('write',{id,offset,data:base64(bytes)})
      upload.offset+=bytes.length
    }finally{
      upload.busy=false
      if(!pending.has(id)) await discard(id)
    }
    if(!pending.has(id)) throw closed
  }
  async function finish({id,cancel:abort}){
    const upload=pending.get(id)
    if(abort) return upload&&cancel(upload)
    if(!upload||upload.busy) throw closed
    const {peer,item,kind}=upload
    if(upload.offset!==item.bytes) throw '文件不完整，请重新选择。'
    upload.busy=true
    try{
      if(!item.bytes) await call('write',{id,offset:0,data:''})
      const lib=local(peer)
      if(!pending.has(id)||!lib[kind]||lib[kind].length>=512) throw closed
      pending.delete(id)
      lib[kind].push(item)
      lib.revision++
    }catch(error){await cancel(upload);throw error}
  }
  async function serve(peer,body){
    if(serving>=4) throw 429
    serving++
    try{
      if(peer.restoring) await peer.restoring
      return await respond(peer,body)
    }catch(code){
      throw code===403?403:410
    }finally{serving--}
  }
  async function respond(peer,body){
    const lib=local(peer)
    let query
    try{
      query=JSON.parse(decode(open(peer.key,peer.grant,body)))
      if(!query||Object.keys(query).length!==1) throw 403
    }catch{throw 403}
    let result
    if('List' in query&&(query.List===null||integer(query.List))){
      result=json(query.List===lib.revision?null:catalog(lib))
    }else if(validId(query.Page?.id)&&offsetOK(query.Page.offset)){
      result=json(await pageOf(call,lib,query.Page,metadata,()=>live(peer)))
      if(!live(peer)||!lookup(lib,query.Page.id)) throw 410
    }else if(validId(query.Thumbnail)){
      const item=lookup(lib,query.Thumbnail)
      if(!item?.thumbnail||item.folder||!item.key) throw 410
      result=jpeg(unbase64(await call('libraryThumbnail',{root:item.root,key:item.key})))
      if(!live(peer)||lookup(lib,item.id)!==item) throw 410
    }else if(validId(query.Info)){
      const item=lookup(lib,query.Info)
      if(!item) throw 410
      result=json(metadata(item))
    }else if(validId(query.Read?.id)&&integer(query.Read.offset)){
      const {id,offset}=query.Read
      const item=lookup(lib,id)
      if(!item||item.folder||offset>item.bytes) throw 410
      result=new Uint8Array(Math.min(block,item.bytes-offset))
      for(let i=0;i<result.length;){
        const part=unbase64(await (item.key
          ? call('libraryRead',{root:item.root,key:item.key,offset:offset+i,bytes:item.bytes})
          : call('read',{id,offset:offset+i,temporary:true})))
        if(!live(peer)||lookup(lib,id)!==item||!part.length||i+part.length>result.length) throw 410
        result.set(part,i)
        i+=part.length
      }
    }else throw 403
    return {body:seal(peer.key,peer.grant,result,body),type:'application/octet-stream',transfer:!!query.Read&&result.length>0}
  }
  async function request(peer,query){
    if(!live(peer)) throw closed
    const grant=peer.link.split('/').pop()
    const payload=seal(peer.key,grant,json(query))
    const reply=await session.transport.request(peer.link+'/library','POST',payload,15000)
    if(!live(peer)) throw closed
    if([404,405].includes(reply.status)) throw '对方版本暂不支持相册和文件同步。'
    if([403,410].includes(reply.status)) throw missing
    if(reply.status!==200) throw invalid
    try{
      const plain=open(peer.key,grant,reply.body,payload)
      return query.Read||query.Thumbnail?plain:JSON.parse(decode(plain))
    }catch{throw invalid}
  }
  async function info(peer,id){
    if(!validId(id)) throw missing
    const item=metadata(await request(peer,{Info:id}))
    if(item.id!==id||item.folder) throw invalid
    return item
  }
  async function stopVideo(){
    const active=playing
    playing=undefined
    if(active?.ticket) await closeLanVideo(active.ticket).catch(()=>{})
  }
  async function video(peer,{id,close}){
    if(close!==undefined){
      if(playing?.peer===peer&&playing.ticket===close) await stopVideo()
      return null
    }
    if(playing) await stopVideo()
    const active={peer,id}
    playing=active
    const current=()=>playing===active&&live(peer)
    try{
      const item=await info(peer,id)
      if(!current()||(!item.video&&!videoName(item.name))||!item.bytes) throw missing
      const ticket=await openLanVideo(session.native,item.name,item.bytes,async offset=>{
        if(!current()||!integer(offset)||offset>=item.bytes||offset%block) throw closed
        try{
          const bytes=await request(peer,{Read:{id,offset}})
          if(!current()||bytes.length!==Math.min(block,item.bytes-offset)) throw invalid
          return bytes
        }catch(error){
          if(current()) void stopVideo()
          throw error
        }
      })
      if(!current()){
        await closeLanVideo(ticket)
        throw closed
      }
      active.ticket=ticket
      return ticket
    }catch(error){
      if(playing===active) await stopVideo()
      throw error
    }
  }
  async function copy(peer,id,save){
    const item=await info(peer,id)
    if(save&&item.bytes>max) throw '单个文件不能超过 10 GiB。'
    if(!save&&item.bytes>20*block) throw '文件超过 20 MiB，请保存后查看。'
    const buffer=save?null:new Uint8Array(item.bytes)
    const target=token()
    if(save&&item.bytes) session.activity?.begin(target)
    try{
      for(let offset=0;offset<item.bytes;offset+=block){
        const data=await request(peer,{Read:{id,offset}})
        if(data.length!==Math.min(block,item.bytes-offset)) throw invalid
        if(buffer) buffer.set(data,offset)
        else for(let i=0;i<data.length;i+=chunk){
          if(!live(peer)) throw closed
          await call('write',{id:target,offset:offset+i,data:base64(data.subarray(i,i+chunk))})
        }
      }
      if(buffer) return buffer.buffer
      if(!item.bytes) await call('write',{id:target,offset:0,data:''})
      if(!live(peer)) throw closed
      await call('commit',{id:target,offset:item.bytes})
      const record={...item,id:target,received_at:Math.floor(Date.now()/1000)}
      storage.setItem('lan.received',JSON.stringify([record,...history(storage)]))
    }catch(error){if(save) await discard(target);throw error}
    finally{await session.activity?.end(target)}
    if(!await call('save',{id:target,name:item.name}).catch(()=>false)) throw '已接收，可在传输记录中重试保存。'
    return '所选文件夹'
  }
  async function invoke(command,peer,args,options){
    if(peer?.restoring) await peer.restoring
    switch(command){
      case 'lan_library': return update(peer,args)
      case 'library_file_start': return start(peer,args)
      case 'library_file_chunk': return append(args,options?.headers)
      case 'library_file_finish': return finish(args)
      case 'lan_library_remote': {
        const result=await request(peer,{List:args.revision??null})
        return result===null?null:catalog(result)
      }
      case 'lan_library_page': {
        const {id,offset}=args
        if(!validId(id)||!offsetOK(offset)) throw invalid
        const page=await request(peer,{Page:{id,offset}})
        if(!validPage(page,offset)) throw invalid
        const items=page.items.map(metadata)
        if(new Set(items.map(item=>item.id)).size!==items.length) throw invalid
        return {items,next:page.next}
      }
      case 'lan_library_video': return video(peer,args)
      case 'lan_library_preview': {
        if(!args.thumbnail) return copy(peer,args.id,false)
        if(!validId(args.id)) throw invalid
        return jpeg(await request(peer,{Thumbnail:args.id})).slice().buffer
      }
      case 'lan_library_save': return copy(peer,args.id,true)
    }
  }
  return {serve,invoke,drop,restore}
}
