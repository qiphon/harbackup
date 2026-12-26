import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {randomUUID} from 'node:crypto'
import {afterEach, expect, it, vi} from 'vitest'
import ts from 'typescript'
import {createLan} from '../harmony/lan.mjs'

const local='192.168.1.2', sender='192.168.1.3'
const compiled=new Map()
function load(path,modules){
  if(!compiled.has(path)){
    const source=readFileSync('harmony/entry/src/main/ets/'+path+'.ets','utf8')
    compiled.set(path,ts.transpileModule(source,{
      compilerOptions:{esModuleInterop:false,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
    }).outputText)
  }
  const exports={}
  runInNewContext(compiled.get(path),{exports,require:name=>modules[name],setTimeout,clearTimeout,Date})
  return exports
}
function socket(){
  const handlers={}
  return {
    on:(name,fn)=>{handlers[name]=fn},emit:(name,msg)=>handlers[name]?.(msg),
    close:vi.fn(async()=>{}),send:vi.fn(async()=>{}),
    receive(data,ip=sender){
      const message=typeof data==='string'?new TextEncoder().encode(data).buffer:data
      this.emit('message',{message,remoteInfo:{address:ip}})
    }
  }
}

// Run the actual ArkTS worker, main-thread bridge and JS protocol together.
// Replace only Harmony system APIs. No network, device or real files needed.
const cleanup=[]
function setup(){
  const events=[],workers=[],servers=[],files=new Map(),store=new Map()
  const fs={
    OpenMode:{CREATE:1,WRITE_ONLY:2,TRUNC:4},
    openSync:vi.fn(path=>{files.set(path,0);return {fd:path}}),
    closeSync:vi.fn(),
    writeSync:vi.fn((fd,data)=>{
      const length=Math.min(128*1024,data.byteLength)
      files.set(fd,files.get(fd)+length)
      return length
    }),
    stat:vi.fn(async path=>({size:files.get(path)})),
    rename:vi.fn(async(from,to)=>{files.set(to,files.get(from));files.delete(from)}),
    unlinkSync:path=>files.delete(path),unlink:async path=>files.delete(path)
  }
  const protocol=load('pages/LanProtocol',{})
  const modules={
    './LanProtocol':protocol,'../pages/LanProtocol':protocol,
    '@kit.ArkTS':{buffer:Buffer,util:{generateRandomUUID:randomUUID,
      TextEncoder:class {encodeInto(value){return new TextEncoder().encode(value)}},
      Base64Helper:class {
        encodeToStringSync(data){return Buffer.from(data).toString('base64')}
        decodeSync(data){return new Uint8Array(Buffer.from(data,'base64'))}
      }}},
    '@kit.CoreFileKit':{fileIo:fs},
    '@kit.NetworkKit':{
      connection:{getAllNets:async()=>[local,'10.0.0.2'],getConnectionProperties:async address=>({
        interfaceName:'wlan0',linkAddresses:[{address:{address},prefixLength:24}]})},
      socket:{
        constructTCPSocketServerInstance(){
          const listener=socket()
          delete listener.close // API 12–19
          listener.listen=async({address})=>{listener.address=address}
          listener.setExtraOptions=async()=>{}
          listener.getLocalAddress=async()=>({port:45873})
          servers.push(listener)
          return listener
        },
        constructUDPSocketInstance:()=>({...socket(),bind:async()=>{},setExtraOptions:async()=>{}})
      }
    },
    '@ohos.worker':{ default:{ThreadWorker:class {
      terminate=vi.fn()
      constructor(){
        workers.push(this)
        this.port={postMessage:data=>queueMicrotask(()=>this.onmessage({data}))}
        load('workers/LanServer',{...modules,'@ohos.worker':{default:{workerPort:this.port}}})
      }
      postMessage(data){queueMicrotask(()=>this.port.onmessage({data}))}
    }}}
  }
  const {Lan}=load('pages/Lan',modules)
  const controller={async runJavaScript(js){
    const e=JSON.parse(js.slice(js.indexOf('(')+1,-1))
    events.push(e)
    globalThis.harmonyLanEvent?.(e)
  }}
  const lan=new Lan(controller,{cacheDir:'/cache',filesDir:'/saved'})
  const native=async(_,args)=>lan.perform(args)
  const storage={getItem:key=>store.get(key),setItem:(k,v)=>store.set(k,v),removeItem:key=>store.delete(key)}
  const {invoke}=createLan(native,storage,()=>[],()=>'A')
  cleanup.push(()=>invoke('lan_sharing_stop'))
  return {events,workers,servers,files,fs,invoke,
    start:localIp=>invoke('lan_sharing_start',{localIp,name:'A'}),
    command:(op,args)=>lan.perform({op,...args}),
    open(){const peer=socket();servers.at(-1).emit('connect',peer);return peer}}
}
afterEach(async()=>{
  while(cleanup.length) await cleanup.pop()()
  vi.useRealTimers()
})
const header=(path,size,extra='')=>'PUT /'+path+' HTTP/1.1\r\nHost: '+local+':45873\r\n'+extra+'Content-Length: '+size+'\r\n\r\n'
const room=(code,size)=>header('room/upload/video.mp4',size,'X-Room-Code: '+code+'\r\n')
const response=peer=>Buffer.from(peer.send.mock.calls[0][0].data).toString()

it('streams a 16 MiB burst with partial writes through a single FD and sends only the header across ArkWeb',async()=>{
  const {start,open,invoke,events,files,fs}=setup()
  await start()
  const {browser_code:code}=await invoke('lan_sharing_status')
  const peer=open(),chunk=new ArrayBuffer(262144),bytes=chunk.byteLength*64+2
  const head=room(code,bytes)
  peer.receive(head.slice(0,11))
  peer.receive(head.slice(11)+'xy')
  for(let i=0;i<64;i++) peer.receive(chunk)
  await vi.waitFor(()=>expect(peer.send).toHaveBeenCalledOnce())
  expect(response(peer)).toMatch(/^HTTP\/1\.1 201/)
  expect(fs.openSync).toHaveBeenCalledOnce()
  expect(fs.writeSync).toHaveBeenCalledTimes(129)
  expect(fs.closeSync).toHaveBeenCalledOnce()
  expect(fs.stat).toHaveBeenCalledOnce()
  expect(fs.rename).toHaveBeenCalledOnce()
  expect(events.filter(e=>e.data).map(e=>[e.kind,atob(e.data)])).toEqual([['receipt',head]])
  const [receipt]=await invoke('lan_history')
  expect(receipt).toMatchObject({name:'video.mp4',bytes})
  expect([...files]).toEqual([['/saved/lan-'+receipt.id,bytes]])
  expect((await invoke('lan_sharing_status')).browser_entries[0].file.id).toBe(receipt.id)
})

it('rejects invalid grants, lengths, origin and names before opening a file, and deletes abandoned uploads',async()=>{
  const {start,open,invoke,files,fs,command}=setup()
  await start()
  const {browser_code:code}=await invoke('lan_sharing_status')
  const id='a'.repeat(32)
  await command('grant',{id,ip:sender,until:0})
  for(const request of [room('wrong',1),room(code,10737418241),room(code,'1\r\nContent-Length: 2'),
    room(code,'1\r\nOrigin: http://other'),room(code,'1\r\nTransfer-Encoding: chunked'),
    room(code,1).replace('video.mp4','..%2Ffoo'),header('b'.repeat(32)+'/files/no',1)]){
    const peer=open()
    peer.receive(request)
    expect(peer.close).toHaveBeenCalledOnce()
  }
  const wrong=open()
  wrong.receive(header(id+'/files/x',2),'192.168.1.4')
  expect(wrong.close).toHaveBeenCalledOnce()
  expect(fs.openSync).not.toHaveBeenCalled()
  const revoked=open()
  revoked.receive(header(id+'/files/x',2)+'a')
  expect(files.size).toBe(1)
  await command('revoke',{id})
  expect(revoked.close).toHaveBeenCalledOnce()
  expect(files.size).toBe(0)
  const short=open()
  short.receive(room(code,8)+'abc')
  short.emit('close')
  open().receive(room(code,2)+'abc')
  fs.writeSync.mockReturnValueOnce(0)
  open().receive(room(code,3)+'abc')
  expect(files.size).toBe(0)
  expect(fs.rename).not.toHaveBeenCalled()
  expect(await invoke('lan_history')).toEqual([])
})

it('checks the on-disk size before commit and keeps the wire format for control requests and empty files',async()=>{
  const {start,open,invoke,files,fs}=setup()
  await start()
  const {browser_code:code}=await invoke('lan_sharing_status')
  const failed=open()
  fs.stat.mockResolvedValueOnce({size:0})
  failed.receive(room(code,3)+'abc')
  await vi.waitFor(()=>expect(failed.send).toHaveBeenCalledOnce())
  expect(response(failed)).toMatch(/^HTTP\/1\.1 400/)
  expect(files.size).toBe(0)
  const control=open()
  control.receive('POST /room/events HTTP/1.1\r\nHost: '+local+':45873\r\nX-Room-Code: '+code+'\r\nContent-Length: 4\r\n\r\nte')
  control.receive('st')
  await vi.waitFor(()=>expect(control.send).toHaveBeenCalledOnce())
  expect(response(control)).toMatch(/^HTTP\/1\.1 201/)
  expect((await invoke('lan_sharing_status')).browser_entries[0].text).toBe('test')
  const grant=(await invoke('lan_start')).split('/').pop()
  const empty=open()
  empty.receive(header(grant+'/files/empty',0))
  await vi.waitFor(()=>expect(empty.send).toHaveBeenCalledOnce())
  expect(response(empty)).toMatch(/^HTTP\/1\.1 201/)
  expect(await invoke('lan_history')).toMatchObject([{name:'empty',bytes:0}])
})

it('removes partial files on expiry, link rotation and shutdown and can bind new addresses without server.close',async()=>{
  vi.useFakeTimers()
  const {start,open,invoke,servers,workers,events,files}=setup()
  await start(local)
  const pending=async()=>{
    const grant=(await invoke('lan_start')).split('/').pop()
    const peer=open()
    peer.receive(header(grant+'/files/x',2)+'a')
    expect(files.size).toBe(1)
    return peer
  }
  const expired=await pending()
  vi.setSystemTime(Date.now()+900001)
  expired.receive('b')
  expect(files.size).toBe(0)
  const rotated=await pending()
  await invoke('lan_start')
  expect(rotated.close).toHaveBeenCalledOnce()
  expect(files.size).toBe(0)
  await pending()
  await invoke('lan_sharing_stop')
  expect(files.size).toBe(0)
  expect(workers[0].terminate).toHaveBeenCalledOnce()
  await start('10.0.0.2')
  const count=events.length
  workers[0].onmessage({data:{event:{kind:'incoming',id:'rx-old',ip:sender,data:'AA=='}}})
  expect(events).toHaveLength(count)
  await invoke('lan_sharing_stop')
  await start(local)
  expect(servers.map(s=>s.address)).toEqual([local,'10.0.0.2',local])
})
