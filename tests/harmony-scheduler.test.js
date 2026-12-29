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
