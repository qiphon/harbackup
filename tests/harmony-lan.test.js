import { afterEach, expect, it, vi } from 'vitest'
import { createHmac, createDecipheriv } from 'node:crypto'
import { createCommands } from '../harmony/commands.mjs'
import { createTransport, parseHead, encode, decode, base64, unbase64 } from '../harmony/lan-http.mjs'
import { incoming, outgoing } from '../harmony/lan-pair.mjs'

// Two independent app instances. Only the native socket, asset and file layer
// is substituted. Split each HTTP message across multiple socket events.
const network=new Map()
function device(ip,name,profile={}){
  const files=new Map(),assets=new Map(profile.assets),data=new Map(profile.data),peers=new Map()
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}
  const self={ip,name,files,assets,data,port:45873,activity:[]}
  network.set(ip,self)
  async function native(action,a){
    if(action==='backupBegin'||action==='backupEnd'){self.activity.push(action);return true}
    if(action!=='lan') throw Error(action)
    const {op,id}=a
    switch(op){
      case 'interfaces': return [{ip:profile.ip||ip,name:'wlan0',prefix:24}]
      case 'start': return {port:45873,discovery:true,direct:!!profile.grants}
      case 'grant': profile.grants.set(id,a.ip);return
      case 'revoke': profile.grants.delete(id);return
      case 'stop': self.event=null;return
      case 'announce':
        for(const target of network.values()) if(target!==self&&(a.ip===target.ip||a.ip.endsWith('.255')))
          target.event?.({kind:'udp',ip,data:a.data})
        return
      case 'connect': {
        const other=network.get(a.ip)
        if(!other?.event||a.port!==other.port) throw Error('offline')
        peers.set(id,{other,kind:'incoming'})
        other.accept(id,self)
        return
      }
      case 'send': {
        const {other,kind}=peers.get(id)
        const bytes=unbase64(a.data),at=Math.min(12,bytes.length)
        for(const part of [bytes.slice(0,at),bytes.slice(at)]) {
          if(part.length) other.event?.({kind,id,ip,data:base64(part)})
        }
        return
      }
      case 'close': peers.delete(id);return
      case 'key': return profile.fetchKey ? profile.fetchKey(id) : assets.get(id)
      case 'trust': assets.set(id,a.data);return
      case 'forget': assets.delete(id);return
      case 'write': {
        const bytes=files.get(id)||new Uint8Array()
        expect(bytes.length).toBe(a.offset)
        files.set(id,new Uint8Array([...bytes,...unbase64(a.data)]))
        return
      }
      case 'read': return base64(files.get(id).slice(a.offset))
      case 'discard': files.delete(id);return
      case 'commit': expect(files.get(id).length).toBe(a.offset);return
      case 'save': return files.has(id)
      default: throw Error(op)
    }
  }
  const invoke=createCommands(native,storage)
  self.invoke=invoke
  self.accept=(id,other)=>peers.set(id,{other,kind:'reply'})
  self.status=()=>invoke('lan_sharing_status')
  self.start=async()=>{
    await invoke('lan_sharing_start',{name})
    self.event=globalThis.harmonyLanEvent
  }
  self.stop=()=>invoke('lan_sharing_stop')
  return self
}
afterEach(async()=>{
  for(const item of network.values()) await item.stop()
  network.clear()
  vi.useRealTimers()
})
async function pair(){
  const a=device('192.168.1.2','A'),b=device('192.168.1.3','B')
  await a.start();await b.start()
  const [target]=(await a.status()).devices
  expect(target).toEqual({ip:b.ip,name:'B',port:45873})
  return {a,b,target}
}
async function pinPair(){
  const {a,b,target}=await pair()
  const {pin}=await b.status()
  await a.invoke('lan_sharing_connect',{device:target,pin})
  expect((await b.status()).pin).not.toBe(pin)
  const [{link}]=(await a.status()).connections
  const [{link:callback}]=(await b.status()).connections
  return {a,b,link,callback}
}
it('pairing two Harmony devices never grants system input or records key events as chat', async()=>{
  const {a,b,link,callback}=await pinPair()
  await expect(a.invoke('input_send',{link,events:[]})).rejects.toMatch(/允许本机控制键鼠/)
  await expect(a.invoke('input_send',{link,events:[{type:'text',text:'private'}]})).rejects.toBeTruthy()
  await a.invoke('input_cancel',{link})
  expect(await b.invoke('lan_messages',{link:callback})).toEqual([])
  expect(await a.invoke('lan_messages',{link})).toEqual([])
  await a.invoke('lan_sharing_disconnect',{link})
  await expect(a.invoke('input_send',{link,events:[]})).rejects.toMatch(/断开/)
})
it('rejects a wrong PIN, rotates a used PIN and blocks stale grants after disconnect',async()=>{
  const {a,b,target}=await pair()
  const {pin}=await b.status()
  const connect=code=>a.invoke('lan_sharing_connect',{device:target,pin:code})
  await expect(connect((pin[0]==='a'?'b':'a')+pin.slice(1))).rejects.toBeTruthy()
  await connect(pin)
  await expect(connect(pin)).rejects.toBeTruthy()
  const [{link}]=(await a.status()).connections
  await a.invoke('lan_sharing_disconnect',{link})
  expect((await b.status()).connections).toEqual([])
  await expect(a.invoke('lan_send_message',{link,text:'stale'})).rejects.toBeTruthy()
})
it('requires approval and enrolls both sides before authenticated reconnection',async()=>{
  const {a,b,target}=await pair()
  async function decide(accept,autoPair){
    const pending=a.invoke('lan_sharing_connect',{device:target,pin:null,autoPair:true})
    await vi.waitFor(async()=>expect((await b.status()).invitation?.auto_pair).toBe(true))
    const {invitation}=await b.status()
    await b.invoke('lan_answer_pair',{id:invitation.id,accept,autoPair})
    return pending
  }
  await expect(decide(false,false)).rejects.toBeTruthy()
  expect((await a.status()).connections).toHaveLength(0)
  expect(await decide(true,false)).toBe(false)
  expect(a.assets.size+b.assets.size).toBe(0)
  expect(await decide(true,true)).toBe(true)
  expect(a.assets.size).toBe(1)
  expect(a.assets).toEqual(b.assets)
  const key=[...a.assets.values()][0]
  expect(JSON.stringify([...a.data])).not.toContain(key)
  expect(JSON.stringify(await a.status())).not.toContain(key)
  const old=(await a.status()).connections[0].link
  await a.stop();await b.stop()
  await b.start();await a.start()
  await vi.waitFor(async()=>expect((await a.status()).connections).toHaveLength(1))
  const {connections}=await a.status()
  expect(connections[0].link).not.toBe(old)
  await a.invoke('lan_sharing_disconnect',{link:connections[0].link})
  await a.invoke('disable_auto_pair',{device:target})
  expect(a.assets.size).toBe(0)
  expect((await a.status()).auto_paired).toEqual([])
})
it('exchanges encrypted chat and selected text only with the connected device',async()=>{
  const {a,b,link,callback}=await pinPair()
  await a.invoke('lan_send_message',{link,text:'hello 你好'})
  await b.invoke('lan_send_message',{link:callback,text:'回复'})
  expect((await b.invoke('lan_messages',{link:callback})).map(x=>[x.mine,x.text])).toEqual([[false,'hello 你好'],[true,'回复']])
  expect((await a.invoke('lan_messages',{link})).map(x=>x.text)).toEqual(['hello 你好','回复'])
  await a.invoke('lan_sharing_clipboard',{link,text:'复制这段'})
  expect((await b.status()).clipboard).toBe('复制这段')
  await expect(a.invoke('lan_sharing_clipboard',{link,text:'字'.repeat(22000)})).rejects.toBeTruthy()
})
it('matches the Rust chat key, counter and tag format and rejects tampering or replay',()=>{
  const key=new Uint8Array(32).fill(42),grant='c'.repeat(32)
  const p={key,grant,link:'http://10.0.0.1:45873/'+grant,sent:0n,received:0n}
  const packet=outgoing(p,'有签名的内容')
  const nonce=Buffer.alloc(12)
  nonce.writeBigUInt64BE(1n,4)
  const auth=createHmac('sha256',key).update('autobackup/chat/v1:'+grant).digest()
  const cipher=createDecipheriv('chacha20-poly1305',auth,nonce,{authTagLength:16})
  cipher.setAuthTag(packet.slice(-24,-8))
  expect(Buffer.concat([cipher.update(packet.slice(0,-24)),cipher.final()]).toString()).toBe('有签名的内容')
  const modified=packet.slice()
  modified[0]^=1
  expect(()=>incoming(p,modified)).toThrow()
  expect(incoming(p,packet)).toBe('有签名的内容')
  expect(()=>incoming(p,packet)).toThrow()
})
it('streams file chunks with the correct offset, rejects traversal, withholds cancelled data and saves history',async()=>{
  const {a,b,link,callback}=await pinPair()
  const start=(name,size)=>a.invoke('peer_file_start',{link,name,size})
  const chunk=(id,offset,text)=>a.invoke('peer_file_chunk',encode(text).buffer,{headers:{'x-file-id':id,'x-file-offset':String(offset)}})
  const finish=(id,cancel)=>a.invoke('peer_file_finish',{id,cancel})
  await expect(start('../invalid',2)).rejects.toBeTruthy()
  const skipped=await start('skip',3)
  await chunk(skipped,0,'abc')
  await finish(skipped,true)
  expect(await b.invoke('lan_history')).toEqual([])
  const id=await start('照片.jpg',6)
  await expect(chunk(id,1,'abc')).rejects.toBeTruthy()
  await chunk(id,0,'abc')
  await chunk(id,3,'def')
  await finish(id,false)
  const [file]=await b.invoke('lan_history')
  expect(file).toMatchObject({name:'照片.jpg',bytes:6})
  expect(decode(b.files.get(file.id))).toBe('abcdef')
  expect((await a.invoke('lan_messages',{link}))[0].sent_id).toBe(id)
  expect((await b.invoke('lan_messages',{link:callback}))[0].file_id).toBe(file.id)
  expect(await b.invoke('lan_download',{id:file.id})).toBe('所选文件夹')
  await expect(b.invoke('lan_image_preview',{id:file.id})).rejects.toBeTruthy()
  b.files.set(file.id,new Uint8Array([255,216,255,0,255,217]))
  expect((await b.invoke('lan_image_preview',{id:file.id})).byteLength).toBe(6)
  await finish(await start('empty',0),false)
  expect((await b.invoke('lan_history'))[0].bytes).toBe(0)
})
it('displays only the selected peer frame and stops returning stale frames',async()=>{
  const {a,b,link,callback}=await pinPair()
  await a.invoke('screen_start',{link,edge:2560})
  await a.invoke('screen_frame',{frame:'/9j/AA=='})
  expect(await b.invoke('screen_read',{link:callback})).toBe('/9j/AA==')
  await a.invoke('screen_stop')
  await expect(b.invoke('screen_read',{link:callback})).rejects.toBeTruthy()
})
it('rejects ambiguous HTTP lengths and transfer encoding before reading bodies',()=>{
  for(const header of ['Content-Length: 2\r\nContent-Length: 3','Transfer-Encoding: chunked','Content-Length: -1','Content-Length: 10737418241']){
    expect(()=>parseHead(encode('PUT /test HTTP/1.1\r\n'+header),false)).toThrow()
  }
})
it('expires temporary receiving links and drops unshared room offers on shutdown',async()=>{
  const {a}=await pair()
  const {browser_code:code}=await a.status()
  const id=await a.invoke('browser_file_start',{name:'index.pdf',size:3,code})
  await a.invoke('browser_file_chunk',encode('pdf').buffer,{headers:{'x-file-id':id,'x-file-offset':'0'}})
  await a.invoke('browser_file_finish',{id,cancel:false})
  expect((await a.status()).browser_entries[0].file.id).toBe(id)
  expect(await a.invoke('lan_history')).toEqual([])
  expect(await a.invoke('lan_start')).toMatch(/^http:\/\/192\.168\.1\.2:45873\/[a-f0-9]{32}$/)
  await a.invoke('lan_stop')
  expect(await a.invoke('lan_status')).toBeNull()
  await a.stop()
  expect(a.files.size).toBe(0)
})
it('restores only opted-in, locally enrolled devices on the matching adapter and subnet',async()=>{
  const {a,b,target}=await pair()
  await expect(a.invoke('set_lan_resume',{enabled:true})).rejects.toBeTruthy()
  const pending=a.invoke('lan_sharing_connect',{device:target,pin:null,autoPair:true})
  await vi.waitFor(async()=>expect((await b.status()).invitation?.auto_pair).toBe(true))
  await b.invoke('lan_answer_pair',{id:(await b.status()).invitation.id,accept:true,autoPair:true})
  await pending
  expect((await a.status()).resume).toBe(false)
  expect((await a.status()).resume_available).toBe(true)
  await a.invoke('set_lan_resume',{enabled:true})
  const profile={data:new Map(a.data),assets:new Map(a.assets)}
  await a.stop()
  expect(await a.invoke('lan_resume')).toBe('inactive')
  const away=device('192.168.2.99','A',profile)
  expect(await away.invoke('lan_resume')).toBe('waiting')
  expect((await away.status()).enabled).toBe(false)
  const home=device('192.168.1.99','A',profile)
  expect(await home.invoke('lan_resume')).toBe('active')
  home.event=globalThis.harmonyLanEvent
  await vi.waitFor(async()=>expect((await home.status()).connections).toHaveLength(1))
  await home.invoke('disable_auto_pair',{device:target})
  expect((await home.status()).resume).toBe(false)
  expect(home.data.has('lan.resume')).toBe(false)
})
it('bounds the entire exchange, aborts outstanding connects and never sends after cancellation',async()=>{
  const calls=[]
  let connected
  const transport=createTransport(async op=>{
    calls.push(op)
    if(op==='connect') return new Promise(resolve=>{connected=resolve})
  })
  transport.start({ip:'10.0.0.5',address:'10.0.0.5:45873'})
  const url='http://10.0.0.8:45873/path'
  const first=new AbortController()
  first.abort()
  await expect(transport.request(url,'GET',undefined,100,first.signal)).rejects.toBeTruthy()
  expect(calls).toEqual([])
  const second=new AbortController()
  const pending=transport.request(url,'POST',encode('data'),1000,second.signal)
  second.abort()
  await expect(pending).rejects.toBeTruthy()
  connected()
  await Promise.resolve()
  expect(calls).toEqual(['connect','close'])
  await expect(transport.request(url,'POST',encode('data'),25)).rejects.toBeTruthy()
  expect(calls).toEqual(['connect','close','connect','close'])
  transport.stop()
})


