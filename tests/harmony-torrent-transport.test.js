import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi, afterEach } from 'vitest'
import ts from 'typescript'

const id = '1'.repeat(40)
const ip = '8.8.8.8'
const port = 6969
const host = 'tracker.test'
const connect = {op:'connect',id,ip,port}
const encode = bytes => Buffer.from(bytes).toString('base64')

function channel() {
  const listeners = new Map()
  return {
    bind:vi.fn(async()=>{}),connect:vi.fn(async()=>{}),close:vi.fn(async()=>{}),send:vi.fn(async()=>{}),
    on:(key,listener)=>listeners.set(key,listener),
    emit:(key,value)=>listeners.get(key)?.(value),
    receive:(message,address=ip,sender=port)=>listeners.get('message')({
      message,remoteInfo:{address,port:sender}
    })
  }
}

function setup() {
  const source = readFileSync('harmony/entry/src/main/ets/pages/Torrent.ets','utf8')
  const {outputText} = ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const exports = {}
  const tcp = channel(), udp = channel()
  const resolve = vi.fn(async()=>[{address:ip}])
  const fetch = vi.fn(async req=>{
    req.destination(Uint8Array.of(0,1).buffer)
    req.destination(Uint8Array.of(255,128).buffer)
    return {statusCode:200}
  })
  const close = vi.fn()
  const modules = {
    '@kit.NetworkKit':{socket:{constructTCPSocketInstance:()=>tcp,constructUDPSocketInstance:()=>udp},
      connection:{getAddressesByName:resolve}},
    '@kit.ArkTS':{util:{Base64Helper:class {
      decodeSync(data){return new Uint8Array(Buffer.from(data,'base64'))}
      encodeToStringSync(bytes){return encode(bytes)}
    }}},
    '@kit.RemoteCommunicationKit':{rcp:{
      Request:class {constructor(url,method){this.url=url;this.method=method}},
      createSession:()=>({fetch,close})
    }}
  }
  runInNewContext(outputText,{exports,require:name=>modules[name],setTimeout,clearTimeout})
  const instance = new exports.Torrent()
  return {tcp,udp,resolve,fetch,close,run:args=>instance.perform(args)}
}
afterEach(()=>vi.useRealTimers())

it('pins a public IPv4 for HTTP(S), streams binary data, forbids redirects and always closes',async()=>{
  const {run,fetch,close,resolve} = setup()
  const url = 'https://tracker.test/announce?info_hash=%00%fe'
  expect(await run({op:'tracker',url})).toBe(encode([0,1,255,128]))
  expect(resolve).toHaveBeenCalledWith(host)
  const req = fetch.mock.calls[0][0]
  expect(req).toMatchObject({url,method:'GET',configuration:{
    dns:{dnsRules:[{host,port:443,ipAddresses:[ip]}]},transfer:{autoRedirect:false},proxy:'no-proxy'
  }})
  fetch.mockResolvedValueOnce({statusCode:302})
  await expect(run({op:'tracker',url})).rejects.toThrow()
  fetch.mockImplementationOnce(async req=>{req.destination(new ArrayBuffer(262145));return {statusCode:200}})
  await expect(run({op:'tracker',url})).rejects.toThrow()
  expect(close).toHaveBeenCalledTimes(3)
})

it('rejects local or ambiguous public endpoints before making requests',async()=>{
  const {run,resolve,tcp,fetch} = setup()
  for (const local of ['127.0.0.1','169.254.169.254','0.0.0.0','192.168.1.1','10.1.1.2','172.16.0.1',
    '100.64.1.1','198.19.0.1','224.0.0.2','240.0.0.0','[::1]','127.1','0x7f000001','2130706433','localhost']) {
    await expect(run({...connect,ip:local})).rejects.toThrow()
    await expect(run({op:'tracker',url:'https://'+local+'/announce'})).rejects.toThrow()
  }
  for (const url of ['file:///tmp/a','http://a.test@8.8.8.8/', 'http://tracker.test:65536/', 'http://tracker.test\\@8.8.8.8']) {
    await expect(run({op:'tracker',url})).rejects.toThrow()
  }
  resolve.mockResolvedValueOnce([{address:ip},{address:'10.0.0.1'}])
  await expect(run({op:'tracker',url:'http://tracker.test:6969/'})).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  expect(tcp.connect).not.toHaveBeenCalled()
})

