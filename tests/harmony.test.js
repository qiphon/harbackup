import { it, expect, vi, afterEach } from 'vitest'
import { createCommands } from '../harmony/commands.mjs'
const uuid='00000000-0000-0000-0000-000000000000'
function setup() {
  const store = new Map(), requests=[], replies=[]
  const native = vi.fn(async (action,args)=>{
    if (action==='credentials') {
      if (args.text) store.set('asset',args.text)
      return store.get('asset')||'{}'
    }
    if (action==='uuid') return uuid
    if (action==='hash') return {size:10,hashes:['a','b'],digest:'a'.repeat(64)}
    if (action==='request') {
      requests.push(args)
      const next=replies.shift()
      if (next===undefined) throw Error('unexpected request')
      return typeof next==='string'?next:JSON.stringify(next)
    }
    return true
  })
  const invoke=createCommands(native,{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)})
  async function login(){
    vi.useFakeTimers({toFake:['Date']})
    replies.push({device_code:'code',user_code:'USER'},{access_token:'TOKEN'})
    await invoke('baidu_start_device_auth',{appKey:'APP',secretKey:'SECRET'})
    vi.advanceTimersByTime(5000)
    await invoke('baidu_poll_device_auth')
    vi.useRealTimers()
  }
  return {invoke,store,replies,native,requests,login}
}
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers()})
it('polls only a pending code and clears login on reset',async()=>{
  vi.useFakeTimers()
  const {invoke,replies,native}=setup()
  replies.push({device_code:'c',user_code:'U'},{error:'authorization_pending'})
  await invoke('baidu_start_device_auth',{appKey:'K',secretKey:'S'})
  await invoke('baidu_open_device_page')
  vi.advanceTimersByTime(5000)
  expect(native).toHaveBeenCalledWith('open',{url:'https://openapi.baidu.com/device'})
  await invoke('baidu_poll_device_auth')
  expect(await invoke('baidu_auth_status')).toMatchObject({status:'pending',user_code:'U'})
  await invoke('baidu_reset_auth',{forget:true})
  expect(await invoke('baidu_auth_status')).toMatchObject({saved_app_key:null,status:'idle'})
  await expect(invoke('drive_list',{directory:'/'})).rejects.toBe('请先登录')
})
it('preserves large IDs and restricts preview and saving to listed files',async()=>{
  const {login,invoke,replies,native}=setup()
  await login()
  replies.push('{"list":[{"fs_id":987654321012345678,"server_filename":"a.mp3","size":25}]}')
  const {items}=await invoke('drive_list',{directory:'/'})
  const id='987654321012345678'
  expect(items[0].id).toBe(id)
  await expect(invoke('drive_preview',{directory:'/other',id})).rejects.toBeTruthy()
  const data={list:[{fs_id:id,path:'/a.mp3',size:25,dlink:'https://d.pcs.baidu.com/file'}]}
  replies.push(data,data,{list:[{...data.list[0],dlink:'https://baidu.com.example.org/'}]})
  expect((await invoke('drive_preview',{directory:'/',id})).url).toContain('access_token=TOKEN')
  await invoke('drive_close',{ticket:id})
  await invoke('drive_download',{directory:'/',id})
  expect(native).toHaveBeenCalledWith('save',expect.objectContaining({size:25}))
  await expect(invoke('drive_preview',{directory:'/',id})).rejects.toBeTruthy()
})
it('maps backup names, pagination and cloud config without executing imported links',async()=>{
  const {login,invoke,replies}=setup()
  await login()
  const folder='Backup'
  replies.push({list:Array.from({length:100},(_,i)=>({fs_id:i+1,size:1,server_filename:i?'autobackup-file-'+uuid+'-a.jpg':'autobackup-config-'+uuid+'.json'}))})
  const page=await invoke('list_file_backups',{folder,offset:100})
  expect(page.has_more).toBe(true)
  expect(page.names[1]).toBe('a.jpg')
  const data={list:[{fs_id:1,path:'/apps/Backup/autobackup-config-'+uuid+'.json',size:1,dlink:'https://d.pcs.baidu.com/f'}]}
  replies.push(data,{schema_version:1,lan_display_name:'Phone',homepage:'https://example.org/'},data,{schema_version:2,bookmarks:['javascript:alert(1)']},
    {list:[{...data.list[0],fs_id:2,path:'/apps/Backup/autobackup-file-'+uuid+'-a.jpg'}]})
  expect(await invoke('read_cloud_config',{folder,id:'1'})).toMatchObject({lan_display_name:'Phone',homepage:'https://example.org/'})
  await expect(invoke('read_cloud_config',{folder,id:'1'})).rejects.toBeTruthy()
  expect(await invoke('download_backup_file',{folder,id:'2'})).toBe(true)
})
it('uploads requested blocks only and verifies the hash before finalizing',async()=>{
  const {login,invoke,replies,requests}=setup()
  await login()
  const args={folder:'Backup',index:1,name:'a.mp4'}
  const pre={uploadid:'id',block_list:[1]}
  replies.push(pre,{md5:'wrong'})
  await expect(invoke('upload_backup_file',args)).rejects.toBe('分片校验失败')
  expect(requests.at(-1).part).toBe(1)
  replies.push(pre,{md5:'b'},{errno:0})
  await invoke('upload_backup_file',args)
  expect(requests.at(-1).url).toContain('method=create')
})
it('backs up name and bookmarks without account secrets',async()=>{
  const {invoke,login,native,replies}=setup()
  await login()
  await invoke('restore_cloud_name',{name:'Phone'})
  expect((await invoke('lan_sharing_status')).name).toBe('Phone')
  replies.push({return_type:2})
  await invoke('backup_configuration',{folder:'Backup',bookmarks:[],homepage:'https://example.org/'})
  const data=native.mock.calls.find(([action])=>action==='hash')[1].text
  expect(JSON.parse(data)).toMatchObject({schema_version:2,lan_display_name:'Phone',bookmarks:[],homepage:'https://example.org/'})
  expect(data).not.toMatch(/TOKEN|SECRET/)
})
it('does not upload a configuration larger than the restore limit in UTF-8',async()=>{
  const {invoke,login,native}=setup()
  await login()
  const bookmarks=Array.from({length:2048},(_,i)=>({url:'https://example.org/'+i+'/'+'图'.repeat(700)}))
  await expect(invoke('backup_configuration',{folder:'Backup',bookmarks})).rejects.toContain('4 MiB')
  expect(native.mock.calls.some(([action])=>action==='hash')).toBe(false)
})
it.each(['..','a//b','a\\b','','/apps/A','A/../b','A/.','A/','A/a:b','A/ b','A/c /b','A/\u0085b'])(
  'rejects unsafe app folder %s before sending a request',async folder=>{
    const {login,invoke,requests}=setup()
    await login()
    requests.length=0
    await expect(invoke('backup_configuration',{folder})).rejects.toContain('请输入有效的网盘备份目录')
    expect(requests).toEqual([])
  })
