import { createDownloads } from './bt.mjs'
import { createUploader } from './backupUpload.mjs'
import { backupName, revisionKey } from './versions.mjs'
import { beginTransfer, clearTransfers, transfers } from './transfers.mjs'
import { createCloudTargets } from './cloud.mjs'
import { createUpdates } from './update.mjs'
import { createLan } from './lan.mjs'
import { clearLog, readLog, writeLog } from './log.mjs'
import { createScheduler } from './scheduler.mjs'
import { validatePreferences } from '../src/browserPreferences.ts'
import { parseEndpoint, parsePairCode } from '../src/lanPairing.ts'
import { seal, unseal } from './profile.mjs'
import { portableProfile, readProfile, history } from './profileData.mjs'
const api = 'https://pan.baidu.com/rest/2.0/xpan/'
const oauth = 'https://openapi.baidu.com/oauth/2.0/'
const form = args => new URLSearchParams(args).toString()
function directory(folder) {
  if (!folder || /[\\/:*?"<>|\x00-\x1f]/.test(folder) || /^\.+$/.test(folder)) throw '应用目录名无效'
  return '/apps/' + folder
}
function link(url) {
  const parsed = new URL(url)
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw '链接无效'
  return parsed.href
}
function knownDevices(list=[]) {
  if (!Array.isArray(list) || list.length>32) throw '设备列表无效'
  return list.map(({name,ip})=>{
    if(typeof name!=='string'||!name.trim()||name.length>96||typeof ip!=='string'||ip.endsWith('.255')) throw '设备信息无效'
    parseEndpoint(ip+':1')
    return {name,ip}
  })
}
function thumbUrl(meta,item) {
  if(String(meta?.fs_id)!==item.id || meta.isdir!==0 ||
     meta.path!==(item.dir==='/'?'':item.dir)+'/'+item.name) throw '缩略图信息无效'
  for(const key of ['url1','url2','url3','url0']) {
    try {
      const url=new URL(link(meta.thumbs[key]))
      url.protocol='https:'
      if(!url.port && /(^|\.)(baidu|baidupcs)\.com$/.test(url.hostname)) return url.href
    } catch { /* Try the next size. */ }
  }
  throw '没有可用缩略图'
}
export function createCommands(native, storage = globalThis.localStorage) {
  let account = {}, pending, generation = 0
  const files = new Map()
  const thumbnails = new Map()
  let thumbBytes=0
  let mediaTicket, openAttempt=0
  function invalidate(id) {
    const cached=thumbnails.get(id)
    if (cached) thumbBytes-=cached.bytes.byteLength
    thumbnails.delete(id)
    files.delete(id)
  }
  function resetSession() {
    files.clear()
    thumbnails.clear()
    thumbBytes=0
    clearTransfers()
    openAttempt++
    if (mediaTicket) void native('mediaClear').catch(()=>{})
    mediaTicket=undefined
    scheduler.stop()
  }
  const archived = /^HarBackup-trash-\d{13}-(.+)$/u
  const devices=()=>knownDevices(JSON.parse(storage.getItem('lan.known')||'[]'))
  const upload = createUploader(native, json, () => account, () => generation)
  const cloud = createCloudTargets(native, storage, () => account, upload)
  const downloads = createDownloads(native,storage)
  const updates = createUpdates(native)
  const scheduler = createScheduler(native, storage, invoke, cloud.sync)
  let loading, refresh, authError = null
  let writes = Promise.resolve()
  const pauseCode = '设备授权码已过期，请重新获取。'
  function expireCode() {
    if (pending && Date.now() >= pending.deadline) {
      pending = undefined
      authError = pauseCode
    }
  }
  async function pollDevice() {
    expireCode()
    const code = pending
    if (!code || code.busy || Date.now() < code.next) return
    code.busy = true
    try {
      const data = await json(oauth+'token',{grant_type:'device_token',code:code.device_code,
        client_id:account.appKey,client_secret:account.secretKey}, {}, true)
      expireCode()
      if (pending !== code) return
      if (data.access_token) {
        await persist(credentials(account,data))
        if (pending === code) pending = undefined
      } else if (data.error === 'slow_down') code.delay = Math.min(120000,code.delay+5000)
      else if (data.error !== 'authorization_pending') {
        pending = undefined
        authError = data.error === 'expired_token' ? pauseCode : '设备授权未成功，请重新获取授权码。'
      }
    } finally {
      code.busy = false
      code.next = Date.now()+code.delay
    }
  }
  const credentials = (login,data) => ({
    ...login, access_token:data.access_token, refresh_token:data.refresh_token || login.refresh_token,
    expires: data.expires_in > 0 ? Date.now()+Number(data.expires_in)*1000 : 0
  })
  async function renew() {
    if (!account.refresh_token || !account.expires || account.expires>Date.now()+60000) return
    const rev=generation
    if (refresh?.rev===rev) return refresh.result
    const result=(async()=>{
      const reply=await json(oauth+'token',{grant_type:'refresh_token',refresh_token:account.refresh_token,
        client_id:account.appKey,client_secret:account.secretKey})
      if(rev!==generation || !reply.access_token) throw '请重新授权百度网盘'
      await persist(credentials(account,reply))
    })()
    refresh={rev,result}
    try { await result } finally { if(refresh?.result===result) refresh=undefined }
  }
  async function persist(next) {
    const rev=generation
    // A late token write must never restore a signed-out account.
    const job = writes.then(async () => {
      if (generation !== rev) throw '账号已切换'
      await native('credentials',{text:JSON.stringify(next)})
    })
    writes = job.catch(()=>{})
    await job
    if (generation===rev) account=next
  }
  async function json(url, params, options = {}, polling=false) {
    const text = await native('request', { url:url+'?'+form(params), ...options })
    const data = JSON.parse(text.replace(/"fs_id"\s*:\s*(\d+)/g,'"fs_id":"$1"'))
    if (polling && data.error) return data
    if ((data.errno || data.error_code) && [data.errmsg,data.error_msg,data.error_description,data.error]
        .some(msg=>typeof msg==='string' && /uploadid/i.test(msg) && /expired|invalid|not found|过期|无效|不存在/i.test(msg)))
      throw '上传会话已过期'
    if (data.errno || data.error_code || data.error && !['authorization_pending','slow_down'].includes(data.error))
      throw '百度网盘请求失败 ' + (data.errno || data.error_code || data.error)
    return data
  }
  async function disk(endpoint, params, options) {
    if (!account.access_token) throw '请先登录'
    const rev = generation
    await renew()
    if (generation !== rev) throw '账号已切换'
    const result = await json(endpoint, {...params, access_token:account.access_token}, options)
    if (generation !== rev) throw '账号已切换'
    return result
  }
  async function list(dir, start=0) {
    const data = await disk(api+'file',{method:'list',dir,start,limit:100,order:'time',desc:1})
    const items = data.list.map(f => {
      const item = {id:String(f.fs_id), name:f.server_filename, size:f.size, folder:!!f.isdir,
        modified:Number(f.server_mtime || f.local_mtime || 0)*1000}
      const original = archived.exec(item.name)?.[1]
      if (original) item.archivedName=original
      const previous=files.get(item.id)
      if (previous && (previous.dir!==dir || previous.name!==item.name || previous.size!==item.size ||
        previous.modified!==item.modified || previous.md5!==f.md5 || previous.folder!==item.folder)) invalidate(item.id)
      if (!files.has(item.id)) files.set(item.id, {...item,dir,md5:f.md5})
      return item
    })
    return {items,more:items.length===100}
  }
  async function download(a) {
    const item = files.get(a.id)
    if (!item || item.folder || item.dir !== (a.directory ?? directory(a.folder))) throw '请刷新目录'
    if (a.config && (!/^autobackup-config-[\da-f-]{36}\.json$/i.test(item.name) || item.size>4194304)) throw '无效配置'
    const result = await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']',dlink:1})
    const url = new URL(result.list[0].dlink)
    if (url.protocol!=='https:' || !url.hostname.endsWith('.baidu.com')) throw '下载地址无效'
    url.searchParams.set('access_token',account.access_token)
    return {url:url.href,name:item.name,size:item.size}
  }
  const name = () => storage.getItem('lan.name') || '鸿蒙设备'
  const lan = createLan(native, storage, devices, name)
  return invoke
  async function invoke(command,a={},guard) {
    if (command.startsWith('baidu_') || command==='cloud_targets' || command==='media_backup' || command==='local_profile') {
      loading ??= native('credentials',{}).then(text=>{account=JSON.parse(text)}).catch(error=>{loading=undefined;throw error})
      await loading
    }
    if (command==='upload_backup_file' || command==='backup_configuration') await renew()
    if (lan.handles(command)) return lan.invoke(command, a, guard)
    switch(command) {
      case 'cloud_targets': return cloud.manage(a.request)
      case 'copy_lan_text': return native('copyText',{text:a.text})
      case 'bt_tasks': return downloads(a)
      case 'transfer_list': return transfers(native,downloads)
      case 'update_info': return updates.info()
      case 'check_update': return updates.check(a.actions)
      case 'install_update': return updates.save(a.build)
      case 'update_progress': return native('updateProgress')
      case 'reset_update': return native('cancelUpdate')
      case 'baidu_auth_status':
        expireCode()
        return {status:account.access_token?'connected':pending?'pending':'idle',
        user_code:pending?.user_code??null,saved_app_key:account.appKey??null,error:authError}
      case 'baidu_start_device_auth': {
        const rev = ++generation
        authError = null
        pending = undefined
        resetSession()
        await cloud.pauseAll()
        if (rev!==generation) return
        account = {appKey:a.appKey,secretKey:a.secretKey || (a.appKey===account.appKey && account.secretKey)}
        if (!account.secretKey) throw '请输入 Secret Key'
        await persist(account)
        if (rev!==generation) return
        const code = await json(oauth+'device/code',{client_id:a.appKey,response_type:'device_code',scope:'basic,netdisk'})
        if (!code.device_code || !code.user_code) throw '无法获取设备授权码。'
        const delay = Math.max(5, Number(code.interval) || 5)*1000
        const now = Date.now()
        if (rev===generation) pending = { ...code, delay, next:now+delay,
          deadline:now+Math.max(1, Number(code.expires_in) || 600)*1000 }
        return
      }
      case 'baidu_open_device_page': return native('open',{url:'https://openapi.baidu.com/device'})
      case 'baidu_poll_device_auth': return pollDevice()
      case 'baidu_reset_auth':
        generation++; pending=undefined; authError=null; resetSession()
        await Promise.all([cloud.pauseAll(),persist(a.forget?{}:{appKey:account.appKey,secretKey:account.secretKey})])
        return
      case 'clear_system_log': return clearLog(storage)
      case 'read_system_log': return readLog(storage,a.offset)
      case 'write_system_log': return writeLog(storage,a)
      case 'television_mode': return false
      case 'windows_admin_status': return null
      case 'drive_thumbnail': {
        const item=files.get(a.id)
        if(!item||item.folder||item.dir!==a.directory||!/^[0-9]+$/.test(item.id)) throw '请刷新目录'
        const cached=thumbnails.get(a.id)
        if (cached) {
          thumbnails.delete(a.id)
          thumbBytes-=cached.bytes.byteLength
          if (cached.until>Date.now()) {
            thumbnails.set(a.id,cached)
            thumbBytes+=cached.bytes.byteLength
            return cached.bytes.slice(0)
          }
        }
        const rev=generation
        const result=await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']',thumb:1})
        const encoded=await native('thumbnail',{url:thumbUrl(result.list[0],item)})
        if (rev!==generation || files.get(a.id)!==item || encoded.length>699052) throw '缩略图无效'
        const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))
        if(bytes.length>524288) throw '缩略图过大'
        if (bytes.length && !thumbnails.has(a.id)) {
          thumbnails.set(a.id,{bytes:bytes.buffer.slice(0),until:Date.now()+300000})
          thumbBytes+=bytes.byteLength
          while (thumbBytes>8*1024*1024 || thumbnails.size>96) {
            const oldest=thumbnails.keys().next().value
            thumbBytes-=thumbnails.get(oldest).bytes.byteLength
            thumbnails.delete(oldest)
          }
        }
        return bytes.buffer
      }
      case 'drive_list': return list(a.directory,a.offset)
      case 'list_file_backups': {
        const {items,more}=await list(directory(a.folder),a.offset)
        const entries=items.filter(f=>!f.folder && !f.archivedName).map(f=>({...f,config:/^autobackup-config-[\da-f-]{36}\.json$/i.test(f.name),
          name:f.name.replace(/^autobackup-file-[\da-f-]{36}-/i,'')}))
        return {files:entries,names:entries.map(f=>f.name),has_more:more,
          versions:items.filter(f=>!f.folder && f.name.startsWith('autobackup-file-')).map(f=>revisionKey(f.name,f.size))}
      }
      case 'drive_archive':
      case 'drive_restore':
      case 'drive_delete': {
        const item = files.get(a.id)
        if (!item || item.dir !== a.directory || item.name !== a.name || item.folder !== a.folder ||
            !item.dir.startsWith('/') || !item.name || /[\\/]/.test(item.name) ||
            [...item.dir.split('/'),item.name].some(part=>part==='.' || part==='..')) throw '文件信息已变化，请刷新目录'
        const path = (item.dir === '/' ? '' : item.dir) + '/' + item.name
        if (!/^[1-9]\d*$/.test(item.id)) throw '文件信息已变化，请刷新目录'
        const rev=generation
        const renamed = command==='drive_restore' ? item.archivedName :
          command==='drive_archive' && !item.archivedName ? 'HarBackup-trash-'+Date.now()+'-'+item.name : null
        if (command!=='drive_delete' && (!renamed || ['.','..'].includes(renamed) ||
            new TextEncoder().encode(renamed).length>255)) throw '无法安全重命名，请检查文件名长度。'
        // Filemanager accepts paths, so verify the selected remote identity immediately before mutation.
        const meta = await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']'})
        const fresh = meta.list?.length===1 ? meta.list[0] : null
        if (generation!==rev || files.get(item.id)!==item || !fresh || String(fresh.fs_id)!==item.id ||
            fresh.path!==path || fresh.isdir!==Number(item.folder) ||
            (!item.folder && fresh.size!=null && fresh.size!==item.size) ||
            (item.md5 && fresh.md5 && item.md5!==fresh.md5) ||
            (item.modified && fresh.server_mtime && item.modified!==fresh.server_mtime*1000)) {
          invalidate(item.id)
          throw '云端文件已变化，操作已取消，请刷新目录。'
        }
        const filelist = JSON.stringify(renamed ? [{path,newname:renamed}] : [path])
        const result = await disk(api+'file',{method:'filemanager',opera:renamed?'rename':'delete'},
          {body:form({async:0,ondup:'fail',filelist})})
        if (result.errno!==0 || result.info?.some(row=>row.errno!==0)) throw '操作失败，请检查同名文件后刷新目录。'
        invalidate(item.id)
        return
      }
      case 'drive_preview': {
        const attempt=++openAttempt
        const file=await download(a)
        if (attempt!==openAttempt) throw '预览已取消'
        if (!a.direct && /\.(mp4|m4v|mov|webm)$/i.test(file.name) && file.size>1048576) {
          const ticket=await native('mediaOpen',file).catch(()=>null)
          if (typeof ticket==='string' && ticket.startsWith('https://harbackup.invalid/')) {
            if (attempt!==openAttempt) {
              await native('mediaClose',{id:ticket}).catch(()=>{})
              throw '预览已取消'
            }
            mediaTicket=ticket
            return {ticket,url:ticket,segmented:true}
          }
        }
        return {ticket:a.id,url:file.url}
      }
      case 'drive_close':
        if (mediaTicket && mediaTicket===a.ticket) {
          mediaTicket=undefined
          await native('mediaClose',{id:a.ticket})
        }
        return
      case 'drive_download':
      case 'download_backup_file': {
        const file=await download(a)
        const task=beginTransfer('网盘下载',file.name.replace(/^autobackup-file-[\da-f-]{36}-/i,''),file.size)
        try {
          const saved=await native('save',{...file,id:task.id})
          task.finish(saved?'已完成':'已取消')
          return command==='drive_download'?(saved?'已保存':'已取消'):saved
        } catch (error) {
          task.finish('失败')
          throw error
        }
      }
      case 'read_cloud_config': {
        const data=JSON.parse(await native('request',await download({...a,config:true})))
        if (![1,2].includes(data.schema_version)) throw '不支持的配置版本'
        if (data.lan_display_name!=null && (typeof data.lan_display_name!=='string'||data.lan_display_name.length>64)) throw '设备名无效'
        if (data.bookmarks!=null) {
          if (!Array.isArray(data.bookmarks)) throw '书签格式无效'
          for (const entry of data.bookmarks) link(typeof entry==='string'?entry:entry.url)
        }
        return {browser:data.browser==null?undefined:validatePreferences(data.browser),
          lan_devices:knownDevices(data.lan_devices??[]),homepage:data.homepage == null ? undefined : link(data.homepage),lan_display_name:data.lan_display_name, bookmarks:data.bookmarks}
      }
      case 'backup_configuration': {
        const rev=generation
        const path=directory(a.folder)+'/autobackup-config-'+await native('uuid')+'.json'
        if (rev!==generation) throw '账号已切换'
        return upload(path,{text:JSON.stringify({schema_version:a.bookmarks?2:1,authorization_mode:'device_code',
          browser:a.browser?validatePreferences(a.browser):undefined,lan_devices:devices(),
          homepage:a.homepage ? link(a.homepage) : undefined,lan_display_name:name(),bookmarks:a.bookmarks})})
      }
      case 'upload_backup_file': {
        if (!a.name || /[\\/]/.test(a.name)) throw '文件名无效'
        const rev=generation
        const dir=directory(a.folder)
        await guard?.()
        const prepared=await native('hash',{index:a.index})
        if (rev!==generation) throw '账号已切换'
        const basename=backupName(a.name,prepared.digest)
        const key=revisionKey(basename,prepared.size)
        if (a.versions?.has(key)) return null
        const task=beginTransfer(a.index<0?'自动备份':'上传',a.name,prepared.size)
        try {
          const result=await upload(dir+'/'+basename,{index:a.index},guard,account.access_token,prepared,task.progress)
          a.versions?.add(key)
          task.finish('已完成')
          return result
        } catch (err) {
          task.finish(err==='wifi'||err==='paused'?'已暂停':'失败')
          throw err
        }
      }
      case 'supports_mac_folder_backup': return false
      case 'supports_file_backup': return true
      case 'select_backup_sources': return native('pick',a)
      case 'media_backup':
        return scheduler.configure(a)
      case 'backup_permissions': case 'browser_bookmarks': return null
      case 'lan_scan_pair': {
        const code=await native('scanRoom')
        if (code.startsWith('autobackup://pair/')) {
          parsePairCode(code)
          return code
        }
        if(!/^http:\/\/[0-9.]+:[0-9]+\/\?code=[0-9a-f]{12}$/i.test(code)) throw '请扫描对方「浏览器互传」二维码'
        return invoke('lan_send',{link:code})
      }
      case 'lan_send': {
        const u = new URL(link(a.link))
        const room=u.pathname==='/' && /^\?code=[\da-f]{12}$/i.test(u.search)
        if (u.protocol!=='http:' || !u.port || u.hash ||
          !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(u.hostname) ||
          !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || (!room && (u.search || !/^\/[0-9a-f]{32}$/i.test(u.pathname)))) throw '局域网邀请无效'
        return native('open',{url:u.href})
      }
      case 'open_browser': {
        const userAgent = a.userAgent || ''
        if (typeof userAgent !== 'string' || /[^\x20-\x7e]/.test(userAgent) || userAgent.length > 2048) throw 'UA 无效'
        const style=a.dotSize || a.dotColor ? validatePreferences({mode:'system',custom:'',color:a.dotColor,size:a.dotSize}) : null
        return native('open',{url:link(a.address),userAgent,...(style?{color:style.color,size:style.size}:{})})
      }
      case 'bookmark_title': return new URL(link(a.address)).hostname
      case 'restore_cloud_name': storage.setItem('lan.name',a.name.trim()); return
      case 'restore_lan_devices': {
        const merged=new Map(devices().map(d=>[JSON.stringify(d),d]))
        for(const d of knownDevices(a.devices)) merged.set(JSON.stringify(d),d)
        storage.setItem('lan.known',JSON.stringify(knownDevices([...merged.values()])))
        return
      }
      case 'browser_downloads': return native('downloads')
      case 'cancel_browser_download': return native('cancelDownload',{id:a.id})
      case 'retry_browser_download': return native('retryDownload',{id:a.id})
      case 'profile_history': return Object.keys(history(storage)).reverse()
      case 'local_profile': {
        const rev=generation
        if (pending) throw '请先取消设备码授权'
        if (a.action==='export') {
          directory(a.folder)
          if (!account.appKey || !account.secretKey) throw '请先配置百度网盘'
          const data=portableProfile(account,a,storage,name())
          const text=await seal(data,a.password,true)
          if (rev!==generation) throw '账号已切换'
          if (!await native('writeProfile',{text})) return {done:false}
          try {
            const entries = Object.entries(history(storage)).slice(-9)
            entries.push([String(Date.now()),text])
            storage.setItem('profiles',JSON.stringify(Object.fromEntries(entries)))
          } catch { return {done:true,remembered:false} }
          return {done:true,remembered:true}
        }
        if (!['history','import'].includes(a.action)) throw '操作无效'
        const text=a.action==='history'?history(storage)[a.historyId]:await native('readProfile')
        if (!text) return {done:false}
        const data=readProfile(await unseal(text,a.password),text.startsWith('AB1:'),storage)
        directory(data.folder)
        if (rev!==generation) throw '账号已切换'
        if (!globalThis.confirm('恢复目录 '+data.folder+' 的设置并替换当前授权？书签按网址合并，自动备份将暂停，请重新选择文件夹和相册。')) return {done:false}
        generation++
        resetSession()
        await cloud.pauseAll()
        if (generation!==rev+1) throw '账号已切换'
        authError=null
        await persist(data.login)
        if (generation!==rev+1) throw '账号已切换'
        data.apply()
        return {done:true,folder:data.folder,scopes:data.scopes,mode:'off',hasLogin:!!account.access_token}
      }
      case 'plugin:app|exit': return native('exit')
      default: throw '此功能尚未适配鸿蒙'
    }
  }
}
