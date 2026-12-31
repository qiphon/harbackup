import { it,vi,expect,afterEach } from 'vitest'
import { createScheduler } from '../harmony/scheduler.mjs'

function setup() {
  vi.useFakeTimers()
  const map=new Map()
  const storage={getItem:key=>map.get(key),setItem:(key,v)=>map.set(key,v)}
  let wifi=false
  const native=vi.fn(async action=>{
    if(action==='autoFolder')return 'DCIM'
    if(action==='wifi')return wifi
    if(action==='scanFolder')return ['saved','new','new'].map((name,i)=>({name,index:-i-1}))
  })
  const invoke=vi.fn(async (action,args,guard)=>{
    if(action==='list_file_backups')return {has_more:!args.offset,versions:args.offset?['saved.v1']:[]}
    if(action==='upload_backup_file'){
      await guard()
      const key=args.name+'.v1'
      if(args.versions.has(key)) return null
      args.versions.add(key)
      return key
    }
  })
  const scheduler=createScheduler(native,storage,invoke)
  const run=(mode,folder='Backup')=>scheduler.configure({mode,folder})
  return {native,invoke,run,setWifi:value=>{wifi=value},scheduler}
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals()})
it('defaults to Wi-Fi, deduplicates all pages and rechecks hourly only in foreground',async()=>{
  const {invoke,run,setWifi}=setup()
  expect(await run('pickFolder')).toMatchObject({allowMobile:false,message:'等待 Wi-Fi 连接'})
  expect(invoke).not.toHaveBeenCalled()
  setWifi(true)
  vi.advanceTimersByTime(60000)
  expect((await run()).message).toContain('上传 1 · 跳过 2 · 失败 0')
  expect(invoke).toHaveBeenCalledWith('upload_backup_file',{index:-2,name:'new',folder:'Backup',versions:expect.any(Set)},expect.any(Function))
  invoke.mockClear()
  await run()
  vi.advanceTimersByTime(3600000)
  vi.stubGlobal('document',{hidden:true})
  await run()
  expect(invoke).not.toHaveBeenCalled()
  vi.stubGlobal('document',{hidden:false})
  await run()
  expect(invoke).toHaveBeenCalledTimes(5)
})
it('allows explicit mobile opt-in, stops on account or destination change',async()=>{
  const {run,scheduler}=setup()
  await run('allowMobile')
  expect((await run('pickFolder')).lastUpload).toBeTruthy()
  expect((await run('wifiOnly')).message).toBe('等待 Wi-Fi 连接')
  expect((await run(undefined,'Other')).treeName).toBeUndefined()
  await run('pickFolder')
  scheduler.stop()
  expect((await run()).treeName).toBeUndefined()
})
it('checks network and revocation before uploading additional blocks',async()=>{
  const {invoke,run,setWifi}=setup()
  setWifi(true)
  await run('pickFolder')
  const guard=invoke.mock.calls.at(-1)[2]
  setWifi(false)
  await expect(guard()).rejects.toBe('wifi')
  await run('removeFolder')
  setWifi(true)
  await expect(guard()).rejects.toBe('paused')
})

function multiSetup() {
  vi.useFakeTimers()
  const data = new Map()
  const storage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)}
  const available = {wifi:true,backupBegin:true,backupActive:true,autoFolder:{name:'DCIM',id:'folder'},
    autoMedia:{name:'3',id:'photos'},restoreFolder:'DCIM',restoreMedia:'3',
    scanFolder:[{index:-1,name:'new.jpg'}]}
  const native = vi.fn(async key => available[key])
  const invoke = vi.fn(async (key,_,guard) => {
    if (key === 'list_file_backups') return {names:[],has_more:false}
    await guard()
  })
  const sync = vi.fn(async (entries,guard)=>{
    await guard()
    return {uploaded:1,skipped:2,failed:3}
  })
  const create = () => {
    const scheduler = createScheduler(native,storage,invoke,sync)
    return (mode,folder='Backup')=>scheduler.configure({mode,folder})
  }
  return {create,run:create(),data,available,native,invoke,sync}
}

