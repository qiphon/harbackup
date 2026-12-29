import { expect, it, vi } from 'vitest'
import { createCommands } from '../harmony/commands.mjs'
import { backgroundTasks } from '../harmony/manualBackup.mjs'

const folder = 'autobackup/mobile/家庭 照片'
const root = '/apps/autobackup'
const parent = root+'/mobile'
const dir = '/apps/'+folder
const uuid = '00000000-0000-0000-0000-000000000000'
const missing = {errno:-9}
const empty = {list:[]}
const mkdir = path => ({path,isdir:1})
const item = {name:'one.jpg',index:1}

function setup(...replies) {
  const requests = []
  const storage = new Map()
  const native = vi.fn(async (action,args) => {
    if (action==='credentials') return '{"access_token":"test"}'
    if (action==='uuid') return uuid
    if (action==='hash') return {size:10,hashes:['aa'],digest:'a'.repeat(64)}
    if (action==='uploadCheckpoint') return ''
    if (action==='request') {
      const query = Object.fromEntries(new URL(args.url).searchParams)
      const body = Object.fromEntries(new URLSearchParams(args.body))
      requests.push({...query,...body})
      if (!replies.length) throw Error('Unexpected network request')
      return JSON.stringify(await replies.shift())
    }
    return true
  })
  const invoke = createCommands(native,{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)})
  return {invoke,native,requests}
}

it('prepares nested configuration backups top down and never lists /apps',async()=>{
  const {invoke,requests} = setup(missing,{error_code:31066},empty,mkdir(parent),mkdir(dir),{return_type:2})
  const path = await invoke('backup_configuration',{folder:'  '+folder+'  '})
  expect(path).toBe(dir+'/autobackup-config-'+uuid+'.json')
  expect(requests.map(q=>q.dir||q.path)).toEqual([dir,parent,root,parent,dir,path])
  expect(requests[0]).toMatchObject({method:'list',limit:'1'})
  expect(requests[3]).toMatchObject({method:'create',size:'0',isdir:'1',rtype:'0',block_list:'[]'})
  expect(requests[5]).toMatchObject({method:'precreate',isdir:'0'})
})

it('rechecks a concurrent mkdir and rereads the first upload page for deduplication',async()=>{
  const name='autobackup-file-'+uuid+'-photo.jpg'
  const {invoke,requests}=setup(missing,empty,{errno:-8},empty,{list:[{fs_id:7,path:dir+'/'+name,size:10}]})
  const page=await invoke('list_file_backups',{folder,forUpload:true,offset:0})
  expect(page.files).toMatchObject([{id:'7',name:'photo.jpg'}])
  expect(page.versions).toEqual([JSON.stringify([name,10])])
  expect(requests.map(q=>q.dir||q.path)).toEqual([dir,parent,dir,dir,dir])
  expect(requests.at(-1).limit).toBe('100')
})

it.each([
  ['list_file_backups',{folder},missing],
  ['list_file_backups',{folder,forUpload:true,offset:100},missing],
  ['drive_list',{directory:dir},missing],
  ['list_file_backups',{folder,forUpload:true},{errno:31045}],
  ['list_file_backups',{folder,forUpload:true},{list:{}}]
])('never creates on browsing, pagination or non-missing errors (%s, %j)',async(command,args,response)=>{
  const {invoke,requests}=setup(response)
  await expect(invoke(command,args)).rejects.toBeTruthy()
  expect(requests.map(q=>q.method)).toEqual(['list'])
})

it.each([[mkdir(parent)],[{path:dir,isdir:0}],[{errno:31061},missing],[{errno:31061},{list:null}]])(
  'rejects a mismatched directory result or an unconfirmed conflict', async (...replies)=>{
    const {invoke,requests}=setup(missing,empty,...replies)
    await expect(invoke('list_file_backups',{folder,forUpload:true})).rejects.toBeTruthy()
    expect(requests.filter(q=>q.method==='create')).toHaveLength(1)
  })