function enrolled(count){
  return Array.from({length:count},(_,i)=>({
    id:String(i+1).padStart(64,'0'),ip:'192.168.1.'+(10+i),name:'peer'+i,port:45873,dial:true
  }))
}
it('fills four reconnect slots fairly, skips revoked peers and cancels queued attempts on stop',async()=>{
  vi.useFakeTimers()
  const rows=enrolled(12),seen=[],waiting=[]
  const profile={data:[['lan.trust',JSON.stringify(rows)]],fetchKey(id){
    seen.push(id)
    return new Promise(resolve=>waiting.push(resolve))
  }}
  const a=device('192.168.1.2','A',profile)
  await a.start()
  await vi.advanceTimersByTimeAsync(30000)
  expect(seen).toEqual(rows.slice(0,4).map(row=>row.id))
  await a.invoke('disable_auto_pair',{device:rows[4]})
  waiting.shift()()
  await vi.advanceTimersByTimeAsync(0)
  expect(seen.at(-1)).toBe(rows[5].id)
  expect(waiting).toHaveLength(4)
  await a.stop()
  for(const resolve of waiting) resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(seen).toHaveLength(5)
})

it('rebinds after a same-network DHCP change only with opt-in, retaining saved receipts',async()=>{
  vi.useFakeTimers()
  const saved=[{name:'kept.bin',id:'c'.repeat(32),bytes:15,received_at:123}]
  const profile={data:[['lan.trust',JSON.stringify(enrolled(1))],['lan.received',JSON.stringify(saved)]]}
  const a=device('192.168.1.2','A',profile)
  await a.start()
  const old=await a.status()
  profile.ip='192.168.1.15'
  await vi.advanceTimersByTimeAsync(15000)
  expect((await a.status()).address).toBe(old.address)
  profile.ip=a.ip
  await a.invoke('set_lan_resume',{enabled:true})
  profile.ip='192.168.2.8'
  await vi.advanceTimersByTimeAsync(15000)
  expect(await a.status()).toMatchObject({address:old.address,network_changed:true})
  profile.ip='192.168.1.16'
  await vi.advanceTimersByTimeAsync(15000)
  const current=await a.status()
  expect(current).toMatchObject({address:profile.ip+':45873',network_changed:false,resume:true})
  expect(current.pin).not.toBe(old.pin)
  expect(current.browser_code).not.toBe(old.browser_code)
  expect(await a.invoke('lan_history')).toEqual(saved)
})

