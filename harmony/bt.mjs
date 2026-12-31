import { source, transfer, metadata, part, base64, binary, CommitError, DiscoveryError } from './btProtocol.mjs'
import { sha1 } from '@noble/hashes/legacy'
import { bytesToHex } from '@noble/hashes/utils'
import { equalBytes } from '@noble/ciphers/utils'

const key='autobackup.bt.v1'
const chunk=128*1024
const max=4*1024*1024
const storageError='写入失败，请检查设备剩余空间后继续下载。'

export function createDownloads(native, storage) {
  let tasks
  const running=new Map()
  const save=()=>storage.setItem(key,JSON.stringify(tasks))
  const file=(id,op,kind,opts={})=>native('btFile',{id,op,kind,...opts})
  async function write(id,kind,data,offset=0,check=()=>{}) {
    for(let i=0;i<data.length;i+=chunk) {
      check()
      await file(id,'write',kind,{data:base64(data.subarray(i,i+chunk)), offset:offset+i})
    }
  }
  async function read(id,kind,offset=0,length=max) {
    let out
    let pos=0
    while(pos<length) {
      const size=Math.min(chunk,length-pos)
      const bytes=binary(await file(id,'read',kind,{offset:offset+pos,size}))
      if (!pos && (bytes.length<size || size===length)) return bytes
      out??=new Uint8Array(length)
      out.set(bytes,pos)
      pos+=bytes.length
      if(bytes.length<size) break
    }
    return out.subarray(0,pos)
  }
  async function load(row) {
    const data=await read(row.hash,'seed')
    const src=source(row.magnet?new TextDecoder().decode(data):data)
    if (src.key!==row.hash) throw '任务记录不一致'
    if (!src.meta && row.cached) {
      const cached=await read(row.hash,'info')
      if (bytesToHex(sha1(cached))===row.hash) src.meta=metadata(cached)
      else throw '种子元数据损坏，请删除任务后重新添加'
    }
    return src
  }
  function start(row) {
    if(running.size>=3 || running.has(row.hash)) throw '请等待其他任务结束后再开始'
    row.state='initializing'
    row.detail=''
    const id=row.hash, token={}
    const active=()=>running.get(id)===token && !token.cancelled
    const check=()=>{if(!active()) throw '已停止'}
    const call=async(op,options={})=>{
      if(op!=='close') check()
      const value=await native('torrent',{op,id,...options})
      check()
      return value
    }
    running.set(id,token)
    token.promise=(async()=>{
      const src=await load(row)
      check()
      // Verify the committed prefix, including after a crash during a write.
      // A concurrent task may persist all tasks while this one is being checked.
      let verified=0
      if(src.meta) {
        const {size,pieces,total}=src.meta
        for(let i=0;verified<Math.min(row.done,total);i++) {
          check()
          const n=Math.min(size,total-verified)
          const data=await read(id,'data',verified,n)
          if(data.length!==n||!equalBytes(sha1(data),pieces.subarray(20*i,20*i+20))) break
          verified+=n
        }
      }
      check()
      row.done=verified
      if(row.done && row.done===row.total) {row.finished=true;row.state='complete';return}
      row.state='live'
      await transfer(call,src,row,async bytes=>{
        check()
        if(src.info) {
          await write(id,'info',src.info,0,check)
          row.cached=true
          src.info=undefined
        }
        await write(id,'data',bytes,row.done,check)
        check()
        row.done+=bytes.length
        save()
      },active)
      check()
      row.finished=row.done===row.total && row.total>0
      row.state=row.finished?'complete':'error'
    })().catch(error=>{
      if (!token.cancelled) row.detail=error instanceof CommitError ? storageError :
        error instanceof DiscoveryError ? error.message :
        row.state==='initializing' ? '无法读取下载文件，请检查本机存储。' : ''
      row.state=token.cancelled?'paused':'error'
    }).finally(()=>{
      running.delete(id)
      try { save() } catch {
        row.detail='无法保存任务进度，请检查设备剩余空间。'
        if (!token.cancelled && !row.finished) row.state='error'
      }
    })
  }
  async function stop(row) {
    const job=running.get(row.hash)
    if (job) {
      job.cancelled=true
      await native('torrent',{id:row.hash,op:'close'}).catch(()=>{})
      await job.promise
    }
    if (!row.finished) row.state='paused'
  }

  return async a=>{
    tasks??=JSON.parse(storage.getItem(key)||'[]').map(row=>({...row,state:row.finished?'complete':'paused'}))
    if (a.action==='add') {
      let folder=''
      try { if (a.folder) folder=part(a.folder) }
      catch { throw '请输入单层子目录名称。' }
      if ([a.magnet,a.seedId,a.bytes].filter(Boolean).length!==1) throw '请输入磁力链接或选择一个种子文件。'
      if (tasks.length>=100 || running.size>=3) throw '下载任务已满，请暂停或移除其他任务'
      const data=a.seedId ? await read(a.seedId,'browser') :
        a.magnet ? new TextEncoder().encode(a.magnet) : Uint8Array.from(a.bytes||[])
      const src=source(a.magnet||data)
      if(tasks.some(t=>t.hash===src.key)) throw '此任务已添加'
      const row={hash:src.key,id:Math.max(0,...tasks.map(t=>t.id))+1,name:src.meta?.name||'磁力链接',
        folder,total:src.meta?.total||0,done:0,magnet:!!a.magnet,finished:false,mobile:true,state:'paused'}
      try { await write(src.key,'seed',data) }
      catch { throw storageError }
      tasks.push(row)
      try { save() } catch {
        tasks.pop()
        await file(src.key,'delete','data').catch(()=>{})
        throw storageError
      }
      start(row)
    } else if(a.action!=='list') {
      const row=tasks.find(t=>t.id===a.id)
      if(!row) throw '找不到该任务'
      if(a.action==='pause') await stop(row)
      else if(a.action==='resume' && !row.finished) start(row)
      else if(a.action==='delete') {
        await stop(row)
        await file(row.hash,'delete','data')
        tasks=tasks.filter(r=>r!==row)
      } else if(a.action==='export' && row.finished) {
        const src=await load(row)
        for(const f of src.meta.files) {
          const name=(row.folder?row.folder+'-':'')+f.name
          if(!await file(row.hash,'export','data',{...f,name})) throw '已取消导出'
        }
      } else throw '该操作不可用'
      save()
    }
    return tasks.map(({id,name,done,total,finished,state,mobile,detail})=>({id,name,done,total,finished,state,mobile,detail})).reverse()
  }
}
