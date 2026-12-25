import { createDownloads } from './bt.mjs'
import { createUploader } from './backupUpload.mjs'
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
  const devices=()=>knownDevices(JSON.parse(storage.getItem('lan.known')||'[]'))
  const upload = createUploader(native, json, () => account, () => generation)
  const cloud = createCloudTargets(native, storage, () => account, upload)
  const downloads = createDownloads(native,storage)
  const updates = createUpdates(native)
  const scheduler = createScheduler(native, storage, invoke, cloud.sync)
  let loading, refresh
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
    await native('credentials',{text:JSON.stringify(next)})
    if (generation===rev) account=next
  }
  async function json(url, params, options = {}) {
    const text = await native('request', { url:url+'?'+form(params), ...options })
    const data = JSON.parse(text.replace(/"fs_id"\s*:\s*(\d+)/g,'"fs_id":"$1"'))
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
    const data = await disk(api+'file',{method:'list',dir,start,limit:100})
    const items = data.list.map(f => {
      const item = {id:String(f.fs_id), name:f.server_filename, size:f.size, folder:!!f.isdir}
      files.set(item.id, {...item,dir})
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
      case 'update_info': return updates.info()
      case 'check_update': return updates.check(a.actions)
      case 'install_update': return updates.save(a.build)
      case 'update_progress': return native('updateProgress')
      case 'reset_update': return native('cancelUpdate')
      case 'baidu_auth_status': return {status:account.access_token?'connected':pending?'pending':'idle',
        user_code:pending?.user_code??null,saved_app_key:account.appKey??null,error:null}
      case 'baidu_start_device_auth': {
        const rev = ++generation
        pending = undefined
        files.clear(); scheduler.stop(); await cloud.pauseAll()
        if (rev!==generation) return
        account = {appKey:a.appKey,secretKey:a.secretKey || (a.appKey===account.appKey && account.secretKey)}
        if (!account.secretKey) throw '请输入 Secret Key'
        await persist(account)
        if (rev!==generation) return
        const code = await json(oauth+'device/code',{client_id:a.appKey,response_type:'device_code',scope:'basic,netdisk'})
        if (rev===generation) pending = code
        return
      }
      case 'baidu_open_device_page': return native('open',{url:'https://openapi.baidu.com/device'})
      case 'baidu_poll_device_auth': {
        if (!pending) return
        const code = pending
        const data = await json(oauth+'token',{grant_type:'device_token',code:code.device_code,
          client_id:account.appKey,client_secret:account.secretKey})
        if (pending===code && data.access_token) {await persist(credentials(account,data)); if (code===pending) pending=undefined}
        return
      }
      case 'baidu_reset_auth':
        generation++; pending=undefined; files.clear(); scheduler.stop(); await cloud.pauseAll()
        await persist(a.forget?{}:{appKey:account.appKey,secretKey:account.secretKey})
        return
      case 'clear_system_log': return clearLog(storage)
      case 'read_system_log': return readLog(storage,a.offset)
      case 'write_system_log': return writeLog(storage,a)
      case 'television_mode': return false
      case 'windows_admin_status': return null
      case 'drive_thumbnail': {
        const item=files.get(a.id)
        if(!item||item.folder||item.dir!==a.directory||!/^[0-9]+$/.test(item.id)) throw '请刷新目录'
        const rev=generation
        const result=await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']',thumb:1})
        const encoded=await native('thumbnail',{url:thumbUrl(result.list[0],item)})
        if (rev!==generation || files.get(a.id)!==item || encoded.length>699052) throw '缩略图无效'
        const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))
        if(bytes.length>524288) throw '缩略图过大'
        return bytes.buffer
      }
      case 'drive_list': return list(a.directory,a.offset)
      case 'list_file_backups': {
        const {items,more}=await list(directory(a.folder),a.offset)
        const entries=items.filter(f=>!f.folder).map(f=>({...f,config:/^autobackup-config-[\da-f-]{36}\.json$/i.test(f.name),
          name:f.name.replace(/^autobackup-file-[\da-f-]{36}-/i,'')}))
        return {files:entries,names:entries.map(f=>f.name),has_more:more}
      }
      case 'drive_delete': {
        const item = files.get(a.id)
        if (!item || item.dir !== a.directory || item.name !== a.name || item.folder !== a.folder ||
            !item.dir.startsWith('/') || !item.name || /[\\/]/.test(item.name) ||
            [...item.dir.split('/'),item.name].some(part=>part==='.' || part==='..')) throw '文件信息已变化，请刷新目录'
        const path = (item.dir === '/' ? '' : item.dir) + '/' + item.name
        const result = await disk(api+'file',{method:'filemanager',opera:'delete'},
          {body:form({async:0,filelist:JSON.stringify([path])})})
        if (result.errno !== 0 || result.info?.some(row=>row.errno !== 0)) throw '删除失败，请刷新目录'
        files.delete(a.id)
        return
      }
      case 'drive_preview': return {ticket:a.id,url:(await download(a)).url}
      case 'drive_close': return
      case 'drive_download':
      case 'download_backup_file': {
        const saved=await native('save',await download(a))
        return command==='drive_download'?(saved?'已保存':'已取消'):saved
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
        const path=directory(a.folder)+'/autobackup-file-'+await native('uuid')+'-'+a.name
        if (rev!==generation) throw '账号已切换'
        return upload(path,{index:a.index},guard)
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
        files.clear()
        scheduler.stop()
        await cloud.pauseAll()
        if (generation!==rev+1) throw '账号已切换'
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
