import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

// Exercise the actual ArkTS download state machine with a simulated ArkWeb delegate.
function start(existing=[],folder) {
  const path='harmony/entry/src/main/ets/pages/Downloads.ets'
  const {outputText}=ts.transpileModule(readFileSync(path,'utf8'),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const callbacks={}, exports={}
  const save=vi.fn().mockResolvedValue(['file://saved'])
  const fs={listFile:async()=>existing,open:vi.fn(async()=>({fd:4})),copyFile:vi.fn(),close:vi.fn(),unlink:vi.fn(async()=>{}),
    OpenMode:{WRITE_ONLY:1,TRUNC:2}}
  const resumeDownload=vi.fn()
  let serial=0
  const toast=vi.fn()
  const modules={
    '@kit.ArkUI':{promptAction:{showToast:toast}},
    '@kit.ArkTS':{util:{generateRandomUUID:()=> serial++ ? 'temp'+serial : 'temp'}},
    '@kit.ArkWeb':{webview:{
      WebDownloadDelegate:class {
        onBeforeDownload(fn){callbacks.start=fn}
        onDownloadUpdated(fn){callbacks.update=fn}
        onDownloadFailed(fn){callbacks.fail=fn}
        onDownloadFinish(fn){callbacks.finish=fn}
      },
      WebDownloadManager:{resumeDownload,setDownloadDelegate:vi.fn()}
    }},
    '@kit.CoreFileKit':{fileIo:fs,picker:{
      DocumentSaveOptions:class {},DocumentViewPicker:class {save=save}
    }}
  }
  runInNewContext(outputText,{Date,exports,require:name=>modules[name]})
  const jobs=new exports.Downloads({cacheDir:'/cache'},folder)
  const item={getGuid:()=> 'one',getSuggestedFileName:()=> 'a/b.png',getReceivedBytes:()=>5,
    getTotalBytes:()=>10,getLastErrorCode:()=>42,start:vi.fn(),cancel:vi.fn(),
    getUrl:()=> 'https://example.org/?private'}
  callbacks.start(item)
  return {jobs,item,callbacks,save,fs,resumeDownload,toast}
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

it('cleans only abandoned browser cache entries and expires deferred saves, keeping active jobs',async()=>{
  const name='web-04c49893-a04d-4d58-8d86-516676bf129c'
  const {jobs,item,callbacks,save,fs}=start([name,name+'.crdownload','web-settings','unrelated'])
  const other={...item,getGuid:()=> 'two'}
  callbacks.start(other)
  save.mockResolvedValueOnce([])
  callbacks.finish(item)
  await vi.waitFor(()=>expect(jobs.list()[1].status).toBe('cancelled'))
  expect(fs.unlink.mock.calls).toEqual([['/cache/'+name],['/cache/'+name+'.crdownload']])
  const now=vi.spyOn(Date,'now').mockReturnValue(Date.now()+86400001)
  try {
    expect(jobs.list().map(j=>j.status)).toEqual(['downloading','expired'])
    expect(()=>jobs.retry('one')).toThrow()
    expect(fs.unlink).toHaveBeenCalledWith('/cache/web-temp')
    expect(fs.unlink).not.toHaveBeenCalledWith('/cache/web-temp2')
  } finally { now.mockRestore() }
})

it('serializes picker dialogs, caps deferred bytes and keeps only recent lightweight history',async()=>{
  let finish
  const {jobs,item,callbacks,save,fs}=start()
  save.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  callbacks.finish(item)
  const second={...item,getGuid:()=> '2',getReceivedBytes:()=>513*1024*1024}
  callbacks.start(second)
  callbacks.finish(second)
  await vi.waitFor(()=>expect(save).toHaveBeenCalledOnce())
  save.mockResolvedValueOnce([])
  finish(['file://saved'])
  await vi.waitFor(()=>expect(jobs.list().map(j=>j.status)).toEqual(['expired','saved']))
  expect(fs.unlink).toHaveBeenCalledWith('/cache/web-temp2')
  for(let i=3;i<=56;i++) {
    const next={...item,getGuid:()=>String(i)}
    callbacks.start(next)
    callbacks.finish(next)
  }
  await vi.waitFor(()=>expect(jobs.list()).toHaveLength(48))
  expect(jobs.list().every(j=>j.status==='saved')).toBe(true)
  expect(jobs.list().map(j=>j.id)).not.toContain('one')
})

it('retains a bounded set of saved torrent seeds separately from ordinary history',async()=>{
  const {jobs,item,callbacks,fs}=start()
  for(let i=0;i<9;i++) {
    const next={...item,getGuid:()=>String(i),getSuggestedFileName:()=>i+'.torrent'}
    callbacks.start(next)
    callbacks.finish(next)
  }
  await vi.waitFor(()=>expect(jobs.list().filter(j=>j.status==='saved')).toHaveLength(8))
  expect(()=>jobs.seed('0')).toThrow()
  expect(jobs.seed('8')).toBe('/cache/web-temp10')
  expect(fs.unlink).toHaveBeenCalledWith('/cache/web-temp2')
})

it('shows the active download on the floating menu without inventing a percentage for unknown sizes',async()=>{
  const {jobs,item,callbacks}=start()
  callbacks.update({...item,getTotalBytes:()=>-1})
  expect(jobs.activity()).toEqual({badge:'下载',detail:'a_b.png · 5 B'})
  callbacks.update(item)
  expect(jobs.activity()).toEqual({badge:'50%',detail:'a_b.png · 5 B / 10 B'})
  callbacks.finish(item)
  expect(jobs.activity().badge).toBe('保存')
  await vi.waitFor(()=>expect(jobs.activity()).toEqual({badge:'',detail:''}))
})

it('toasts only once per start or network retry, never for updates or a save retry',async()=>{
  const {jobs,item,callbacks,save,toast}=start()
  callbacks.start(item)
  callbacks.update(item)
  expect(toast).toHaveBeenCalledExactlyOnceWith({message:'下载中',duration:2000})
  callbacks.fail(item)
  jobs.retry('one')
  save.mockResolvedValueOnce([])
  callbacks.finish(item)
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('cancelled'))
  jobs.retry('one')
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('saved'))
  expect(toast).toHaveBeenCalledTimes(2)
})

