// Download-only BitTorrent v1. Do not answer requests for data or metadata.
import { sha1 } from '@noble/hashes/legacy'
import { bytesToHex, hexToBytes, concatBytes as join } from '@noble/hashes/utils'
import { equalBytes } from '@noble/ciphers/utils'

export const base64 = bytes => {
  let out=''
  for(let i=0;i<bytes.length;i+=16384) out+=String.fromCharCode(...bytes.subarray(i,i+16384))
  return btoa(out)
}
export const binary = text => Uint8Array.from(atob(text), c=>c.charCodeAt(0))
const encode = text => new TextEncoder().encode(text)
const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes)
const block = 16384, maxSeed = 4194304
const random = n => crypto.getRandomValues(new Uint8Array(n))
const privateSource = '私有种子不能使用公共 DHT，请添加带原始 Tracker 的种子。'
export class DiscoveryError extends Error {}
const u32 = n => Uint8Array.of(n>>>24,n>>>16,n>>>8,n)
const read = (b,at=0) => new DataView(b.buffer,b.byteOffset,b.length).getUint32(at)
const byte = n => Uint8Array.of(n)
function check(valid) { if (!valid) throw '种子文件或节点数据无效' }

// Keep the original info slice. Re-encoding changes the info hash.
export function parse(bytes,partial=false) {
  let pos=0, nodes=0, info
  function value(depth, binaryKeys=false) {
    check(depth<=32 && ++nodes<=100000 && pos<bytes.length)
    const type=bytes[pos]
    if (type===100 || type===108) {
      pos++
      const obj=type===100 ? Object.create(null) : []
      while (bytes[pos]!==101) {
        if (type===108) obj.push(value(depth+1))
        else {
          const key=value(depth+1)
          check(key instanceof Uint8Array && key.length<=4096)
          // Hybrid torrents index their optional v2 piece layers by binary roots.
          // Preserve these keys without treating arbitrary bytes as UTF-8 text.
          const field=binaryKeys ? bytesToHex(key) : decode(key), start=pos
          check(!Object.hasOwn(obj,field))
          obj[field]=value(depth+1,!depth && field==='piece layers')
          if (!depth && field==='info') info=bytes.subarray(start,pos)
        }
      }
      pos++
      return obj
    }
    if (type===105) pos++
    const start=pos
    while(pos<bytes.length && bytes[pos]!==(type===105?101:58)) {
      check(pos-start<17)
      pos++
    }
    const text=decode(bytes.subarray(start,pos++)), n=Number(text)
    check(String(n)===text && Number.isSafeInteger(n) && pos<=bytes.length)
    if (type===105) return n
    check(n>=0 && n<=bytes.length-pos)
    return bytes.subarray(pos,pos+=n)
  }
  const data=value(0)
  check(partial || pos===bytes.length)
  return {data,info,used:pos}
}
export function part(s) {
  check(typeof s==='string' && s.length>0 && encode(s).length<=240 &&
    !/[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/.test(s) && !/[. ]$/.test(s))
  return s
}
export function metadata(info) {
  const i=parse(info).data
  const name=part(decode(i['name.utf-8']||i.name)), size=i['piece length']
  check(Number.isInteger(size) && size>0 && size<=16*1024*1024)
  let total=0
  const entries=i.files??[i]
  check(Array.isArray(entries) && entries.length<=10000)
  const files=[]
  for (const f of entries) {
    const attr=f.attr ? decode(f.attr) : ''
    check(!attr.includes('l') && !Object.hasOwn(f,'symlink path'))
    const path=i.files ? (f['path.utf-8']||f.path) : [i['name.utf-8']||i.name]
    check(Array.isArray(path) && path.length>0 && path.length<=32 && Number.isSafeInteger(f.length) && f.length>=0)
    const label=path.map(x=>part(decode(x))).join('_')
    const offset=total
    total+=f.length
    // Padding contributes to the v1 piece offsets but must not become a user file.
    if (!attr.includes('p')) files.push({name:label,offset,size:f.length})
  }
  check(total>0 && total<=2**43 && files.length>0 && i.pieces instanceof Uint8Array &&
    i.pieces.length===20*Math.ceil(total/size))
  check(i.private===undefined || i.private===0 || i.private===1)
  return {name,files,total,size,pieces:i.pieces,private:i.private===1}
}
function hashBytes(id) {
  if (/^[a-f0-9]{40}$/i.test(id)) return hexToBytes(id)
  check(/^[a-z2-7]{32}$/i.test(id))
  let value=0,bits=0
  const out=[]
  for (const c of id.toUpperCase()) {
    value=value*32+'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
    bits+=5
    if (bits>=8) { bits-=8; out.push(value>>bits); value&=(1<<bits)-1 }
  }
  return Uint8Array.from(out)
}
export function source(input) {
  let trackers=[], hash, meta, peers=[], explicit=false
  if (typeof input==='string') {
    check(input.length<=8192 && /^magnet:\?/i.test(input))
    const q=new URL(input).searchParams
    hash=hashBytes(q.getAll('xt').find(x=>/^urn:btih:/i.test(x))?.slice(9)||'')
    trackers=q.getAll('tr')
    explicit=q.has('x.pe')
    for (const ep of q.getAll('x.pe')) {
      const [ip,port]=ep.split(':')
      if (/^[\d.]+$/.test(ip) && Number(port)>0 && Number(port)<=65535) peers.push({ip,port:Number(port)})
    }
  } else {
    check(input.length>0 && input.length<=maxSeed)
    const {data,info}=parse(input)
    check(info)
    hash=sha1(info)
    meta=metadata(info)
    trackers=[data.announce,...(data['announce-list']||[]).flat()].filter(Boolean).map(t=>decode(t))
  }
  const urls=[]
  for (const tr of new Set(trackers)) {
    try {
      const url=new URL(tr)
      if (/^(https?|udp):$/.test(url.protocol) && url.host && !url.username && !url.password && !url.hash && tr.length<=4096) urls.push(url)
    } catch { /* Try other trackers. */ }
  }
  // Never silently send a hash to public routers when a supplied endpoint fails.
  const dht=!urls.length && !peers.length
  if (dht && meta?.private) throw privateSource
  if (dht && (trackers.length || explicit)) throw '请检查 Tracker 或指定节点地址。'
  return {hash,key:bytesToHex(hash),meta,urls:urls.slice(0,10),peers,dht}
}

function compact(bytes) {
  check(bytes instanceof Uint8Array && bytes.length%6===0)
  const list=[]
  for (let i=0;i<bytes.length && list.length<60;i+=6) {
    list.push({ip:bytes.subarray(i,i+4).join('.'),port:bytes[i+4]*256+bytes[i+5]})
  }
  return list
}
// BEP 5 compact IPv4 addresses. Reject non-public referrals before even
// queuing a query. Torrent.ets independently enforces this at the socket.
function dhtAddress(bytes) {
  check(bytes instanceof Uint8Array && bytes.length===6)
  const [a,b,c,,hi,lo]=bytes, port=hi*256+lo
  if (!port || !a || a===10 || a===127 || a>=224 ||
    (a===100 && b>=64 && b<=127) || (a===169 && b===254) ||
    (a===172 && b>=16 && b<=31) ||
    (a===192 && ((b===0 && (c===0 || c===2)) || (b===88 && c===99) || b===168)) ||
    (a===198 && (b===18 || b===19 || (b===51 && c===100))) ||
    (a===203 && b===0 && c===113)) return
  return {ip:bytes.subarray(0,4).join('.'),port}
}

function dhtReply(encoded,tx,expected) {
  check(typeof encoded==='string' && encoded.length<=5464)
  const bytes=binary(encoded)
  check(bytes.length<=4096)
  const {t,y,r}=parse(bytes).data
  check(t instanceof Uint8Array && equalBytes(t,tx) && y instanceof Uint8Array && decode(y)==='r')
  check(r?.id instanceof Uint8Array && r.id.length===20 && (!expected || equalBytes(r.id,expected)))
  const peers=[], nodes=[]
  if (r.values!==undefined) {
    check(Array.isArray(r.values))
    for (const value of r.values.slice(0,60)) {
      if (value instanceof Uint8Array && value.length===18) continue // IPv6
      const peer=dhtAddress(value)
      if (peer) peers.push(peer)
    }
  }
  if (r.nodes!==undefined) {
    check(r.nodes instanceof Uint8Array && r.nodes.length%26===0)
    for (let i=0;i<Math.min(r.nodes.length,26*32);i+=26) {
      const node=dhtAddress(r.nodes.subarray(i+20,i+26))
      if (node) nodes.push({...node,id:r.nodes.slice(i,i+20)})
    }
  }
  return {peers,nodes}
}

// Short-lived read-only lookup. No saved routing table, announce_peer or
// inbound service. Follow only validated referrals, closest XOR distance first.
async function lookupDht(call,hash,active) {
  const node=base64(random(20)), until=Date.now()+18000
  const queue=['router.bittorrent.com','router.utorrent.com','dht.transmissionbt.com']
    .map(ip=>({ip,port:6881}))
  const seen=new Set(), peers=new Map()
  function nearest(a,b) {
    for (let i=0;i<20;i++) {
      const diff=(a.id[i]^hash[i])-(b.id[i]^hash[i])
      if (diff) return diff
    }
    return 0
  }
  async function query({ip,port,id}) {
    const tx=random(4)
    try {
      const data=await call('dht',{host:ip,port,node,transaction:base64(tx)})
      if (active()) return dhtReply(data,tx,id)
    } catch { /* An offline or malformed router does not invalidate other replies. */ }
  }
  let count=0
  while (active() && queue.length && count<30 && Date.now()<until && !peers.size) {
    const batch=queue.splice(0,Math.min(3,30-count))
    count+=batch.length
    for (const reply of await Promise.all(batch.map(query))) {
      if (!reply || !active()) continue
      for (const peer of reply.peers) {
        if (peers.size>=48) break
        peers.set(peer.ip+':'+peer.port,peer)
      }
      for (const next of reply.nodes) {
        const key=next.ip+':'+next.port
        if (seen.has(key)) continue
        seen.add(key)
        queue.push(next)
      }
    }
    queue.sort(nearest)
    if (queue.length>64) queue.length=64
  }
  return [...peers.values()]
}

const escape = bytes => Array.from(bytes,b=>'%'+b.toString(16).padStart(2,'0')).join('')
async function announce(call,url,{hash,meta},id) {
  const left=meta?.total||1
  if (url.protocol==='udp:') {
    const tx=random(4), tx2=random(4)
    const connect=join(u32(0x417),u32(0x27101980),u32(0),tx)
    const announce=join(u32(1),tx2,hash,id,new Uint8Array(8),u32(Math.floor(left/2**32)),u32(left),
      new Uint8Array(8),u32(2),u32(0),random(4),u32(40),Uint8Array.of(26,225))
    const result=binary(await call('udp',{host:url.hostname,port:Number(url.port),data:base64(connect),announce:base64(announce)}))
    check(read(result)===1 && read(result,4)===read(tx2))
    return compact(result.subarray(20))
  }
  const address=url.href+(url.search?'&':'?')+'info_hash='+escape(hash)+'&peer_id='+escape(id)+
    '&uploaded=0&downloaded=0&port=6881&compact=1&numwant=40&event=started&left='+left
  const {peers}=parse(binary(await call('tracker',{url:address}))).data
  return Array.isArray(peers) ? peers.slice(0,60).map(p=>({ip:decode(p.ip),port:p.port})) : compact(peers)
}

// Accept fragmented/coalesced TCP messages, requesting at most eight blocks at a time.
async function receive(call,src,id,task,commit) {
  let rest=new Uint8Array()
  async function take(n) {
    const result=new Uint8Array(n)
    for (let at=0;at<n;) {
      if (!rest.length) rest=binary(await call('read'))
      check(rest.length)
      const count=Math.min(rest.length,n-at)
      result.set(rest.subarray(0,count),at)
      rest=rest.subarray(count)
      at+=count
    }
    return result
  }
  const send=bytes=>call('send',{data:base64(bytes)})
  const frame=(...parts)=>{const msg=join(...parts);return join(u32(msg.length),msg)}
  const greeting=join(byte(19),encode('BitTorrent protocol'))
  await send(join(greeting,Uint8Array.of(0,0,0,0,0,16,0,0),src.hash,id))
  const hello=await take(68)
  check(equalBytes(hello.subarray(0,20),greeting) && equalBytes(hello.subarray(28,48),src.hash))
  if (!src.meta) {
    check(hello[25]&16)
    await send(frame(byte(20),byte(0),encode('d1:md11:ut_metadatai1eee')))
  }
  await send(frame(byte(2)))
  let choked=true, extension, info, infoPos=0, availability
  let partBytes, position=0, requested=0, idle=0
  const pending=new Map()
  while (++idle<300) {
    if (src.meta && !choked) {
      const {size,total}=src.meta
      const part=Math.floor(task.done/size)
      if (availability && !(availability[part>>>3] & (128>>(part%8)))) throw '节点缺少当前分片'
      partBytes ??= new Uint8Array(Math.min(size,total-task.done))
      const batch=[]
      while (requested<partBytes.length && pending.size<8) {
        const n=Math.min(block,partBytes.length-requested)
        batch.push(frame(byte(6),u32(part),u32(requested),u32(n)))
        pending.set(requested,n)
        requested+=n
      }
      if (batch.length) await send(join(...batch))
    }
    const n=read(await take(4))
    if (!n) continue
    check(n<=1048576)
    const msg=await take(n)
    if (msg[0]===0) { if (pending.size) throw '节点暂停传输'; choked=true }
    if (msg[0]===1) choked=false
    if (msg[0]===5) availability=msg.subarray(1)
    if (msg[0]===4 && availability) {
      const idx=read(msg,1)
      if ((idx>>>3)<availability.length) availability[idx>>>3]|=128>>(idx%8)
    }
    if (!src.meta && msg[0]===20 && (msg[1]===0 || msg[1]===1)) {
      const {data,used}=parse(msg.subarray(2),true)
      if (msg[1]===0) {
        extension=data.m?.ut_metadata
        check(!info && extension>0 && extension<256 && data.metadata_size>0 && data.metadata_size<=maxSeed)
        info=new Uint8Array(data.metadata_size)
      } else {
        const bytes=msg.subarray(2+used)
        check(info && data.msg_type===1 && data.piece===infoPos/block && bytes.length===Math.min(block,info.length-infoPos))
        info.set(bytes,infoPos)
        infoPos+=bytes.length
        idle=0
        if (infoPos===info.length) {
          check(equalBytes(sha1(info),src.hash))
          src.meta=metadata(info)
          // A bare magnet does not carry the private flag. Stop as soon as
          // verified metadata reveals it, including on later resume attempts.
          if (src.dht && src.meta.private) {
            task.private=true
            throw new DiscoveryError(privateSource)
          }
          src.info=info
          task.name=src.meta.name
          task.total=src.meta.total
          continue
        }
      }
      await send(frame(byte(20),byte(extension),encode('d8:msg_typei0e5:piecei'+infoPos/block+'ee')))
    }
    if (msg[0]===7) {
      const offset=read(msg,5), part=read(msg,1)
      check(partBytes && pending.get(offset)===n-9 && part*src.meta.size===task.done)
      partBytes.set(msg.subarray(9),offset)
      pending.delete(offset)
      position+=n-9
      idle=0
      if (position===partBytes.length) {
        check(equalBytes(sha1(partBytes),src.meta.pieces.subarray(part*20,part*20+20)))
        try { await commit(partBytes) }
        catch { throw new CommitError() }
        if (task.done===task.total) return
        partBytes=undefined
        position=requested=0
      }
    }
  }
  throw '节点未响应'
}

// A local write failure cannot be fixed by downloading the same piece from a new peer.
export class CommitError extends Error {}

export async function transfer(call,src,task,commit,active) {
  const peerId=join(encode('-AB1000-'),random(12))
  const seen=new Set()
  for (const url of [null,...src.urls]) {
    if (!active()) return
    let peers
    if (src.dht) {
      if (task.private || src.meta?.private) throw new DiscoveryError(privateSource)
      peers=await lookupDht(call,src.hash,active)
      if (!active()) return
      if (!peers.length) throw new DiscoveryError('公共 DHT 未找到下载节点，请稍后重试或添加带 Tracker 的种子。')
    } else {
      try { peers=url ? await announce(call,url,src,peerId) : src.peers }
      catch { continue }
    }
    for (const peer of peers) {
      if (!active()) return
      const key=peer.ip+':'+peer.port
      if (seen.has(key) || seen.size>=48) continue
      seen.add(key)
      try {
        await call('connect',peer)
        await receive(call,src,peerId,task,commit)
        return
      } catch (error) {
        if (error instanceof CommitError || error instanceof DiscoveryError) throw error
        // Other failures may be specific to this peer.
      }
      finally { await call('close').catch(()=>{}) }
    }
  }
  throw '没有可用节点，请检查网络和种子来源后重试'
}
