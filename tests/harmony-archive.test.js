import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

const dir='harmony/entry/src/main/ets/pages/'
function load(name,modules) {
  const source=readFileSync(dir+name+'.ets','utf8')
  const {outputText}=ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const exports={}
  runInNewContext(outputText,{exports,require:key=>modules[key]})
  return exports
}
const page='https://github.com/org/project/actions/runs/42'
const archive='PK\x03\x04test'
const digest=body=>createHash('sha256').update(body).digest('hex')
const marker='#ab-sha256='+digest(archive)+'&name=test%20build.zip'
const mirror='https://nightly.link/org/project/actions/artifacts/123.zip'
const direct=page+'/artifacts/123'
const location='https://store.blob.core.windows.net/archive?signature=private'
function setup(...responses) {
  let bytes=Buffer.alloc(0)
  const fs={
    listFile:async()=>[],open:async()=>({fd:123}),close:vi.fn(),unlink:vi.fn(async()=>{}),
    OpenMode:{CREATE:1,READ_WRITE:2,TRUNC:4,WRITE_ONLY:8},
    write:async(_,chunk)=>{bytes=Buffer.concat([bytes,Buffer.from(chunk)]);return chunk.byteLength},
    read:async(_,data)=>bytes.copy(Buffer.from(data)),copyFile:vi.fn()
  }
  const cookie=vi.fn(()=> 'test-session')
  const hash=vi.fn(async()=>digest(bytes))
  const save=vi.fn(async()=>['file://saved'])
  const fetch=vi.fn(async request=>{
    const {body='',headers={},statusCode=200}=responses.shift()
    request.configuration.tracing.httpEventsHandler.onHeaderReceive(headers)
    await request.destination(new TextEncoder().encode(body).buffer)
    return {statusCode,headers}
  })
  const modules={
    '@kit.ArkWeb':{webview:{
      WebCookieManager:{fetchCookieSync:cookie},
      WebDownloadDelegate:class {
        onBeforeDownload() {} onDownloadUpdated() {} onDownloadFailed() {} onDownloadFinish() {}
      }
    }},
    '@kit.ArkTS':{util:{generateRandomUUID:()=> 'random'}},
    '@kit.CoreFileKit':{fileIo:fs,hash:{hash},picker:{
      DocumentSaveOptions:class {},DocumentViewPicker:class {save=save}
    }},
    '@kit.RemoteCommunicationKit':{rcp:{
      Request:class {constructor(url,method,headers) {Object.assign(this,{url,method,headers})}},
      createSession:()=>({fetch,cancel:vi.fn(),close:vi.fn()})
    }}
  }
  modules['./ActionArchive']=load('ActionArchive',modules)
  const jobs=new (load('Downloads',modules).Downloads)({cacheDir:'/cache'})
  return {jobs,fetch,save,hash,cookie,fs}
}

it.each([mirror,direct])('checks Actions ZIP contents before saving %s without leaking session data',async address=>{
  const {jobs,fetch,save,hash,cookie}=setup({statusCode:302,headers:{location}},{body:archive})
  expect(jobs.archive(page,address+marker)).toBe(true)
  await vi.waitFor(()=>expect(jobs.list()[0]).toMatchObject({status:'saved',name:'test build.zip'}))
  const requests=fetch.mock.calls.map(([r])=>r)
  expect(requests.map(r=>r.url)).toEqual([address,location])
  expect(requests.every(r=>!r.configuration.transfer.autoRedirect)).toBe(true)
  expect(cookie).toHaveBeenCalledTimes(address===direct?1:0)
  expect(requests.map(r=>r.headers.cookie)).toEqual([address===direct?'test-session':undefined,undefined])
  expect(hash.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0])
  expect(JSON.stringify(jobs.list())).not.toMatch(/signature|private|test-session|github.com/)
})

it.each([{body:'<html>Login'}, {body:'PK\x03\x04corrupt'}, {statusCode:302,headers:{location:'https://example.com/file'}}])(
  'discards unauthenticated, corrupt or redirected artifacts without opening a picker',async response=>{
    const {jobs,save,fetch,fs}=setup(response)
    jobs.archive(page,direct+marker)
    await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('expired'))
    expect(save).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fs.unlink).toHaveBeenCalledOnce()
  }
)
it('rejects unrelated pages, mismatched runs and missing digests',()=>{
  const {jobs,fetch}=setup()
  expect(jobs.archive('https://example.org/',direct+marker)).toBe(false)
  expect(jobs.archive(page,direct.replace('42','41')+marker)).toBe(false)
  expect(jobs.archive(page,mirror.replace('org/','else/')+marker)).toBe(false)
  expect(jobs.archive(page,mirror)).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})
