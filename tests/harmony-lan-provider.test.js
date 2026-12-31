import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import ts from 'typescript'

const build = name => ts.transpileModule(
  readFileSync('harmony/entry/src/main/ets/pages/' + name + '.ets', 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
).outputText
const albumCode = build('Album')
const libraryCode = build('LanLibrary')

function setup() {
  const folders = { '/tree': ['child','../private','link','x.pdf'], '/tree/child': ['a.mp4'] }
  const data = Buffer.alloc(262147, 34)
  const stat = vi.fn(async path => ({
    ino: 42n, mtime: 80, size: data.length, isDirectory: () => !!folders[path],
    isFile: () => !folders[path] && !path.endsWith('link')
  }))
  const fs = {
    OpenMode: { READ_ONLY: 0, NOFOLLOW: 32 },
    stat, lstat: stat, listFile: async path => folders[path],
    open: vi.fn(async path => ({fd:path,path})), close:vi.fn(),
    read: vi.fn(async (_,dest,{offset}) => {
      const part = data.subarray(offset,offset+dest.byteLength)
      new Uint8Array(dest).set(part)
      return part.length
    })
  }
  const files = { OperationMode:{READ_MODE:1}, persistPermission:vi.fn(),
    activatePermission:vi.fn(), deactivatePermission:vi.fn(), revokePermission:vi.fn() }
  const records = new Map()
  const store = { getSync: (k,def) => records.get(k) ?? def, deleteSync:k=>records.delete(k),
    putSync:(k,v)=>records.set(k,v), getAllSync:()=>Object.fromEntries(records), flush:vi.fn() }
  const choose = vi.fn(async()=>['file:///tree'])
  const permissions = { checkAccessTokenSync:vi.fn(()=>0), requestPermissionsFromUser:vi.fn() }
  const library = ['a.jpg','b.mp4']
  const release = vi.fn(), close = vi.fn(), pixels = {release:vi.fn()}
  const getThumbnail = vi.fn(async()=>pixels)
  const getAssets = vi.fn(async({predicates})=>{
    const assets = library.map(name=>({
      uri:'file://media/Photo/'+name, displayName:name, photoType:name.endsWith('.jpg')?1:2,
      get:key=>key==='size'?data.length:1, getThumbnail
    })).filter(asset=>!predicates.key || asset[predicates.key]===predicates.value)
      .slice(predicates.offset||0,(predicates.offset||0)+(predicates.limitRows||100))
    return { getCount:()=>assets.length, getObjectByPosition:async i=>assets[i], getFirstObject:async()=>assets[0], close }
  })
  const packToData = vi.fn(async()=>new Uint8Array([255,216,255]).buffer)
  const modules = {
    '@kit.AbilityKit':{abilityAccessCtrl:{createAtManager:()=>permissions,GrantStatus:{PERMISSION_GRANTED:0}}},
    '@kit.ArkTS':{util:{generateRandomUUID:randomUUID,Base64Helper:class {
      encodeToStringSync(bytes) {return Buffer.from(bytes).toString('base64')}
    }}},
    '@kit.ArkData':{preferences:{getPreferencesSync:()=>store},dataSharePredicates:{DataSharePredicates:class {
      equalTo(key,value){this.key=key;this.value=value;return this}
      orderByDesc(){return this}
      limit(n,offset){this.limitRows=n;this.offset=offset;return this}
    }}},
    '@kit.CoreFileKit':{fileIo:fs,fileShare:files,
      fileUri:{FileUri:class {constructor(uri){this.path=new URL(uri).pathname}}},
      picker:{DocumentSelectMode:{FOLDER:1},DocumentSelectOptions:class {},DocumentViewPicker:class {select=choose}}},
    '@kit.MediaLibraryKit':{photoAccessHelper:{
      PhotoKeys:{URI:'uri',SIZE:'size',DATE_MODIFIED:'modified',PHOTO_TYPE:'photoType',DATE_ADDED:'created'},
      PhotoType:{IMAGE:1,VIDEO:2},getPhotoAccessHelper:()=>({getAssets,release})}},
    '@kit.ImageKit':{image:{createImagePacker:()=>({packToData,release:vi.fn()})}}
  }
  function load(code) {
    const exports={}
    runInNewContext(code,{exports,require:id=>modules[id]})
    return exports
  }
  const album=modules['./Album']=load(albumCode)
  const {LanLibrary}=load(libraryCode)
  const context={applicationInfo:{accessTokenId:1}}
  function start() {
    const service = new LanLibrary(context)
    return (op, args={}) => service.perform({op,offset:0,key:'',...args})
  }
  return {start,run:start(),fs,files,records,folders,choose,library,permissions,album,context,release,close,getThumbnail,pixels,packToData}
}

it('lists only immediate descendants, rejects symlinks and isolates opaque entries by root', async () => {
  const {run,fs,folders}=setup()
  const {key:root}=await run('libraryChoose',{kind:'files'})
  const other=await run('libraryChoose',{kind:'files'})
  const page=await run('libraryPage',{root})
  expect(page.items.map(row=>row.name)).toEqual(['child','x.pdf'])
  expect(JSON.stringify(page)).not.toContain('/tree')
  expect(page.items[0].folder).toBe(true)
  const sub=await run('libraryPage',{root,key:page.items[0].key})
  expect(sub.items[0]).toMatchObject({name:'a.mp4',video:true})
  const read={root,key:sub.items[0].key,bytes:262147}
  await expect(run('libraryRead',{...read,root:other.key})).rejects.toThrow()
  expect(fs.open).not.toHaveBeenCalled()
  expect(Buffer.from(await run('libraryRead',read),'base64')).toHaveLength(262144)
  expect(Buffer.from(await run('libraryRead',{...read,offset:262144}),'base64')).toHaveLength(3)
  expect(fs.open).toHaveBeenCalledWith('/tree/child/a.mp4',32)
  delete folders['/tree/child']
  await expect(run('libraryRead',read)).rejects.toThrow()
  expect(fs.open).toHaveBeenCalledTimes(2)
})

it('uses raw offsets past unreadable entries and preserves the same handle on refresh', async()=>{
  const {run,folders}=setup()
  folders['/tree']=Array.from({length:61},(_,i)=>String(i).padStart(2,'0')).concat('01link')
  const {key:root}=await run('libraryChoose',{kind:'files'})
  const page=await run('libraryPage',{root})
  expect(page.items).toHaveLength(59)
  expect(page.next).toBe(60)
  expect(await run('libraryPage',{root})).toEqual(page)
  const rest=await run('libraryPage',{root,offset:60})
  expect(rest.items).toHaveLength(2)
  expect(rest.next).toBeNull()
})

it('reopens persistent handles after restart and revokes the folder only after the final grant', async()=>{
  const {run,start,files,records}=setup()
  const {key:root}=await run('libraryChoose',{kind:'files',persistent:true})
  const other=await run('libraryChoose',{kind:'files',persistent:true})
  const resumed=start()
  expect(await resumed('libraryRestore',{root})).toBe(true)
  expect(files.activatePermission).toHaveBeenCalledWith([{uri:'file:///tree',operationMode:1}])
  await resumed('libraryPage',{root})
  await resumed('libraryRelease',{root})
  await expect(resumed('libraryPage',{root})).rejects.toThrow()
  expect(files.revokePermission).not.toHaveBeenCalled()
  await resumed('libraryRelease',{root:other.key})
  expect(records.size).toBe(0)
  expect(files.revokePermission).toHaveBeenCalledOnce()
  expect(await resumed('libraryRestore',{root})).toBe(false)
})

it('does not persist cancelled or temporary picker grants, including unsupported folder persistence',async()=>{
  const {run,records,choose,files}=setup()
  choose.mockResolvedValueOnce([])
  expect(await run('libraryChoose',{kind:'files',persistent:true})).toBe(false)
  files.persistPermission.mockRejectedValueOnce(new Error('not supported'))
  const selected=await run('libraryChoose',{kind:'files',persistent:true})
  expect(selected.persistent).toBe(false)
  expect(records.size).toBe(0)
  await run('libraryPage',{root:selected.key})
})

it('reflects added media, uses bounded JPEG thumbnails, and never prompts a revoked album from a peer',async()=>{
  const {run,start,permissions,library,fs,getThumbnail,pixels,packToData}=setup()
  const {key:root}=await run('libraryChoose',{kind:'photos',persistent:true})
  const page=await run('libraryPage',{root})
  expect(page.items[1]).toMatchObject({name:'b.mp4',video:true,thumbnail:true})
  library.push('c.jpg')
  expect((await run('libraryPage',{root})).items).toHaveLength(3)
  expect(await run('libraryThumbnail',{root,key:page.items[1].key})).toBe('/9j/')
  expect(getThumbnail).toHaveBeenCalledWith({width:384,height:384})
  expect(pixels.release).toHaveBeenCalledOnce()
  packToData.mockResolvedValueOnce(new ArrayBuffer(1048577))
  await expect(run('libraryThumbnail',{root,key:page.items[0].key})).rejects.toThrow()
  permissions.checkAccessTokenSync.mockReturnValue(-1)
  await expect(run('libraryPage',{root})).rejects.toThrow()
  await expect(run('libraryRead',{root,key:page.items[1].key,bytes:262147})).rejects.toThrow()
  expect(await start()('libraryRestore',{root})).toBe(false)
  expect(fs.open).not.toHaveBeenCalled()
  expect(permissions.requestPermissionsFromUser).not.toHaveBeenCalled()
  await expect(run('libraryChoose',{kind:'photos'})).rejects.toThrow()
  expect(permissions.requestPermissionsFromUser).toHaveBeenCalledOnce()
})

it('limits album scans by mode and releases the result cursor after each page',async()=>{
  const {album,context,library,release,close}=setup()
  library.push('c.jpg')
  const first=await album.albumPage(context,'images',0,1)
  expect(first.items.map(e=>e.name)).toEqual(['a.jpg'])
  expect(first.next).toBe(1)
  const next=await album.albumPage(context,'images',first.next,1)
  expect(next.items.map(e=>e.name)).toEqual(['c.jpg'])
  expect(next.next).toBeNull()
  const videos=await album.albumPage(context,'videos',0,5)
  expect(videos.items.map(e=>e.name)).toEqual(['b.mp4'])
  expect(release).toHaveBeenCalledTimes(3)
  expect(close).toHaveBeenCalledTimes(3)
})

it('rejects replaced or edited album files even when the byte count is unchanged',async()=>{
  const {run,fs,library}=setup()
  const {key:root}=await run('libraryChoose',{kind:'photos'})
  const page=await run('libraryPage',{root})
  const movie={root,key:page.items[1].key,bytes:262147}
  await run('libraryRead',movie)
  fs.stat.mockResolvedValueOnce({ino:42n,mtime:81,isFile:()=>true,size:movie.bytes})
  await expect(run('libraryRead',{...movie,offset:262144})).rejects.toThrow()
  library.shift()
  await expect(run('libraryRead',{root,key:page.items[0].key,bytes:262147})).rejects.toThrow()
  expect(fs.read).toHaveBeenCalledOnce()
})
