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
function setup({mdns,udp=true,listen,cached=[],background}={}){
  const events=[],workers=[],servers=[],files=new Map(cached),store=new Map()
  const fs={
    OpenMode:{CREATE:1,WRITE_ONLY:2,TRUNC:4},
    listFile:async dir=>[...files.keys()].filter(path=>path.startsWith(dir+'/')).map(path=>path.slice(dir.length+1)),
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
      mdns,
      connection:{getAllNets:async()=>[local,'10.0.0.2'],getConnectionProperties:async address=>({
        interfaceName:'wlan0',linkAddresses:[{address:{address},prefixLength:24}]})},
      socket:{
        constructTCPSocketServerInstance(){
          const listener=socket()
          delete listener.close // API 12–19
          listener.listen=async({address,port})=>{
            listener.address=address
            listener.port=listen?await listen(port):45873
          }
          listener.setExtraOptions=async()=>{}
          listener.getLocalAddress=async()=>({port:listener.port})
          servers.push(listener)
          return listener
        },
        constructUDPSocketInstance:()=>({...socket(),bind:async()=>{if(!udp) throw Error('unavailable')},setExtraOptions:async()=>{}})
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
  const {invoke}=createLan(native,storage,()=>[],()=>'A',background)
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

function bonjour(){
  const scanner={...socket(),startSearchingMDNS:vi.fn(),stopSearchingMDNS:vi.fn(),off:vi.fn()}
  const mdns={
    createDiscoveryService:vi.fn(()=>scanner),
    addLocalService:vi.fn(async(_,service)=>service),
    removeLocalService:vi.fn(async()=>{}),
    resolveLocalService:vi.fn(async(_,service)=>({...service,port:45873,
      host:{address:sender},serviceAttribute:[{key:'name',value:[...Buffer.from('客厅电脑')]}]}))
  }
  return {scanner,mdns}
}

it('advertises and discovers AutoBackup Bonjour peers without UDP and retries an occupied sharing port',async()=>{
  const {scanner,mdns}=bonjour()
  const listen=vi.fn(async port=>{
    if(port===45873) throw {code:2303198}
    return 53210
  })
  const {start,invoke}=setup({mdns,udp:false,listen})
  await start()
  expect(listen.mock.calls).toEqual([[45873],[0]])
  expect(scanner.startSearchingMDNS).toHaveBeenCalledOnce()
  const [context,service]=mdns.addLocalService.mock.calls[0]
  expect(service).toEqual({
    host:{address:local},port:53210,serviceType:'_autobackup._tcp',
    serviceName:expect.stringMatching(/^autobackup-[0-9a-f]{32}$/),serviceAttribute:[{key:'name',value:[65]}]
  })
  scanner.emit('serviceFound',service)
  expect(mdns.resolveLocalService).not.toHaveBeenCalled()
  scanner.emit('serviceFound',{serviceName:'remote'})
  await vi.waitFor(async()=>expect(await invoke('lan_sharing_status')).toMatchObject({
    address:local+':53210',error:null,devices:[{ip:sender,name:'客厅电脑',port:45873}],connections:[]
  }))
  scanner.emit('serviceLost',{serviceName:'remote'})
  expect((await invoke('lan_sharing_status')).devices).toEqual([])
  await invoke('lan_sharing_stop')
  expect(scanner.stopSearchingMDNS).toHaveBeenCalledOnce()
  expect(mdns.removeLocalService).toHaveBeenCalledWith(context,service)
})

it('deduplicates Bonjour and UDP discoveries and ignores lost, invalid and stale DNS-SD replies',async()=>{
  const {scanner,mdns}=bonjour()
  const {start,invoke}=setup({mdns})
  await start()
  const packet={protocol:'autobackup-lan-v1',name:'客厅电脑',port:45873}
  globalThis.harmonyLanEvent({kind:'udp',ip:sender,data:Buffer.from(JSON.stringify(packet)).toString('base64')})
  const address={host:{address:sender},port:45678,serviceAttribute:[{key:'name',value:[66]}]}
  mdns.resolveLocalService.mockResolvedValueOnce(address)
    .mockResolvedValueOnce({...address,host:{address:'8.8.8.8'}})
    .mockResolvedValueOnce({...address,port:65536})
  scanner.emit('serviceFound',{serviceName:'gone'})
  scanner.emit('serviceLost',{serviceName:'gone'})
  for(const serviceName of ['external','badport','duplicate']) scanner.emit('serviceFound',{serviceName})
  await new Promise(resolve=>setTimeout(resolve,0))
  expect((await invoke('lan_sharing_status')).devices).toEqual([{name:packet.name,ip:sender,port:45873}])
  await invoke('lan_sharing_stop')
  scanner.emit('serviceFound',{serviceName:'expired'})
  expect(mdns.resolveLocalService).toHaveBeenCalledTimes(4)
})

it('keeps temporary listeners private and leaves manual pairing available when discovery is unavailable',async()=>{
  const {mdns}=bonjour()
  const listen=vi.fn(async()=>53210)
  const {invoke,start}=setup({mdns,listen,udp:false})
  expect(await invoke('lan_start')).toContain(local+':53210/')
  expect(listen).toHaveBeenCalledWith(0)
  expect(mdns.addLocalService).not.toHaveBeenCalled()
  expect(mdns.createDiscoveryService).not.toHaveBeenCalled()
  await invoke('lan_stop')
  mdns.createDiscoveryService.mockImplementationOnce(()=>{throw Error('unsupported')})
  await start()
  expect(await invoke('lan_sharing_status')).toMatchObject({enabled:true,error:expect.stringContaining('扫码')})
})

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

it('cleans only old session caches before a listener starts, retaining receipts and unrelated files',async()=>{
  const name='lan-'+'c'.repeat(32)
  const keep=[['/saved/'+name,42],['/cache/web-other',7],['/cache/lan-note',1]]
  const {start,files}=setup({cached:[['/cache/'+name,12],...keep]})
  await start()
  expect([...files]).toEqual(keep)
})

it('serves isolated chats and receives files through the active one-time QR link', async()=>{
  const {invoke,open}=setup()
  const link=await invoke('lan_start')
  const path=new URL(link).pathname
  const request=async (method,resource,body='')=>{
    const peer=open()
    peer.receive(method+' '+resource+' HTTP/1.1\r\nHost: '+local+':45873\r\nContent-Type: application/json\r\nContent-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body)
    await vi.waitFor(()=>expect(peer.close).toHaveBeenCalled())
    return Buffer.concat(peer.send.mock.calls.map(([row])=>Buffer.from(row.data))).toString()
  }
  expect(await request('GET',path)).toContain('网页分享 · AutoBackup')
  expect(await request('PUT',path+'/messages',JSON.stringify({kind:'clipboard',text:'你好'}))).toMatch(/^HTTP\/1.1 201/)
  await invoke('lan_web_send',{link,kind:'chat',text:'收到'})
  const http=await request('GET',path+'/messages?after=1')
  expect(JSON.parse(http.split('\r\n\r\n')[1])).toMatchObject([{seq:2,from:'app',kind:'chat',text:'收到'}])
  expect(await request('PUT',path+'/files/web.txt','abc')).toMatch(/^HTTP\/1.1 201/)
  const {connected,messages}=await invoke('lan_web_messages',{link,after:0})
  expect(connected).toBe(true)
  expect(messages).toMatchObject([{seq:1,from:'web',text:'你好'},{seq:2,from:'app'},{seq:3,kind:'file',text:'web.txt',bytes:3}])
  expect(await request('GET',path+'/downloads/'+messages[2].id)).toMatch(/^HTTP\/1.1 404/)
  const next=await invoke('lan_start')
  await expect(invoke('lan_web_messages',{link,after:0})).rejects.toBeTruthy()
  expect((await invoke('lan_web_messages',{link:next,after:0})).messages).toEqual([])
  expect(await request('GET',path+'/messages?after=0')).not.toMatch(/^HTTP\/1.1 200/)
})

it('requests transfer time only for authorized active uploads, releasing on close or session stop',async()=>{
  const background={acquire:vi.fn(async()=>true),release:vi.fn(async()=>{})}
  const {open,invoke,start}=setup({background})
  await start()
  const {browser_code:code}=await invoke('lan_sharing_status')
  open().receive(room('wrong',42))
  open().receive(room(code,0))
  const peer=open()
  expect(background.acquire).not.toHaveBeenCalled()
  peer.receive(room(code,8)+'abc')
  await vi.waitFor(()=>expect(background.acquire).toHaveBeenCalledOnce())
  expect(background.release).not.toHaveBeenCalled()
  peer.emit('close')
  await vi.waitFor(()=>expect(background.release).toHaveBeenCalledOnce())
  open().receive(room(code,3)+'abc')
  await vi.waitFor(()=>expect(background.release).toHaveBeenCalledTimes(2))
  open().receive(room(code,8)+'abc')
  await vi.waitFor(()=>expect(background.acquire).toHaveBeenCalledTimes(3))
  await invoke('lan_sharing_stop')
  expect(background.release).toHaveBeenCalledTimes(3)
})

it('releases active receive tasks when the listener worker exits without a socket close event',async()=>{
  const background={acquire:vi.fn(async()=>true),release:vi.fn(async()=>{})}
  const {open,invoke,start,workers}=setup({background})
  await start()
  const {browser_code:code}=await invoke('lan_sharing_status')
  open().receive(room(code,8)+'abc')
  await vi.waitFor(()=>expect(background.acquire).toHaveBeenCalledOnce())
  workers[0].onerror()
  await vi.waitFor(()=>expect(background.release).toHaveBeenCalledOnce())
  await invoke('lan_sharing_stop')
  expect(background.release).toHaveBeenCalledOnce()
})
