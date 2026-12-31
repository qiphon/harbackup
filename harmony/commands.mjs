import { mutation } from './driveManagement.mjs'
import { isDriveText } from '../src/driveText.ts'
import { createDownloads } from './bt.mjs'
import { bookmarkTitle } from './browser.mjs'
import { browserAddress } from '../src/bookmarkStore.ts'
import { createCamera } from './lan-camera.mjs'
import { directory, withDirectory, NetdiskError } from './backupDirectory.mjs'
import { createUploader } from './backupUpload.mjs'
import { backupName, revisionKey } from './versions.mjs'
import { beginTransfer, clearTransfers, transfers } from './transfers.mjs'
import { createCloudTargets } from './cloud.mjs'
import { createUpdates } from './update.mjs'
import { createLan } from './lan.mjs'
import { clearLog, readLog, writeLog } from './log.mjs'
import { backgroundTasks, createManualBackup } from './manualBackup.mjs'
import { createScheduler } from './scheduler.mjs'
import { validatePreferences } from '../src/browserPreferences.ts'
import { parseEndpoint, parsePairCode } from '../src/lanPairing.ts'
import { seal, unseal } from './profile.mjs'
import { portableProfile, readProfile, restorePrompt, history, bookmarks } from './profileData.mjs'
import { validName } from './lan-pair.mjs'
import { isPhoto } from '../src/photo.ts'
const api = 'https://pan.baidu.com/rest/2.0/xpan/'
const oauth = 'https://openapi.baidu.com/oauth/2.0/'
const form = args => new URLSearchParams(args).toString()
const maxConfigBytes = 4 * 1024 * 1024
const configName = /^autobackup-config-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.json$/i
const originalName = name => name.replace(/^autobackup-file-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}-(?=.)/i,'')
const pathFor = (dir,name) => (dir==='/'?'':dir)+'/'+name
const validSegment = part => part && part!=='.' && part!=='..' && !/[\\/\x00-\x1f\x7f]/.test(part)
function home(value) {
  if (typeof value!=='string' || /[\s\\]/.test(value) || new TextEncoder().encode(value).length>4096) throw '首页地址无效'
  try { return browserAddress(link(value),4096) } catch { throw '首页地址无效' }
}
function link(url) {
  const parsed = new URL(url)
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw '链接无效'
  return parsed.href
}
function knownDevices(list=[]) {
  if (!Array.isArray(list) || list.length>32) throw '设备列表无效'
  return list.map(({name,ip})=>{
    if(!validName(name)||typeof ip!=='string'||ip.endsWith('.255')) throw '设备信息无效'
    parseEndpoint(ip+':1')
    return {name,ip}
  })
}
function thumbUrl(meta,item) {
  if(String(meta?.fs_id)!==item.id || meta.isdir!==0 ||
     meta.path!==(item.dir==='/'?'':item.dir)+'/'+item.name) throw '缩略图信息无效'
  for(const key of ['url2','url3','url1','url0']) {
    try {
      const url=new URL(link(meta.thumbs[key]))
      url.protocol='https:'
      if(!url.port && /(^|\.)(baidu|baidupcs)\.com$/.test(url.hostname)) return url.href
    } catch { /* Try the next size. */ }
  }
  throw '没有可用缩略图'
}
export function createCommands(native, storage = globalThis.localStorage, worker = false) {
  let account = {}, pending, generation = 0
  const files = new Map()
  const thumbnails = new Map()
  const thumbHints = new Map()
  let thumbBytes=0
  let mediaTicket, openAttempt=0
  function invalidate(id) {
    const cached=thumbnails.get(id)
    if (cached) thumbBytes-=cached.bytes.byteLength
    thumbnails.delete(id)
    thumbHints.delete(files.get(id))
    files.delete(id)
  }
  function resetSession() {
    files.clear()
    thumbnails.clear()
    thumbHints.clear()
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
  const background = backgroundTasks(native)
  const scheduler = createScheduler(native, storage, invoke, cloud.sync, background)
  const manual = createManualBackup(invoke,background,()=>generation)
  let loading, refresh, authError = null
  let writes = Promise.resolve()
  const pauseCode = '设备授权码已过期，请重新获取。'
  const renewalFailed = '续期失败，请检查网络后重试。已保留本机授权。'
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
    if (!account.access_token || !account.expires || account.expires>Date.now()+60000) return
    const rev=generation
    if (refresh?.rev===rev) return refresh.result
    const result=(async()=>{
      const expected=JSON.stringify(account)
      // A separate extension can rotate tokens while ArkWeb is suspended.
      const rotated = async () => {
        const latest=JSON.parse(await native('credentials',{}))
        if (rev!==generation) throw '账号已切换'
        if (JSON.stringify(latest)===expected) return false
        if (worker || latest.appKey!==account.appKey || !latest.access_token ||
            !(latest.expires>Date.now()+60000)) throw renewalFailed
        account=latest
        return true
      }
      if (account.refresh_token) {
        let reply
        try {
          reply=await json(oauth+'token',{grant_type:'refresh_token',refresh_token:account.refresh_token,
            client_id:account.appKey,client_secret:account.secretKey}, {}, true)
        } catch { /* A network failure is not a revocation. */ }
        if (rev!==generation) throw '账号已切换'
        if (reply?.access_token) {
          try { await persist(credentials(account,reply),expected) }
          catch (error) { if (!await rotated()) throw error }
          return
        }
        if (await rotated()) return
        if (!['invalid_grant','expired_token','invalid_client','invalid_refresh_token'].includes(reply?.error)) {
          if (account.expires>Date.now()) return
          throw renewalFailed
        }
      } else if (account.expires>Date.now()) return
      // A failed background grant must never clear credentials or sources.
      if (worker) throw renewalFailed
      const saved={appKey:account.appKey,secretKey:account.secretKey}
      await persist(saved,expected)
      if (rev!==generation) throw '账号已切换'
      generation++
      account=saved
      authError='百度网盘授权已失效，请重新授权。'
      resetSession()
      await cloud.pauseAll()
      throw '百度网盘授权已失效，请重新授权。'
    })()
    refresh={rev,result}
    try { await result } finally { if(refresh?.result===result) refresh=undefined }
  }
  async function persist(next,expected) {
    const rev=generation
    // A late token write must never restore a signed-out account.
    const job = writes.then(async () => {
      if (generation !== rev) throw '账号已切换'
      if (await native('credentials',{text:JSON.stringify(next),expected})===false) throw renewalFailed
    })
    writes = job.catch(()=>{})
    await job
    if (generation===rev) account=next
  }
  async function json(url, params, options = {}, polling=false) {
    const text = await native('request', { url:url+'?'+form(params), ...options })
    if (options.part!=null && text==='retry-part') throw '分片传输暂时中断'
    const data = JSON.parse(text.replace(/"fs_id"\s*:\s*(\d+)/g,'"fs_id":"$1"'))
    if (polling && data.error) return data
    if ((data.errno || data.error_code) && [data.errmsg,data.error_msg,data.error_description,data.error]
        .some(msg=>typeof msg==='string' && /uploadid/i.test(msg) && /expired|invalid|not found|过期|无效|不存在/i.test(msg)))
      throw '上传会话已过期'
    const code = data.errno || data.error_code
    if (code) {
      if (!Number.isSafeInteger(code)) throw '网盘返回的错误代码无效。'
      throw new NetdiskError(code)
    }
    if (data.error && !['authorization_pending','slow_down'].includes(data.error)) throw '百度网盘请求失败 ' + data.error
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
  async function list(dir, start=0, forUpload=false, guard, browse=false) {
    if (typeof dir!=='string' || !dir.startsWith('/') ||
        (dir!=='/' && !dir.slice(1).split('/').every(validSegment)) ||
        !Number.isSafeInteger(start) || start<0) throw '网盘目录或分页位置无效'
    const rev=generation
    const send = async (...args) => {
      await guard?.()
      if (generation!==rev) throw '账号已切换'
      return disk(...args)
    }
    const page = () => send(api+'file',{method:'list',dir,start,limit:100,order:'time',desc:1,...(browse ? {web:'web'} : {})})
    const data = forUpload && start===0 ? await withDirectory(send,dir,page) : await page()
    if (generation!==rev) throw '账号已切换'
    if (!Array.isArray(data.list)) throw '无法核对网盘目录，请重试。'
    const items = []
    if (browse) thumbHints.clear()
    for (const f of data.list) {
      const name=f.server_filename??f.path?.split('/').pop()
      if (!/^[1-9]\d*$/.test(f.fs_id) || typeof name!=='string' || !validSegment(name) ||
          (f.path!=null && f.path!==pathFor(dir,name))) continue
      const item = {id:String(f.fs_id), name, size:f.size, folder:!!f.isdir,
        modified:Number(f.server_mtime || f.local_mtime || 0)*1000}
      const original = archived.exec(item.name)?.[1]
      if (original) item.archivedName=original
      const previous=files.get(item.id)
      if (previous && (previous.dir!==dir || previous.name!==item.name || previous.size!==item.size ||
        previous.modified!==item.modified || previous.md5!==f.md5 || previous.folder!==item.folder)) invalidate(item.id)
      if (!files.has(item.id)) files.set(item.id, {...item,dir,md5:f.md5})
      // Never pass signed thumbnail links to the view or persist them.
      if (browse && !item.folder && f.thumbs && thumbHints.size<100) {
        const record = files.get(item.id)
        try { thumbHints.set(record,{url:thumbUrl(f,record),account,until:Date.now()+120000}) }
        catch { /* filemetas can supply a new thumbnail. */ }
      }
      items.push(item)
    }
    return {items,more:data.list.length===100}
  }
  async function download(a) {
    const item = files.get(a.id)
    if (!item || item.folder || item.dir !== (a.directory ?? directory(a.folder))) throw '请刷新目录'
    if (a.config && (!configName.test(item.name) || item.size>maxConfigBytes)) throw '无效配置'
    const result = await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']',dlink:1})
    const meta=result.list?.find(row=>String(row.fs_id)===item.id)
    if (files.get(a.id)!==item || !meta || meta.path!==pathFor(item.dir,item.name) ||
        meta.isdir || !Number.isSafeInteger(meta.size) || meta.size<0 || meta.size!==item.size ||
        (item.md5 && meta.md5 && item.md5.toLowerCase()!==meta.md5.toLowerCase())) throw '云端文件已变化，请刷新目录。'
    const url = new URL(link(meta.dlink))
    if (url.protocol!=='https:' || url.port || !/(^|\.)(baidu|baidupcs)\.com$/.test(url.hostname)) throw '下载地址无效'
    url.searchParams.set('access_token',account.access_token)
    const md5=meta.md5??item.md5
    return {url:url.href,name:item.name,size:item.size,checksum:/^[a-f\d]{32}$/i.test(md5)?md5.toLowerCase():undefined}
  }
  const name = () => storage.getItem('lan.name') || '鸿蒙设备'
  const camera = createCamera(native)
  const lan = createLan(native, storage, devices, name, background)
  return invoke
  async function invoke(command,a={},guard) {
    if (command.startsWith('baidu_') || command.startsWith('drive_') ||
        ['cloud_targets','media_backup','local_profile','upload_backup_batch','upload_backup_file','backup_configuration',
          'list_file_backups','download_backup_file','read_cloud_config'].includes(command)) {
      loading ??= native('credentials',{}).then(text=>{account=JSON.parse(text)}).catch(error=>{loading=undefined;throw error})
      await loading
    }
    if (command==='upload_backup_file' || command==='backup_configuration') await renew()
    if (command.startsWith('camera_')) return camera(command,a)
    if (lan.handles(command)) return lan.invoke(command, a, guard)
    switch(command) {
      case 'cloud_targets': return cloud.manage(a.request)
      case 'copy_lan_text': return native('copyText',{text:a.text})
      case 'bt_tasks': return downloads(a)
      case 'transfer_list': return transfers(native,downloads)
      case 'air_mouse': return native('airMouse',{mode:a.mode})
      case 'store_update': return native('storeUpdate')
      case 'browser_download_folder': return native('downloadFolder',{mode:a.mode})
      case 'open_download_folder': return native('openDownloadFolder')
      case 'update_info': return updates.info()
      case 'check_update': return updates.check(a.actions)
      case 'install_update': return updates.save(a.build)
      case 'update_progress': return native('updateProgress')
      case 'reset_update': return native('cancelUpdate')
      case 'baidu_auth_status': {
        expireCode()
        const rev=generation
        let renewalError=null
        try { await renew() } catch {
          if (rev===generation) renewalError=renewalFailed
        }
        const status=account.access_token?'connected':pending?'pending':'idle'
        return {status,user_code:pending?.user_code??null,
          saved_app_key:status==='idle'?account.appKey??null:null,error:authError??renewalError}
      }
      case 'baidu_start_device_auth': {
        expireCode()
        if (pending || account.access_token) throw '请先取消当前授权或断开连接。'
        const appKey=a.appKey?.trim()
        const secretKey=a.secretKey?.trim() || (appKey===account.appKey && account.secretKey)
        if (!appKey || !secretKey) throw '请输入百度开放平台的 App Key 和 Secret Key。'
        const rev = ++generation
        authError = null
        pending = undefined
        resetSession()
        await cloud.pauseAll()
        if (rev!==generation) return
        await persist({appKey,secretKey})
        if (rev!==generation) return
        const code = await json(oauth+'device/code',{client_id:appKey,response_type:'device_code',scope:'basic,netdisk'})
        const lifetime=Number(code.expires_in??600)
        if (!code.device_code || !code.user_code || !Number.isFinite(lifetime) || lifetime<=0) throw '无法获取设备授权码。'
        const delay = Math.max(5, Number(code.interval) || 5)*1000
        const now = Date.now()
        if (rev===generation) pending = { ...code, delay, next:now+delay,
          deadline:now+Math.min(1800,lifetime)*1000 }
        return
      }
      case 'baidu_open_device_page':
        expireCode()
        if (!pending) throw '请先获取设备授权码。'
        return native('open',{url:'https://openapi.baidu.com/device'})
      case 'baidu_poll_device_auth': return pollDevice()
      case 'baidu_reset_auth':
        generation++; pending=undefined; authError=null; resetSession()
        await Promise.all([cloud.pauseAll(),persist(a.forget||account.access_token?{}:{appKey:account.appKey,secretKey:account.secretKey})])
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
        const hint=thumbHints.get(item)
        thumbHints.delete(item)
        let encoded
        if (hint && hint.account===account && hint.until>Date.now()) {
          encoded=await native('thumbnail',{url:hint.url}).catch(()=>null)
          if (rev!==generation || files.get(a.id)!==item) throw '请刷新目录'
        }
        if (!encoded) {
          const result=await disk(api+'multimedia',{method:'filemetas',fsids:'['+item.id+']',thumb:1})
          encoded=await native('thumbnail',{url:thumbUrl(result.list[0],item)})
        }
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
      case 'drive_list': return list(a.directory,a.offset,false,undefined,true)
      case 'list_file_backups': {
        const {items,more}=await list(directory(a.folder),a.offset,a.forUpload===true,guard)
        const visible=items.filter(f=>!f.folder && !f.archivedName)
        const entries=visible.filter(f=>/^autobackup-(file|config)-/.test(f.name))
          .map(f=>({...f,config:configName.test(f.name),name:originalName(f.name)}))
        return {files:entries,names:visible.filter(f=>!f.name.startsWith('autobackup-config-')).map(f=>originalName(f.name)),has_more:more,
          versions:items.filter(f=>!f.folder && f.name.startsWith('autobackup-file-')).map(f=>revisionKey(f.name,f.size))}
      }
      case 'drive_manage':
      case 'drive_archive':
      case 'drive_restore':
      case 'drive_delete': {
        const change = command==='drive_manage' ? mutation(a.request) : null
        if (change?.action==='mkdir') {
          try {
            const created = await disk(api+'file',{method:'create'},
              {body:form({path:change.path,size:0,isdir:1,rtype:0,block_list:'[]'})})
            if (created.path!==change.path || created.isdir!==1) throw '新建目录失败，请刷新后检查。'
          } catch (error) {
            if ([-8,31061].includes(error?.code)) throw '同名文件或文件夹已存在。'
            throw error
          }
          return
        }
        if (change) a = a.request
        const item = files.get(a.id)
        if (!item || item.dir !== a.directory || item.name !== a.name || item.folder !== a.folder ||
            !item.dir.startsWith('/') || !item.name || /[\\/]/.test(item.name) ||
            [...item.dir.split('/'),item.name].some(part=>part==='.' || part==='..')) throw '文件信息已变化，请刷新目录'
        const path = (item.dir === '/' ? '' : item.dir) + '/' + item.name
        if (!/^[1-9]\d*$/.test(item.id)) throw '文件信息已变化，请刷新目录'
        const rev=generation
        const renamed = command==='drive_restore' ? item.archivedName :
          command==='drive_archive' && !item.archivedName ? 'HarBackup-trash-'+Date.now()+'-'+item.name : null
        if (!change && command!=='drive_delete' && (!renamed || ['.','..'].includes(renamed) ||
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
        const filelist = JSON.stringify([change?.entry ?? (renamed ? {path,newname:renamed} : path)])
        const opera = change?.action ?? (renamed ? 'rename' : 'delete')
        try {
          const result = await disk(api+'file',{method:'filemanager',opera},
            {body:form({async:0,ondup:'fail',filelist})})
          if (result.errno!==0 || ((change || command==='drive_delete' || result.info!=null) &&
              (!Array.isArray(result.info) || result.info.length!==1 || result.info[0]?.errno!==0)))
            throw '操作失败，请检查同名文件后刷新目录。'
        } catch (error) {
          if ([-8,31061].includes(error?.code)) throw '同名文件或文件夹已存在。'
          throw error
        }
        if (opera!=='copy') {
          invalidate(item.id)
          if (item.folder) for (const child of files.values())
            if (child.dir===path || child.dir.startsWith(path+'/')) invalidate(child.id)
        }
        return
      }
      case 'drive_text': {
        const item=files.get(a.id)
        if (!item || !isDriveText(originalName(item.name)) || item.folder || a.directory!==item.dir) throw '请重新选择文本文件。'
        if (!item.size) return new ArrayBuffer(0)
        const {url,size}=await download(a)
        const text=await native('driveText',{url,size})
        if (files.get(a.id)!==item || typeof text!=='string' || text.length>1398104) throw '文本读取失败，请刷新目录。'
        const binary=atob(text)
        if (binary.length!==Math.min(size,1048577)) throw '文本内容不完整。'
        return Uint8Array.from(binary,c=>c.charCodeAt(0)).buffer
      }
      case 'drive_preview': {
        const attempt=++openAttempt
        const file=await download(a)
        if (attempt!==openAttempt) throw '预览已取消'
        const photo=isPhoto(file.name)
        if (!file.size || (photo && file.size>32*1024*1024)) throw '空文件或图片超过 32 MiB，请下载后查看。'
        if (!photo && !/\.(mp4|m4v|mov|webm|ogv|mkv|3gp|mp3|m4a|aac|wav|flac|ogg|oga|opus|weba)$/i.test(file.name.trimEnd())) throw '格式不支持预览'
        if (!a.direct && ['480','720'].includes(a.quality) && /\.(mp4|m4v|mov|webm|ogv|mkv|3gp)$/i.test(file.name.trimEnd())) {
          const url='https://pcs.baidu.com/rest/2.0/pcs/file?'+form({method:'streaming',
            access_token:account.access_token,path:pathFor(a.directory,file.name),type:'M3U8_AUTO_'+a.quality})
          const ticket=await native('streamOpen',{url}).catch(()=>null)
          if (attempt!==openAttempt) {
            if (ticket) await native('mediaClose',{id:ticket}).catch(()=>{})
            throw '预览已取消'
          }
          if (typeof ticket==='string' && ticket.startsWith('https://harbackup.invalid/hls/')) {
            mediaTicket=ticket
            return {ticket,url:ticket,hls:true}
          }
        }
        if (!a.direct && !photo && (file.size>1048576 || /\.(mkv|mov|webm|ogv|3gp)$/i.test(file.name))) {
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
        if (command==='download_backup_file') file.name=originalName(file.name)
        const task=beginTransfer('网盘下载',file.name,file.size)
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
        const rev=generation
        const file=await download({...a,config:true})
        const text=await native('request',{...file,config:true})
        if (rev!==generation) throw '账号已切换'
        if (new TextEncoder().encode(text).length>maxConfigBytes) throw '配置超过 4 MiB'
        const data=JSON.parse(text)
        if (![1,2].includes(data.schema_version)) throw '不支持的配置版本'
        if (data.lan_display_name!=null && !validName(data.lan_display_name)) throw '设备名无效'
        return {browser:data.browser==null?undefined:validatePreferences(data.browser),
          lan_devices:knownDevices(data.lan_devices??[]),homepage:data.homepage == null ? undefined : home(data.homepage),
          lan_display_name:data.lan_display_name, bookmarks:data.bookmarks==null?undefined:bookmarks(data.bookmarks)}
      }
      case 'backup_configuration': {
        const rev=generation
        const path=directory(a.folder)+'/autobackup-config-'+await native('uuid')+'.json'
        if (rev!==generation) throw '账号已切换'
        const text=JSON.stringify({schema_version:a.bookmarks?2:1,authorization_mode:'device_code',
          browser:a.browser?validatePreferences(a.browser):undefined,lan_devices:devices(),
          homepage:a.homepage ? home(a.homepage) : undefined,lan_display_name:name(),
          bookmarks:a.bookmarks==null?undefined:bookmarks(a.bookmarks)})
        if (new TextEncoder().encode(text).length>maxConfigBytes) throw '配置超过 4 MiB'
        return upload(path,{text})
      }
      case 'upload_backup_batch':
        directory(a.folder)
        return manual.run(a)
      case 'stop_manual_backup': return manual.stop(a.id)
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
        if (a.mode !== 'off') directory(a.folder)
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
        if (typeof userAgent !== 'string' || /[^\x20-\x7e]/.test(userAgent) || userAgent.length > 512 ||
          (a.userAgent != null && !userAgent.trim())) throw 'UA 无效'
        const style=a.dotSize || a.dotColor ? validatePreferences({mode:'system',custom:'',color:a.dotColor,size:a.dotSize}) : null
        let url
        try { url = browserAddress(a.address) } catch { throw '请输入有效的 HTTP 或 HTTPS 网址。' }
        return native('open',{url,userAgent,...(a.desktopMode===true?{desktop:true}:{}),
          ...(style?{color:style.color,size:style.size}:{})})
      }
      case 'bookmark_title': return bookmarkTitle(native, a.address)
      case 'restore_cloud_name':
        if (!validName(a.name)) throw '设备名无效'
        storage.setItem('lan.name',a.name.trim())
        return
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
        if (!globalThis.confirm(restorePrompt(data))) return {done:false}
        generation++
        resetSession()
        await cloud.pauseAll()
        if (generation!==rev+1) throw '账号已切换'
        authError=null
        await persist(data.login)
        if (generation!==rev+1) throw '账号已切换'
        data.apply()
        return {done:true,folder:data.folder,scopes:data.scopes,mode:data.mode ?? 'off',hasLogin:!!account.access_token}
      }
      case 'plugin:app|exit': return native('exit')
      default: throw '此功能尚未适配鸿蒙'
    }
  }
}