it('restores an authorized gallery and folder independently and respects last completion time',async()=>{
  const {create,run,native,sync,data} = multiSetup()
  expect((await run('pickFolder')).treeName).toBe('DCIM')
  expect(await run('pickMedia')).toMatchObject({treeName:'DCIM',mediaCount:3})
  expect(native).toHaveBeenCalledWith('scanFolder',{includeFolder:true,includeMedia:true})
  expect(JSON.stringify([...data])).not.toMatch(/DCIM|new.jpg/)
  const restarted = create()
  sync.mockClear()
  expect(await restarted()).toMatchObject({treeName:'DCIM',mediaCount:3})
  expect(native).toHaveBeenCalledWith('restoreFolder',{id:'folder'})
  expect(native).toHaveBeenCalledWith('restoreMedia',{id:'photos'})
  expect(sync).not.toHaveBeenCalled()
  vi.advanceTimersByTime(3600000)
  expect((await restarted()).message).toContain('上传 2 · 跳过 2 · 失败 3')
  await restarted('removeFolder')
  expect(native).toHaveBeenCalledWith('scanFolder',{includeFolder:false,includeMedia:true})
  expect((await create()()).mediaCount).toBe(3)
  await restarted('removeMedia')
  expect((await create()()).mediaCount).toBeUndefined()
})

it('falls back to foreground after the system cancels a background transfer',async()=>{
  const {run,native,available,invoke,sync} = multiSetup()
  available.backupActive=false
  sync.mockImplementationOnce(async (_,guard)=>{
    vi.stubGlobal('document',{hidden:true})
    await guard()
  })
  expect((await run('pickFolder')).message).toContain('回到前台')
  expect(native).toHaveBeenCalledWith('backupEnd')
  expect(invoke).not.toHaveBeenCalled()
  vi.stubGlobal('document',{hidden:false})
  await run()
  expect(sync).toHaveBeenCalledTimes(2)
})

it('continues a permitted in-progress transfer only while the network policy permits it',async()=>{
  const {run,native,available,invoke,sync} = multiSetup()
  sync.mockImplementationOnce(async (_,guard)=>{
    vi.stubGlobal('document',{hidden:true})
    await guard()
    available.wifi=false
    await guard()
  })
  expect((await run('pickMedia')).message).toBe('等待 Wi-Fi 连接')
  expect(native).toHaveBeenCalledWith('backupActive')
  expect(native).toHaveBeenCalledWith('backupEnd')
  expect(invoke).not.toHaveBeenCalled()
})

it('rejects revoked grants, cancelled pickers and destination changes without scanning old sources',async()=>{
  const {run,native,create,available,sync} = multiSetup()
  await run('pickMedia')
  available.autoMedia = {name:'',id:''}
  expect((await run('pickMedia')).mediaCount).toBe(3)
  available.restoreMedia = ''
  sync.mockClear()
  const restart=create()
  const status=await restart()
  expect(status.message).toContain('授权已失效')
  expect(status.warning).toBe(status.message)
  expect(sync).not.toHaveBeenCalled()
  expect((await restart('pickFolder')).warning).toBeUndefined()
  await run('pickFolder')
  sync.mockClear()
  await create()(undefined,'new')
  expect(sync).not.toHaveBeenCalled()
  expect(native).toHaveBeenCalledWith('forgetMedia',undefined)
})

it.each(['Folder','Media'])('keeps the independent source when the %s grant is revoked on restart',async missing=>{
  const {run,create,native,available,sync,data} = multiSetup()
  await run('pickFolder')
  await run('pickMedia')
  vi.advanceTimersByTime(3600000)
  available['restore'+missing]=''
  const restart=create()
  sync.mockClear()
  const restored=await restart()
  expect(restored.warning).toContain('授权已失效')
  expect(restored.treeName).toBe(missing==='Media' ? 'DCIM' : undefined)
  expect(restored.mediaCount).toBe(missing==='Folder' ? 3 : undefined)
  expect(native).toHaveBeenCalledWith('forget'+missing,undefined)
  expect(native).not.toHaveBeenCalledWith(missing==='Media'?'forgetFolder':'forgetMedia',undefined)
  expect(native).toHaveBeenLastCalledWith('backupEnd')
  expect(native).toHaveBeenCalledWith('scanFolder',{includeFolder:missing==='Media',includeMedia:missing==='Folder'})
  expect(sync).toHaveBeenCalledOnce()
  expect(JSON.parse(data.get('backup.schedule.v1'))).not.toHaveProperty(missing==='Media'?'mediaId':'id')
  const other=missing==='Media'?'Folder':'Media'
  expect((await restart('remove'+other)).warning).toBe(restored.warning)
  expect((await restart('pick'+missing)).warning).toBeUndefined()
})

