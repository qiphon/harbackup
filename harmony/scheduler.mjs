import { writeLog } from './log.mjs'

const mobileKey='backup.allowMobile'
export function createScheduler(native,storage,invoke) {
  let version=0, next=0, running=false
  let schedule={mode:'off',message:'请选择要定时备份的文件夹。'}
  const allowMobile=()=>storage.getItem(mobileKey)==='true'
  function stop() {
    version++
    schedule={mode:'off',message:'已停止文件夹备份。'}
  }
  async function configure({mode,folder}) {
    if (mode==='allowMobile' || mode==='wifiOnly') {
      storage.setItem(mobileKey,String(mode==='allowMobile'))
      next=0
    } else if (mode==='pickFolder') {
      const before=version
      const treeName=await native('autoFolder')
      if (treeName && before===version) {
        version++
        schedule={treeName,mode:'off',folder,message:'等待首次检查'}
        next=0
      }
    } else if (mode==='removeFolder' || mode==='off') stop()
    else if (mode) throw '鸿蒙版支持选择文件夹定时备份'
    if (schedule.treeName && schedule.folder!==folder) stop()
    if (schedule.treeName && !running && Date.now()>=next && !globalThis.document?.hidden) {
      running=true
      const current=version
      const guard=async()=>{
        if (current!==version || globalThis.document?.hidden) throw 'paused'
        if (!allowMobile() && !await native('wifi')) throw 'wifi'
        if (current!==version) throw 'paused'
      }
      let uploaded=0, skipped=0, failed=0
      try {
        await guard()
        const items=await native('scanFolder')
        const known=new Set()
        for(let offset=0;;offset+=100) {
          await guard()
          const page=await invoke('list_file_backups',{folder,offset})
          for(const name of page.names) known.add(name)
          if(!page.has_more) break
        }
        for(const {name,index} of items) {
          await guard()
          if(known.has(name)) { skipped++; continue }
          try {
            await invoke('upload_backup_file',{folder,index,name},guard)
            if(current!==version) break
            known.add(name)
            uploaded++
            schedule.lastUpload=Date.now()
          } catch(error) {
            if(error==='wifi'||error==='paused') throw error
            failed++
          }
        }
        if(current===version) {
          schedule.lastCheck=Date.now()
          schedule.message='上次自动备份 · 上传 '+uploaded+' · 跳过 '+skipped+' · 失败 '+failed
          next=Date.now()+3600000
        }
      } catch(error) {
        if(current===version) {
          schedule.message=error==='wifi'?'等待 Wi-Fi 连接':error==='paused'?'回到前台后继续检查':'自动备份中断，请检查网络、授权及文件夹访问权限'
          next=Date.now()+60000
          writeLog(storage,{event:'album_worker',state:error==='wifi'||error==='paused'?'paused':'error'})
        }
      } finally { running=false }
    }
    return {...schedule,allowMobile:allowMobile()}
  }
  return {configure,stop}
}
