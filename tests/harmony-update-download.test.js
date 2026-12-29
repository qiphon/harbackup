import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

const {outputText}=ts.transpileModule(readFileSync('harmony/entry/src/main/ets/pages/Updates.ets','utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
})
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const app={name:'entry-default.hap',url:'https://github.com/qiphon/harbackup/releases/download/v1.0.1/entry-default.hap',
  size:6,checksum:digest('abcdef')}
const path='/cache/update-'+app.checksum+'.part'
const partial={statusCode:206,headers:{'content-range':'bytes 3-5/6'},body:['de','f']}
const full={statusCode:200,headers:{'content-length':'6'},body:['ab','cdef']}

function setup(...responses) {
  const files=new Map()
  const fs={
    listFile:async()=>Array.from(files.keys()).filter(k=>k.startsWith('/cache/')).map(k=>k.slice(7)),
    access:async p=>files.has(p),stat:async p=>({size:files.get(p).length,mtime:Date.now()/1000}),
    unlink:async p=>files.delete(p),
    open:async p=>{if(!files.has(p)) files.set(p,'');return {fd:p}},
    close:vi.fn(),truncate:async(p,n)=>files.set(p,files.get(p).slice(0,n)),
    write:vi.fn(async (fd,bytes,{offset})=>{
      if (files.get(fd).length!==offset) throw Error('unexpected offset')
      files.set(fd,files.get(fd)+Buffer.from(bytes).toString())
      return bytes.byteLength
    }),
    copyFile:vi.fn(async (from,to)=>files.set(to,files.get(from))),
    OpenMode:{CREATE:1,WRITE_ONLY:2,TRUNC:4}
  }
  const fetch=vi.fn(async req=>{
    const response=responses.shift()
    if(!response) throw Error('unexpected fetch')
    const {headers={},statusCode=200,body=[],interrupt,after}=response
    req.configuration.tracing.httpEventsHandler.onHeaderReceive(headers)
    for(const chunk of body) await req.destination(new TextEncoder().encode(chunk).buffer)
    after?.()
    if(interrupt) throw Error('network')
    return {headers,statusCode}
  })
  const check=vi.fn(async (p,algorithm)=>{
    if (algorithm!=='sha256') throw Error('algorithm')
    return digest(files.get(p))
  })
  const cancel=vi.fn(),save=vi.fn(async()=>['file://out'])
  const modules={
    '@kit.RemoteCommunicationKit':{rcp:{
      Request:class {constructor(url,method,headers) {Object.assign(this,{url,method,headers})}},
      createSession:()=>({fetch,cancel,close:vi.fn()})
    }},
    '@kit.CoreFileKit':{fileIo:fs,hash:{hash:check},picker:{DocumentSaveOptions:class {},DocumentViewPicker:class {save=save}}}
  }
  const exports={}
  runInNewContext(outputText,{exports,require:name=>modules[name],setTimeout:fn=>fn()})
  const updates=new exports.Updates({cacheDir:'/cache'})
  return {updates,files,fs,fetch,cancel,save,check}
}

it('resumes an interrupted response through allowed redirects and hashes the complete package before saving',async()=>{
  const redirect={headers:{location:'https://release-assets.githubusercontent.com/token'},statusCode:302,body:['ignore']}
  const {updates,fetch,check,files}=setup({body:['abc'],interrupt:true},redirect,partial)
  expect(await updates.save(app)).toBe(true)
  expect(fetch.mock.calls.map(([req])=>req.headers.range)).toEqual([undefined,'bytes=3-','bytes=3-'])
  expect(fetch.mock.calls[2][0].url).toBe(redirect.headers.location)
  expect(check).toHaveBeenCalledOnce()
  expect(files.get('file://out')).toBe('abcdef')
  expect(files.has(path)).toBe(false)
  expect(updates.progress).toMatchObject({reused:3,networkBytes:6,downloaded:6})
})

