import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

const pages='harmony/entry/src/main/ets/pages/'
const compile=name=>ts.transpileModule(readFileSync(pages+name+'.ets','utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText
const source=compile('DriveDownload')
const bytes='abcdef'
const checksum=createHash('md5').update(bytes).digest('hex')
const item={name:'报告.txt',url:'https://d.pcs.baidu.com/test',size:bytes.length,checksum}
function setup(...responses) {
  const files=new Map()
  const save=vi.fn(async()=>['output'])
  const fileIo={
    OpenMode:{CREATE:1,WRITE_ONLY:2,TRUNC:4},
    open:async fd=>{files.set(fd,'');return {fd}},
    write:async (fd,chunk,{offset})=>{
      expect(files.get(fd)).toHaveLength(offset)
      files.set(fd,files.get(fd)+Buffer.from(chunk).toString())
      return chunk.byteLength
    },
    truncate:vi.fn(async (fd,n)=>files.set(fd,files.get(fd).slice(0,n))),
    copyFile:async (input,out)=>files.set(out,files.get(input)),
    stat:async fd=>({size:files.get(fd).length}),
    close:vi.fn(),unlink:async path=>files.delete(path),readText:async path=>files.get(path)
  }
  let active=0,peak=0
  const fetch=vi.fn(async request=>{
    peak=Math.max(peak,++active)
    const {headers={},statusCode=200,body=[]}=responses.shift()
    expect(request.configuration.transfer.autoRedirect).toBe(false)
    request.configuration.tracing.httpEventsHandler.onHeaderReceive(headers)
    for(const chunk of body) await request.destination(new TextEncoder().encode(chunk).buffer)
    active--
    return {headers,statusCode}
  })
  const session={fetch,close:vi.fn(),cancel:vi.fn()}
  const modules={
    '@kit.ArkTS':{util:{generateRandomUUID:()=>'temp'}},
    '@kit.CoreFileKit':{fileIo,hash:{hash:async (path,algo)=>createHash(algo).update(files.get(path)).digest('hex')},
      picker:{DocumentSaveOptions:class {},DocumentViewPicker:class {save=save}}},
    '@kit.RemoteCommunicationKit':{rcp:{createSession:()=>session,Request:class {constructor(url,method,headers) {this.url=url;this.headers=headers}}}}
  }
  const exports={}
  runInNewContext(source,{exports,require:n=>modules[n]})
  const progress=vi.fn()
  const download=change=>exports.downloadDriveFile({cacheDir:'/cache'},{...item,...change},progress)
  return {download,progress,save,files,session,fileIo,peak:()=>peak}
}

it('ignores redirect bodies and exports verified bytes only after the download finishes',async()=>{
  const location='https://files.baidupcs.com/test'
  const {download,files,save,progress,session}=setup({statusCode:302,headers:{location},body:['skip this page']},{body:['ab','cdef']})
  expect(await download()).toBe(true)
  expect(session.fetch.mock.calls.map(([r])=>r.url)).toEqual([item.url,location])
  expect(save).toHaveBeenCalledWith({newFileNames:[item.name]})
  expect(progress).toHaveBeenCalledWith(2)
  expect([...files]).toEqual([['output',bytes]])
  expect(session.close).toHaveBeenCalledOnce()
})

it.each([{body:['abc']},{body:['abcdefg']},{body:['abcdeF']},{body:[bytes],statusCode:404},
  {statusCode:302,headers:{location:'https://files.baidupcs.com.example.org/abc'}}])(
  'discards invalid storage responses before showing the save picker %j',async reply=>{
    const {download,save,files,session}=setup(reply)
    await expect(download()).rejects.toBeTruthy()
    expect(save).not.toHaveBeenCalled()
    expect(files.size).toBe(0)
    expect(session.fetch).toHaveBeenCalledOnce()
    expect(session.close).toHaveBeenCalledOnce()
  })

it('validates config bytes in the private cache, respects picker cancellation and always clears the cache',async()=>{
  const {download,save,files,session}=setup({body:[bytes]},{body:[bytes]})
  await expect(download({config:true,size:4194305})).rejects.toBeTruthy()
  expect(session.fetch).not.toHaveBeenCalled()
  expect(await download({config:true})).toBe(bytes)
  expect(save).not.toHaveBeenCalled()
  save.mockResolvedValueOnce([])
  expect(await download()).toBe(false)
  expect(files.size).toBe(0)
})

it('honors Wi-Fi only on mixed networks',async()=>{
  const code=readFileSync(pages+'Index.ets','utf8').split("case 'wifi': {")[1].split('}')[0]
  async function wifi(...bearerTypes) {
    const connection={getDefaultNet:async()=>1,getNetCapabilities:async()=>({bearerTypes}),
      NetBearType:{BEARER_WIFI:1,BEARER_CELLULAR:2}}
    return runInNewContext('(async()=>{'+code+'})()',{connection})
  }
  expect(await wifi(1)).toBe(true)
  expect(await wifi(1,2)).toBe(false)
  expect(await wifi(2)).toBe(false)
})

const block=1024*1024
const pieces=['a','b','c','d'].map(c=>c.repeat(block)).concat('tail')
const large=pieces.join('')
const remote={size:large.length,checksum:createHash('md5').update(large).digest('hex').toUpperCase()}
const spans=pieces.map((data,i)=>i*block+'-'+(i*block+data.length-1))
const replies=pieces.map((data,i)=>({
  statusCode:206,headers:{'content-range':'bytes '+spans[i]+'/'+large.length},
  body:i===0?[data.slice(0,2),data.slice(2)]:[data]
}))

it('streams verified 1 MiB ranges into one file in order with four requests at a time',async()=>{
  const {download,files,session,peak,progress}=setup(...replies)
  expect(await download(remote)).toBe(true)
  expect(peak()).toBe(4)
  expect(session.fetch.mock.calls.map(([r])=>r.headers.range)).toEqual(spans.map(span=>'bytes='+span))
  expect([...files]).toEqual([['output',large]])
  expect(progress).toHaveBeenLastCalledWith(large.length)
})

it.each([
  ['ignored range',{statusCode:200,body:[large]}],
  ['wrong status',{...replies[4],statusCode:200}],
  ['wrong range',{...replies[4],headers:replies[1].headers}],
  ['short response',{...replies[4],body:['tai']}],
  ['untrusted redirect',{statusCode:302,headers:{location:'https://baidu.com.example.com/file'}}]
])('clears incomplete ranges and retries once as a single stream on %s',async (_,bad)=>{
  const {download,files,session,fileIo}=setup(...replies.slice(0,4),bad,{body:[large]})
  expect(await download(remote)).toBe(true)
  expect(fileIo.truncate).toHaveBeenCalledWith('/cache/drive-temp.part',0)
  expect(session.fetch).toHaveBeenCalledTimes(6)
  expect(session.fetch.mock.calls.every(([request])=>request.url===item.url)).toBe(true)
  expect(session.fetch.mock.calls.at(-1)[0].headers.range).toBeUndefined()
  expect([...files]).toEqual([['output',large]])
})

it('never publishes a completed range download with an invalid whole-file checksum',async()=>{
  const {download,files,save}=setup(...replies.slice(0,4),{...replies[4],body:['taIl']})
  await expect(download(remote)).rejects.toThrow('checksum')
  expect(save).not.toHaveBeenCalled()
  expect(files.size).toBe(0)
})

it('uses a single stream without a checksum even for large files',async()=>{
  const {download,session}=setup({body:[large]})
  expect(await download({size:large.length,checksum:undefined})).toBe(true)
  expect(session.fetch).toHaveBeenCalledOnce()
  expect(session.fetch.mock.calls[0][0].headers.range).toBeUndefined()
})

it('preserves explicit directory errors on XPan 4xx responses without treating HTTP status alone as absence',async()=>{
  const file=readFileSync(pages+'BackupTransport.ets','utf8')
  const code=file.slice(file.indexOf('  async request('),file.lastIndexOf('}'))
  const output=ts.transpileModule('class Bridge { active(){return true} '+code+'}\nnew Bridge()',{
    compilerOptions:{target:ts.ScriptTarget.ES2022}
  }).outputText
  const request=vi.fn()
  const http={createHttp:()=>({request,destroy:vi.fn()}),RequestMethod:{},HttpDataType:{}}
  const bridge=runInNewContext(output,{http})
  const url='https://pan.baidu.com/rest/2.0/xpan/file?method=list'
  request.mockResolvedValueOnce({responseCode:404,result:'{"errno":-9}'})
  expect(await bridge.request({url})).toBe('{"errno":-9}')
  request.mockResolvedValueOnce({responseCode:409,result:'{"error_code":31061}'})
  expect(await bridge.request({url})).toBe('{"error_code":31061}')
  for (const [responseCode,result] of [[404,'{}'],[403,'{"errno":-9}'],[400,'{"errno":-6}'],[500,'{"errno":-9}']]) {
    request.mockResolvedValueOnce({responseCode,result})
    await expect(bridge.request({url})).rejects.toThrow('http')
  }
})
