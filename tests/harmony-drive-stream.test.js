import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import ts from 'typescript'

const source=readFileSync('harmony/entry/src/main/ets/pages/DriveStream.ets','utf8')
const {outputText}=ts.transpileModule(source,{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
})
const pcs='https://pcs.baidu.com/rest/2.0/pcs/file?method=streaming&access_token=secret&type=M3U8_AUTO_480'
const cdn='https://d.baidupcs.com/video/master.m3u8'
const manifest='\ufeff#EXTM3U\r\n#EXTINF:6.5,private\r\nhttp://d.baidu.com/stream.ts?key=secret\r\n'+
  '#EXT-X-DISCONTINUITY\r\n#EXTINF:3,\r\nnext.ts\r\n#EXT-X-ENDLIST'
const limit=1024*1024+1

function response(body,statusCode=200,headers={}){
  return async request=>{
    const data=typeof body==='string'?new TextEncoder().encode(body):body
    request.configuration.tracing.httpEventsHandler.onHeaderReceive(headers)
    request.destination(data.buffer.slice(0,3))
    request.destination(data.buffer.slice(3))
    return {statusCode,headers}
  }
}
function setup(){
  vi.useFakeTimers()
  let serial=0
  const exports={}
  const session={fetch:vi.fn(response(manifest)),close:vi.fn(),cancel:vi.fn()}
  const modules={
    '@kit.ArkTS':{
      util:{
        generateRandomUUID:()=>String(++serial),
        Base64Helper:class { encodeToStringSync(data){return Buffer.from(data).toString('base64')} },
        TextDecoder:{create:(encoding,options)=>({decodeToString:input=>new TextDecoder(encoding,options).decode(input)})},
        TextEncoder:class { encodeInto(text){return new TextEncoder().encode(text)} }
      },
      url:{URL:{parseURL:(address,base)=>new URL(address,base)}}
    },
    '@kit.RemoteCommunicationKit':{rcp:{
      createSession:()=>session,
      Request:class {constructor(url,method,headers){Object.assign(this,{url,method,headers})}}
    }}
  }
  class Response{
    constructor(){this.done=new Promise(resolve=>{this.finish=resolve})}
    setResponseIsReady(value){if(value)this.finish()}
    setResponseCode(code){this.code=code}
    setResponseData(data){this.bytes=Buffer.from(data)}
    setReasonMessage(){}
    setResponseHeader(headers){this.headers=Object.fromEntries(headers.map(row=>[row.headerKey,row.headerValue]))}
    setResponseMimeType(mime){this.mime=mime}
  }
  runInNewContext(outputText,{exports,require:name=>modules[name],setTimeout,clearTimeout,WebResourceResponse:Response})
  const stream=new exports.DriveStream()
  const get=(address,method='GET',origin='null',main=false)=>stream.intercept({
    getRequestUrl:()=>address,getRequestMethod:()=>method,isMainFrame:()=>main,
    getRequestHeader:()=>[{headerKey:'Origin',headerValue:origin}]
  })
  return {stream,get,session,driveText:exports.driveText}
}
afterEach(()=>vi.useRealTimers())

it('rebuilds the PCS playlist without signed locations and pulls only indexed segments on demand',async()=>{
  const {stream,get,session}=setup()
  session.fetch.mockImplementationOnce(response('redirect',302,{location:cdn}))
  const ticket=await stream.open(pcs)
  expect(ticket).toMatch(/^https:\/\/harbackup\.invalid\/hls\/\d+\/index\.m3u8$/)
  const index=get(ticket)
  expect(index.mime).toBe('application/vnd.apple.mpegurl')
  expect(index.headers['Access-Control-Allow-Origin']).toBe('*')
  const text=index.bytes.toString()
  expect(text).toContain('#EXT-X-TARGETDURATION:7')
  expect(text).toContain('#EXTINF:6.5,\n0.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3,\n1.ts')
  expect(text).not.toMatch(/baidu|private|secret/)
  const segment=name=>ticket.replace('index.m3u8',name)
  for(const path of ['2.ts','x.ts','0.ts?x','../0.ts','01.ts']) expect(get(segment(path))).toBeNull()
  expect(get(ticket,'GET','https://unknown.example')).toBeNull()
  expect(get(ticket,'GET','null',true)).toBeNull()
  expect(get(ticket,'POST')).toBeNull()
  expect(get(segment('0.ts'),'HEAD').code).toBe(200)
  expect(session.fetch).toHaveBeenCalledTimes(2)
  session.fetch.mockImplementation(response('segment'))
  for(const [i,expected] of ['https://d.baidu.com/stream.ts?key=secret','https://d.baidupcs.com/video/next.ts'].entries()){
    const part=get(segment(i+'.ts'))
    await part.done
    expect(part.mime).toBe('video/mp2t')
    expect(part.bytes.toString()).toBe('segment')
    const request=session.fetch.mock.lastCall[0]
    expect(request.url).toBe(expected)
    expect(request.configuration.transfer.autoRedirect).toBe(false)
    expect(request.headers).not.toHaveProperty('authorization')
  }
  vi.advanceTimersByTime(601000)
  expect(get(ticket)).toBeNull()
  expect(session.close).toHaveBeenCalledOnce()
})

