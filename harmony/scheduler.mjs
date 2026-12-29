import { backgroundTasks } from './manualBackup.mjs'
import { writeLog } from './log.mjs'

const mobileKey = 'backup.allowMobile'
const folderKey = 'backup.schedule.v1'
const hour = 3600000
const minute = 60000

export function createScheduler(native, storage, invoke, sync, tasks = backgroundTasks(native)) {
  let version = 0, next = 0, retries = 0, running = false, restored = false
  let schedule = {mode:'off',message:'请选择要定时备份的文件夹或相册项目。'}
  let missingGrant
  let mutations = Promise.resolve()
  const enabled = () => !!(schedule.treeName || schedule.mediaCount)
  const allowMobile = () => storage.getItem(mobileKey) === 'true'

  // Serialize picker, activation and revocation, including an account switch
  // while the system picker is open. Never send the folder URI to ArkWeb.
  function mutate(action, args) {
    const task = mutations.then(()=>native(action,args))
    mutations = task.catch(()=>{})
    return task
  }
  function remember() {
    const {id,mediaId,folder,lastCheck,lastUpload} = schedule
    try {
      storage.setItem(folderKey,id || mediaId ? JSON.stringify({id,mediaId,folder,lastCheck,lastUpload}) : '')
    } catch { /* Native grant is still valid until explicitly revoked. */ }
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
    remember()
    void mutate('forgetFolder')
    void mutate('forgetMedia')
  }
  async function restore(folder) {
    const before = version
    restored = true
    try {
      const saved = JSON.parse(storage.getItem(folderKey) || 'null')
      if (!saved?.id && !saved?.mediaId) return
      if (saved.folder !== folder) return stop()
      // A revoked grant must not cancel the other, independently selected source.
      const treeName = saved.id ? await mutate('restoreFolder',{id:saved.id}).catch(()=>undefined) : undefined
      if (version !== before) return
      const mediaCount = saved.mediaId ? Number(await mutate('restoreMedia',{id:saved.mediaId}).catch(()=>0)) : 0
      if (version !== before) return
      if (!treeName && !(mediaCount > 0)) throw 'grant'
      const {lastCheck,lastUpload} = saved
      schedule = {folder,lastCheck,lastUpload,mode:'off',message:'已恢复授权，等待下次检查'}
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
      if (schedule.warning) remember()
      next = Math.min(Date.now()+hour,(lastCheck || 0)+hour)
    } catch {
      if (version === before) {
        stop()
        schedule.message = '备份授权已失效，请重新选择。'
        schedule.warning = schedule.message
      }
    }
  }
  async function configure({mode,folder,defer}) {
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
    } else if (mode === 'stopOnce') {
      resetTimer()
      next = Date.now()+hour
      schedule.message = '已停止本次自动备份，下次检查将继续。'
    } else if (mode === 'check' && enabled() && !running) {
      next = retries = 0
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
    if (enabled() && !running && Date.now() >= next && !globalThis.document?.hidden) {
      const scan = run(folder)
      // ArkWeb must remain responsive to the user changing sources or network
      // policy while a long scan is in progress. Status calls never start a second scan.
      if (!defer) await scan
    }
    const {id,mediaId,...status} = schedule
    return {...status,running,allowMobile:allowMobile()}
  }
  async function run(folder) {
    running = true
    schedule.message = '正在检查本地文件…'
    const current = version
    let background = false
    const guard = async () => {
      if (current !== version) throw 'paused'
      if (globalThis.document?.hidden && (!background || !await native('backupActive'))) throw 'paused'
      if (!allowMobile() && !await native('wifi').catch(()=>false)) throw 'wifi'
      if (current !== version) throw 'paused'
    }
    let uploaded = 0, skipped = 0, failed = 0
    try {
      await guard()
      const items = await native('scanFolder',{includeMedia:!!schedule.mediaCount,includeFolder:!!schedule.treeName})
      await guard()
      if (items.length) {
        background = await tasks.acquire()
        await guard()
        schedule.message = '正在检查其他云盘目标…'
        const extra = await sync?.(items, guard)
        if (extra) {
          await guard()
          uploaded += extra.uploaded
          skipped += extra.skipped
          failed += extra.failed
          if (extra.uploaded) schedule.lastUpload = Date.now()
        }
      }
      const versions = new Set()
      let listed = true
      for (let offset = 0; items.length; offset += 100) {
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
      for (const {name,index} of listed ? items : []) {
        await guard()
        schedule.message = '正在备份主盘 · 已处理 '+(uploaded+skipped+failed)+' 项'
        try {
          const result = await invoke('upload_backup_file',{folder,index,name,versions},guard)
          if (current !== version) break
          if (result === null) { skipped++; continue }
          uploaded++
          schedule.lastUpload = Date.now()
        } catch (error) {
          if (error === 'wifi' || error === 'paused') throw error
          failed++
        }
      }
      if (current === version) {
        schedule.lastCheck = Date.now()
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
          '回到前台后继续检查' : '自动备份中断，请检查网络、授权及文件夹访问权限'
        next = error === 'paused' ? 0 : Date.now()+minute
        remember()
        writeLog(storage,{event:'album_worker',state:error === 'wifi' || error === 'paused' ? 'paused' : 'error'})
      }
    } finally {
      if (background) await tasks.release()
      running = false
    }
  }
  return {configure,stop}
}