it('encrypts local history, rejects wrong password and restores with confirmation',async()=>{
  const {invoke,login,store}=setup()
  vi.stubGlobal('confirm',()=>true)
  await login()
  const args={folder:'Backup',password:'abcdefghij',includeLogin:true,scopes:['videos']}
  await invoke('local_profile',{...args,action:'export'})
  const [historyId]=await invoke('profile_history')
  expect(store.get('profiles')).not.toMatch(/SECRET|TOKEN/)
  await invoke('baidu_reset_auth',{forget:true})
  await expect(invoke('local_profile',{action:'history',historyId,password:'abcdefghik'})).rejects.toBeTruthy()
  expect(await invoke('local_profile',{...args,action:'history',historyId})).toMatchObject({done:true,hasLogin:true})
  expect((await invoke('baidu_auth_status')).status).toBe('connected')
})
it('checks invitations and sends URLs only to the isolated browser',async()=>{
  const {invoke,native}=setup()
  const token='a'.repeat(32)
  await invoke('lan_send',{link:'http://192.168.0.5:3333/'+token})
  for (const host of ['10.foo.com','8.8.8.8','localhost','172.32.0.1'])
    await expect(invoke('lan_send',{link:'http://'+host+':3333/'+token})).rejects.toBeTruthy()
  await expect(invoke('open_browser',{address:'file:///etc'})).rejects.toBeTruthy()
  await invoke('open_browser',{address:'https://example.org'})
  expect(native).toHaveBeenCalledTimes(2)
  expect(await invoke('browser_bookmarks')).toBeNull()
})
it('forwards picker and confirmed exit, never reports background success',async()=>{
  const {invoke,native}=setup()
  await invoke('select_backup_sources',{mode:'images'})
  expect(native).toHaveBeenCalledWith('pick',{mode:'images'})
  await expect(invoke('media_backup',{mode:'both'})).rejects.toBeTruthy()
  await invoke('plugin:app|exit')
  expect(native).toHaveBeenCalledWith('exit')
})
it('reloads credentials from native storage and overwrites them on disconnect',async()=>{
  const {login,store,native}=setup()
  await login()
  const restarted=createCommands(native)
  expect((await restarted('baidu_auth_status')).status).toBe('connected')
  await restarted('baidu_reset_auth',{forget:true})
  expect(store.get('asset')).toBe('{}')
})

