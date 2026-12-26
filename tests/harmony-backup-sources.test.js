import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

function setup() {
  const source = readFileSync('harmony/entry/src/main/ets/pages/BackupSources.ets','utf8')
  const {outputText} = ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const exports = {}, store = new Map()
  const media = vi.fn(async()=>({photoUris:['file:///camera/1.jpg','file:///camera/2.mp4']}))
  const select = vi.fn(async()=>['file:///backup'])
  const files = {'/backup':['one','two','..','link','one~sA.jpg'],'/backup/one':['A.jpg'],'/backup/two':['A.jpg']}
  const listFile = vi.fn(async root=>files[root])
  const lstat = vi.fn(async path=>({isDirectory:()=>!!files[path],isFile:()=>!files[path]&&!path.endsWith('link')}))
  const permissions = {
    OperationMode:{READ_MODE:1},persistPermission:vi.fn(),revokePermission:vi.fn(),
    activatePermission:vi.fn(),deactivatePermission:vi.fn()
  }
  const manager = {on:vi.fn(),off:vi.fn(),startBackgroundRunning:vi.fn(),stopBackgroundRunning:vi.fn(),
    BackgroundMode:{DATA_TRANSFER:1}}
  const modules = {
    '@kit.AbilityKit':{wantAgent:{OperationType:{START_ABILITY:1},WantAgentFlags:{UPDATE_PRESENT_FLAG:2},
      getWantAgent:vi.fn(async()=>({}))}},
    '@kit.ArkData':{preferences:{getPreferencesSync:()=>({
      getSync:(key,fallback)=>store.get(key)??fallback,deleteSync:key=>store.delete(key),
      putSync:(key,value)=>store.set(key,value),flush:vi.fn()
    })}},
    '@kit.ArkTS':{util:{generateRandomUUID:()=> 'opaque'}},
    '@kit.CoreFileKit':{
      fileUri:{FileUri:class {constructor(uri){this.path=new URL(uri).pathname}}},
      fileIo:{listFile,lstat},fileShare:permissions,picker:{
        DocumentSelectOptions:class {},DocumentSelectMode:{FOLDER:1},DocumentViewPicker:class {select=select}
      }
    },
    '@kit.MediaLibraryKit':{photoAccessHelper:{
      PhotoViewMIMETypes:{IMAGE_TYPE:'images',VIDEO_TYPE:'videos',IMAGE_VIDEO_TYPE:'both'},
      PhotoSelectOptions:class {},PhotoViewPicker:class {select=media}
    }},
    '@kit.BasicServicesKit':{deviceInfo:{sdkApiVersion:19}},
    '@kit.BackgroundTasksKit':{backgroundTaskManager:manager}
  }
  runInNewContext(outputText,{exports,require:name=>modules[name]})
  const create = ()=>new exports.BackupSources({abilityInfo:{bundleName:'test',name:'EntryAbility'}})
  return {sources:create(),create,store,media,select,listFile,lstat,files,permissions,manager}
}

it('reuses stable directory names and relists only modified subdirectories while checking all files',async()=>{
  const {sources,listFile,lstat,files}=setup()
  let version=1
  lstat.mockImplementation(async p=>({ino:1n,ctimeNs:7n,mtimeNs:BigInt(p==='/backup/one'?version:1),
    isDirectory:()=>!!files[p], isFile:()=>!files[p]&&!p.endsWith('link')}))
  await sources.folder()
  await sources.scan(true,false)
  expect(listFile).toHaveBeenCalledTimes(3)
  listFile.mockClear()
  lstat.mockClear()
  await sources.scan(true,false)
  expect(listFile).not.toHaveBeenCalled()
  expect(lstat).toHaveBeenCalledWith('/backup/one/A.jpg')
  version++
  files['/backup/one']=['B.jpg']
  const next=await sources.scan(true,false)
  expect(next.some(item=>item.name==='one~sB.jpg')).toBe(true)
  expect(listFile.mock.calls).toEqual([['/backup/one']])
  await sources.forget()
  await sources.folder()
  await sources.scan(true,false)
  expect(listFile).toHaveBeenCalledTimes(4)
})

it('walks nested folders without following symlinks and escapes ambiguous flat names',async()=>{
  const {sources,select,listFile} = setup()
  const {items} = await sources.pick('folder',false)
  expect(items.map(f=>f.name).sort()).toEqual(['one~sA.jpg','one~~sA.jpg','two~sA.jpg'])
  expect(listFile).toHaveBeenCalledTimes(3)
  expect(sources.source(items.find(f=>f.name==='one~sA.jpg').index)).toBe('/backup/one/A.jpg')
  select.mockResolvedValueOnce([])
  expect((await sources.pick('folder',false)).cancelled).toBe(true)
  expect(sources.source(items[0].index)).toBeTruthy()
  await sources.pick('images',false)
  expect(()=>sources.source(items[0].index)).toThrow()
})

it('uses picker-scoped image and video grants and reactivates only a matching stored folder',async()=>{
  const {sources,media,create,permissions} = setup()
  await sources.pick('images',false)
  expect(media).toHaveBeenLastCalledWith(expect.objectContaining({MIMEType:'images'}))
  const folder = await sources.folder(), gallery = await sources.mediaPicker()
  expect(permissions.persistPermission).toHaveBeenCalledWith([{uri:'file:///backup',operationMode:1}])
  const next = create()
  expect(await next.restore('missing')).toBe('')
  expect(await next.restore(folder.id)).toBe('backup')
  expect(next.restoreMedia(gallery.id)).toBe('2')
  const items = await next.scan(true,true)
  expect(items).toHaveLength(5)
  expect(items.every(item=>item.index<0)).toBe(true)
  expect(JSON.stringify(items)).not.toContain('file://')
  await next.forget()
  expect(permissions.revokePermission).toHaveBeenCalledWith([{uri:'file:///backup',operationMode:1}])
  expect(()=>next.source(items[0].index)).toThrow()
  await next.forgetMedia()
  expect(create().restoreMedia(gallery.id)).toBe('')
})

it('retains read access for this session when persistent grants are unavailable',async()=>{
  const {sources,permissions} = setup()
  permissions.persistPermission.mockRejectedValueOnce(Error('unsupported'))
  expect(await sources.folder()).toEqual({name:'backup',id:''})
  expect(await sources.scan(true,false)).toHaveLength(3)
})

it('bounds native upload checkpoints and reacts to the system cancelling active transfers',async()=>{
  const {sources,manager} = setup()
  await expect(sources.checkpoint('uri','bad')).rejects.toThrow()
  for (let n=0;n<33;n++) await sources.checkpoint(n.toString().padStart(64,'0'),'job')
  expect(await sources.checkpoint('0'.repeat(64))).toBe('')
  expect(await sources.checkpoint('0'.repeat(62)+'32')).toBe('job')
  await sources.begin()
  expect(sources.active()).toBe(true)
  manager.on.mock.calls[0][1]()
  expect(sources.active()).toBe(false)
  await sources.end()
  expect(manager.stopBackgroundRunning).not.toHaveBeenCalled()
  await sources.begin()
  await sources.end()
  expect(manager.stopBackgroundRunning).toHaveBeenCalledOnce()
})
