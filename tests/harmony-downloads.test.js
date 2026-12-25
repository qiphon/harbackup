import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

// Exercise the actual ArkTS download state machine with a simulated ArkWeb delegate.
function start() {
  const path='harmony/entry/src/main/ets/pages/Downloads.ets'
  const {outputText}=ts.transpileModule(readFileSync(path,'utf8'),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const callbacks={}, exports={}
  const save=vi.fn().mockResolvedValue(['file://saved'])
  const fs={open:vi.fn(async()=>({fd:4})),copyFile:vi.fn(),close:vi.fn(),unlink:vi.fn(async()=>{}),
    OpenMode:{WRITE_ONLY:1,TRUNC:2}}
  const resumeDownload=vi.fn()
  const modules={
    '@kit.ArkTS':{util:{generateRandomUUID:()=> 'temp'}},
    '@kit.ArkWeb':{webview:{
      WebDownloadDelegate:class {
        onBeforeDownload(fn){callbacks.start=fn}
        onDownloadUpdated(fn){callbacks.update=fn}
        onDownloadFailed(fn){callbacks.fail=fn}
        onDownloadFinish(fn){callbacks.finish=fn}
      },
      WebDownloadManager:{resumeDownload}
    }},
    '@kit.CoreFileKit':{fileIo:fs,picker:{
      DocumentSaveOptions:class {},DocumentViewPicker:class {save=save}
    }}
  }
  runInNewContext(outputText,{exports,require:name=>modules[name]})
  const jobs=new exports.Downloads({cacheDir:'/cache'})
  const item={getGuid:()=> 'one',getSuggestedFileName:()=> 'a/b.png',getReceivedBytes:()=>5,
    getTotalBytes:()=>10,getLastErrorCode:()=>42,start:vi.fn(),cancel:vi.fn(),
    getUrl:()=> 'https://example.org/?private'}
  callbacks.start(item)
  return {jobs,item,callbacks,save,fs,resumeDownload}
}

it('tracks download progress without exposing source URLs, cancels and resumes by ID',()=>{
  const {jobs,item,callbacks,resumeDownload}=start()
  expect(item.start).toHaveBeenCalledWith('/cache/web-temp')
  callbacks.update(item)
  expect(jobs.list()[0]).toMatchObject({name:'a_b.png',received:5,total:10})
  expect(JSON.stringify(jobs.list())).not.toContain('private')
  expect(()=>jobs.cancel('other')).toThrow()
  jobs.cancel('one')
  expect(item.cancel).toHaveBeenCalled()
  callbacks.fail(item)
  expect(jobs.list()[0].status).toBe('cancelled')
  jobs.retry('one')
  expect(resumeDownload).toHaveBeenCalledWith(item)
  callbacks.fail(item)
  expect(jobs.list()[0].detail).toContain('42')
})
it('retries the save dialog without repeating a completed download and closes failed writes',async()=>{
  const {jobs,item,callbacks,save,fs,resumeDownload}=start()
  save.mockResolvedValueOnce([])
  callbacks.finish(item)
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('cancelled'))
  fs.copyFile.mockRejectedValueOnce(Error('storage'))
  jobs.retry('one')
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('failed'))
  expect(fs.close).toHaveBeenCalledOnce()
  jobs.retry('one')
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('saved'))
  expect(fs.unlink).toHaveBeenCalledWith('/cache/web-temp')
  expect(resumeDownload).not.toHaveBeenCalled()
})
