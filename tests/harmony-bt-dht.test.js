import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { parse, base64 } from '../harmony/btProtocol.mjs'

const id='fd'.repeat(20), ip='8.8.8.8', port=6881
const tx=Uint8Array.of(0,1,255,128), node=new Uint8Array(20).fill(255)
const query={op:'dht',id,host:'router.bittorrent.com',port,transaction:base64(tx),node:base64(node)}
const {outputText}=ts.transpileModule(readFileSync('harmony/entry/src/main/ets/pages/Torrent.ets','utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
})

function setup() {
  const udp=[]
  const dns=vi.fn(async()=>[{address:ip}])
  const socket={constructUDPSocketInstance:()=>{
    const listeners=new Map()
    const channel={
      on:(key,fn)=>listeners.set(key,fn),
      receive:(address,port,message)=>listeners.get('message')({remoteInfo:{address,port},message}),
      bind:vi.fn(async()=>{}),send:vi.fn(async()=>{}),close:vi.fn(async()=>{})
    }
    udp.push(channel)
    return channel
  }}
  const modules={
    '@kit.NetworkKit':{socket,connection:{getAddressesByName:dns}},
    '@kit.ArkTS':{util:{
      Base64Helper:class {
        decodeSync(data){return new Uint8Array(Buffer.from(data,'base64'))}
        encodeToStringSync(bytes){return base64(bytes)}
      },
      TextEncoder:class {encodeInto(text){return new TextEncoder().encode(text)}}
    }}
  }
  const exports={}
  runInNewContext(outputText,{exports,require:name=>modules[name],setTimeout,clearTimeout})
  const client=new exports.Torrent()
  return {udp,dns,run:args=>client.perform(args)}
}
afterEach(()=>vi.useRealTimers())

it('emits a read-only get_peers packet for exactly the requested hash and pins the reply endpoint',async()=>{
  const {udp,dns,run}=setup()
  const result=run({...query,data:base64(tx)})
  await vi.waitFor(()=>expect(udp[0]?.send).toHaveBeenCalledOnce())
  const socket=udp[0]
  expect(dns).toHaveBeenCalledWith(query.host)
  expect(socket.bind).toHaveBeenCalledWith({address:'0.0.0.0',port:0})
  const {address,data}=socket.send.mock.calls[0][0]
  expect(address).toEqual({address:ip,port})
  const enc=s=>new TextEncoder().encode(s)
  expect(parse(new Uint8Array(data)).data).toEqual({
    a:{id:node,info_hash:new Uint8Array(Buffer.from(id,'hex'))},q:enc('get_peers'),ro:1,t:tx,y:enc('q')
  })
  socket.receive('1.1.1.1',port,new ArrayBuffer(50))
  socket.receive(ip,port+1,new ArrayBuffer(50))
  socket.receive(ip,port,new ArrayBuffer(4097))
  const valid=new Uint8Array(128)
  socket.receive(ip,port,valid.buffer)
  expect(await result).toBe(base64(valid))
  expect(socket.close).toHaveBeenCalledOnce()
})

it('blocks non-public and arbitrary DNS targets, rebinding and invalid fields',async()=>{
  const {udp,dns,run}=setup()
  for (const args of [
    {host:'127.0.0.1'},{host:'192.168.0.1'},{host:'169.254.169.254'},{host:'foo.test'},
    {host:'8.8.8.8',port:0},{port:1234},{id:'g'.repeat(40)},{transaction:'aQ=='},{node:'aQ=='}
  ]) await expect(run({...query,...args})).rejects.toThrow()
  expect(dns).not.toHaveBeenCalled()
  dns.mockResolvedValueOnce([{address:ip},{address:'10.0.0.1'}])
  await expect(run(query)).rejects.toThrow()
  expect(udp).toEqual([])
})

it('bounds UDP queries and releases them immediately on pause or timeout',async()=>{
  vi.useFakeTimers()
  const {udp,run}=setup()
  const pending=Array.from({length:3},()=>expect(run({...query,host:ip})).rejects.toThrow())
  await expect(run(query)).rejects.toThrow('busy')
  await vi.advanceTimersByTimeAsync(1)
  expect(udp).toHaveLength(3)
  await run({op:'close',id})
  await Promise.all(pending)
  for (const channel of udp) expect(channel.close).toHaveBeenCalledOnce()
  const stalled=expect(run(query)).rejects.toThrow('timeout')
  await vi.advanceTimersByTimeAsync(2501)
  await stalled
  expect(udp.at(-1).close).toHaveBeenCalledOnce()
})

it('does not send late packets when cancellation races DNS',async()=>{
  vi.useFakeTimers()
  const {udp,dns,run}=setup()
  dns.mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve([{address:ip}]),1000)))
  const pending=expect(run(query)).rejects.toThrow()
  await run({op:'close',id})
  await pending
  await vi.advanceTimersByTimeAsync(5000)
  expect(udp).toEqual([])
})