it.each([true,false])('uses a granted directory when available (%s), otherwise keeps the save dialog', async available=>{
  const destination={save:vi.fn(async()=>{
    if (!available) throw Error('revoked')
    return 'a_b (1).png'
  })}
  const {jobs,item,callbacks,save}=start([],destination)
  callbacks.finish(item)
  await vi.waitFor(()=>expect(jobs.list()[0].status).toBe('saved'))
  expect(save).toHaveBeenCalledTimes(available?0:1)
  expect(jobs.list()[0].name).toBe(available?'a_b (1).png':'a_b.png')
})

function downloadFolder(){
  const exports={}, settings=new Map()
  const select=vi.fn(async()=>[]), save=vi.fn(async()=>['file:///downloads'])
  const fs={OpenMode:{},open:vi.fn(async()=>({fd:9})),close:vi.fn(),copyFile:vi.fn(),moveFile:vi.fn(),unlink:vi.fn(async()=>{})}
  const modules={
    '@kit.ArkTS':{util:{generateRandomUUID:()=> 'tmp'}},
    '@kit.ArkData':{preferences:{getPreferencesSync:()=>({
      getSync:(key,def)=>settings.get(key)??def,putSync:(k,v)=>settings.set(k,v),
      deleteSync:k=>settings.delete(k),flush:vi.fn()
    })}},
    '@kit.CoreFileKit':{fileIo:fs,fileUri:{FileUri:class{constructor(uri){this.path=new URL(uri).pathname}}},
      picker:{DocumentSelectOptions:class{},DocumentSaveOptions:class{},DocumentPickerMode:{DOWNLOAD:1},
        DocumentViewPicker:class{select=select;save=save}}}
  }
  const {outputText}=ts.transpileModule(readFileSync('harmony/entry/src/main/ets/pages/DownloadFolder.ets','utf8'),{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  runInNewContext(outputText,{exports,require:name=>modules[name]})
  return {folder:new exports.DownloadFolder({}),select,save,fs}
}

it('requires picker consent, publishes without clobbering an existing file, and supports disabling automatic saves',async()=>{
  const {folder,select,save,fs}=downloadFolder()
  expect(await folder.save('/file','x')).toBe('')
  expect(fs.open).not.toHaveBeenCalled()
  expect(await folder.configure('choose')).toBe(true)
  expect(save).toHaveBeenCalledWith({pickerMode:1})
  await folder.open()
  expect(select).toHaveBeenCalledWith({defaultFilePathUri:'file:///downloads',maxSelectNumber:1})
  fs.moveFile.mockRejectedValueOnce({code:13900015})
  expect(await folder.save('/file','../%2f你好.mp4')).toBe('__2f你好 (1).mp4')
  expect(fs.moveFile).toHaveBeenLastCalledWith('/downloads/.tmp.part','/downloads/__2f你好 (1).mp4',1)
  expect(fs.unlink).not.toHaveBeenCalled()
  expect(await folder.configure('clear')).toBe(false)
  expect(await folder.save('/file','x')).toBe('')
  expect(fs.open).toHaveBeenCalledOnce()
})

it('removes unpublished partial copies on a failed write',async()=>{
  const {folder,fs}=downloadFolder()
  await folder.configure('choose')
  fs.copyFile.mockRejectedValueOnce(Error('full'))
  await expect(folder.save('/file','doc.pdf')).rejects.toThrow()
  expect(fs.moveFile).not.toHaveBeenCalled()
  expect(fs.close).toHaveBeenCalledOnce()
  expect(fs.unlink).toHaveBeenCalledWith('/downloads/.tmp.part')
})