it('allows disabling a source during its first scan without starting duplicate workers',async()=>{
  const {native,invoke,scheduler,setWifi}=setup()
  setWifi(true)
  const {promise,resolve}=Promise.withResolvers()
  const original=native.getMockImplementation()
  native.mockImplementation((action,args)=>action==='scanFolder'?promise:original(action,args))
  const configure=mode=>scheduler.configure({mode,folder:'Backup',defer:true})
  expect(await configure('pickFolder')).toMatchObject({treeName:'DCIM',running:true})
  await vi.waitFor(()=>expect(native).toHaveBeenCalledWith('scanFolder',expect.anything()))
  await configure()
  await configure('check')
  expect(native.mock.calls.filter(([key])=>key==='scanFolder')).toHaveLength(1)
  await configure('removeFolder')
  resolve([{index:-1,name:'private.jpg'}])
  await vi.waitFor(async()=>expect((await configure()).running).toBe(false))
  expect((await configure()).treeName).toBeUndefined()
  expect(invoke).not.toHaveBeenCalled()
})

it('keeps secondary successes when primary listing fails and bounds retries before the hourly scan',async()=>{
  const {run,invoke,sync}=multiSetup()
  invoke.mockRejectedValue('failed to list')
  sync.mockResolvedValue({uploaded:2,skipped:0,failed:0})
  const result=await run('pickMedia')
  expect(result.message).toContain('上传 2 · 跳过 0 · 失败 1')
  expect(result.message).toContain('无法核对主盘')
  expect(result.lastUpload).toBeTruthy()
  expect(invoke).toHaveBeenCalledOnce()
  for (const wait of [60000,120000,3600000]) {
    const checks=invoke.mock.calls.length
    vi.advanceTimersByTime(wait-1)
    await run()
    expect(invoke).toHaveBeenCalledTimes(checks)
    vi.advanceTimersByTime(1)
    await run()
    expect(invoke).toHaveBeenCalledTimes(checks+1)
  }
  await run('check')
  expect(invoke).toHaveBeenCalledTimes(5)
  expect(invoke.mock.calls.every(([command])=>command==='list_file_backups')).toBe(true)
  expect(sync).toHaveBeenCalledTimes(5)
})

it('retains grants only for an explicit destination change and rescans the new directory',async()=>{
  const {run,create,invoke,native,data}=multiSetup()
  await run('pickFolder')
  await run('pickMedia')
  invoke.mockClear()
  const folder='Backup/mobile/相册'
  expect(await run('destination',folder)).toMatchObject({treeName:'DCIM',mediaCount:3})
  expect(invoke).toHaveBeenCalledWith('list_file_backups',{folder,offset:0,forUpload:true},expect.any(Function))
  expect(invoke).toHaveBeenCalledWith('upload_backup_file',expect.objectContaining({folder}),expect.any(Function))
  expect(native.mock.calls.some(([action])=>action.startsWith('forget'))).toBe(false)
  expect(JSON.parse(data.get('backup.schedule.v1'))).toMatchObject({folder,id:'folder',mediaId:'photos'})
  expect(await create()(undefined,folder)).toMatchObject({treeName:'DCIM',mediaCount:3})
})