it('retains a bounded retry checkpoint across failures without mixing different package digests',async()=>{
  const {updates,fetch,files,save}=setup({body:['abc'],interrupt:true},{interrupt:true},{interrupt:true},partial)
  files.set('/cache/update-'+'f'.repeat(64)+'.part','old')
  files.set('/cache/other','keep')
  await expect(updates.save(app)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(files.get(path)).toBe('abc')
  expect(files.size).toBe(2)
  expect(save).not.toHaveBeenCalled()
  expect(await updates.save(app)).toBe(true)
  expect(fetch.mock.calls.at(-1)[0].headers.range).toBe('bytes=3-')
  expect(files.get('file://out')).toBe('abcdef')
})

it('restarts a 200 response at zero and never appends a mismatched 206',async()=>{
  for(const responses of [[full],[{...partial,headers:{'content-range':'bytes 2-4/6'}},full],[{statusCode:416},full]]) {
    const {updates,files,fetch,check}=setup(...responses)
    files.set(path,'abc')
    expect(await updates.save(app)).toBe(true)
    expect(files.get('file://out')).toBe('abcdef')
    expect(fetch).toHaveBeenCalledTimes(responses.length)
    expect(check).toHaveBeenCalledOnce()
    expect(updates.progress.reused).toBe(0)
  }
})

it('discards a corrupt prefix and allows only one clean checksum retry',async()=>{
  for(const corrupt of [true,false]) {
    const {updates,files,fetch,check,save}=setup(partial,corrupt?{...full,body:['xxxxxx']}:full)
    files.set(path,'bad')
    if(corrupt) {
      await expect(updates.save(app)).rejects.toThrow('校验失败')
      expect(save).not.toHaveBeenCalled()
      expect(updates.progress.message).toContain('校验失败')
    } else expect(await updates.save(app)).toBe(true)
    expect(files.has(path)).toBe(false)
    expect(fetch.mock.calls.map(([req])=>req.headers.range)).toEqual(['bytes=3-',undefined])
    expect(check).toHaveBeenCalledTimes(2)
  }
})

it('stops on cancellation, a local write failure or a disallowed redirect',async()=>{
  const first=setup({body:['abc'],after:()=>first.updates.cancel(),interrupt:true})
  expect(await first.updates.save(app)).toBe(false)
  expect(first.fetch).toHaveBeenCalledOnce()
  expect(first.cancel).toHaveBeenCalledOnce()
  expect(first.files.has(path)).toBe(false)
  const local=setup(full)
  local.fs.write.mockRejectedValueOnce(Error('ENOSPC'))
  await expect(local.updates.save(app)).rejects.toThrow('存储空间')
  expect(local.fetch).toHaveBeenCalledOnce()
  const redirect=setup({statusCode:302,headers:{location:'https://example.org/elsewhere'}})
  await expect(redirect.updates.save(app)).rejects.toThrow('下载未完成')
  expect(redirect.fetch).toHaveBeenCalledOnce()
})

it('rechecks the verified cache after a picker failure instead of downloading the bytes again',async()=>{
  const {updates,save,fetch,check,files}=setup(full)
  save.mockRejectedValueOnce(Error('picker'))
  await expect(updates.save(app)).rejects.toThrow()
  expect(files.get(path)).toBe('abcdef')
  expect(await updates.save(app)).toBe(true)
  expect(fetch).toHaveBeenCalledOnce()
  expect(check).toHaveBeenCalledTimes(2)
})

it('requests successful Actions runs for the installed version branch only',async()=>{
  const {updates,fetch}=setup()
  updates.version=()=>({version:'1.0.12',number:32})
  fetch.mockResolvedValueOnce({statusCode:200,toString:()=>'{}'})
  await updates.query('runs')
  expect(fetch.mock.calls[0][0].url).toBe('https://api.github.com/repos/qiphon/harbackup/actions/workflows/harmony.yml/runs?branch=release-1.0.12&status=success&per_page=20')
  updates.version=()=>({version:'1.0.12&branch=main',number:32})
  await expect(updates.query('runs')).rejects.toThrow('version')
  expect(fetch).toHaveBeenCalledOnce()
})
