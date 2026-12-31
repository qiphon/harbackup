import { expect, it, vi } from 'vitest'
import { bytesToHex, concatBytes as join } from '@noble/hashes/utils'
import { sha1 } from '@noble/hashes/legacy'
import { base64, binary, parse, part, source, transfer } from '../harmony/btProtocol.mjs'
import { createDownloads } from '../harmony/bt.mjs'

const enc=s=>new TextEncoder().encode(s)
const int=n=>Uint8Array.of(n>>>24,n>>>16,n>>>8,n)
const msg=(type,...data)=>{const bytes=join(Uint8Array.of(type),...data);return join(int(bytes.length),bytes)}
const payload=enc('hello')
const info=join(enc('d6:lengthi5e4:name5:a.txt12:piece lengthi5e6:pieces20:'),sha1(payload),enc('e'))
const tracker='https://example.org/announce'
const seed=join(enc('d8:announce'+tracker.length+':'+tracker+'4:info'),info,enc('e'))
const magnet='magnet:?xt=urn:btih:'+bytesToHex(sha1(info))+'&x.pe=1.2.3.4:7000'
const bare=magnet.split('&')[0]
const plainSeed=join(enc('d4:info'),info,enc('e'))
const privateInfo=join(info.slice(0,-1),enc('7:privatei1ee'))
const publicPeer=Uint8Array.of(1,2,3,4,27,88)
const localPeer=Uint8Array.of(192,168,0,1,27,88)
function response(a,body,node=new Uint8Array(20)) {
  return base64(join(enc('d1:rd2:id20:'),node,body,enc('e1:t4:'),binary(a.transaction),enc('1:y1:re')))
}
const values=join(enc('6:valuesl6:'),localPeer,enc('6:'),publicPeer,enc('e'))

function simulator(corrupt=false,metadata=info) {
  const peers=base64(join(enc('d5:peers6:'),Uint8Array.of(1,2,3,4,27,88),enc('e')))
  const files=new Map(), queue=[]
  const native=vi.fn(async (action,a)=>{
    if(action==='btFile') {
      if(a.op==='write') {files.set(a.kind,binary(a.data));return true}
      if(a.op==='read') return base64(files.get(a.kind).subarray(a.offset,a.offset+a.size))
      if(a.op==='delete') files.clear()
      return true
    }
    if (a.op==='tracker') return peers
    if (a.op==='send') {
      const bytes=binary(a.data)
      if (bytes[0]===19) {
        queue.push(bytes.slice(0,10),join(bytes.slice(10),msg(1)))
      } else if (bytes[4]===20 && bytes[5]===0) {
        queue.push(msg(20,Uint8Array.of(0),enc('d1:md11:ut_metadatai3ee13:metadata_sizei'+metadata.length+'ee')))
      } else if (bytes[4]===20 && bytes[5]===3) {
        queue.push(msg(20,Uint8Array.of(1),enc('d8:msg_typei1e5:piecei0ee'),metadata))
      } else if (bytes[4]===6) {
        queue.push(msg(7,int(0),int(0),corrupt?enc('HELLO'):payload))
      }
    }
    if(a.op==='read') {
      if(!queue.length) throw Error('no response')
      return base64(queue.shift())
    }
    return true
  })
  return {native,files}
}

it('keeps exact info hashes and bounds metadata and path components',()=>{
  expect(source(seed).key).toBe(bytesToHex(sha1(info)))
  expect(source(magnet).peers).toEqual([{ip:'1.2.3.4',port:7000}])
  for (const bad of ['i-0e','d1:ai0e1:ai1ee','5:x','l'.repeat(100)+'e'.repeat(100)]) expect(()=>parse(enc(bad))).toThrow()
  for(const bad of ['..','/x','a\\b','a\0b','x.']) expect(()=>part(bad)).toThrow()
  expect(()=>source(bare+'&tr=invalid')).toThrow()
  expect(()=>source(bare+'&x.pe=invalid')).toThrow()
})

it.each([{input:bare},{input:plainSeed}])('downloads a trackerless source via only public DHT referrals and verifies the piece',async({input})=>{
  const {native}=simulator(), src=source(input), task={done:0,total:src.meta?.total||0}
  const queries=[], connects=[], chunks=[]
  const nearest=src.hash
  const far=Uint8Array.from(nearest,b=>255-b)
  const referrals=join(enc('5:nodes104:'),far,Uint8Array.of(1,1,1,1,26,225),
    nearest,localPeer,nearest,Uint8Array.of(8,8,8,8,26,225),nearest,Uint8Array.of(8,8,8,8,26,225))
  await transfer(async(op,a)=>{
    if (op==='dht') {
      queries.push(a)
      if (a.host==='8.8.8.8') return response(a,values,nearest)
      if (a.host==='1.1.1.1') throw Error('offline')
      return response(a,referrals)
    }
    if (op==='connect') connects.push(a)
    return native('torrent',{op,...a})
  },src,task,async bytes=>{task.done+=bytes.length;chunks.push(bytes)},()=>true)
  expect(chunks).toEqual([payload])
  expect(queries.map(a=>a.host)).toEqual(['router.bittorrent.com','router.utorrent.com','dht.transmissionbt.com','8.8.8.8','1.1.1.1'])
  expect(new Set(queries.map(a=>a.node)).size).toBe(1)
  expect(connects).toEqual([{ip:'1.2.3.4',port:7000}])
})

