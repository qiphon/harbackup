import { backgroundTasks } from './manualBackup.mjs'
import { writeLog } from './log.mjs'

const mobileKey = 'backup.allowMobile'
const folderKey = 'backup.schedule.v1'
const hour = 3600000
const minute = 60000
const albumModes = ['images','videos','both']

// The manifest is committed last. Two alternating sets of 100-key blocks
// prevent a crash during a rescan from replacing the previous queue halfway.
// A key is the native hash of an authorized URI. Never reopen a stored path,
// persist an index or use queue membership as proof of a successful upload.
const blockId = (side,index) => 'block-' + (index*2+side)
async function queueHead(call) {
  const text = await call('backupQueue',{id:'pending'})
  if (typeof text === 'string' && text) {
    try {
      const {side,count} = JSON.parse(text)
      if ((side===0 || side===1) && Number.isInteger(count) && count>0 && count<=50000) return {side,count}
    } catch { /* The new scan is always authoritative. */ }
  }
  return {side:1,count:0}
}
async function clearQueue(call,head) {
  await call('backupQueue',{id:'pending',text:''})
  for (let i=0; i<head.count; i++) await call('backupQueue',{id:blockId(head.side,i),text:''})
}
async function prioritize(items,call) {
  const head=await queueHead(call)
  if (!items.length) {
    if (head.count) await clearQueue(call,head)
    return {items}
  }
  // Picker clients predating stable handles remain usable in the foreground.
  if (items.some(row=>!/^[a-f0-9]{64}$/.test(row.key))) return {items}
  const byKey = new Map(items.map(row=>[row.key,row]))
  const ordered=[]
  for (let i=0; i<head.count; i++) {
    const text=await call('backupQueue',{id:blockId(head.side,i)})
    for (const key of (text||'').split(',')) {
      const item=byKey.get(key)
      if (item) { ordered.push(item); byKey.delete(key) }
    }
  }
  for (const item of byKey.values()) ordered.push(item)
  const side=1-head.side, blocks=[]
  for (let i=0; i<ordered.length; i+=100) {
    const keys=ordered.slice(i,i+100).map(row=>row.key)
    await call('backupQueue',{id:blockId(side,blocks.length),text:keys.join(',')})
    blocks.push(new Set(keys))
  }
  await call('backupQueue',{id:'pending',text:JSON.stringify({side,count:blocks.length})})
  for (let i=0; i<head.count; i++) await call('backupQueue',{id:blockId(head.side,i),text:''})
  let pending=ordered.length
  return {items:ordered, async done(index) {
    const block=Math.floor(index/100)
    blocks[block].delete(ordered[index].key)
    await call('backupQueue',{id:blockId(side,block),text:Array.from(blocks[block]).join(',')})
    if (!--pending) await call('backupQueue',{id:'pending',text:''})
    return pending
  }}
}

