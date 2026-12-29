import { it, expect } from 'vitest'
import { room, imagePreview } from '../harmony/lan-room.mjs'
import { encode, token } from '../harmony/lan-http.mjs'

function setup(){
  const store=new Map(),files=new Map()
  const storage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}
  const session={alive:true,enabled:true,code:'123456789abc',address:'10.1.2.3:45873'}
  const call=async(op,{id,data,offset})=>{
    if(op==='write') files.set(id,data)
    if(op==='read') return offset? '':files.get(id)
    if(op==='discard') files.delete(id)
  }
  const host=room(session,call,storage,null,()=>{throw 410},()=>{})
  const request={ip:'10.1.2.5',path:'/room/events',method:'GET',headers:{'x-room-code':session.code}}
  return {session,request,host,storage,call,files}
}
it('requires the current room code, scopes downloads to published receipts and revokes the link when closed',async()=>{
  const {host,session,request,storage,call}=setup()
  expect(()=>host.route({...request,headers:{}})).toThrow()
  expect(host.route({...request,method:'POST',body:encode('from web')})).toEqual({status:201})
  const upload=await host.receive({...request,path:'/room/upload/%E7%85%A7%E7%89%87.jpg',size:6})
  const data=Uint8Array.from([255,216,255,0,255,217])
  await upload.append(data,0)
  await upload.commit()
  const rows=JSON.parse(host.route(request).body)
  expect(rows[0].text).toBe('from web')
  expect(rows[1].file.name).toBe('照片.jpg')
  const id=rows[1].file.id
  const get={...request,path:'/room/download/'+id,method:'POST',body:encode('code='+session.code)}
  expect(()=>host.route({...get,body:encode('code=invalid')})).toThrow()
  const response=host.route(get)
  expect(response.file.active()).toBe(true)
  expect(new Uint8Array(await imagePreview(call,storage,id))).toEqual(data)
  await expect(imagePreview(call,storage,token())).rejects.toBeTruthy()
  session.alive=false
  expect(response.file.active()).toBe(false)
})
it('requires the active cast key and matching sender for each frame',()=>{
  const {host,request}=setup()
  const cast={...request,path:'/room/cast',method:'POST',headers:{...request.headers,accept:'application/json'}}
  const key=JSON.parse(host.route(cast).body)
  const frame={...cast,method:'PUT',headers:{'x-cast-key':key},body:encode('/9j/AA==')}
  expect(()=>host.route({...frame,ip:'10.1.2.6'})).toThrow()
  expect(()=>host.route({...frame,headers:{}})).toThrow()
  expect(()=>host.route({...frame,body:encode('not jpeg')})).toThrow()
  expect(host.route(frame)).toEqual({status:204})
  expect(host.source()).toBe(request.ip)
  expect(host.read(false)).toBe('/9j/AA==')
  expect(host.read(true)).toBeNull()
  expect(()=>host.route(frame)).toThrow()
})
it('rechecks expiring one-off grants for each chunk and discards incomplete data',async()=>{
  const {host,session,request,files}=setup()
  const grant=token()
  session.receive={grant,until:Date.now()+60000}
  const file=await host.receive({...request,path:'/'+grant+'/files/note.txt',size:5})
  await file.append(encode('part'),0)
  session.receive.until=Date.now()-1
  await expect(file.append(encode('2'),4)).rejects.toBeTruthy()
  await expect(file.commit()).rejects.toBeTruthy()
  await file.abort()
  expect(files.size).toBe(0)
  expect(host.temporaryLink()).toBeUndefined()
})
it('denies room uploads without the access code and rejects traversal before writing',async()=>{
  const {host,request,files}=setup()
  await expect(host.receive({...request,path:'/room/upload/private',headers:{},size:2})).rejects.toBeTruthy()
  await expect(host.receive({...request,path:'/room/upload/..%2Fprivate',size:2})).rejects.toBeTruthy()
  expect(files.size).toBe(0)
})

it.each([
  ['dng','49492a0008000000'],['tiff','4d4d002a00000008'],
  ['heic','0000001066747970686569630000000000000000'],
  ['heif','00000010667479706d6966310000000000000000']
])('previews a received %s only when its header matches the image family',async(ext,hex)=>{
  const {storage,call,files}=setup()
  const id=token()
  const bytes=Buffer.from(hex,'hex')
  storage.setItem('lan.received',JSON.stringify([{id,name:'image.'+ext,bytes:bytes.length}]))
  files.set(id,bytes.toString('base64'))
  expect(Buffer.from(await imagePreview(call,storage,id))).toEqual(bytes)
  files.set(id,Buffer.alloc(bytes.length).toString('base64'))
  await expect(imagePreview(call,storage,id)).rejects.toBeTruthy()
})