it.each(['{"errno":-1}', '#EXTM3U\n#EXTINF:23,\n//127.0.0.1/a', '#EXTM3U\n#EXTINF:2,\nhttps://baidu.com.evil.example/a',
  '#EXTM3U\n#EXTINF:2,\nhttps://pan.baidu.com@evil.example/a', '#EXTM3U\n#EXTINF:2,\nblob:thing',
  '#EXTM3U\n#EXTINF:3,\n#EXTINF:4,\nexample.ts', '#EXTM3U\n#EXTINF:0,\nx.ts',
  '#EXTM3U\n#EXT-X-KEY:URI="private"\n#EXTINF:2,\nx.ts', '#EXTM3U\n#EXTINF:6,\nx.ts\n#EXTINF:7,'
])('rejects unsupported playlists without starting any secondary request: %s',async text=>{
  const {stream,session}=setup()
  session.fetch.mockImplementation(response(text))
  await expect(stream.open(pcs)).rejects.toThrow()
  expect(session.fetch).toHaveBeenCalledOnce()
  expect(session.close).toHaveBeenCalledOnce()
})

it('bounds playlist, redirects and segment downloads, and cancels in-flight reads on close',async()=>{
  const {stream,session,get}=setup()
  session.fetch.mockImplementationOnce(response(new Uint8Array(4*1024*1024+1)))
  await expect(stream.open(pcs)).rejects.toThrow()
  session.fetch.mockImplementationOnce(response('',302,{location:'https://untrusted.example/'}))
  await expect(stream.open(pcs)).rejects.toThrow()
  expect(session.fetch).toHaveBeenCalledTimes(2)
  const old=await stream.open(pcs)
  const ticket=await stream.open(pcs)
  stream.close(old)
  expect(get(old)).toBeNull()
  const part=ticket.replace('index.m3u8','0.ts')
  session.fetch.mockImplementationOnce(response('',302,{location:'//evil.example/x'}))
  const refused=get(part)
  await refused.done
  expect(refused.code).toBe(502)
  const hold=Promise.withResolvers()
  session.fetch.mockReturnValueOnce(hold.promise)
  const pending=get(part)
  stream.close(ticket)
  await pending.done
  expect(pending.code).toBe(502)
  hold.resolve({statusCode:200,headers:{}})
  expect(get(part)).toBeNull()
})

it('checks ranges against the known file size and reads only the text prefix with its truncation byte',async()=>{
  const {session,driveText}=setup()
  const bytes=new Uint8Array(limit).fill(42)
  const size=limit*3
  const range='0-'+(limit-1)
  expect(await driveText(cdn,0)).toBe('')
  expect(session.fetch).not.toHaveBeenCalled()
  session.fetch.mockImplementationOnce(response('',307,{location:'/test.txt'}))
    .mockImplementationOnce(response(bytes,206,{'content-range':'bytes '+range+'/'+size}))
  expect(Buffer.from(await driveText(cdn,size),'base64').length).toBe(limit)
  expect(session.fetch.mock.lastCall[0].headers.range).toBe('bytes='+range)
  expect(session.fetch.mock.lastCall[0].url).toBe('https://d.baidupcs.com/test.txt')
  session.fetch.mockImplementationOnce(response(bytes,206,{'content-range':'bytes '+range+'/123'}))
  await expect(driveText(cdn,size)).rejects.toThrow()
  session.fetch.mockImplementationOnce(response(new Uint8Array(limit+1)))
  await expect(driveText(cdn,size)).rejects.toThrow()
  expect(session.cancel).toHaveBeenCalled()
  session.fetch.mockImplementationOnce(response('abc'))
  await expect(driveText(cdn,6)).rejects.toThrow()
  session.fetch.mockImplementationOnce(response('汉'))
  expect(Buffer.from(await driveText(cdn,3),'base64').toString()).toBe('汉')
  expect(session.fetch.mock.lastCall[0].headers).not.toHaveProperty('range')
  await expect(driveText('http://untrusted.example/x',1)).rejects.toThrow()
})