export function createScheduler(native, storage, invoke, sync, tasks = backgroundTasks(native)) {
  let version = 0, next = 0, retries = 0, running = false, restored = false
  let schedule = {mode:'off',message:'请选择要定时备份的文件夹或相册项目。'}
  let missingGrant, worker = false, registration, work, lastResult = 0
  let mutations = Promise.resolve()
  const enabled = () => !!(schedule.treeName || schedule.mediaCount || schedule.libraryId)
  const allowMobile = () => {
    try { return storage?.getItem(mobileKey) === 'true' } catch { return false }
  }

  // Serialize picker, activation and revocation, including an account switch
  // while the system picker is open. Never send the folder URI to ArkWeb.
  function serialize(action) {
    const task = mutations.then(action)
    mutations = task.catch(()=>{})
    return task
  }
  function mutate(action,args) {
    return serialize(()=>native(action,args))
  }
  function remember() {
    const {id,mediaId,libraryId,mode,folder,lastCheck,lastUpload,pending} = schedule
    const text=id || mediaId || libraryId ? JSON.stringify({id,mediaId,libraryId,mode,folder,lastCheck,lastUpload,pending}) : ''
    try { storage.setItem(folderKey,text) } catch { /* Native grants remain available until revoked. */ }
    if (worker) return
    const before=version
    void mutate('scheduleWork',{text,allowMobile:allowMobile()}).then(result=>{
      if (before===version) registration=text && result===false ? '系统未能安排后台检查，将在前台继续。' : undefined
    }).catch(()=>{})
  }
  function resetTimer() {
    version++
    next = retries = 0
  }
  function stop() {
    resetTimer()
    restored = true
    missingGrant = undefined
    schedule = {mode:'off',message:'已停止自动备份。'}
    if (!worker) void mutate('stopWorkOnce')
    remember()
    void mutate('forgetFolder')
    void mutate('forgetMedia')
    void mutate('forgetLibrary')
    if (!worker) void serialize(async()=>clearQueue(native,await queueHead(native)))
  }
  async function restore(folder) {
    const before = version
    restored = true
    try {
      const saved = JSON.parse(storage.getItem(folderKey) || 'null')
      if (!saved?.id && !saved?.mediaId && !saved?.libraryId) return
      if (saved.folder !== folder) return stop()
      // A revoked grant must not cancel the other, independently selected sources.
      const treeName = saved.id ? await mutate('restoreFolder',{id:saved.id}).catch(()=>undefined) : undefined
      if (version !== before) return
      const mediaCount = saved.mediaId ? Number(await mutate('restoreMedia',{id:saved.mediaId}).catch(()=>0)) : 0
      if (version !== before) return
      const library = saved.libraryId ? await mutate('restoreLibrary',{id:saved.libraryId}).catch(()=>'') : ''
      if (version !== before) return
      const authorized = albumModes.includes(library) && library === saved.mode
      if (!treeName && !(mediaCount > 0) && !authorized) throw 'grant'
      const {lastCheck,lastUpload,pending} = saved
      schedule = {folder,lastCheck,lastUpload,mode:'off',message:'已恢复授权，等待下次检查'}
      if (!worker && Number.isInteger(pending)) schedule.pending=pending
      if (treeName) Object.assign(schedule,{treeName,id:saved.id})
      else if (saved.id) {
        missingGrant = 'pickFolder'
        schedule.warning = '文件夹授权已失效，请重新选择文件夹。'
        void mutate('forgetFolder')
      }
      if (mediaCount > 0) Object.assign(schedule,{mediaCount,mediaId:saved.mediaId})
      else if (saved.mediaId) {
        missingGrant = 'pickMedia'
        schedule.warning = '相册授权已失效，请重新选择相册项目。'
        void mutate('forgetMedia')
      }
      if (authorized) Object.assign(schedule,{mode:library,libraryId:saved.libraryId})
      else if (saved.libraryId) {
        missingGrant='library'
        schedule.warning='系统相册授权已失效，请重新确认图片或视频范围。'
        void mutate('forgetLibrary')
      }
      remember()
      next = Math.min(Date.now()+hour,(lastCheck || 0)+hour)
      if ((await queueHead(native).catch(()=>({count:0}))).count && version===before) next=0
    } catch {
      if (version === before) {
        stop()
        schedule.message = '备份授权已失效，请重新选择。'
        schedule.warning = schedule.message
      }
    }
  }
  function applyWork(manual) {
    if (!work || !enabled()) return
    const updated=work.updatedAt || work.lastCheck || 0
    if (!work.running && updated>Math.max(lastResult,schedule.lastCheck || 0)) {
      lastResult=updated
      if (work.message) schedule.message=work.message
      if (Number.isInteger(work.pending)) schedule.pending=work.pending
      if (work.lastUpload>(schedule.lastUpload || 0)) schedule.lastUpload=work.lastUpload
      if (work.lastCheck>(schedule.lastCheck || 0)) {
        schedule.lastCheck=work.lastCheck
        if (!manual && !schedule.pending) next=Math.min(Date.now()+hour,work.lastCheck+hour)
      }
      remember()
    }
    // A notification may have launched a fresh process. The queue survives a
    // pause, but cannot trigger an automatic retry until the next check.
    if (!manual && work.resumeAfter>Date.now()) {
      next=Math.max(next,work.resumeAfter)
      schedule.message='已停止本次自动备份，下次检查将继续。'
    }
  }
  async function configure({mode,folder,defer,worker:fromWorker}) {
    if (fromWorker) worker=true
    const manual = !worker && mode === 'check'
    if (!worker && !running && mode && !['check','notifications','stopOnce'].includes(mode)) {
      work = await native('workStatus').catch(()=>undefined)
      if (work?.running) await mutate('stopWorkOnce')
    }
    if (mode === 'off') {
      stop()
      await mutations
    } else if (!restored) await restore(folder)
    if (enabled() && schedule.folder !== folder) {
      // Only a confirmed settings change may retarget an existing grant.
      if (mode === 'destination') {
        resetTimer()
        schedule = {...schedule,folder,lastUpload:undefined,lastCheck:undefined,message:'已更换网盘目录，等待检查。'}
        remember()
      } else stop()
    }
    if (mode === 'allowMobile' || mode === 'wifiOnly') {
      storage.setItem(mobileKey,String(mode === 'allowMobile'))
      resetTimer()
      remember()
    } else if (mode === 'notifications') {
      await mutate('workNotify')
    } else if (mode === 'stopOnce') {
      resetTimer()
      next = Date.now()+hour
      schedule.message = '已停止本次自动备份，下次检查将继续。'
      if (!worker) await mutate('stopWorkOnce',{pause:true})
    } else if (mode === 'check' && enabled() && !running) {
      next = retries = 0
    } else if (albumModes.includes(mode)) {
      const before=version
      const grant=await mutate('autoLibrary',{mode}).catch(()=>null)
      if (before!==version) return
      if (grant?.name!==mode || !grant.id) throw '未能访问系统相册。请在系统设置中允许访问照片和视频，或改为手选项目。'
      resetTimer()
      schedule={...schedule,folder,mode,libraryId:grant.id,lastCheck:undefined,message:'等待首次相册检查'}
      if (!missingGrant || missingGrant==='library') {
        missingGrant=undefined
        delete schedule.warning
      }
      remember()
    } else if (mode === 'mediaOff') {
      resetTimer()
      schedule={...schedule,mode:'off',libraryId:undefined,message:'已关闭整库备份。'}
      remember()
      await mutate('forgetLibrary')
    } else if (mode === 'pickFolder' || mode === 'pickMedia') {
      const before = version
      const media = mode === 'pickMedia'
      const grant = await mutate(media ? 'autoMedia' : 'autoFolder')
      const label = typeof grant === 'string' ? grant : grant?.name
      if (label && before === version) {
        resetTimer()
        const update = media ? {mediaCount:Number(label),mediaId:grant.id} : {treeName:label,id:grant.id}
        schedule = {...schedule,...update,folder,lastCheck:undefined,message:'等待首次检查'}
        if (!missingGrant || mode === missingGrant) {
          missingGrant = undefined
          delete schedule.warning
        }
        remember()
      }
    } else if (mode === 'removeFolder' || mode === 'removeMedia') {
      resetTimer()
      const media = mode === 'removeMedia'
      const update = media ? {mediaCount:0,mediaId:undefined} : {treeName:undefined,id:undefined}
      schedule = {...schedule,...update,message:media?'已移除相册选择。':'已移除文件夹。'}
      remember()
      await mutate(media ? 'forgetMedia' : 'forgetFolder')
    } else if (mode && mode !== 'off' && mode !== 'check' && mode !== 'destination') throw '请通过系统选择器指定备份范围'
    if (!enabled() && ['mediaOff','removeFolder','removeMedia'].includes(mode)) {
      schedule.pending=0
      await serialize(async()=>clearQueue(native,await queueHead(native)))
    }
    await mutations
    if (!worker && !running) {
      work = await native('workStatus').catch(()=>undefined)
      applyWork(manual)
      await mutations
    }
    if (enabled() && !running && !work?.running && Date.now() >= next && (worker || !globalThis.document?.hidden)) {
      const scan = run(folder,manual)
      // ArkWeb must remain responsive to the user changing sources or network
      // policy while a long scan is in progress. Status calls never start a second scan.
      if (!defer) await scan
    }
    const {id,mediaId,libraryId,...status} = schedule
    if (work?.running && work.message) {
      status.message = work.message
      if (Number.isInteger(work.pending)) status.pending=work.pending
      if (work.lastUpload>(status.lastUpload || 0)) status.lastUpload=work.lastUpload
      if (work.lastCheck>(status.lastCheck || 0)) status.lastCheck=work.lastCheck
    }
    return {...status,running:running || !!work?.running,allowMobile:allowMobile(),
      notifications:work?.notifications,registration}
  }
  async function run(folder,manual) {
    running = true
    schedule.message = '正在检查本地文件…'
    const current = version
    let background = false, acquired = false
    const guard = async () => {
      if (current !== version) throw 'paused'
      if (acquired && (await native('workActive'))===false) throw 'stopped'
      if (!worker && globalThis.document?.hidden && (!background || !await native('backupActive'))) throw 'paused'
      if (!allowMobile() && !await native('wifi').catch(()=>false)) throw 'wifi'
      if (current !== version) throw 'paused'
    }
    let uploaded = 0, skipped = 0, failed = 0
    try {
      acquired = (await native('workEnter',{manual})) !== false
      if (!acquired) { schedule.message='系统正在执行后台备份'; return }
      await guard()
      if (schedule.libraryId) {
        const active=await mutate('restoreLibrary',{id:schedule.libraryId}).catch(()=>'')
        if (current!==version) return
        if (active!==schedule.mode) {
          schedule.mode='off'
          schedule.libraryId=undefined
          missingGrant='library'
          schedule.warning='系统相册授权已失效，请重新确认图片或视频范围。'
          await mutate('forgetLibrary')
          remember()
          if (!enabled()) { schedule.message=schedule.warning; return }
        }
      }
      const flags={includeMedia:!!schedule.mediaCount,includeFolder:!!schedule.treeName}
      if (schedule.libraryId) flags.includeLibrary=true
      const rows = await native('scanFolder',flags)
      await guard()
      if (rows.length && !worker) background = await tasks.acquire()
      await guard()
      const queue=await prioritize(rows,(action,args)=>{
        if (current!==version) throw 'paused'
        return mutate(action,args)
      })
      const items=queue.items
      const progress=async done=>{
        if (current!==version) throw 'paused'
        const counts={done,total:items.length}
        if (worker) Object.assign(counts,{pending:schedule.pending,lastUpload:schedule.lastUpload})
        await native('workProgress',counts).catch(()=>{})
      }
      schedule.pending=items.length
      if (items.length) await progress(0)
      const versions = new Set()
      let listed = true
      // Alternate destinations in bounded batches. A stopped process leaves
      // remaining files first in line even if the next scan has different indices.
      for (let start=0;start<items.length;start+=16) {
        await guard()
        const batch=items.slice(start,start+16)
        schedule.message = '正在检查其他云盘目标…'
        const extra = await sync?.(batch, guard)
        if (extra) {
          await guard()
          uploaded += extra.uploaded
          skipped += extra.skipped
          failed += extra.failed
          if (extra.uploaded) schedule.lastUpload = Date.now()
        }
        if (!start) {
          for (let offset = 0;; offset += 100) {
            await guard()
            schedule.message = '正在核对主盘备份版本…'
            try {
              const page = await invoke('list_file_backups',{folder,offset,forUpload:true},guard)
              for (const key of page.versions || []) versions.add(key)
              if (!page.has_more) break
            } catch {
              await guard()
              listed = false
              failed++
              break
            }
          }
        }
        if (!listed) continue
        for (const [i,{name,index}] of batch.entries()) {
          await guard()
          schedule.message='正在备份主盘 · 已处理 '+(start+i)+' / '+items.length+' 项'
          try {
            const result = await invoke('upload_backup_file',{folder,index,name,versions},guard)
            if (current !== version) return
            if (result === null) skipped++
            else { uploaded++; schedule.lastUpload = Date.now() }
          } catch (error) {
            if (error === 'wifi' || error === 'paused' || error==='stopped') throw error
            failed++
            continue
          }
          // Secondary destinations report batch-level failures. If one failed,
          // keep this group pending and let the per-target markers skip successes.
          if (!extra?.failed) schedule.pending = queue.done ? await queue.done(start+i) : schedule.pending-1
          await progress(start+i+1)
        }
      }
      if (current === version) {
        if (!worker || !failed) schedule.lastCheck = Date.now()
        schedule.message = '上次自动备份 · 上传 '+uploaded+' · 跳过 '+skipped+' · 失败 '+failed
        if (!listed) schedule.message += ' · 无法核对主盘，请检查网络及授权'
        // Like AlbumWorker, retry partial failures twice before the next hourly scan.
        if (failed && retries < 2) {
          next = Date.now() + minute * 2 ** retries++
          schedule.message += ' · 稍后重试'
        } else {
          next = Date.now()+hour
          retries = 0
        }
        remember()
      }
    } catch (error) {
      if (current === version) {
        schedule.message = error === 'wifi' ? '等待 Wi-Fi 连接' : error === 'paused' ?
          '回到前台后继续检查' : error==='stopped' ? '已停止本次自动备份，下次检查将继续。' :
          '自动备份中断，请检查网络、授权及文件夹访问权限'
        next = error === 'paused' ? 0 : Date.now()+(error==='stopped'?hour:minute)
        remember()
        writeLog(storage,{event:'album_worker',state:['wifi','paused','stopped'].includes(error) ? 'paused' : 'error'})
      }
    } finally {
      lastResult=Date.now()
      await mutations
      if (acquired) await native('workLeave').catch(()=>{})
      if (background) await tasks.release()
      running = false
    }
  }
  return {configure,stop}
}
