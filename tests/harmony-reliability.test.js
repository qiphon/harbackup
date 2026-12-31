import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCommands } from '../harmony/commands.mjs'
import { backupName } from '../harmony/versions.mjs'
import { beginTransfer, clearTransfers, transfers } from '../harmony/transfers.mjs'
import { sampleTransfers, formatBytes } from '../src/transferRates.ts'

const shared={fs_id:42,server_filename:'report.txt',path:'/report.txt',isdir:0,size:12}
const selection={id:'42',name:'report.txt',directory:'/',folder:false}
function setup() {
  const values=new Map(), replies=[],calls=[]
  const state={login:{access_token:'mock'},digest:'a'.repeat(64)}
  const native=vi.fn(async(action,a)=>{
    if(action==='credentials'){
      if(a.text)state.login=JSON.parse(a.text)
      return JSON.stringify(state.login)
    }
    if(action==='hash') return {size:12,hashes:['block'],digest:state.digest}
    if(action==='thumbnail')return '/9j/'
    if(action==='mediaOpen')return 'https://harbackup.invalid/local-id'
    if(action==='request'){
      const url=new URL(a.url)
      calls.push({method:url.searchParams.get('method') || url.pathname,body:new URLSearchParams(a.body)})
      if (!replies.length) throw Error('unplanned request')
      return JSON.stringify(replies.shift())
    }
    if(action==='wifi'||action==='backupBegin')return true
    if(action==='scanFolder')return [{name:'report.txt',index:-1}]
    if(action==='autoFolder')return {name:'Folder',id:'fixture'}
    return true
  })
  const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)}
  const invoke=createCommands(native,storage)
  async function list(item=shared) {
    await invoke('baidu_auth_status')
    replies.push({list:[item]})
    return (await invoke('drive_list',{directory:'/'})).items[0]
  }
  return {invoke,list,native,replies,calls,state}
}
afterEach(()=>{ vi.useRealTimers(); clearTransfers() })