it('installs native upload grants only after authentication and revokes both on disconnect',async()=>{
  const left=new Map(),right=new Map()
  const a=device('192.168.1.2','A',{grants:left}),b=device('192.168.1.3','B',{grants:right})
  await a.start();await b.start()
  const [target]=(await a.status()).devices
  const {pin}=await b.status()
  const wrong=(pin[0]==='0'?'1':'0')+pin.slice(1)
  await expect(a.invoke('lan_sharing_connect',{device:target,pin:wrong})).rejects.toBeTruthy()
  expect(left.size+right.size).toBe(0)
  await a.invoke('lan_sharing_connect',{device:target,pin})
  const [{link}]=(await a.status()).connections
  const [{link:callback}]=(await b.status()).connections
  expect([...left]).toEqual([[callback.split('/').pop(),b.ip]])
  expect([...right]).toEqual([[link.split('/').pop(),a.ip]])
  await a.invoke('lan_sharing_disconnect',{link})
  expect(left.size+right.size).toBe(0)
})

it('keeps published files inside the live pairing and saves only explicit copies to transfer history',async()=>{
  const {a,b,link,callback}=await pinPair()
  const toggle=(kind,enabled)=>a.invoke('lan_library',{link,action:'set',kind,enabled})
  const remote=revision=>b.invoke('lan_library_remote',{link:callback,revision})
  const start=(kind,name,size)=>a.invoke('library_file_start',{link,kind,name,size})
  const append=(id,offset,text)=>a.invoke('library_file_chunk',encode(text).buffer,
    {headers:{'x-file-id':id,'x-file-offset':String(offset)}})
  const finish=(id,cancel=false)=>a.invoke('library_file_finish',{id,cancel})
  const preview=id=>b.invoke('lan_library_preview',{link:callback,id})
  expect(await remote(null)).toEqual({revision:0,files:null,photos:null})
  await expect(start('files','test.txt',4)).rejects.toBeTruthy()
  await toggle('files',true)
  await toggle('photos',true)
  await expect(start('photos','test.txt',4)).rejects.toBeTruthy()
  await expect(start('files','../test.txt',4)).rejects.toBeTruthy()
  await expect(start('files','x',10*1024**3+1)).rejects.toBeTruthy()
  const id=await start('files','test.txt',4)
  await append(id,0,'ab')
  await expect(append(id,1,'cd')).rejects.toBeTruthy()
  await expect(finish(id)).rejects.toBeTruthy()
  expect((await remote(null)).files).toEqual([])
  await append(id,2,'cd')
  await finish(id)
  const image=await start('photos','empty.jpg',0)
  await finish(image)
  const catalog=await remote(null)
  expect(catalog).toEqual({revision:4,photos:[{id:image,name:'empty.jpg',bytes:0}],files:[{id,name:'test.txt',bytes:4}]})
  expect(await remote(catalog.revision)).toBeNull()
  expect((await a.status()).browser_entries).toEqual([])
  expect(await a.invoke('lan_messages',{link})).toEqual([])
  expect(await a.invoke('lan_library_remote',{link})).toEqual({revision:0,files:null,photos:null})
  expect(decode(await preview(id))).toBe('abcd')
  expect(await b.invoke('lan_history')).toEqual([])
  expect(await b.invoke('lan_library_save',{link:callback,id})).toBe('所选文件夹')
  const [saved]=await b.invoke('lan_history')
  expect(saved).toMatchObject({name:'test.txt',bytes:4})
  expect(saved.id).not.toBe(id)
  expect(decode(b.files.get(saved.id))).toBe('abcd')
  await a.invoke('lan_library',{link,action:'remove',id})
  expect(a.files.has(id)).toBe(false)
  await expect(preview(id)).rejects.toContain('移除')
  const pending=await start('files','partial.txt',4)
  await append(pending,0,'ab')
  await toggle('files',false)
  expect(a.files.has(pending)).toBe(false)
  await expect(append(pending,2,'cd')).rejects.toBeTruthy()
  expect((await remote(4)).files).toBeNull()
  expect((await preview(image)).byteLength).toBe(0)
  await a.invoke('lan_sharing_disconnect',{link})
  expect(a.files.size).toBe(0)
  expect(decode(b.files.get(saved.id))).toBe('abcd')
  await expect(preview(image)).rejects.toBeTruthy()
})

