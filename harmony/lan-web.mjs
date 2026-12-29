import html from '../crates/lan-transfer/src/web.html?raw'
import { decode, encode, token, unbase64 } from './lan-http.mjs'

// The one-time URL owns a separate conversation, even if the paired LAN server
// is already running. Only explicit app shares are downloadable via this URL.
export function webConversation(call, current) {
  let pending, seen, seq=0
  const feed=[]
  const discard=id=>call('discard',{id}).catch(()=>{})
  function remove(message) {
    if(message?.kind==='file' && message.from==='app') void discard(message.id)
  }
  function publish(from,kind,text,id=token(),bytes=0) {
    if(feed.length===100) remove(feed.shift())
    feed.push({seq:++seq,id,from,kind,text,bytes})
  }
  function send(from,{kind,text}) {
    if(!['chat','clipboard'].includes(kind)||typeof text!=='string'||!text.trim()||encode(text).length>65536)
      throw '请发送不超过 64 KiB 的文字'
    publish(from,kind,text)
  }
  function messages(after) {
    if(!Number.isSafeInteger(after)||after<0) throw 400
    return feed.filter(m=>m.seq>after)
  }
  function route(path,method,headers,body) {
    if(!current()) throw 410
    if(!path && method==='GET') return {body:html,type:'text/html; charset=utf-8'}
    const list=/^\/messages(?:\?after=(\d+))?$/.exec(path)
    if(list && method==='GET') {
      const result=messages(Number(list[1]||0))
      seen=Date.now()
      return {body:JSON.stringify(result),type:'application/json'}
    }
    if(path==='/messages' && method==='PUT') {
      if(!/^application\/json(?:;|$)/i.test(headers['content-type']||'')) throw 415
      try {
        const data=JSON.parse(decode(body))
        if(Object.keys(data).length!==2) throw 400
        send('web',data)
      } catch { throw 400 }
      return {status:201}
    }
    const file=/^\/downloads\/([a-f0-9]{32})$/.exec(path)
    if(file && method==='GET') {
      const item=feed.find(m=>m.id===file[1] && m.kind==='file' && m.from==='app')
      if(!item) throw 404
      return {file:{id:item.id,bytes:item.bytes,temporary:true,active:()=>current()&&feed.includes(item)},
        type:'application/octet-stream',attachment:item.text}
    }
    throw 404
  }
  async function append({id,offset,data}) {
    const item=pending
    if(!item||item.id!==id||item.busy||!current()) throw '文件分享已中断'
    item.busy=true
    try {
      if(item.offset!==offset||typeof data!=='string'||data.length>349528) throw '分片位置或长度无效'
      const size=unbase64(data).length
      if(size>262144||size+offset>item.bytes||(!size&&item.bytes)) throw '分片长度无效'
      await call('write',{id,offset,data})
      if(!current()||item!==pending) throw '分享已关闭'
      item.offset+=size
      if(item.offset===item.bytes){
        pending=undefined
        publish('app','file',item.name,id,item.bytes)
      }
    } catch(error) {
      if(pending===item) pending=undefined
      await discard(id)
      throw error
    } finally {item.busy=false}
  }
  return {
    route,
    received:item=>publish('web','file',item.name,item.id,item.bytes),
    close(){
      if(pending) void discard(pending.id)
      pending=undefined
      for(const item of feed) remove(item)
      feed.length=0
    },
    command(action,args) {
      if(!current()) throw '分享已关闭'
      switch(action) {
        case 'lan_web_messages': return {connected:seen!==undefined && Date.now()-seen<6000,messages:messages(args.after)}
        case 'lan_web_send': return send('app',args)
        case 'lan_web_begin': {
          const {name,bytes}=args
          if(!Number.isSafeInteger(bytes)||bytes<0||bytes>10*1024**3) throw '单个文件不能超过 10 GiB'
          if(pending) void discard(pending.id)
          pending={name,bytes,id:token(),offset:0}
          return pending.id
        }
        case 'lan_web_append': return append(args)
      }
    }
  }
}
