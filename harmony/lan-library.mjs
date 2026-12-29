// Wire format shared with crates/lan-transfer/src/sharing/library.rs. A catalog
// belongs to a single live pairing. There is no browser or persisted grant.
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
  if(!validId(item?.id)||!integer(item.bytes)||item.bytes>max||typeof item.name!=='string'||
    safeName(item.name)!==item.name||/[\x80-\x9f]/.test(item.name)) throw invalid
  return {id:item.id,name:item.name,bytes:item.bytes}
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
      if(seen.has(row.id)||kind==='photos'&&!isPhoto(row.name)) throw invalid
      seen.add(row.id)
      return row
    })
  }
  return result
}
function lookup(lib,id){
  return lib.photos?.find(item=>item.id===id)??lib.files?.find(item=>item.id===id)
}

export const libraryCommands=new Set(['lan_library','library_file_start','library_file_chunk',
  'library_file_finish','lan_library_remote','lan_library_preview','lan_library_save'])

export function createLibrary(session,call,storage){
  const pending=new Map()
  let serving=0
  function live(peer){
    return session.alive&&peer&&session.peers.get(peer.link)===peer
  }
  function local(peer){
    if(!live(peer)) throw closed
    return peer.library??={revision:0,photos:null,files:null}
  }
  const discard=id=>call('discard',{id}).catch(()=>{})
  function cancel(upload){
    pending.delete(upload.id)
    return discard(upload.id)
  }
  async function revoke(peer,kind){
    const lib=peer.library
    if(!lib) return
    const items=lib[kind]||[]
    lib[kind]=null
    lib.revision++
    for(const upload of [...pending.values()]) if(upload.peer===peer&&upload.kind===kind) await cancel(upload)
    for(const item of items) await discard(item.id)
  }
  function drop(peer){
    for(const kind of sections) void revoke(peer,kind)
  }
  async function update(peer,{action,kind,enabled,id}){
    const lib=local(peer)
    if(action==='set'){
      if(!sections.includes(kind)||typeof enabled!=='boolean') throw '共享设置无效'
      if(enabled!==!!lib[kind]){
        if(enabled){lib[kind]=[];lib.revision++}
        else await revoke(peer,kind)
      }
    }else if(action==='remove'){
      const item=lookup(lib,id)
      if(!item) throw missing
      for(const key of sections) if(lib[key]) lib[key]=lib[key].filter(entry=>entry!==item)
      lib.revision++
      await discard(item.id)
    }else if(action!=='status') throw '共享操作无效'
    return catalog(local(peer))
  }
  function start(peer,{kind,name,size}){
    const lib=local(peer)
    if(!sections.includes(kind)||!lib[kind]) throw closed
    if(lib[kind].length>=512) throw '每类最多共享 512 项，请先移除部分内容。'
    if(!integer(size)||size>max) throw '单个文件不能超过 10 GiB。'
    const id=token(), item=metadata({id,name:safeName(name),bytes:size})
    if(kind==='photos'&&!isPhoto(item.name)) throw '同步相册只能选择图片。'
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
      if(!pending.has(id)||!lib[kind]) throw closed
      pending.delete(id)
      lib[kind].push(item)
      lib.revision++
    }catch(error){await cancel(upload);throw error}
  }
  async function serve(peer,body){
    if(serving>=4) throw 429
    const lib=local(peer)
    let query
    try{
      query=JSON.parse(decode(open(peer.key,peer.grant,body)))
      if(!query||Object.keys(query).length!==1) throw 403
    }catch{throw 403}
    let result
    if('List' in query&&(query.List===null||integer(query.List))){
      result=json(query.List===lib.revision?null:lib)
    }else if(validId(query.Info)){
      const item=lookup(lib,query.Info)
      if(!item) throw 410
      result=json(item)
    }else if(validId(query.Read?.id)&&integer(query.Read.offset)){
      const {id,offset}=query.Read
      const item=lookup(lib,id)
      if(!item||offset>item.bytes) throw 410
      result=new Uint8Array(Math.min(block,item.bytes-offset))
      serving++
      try{
        for(let i=0;i<result.length;){
          const part=unbase64(await call('read',{id,offset:offset+i,temporary:true}))
          if(!live(peer)||lookup(lib,id)!==item||!part.length||i+part.length>result.length) throw 410
          result.set(part,i)
          i+=part.length
        }
      }catch{throw 410}finally{serving--}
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
      return query.Read?plain:JSON.parse(decode(plain))
    }catch{throw invalid}
  }
  async function copy(peer,id,save){
    if(!validId(id)) throw missing
    const item=metadata(await request(peer,{Info:id}))
    if(item.id!==id) throw invalid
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
    switch(command){
      case 'lan_library': return update(peer,args)
      case 'library_file_start': return start(peer,args)
      case 'library_file_chunk': return append(args,options?.headers)
      case 'library_file_finish': return finish(args)
      case 'lan_library_remote': {
        const result=await request(peer,{List:args.revision??null})
        return result===null?null:catalog(result)
      }
      case 'lan_library_preview': return copy(peer,args.id,false)
      case 'lan_library_save': return copy(peer,args.id,true)
    }
  }
  return {serve,invoke,drop}
}