it('stops a single scan without clearing the schedule or triggering another scan immediately',async()=>{
  const {native,invoke,scheduler,setWifi}=setup()
  setWifi(true)
  const wait=Promise.withResolvers()
  const original=native.getMockImplementation()
  native.mockImplementation((action,args)=>action==='scanFolder'?wait.promise:original(action,args))
  const configure=mode=>scheduler.configure({mode,folder:'Backup',defer:true})
  await configure('pickFolder')
  await vi.waitFor(()=>expect(native).toHaveBeenCalledWith('scanFolder',expect.anything()))
  expect((await configure('stopOnce')).message).toContain('已停止本次自动备份')
  wait.resolve([{index:-1,name:'private.jpg'}])
  await vi.waitFor(async()=>expect((await configure()).running).toBe(false))
  expect((await configure()).treeName).toBe('DCIM')
  expect(invoke).not.toHaveBeenCalled()
  expect(native.mock.calls.filter(([key])=>key==='scanFolder')).toHaveLength(1)
  expect((await configure('check')).running).toBe(true)
  await vi.waitFor(()=>expect(invoke).toHaveBeenCalled())
})

function durableSetup() {
  vi.useFakeTimers()
  const local=new Map(), queue=new Map()
  const storage={getItem:key=>local.get(key),setItem:(key,value)=>local.set(key,value)}
  const row=(n,index)=>({name:'image-'+n+'.jpg',key:n.toString(16).padStart(64,'0'),index})
  const state={rows:[row(1,-1),row(2,-2),row(3,-3)],mode:'off',active:true,available:true,enabled:false}
  const native=vi.fn(async(action,args)=>{
    if(action==='backupQueue'){
      if(args.text===undefined) return queue.get(args.id)||''
      if(args.text) queue.set(args.id,args.text)
      else queue.delete(args.id)
      return ''
    }
    if(action==='workActive') return state.active
    if(action==='workEnter') return state.available
    if(action==='workStatus') return {running:false,notifications:state.enabled,...state.work}
    if(action==='workNotify') state.enabled=true
    if(action==='scheduleWork') return state.available
    if(action==='autoLibrary'){
      if(state.denied) throw Error('denied')
      return {name:state.mode=args.mode,id:'live-id'}
    }
    if(action==='restoreLibrary') return state.denied?'':state.mode
    if(action==='autoMedia') return {name:'3',id:'picked-id'}
    if(action==='restoreMedia') return '3'
    if(action==='autoFolder') return {name:'Scope',id:'folder-id'}
    if(action==='restoreFolder') return 'Scope'
    if(action==='scanFolder') return state.rows
    if(action==='wifi') return true
    if(action==='backupBegin') return true
  })
  const invoke=vi.fn(async command=>command==='list_file_backups'?{has_more:false,versions:[]}:'done')
  function create(worker=false){
    const scheduler=createScheduler(native,storage,invoke)
    return mode=>scheduler.configure({mode,folder:'Camera',worker})
  }
  const uploads=()=>invoke.mock.calls.filter(([command])=>command==='upload_backup_file').map(([,args])=>args)
  const plan=()=>native.mock.calls.filter(([command])=>command==='scheduleWork').at(-1)[1]
  return {native,queue,local,create,run:create(),state,row,invoke,uploads,plan}
}

it('combines optional live media, picker and folder grants without broadening access on restore',async()=>{
  const {native,run,create,state,plan}=durableSetup()
  await run('pickFolder')
  await run('pickMedia')
  expect(await run('images')).toMatchObject({mode:'images',mediaCount:3,treeName:'Scope'})
  expect(native).toHaveBeenCalledWith('scanFolder',{includeMedia:true,includeLibrary:true,includeFolder:true})
  expect(JSON.parse(plan().text)).toMatchObject({mediaId:'picked-id',libraryId:'live-id',mode:'images',id:'folder-id'})
  await run('allowMobile')
  expect(plan().allowMobile).toBe(true)
  await run('both')
  native.mockClear()
  const restart=create()
  expect((await restart()).mode).toBe('both')
  expect(native).not.toHaveBeenCalledWith('autoLibrary',expect.anything())
  state.denied=true
  expect(await restart('check')).toMatchObject({mode:'off',mediaCount:3,treeName:'Scope',
    warning:expect.stringContaining('授权已失效')})
  expect(native).toHaveBeenCalledWith('scanFolder',{includeMedia:true,includeFolder:true})
  await expect(restart('videos')).rejects.toContain('手选')
  state.denied=false
  await restart('videos')
  expect(await restart('mediaOff')).toMatchObject({mode:'off',mediaCount:3,treeName:'Scope'})
  await restart('off')
  expect(plan().text).toBe('')
})

