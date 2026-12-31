import { it, expect, vi } from 'vitest'
import { createCommands } from '../harmony/commands.mjs'

async function setup(name='目录',folder=true,size=0) {
  const id='9007199254740993'
  const item={fs_id:id,server_filename:name,path:'/'+name,isdir:Number(folder),size}
  const pick={directory:'/',id,folder,name}
  const replies = [{list:[item]}], requests=[]
  const native=vi.fn(async(action,args)=>{
    if(action==='credentials') return '{"access_token":"test"}'
    if(action==='request'){
      requests.push({url:new URL(args.url),body:new URLSearchParams(args.body)})
      return JSON.stringify(replies.shift())
    }
    if(action==='driveText') return 'YWJj'
    if(action==='streamOpen') return 'https://harbackup.invalid/hls/test/index.m3u8'
    if(action==='mediaOpen') return 'https://harbackup.invalid/media/test'
  })
  const invoke=createCommands(native,{getItem:()=>null})
  await invoke('drive_list',{directory:'/'})
  return {invoke,replies,requests,pick,item,native,manage:request=>invoke('drive_manage',{request:{...pick,...request}})}
}

it('creates an exact child, without replacing a conflicting name',async()=>{
  const {manage,replies,requests}=await setup()
  const req={directory:'/资料',name:'New',action:'mkdir'}
  replies.push({path:'/资料/New',isdir:1},{errno:-8})
  await manage(req)
  expect(Object.fromEntries(requests.at(-1).body)).toMatchObject({path:'/资料/New',isdir:'1',rtype:'0'})
  await expect(manage(req)).rejects.toContain('同名')
})

it.each(['move','copy','rename'])('revalidates identity before %s and fails on conflicts',async action=>{
  const {manage,replies,requests,item}=await setup()
  const req={action,newName:'资料',destination:'/目录2'}
  replies.push({list:[item]},{errno:0,info:[{errno:-8}]},{list:[item]},{errno:0,info:[{errno:0}]})
  await expect(manage(req)).rejects.toContain('同名')
  await manage(req)
  expect(requests.map(r=>r.url.searchParams.get('method'))).toEqual(['list','filemetas','filemanager','filemetas','filemanager'])
  expect(requests.at(-1).url.searchParams.get('opera')).toBe(action)
  const body=requests.at(-1).body
  expect(body.get('ondup')).toBe('fail')
  expect(JSON.parse(body.get('filelist'))).toEqual([{path:'/目录',newname:action==='move'?'目录':'资料',...(action==='rename'?{}:{dest:'/目录2'})}])
})

it('rejects malformed, recursive or stale changes before sending a mutation',async()=>{
  const {requests,replies,manage,item}=await setup()
  for(const req of [{action:'copy',destination:'/目录/child',newName:'name'},{action:'mkdir',name:'../file'},
    {action:'move',destination:'/'},{action:'rename',newName:'x/y'},{action:'delete'},{action:'copy',destination:'/../foo',newName:'name'}])
    await expect(manage(req)).rejects.toBeTruthy()
  expect(requests).toHaveLength(1)
  replies.push({list:[{...item,path:'/已移动'}]})
  await expect(manage({action:'move',destination:'/新'})).rejects.toContain('已变化')
  expect(requests).toHaveLength(2)
})

it('only returns verified text bytes and rejects changed metadata',async()=>{
  const {invoke,pick,replies,item,native}=await setup('readme.md',false,3)
  replies.push({list:[{...item,dlink:'https://cdn.baidu.com/doc'}]},{list:[{...item,size:9}]})
  expect(new TextDecoder().decode(await invoke('drive_text',pick))).toBe('abc')
  await expect(invoke('drive_text',pick)).rejects.toContain('变化')
  expect(native.mock.calls.filter(([op])=>op==='driveText')).toHaveLength(1)
})

it('selects a numbered HLS profile, closes the opaque ticket, falls back to local ranges',async()=>{
  const {invoke,pick,replies,item,native}=await setup('电影.mp4',false,16*1024*1024)
  const meta={list:[{...item,dlink:'https://cdn.baidu.com/movie'}]}
  replies.push(meta,meta)
  const first=await invoke('drive_preview',{...pick,quality:'720'})
  expect(first.hls).toBe(true)
  expect(native).toHaveBeenCalledWith('streamOpen',{url:expect.stringContaining('M3U8_AUTO_720')})
  await invoke('drive_close',{ticket:first.ticket})
  expect(native).toHaveBeenCalledWith('mediaClose',{id:first.ticket})
  const send=native.getMockImplementation()
  native.mockImplementation(async(op,a)=>{if(op==='streamOpen')throw Error('no rendition');return send(op,a)})
  expect(await invoke('drive_preview',{...pick,quality:'480'})).toMatchObject({segmented:true})
})