it('delivers TCP fragments in order, wakes pending reads on data or close and frees IDs',async()=>{
  const {run,tcp} = setup()
  await run(connect)
  expect(tcp.connect).toHaveBeenCalledWith({address:{address:ip,port},timeout:6000})
  const read = run({op:'read',id})
  tcp.receive(Uint8Array.of(1,2,3).buffer)
  tcp.receive(Uint8Array.of(4,5).buffer)
  expect(await read).toBe(encode([1,2,3]))
  expect(await run({op:'read',id})).toBe(encode([4,5]))
  await run({op:'send',id,data:encode([254,255])})
  expect([...new Uint8Array(tcp.send.mock.calls[0][0].data)]).toEqual([254,255])
  const pending = run({op:'read',id})
  await run({op:'close',id})
  await expect(pending).rejects.toThrow()
  await expect(run({op:'send',id,data:'AA=='})).rejects.toThrow()
  await run(connect)
  tcp.receive(new ArrayBuffer(2097153))
  await expect(run({op:'read',id})).rejects.toThrow()
  expect(tcp.close).toHaveBeenCalledTimes(2)
})

it('times out idle reads and closes failed connections',async()=>{
  vi.useFakeTimers()
  const {run,tcp} = setup()
  await run(connect)
  const idle = expect(run({op:'read',id})).rejects.toThrow('timeout')
  await vi.advanceTimersByTimeAsync(15001)
  await idle
  await run({op:'close',id})
  tcp.connect.mockImplementationOnce(()=>new Promise(()=>{}))
  const opening = expect(run(connect)).rejects.toThrow('connect')
  await vi.advanceTimersByTimeAsync(6001)
  await opening
  expect(tcp.close).toHaveBeenCalledTimes(2)
})

function packets() {
  const bytes = new Uint8Array(16)
  bytes.set([0,0,4,23,39,16,25,128])
  bytes[15]=10
  const fields = new Uint8Array(90)
  fields[3]=1
  fields[7]=20
  return {op:'udp',host,port,data:encode(bytes),announce:encode(fields)}
}
it('matches both UDP transactions, reuses the socket, ignores unrelated datagrams and closes',async()=>{
  const {run,udp} = setup()
  const result = run(packets())
  await vi.waitFor(()=>expect(udp.send).toHaveBeenCalledTimes(1))
  const start = new Uint8Array(16)
  start[7]=10
  start.fill(88,8)
  udp.receive(start.buffer,'1.1.1.1')
  udp.receive(start.buffer,ip,port+1)
  udp.receive(new ArrayBuffer(16))
  expect(udp.send).toHaveBeenCalledTimes(1)
  udp.receive(start.buffer)
  const next = new Uint8Array(udp.send.mock.calls[1][0].data)
  expect(next.byteLength).toBe(98)
  expect([...next.slice(0,8)]).toEqual(Array(8).fill(88))
  expect(next[11]).toBe(1)
  const packet = new Uint8Array(26)
  packet[3]=1
  packet[7]=20
  udp.receive(packet.buffer)
  expect(await result).toBe(encode(packet))
  expect(udp.close).toHaveBeenCalledOnce()
})
it('bounds UDP exchanges and rejects non-tracker requests',async()=>{
  vi.useFakeTimers()
  const {run,udp} = setup()
  await expect(run({...packets(),data:encode(new Uint8Array(16))})).rejects.toThrow()
  expect(udp.send).not.toHaveBeenCalled()
  const pending = expect(run(packets())).rejects.toThrow('timeout')
  await vi.advanceTimersByTimeAsync(12001)
  await pending
  expect(udp.close).toHaveBeenCalledOnce()
})
