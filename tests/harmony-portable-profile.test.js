import { afterEach, expect, it, vi } from 'vitest'
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { seal, unseal } from '../harmony/profile.mjs'
import { createCommands } from '../harmony/commands.mjs'
import { readProfile, history, portableProfile, restorePrompt } from '../harmony/profileData.mjs'

const password='测试-configuration-42'
const magic=Buffer.from('ABPROFILE1')
const url='https://example.org/'
const fixture={version:2,folder:'照片',record:{
  app:{client_id:'demo-id',client_secret:'demo-secret',directory:false,redirect_uri:'http://127.0.0.1:8787/oauth/callback'},
  tokens:{access_token:'demo-access',refresh_token:'demo-refresh',expires_in:3600},expires_at:1987654321
},settings:{lan:'测试设备',mode:'images',scopes:['images'],bookmarks:[{title:'官网',url},{title:'新闻',url:url+'news',category:'阅读'}]}}
// Independent producer/consumer with the field order, AAD and tag used by ProfileFile.kt.
const derive=salt=>pbkdf2Sync(password,salt,600000,32,'sha256')
function androidFile(data) {
  const salt=randomBytes(16),iv=randomBytes(12)
  const cipher=createCipheriv('aes-256-gcm',derive(salt),iv)
  cipher.setAAD(magic)
  return 'AB1:'+Buffer.concat([magic,salt,iv,cipher.update(JSON.stringify(data),'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64')
}
function androidRead(encoded) {
  const bytes=Buffer.from(encoded.slice(4),'base64')
  expect(bytes.subarray(0,10).equals(magic)).toBe(true)
  const cipher=createDecipheriv('aes-256-gcm',derive(bytes.subarray(10,26)),bytes.subarray(26,38))
  cipher.setAAD(magic)
  cipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(38,-16)),cipher.final()]).toString('utf8'))
}
function setup() {
  const map=new Map()
  const storage={getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)}
  const native=vi.fn(async(action,args)=>{
    if(action==='credentials') {
      if(args.text) map.set('login',args.text)
      return map.get('login')||'{}'
    }
    if(action==='readProfile') return map.get('file')
    if(action==='writeProfile') map.set('file',args.text)
    return true
  })
  return {map,storage,invoke:createCommands(native,storage)}
}
afterEach(()=>vi.unstubAllGlobals())
it('imports Android bookmarks and expiry with consent, keeps the requested mode pending and omits tokens on re-export by default',async()=>{
  const {map,invoke}=setup()
  map.set('file',androidFile(fixture))
  map.set('browser.bookmarks',JSON.stringify([{url,title:'本机'}]))
  vi.stubGlobal('confirm',vi.fn().mockReturnValueOnce(false).mockReturnValue(true))
  const args={password,action:'import'}
  expect(await invoke('local_profile',args)).toEqual({done:false})
  const [prompt]=globalThis.confirm.mock.calls[0]
  for(const text of ['照片','包含登录信息','测试设备','图片','2 条书签','自动备份将暂停']) expect(prompt).toContain(text)
  expect(prompt).not.toContain('demo-')
  expect(map.has('login')).toBe(false)
  expect(map.has('lan.name')).toBe(false)
  expect(await invoke('local_profile',args)).toMatchObject({done:true,hasLogin:true,mode:'images',scopes:['images']})
  expect(map.get('backup.schedule.v1')).toBeFalsy()
  expect(prompt).toContain('所有图片')
  expect(JSON.parse(map.get('login'))).toMatchObject({appKey:'demo-id',expires:1987654321000})
  expect(JSON.parse(map.get('browser.bookmarks'))).toEqual([{url,title:'本机'},fixture.settings.bookmarks[1]])
  expect(map.get('lan.name')).toBe('测试设备')
  await invoke('local_profile',{password,action:'export',folder:'照片'})
  const data=androidRead(map.get('file'))
  expect(data.record).toEqual({...fixture.record,tokens:null,expires_at:0})
  expect(data.settings).toMatchObject({lan:'测试设备',mode:'off',scopes:['files']})
  expect(data.settings.bookmarks[1].category).toBe('阅读')
  expect(await invoke('profile_history')).toEqual([expect.stringMatching(/^\d{13}$/)])
},20000)
it('handles earlier device-code files and old Harmony history timestamps',async()=>{
  const {storage,map,invoke}=setup()
  const legacy=await seal({login:{appKey:'demo',secretKey:'key'},folder:'旧版',name:'手机'},password)
  map.set('profiles',JSON.stringify({'2026-01-01T00:00:00.000Z':legacy}))
  const [historyId]=await invoke('profile_history')
  expect(historyId).toBe(String(Date.parse('2026-01-01T00:00:00.000Z')))
  vi.stubGlobal('confirm',()=>true)
  expect(await invoke('local_profile',{password,historyId,action:'history'})).toMatchObject({done:true,folder:'旧版'})
  expect(readProfile({record:fixture.record,folder:'旧版'},true,storage).login.appKey).toBe('demo-id')
  const entries=Array.from({length:12},(_,i)=>[String(1700000000000+i),legacy])
  map.set('profiles',JSON.stringify(Object.fromEntries(entries)))
  expect(Object.keys(history(storage))).toEqual(entries.slice(-10).map(row=>row[0]))
})
it('keeps Android-compatible authenticated files usable on ArkWeb without subtle',async()=>{
  const packed=androidFile(fixture)
  const original=globalThis.crypto
  vi.stubGlobal('crypto',{getRandomValues:original.getRandomValues.bind(original)})
  expect(await unseal(packed,password)).toEqual(fixture)
  expect(androidRead(await seal(fixture,password,true))).toEqual(fixture)
},30000)
it('rejects unsafe bookmarks, unsupported login modes and oversized files before writing',async()=>{
  const {storage,map}=setup()
  expect(()=>readProfile({...fixture,settings:{...fixture.settings,bookmarks:[{url:'javascript:alert(1)'}]}},true,storage)).toThrow()
  expect(()=>readProfile({...fixture,record:{...fixture.record,app:{...fixture.record.app,directory:true}}},true,storage)).toThrow()
  expect(map.size).toBe(0)
  await expect(seal({data:'x'.repeat(262144)},password,true)).rejects.toBeTruthy()
})

it.each(['images','videos','both'])('exports the active album mode %s but never its grant or local handles', mode=>{
  const {storage,map}=setup()
  map.set('backup.schedule.v1',JSON.stringify({mode,libraryId:'private-grant',mediaId:'private-picker'}))
  const data=portableProfile({appKey:'app',secretKey:'secret'},{folder:'Photos'},storage,'Mobile')
  expect(data.settings.mode).toBe(mode)
  expect(JSON.stringify(data)).not.toContain('private-')
  const imported=readProfile(data,true,storage)
  expect(imported.mode).toBe(mode)
  expect(restorePrompt(imported)).toContain('确认并授权')
  map.clear()
  imported.apply()
  expect(map.has('backup.schedule.v1')).toBe(false)
})