it('ignores spoofed transactions, malformed packets and non-public nodes',async()=>{
  const call=vi.fn(async(op,a)=>{
    if (a.host==='router.bittorrent.com') return response(a,join(enc('5:nodes26:'),new Uint8Array(20),localPeer))
    if (a.host==='router.utorrent.com') return response({...a,transaction:base64(Uint8Array.of(1))},values)
    return response(a,join(enc('5:nodes1:x'),values))
  })
  await expect(transfer(call,source(bare),{},vi.fn(),()=>true)).rejects.toThrow('DHT')
  expect(call.mock.calls.map(([op])=>op)).toEqual(['dht','dht','dht'])
})

it('caps lookup traffic, including repeated malicious referrals, and stops immediately on cancellation',async()=>{
  let index=1,active=true
  const call=vi.fn(async(op,a)=>{
    const nodes=[]
    for (let j=0;j<5;j++) nodes.push(new Uint8Array(20),Uint8Array.of(8,8,8,index++,26,225))
    return response(a,join(enc('5:nodes130:'),...nodes))
  })
  await expect(transfer(call,source(bare),{},vi.fn(),()=>active)).rejects.toThrow('DHT')
  expect(call).toHaveBeenCalledTimes(30)
  const stop=vi.fn(async(op,a)=>{active=false;return response(a,values)})
  await transfer(stop,source(bare),{},vi.fn(),()=>active)
  expect(stop.mock.calls.every(([op])=>op==='dht')).toBe(true)
  expect(stop.mock.calls.length).toBeLessThanOrEqual(3)
})

it('never falls back to DHT for private seeds, supplied peers or failing trackers',async()=>{
  expect(()=>source(join(enc('d4:info'),privateInfo,enc('e')))).toThrow('私有')
  const privateSeed=join(enc('d8:announce'+tracker.length+':'+tracker+'4:info'),privateInfo,enc('e'))
  for (const input of [privateSeed,seed,magnet]) {
    const call=vi.fn(async()=>{throw Error('offline')})
    await expect(transfer(call,source(input),{},vi.fn(),()=>true)).rejects.toBeTruthy()
    expect(call.mock.calls.some(([op])=>op==='dht')).toBe(false)
  }
})

it('stops a bare magnet on verified private metadata and never repeats that lookup on resume',async()=>{
  const {native,files}=simulator(false,privateInfo)
  let saved
  const storage={getItem:()=>saved,setItem:(_,s)=>{saved=s}}
  const bridge=vi.fn((action,a)=>a.op==='dht'?response(a,values):native(action,a))
  const command=createDownloads(bridge,storage)
  await command({action:'add',magnet:'magnet:?xt=urn:btih:'+bytesToHex(sha1(privateInfo))})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0]).toMatchObject({state:'error',detail:expect.stringContaining('私有')}))
  expect(files.has('data')).toBe(false)
  expect(bridge.mock.calls.filter(([,a])=>a.op==='connect')).toHaveLength(1)
  bridge.mockClear()
  const again=createDownloads(bridge,storage)
  await again({action:'resume',id:1})
  await vi.waitFor(async()=>expect((await again({action:'list'}))[0].state).toBe('error'))
  expect(bridge.mock.calls.some(([action])=>action==='torrent')).toBe(false)
})

it.each([seed,magnet].map(input=>({input})))('accepts fragmented handshakes, verifies metadata and saves only completed pieces',async({input})=>{
  const {native}=simulator()
  const src=source(input), task={done:0,total:src.meta?.total||0}
  const chunks=[]
  await transfer((op,a)=>native('torrent',{op,...a}),src,task,async bytes=>{
    task.done+=bytes.length;chunks.push(bytes)
  },()=>true)
  expect(chunks).toEqual([payload])
  expect(src.meta.name).toBe('a.txt')
  expect(task.total).toBe(5)
  expect(native.mock.calls.at(-1)[1].op).toBe('close')
})
it('rejects corrupt peer data before writing it',async()=>{
  const {native}=simulator(true), write=vi.fn()
  await expect(transfer((op,a)=>native('torrent',{op,...a}),source(seed),{done:0,total:5},write,()=>true)).rejects.toBeTruthy()
  expect(write).not.toHaveBeenCalled()
})
it('keeps a private seed, restores completed tasks, exports and removes the data',async()=>{
  const {native,files}=simulator(), values=new Map()
  const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}
  const command=createDownloads(native,storage)
  await command({action:'add',bytes:Array.from(seed),folder:'Demo'})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0].finished).toBe(true))
  expect(files.get('data')).toEqual(payload)
  const again=createDownloads(native,storage)
  expect(JSON.stringify([...values])).not.toContain('example.org')
  await again({action:'export',id:1})
  expect(native).toHaveBeenCalledWith('btFile',expect.objectContaining({op:'export',name:'Demo-a.txt',size:5}))
  expect(await again({action:'delete',id:1})).toEqual([])
  expect(files.size).toBe(0)
})

