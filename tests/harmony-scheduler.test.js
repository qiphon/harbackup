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
    if(action==='list_file_backups')return {has_more:!args.offset,names:args.offset?['saved']:[]}
    if(action==='upload_backup_file')await guard()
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
  expect(invoke).toHaveBeenLastCalledWith('upload_backup_file',{index:-2,name:'new',folder:'Backup'},expect.any(Function))
  invoke.mockClear()
  await run()
  vi.advanceTimersByTime(3600000)
  vi.stubGlobal('document',{hidden:true})
  await run()
  expect(invoke).not.toHaveBeenCalled()
  vi.stubGlobal('document',{hidden:false})
  await run()
  expect(invoke).toHaveBeenCalledTimes(3)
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
