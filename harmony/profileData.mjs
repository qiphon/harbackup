import { validName } from './lan-pair.mjs'
// Shared on-disk contract with ProfileFile.kt and src-tauri/src/baidu_auth.rs.
const bookmarkKey='browser.bookmarks'
const modes={images:'所有图片',videos:'所有视频',both:'所有图片和视频'}
const validText=v=>typeof v==='string' && v.trim() && !/[\x00-\x1f\x7f]/.test(v)
export function bookmarks(items) {
  if (!Array.isArray(items)) throw '书签格式无效'
  return items.map(item=>{
    const {title='',category='',url}=typeof item==='string'?{url:item}:item??{}
    if(typeof title!=='string'||typeof category!=='string'||[...title].length>120||
       [...category].length>32||!validText(url)) throw '书签格式无效'
    let parsed
    try { parsed=new URL(url) } catch { throw '书签地址无效' }
    if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||
      ['tauri.localhost','ipc.localhost','asset.localhost'].includes(parsed.hostname)) throw '书签地址无效'
    return {url,title,...(category?{category}:{})}
  })
}
const current=storage=>bookmarks(JSON.parse(storage.getItem(bookmarkKey)||'[]'))
export function history(storage) {
  const stored=JSON.parse(storage.getItem('profiles')||'{}')
  const entries=Object.entries(stored).map(([key,text])=>[
    /^\d{13}$/.test(key)?key:String(Date.parse(key)),text
  ]).filter(([id,text])=>/^\d{13}$/.test(id)&&typeof text==='string')
  return Object.fromEntries(entries.sort(([a],[b])=>Number(a)-Number(b)).slice(-10))
}
export function portableProfile(account,settings,storage,name) {
  const {folder,includeLogin,scopes=['files']}=settings
  const logged=includeLogin && !!account.access_token
  const expires_at=logged ? Math.floor((account.expires || 0)/1000) : 0
  const record={
    app:{client_id:account.appKey,client_secret:account.secretKey,
      redirect_uri:'http://127.0.0.1:8787/oauth/callback',directory:false},
    tokens:logged?{access_token:account.access_token,refresh_token:account.refresh_token||'',
      expires_in:Math.max(0,expires_at-Math.floor(Date.now()/1000))}:null,
    expires_at
  }
  let mode='off'
  // Only export the selected scope. A grant from one installation must never
  // authorize reading another phone's gallery.
  try {
    const saved=JSON.parse(storage.getItem('backup.schedule.v1') || 'null')
    if(saved?.libraryId && Object.prototype.hasOwnProperty.call(modes,saved.mode)) mode=saved.mode
  } catch { /* A broken schedule cannot prevent exporting the credentials. */ }
  return {version:2,folder,record,settings:{lan:name,mode,scopes,bookmarks:current(storage)}}
}
export function readProfile(data,portable,storage) {
  const settings=portable?data.settings:undefined
  let {login,folder,scopes,name}=data
  if (portable) {
    const {app,tokens,expires_at}=data.record??{}
    if (![1,2].includes(data.version??1) || !app || typeof app.directory!=='boolean' ||
        !Number.isSafeInteger(expires_at) || expires_at<0 || !Number.isSafeInteger(expires_at*1000)) throw '配置无效'
    if(app.directory) throw '仅支持设备码授权的配置，请在鸿蒙端重新授权'
    login={appKey:app.client_id,secretKey:app.client_secret}
    if(tokens!=null) {
      login.access_token=tokens.access_token
      login.refresh_token=tokens.refresh_token??''
      login.expires=expires_at*1000
      if(!validText(tokens.access_token)) throw '令牌无效'
    }
    if(settings!=null && !['images','videos','both','off'].includes(settings.mode)) throw '备份模式无效'
    name=settings?.lan
    scopes=settings?.scopes
  }
  if (!validText(folder) || !validText(login?.appKey) || !validText(login?.secretKey) ||
      (login.access_token!=null && !validText(login.access_token)) ||
      (login.refresh_token!=null && typeof login.refresh_token!=='string') ||
      (name!=null && !validName(name)) ||
      (scopes!=null && (!Array.isArray(scopes) || scopes.length>4 ||
       scopes.some(s=>!['files','folder','images','videos'].includes(s))))) throw '配置无效'
  const merged=new Map()
  if(settings?.bookmarks!=null) {
    for(const entry of [...current(storage),...bookmarks(settings.bookmarks)]) {
      if(!merged.has(entry.url)) merged.set(entry.url,entry)
    }
  }
  return {folder,login,scopes,name,mode:settings?.mode??'off',bookmarkCount:settings?.bookmarks?.length??0,apply() {
    if(name) storage.setItem('lan.name',name)
    if(merged.size) {
      storage.setItem(bookmarkKey,JSON.stringify([...merged.values()]))
      globalThis.dispatchEvent?.(new Event('bookmarks-restored'))
    }
  }}
}

export function restorePrompt(data) {
  const labels={files:'任意文件',folder:'文件夹',images:'图片',videos:'视频'}
  return [
    '恢复目录「'+data.folder+'」的设置并替换当前授权？',
    data.login.access_token?'包含登录信息。':'未包含登录信息，恢复后需要重新授权。',
    data.name && '局域网名称为「'+data.name+'」。',
    data.scopes && '手动备份范围为'+(data.scopes.map(key=>labels[key]).join('、')||'空')+'。',
    data.bookmarkCount>0 && '将按网址合并 '+data.bookmarkCount+' 条书签，保留本机已有条目。',
    modes[data.mode] && '相册备份范围为'+modes[data.mode]+'，需在自动备份中确认并授权后才会开始。',
    '自动备份将暂停，请重新选择文件夹和相册项目。'
  ].filter(Boolean).join('\n')
}
