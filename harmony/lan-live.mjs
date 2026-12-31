// The only shared identifiers are fresh pairing-local item IDs. Root handles
// stay on this device and child handles never survive the session.
import { token } from './lan-http.mjs'
import { safeName } from './lan-room.mjs'

const sections=['photos','files']
const storeKey=id=>'lan.library.'+id
const handle=value=>typeof value==='string'&&/^[a-z0-9-]{1,128}$/i.test(value)
const release=(call,root)=>call('libraryRelease',{root}).catch(()=>{})
function saved(storage,id){
  try{
    const rows=JSON.parse(storage.getItem(storeKey(id))||'[]')
    return Array.isArray(rows)?rows.filter(r=>sections.includes(r?.kind)&&handle(r.key)&&
      typeof r.name==='string'&&r.name===safeName(r.name)).slice(0,1024):[]
  }catch{return []}
}

export function forgetLibrary(storage,call,id){
  const roots=saved(storage,id)
  storage.removeItem(storeKey(id))
  return Promise.all(roots.map(row=>release(call,row.key)))
}

export const videoName=name=>/\.(mp4|m4v|mov|webm|mkv|3gpp?|avi|mpeg|mpg|ts|m2ts|flv|wmv)$/i.test(name)
export const offsetOK=value=>Number.isInteger(value)&&value>=0&&value<=0xffffffff
export function validPage(page,offset){
  return Array.isArray(page?.items)&&page.items.length<=60&&
    (page.next===null || (offsetOK(page.next)&&page.next>offset))
}
function rootItem(root,name,persistent){
  return {id:token(),name:safeName(name),folder:true,bytes:0,root,key:'',persistent}
}

export function lookup(lib,id){
  const item=lib.photos?.find(item=>item.id===id)??lib.files?.find(item=>item.id===id)
  if(item) return item
  for(const page of lib.pages.values()){
    const child=page.rows.find(item=>item.id===id)
    if(child) return child
  }
}

// Persist explicit, restorable grants only. Temporary attachments and
// non-persistent picker results always disappear on disconnection.
export function grantStore(call,storage,live){
  function persist(peer){
    if(!peer.trustId) return
    const roots=[]
    for(const kind of sections){
      for(const row of peer.library[kind]||[]){
        if(row.persistent) roots.push({kind,key:row.root,name:row.name})
      }
    }
    const key=storeKey(peer.trustId)
    if(!roots.length) storage.removeItem(key)
    else storage.setItem(key,JSON.stringify(roots))
  }
  async function restore(peer,lib){
    if(!peer.trustId) return
    const roots=saved(storage,peer.trustId)
    for(const {kind,key,name} of roots){
      if(!live(peer)) return
      const allowed=await call('libraryRestore',{root:key}).catch(()=>false)
      if(!live(peer)) return
      if(!allowed || lib[kind]?.length>=512){
        await release(call,key)
        continue
      }
      lib[kind]??=[]
      lib[kind].push(rootItem(key,name,true))
      lib.revision++
    }
    if(roots.length&&live(peer)) persist(peer)
  }
  async function choose(peer,lib,kind){
    const generation=lib.revision
    const chosen=await call('libraryChoose',{kind,persistent:!!peer.trustId})
    if(!chosen) return
    if(!handle(chosen.key)) throw '共享授权无效。'
    try{
      if(!live(peer)||lib.revision!==generation) throw '共享已更改，请重新选择。'
      if(lib[kind]?.length>=512) throw '共享项目过多。'
      const row=rootItem(chosen.key,chosen.name,!!peer.trustId&&chosen.persistent===true)
      const previous=lib[kind]
      lib[kind]=[...previous||[],row]
      try{if(row.persistent) persist(peer)}
      catch{lib[kind]=previous;throw '无法保存共享设置，请重试。'}
      lib.revision++
    }catch(error){
      await release(call,chosen.key)
      throw error
    }
  }
  function remove(lib,item,disconnect){
    if(!item.root) return call('discard',{id:item.id}).catch(()=>{})
    for(const [key,page] of lib.pages) if(page.root===item.root) lib.pages.delete(key)
    if(!disconnect||!item.persistent) return release(call,item.root)
  }
  return {persist,restore,choose,remove}
}

export async function pageOf(call,lib,query,metadata,live){
  const {id,offset}=query
  const parent=lookup(lib,id)
  if(!parent?.folder) throw 410
  const {root,key}=parent
  const page=await call('libraryPage',{root,key,offset})
  if(!live()||lookup(lib,id)!==parent||!validPage(page,offset)) throw 410
  const cacheKey=id+':'+offset
  const previous=lib.pages.get(cacheKey)?.rows||[]
  const seen=new Set()
  const rows=page.items.map(item=>{
    if(!handle(item.key)||seen.has(item.key)) throw 410
    seen.add(item.key)
    const row=metadata({...item,name:safeName(item.name),id:token()})
    const existing=previous.find(e=>e.key===item.key&&e.name===row.name&&e.bytes===row.bytes&&
      e.folder===row.folder&&e.video===row.video&&e.thumbnail===row.thumbnail)
    return existing||{...row,key:item.key,root}
  })
  lib.pages.delete(cacheKey)
  if(lib.pages.size>=128) lib.pages.delete(lib.pages.keys().next().value)
  lib.pages.set(cacheKey,{root,rows})
  return {items:rows.map(metadata),next:page.next}
}