it('persists pending opaque keys only and remaps them to new indices before new files on restart',async()=>{
  const {run,create,state,queue,row,invoke,uploads,native}=durableSetup()
  invoke.mockImplementation(async (cmd,{name})=>{
    if(cmd==='list_file_backups') return {versions:[]}
    if(name==='image-2.jpg') throw 'interrupted'
    return 'ok'
  })
  expect((await run('both')).pending).toBe(1)
  expect(JSON.stringify([...queue])).not.toMatch(/image|jpg|Camera|live-id/)
  expect([...queue.values()]).toContain(row(2,0).key)
  state.rows=[row(4,-15),row(3,-16),row(2,-17)]
  invoke.mockClear()
  invoke.mockImplementation(async cmd=>cmd==='list_file_backups'?{versions:[]}:null)
  expect((await create()()).pending).toBe(0)
  expect(uploads().map(row=>row.index)).toEqual([-17,-15,-16])
  expect(queue.size).toBe(0)
  expect(native).toHaveBeenCalledWith('workProgress',{done:3,total:3})
})

it('keeps bounded blocks when interrupted and never uses a stale handle absent from the new scan',async()=>{
  const {run,create,state,queue,row,invoke,uploads,native}=durableSetup()
  state.rows=Array.from({length:205},(_,i)=>row(i+1,-1-i))
  invoke.mockImplementation(async cmd=>{
    if(cmd==='list_file_backups') return {versions:[]}
    state.active=false
    return 'ok'
  })
  expect((await run('videos')).message).toContain('已停止本次自动备份')
  expect(JSON.parse(queue.get('pending')).count).toBe(3)
  expect([...queue.values()].every(text=>text.length<=7300)).toBe(true)
  expect(native).toHaveBeenCalledWith('workLeave')
  state.active=true
  state.rows=[row(10,-51),row(7,-52),row(1,-53)]
  invoke.mockClear()
  invoke.mockImplementation(async cmd=>cmd==='list_file_backups'?{versions:[]}:null)
  await create()('check')
  expect(uploads().map(item=>item.index)).toEqual([-52,-51,-53])
  expect(queue.size).toBe(0)
})

it('runs a restored system job with no UI prompts, supports notifications and skips a second scan if busy',async()=>{
  const {native,run,create,state,invoke}=durableSetup()
  expect((await run('images')).notifications).toBe(false)
  expect((await run('notifications')).notifications).toBe(true)
  native.mockClear()
  invoke.mockClear()
  vi.stubGlobal('document',{hidden:true})
  expect((await create(true)('check')).message).toContain('上传 3')
  expect(native.mock.calls.map(([name])=>name)).not.toContain('autoLibrary')
  expect(native.mock.calls.map(([name])=>name)).not.toContain('scheduleWork')
  expect(native.mock.calls.map(([name])=>name)).not.toContain('backupBegin')
  vi.stubGlobal('document',{hidden:false})
  state.available=false
  invoke.mockClear()
  const status=await run('wifiOnly')
  expect(status.registration).toContain('前台继续')
  expect(invoke).not.toHaveBeenCalled()
})

it.each(['manual','timer'])('does not restart a pending queue from a notification launch before %s resume',async cause=>{
  const {state,create,run,native,invoke,queue,uploads}=durableSetup()
  invoke.mockImplementation(async cmd=>{
    if(cmd==='list_file_backups') return {versions:[]}
    throw Error('upload failed')
  })
  await run('pickFolder')
  expect(queue.has('pending')).toBe(true)
  vi.advanceTimersByTime(100)
  state.work={resumeAfter:Date.now()+3600000,updatedAt:Date.now(),pending:3}
  const resume=create()
  invoke.mockClear()
  native.mockClear()
  expect(await resume()).toMatchObject({pending:3,running:false,message:expect.stringContaining('已停止本次')})
  vi.advanceTimersByTime(3599999)
  await resume()
  expect(queue.has('pending')).toBe(true)
  expect(native.mock.calls.some(([op])=>op==='workEnter')).toBe(false)
  invoke.mockImplementation(async cmd=>cmd==='list_file_backups'?{versions:[]}:null)
  if (cause==='timer') vi.advanceTimersByTime(1)
  await resume(cause==='manual'?'check':undefined)
  expect(native).toHaveBeenCalledWith('workEnter',{manual:cause==='manual'})
  expect(uploads()).toHaveLength(3)
  expect(queue.size).toBe(0)
})