describe('immutable content versions',()=>{
  it('reuses one read per selection, preserves legacy backups and separates equal-sized edits',async()=>{
    const {invoke,replies,state,calls,native}=setup()
    await invoke('baidu_auth_status')
    const previous='autobackup-file-00000000-0000-0000-0000-000000000000-report.txt'
    replies.push({list:[{...shared,path:"/apps/Backup/"+previous,server_filename:previous}]})
    const args={folder:'Backup',index:1,name:'report.txt'}
    const versions=new Set((await invoke('list_file_backups',args)).versions)
    replies.push({return_type:2},{return_type:2})
    const first=await invoke('upload_backup_file',{...args,versions})
    expect(first).not.toContain(previous)
    expect(await invoke('upload_backup_file',{...args,versions})).toBeNull()
    state.digest='b'.repeat(64)
    expect(await invoke('upload_backup_file',{...args,versions})).not.toBe(first)
    expect(native.mock.calls.filter(([action])=>action==='hash')).toHaveLength(3)
    expect(calls.map(c=>c.method)).toEqual(['list','precreate','precreate'])
    expect(versions.size).toBe(3)
  })
  it('detects changes during a later hourly scan, even at the same file size',async()=>{
    vi.useFakeTimers()
    const {invoke,state,replies,calls}=setup()
    const filename=backupName(shared.server_filename,state.digest)
    const item={...shared,path:"/apps/B/"+filename,server_filename:filename}
    replies.push({list:[item]})
    expect((await invoke('media_backup',{mode:'pickFolder',folder:'B'})).message).toContain('上传 0 · 跳过 1')
    state.digest='c'.repeat(64)
    vi.advanceTimersByTime(3600001)
    replies.push({list:[item]},{return_type:2})
    expect((await invoke('media_backup',{folder:'B'})).message).toContain('上传 1 · 跳过 0')
    expect(calls.map(x=>x.method)).toEqual(['list','list','precreate'])
  })
  it('does not commit a failed version or silently trust malformed digests',async()=>{
    const {invoke,state,replies}=setup()
    await invoke('baidu_auth_status')
    const versions=new Set(), args={folder:'B',name:'a',index:1,versions}
    replies.push({errno:-1})
    await expect(invoke('upload_backup_file',args)).rejects.toBeTruthy()
    state.digest=''
    await expect(invoke('upload_backup_file',args)).rejects.toBeTruthy()
    expect(versions.size).toBe(0)
  })
})
describe('drive mutations',()=>{
  it.each([{fs_id:99},{path:'/moved.txt'},{isdir:1},{size:14},null])('blocks stale selections before issuing a mutation %j',async change=>{
    const {invoke,list,replies,calls}=setup()
    await list()
    replies.push({list:change?[{...shared,...change}]:[]})
    await expect(invoke('drive_delete',selection)).rejects.toContain('已变化')
    expect(calls.map(x=>x.method)).toEqual(['list','filemetas'])
  })
  it('keeps a recoverable copy in place, does not overwrite on restore, then refreshes the selection',async()=>{
    const {invoke,list,replies,calls}=setup()
    await list()
    replies.push({list:[shared]},{errno:0})
    await invoke('drive_archive',selection)
    const rename=JSON.parse(calls.at(-1).body.get('filelist'))[0]
    expect(rename.path).toBe(shared.path)
    expect(rename.newname).toMatch(/^HarBackup-trash-\d{13}-report.txt$/)
    const renamed={...shared,server_filename:rename.newname,path:'/'+rename.newname}
    const row=await list(renamed)
    expect(row.archivedName).toBe('report.txt')
    replies.push({list:[renamed]},{errno:0,info:[{errno:-8}]})
    await expect(invoke('drive_restore',{...row,directory:'/'})).rejects.toBeTruthy()
    expect(calls.at(-1).body.get('ondup')).toBe('fail')
    expect(JSON.parse(calls.at(-1).body.get('filelist'))).toEqual([{path:renamed.path,newname:'report.txt'}])
    replies.push({list:[renamed]},{errno:0})
    await invoke('drive_restore',{...row,directory:'/'})
    await expect(invoke('drive_delete',{...row,directory:'/'})).rejects.toBeTruthy()
  })
})
it('honors device intervals and slow_down, and stops at the local expiry time',async()=>{
  vi.useFakeTimers()
  const {invoke,state,replies,calls}=setup()
  state.login={}
  replies.push({user_code:'code',device_code:'opaque',interval:6,expires_in:24},{error:'slow_down'},{error:'authorization_pending'})
  await invoke('baidu_start_device_auth',{appKey:'test',secretKey:'test'})
  const ticks=[]
  for(let i=1;i<=60;i++) {
    vi.advanceTimersByTime(1000)
    const n=calls.length
    await Promise.all([invoke('baidu_poll_device_auth'),invoke('baidu_poll_device_auth')])
    if(n!==calls.length)ticks.push(i)
  }
  expect(ticks).toEqual([6,17])
  expect(calls).toHaveLength(3)
  expect(await invoke('baidu_auth_status')).toMatchObject({status:'idle',user_code:null,error:expect.stringContaining('过期')})
})
it('immediately clears provider-expired codes',async()=>{
  vi.useFakeTimers()
  const {invoke,state,replies}=setup()
  state.login={}
  replies.push({user_code:'code',device_code:'opaque',interval:5,expires_in:100},{error:'expired_token'})
  await invoke('baidu_start_device_auth',{appKey:'test',secretKey:'test'})
  vi.advanceTimersByTime(5000)
  await invoke('baidu_poll_device_auth')
  expect((await invoke('baidu_auth_status')).status).toBe('idle')
})
it('bounds thumbnail reuse by metadata, account and lifetime',async()=>{
  vi.useFakeTimers()
  const {invoke,list,native,replies}=setup()
  const meta={...shared,thumbs:{url1:'https://thumb.baidu.com/test'}}
  const read=()=>invoke('drive_thumbnail',selection)
  await list()
  replies.push({list:[meta]})
  await read()
  await read()
  vi.advanceTimersByTime(300001)
  replies.push({list:[meta]})
  await read()
  await list({...shared,size:90})
  replies.push({list:[meta]})
  await read()
  expect(native.mock.calls.filter(([op])=>op==='thumbnail')).toHaveLength(3)
  await invoke('baidu_reset_auth',{forget:true})
  await expect(read()).rejects.toBeTruthy()
})
it('closes a segmented video and permits a single direct player fallback',async()=>{
  const {invoke,list,replies,native}=setup()
  await list({...shared,path:'/test.mp4',server_filename:'test.mp4',size:3024000})
  const result={list:[{fs_id:42,path:'/test.mp4',size:3024000,dlink:'https://d.pcs.baidu.com/sample'}]}
  replies.push(result,result)
  const stream=await invoke('drive_preview',selection)
  expect(stream).toMatchObject({segmented:true,url:'https://harbackup.invalid/local-id'})
  await invoke('drive_close',{ticket:stream.ticket})
  expect(native).toHaveBeenCalledWith('mediaClose',{id:stream.ticket})
  const direct=await invoke('drive_preview',{...selection,direct:true})
  expect(new URL(direct.url).hostname).toBe('d.pcs.baidu.com')
  expect(native.mock.calls.filter(([op])=>op==='mediaOpen')).toHaveLength(1)
})
it('merges native and browser jobs and measures rates only for running tasks',async()=>{
  const native=async()=>[{id:'w',name:'web',status:'downloading',received:10,total:150}]
  const bt=async()=>[{id:1,name:'movie',done:5,state:'paused',total:9}]
  const job=beginTransfer('上传','photo.jpg',8192)
  const start=sampleTransfers(await transfers(native,bt),[],1000)
  job.progress(2048)
  const after=sampleTransfers(await transfers(native,bt),start,2000)
  expect(after).toHaveLength(3)
  expect(after[0]).toMatchObject({rate:2048,eta:3})
  expect(formatBytes(after[0].rate)).toBe('2.0 KiB')
  expect(after[2].state).toBe('已暂停')
  job.finish('已完成')
  expect((await transfers(native,bt)).find(t=>t.id===job.id)).toMatchObject({state:'已完成',done:8192})
  clearTransfers()
  expect(await transfers(native,bt)).toHaveLength(2)
})