it('passes an explicit UA only to the browser and rejects header injection', async()=>{
  const {invoke,native}=setup()
  const address='https://example.org/'
  await invoke('open_browser',{address,userAgent:'Desktop/1'})
  expect(native).toHaveBeenCalledWith('open',{url:address,userAgent:'Desktop/1'})
  await expect(invoke('open_browser',{address,userAgent:'x\r\nInjected: y'})).rejects.toBeTruthy()
  expect(await invoke('supports_mac_folder_backup')).toBe(false)
})

it('only deletes the exact listed file and invalidates the selection',async()=>{
  const {login,invoke,replies,requests}=setup()
  await login()
  replies.push({list:[{fs_id:42,server_filename:'a.txt',size:1}]},
    {list:[{fs_id:42,path:'/a.txt',isdir:0,size:1}]},{errno:0,info:[{errno:0}]})
  await invoke('drive_list',{directory:'/'})
  const item={id:'42',directory:'/',name:'a.txt',folder:false}
  await expect(invoke('drive_delete',{...item,name:'b.txt'})).rejects.toBeTruthy()
  await invoke('drive_delete',item)
  expect(new URLSearchParams(requests.at(-1).body).get('filelist')).toBe('["/a.txt"]')
  await expect(invoke('drive_delete',item)).rejects.toBeTruthy()
})

it('loads only scoped signed thumbnails and keeps tokens out of the image request', async()=>{
  const {invoke,login,replies,native}=setup()
  await login()
  const meta={fs_id:42,server_filename:'照片.jpg',isdir:0,path:'/a/照片.jpg'}
  replies.push({list:[meta]})
  await invoke('drive_list',{directory:'/a'})
  const args={id:'42',directory:'/a'}
  await expect(invoke('drive_thumbnail',{...args,directory:'/b'})).rejects.toBeTruthy()
  for (const changes of [{path:'/a/other.jpg'},{fs_id:21},{isdir:1},{thumbs:{url1:'https://baidu.com.invalid/file'}}]) {
    replies.push({list:[{...meta,thumbs:{url1:'https://pan.baidu.com/image'},...changes}]})
    await expect(invoke('drive_thumbnail',args)).rejects.toBeTruthy()
  }
  const thumb={...meta,thumbs:{url1:'file:///test',url2:'http://thumb.baidupcs.com/a?s=1'}}
  native.mockResolvedValueOnce(JSON.stringify({list:[thumb]})).mockResolvedValueOnce('/9j/')
  const image=await invoke('drive_thumbnail',args)
  expect(new Uint8Array(image)).toEqual(new Uint8Array([255,216,255]))
  expect(native).toHaveBeenLastCalledWith('thumbnail',{url:'https://thumb.baidupcs.com/a?s=1'})
  expect(native.mock.calls.filter(([k])=>k==='thumbnail')).toHaveLength(1)
})

it('backs up only public LAN device fields, styles and UA and restores validated preferences',async()=>{
  const {login,invoke,native,replies}=setup()
  await login()
  const folder='Backup', browser={mode:'custom',custom:'Demo/1',color:'#115544',size:58}
  const devices=[{name:'Mac',ip:'192.168.3.56'}]
  await invoke('restore_lan_devices',{devices:[{...devices[0],pin:'private'}]})
  await expect(invoke('restore_lan_devices',{devices:[{name:'bad',ip:'9.9.9.9'}]})).rejects.toBeTruthy()
  replies.push({return_type:2})
  await invoke('backup_configuration',{folder,browser,bookmarks:[]})
  const config=JSON.parse(native.mock.calls.find(([k])=>k==='hash')[1].text)
  expect(config.lan_devices).toEqual(devices)
  expect(config.browser).toEqual(browser)
  replies.push({list:[{fs_id:1,size:500,server_filename:'autobackup-config-'+uuid+'.json'}]})
  await invoke('list_file_backups',{folder})
  const data={list:[{fs_id:1,path:'/apps/Backup/autobackup-config-'+uuid+'.json',size:500,dlink:'https://d.pcs.baidu.com/file'}]}
  replies.push(data,config,data,{...config,browser:{...browser,size:400}})
  expect(await invoke('read_cloud_config',{folder,id:'1'})).toMatchObject({browser,lan_devices:devices})
  await expect(invoke('read_cloud_config',{folder,id:'1'})).rejects.toBeTruthy()
  await invoke('forget_lan_device',{device:devices[0]})
  expect((await invoke('lan_sharing_status')).known).toEqual([])
})