it.each(['precreate','create'])('recreates a deleted folder at %s and retries only that operation',async method=>{
  const prepared={uploadid:'session',block_list:[]}
  const retry=[missing,empty,mkdir(dir)]
  const {invoke,requests}=setup(...(method==='create'?[prepared,...retry]:[...retry,prepared]),{errno:0})
  const path=await invoke('upload_backup_file',{...item,folder})
  expect(path.startsWith(dir+'/autobackup-file-')).toBe(true)
  const retried=requests.filter(q=>q.method===method && q.isdir==='0')
  expect(retried).toEqual([retried[0],retried[0]])
  expect(requests.filter(q=>q.isdir==='1')).toHaveLength(1)
})

it('never provisions beyond the selected app or loops on repeated missing responses',async()=>{
  const {invoke,requests}=setup(missing,missing,missing,mkdir(root),mkdir(parent),mkdir(dir),missing)
  await expect(invoke('list_file_backups',{folder,forUpload:true})).rejects.toMatchObject({code:-9})
  expect(requests.map(q=>q.dir||q.path)).toEqual([dir,parent,root,root,parent,dir,dir])
})

it('does not provision folders after an account change during the first listing',async()=>{
  const wait=Promise.withResolvers()
  const {invoke,requests}=setup(wait.promise)
  const batch=invoke('list_file_backups',{folder,forUpload:true})
  await vi.waitFor(()=>expect(requests).toHaveLength(1))
  await invoke('baidu_reset_auth')
  wait.resolve(missing)
  await expect(batch).rejects.toBe('账号已切换')
  expect(requests).toHaveLength(1)
})

it('keeps content deduplication, progress and per-file failures in a manual batch',async()=>{
  const {invoke,requests,native}=setup(empty,{return_type:2},{errno:31045})
  const updates={onmessage:vi.fn()}
  const items=[item,{...item,index:2},{index:3,name:'three.jpg'}]
  const result=await invoke('upload_backup_batch',{folder,items,updates})
  expect(result).toMatchObject({saved:1,skipped:1,stopped:false,failed:[{index:3}]})
  expect(updates.onmessage.mock.calls.map(([event])=>event.name)).toEqual(['',item.name,item.name,'three.jpg'])
  expect(requests.map(q=>q.method)).toEqual(['list','precreate','precreate'])
  expect(native).toHaveBeenCalledWith('backupBegin')
  expect(native).toHaveBeenCalledWith('backupEnd')
})

it('cancels only the selected manual batch before a pending directory lookup can create anything',async()=>{
  const wait=Promise.withResolvers()
  const {invoke,requests,native}=setup(wait.promise)
  const updates={onmessage:vi.fn()}
  const task=invoke('upload_backup_batch',{folder,items:[item],updates})
  await vi.waitFor(()=>expect(requests).toHaveLength(1))
  const {id}=updates.onmessage.mock.calls[0][0]
  expect(await invoke('stop_manual_backup',{id:id+1})).toBe(false)
  expect(await invoke('stop_manual_backup',{id})).toBe(true)
  wait.resolve(missing)
  expect(await task).toEqual({saved:0,skipped:0,stopped:true,failed:[]})
  expect(requests).toHaveLength(1)
  expect(native).toHaveBeenCalledWith('backupEnd')
})

it('releases the shared background task only after both manual and scheduled batches finish',async()=>{
  const native=vi.fn().mockResolvedValue(true)
  const tasks=backgroundTasks(native)
  expect(await Promise.all([tasks.acquire(),tasks.acquire()])).toEqual([true,true])
  await tasks.release()
  expect(native.mock.calls).toEqual([['backupBegin']])
  await tasks.release()
  expect(native.mock.calls).toEqual([['backupBegin'],['backupEnd']])
})

it('declines to create a directory for a malformed API error code',async()=>{
  const {invoke,requests}=setup({errno:[-9]})
  await expect(invoke('list_file_backups',{folder,forUpload:true})).rejects.toContain('错误代码')
  expect(requests).toHaveLength(1)
})