it.each(['data','info'])('stops before the second peer on a failed %s write and explains storage recovery', async kind=>{
  const {native}=simulator()
  let full=true, saved
  const bridge=vi.fn(async (action,a)=>{
    if (full && action==='btFile' && a.op==='write' && a.kind===kind) throw Error('ENOSPC private/path')
    return native(action,a)
  })
  const command=createDownloads(bridge,{getItem:()=>saved,setItem:(_,value)=>{saved=value}})
  await command({action:'add',magnet:magnet+'&x.pe=5.6.7.8:8000'})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0]).toMatchObject({
    done:0,finished:false,state:'error',detail:expect.stringContaining('空间')
  }))
  expect(bridge.mock.calls.filter(([,a])=>a.op==='connect')).toHaveLength(1)
  expect(bridge.mock.calls.at(-1)[1].op).toBe('close')
  expect(saved).not.toContain('private/path')
  full=false
  await command({action:'resume',id:1})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0]).toMatchObject({
    state:'complete',finished:true,done:5,detail:''
  }))
})

it('reports a task storage quota failure without unhandled finalization errors', async()=>{
  const {native}=simulator()
  let count=0
  const command=createDownloads(native,{getItem:()=>null,setItem:()=>{if(++count>1) throw Error('quota')}})
  await command({action:'add',magnet:magnet+'&x.pe=5.6.7.8:8000'})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0]).toMatchObject({
    done:5,finished:false,state:'error',detail:expect.stringContaining('进度')
  }))
  expect(native.mock.calls.filter(([,a])=>a.op==='connect')).toHaveLength(1)
})

it('keeps the committed offset when the existing data cannot be read for verification', async()=>{
  const {native,files}=simulator()
  files.set('seed',seed)
  let saved=JSON.stringify([{id:1,hash:source(seed).key,total:5,done:5,finished:false}])
  const command=createDownloads(native,{getItem:()=>saved,setItem:(_,value)=>{saved=value}})
  await command({action:'resume',id:1})
  await vi.waitFor(async()=>expect((await command({action:'list'}))[0]).toMatchObject({state:'error',done:5}))
  expect(JSON.parse(saved)[0].done).toBe(5)
})

it('reads hybrid seeds with binary piece-layer keys and excludes padding while preserving export offsets',()=>{
  const files='d6:lengthi2e4:pathl1:aee' +
    'd4:attr1:p6:lengthi1e4:pathl4:.pad1:1ee' +
    'd6:lengthi2e4:pathl1:bee'
  const mixedInfo=join(enc('d5:filesl'+files+'e12:meta versioni2e4:name4:demo12:piece lengthi5e6:pieces20:'),sha1(payload),enc('e'))
  const hybrid=join(enc('d8:announce'+tracker.length+':'+tracker+'4:info'),mixedInfo,
    enc('12:piece layersd32:'),new Uint8Array(32).fill(255),enc('64:'),new Uint8Array(64),enc('ee'))
  const result=source(hybrid)
  expect(result.key).toBe(bytesToHex(sha1(mixedInfo)))
  expect(result.meta).toMatchObject({total:5,files:[{name:'a',size:2,offset:0},{name:'b',size:2,offset:3}]})
})

it.each(['4:attr1:l','12:symlink pathl4:teste'])('refuses symlinks in local seeds: %s',field=>{
  const unsafe=join(enc('d8:announce'+tracker.length+':'+tracker+'4:infod'+field),info.subarray(1),enc('e'))
  expect(()=>source(unsafe)).toThrow()
})

it('returns the newest task first and rejects ambiguous source selections and invalid subdirectories',async()=>{
  const saved=[{id:1},{id:2}]
  const native=vi.fn()
  const cmd=createDownloads(native,{getItem:()=>JSON.stringify(saved)})
  expect((await cmd({action:'list'})).map(t=>t.id)).toEqual([2,1])
  await expect(cmd({action:'add',magnet,bytes:Array.from(seed)})).rejects.toContain('一个种子')
  await expect(cmd({action:'add',magnet,folder:'../bad'})).rejects.toContain('单层子目录')
  expect(native).not.toHaveBeenCalled()
})