it('holds a background task for each side of a paired file transfer, never an idle connection',async()=>{
  const {a,b,link}=await pinPair()
  const start=()=>a.invoke('peer_file_start',{link,name:'notes.txt',size:4})
  const part=(id,n)=>a.invoke('peer_file_chunk',encode('ab').buffer,{headers:{'x-file-id':id,'x-file-offset':String(n)}})
  expect(a.activity).toEqual([])
  expect(b.activity).toEqual([])
  const id=await start()
  await part(id,0)
  await vi.waitFor(()=>expect(b.activity).toEqual(['backupBegin']))
  expect(a.activity).toEqual(['backupBegin'])
  await part(id,2)
  await a.invoke('peer_file_finish',{id,cancel:false})
  await vi.waitFor(()=>expect(a.activity).toEqual(['backupBegin','backupEnd']))
  expect(b.activity).toEqual(['backupBegin','backupEnd'])
  const cancelled=await start()
  await part(cancelled,0)
  await a.invoke('peer_file_finish',{id:cancelled,cancel:true})
  await vi.waitFor(()=>expect(a.activity.slice(2)).toEqual(['backupBegin','backupEnd']))
})

it('announces sender-only input support from the local bridge before and after discovery', async()=>{
  const a=device('192.168.1.2','A')
  expect((await a.status()).input_sender_only).toBe(true)
  await a.start()
  expect((await a.status()).input_sender_only).toBe(true)
})
