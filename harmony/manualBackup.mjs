// HarmonyOS has one data-transfer background task per ability. Serialize the
// transitions so finishing a manual batch cannot stop a simultaneous scan.
export function backgroundTasks(native) {
  let owners = 0
  let pending = Promise.resolve()
  function serialize(operation) {
    const result = pending.then(operation)
    pending = result.catch(()=>{})
    return result
  }
  return {
    acquire: () => serialize(async () => {
      if (!owners && await native('backupBegin').catch(()=>false) !== true) return false
      owners++
      return true
    }),
    release: () => serialize(async () => {
      if (!owners) return
      owners--
      if (!owners) await native('backupEnd').catch(()=>{})
    })
  }
}

// Expose the same per-batch progress and stop contract as Android, while
// keeping the version-aware uploader, picker handles and native checkpoints.
export function createManualBackup(invoke,background,revision) {
  let sequence = 0, active
  async function run({folder,items,updates}) {
    if (active) throw '已有手动备份正在运行。'
    if (!Array.isArray(items) || !items.length ||
        items.some(item=>!Number.isSafeInteger(item.index) || item.index<=0)) throw '请重新选择文件。'
    const id = ++sequence
    const rev = revision()
    const result = {saved:0,skipped:0,failed:[],stopped:false}
    const versions = new Set()
    const guard = () => {
      if (result.stopped) throw 'paused'
      if (rev !== revision()) throw '账号已切换'
    }
    active = {id,result}
    let acquired = false
    try {
      updates.onmessage({id,done:0,name:''})
      acquired = await background.acquire()
      for (let offset=0; ; offset+=100) {
        guard()
        const page = await invoke('list_file_backups',{folder,offset,forUpload:true},guard)
        for (const key of page.versions) versions.add(key)
        if (!page.has_more) break
      }
      for (const [done,{index,name}] of items.entries()) {
        guard()
        updates.onmessage({id,done,name})
        try {
          const path = await invoke('upload_backup_file',{folder,index,name,versions},guard)
          if (path === null) result.skipped++
          else result.saved++
        } catch (error) {
          guard()
          result.failed.push({index,message:String(error)})
        }
      }
      return result
    } catch (error) {
      if (result.stopped) return result
      if (rev !== revision() || items.length !== 1) throw error
      return {...result,failed:[{index:items[0].index,message:'无法核对网盘备份，请重试。'}]}
    } finally {
      if (acquired) await background.release()
      active = undefined
    }
  }
  function stop(id) {
    if (!active || active.id !== id) return false
    active.result.stopped = true
    return true
  }
  return {run,stop}
}
