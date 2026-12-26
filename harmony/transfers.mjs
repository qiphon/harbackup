// Keep only session-local display fields. No URLs, credentials or file paths.
const rows = new Map()
let serial=0
export function clearTransfers() { rows.clear() }
export function beginTransfer(kind,name,total) {
  const id='job-'+(++serial)
  const row={id,kind,name,done:0,total,state:'进行中'}
  rows.set(id,row)
  return {
    id,
    progress(bytes) { row.done=Math.min(total,Math.max(row.done,bytes)) },
    finish(state) {
      row.state=state
      if (state==='已完成') row.done=total
      const ended=[...rows.values()].filter(task=>task.state!=='进行中')
      for (const old of ended.slice(0,-24)) rows.delete(old.id)
    }
  }
}
globalThis.harmonyTransferProgress=(id,count)=>{
  const row=rows.get(id)
  if (row?.state==='进行中' && Number.isSafeInteger(count)) row.done=Math.min(row.total,Math.max(count,row.done))
}
const statuses={downloading:'进行中',live:'进行中',saving:'保存中',initializing:'准备中',cancelled:'已取消',
  expired:'已清理',failed:'失败',error:'失败',complete:'已完成',saved:'已完成',paused:'已暂停'}
export async function transfers(native,downloads) {
  const [web,bt]=await Promise.all([native('downloads').catch(()=>[]),downloads({action:'list'}).catch(()=>[])])
  const items=[...[...rows.values()].reverse().map(row=>({...row})),
    ...web.map(job=>({id:'web-'+job.id,kind:'网页下载',name:job.name,done:job.received,total:job.total,state:statuses[job.status]||'等待中'})),
    ...bt.map(job=>({id:'bt-'+job.id,kind:'BT 下载',name:job.name,done:job.done,total:job.total,state:statuses[job.state]||'等待中'}))]
  return items.sort((a,b)=>Number(b.state==='进行中')-Number(a.state==='进行中'))
}