it('accepts only scoped browser rooms and forwards download controls by ID',async()=>{
  const {invoke,native}=setup()
  const link='http://192.168.1.101:45873/?code=aa12345678ab'
  await invoke('lan_send',{link})
  expect(native).toHaveBeenLastCalledWith('open',{url:link})
  for(const invalid of [link+'&token=x',link+'#more',link.replace('192.168.1.101','example.org'),link.slice(0,-1)]) {
    await expect(invoke('lan_send',{link:invalid})).rejects.toBeTruthy()
  }
  await invoke('open_browser',{address:'https://example.com',dotColor:'#abcd01',dotSize:56})
  expect(native).toHaveBeenLastCalledWith('open',expect.objectContaining({color:'#abcd01',size:56}))
  for (const [command,action] of [['cancel_browser_download','cancelDownload'],['retry_browser_download','retryDownload']]) {
    await invoke(command,{id:'abc',url:'private'})
    expect(native).toHaveBeenLastCalledWith(action,{id:'abc'})
  }
  native.mockResolvedValueOnce([{id:'abc',status:'saving'}])
  expect(await invoke('browser_downloads')).toEqual([{id:'abc',status:'saving'}])
})

it('paginates bounded diagnostic labels and drops untrusted data',async()=>{
  const {invoke}=setup()
  for(let i=0;i<103;i++) await invoke('write_system_log',{event:'drive_list',state:'error',
    details:{step:'list',reason:'network',trace:i,url:'private',line:'private'}})
  await invoke('write_system_log',{event:'private',state:'ok'})
  const [text,cursor]=await invoke('read_system_log')
  expect(text).toContain('网盘目录 失败 查询列表 网络连接异常 trace=102')
  expect(text).not.toContain('private')
  expect(cursor).toBe(100)
  const [earlier,end]=await invoke('read_system_log',{offset:cursor})
  expect(earlier.split('\n')).toHaveLength(3)
  expect(end).toBeNull()
})

it('labels private session cleanup, clears all log pages and preserves preferences',async()=>{
  const {invoke,store}=setup()
  store.set('backup.allowMobile','true')
  for(let i=0;i<101;i++) await invoke('write_system_log',{event:'drive_list',state:'ok'})
  await invoke('write_system_log',{event:'browser_cleanup',state:'verified',details:{subject:'cookies'}})
  await invoke('write_system_log',{event:'browser_cleanup',state:'requested',details:{subject:'webStorage'}})
  const [log]=await invoke('read_system_log')
  expect(log).toContain('浏览器退出清理 Cookie（含 HttpOnly） 复查未发现残留')
  expect(log).toContain('已提交清理请求，系统未提供完成回执')
  await invoke('clear_system_log')
  expect(await invoke('read_system_log')).toEqual(['',null])
  expect(store.get('backup.allowMobile')).toBe('true')
})

it('opens a scanned room once and rejects public or unrelated QR codes', async()=>{
  const {invoke,native}=setup()
  const url='http://10.0.0.15:45873/?code=abcdef012345'
  native.mockResolvedValueOnce(url)
  await invoke('lan_scan_pair')
  expect(native).toHaveBeenLastCalledWith('open',{url})
  for(const bad of ['https://example.org',url.replace('10.0.0.15','1.1.1.1'),url+'&code=123',url.replace('?code=','')]){
    native.mockResolvedValueOnce(bad)
    await expect(invoke('lan_scan_pair')).rejects.toBeTruthy()
  }
  expect(native.mock.calls.filter(([action])=>action==='open')).toHaveLength(1)
})

