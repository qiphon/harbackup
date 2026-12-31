import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { forgetLibrary } from '../harmony/lan-live.mjs'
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

function setup(reply,{records=new Map(),trustId,native}={}){
  const peer={link,grant,key:secret,trustId}
  const request=vi.fn(async(url,method,packet,deadline)=>{
    expect([url,method,deadline]).toEqual([link+'/library','POST',15000])
    const query=JSON.parse(open(remote,packet))
    return {status:200,body:seal(remote,reply(query),packet)}
  })
  const session={native,alive:true,peers:new Map([[link,peer]]),transport:{request}}
  const contents=new Map()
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
  const storage={setItem:(k,v)=>records.set(k,v),getItem:k=>records.get(k),removeItem:k=>records.delete(k)}
  const library=createLibrary(session,call,storage)
  const invoke=(cmd,args,headers)=>library.invoke(cmd,peer,args,{headers})
  const query=async q=>{
    const packet=seal(grant,q)
    const result=await library.serve(peer,packet)
    return open(grant,result.body,packet)
  }
  return {library,peer,request,call,contents,records,query,invoke,storage}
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

const video={id:'d'.repeat(32),video:true,thumbnail:true,name:'视频.mp4',bytes:block+1}
const album={id,name:'全部照片和视频',bytes:0,folder:true,video:false,thumbnail:false}
const jpeg=Buffer.of(255,216,255,42)

it('reads current AutoBackup album roots, mixed media, folder pages and JPEG thumbnails',async()=>{
  const {invoke}=setup(q=>{
    if('List' in q) return {revision:2,photos:[album,video],files:[{...album,id:remote,name:'文档'}]}
    if(q.Page?.id===id&&q.Page.offset===0) return {items:[video],next:60}
    if(q.Thumbnail===video.id) return jpeg
    if(q.Info===id) return album
    throw Error('wrong query')
  })
  const listing=await invoke('lan_library_remote',{})
  expect(listing.photos[0]).toMatchObject({folder:true,name:album.name})
  expect(listing.photos[1]).toEqual(video)
  expect(listing.files[0].folder).toBe(true)
  expect(await invoke('lan_library_page',{id,offset:0})).toEqual({items:[video],next:60})
  const cover=await invoke('lan_library_preview',{id:video.id,thumbnail:true})
  expect(Buffer.from(cover)).toEqual(jpeg)
  await expect(invoke('lan_library_save',{id})).rejects.toContain('无法读取')
})

it('rejects oversized, non-advancing or malformed pages and non-JPEG thumbnails',async()=>{
  const {invoke,request}=setup(q=>q.Thumbnail?Buffer.from('bad'):q.Page.offset===0?
    {items:[],next:0}:q.Page.offset===60?{items:[{...video,folder:1}],next:null}:
      {items:Array(61).fill(video),next:null})
  await expect(invoke('lan_library_page',{id,offset:-1})).rejects.toBeTruthy()
  expect(request).not.toHaveBeenCalled()
  for(const offset of [0,60,120]) await expect(invoke('lan_library_page',{id,offset})).rejects.toBeTruthy()
  await expect(invoke('lan_library_preview',{id,thumbnail:true})).rejects.toBeTruthy()
})

it('shares only opaque per-pair IDs, reuses page IDs and revokes all descendants during a read',async()=>{
  const {call,invoke,query,records}=setup()
  const row={key:'child',folder:true,name:'子目录',bytes:0}
  const clip={key:'film',name:'影片.mp4',bytes:4,thumbnail:true,video:true}
  const hold=Promise.withResolvers()
  call.mockImplementation(async(op,args)=>{
    if(op==='libraryChoose') return {key:'chosen',name:'共享',persistent:false}
    expect(args.root).toBe('chosen')
    if(op==='libraryPage') return args.key===''?{items:[row],next:null}:{items:[clip],next:null}
    if(op==='libraryThumbnail') return jpeg.toString('base64')
    if(op==='libraryRead') return args.offset?hold.promise:Buffer.from('test').toString('base64')
    if(op!=='libraryRelease') throw Error(op)
  })
  const granted=await invoke('lan_library',{action:'choose',kind:'files'})
  expect(granted).toMatchObject({mobile:true,persistent:false})
  expect(records.size).toBe(0)
  const [root]=JSON.parse(await query({List:null})).files
  expect(root).toEqual({id:expect.any(String),name:'共享',folder:true,bytes:0})
  const page=async id=>JSON.parse(await query({Page:{id,offset:0}})).items[0]
  const child=await page(root.id)
  expect(child).toEqual(await page(root.id))
  const film=await page(child.id)
  expect(JSON.parse(await query({Info:film.id}))).toEqual({id:film.id,name:clip.name,bytes:4,video:true,thumbnail:true})
  expect(await query({Thumbnail:film.id})).toEqual(jpeg)
  expect(await query({Read:{id:film.id,offset:0}})).toEqual(Buffer.from('test'))
  await expect(query({Read:{id:child.id,offset:0}})).rejects.toBe(410)
  const read=query({Read:{id:film.id,offset:1}})
  await invoke('lan_library',{action:'remove',id:root.id})
  hold.resolve(Buffer.from('est').toString('base64'))
  await expect(read).rejects.toBe(410)
  await expect(page(child.id)).rejects.toBe(410)
  await expect(query({Info:film.id})).rejects.toBe(410)
  expect(call).toHaveBeenCalledWith('libraryRelease',{root:'chosen'})
})

it('restores only persistent roots to the same trust ID and replaces all wire IDs',async()=>{
  const trustId='b'.repeat(64), records=new Map()
  const first=setup(null,{trustId,records})
  first.call.mockResolvedValueOnce({name:'相册',key:'album',persistent:true})
  const chosen=await first.invoke('lan_library',{action:'choose',kind:'photos'})
  first.call.mockResolvedValueOnce({name:'临时目录',key:'ephemeral',persistent:false})
  await first.invoke('lan_library',{action:'choose',kind:'files'})
  first.library.drop(first.peer)
  expect(first.call).toHaveBeenCalledWith('libraryRelease',{root:'ephemeral'})
  expect(first.call).not.toHaveBeenCalledWith('libraryRelease',{root:'album'})
  const other=setup(null,{trustId:'a'.repeat(64),records})
  await other.library.restore(other.peer)
  expect((await other.invoke('lan_library',{action:'status'})).photos).toBeNull()
  expect(other.call).not.toHaveBeenCalled()
  const second=setup(null,{trustId,records})
  second.call.mockResolvedValue(true)
  await second.library.restore(second.peer)
  const restored=await second.invoke('lan_library',{action:'status'})
  expect(second.call).toHaveBeenCalledWith('libraryRestore',{root:'album'})
  expect(restored.photos[0].id).not.toBe(chosen.photos[0].id)
  expect(restored.photos[0].persistent).toBe(true)
  expect(restored.files).toBeNull()
  await second.invoke('lan_library',{action:'set',kind:'photos',enabled:false})
  expect(second.call).toHaveBeenCalledWith('libraryRelease',{root:'album'})
  expect(records.size).toBe(0)
  second.call.mockResolvedValueOnce({name:'文档',key:'folder',persistent:true})
  await second.invoke('lan_library',{action:'choose',kind:'files'})
  await forgetLibrary(second.storage,second.call,trustId)
  expect(second.call).toHaveBeenCalledWith('libraryRelease',{root:'folder'})
  expect(records.size).toBe(0)
})

it('streams requested video blocks only and closes the native ticket on disconnection',async()=>{
  const ticket='https://harbackup.invalid/session'
  const native=vi.fn(async op=>op==='lanMediaOpen'?ticket:true)
  const {invoke,request,library,peer}=setup(q=>q.Info===video.id?video:
    q.Read.id===video.id&&q.Read.offset===block?Buffer.of(1):Buffer.alloc(0),{native})
  expect(await invoke('lan_library_video',{id:video.id})).toBe(ticket)
  expect(request).toHaveBeenCalledOnce()
  await globalThis.harmonyReadVideo(ticket,1,block)
  expect(native).toHaveBeenCalledWith('lanMediaReply',{id:ticket,part:1,text:'AQ=='})
  library.drop(peer)
  expect(native).toHaveBeenCalledWith('lanMediaClose',{id:ticket})
  await globalThis.harmonyReadVideo(ticket,2,0)
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps mixed pages and streams large live videos while limiting saved files',async()=>{
  const huge={...video,bytes:11*1024**3}
  const small={id:remote,name:'笔记.txt',bytes:3}
  const native=vi.fn(async()=> 'https://harbackup.invalid/media/large')
  const {invoke}=setup(q=>q.Page?{items:[huge,small],next:null}:huge,{native})
  expect((await invoke('lan_library_page',{id,offset:0})).items).toEqual([huge,small])
  await expect(invoke('lan_library_save',{id:huge.id})).rejects.toContain('10 GiB')
  const ticket=await invoke('lan_library_video',{id:huge.id})
  expect(native).toHaveBeenCalledWith('lanMediaOpen',{name:huge.name,size:huge.bytes})
  await invoke('lan_library_video',{close:ticket})
  expect(native).toHaveBeenCalledWith('lanMediaClose',{id:ticket})
})
