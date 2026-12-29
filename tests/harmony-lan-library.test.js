import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createLibrary } from '../harmony/lan-library.mjs'

// Independent encoder for the framing in crates/lan-transfer/src/sharing/library.rs.
// Responses use a distinct direction key and authenticate the original packet.
const secret=randomBytes(32), grant='a'.repeat(32), remote='b'.repeat(32)
const id='c'.repeat(32), link='http://192.168.1.3:45873/'+remote
const block=1024*1024
function key(grant,reply){
  return createHmac('sha256',secret).update('autobackup/library/v1').update(Buffer.of(reply?1:0)).update(grant).digest()
}
function seal(grant,value,packet){
  const nonce=randomBytes(12)
  const cipher=createCipheriv('chacha20-poly1305',key(grant,packet),nonce,{authTagLength:16})
  if(packet) cipher.setAAD(packet)
  const data=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))
  return Buffer.concat([cipher.update(data),cipher.final(),cipher.getAuthTag(),nonce])
}
function open(grant,bytes,packet){
  const cipher=createDecipheriv('chacha20-poly1305',key(grant,packet),bytes.slice(-12),{authTagLength:16})
  if(packet) cipher.setAAD(packet)
  cipher.setAuthTag(bytes.slice(-28,-12))
  return Buffer.concat([cipher.update(bytes.slice(0,-28)),cipher.final()])
}

function setup(reply){
  const peer={link,grant,key:secret}
  const request=vi.fn(async(url,method,packet,deadline)=>{
    expect([url,method,deadline]).toEqual([link+'/library','POST',15000])
    const query=JSON.parse(open(remote,packet))
    return {status:200,body:seal(remote,reply(query),packet)}
  })
  const session={alive:true,peers:new Map([[link,peer]]),transport:{request}}
  const contents=new Map(), records=new Map()
  const call=vi.fn(async (op,args)=>{
    const {id,offset}=args
    switch(op){
      case 'discard': contents.delete(id);return
      case 'write': {
        const prev=contents.get(id)||Buffer.alloc(0)
        const bytes=Buffer.from(args.data,'base64')
        expect(bytes.length).toBeLessThanOrEqual(256*1024)
        expect(offset).toEqual(prev.length)
        contents.set(id,Buffer.concat([prev,bytes]))
        return
      }
      case 'read':
        expect(args.temporary).toBe(true)
        return contents.get(id).subarray(offset,offset+256*1024).toString('base64')
      case 'commit': expect(contents.get(id).length).toBe(offset);return
      case 'save': return false
      default: throw Error(op)
    }
  })
  const library=createLibrary(session,call,{setItem:(k,v)=>records.set(k,v),getItem:k=>records.get(k)})
  const invoke=(cmd,args,headers)=>library.invoke(cmd,peer,args,{headers})
  const query=async q=>{
    const packet=seal(grant,q)
    const result=await library.serve(peer,packet)
    return open(grant,result.body,packet)
  }
  return {library,peer,request,call,contents,records,query,invoke}
}

it('uses the same directional keys, nonce suffix and read offsets as the Rust peer',async()=>{
  const {invoke,query,contents,peer,library}=setup()
  await invoke('lan_library',{action:'set',kind:'files',enabled:true})
  const data=randomBytes(block+5)
  const id=await invoke('library_file_start',{kind:'files',name:'report.pdf',size:data.length})
  for(let i=0;i<data.length;i+=256*1024) await invoke('library_file_chunk',data.subarray(i,i+256*1024),
    {'x-file-id':id,'x-file-offset':String(i)})
  await invoke('library_file_finish',{id})
  const meta={id,name:'report.pdf',bytes:data.length}
  expect(JSON.parse(await query({List:null}))).toEqual({revision:2,files:[meta],photos:null})
  expect(JSON.parse(await query({List:2}))).toBeNull()
  expect(JSON.parse(await query({Info:id}))).toEqual(meta)
  expect(data.subarray(2,block+2).equals(await query({Read:{id,offset:2}}))).toBe(true)
  expect(data.subarray(block).equals(await query({Read:{id,offset:block}}))).toBe(true)
  await expect(query({Read:{id,offset:data.length+1}})).rejects.toBe(410)
  const other={link:link+'c',grant:remote,key:secret}
  await expect(library.serve(peer,seal(other.grant,{List:null}))).rejects.toBe(403)
  library.drop(peer)
  expect(contents.size).toBe(0)
})

it('discards an in-flight read when sharing is revoked while waiting on storage',async()=>{
  const {call,invoke,query}=setup()
  await invoke('lan_library',{action:'set',kind:'files',enabled:true})
  const id=await invoke('library_file_start',{kind:'files',name:'file',size:1})
  await invoke('library_file_chunk',Buffer.of(5),{'x-file-id':id,'x-file-offset':'0'})
  await invoke('library_file_finish',{id})
  const hold=Promise.withResolvers()
  call.mockReturnValueOnce(hold.promise)
  const read=query({Read:{id,offset:0}})
  await invoke('lan_library',{action:'set',kind:'files',enabled:false})
  hold.resolve('BQ==')
  await expect(read).rejects.toBe(410)
})

it('receives full blocks and a partial tail, retaining a finished receipt if export is cancelled',async()=>{
  const data=randomBytes(block+8), info={id,name:'photo.png',bytes:data.length}
  const {invoke,request,contents,records}=setup(query=>{
    if(query.Info===id) return info
    if(query.Read?.id===id) return data.subarray(query.Read.offset,query.Read.offset+block)
    throw Error('unexpected query')
  })
  await expect(invoke('lan_library_save',{id})).rejects.toContain('重试保存')
  expect(request).toHaveBeenCalledTimes(3)
  const [record]=JSON.parse(records.get('lan.received'))
  expect(record.id).not.toBe(id)
  expect(data.equals(contents.get(record.id))).toBe(true)
})

it('never promotes a partial or truncated remote file to transfer history',async()=>{
  const {invoke,records,contents}=setup(query=>query.Info?{id,name:'x',bytes:block+8}:
    Buffer.alloc(query.Read.offset===0?block:7))
  await expect(invoke('lan_library_save',{id})).rejects.toContain('无法读取')
  expect(contents.size).toBe(0)
  expect(records.size).toBe(0)
})

it.each([
  {id,name:'../outside',bytes:1},{id:'bad-id',name:'x',bytes:1},{id,name:'x',bytes:-1},
  {id,name:'x',bytes:10*1024**3+1},{id,name:'x',bytes:2.5}
])('rejects invalid catalog metadata before rendering rows or reading any files',async entry=>{
  const {invoke,call}=setup(()=>({revision:1,files:[entry],photos:null}))
  await expect(invoke('lan_library_remote',{})).rejects.toBeTruthy()
  expect(call).not.toHaveBeenCalled()
})

it('bounds previews before issuing read requests and reports unsupported peers',async()=>{
  const {invoke,request}=setup(()=>({id,name:'large.jpg',bytes:20*block+1}))
  await expect(invoke('lan_library_preview',{id})).rejects.toContain('20 MiB')
  expect(request).toHaveBeenCalledOnce()
  request.mockResolvedValueOnce({status:404})
  await expect(invoke('lan_library_remote',{})).rejects.toContain('不支持')
})