it('caps device authorization at 30 minutes, trims keys and rejects duplicate starts',async()=>{
  vi.useFakeTimers()
  const {invoke,replies,store,requests}=setup()
  replies.push({user_code:'display',device_code:'private',expires_in:86400})
  const start=()=>invoke('baidu_start_device_auth',{appKey:' app ',secretKey:' secret '})
  await start()
  expect(JSON.parse(store.get('asset'))).toEqual({appKey:'app',secretKey:'secret'})
  await expect(start()).rejects.toContain('取消')
  expect(requests).toHaveLength(1)
  vi.advanceTimersByTime(1800000)
  await expect(invoke('baidu_open_device_page')).rejects.toContain('获取')
  expect((await invoke('baidu_auth_status')).status).toBe('idle')
})

it('lists only backups, preserves unfiltered paging and restores the original file name',async()=>{
  const {invoke,login,replies,native}=setup()
  await login()
  const name='autobackup-file-'+uuid+'-报告.txt'
  const path='/apps/Test/'+name
  const dlink='https://download.baidupcs.com/abc'
  const md5='a'.repeat(32)
  const item={fs_id:5,server_filename:name,path,size:32,md5}
  replies.push({list:[item,{fs_id:6,path:'/apps/Test/notes.txt',size:3},
    ...Array.from({length:98},(_,index)=>({fs_id:index+7,path:'/other/path',size:1}))]})
  const page=await invoke('list_file_backups',{folder:' Test '})
  expect(page.files.map(f=>f.name)).toEqual(['报告.txt'])
  expect(page.has_more).toBe(true)
  expect(page.names).toEqual(['报告.txt','notes.txt'])
  const args={folder:'Test',id:'5'}
  for (const bad of [{fs_id:6},{path:'/other/'+name},{size:42},{isdir:1},{md5:'b'.repeat(32)},
     {dlink:'https://pan.baidu.com:444/file'},{dlink:'https://x@pan.baidu.com/file'}]) {
    replies.push({list:[{...item,dlink,...bad}]})
    await expect(invoke('download_backup_file',args)).rejects.toBeTruthy()
  }
  expect(native.mock.calls.some(([cmd])=>cmd==='save')).toBe(false)
  replies.push({list:[{...item,dlink}]})
  expect(await invoke('download_backup_file',args)).toBe(true)
  expect(native).toHaveBeenLastCalledWith('save',expect.objectContaining({name:'报告.txt',size:32,checksum:md5}))
})

it('limits image previews to 32 MiB, prevents empty playback and uses native audio ranges',async()=>{
  const {invoke,login,replies,native}=setup()
  await login()
  for (const [name,size] of [['empty.mp4',0],['huge.jpg',33554433],['notes.txt',27],['music.flac',2000000]]) {
    const f={fs_id:1,path:'/'+name,size}
    replies.push({list:[f]},{list:[{...f,dlink:'https://d.pcs.baidu.com/f'}]})
    await invoke('drive_list',{directory:'/'})
    const preview=invoke('drive_preview',{id:'1',directory:'/'})
    if (name==='music.flac') await preview
    else await expect(preview).rejects.toBeTruthy()
  }
  expect(native.mock.calls.filter(([op])=>op==='mediaOpen')).toHaveLength(1)
})

it('checks a complete cloud configuration before restoring any data and keeps legacy URL bookmarks usable',async()=>{
  const {invoke,login,replies}=setup()
  await login()
  const args={folder:'Backup',id:'1'}
  const item={fs_id:1,size:500,path:'/apps/Backup/autobackup-config-'+uuid+'.json'}
  replies.push({list:[item]})
  await invoke('list_file_backups',args)
  const read=data=>{
    replies.push({list:[{...item,dlink:'https://pan.baidu.com/config'}]},{schema_version:2,...data})
    return invoke('read_cloud_config',args)
  }
  for (const bad of [{homepage:'http://ipc.localhost/'},{homepage:'http://127.0.0.1:1420/'},
    {bookmarks:[{url:'https://example.org/',category:'x'.repeat(33)}]},
    {bookmarks:['http://asset.localhost/']},{lan_display_name:'手'.repeat(33)}]) {
    await expect(read(bad)).rejects.toBeTruthy()
  }
  expect(await read({bookmarks:['https://example.org/'],lan_display_name:'a'.repeat(96)}))
    .toMatchObject({bookmarks:[{url:'https://example.org/',title:''}]})
})
