import { writeLog } from './log.mjs'

const mobileKey = 'backup.allowMobile'
const folderKey = 'backup.schedule.v1'
const hour = 3600000

export function createScheduler(native, storage, invoke, sync) {
  let version = 0, next = 0, running = false, restored = false
  let schedule = {mode:'off',message:'请选择要定时备份的文件夹或相册项目。'}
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
  function stop() {
    version++
    restored = true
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
      const treeName = saved.id ? await mutate('restoreFolder',{id:saved.id}) : undefined
      const mediaCount = saved.mediaId ? Number(await mutate('restoreMedia',{id:saved.mediaId})) : 0
      if (version !== before) return
      if ((saved.id && !treeName) || (saved.mediaId && !(mediaCount > 0))) throw 'grant'
      schedule = {...saved,mode:'off',treeName,mediaCount,message:'已恢复授权，等待下次检查'}
      next = Math.min(Date.now()+hour,(saved.lastCheck || 0)+hour)
    } catch {
      if (version === before) {
        stop()
        schedule.message = '备份授权已失效，请重新选择。'
      }
    }
  }
  async function configure({mode,folder}) {
    if (mode === 'off') {
      stop()
      await mutations
    } else if (!restored) await restore(folder)
    if (enabled() && schedule.folder !== folder) stop()
    if (mode === 'allowMobile' || mode === 'wifiOnly') {
      storage.setItem(mobileKey,String(mode === 'allowMobile'))
      next = 0
    } else if (mode === 'pickFolder' || mode === 'pickMedia') {
      const before = version
      const media = mode === 'pickMedia'
      const grant = await mutate(media ? 'autoMedia' : 'autoFolder')
      const label = typeof grant === 'string' ? grant : grant?.name
      if (label && before === version) {
        version++
        const update = media ? {mediaCount:Number(label),mediaId:grant.id} : {treeName:label,id:grant.id}
        schedule = {...schedule,...update,folder,lastCheck:undefined,message:'等待首次检查'}
        remember()
        next = 0
      }
    } else if (mode === 'removeFolder' || mode === 'removeMedia') {
      version++
      const media = mode === 'removeMedia'
      const update = media ? {mediaCount:0,mediaId:undefined} : {treeName:undefined,id:undefined}
      schedule = {...schedule,...update,message:media?'已移除相册选择。':'已移除文件夹。'}
      remember()
      await mutate(media ? 'forgetMedia' : 'forgetFolder')
      next = 0
    } else if (mode && mode !== 'off') throw '请通过系统选择器指定备份范围'
    if (enabled() && !running && Date.now() >= next && !globalThis.document?.hidden) {
      running = true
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
          background = await native('backupBegin').catch(()=>false) === true
          await guard()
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
        for (let offset = 0; items.length; offset += 100) {
          await guard()
          const page = await invoke('list_file_backups',{folder,offset})
          for (const key of page.versions || []) versions.add(key)
          if (!page.has_more) break
        }
        for (const {name,index} of items) {
          await guard()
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
          next = Date.now()+hour
          remember()
        }
      } catch (error) {
        if (current === version) {
          schedule.message = error === 'wifi' ? '等待 Wi-Fi 连接' : error === 'paused' ?
            '回到前台后继续检查' : '自动备份中断，请检查网络、授权及文件夹访问权限'
          next = error === 'paused' ? 0 : Date.now()+60000
          writeLog(storage,{event:'album_worker',state:error === 'wifi' || error === 'paused' ? 'paused' : 'error'})
        }
      } finally {
        if (background) await native('backupEnd').catch(()=>{})
        running = false
      }
    }
    const {id,mediaId,...status} = schedule
    return {...status,allowMobile:allowMobile()}
  }
  return {configure,stop}
}