it('uses one signed hint from a drive listing, without exposing it to the UI or backup tasks',async()=>{
  const {invoke,list,native,calls,replies}=setup()
  const hint={...shared,thumbs:{url2:'http://thumb.baidu.com/signed'}}
  expect(JSON.stringify(await list(hint))).not.toContain('signed')
  expect(new URL(native.mock.calls.find(([op])=>op==='request')[1].url).searchParams.get('web')).toBe('web')
  await invoke('drive_thumbnail',selection)
  expect(native).toHaveBeenCalledWith('thumbnail',{url:'https://thumb.baidu.com/signed'})
  expect(calls.map(x=>x.method)).toEqual(['list'])
  replies.push({list:[]})
  await invoke('list_file_backups',{folder:'Backup'})
  expect(new URL(native.mock.calls.at(-1)[1].url).searchParams.has('web')).toBe(false)
})

it.each(['expired','failed','other directory'])('falls back from %s thumbnail hints',async mode=>{
  vi.useFakeTimers()
  const {invoke,native,list,replies,calls}=setup()
  await list({...shared,thumbs:{url1:'https://thumb.baidu.com/old'}})
  if (mode==='expired') vi.advanceTimersByTime(120001)
  if (mode==='failed') native.mockRejectedValueOnce(new Error('gone'))
  if (mode==='other directory') {
    replies.push({list:[]})
    await invoke('drive_list',{directory:'/another'})
  }
  replies.push({list:[{...shared,thumbs:{url1:'https://thumb.baidu.com/new'}}]})
  await invoke('drive_thumbnail',selection)
  expect(calls.at(-1).method).toBe('filemetas')
  expect(native).toHaveBeenCalledWith('thumbnail',{url:'https://thumb.baidu.com/new'})
})

it('requires confirmation for the exact delete operation even when the parent request succeeded',async()=>{
  const {invoke,list,replies}=setup()
  await list()
  replies.push({list:[shared]},{errno:0})
  await expect(invoke('drive_delete',selection)).rejects.toContain('操作失败')
})