it('merges completed background stats before a cold-start poll and preserves them on failure',async()=>{
  const {run,create,state,native,local}=durableSetup()
  await run('pickFolder')
  vi.advanceTimersByTime(3600100)
  const now=Date.now()
  state.work={lastCheck:now,lastUpload:now-1,updatedAt:now,pending:0,message:'后台已完成'}
  const poll=create()
  native.mockClear()
  expect(await poll()).toMatchObject({lastCheck:now,lastUpload:now-1,pending:0,message:'后台已完成'})
  expect(JSON.parse(local.get('backup.schedule.v1'))).toMatchObject({lastCheck:now,lastUpload:now-1,pending:0})
  vi.advanceTimersByTime(1000)
  state.work={lastCheck:0,lastUpload:now+1,updatedAt:Date.now(),pending:1,message:'未完成'}
  expect(await poll()).toMatchObject({lastCheck:now,lastUpload:now+1,pending:1,message:'未完成'})
  expect(native.mock.calls.some(([op])=>op==='scanFolder')).toBe(false)
})

it('does not mark a failed worker upload as a successful check or drop its pending key',async()=>{
  const {run,create,invoke,queue,row}=durableSetup()
  const previous=await run('pickFolder')
  vi.advanceTimersByTime(3600000)
  invoke.mockImplementation(async (cmd,{name})=>{
    if(cmd==='list_file_backups') return {versions:[]}
    if(name==='image-2.jpg') throw Error('failed')
    return 'ok'
  })
  const status=await create(true)('check')
  expect(status).toMatchObject({lastCheck:previous.lastCheck,lastUpload:Date.now(),pending:1})
  expect([...queue.values()]).toContain(row(2,0).key)
})

it('returns real background run stats and progress without exposing authorized source details',async()=>{
  const {runScheduledBackup}=await import('../harmony/background.mjs')
  vi.useFakeTimers()
  const plan=JSON.stringify({id:'folder-id',folder:'Camera',mode:'off'})
  const queue=new Map(), progress=[]
  const perform=vi.fn(async(action,text)=>{
    const a=JSON.parse(text)
    if(action==='credentials') return JSON.stringify({access_token:'mock'})
    if(action==='restoreFolder') return 'Private folder'
    if(action==='scanFolder') return [{name:'original.jpg',key:'a'.repeat(64),index:-1}]
    if(action==='workProgress') progress.push(a)
    if(action==='backupQueue') {
      if(a.text===undefined) return queue.get(a.id)||''
      if(a.text) queue.set(a.id,a.text)
      else queue.delete(a.id)
      return ''
    }
    if(action==='request') {
      const method=new URL(a.url).searchParams.get('method')
      if(method==='list') return '{"list":[]}'
      if(method==='precreate') return '{"return_type":2}'
      throw Error('unexpected mock request')
    }
    if(action==='hash') return {size:10,hashes:['1'.repeat(32)],digest:'b'.repeat(64)}
    return true
  })
  const result=await runScheduledBackup(plan,false,perform)
  expect(result).toEqual({message:expect.stringContaining('上传 1'),lastCheck:Date.now(),lastUpload:Date.now(),pending:0})
  expect(progress.at(-1)).toMatchObject({done:1,total:1,pending:0,lastUpload:Date.now()})
  expect(queue.size).toBe(0)
  expect(JSON.stringify([result,progress])).not.toMatch(/Private folder|original.jpg|folder-id/)
})

it('does not report a completed check or revoke a grant after a background auth failure',async()=>{
  const {runScheduledBackup}=await import('../harmony/background.mjs')
  const perform=vi.fn(async action=>{
    if(action==='credentials') return JSON.stringify({access_token:'old',expires:1})
    throw Error('unexpected operation')
  })
  expect(await runScheduledBackup('{"id":"folder-id","folder":"Camera"}',false,perform))
    .toEqual({message:expect.stringContaining('授权')})
  expect(perform.mock.calls).toEqual([['credentials','{}']])
})
