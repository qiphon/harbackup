import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import ts from 'typescript'

const root = 'harmony/entry/src/main/'
const compile = path => ts.transpileModule(readFileSync(root+'ets/'+path+'.ets','utf8'), {
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText
const native = compile('pages/BackupWork')
const extension = compile('BackupExtension')
const entry = compile('entryability/EntryAbility')
const text = JSON.stringify({folder:'家庭/照片',libraryId:'private-media-grant',mode:'both'})

function setup(){
  let serial=0, enabled=false, registered
  const files=new Map(), locks=new Set()
  const fs={
    OpenMode:{READ_WRITE:1,CREATE:2,WRITE_ONLY:4,TRUNC:8},
    readTextSync:path=>files.get(path)??'',
    openSync(path,mode){
      if(mode&8) files.set(path,'')
      return {fd:path,tryLock(exclusive){
        if(!exclusive||locks.has(path)) throw Error('busy')
        locks.add(path)
        this.owns=true
      }}
    },
    writeSync(path,bytes){
      files.set(path,Buffer.from(bytes).toString())
      return bytes.byteLength
    },
    renameSync(from,to){files.set(to,files.get(from));files.delete(from)},
    closeSync(file){if(file.owns)locks.delete(file.fd)},
    unlinkSync:path=>files.delete(path)
  }
  const workScheduler={
    NetworkType:{NETWORK_TYPE_WIFI:2,NETWORK_TYPE_ANY:0},
    getWorkStatus:vi.fn(async()=>registered),
    startWork:vi.fn(job=>{registered=job}),
    stopWork:vi.fn((job,remove)=>{if(remove)registered=undefined})
  }
  const runBackup=vi.fn(async()=>({message:'已完成',lastCheck:Date.now(),pending:0}))
  const manager={
    isNotificationEnabledSync:()=>enabled,
    requestEnableNotification:vi.fn(async()=>{enabled=true}),
    publish:vi.fn(async()=>{}),cancel:vi.fn(async()=>{}),
    ContentType:{NOTIFICATION_CONTENT_BASIC_TEXT:0}
  }
  const context={filesDir:'/sandbox',applicationInfo:{name:'com.qiphon.autobackup'}}
  const modules={
    '@kit.BackgroundTasksKit':{workScheduler,WorkSchedulerExtensionAbility:class {}},
    '@kit.CoreFileKit':{fileIo:fs},
    '@kit.ArkTS':{util:{generateRandomUUID:()=>String(++serial),
      TextEncoder:class {encodeInto(text){return new TextEncoder().encode(text)}}}},
    '@kit.NotificationKit':{notificationManager:manager},
    '@kit.AbilityKit':{UIAbility:class {},wantAgent:{getWantAgent:async a=>a,OperationType:{},WantAgentFlags:{}}},
    '@kit.ArkUI':{},
    './pages/BackgroundRunner':{runBackup}
  }
  function load(code){
    const exports={}
    runInNewContext(code,{exports,require:name=>modules[name],Date})
    return exports
  }
  const api=load(native)
  modules['./pages/BackupWork']=modules['../pages/BackupWork']=api
  const extensionInstance=new (load(extension).default)()
  const entryInstance=new (load(entry).default)()
  entryInstance.context=extensionInstance.context=context
  const create=()=>new api.BackupWork(context)
  return {manager,runBackup,create,work:create(),worker:extensionInstance,entry:entryInstance,
    workScheduler,job:()=>registered,locks,files}
}
afterEach(()=>vi.useRealTimers())

it('registers a persistent Wi-Fi-only hourly system work without disclosing sources, and cancels old plans',async()=>{
  const {work,workScheduler,job,worker,runBackup}=setup()
  const manifest=JSON.parse(readFileSync(root+'module.json5','utf8'))
  expect(await work.schedule(text,false)).toBe(true)
  const first=job()
  expect(first).toMatchObject({isPersisted:true,isRepeat:true,repeatCycleTime:3600000,networkType:2})
  expect(manifest.module.extensionAbilities).toContainEqual(expect.objectContaining({
    name:first.abilityName,type:'workScheduler',srcEntry:'./ets/BackupExtension.ets',exported:false
  }))
  expect(JSON.stringify(first)).not.toMatch(/家庭|private-media-grant/)
  await work.schedule(JSON.stringify({...JSON.parse(text),lastCheck:10}),false)
  expect(workScheduler.startWork).toHaveBeenCalledOnce()
  await work.schedule(text,true)
  expect(job().networkType).toBe(0)
  expect(workScheduler.stopWork).toHaveBeenCalledWith(first,true)
  worker.onWorkStart(first)
  expect(runBackup).not.toHaveBeenCalled()
  const second=job()
  await work.schedule('',false)
  expect(job()).toBeUndefined()
  worker.onWorkStart(second)
  expect(runBackup).not.toHaveBeenCalled()
})

it('serializes foreground and extension scans and leaves the periodic work registered after the window',async()=>{
  const {work,worker,runBackup,job,create,workScheduler,locks}=setup()
  await work.schedule(text,false)
  expect(work.enter()).toBe(true)
  worker.onWorkStart(job())
  expect(runBackup).not.toHaveBeenCalled()
  await work.leave()
  const hold=Promise.withResolvers()
  runBackup.mockReturnValueOnce(hold.promise)
  worker.onWorkStart(job())
  const resumed=create()
  expect(resumed.enter()).toBe(false)
  expect(resumed.status().running).toBe(true)
  expect(runBackup).toHaveBeenCalledWith(expect.anything(),text,false,expect.any(Function),expect.any(Function))
  hold.resolve({message:'完成 3 项',lastCheck:1234,lastUpload:1233,pending:0})
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(workScheduler.stopWork).toHaveBeenLastCalledWith(job(),false)
  expect(resumed.status()).toMatchObject({running:false,message:'完成 3 项',lastCheck:1234,lastUpload:1233,pending:0})
  expect(resumed.enter()).toBe(true)
  await resumed.leave()
})

it.each(['stop','deadline','system','retarget'])('stops the extension safely on %s and releases the lock',async cause=>{
  vi.useFakeTimers()
  const {job,work,worker,runBackup,locks}=setup()
  await work.schedule(text,false)
  const hold=Promise.withResolvers()
  runBackup.mockReturnValueOnce(hold.promise)
  worker.onWorkStart(job())
  const active=runBackup.mock.lastCall[3]
  expect(active()).toBe(true)
  if(cause==='stop') work.stopOnce()
  if(cause==='system') worker.onWorkStop(job())
  if(cause==='deadline') vi.advanceTimersByTime(106000)
  if(cause==='retarget') await work.schedule(JSON.stringify({id:'new',folder:'新目录'}),false)
  expect(active()).toBe(false)
  hold.resolve({message:'late',lastCheck:Date.now()})
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(work.status().message).not.toContain('late')
  expect(work.status()).toMatchObject({resumeAfter:0,lastCheck:0})
  expect(job()).toBeTruthy()
  worker.onWorkStart(job())
  expect(runBackup.mock.lastCall[3]()).toBe(true)
  await vi.waitFor(()=>expect(locks.size).toBe(0))
})

it.each(['manual','expired','scope'])('honours a notification stop across cold starts until %s',async cause=>{
  vi.useFakeTimers()
  const {job,work,create,worker,runBackup,locks,entry,manager}=setup()
  await work.schedule(text,false)
  await work.enableNotifications()
  const hold=Promise.withResolvers()
  runBackup.mockReturnValueOnce(hold.promise)
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(manager.publish).toHaveBeenCalledOnce())
  const action=manager.publish.mock.lastCall[0].actionButtons[0].wantAgent.wants[0]
  entry.onCreate(action)
  const now=Date.now()
  expect(runBackup.mock.lastCall[3]()).toBe(false)
  hold.resolve({message:'late',lastCheck:now,lastUpload:now-10,pending:4})
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  const resumed=create()
  expect(resumed.status()).toMatchObject({resumeAfter:now+3600000,lastCheck:0,lastUpload:now-10,pending:4})
  expect(resumed.enter()).toBe(false)
  await resumed.schedule(JSON.stringify({...JSON.parse(text),lastCheck:100}),false)
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(runBackup).toHaveBeenCalledOnce()
  if (cause==='expired') vi.advanceTimersByTime(3600000)
  if (cause==='scope') await resumed.schedule(JSON.stringify({folder:'新目录',id:'other'}),false)
  expect(resumed.enter('',cause==='manual')).toBe(true)
  await resumed.leave()
  expect(create().status().resumeAfter).toBe(0)
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(runBackup).toHaveBeenCalledTimes(2)
})

it('preserves last successful timestamps and pending work when a later job cannot start',async()=>{
  const {job,work,worker,runBackup,locks}=setup()
  await work.schedule(text,false)
  runBackup.mockResolvedValueOnce({message:'有待重试项目',lastCheck:250,lastUpload:234,pending:5})
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  runBackup.mockResolvedValueOnce({message:'请打开应用检查百度网盘授权。'})
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(work.status()).toMatchObject({lastCheck:250,lastUpload:234,pending:5,message:'请打开应用检查百度网盘授权。'})
  runBackup.mockRejectedValueOnce(Error('offline'))
  worker.onWorkStart(job())
  await vi.waitFor(()=>expect(locks.size).toBe(0))
  expect(work.status()).toMatchObject({lastCheck:250,lastUpload:234,pending:5,message:expect.stringContaining('中断')})
})

it('notifications expose only counts and a stop action scoped to the current scan',async()=>{
  const {work,manager,entry}=setup()
  expect(await work.enableNotifications()).toBe(true)
  expect(work.enter()).toBe(true)
  work.progress(3,7)
  await vi.waitFor(()=>expect(manager.publish).toHaveBeenCalledOnce())
  const message=manager.publish.mock.lastCall[0]
  expect(message.content.normal.text).toContain('3 / 7')
  expect(message.distributedOption.isDistributed).toBe(false)
  const action=message.actionButtons[0].wantAgent.wants[0]
  entry.onCreate({parameters:{backupStop:'foreign'}})
  expect(work.active()).toBe(true)
  entry.onNewWant(action)
  expect(work.active()).toBe(false)
  await work.leave()
  expect(manager.cancel).toHaveBeenCalledWith(message.id)
  expect(work.enter()).toBe(true)
  entry.onNewWant(action)
  expect(work.active()).toBe(true)
  await work.leave()
})

it('keeps foreground work usable after the OS refuses a schedule or notification permission',async()=>{
  const {work,manager,workScheduler}=setup()
  workScheduler.startWork.mockImplementationOnce(()=>{throw Error('quota')})
  expect(await work.schedule(text,false)).toBe(false)
  manager.requestEnableNotification.mockRejectedValueOnce(Error('denied'))
  expect(await work.enableNotifications()).toBe(false)
  expect(work.enter()).toBe(true)
  expect(work.progress(1,2)).toBe(true)
  await work.leave()
  expect(manager.publish).not.toHaveBeenCalled()
})
