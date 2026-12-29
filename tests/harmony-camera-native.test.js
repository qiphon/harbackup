import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi, afterEach } from 'vitest'
import ts from 'typescript'

function moduleSource(name) {
  const source=readFileSync('harmony/entry/src/main/ets/pages/'+name+'.ets','utf8')
  return ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  }).outputText
}
const cameraSource=moduleSource('Camera'),protocol=moduleSource('LanProtocol')
const ip='192.168.1.20'
const id='1'.repeat(32)
const soap={id,op:'soap',url:'http://'+ip+'/service',body:'body',
  action:'http://www.onvif.org/ver10/device/wsdl/GetCapabilities'}

function setup() {
  const modules={}
  const read=(source)=>{
    const exports={}
    runInNewContext(source,{exports,require:name=>modules[name],setTimeout,clearTimeout})
    return exports
  }
  modules['./LanProtocol']=read(protocol)
  const peer={connect:vi.fn(),close:vi.fn(),read:vi.fn(),send:vi.fn()}
  modules['./Torrent']={TcpPeer:class{constructor(){return peer}}}
  const fetch=vi.fn(async req=>{
    req.destination(Uint8Array.of(65).buffer)
    return {statusCode:401,headers:{'www-authenticate':'Digest'}}
  })
  const close=vi.fn()
  modules['@kit.RemoteCommunicationKit']={rcp:{
    Request:class{constructor(url,method,headers){Object.assign(this,{url,method,headers})}},
    createSession:()=>({fetch,close})
  }}
  let receive
  const udp={bind:vi.fn(),on:(_,fn)=>{receive=fn},close:vi.fn(async()=>{}),send:vi.fn(async()=>{
    for(const address of [ip,'192.168.2.10','192.168.1.4','169.254.1.1','8.8.8.8']) {
      receive({message:Uint8Array.of(65).buffer,remoteInfo:{address}})
    }
  })}
  modules['@kit.NetworkKit']={socket:{constructUDPSocketInstance:()=>udp},connection:{
    getAllNets:async()=>[{}],
    getConnectionProperties:async()=>({linkAddresses:[{address:{address:'192.168.1.4'},prefixLength:24}]})
  }}
  modules['@kit.ArkTS']={buffer:Buffer}
  const camera=new (read(cameraSource).Camera)()
  return {run:args=>camera.perform(args),peer,fetch,close,udp}
}

afterEach(()=>vi.useRealTimers())

it('binds a single local session, refusing any destination switch or access from stale clients',async()=>{
  const {run,peer}=setup()
  for(const host of ['8.8.8.8','127.0.0.1','169.254.169.254','100.0.1.255','10.0.0.256','10.0.01.3']) {
    await expect(run({op:'begin',id,ip:host})).rejects.toThrow()
  }
  await run({op:'begin',id,ip})
  await expect(run({op:'connect',id,ip:'192.168.1.25',port:554})).rejects.toThrow()
  expect(peer.connect).not.toHaveBeenCalled()
  await run({op:'begin',id,ip})
  await run({op:'connect',id,ip,port:554})
  expect(peer.connect).toHaveBeenCalledWith(ip,554)
  await run({op:'stop',id:'2'.repeat(32)})
  expect(peer.close).not.toHaveBeenCalled()
  await run({op:'stop',id})
  expect(peer.close).toHaveBeenCalledOnce()
  await expect(run({op:'read',id})).rejects.toThrow()
})

it('disables SOAP redirects and proxies and limits the response size',async()=>{
  const {run,fetch,close}=setup()
  for(const url of ['http://192.168.1.21/','http://viewer:p@'+ip+'/','http://'+ip+'@example.com/']) {
    await run({op:'begin',id,ip})
    await expect(run({...soap,url})).rejects.toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
  await run({op:'begin',id,ip})
  expect(await run(soap)).toMatchObject({challenge:'Digest',status:401})
  expect(fetch.mock.calls[0][0]).toMatchObject({url:soap.url,method:'POST',
    configuration:{transfer:{autoRedirect:false},proxy:'no-proxy'}})
  fetch.mockImplementationOnce(async req=>req.destination(new ArrayBuffer(1048577)))
  await expect(run(soap)).rejects.toThrow()
  expect(close).toHaveBeenCalledTimes(2)
})

it('sends one ONVIF multicast on the chosen interface, retaining only same-subnet replies',async()=>{
  vi.useFakeTimers()
  const {run,udp}=setup()
  const operation=run({op:'discover',id:'urn:uuid:'+'1'.repeat(36),ip:'192.168.1.4'})
  await vi.advanceTimersByTimeAsync(3001)
  expect(await operation).toEqual([{ip,text:'A'}])
  expect(udp.bind).toHaveBeenCalledWith({address:'192.168.1.4',port:0})
  expect(udp.send).toHaveBeenCalledExactlyOnceWith({
    address:{address:'239.255.255.250',port:3702},data:expect.stringContaining('NetworkVideoTransmitter')
  })
  expect(udp.close).toHaveBeenCalledOnce()
})
