import { base64, decode, encode, endpoint, token, unbase64 } from './lan-http.mjs'
import { md5, sha1 } from '@noble/hashes/legacy'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, concatBytes } from '@noble/hashes/utils'

const addressError='请输入内网 IPv4 地址的 ONVIF 或 RTSP 链接，账号密码请分开填写。'
const offline='视频流已断开，请检查摄像头和网络后重试。'
const denied='摄像头拒绝访问，请核对账号、密码和设备时间。'
const invalid='摄像头未返回有效的 ONVIF 媒体信息，可手动输入 RTSP 地址。'
const stopped='播放已停止。'
const noVideo='请在摄像头中开启 H.264 视频流。'

// Use the literal authority, before URL parsers can normalize numeric hostnames.
function target(value,expected,scheme) {
  const match=/^(rtsp|https?):\/\/([\d.]+)(?::([1-9]\d{0,4}))?(?:\/|\?|$)/.exec(value)
  if(!match || value.length>2048 || /[\s\\#\x00-\x1f\x7f]/.test(value) ||
     match[2].startsWith('169.254.') || (expected && match[2]!==expected) || (scheme && match[1]!==scheme))
    throw addressError
  try {
    const port=Number(match[3] || {rtsp:554,http:80,https:443}[match[1]])
    const {ip}=endpoint(match[2],port)
    const url=new URL(value)
    if(url.hostname!==ip || url.username || url.password ||
      [...url.searchParams.keys()].some(key=>/^(user(name)?|password|pass|pwd)$/i.test(key))) throw addressError
    return {ip,port,scheme:match[1],url:url.href}
  } catch { throw addressError }
}

export function createCamera(native) {
  let live
  function stop(channel) {
    if (!channel || channel!==live) return
    live=undefined
    clearTimeout(channel.timer)
    void native('camera',{op:'stop',id:channel.id}).catch(()=>{})
  }
  function arm(channel,ms) {
    clearTimeout(channel.timer)
    channel.timer=setTimeout(()=>stop(channel),ms)
  }
  return async (command,args={})=>{
    if(command==='camera_discover') return discover(native,args.localIp)
    if(command==='camera_stop') {
      if(live?.id===args.id) stop(live)
      return
    }
    if(command==='camera_open') {
      const device=target(args.address)
      const {username='',password=''}=args
      if(typeof username!=='string'||typeof password!=='string'||encode(username).length>256||
         encode(password).length>1024 || (!username && password) || /["\\\x00-\x1f\x7f]/.test(username)) throw denied
      stop(live)
      const id=token()
      const channel=live={id}
      const call=async(op,options)=>{
        if(live!==channel) throw stopped
        try {
          const value=await native('camera',{op,id,...options})
          if(live!==channel) throw stopped
          return value
        } catch { throw live===channel?offline:stopped }
      }
      // Defer handshake until the player asks for its first frame. This lets
      // the user stop an in-flight ONVIF request or TCP connect immediately.
      channel.frames=frames(device,{username,password},call)
      arm(channel,4000)
      return id
    }
    const channel=live
    if(!channel || channel.id!==args.id || command!=='camera_frame'||channel.pulling) throw stopped
    channel.pulling=true
    arm(channel,channel.ready?12000:32000)
    try {
      const {value}=await channel.frames.next()
      if(channel!==live || !value) throw stopped
      channel.ready=true
      arm(channel,4000)
      return value
    } catch (error) {
      stop(channel)
      throw [denied,invalid,noVideo,stopped,addressError].includes(error)?error:offline
    } finally { channel.pulling=false }
  }
}

function xml(text) {
  if (!text || text.length>1048576 || /<!DOCTYPE/i.test(text)) throw invalid
  const doc=new DOMParser().parseFromString(text,'application/xml')
  if(doc.querySelector('parsererror') || doc.getElementsByTagName('*').length>16384) throw invalid
  return doc
}
const nodes=(node,name)=>Array.from(node?.getElementsByTagNameNS('*',name)??[])
const field=(node,name)=>nodes(node,name)[0]?.textContent?.trim() || ''
const escape=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')

async function discover(native,localIp) {
  const id='urn:uuid:'+await native('uuid')
  const results=new Map()
  try {
    const responses=await native('camera',{op:'discover',id,ip:localIp || ''})
    for(const {ip,text} of responses) {
      try {
        const doc=xml(text)
        if(field(doc,'RelatesTo')!==id || results.has(ip)) continue
        for(const match of nodes(doc,'ProbeMatch')) {
          if(!field(match,'Types').split(/\s+/).some(value=>value.split(':').pop()==='NetworkVideoTransmitter')) continue
          for(const address of field(match,'XAddrs').split(/\s+/)) {
            if(!/^https?:/.test(address) || address.includes('?')) continue
            try { target(address,ip) } catch { continue }
            const label=field(match,'Scopes').match(/(?:^|\s)onvif:\/\/www\.onvif\.org\/name\/(\S+)/)
            const name=decodeURIComponent(label?.[1]||'').replace(/[\x00-\x1f\x7f]/g,'').slice(0,64).trim()
            results.set(ip,{name:name||'ONVIF 摄像头',address})
            break
          }
        }
      } catch { /* Ignore malformed replies from other multicast devices. */ }
    }
  } catch { throw '当前网络无法使用组播，请手动输入地址。' }
  return [...results.values()]
}

// Respond only to the selected viewer account's Digest challenge. Never fall
// back to Basic, credentials in a URL, alternate accounts or another host.
function authorize(challenge,{username,password},method,uri) {
  if (!username || !/^Digest\s/i.test(challenge) || /[\x00-\x1f\x7f]/.test(challenge)) throw denied
  const args=Object.fromEntries(Array.from(challenge.matchAll(/(\w+)=(?:"([^"\\]*)"|([^,\s"]+))/g),
    ([,k,quoted,value])=>[k.toLowerCase(),quoted??value]))
  const {realm,nonce,algorithm='MD5',qop,opaque}=args
  if(!realm || !nonce || !/^(MD5|SHA-256)$/i.test(algorithm) ||
      (qop && !qop.split(/\s*,\s*/).includes('auth'))) throw denied
  const hash=text=>bytesToHex((algorithm.toUpperCase()==='MD5'?md5:sha256)(encode(text)))
  const cnonce=token()
  const response=hash([hash([username,realm,password].join(':')),nonce,...(qop?['00000001',cnonce,'auth']:[]),
    hash(method+':'+uri)].join(':'))
  return 'Digest username="'+username+'", realm="'+realm+'", nonce="'+nonce+'", uri="'+uri+
    '", algorithm='+algorithm+', response="'+response+'"'+(qop?', qop=auth, nc=00000001, cnonce="'+cnonce+'"':'')+
    (opaque?', opaque="'+opaque+'"':'')
}

function security({username,password}) {
  if(!username) return ''
  const nonce=crypto.getRandomValues(new Uint8Array(16))
  const created=new Date().toISOString().split('.')[0]+'Z'
  const digest=base64(sha1(concatBytes(nonce,encode(created),encode(password))))
  const prefix='http://docs.oasis-open.org/wss/2004/01/'
  return '<s:Header><w:Security s:mustUnderstand="1" xmlns:w="'+prefix+'oasis-200401-wss-wssecurity-secext-1.0.xsd" '+
    'xmlns:u="'+prefix+'oasis-200401-wss-wssecurity-utility-1.0.xsd"><w:UsernameToken><w:Username>'+escape(username)+
    '</w:Username><w:Password Type="'+prefix+'oasis-200401-wss-username-token-profile-1.0#PasswordDigest">'+digest+
    '</w:Password><w:Nonce EncodingType="'+prefix+'oasis-200401-wss-soap-message-security-1.0#Base64Binary">'+base64(nonce)+
    '</w:Nonce><u:Created>'+created+'</u:Created></w:UsernameToken></w:Security></s:Header>'
}

async function resolve(device,account,call) {
  async function soap(url,action,params='') {
    const ns='http://www.onvif.org/ver10/'+(action==='GetCapabilities'?'device':'media')+'/wsdl'
    const body='<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:t="http://www.onvif.org/ver10/schema" '+
      'xmlns:m="'+ns+'">'+security(account)+'<s:Body><m:'+action+'>'+params+'</m:'+action+'></s:Body></s:Envelope>'
    const send=authorization=>call('soap',{url,action:ns+'/'+action,body,authorization})
    let response=await send()
    if(response.status===401) {
      const parsed=new URL(url)
      response=await send(authorize(response.challenge,account,'POST',parsed.pathname+parsed.search))
    }
    if([401,403].includes(response.status) || /NotAuthorized|FailedAuthentication/.test(response.text)) throw denied
    if(response.status!==200) throw invalid
    return xml(response.text)
  }
  const caps=await soap(device.url,'GetCapabilities','<m:Category>Media</m:Category>')
  const media=target(field(nodes(caps,'Media')[0],'XAddr'),device.ip,device.scheme)
  const profiles=await soap(media.url,'GetProfiles')
  const entries=nodes(profiles,'Profiles')
  const profile=['H264','H265'].map(kind=>entries.find(item=>
    field(nodes(item,'VideoEncoderConfiguration')[0],'Encoding')===kind)).find(Boolean)
  const key=profile?.getAttribute('token')
  if(!key) throw noVideo
  const result=await soap(media.url,'GetStreamUri','<m:StreamSetup><t:Stream>RTP-Unicast</t:Stream>'+
    '<t:Transport><t:Protocol>RTSP</t:Protocol></t:Transport></m:StreamSetup><m:ProfileToken>'+
    escape(key)+'</m:ProfileToken>')
  return target(field(result,'Uri'),device.ip,'rtsp')
}

// RTSP and RTP share a single TCP connection. Read one response or one
// interleaved packet at a time, regardless of native socket chunk boundaries.
async function* records(call) {
  let chunk=new Uint8Array()
  async function take(n) {
    const result=new Uint8Array(n)
    for(let offset=0;offset<n;) {
      if(!chunk.length) {
        const data=await call('read')
        if(!data || data.length>175000) throw offline
        chunk=unbase64(data)
      }
      const amount=Math.min(chunk.length,n-offset)
      if(!amount) throw offline
      result.set(chunk.subarray(0,amount),offset)
      chunk=chunk.subarray(amount)
      offset+=amount
    }
    return result
  }
  while(true) {
    const first=await take(4)
    if(first[0]===36) {
      yield {channel:first[1],packet:await take(first[2]*256+first[3])}
      continue
    }
    const header=new Uint8Array(16384)
    header.set(first)
    let n=4
    while(header[n-4]!==13||header[n-3]!==10||header[n-2]!==13||header[n-1]!==10) {
      if(n>=header.length) throw offline
      header[n++]=(await take(1))[0]
    }
    const [status,...lines]=decode(header.subarray(0,n-4)).split('\r\n')
    if(!/^RTSP\/1\.0 \d{3}\b/.test(status)) throw offline
    const headers=Object.create(null)
    for(const line of lines) {
      const colon=line.indexOf(':')
      if(colon<1) throw offline
      headers[line.slice(0,colon).toLowerCase()]=line.slice(colon+1).trim()
    }
    const size=Number(headers['content-length']??0)
    if(!Number.isSafeInteger(size)||size<0||size>524288) throw offline
    yield {status:Number(status.slice(9,12)),headers,body:decode(await take(size))}
  }
}

function track(sdp) {
  const tracks=[]
  for(const section of sdp.split(/^m=/m)) {
    if(!section.startsWith('video ')) continue
    const control=section.match(/^a=control:(\S+)/im)?.[1]
    for(const [,number,format] of section.matchAll(/^a=rtpmap:(\d+)\s+(H26[45])\/90000[ \t]*\r?$/gim)) {
      if(Number(number)>127) continue
      const hevc=format.toUpperCase()==='H265'
      const fmtp=section.split(/\r?\n/).find(line=>line.startsWith('a=fmtp:'+number+' ')) || ''
      const sets=Array.from(fmtp.matchAll(/sprop-(?:parameter-sets|vps|sps|pps)=([^;\s]+)/gi),
        ([,list])=>list.split(',').map(unbase64)).flat()
      tracks.push({payload:Number(number),sets,control,hevc})
    }
  }
  if(!tracks.length) throw noVideo
  return tracks.find(t=>!t.hevc) || tracks[0]
}

async function* frames(device,account,call) {
  await call('begin',{ip:device.ip})
  const stream=device.scheme==='rtsp'?device:await resolve(device,account,call)
  await call('connect',{ip:stream.ip,port:stream.port})
  const input=records(call)
  let sequence=0,session='',challenge
  async function send(method,url,headers='') {
    const auth=challenge?'Authorization: '+authorize(challenge,account,method,url)+'\r\n':''
    const payload=method+' '+url+' RTSP/1.0\r\nCSeq: '+(++sequence)+'\r\n'+
      (session?'Session: '+session+'\r\n':'')+headers+auth+'\r\n'
    await call('send',{data:base64(encode(payload))})
  }
  async function request(method,url,headers='') {
    await send(method,url,headers)
    let reply=(await input.next()).value
    if(reply.status===401 && !challenge) {
      challenge=reply.headers['www-authenticate']
      if(!challenge) throw denied
      await send(method,url,headers)
      reply=(await input.next()).value
    }
    if(reply.status===401||reply.status===403) throw denied
    if(reply.status!==200 || Number(reply.headers.cseq)!==sequence) throw offline
    return reply
  }
  const describe=await request('DESCRIBE',stream.url,'Accept: application/sdp\r\n')
  const {payload,sets,control,hevc}=track(describe.body)
  const base=target(describe.headers['content-base']||stream.url,stream.ip,'rtsp')
  const root=new URL(base.url)
  if(!root.pathname.endsWith('/')) root.pathname+='/'
  const setupUrl=control && control!=='*'?target(new URL(control,root).href,stream.ip,'rtsp'):base
  if(setupUrl.port!==stream.port || base.port!==stream.port) throw addressError
  const setup=await request('SETUP',setupUrl.url,'Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n')
  session=setup.headers.session?.split(';')[0] || ''
  if(!/^[\w.+$-]{1,256}$/.test(session)) throw offline
  const channel=Number(setup.headers.transport?.match(/interleaved=(\d+)-/i)?.[1]??0)
  await request('PLAY',base.url)
  const assemble=accessUnits(sets,hevc)
  let heartbeat=Date.now()
  for await (const {packet,channel:current,status} of input) {
    if(Date.now()-heartbeat>=20000) {
      heartbeat=Date.now()
      await send('OPTIONS',base.url)
    }
    if(!packet) {
      if(status===401||status===403) throw denied
      continue
    }
    if(current!==channel) continue
    if(packet.length<12 || packet[0]>>6!==2 || (packet[1]&127)!==payload) throw offline
    let offset=12+(packet[0]&15)*4
    const end=packet.length-((packet[0]&32)?packet.at(-1):0)
    const view=new DataView(packet.buffer)
    if(packet[0]&16) offset+=4+4*view.getUint16(offset+2)
    if(offset>=end) throw offline
    const frame=assemble(packet.subarray(offset,end),view.getUint32(4),packet[1]&128,view.getUint16(2))
    if(frame) yield frame
  }
}

// Read the fixed profile_tier_level fields after the HEVC SPS header.
// RFC 6381 strings use the compatibility flags in reverse bit order.
function codecName(sps,hevc) {
  if(!hevc) return 'avc1.'+bytesToHex(sps.subarray(1,4))
  const fields=sps.subarray(3).filter((b,i,data)=>!(b===3 && data[i-1]===0 && data[i-2]===0))
  if(fields.length<12) throw noVideo
  const profile=fields[0]
  let compatibility=0
  for(const byte of fields.slice(1,5).reverse()) {
    for(let i=0;i<8;i++) compatibility=compatibility*2+((byte>>i)&1)
  }
  const constraints=Array.from(fields.subarray(5,11),n=>n.toString(16).padStart(2,'0'))
  while(constraints.at(-1)==='00') constraints.pop()
  return ['hev1',' ABC'[profile>>6].trim()+(profile&31),compatibility.toString(16),
    (profile&32?'H':'L')+fields[11],...constraints].join('.')
}

// RFC 6184 and 7798 single, aggregated and fragmented NAL units. WebCodecs
// Annex B keyframes include the parameter sets, even when sent only in SDP.
function accessUnits(sets,hevc) {
  const start=Uint8Array.of(0,0,0,1)
  const type=data=>hevc?(data[0]>>1)&63:data[0]&31
  const required=hevc?[32,33,34]:[7,8]
  const params=new Map(sets.map(set=>[type(set),set]))
  let parts=[],size=0,key=false,fragment=false,ready=false,video=false
  let stamp,elapsed=0,lastSeq
  function append(value) {
    size+=value.length
    if(size>8*1024*1024 || parts.length>=8192) throw offline
    parts.push(value)
  }
  function nal(data) {
    const kind=type(data)
    if(data.length<(hevc?2:1) || (hevc?kind>=48:!kind||kind>=24) || fragment) throw offline
    if(required.includes(kind)) { params.set(kind,data);return }
    if(hevc?kind>=16&&kind<=21:kind===5) key=true
    if(hevc?kind<=31:kind<=5) video=true
    append(start)
    append(data)
  }
  return (data,time,marker,sequence)=>{
    if(lastSeq!==undefined && sequence!==((lastSeq+1)&65535)) throw offline
    lastSeq=sequence
    if(stamp!==undefined) elapsed+=(time-stamp)|0
    stamp=time
    const kind=type(data)
    if(kind===(hevc?48:24)) {
      for(let i=hevc?2:1;i<data.length;) {
        const next=i+2+data[i]*256+data[i+1]
        if(!(next<=data.length)) throw offline
        nal(data.subarray(i+2,next))
        i=next
      }
    } else if(kind===(hevc?49:28)) {
      const offset=hevc?2:1
      if(data.length<offset+2) throw offline
      const fu=data[offset]
      if(fu&128) {
        const header=hevc?Uint8Array.of((data[0]&129)|((fu&63)<<1),data[1]):Uint8Array.of((data[0]&224)|(fu&31))
        if(required.includes(type(header))) throw offline
        nal(header)
        fragment=true
      }
      if(!fragment) throw offline
      append(data.subarray(offset+1))
      if(fu&64) fragment=false
    } else nal(data)
    if(!marker) return
    if(fragment) throw offline
    let result
    if(video && (ready||key)) {
      const sps=params.get(hevc?33:7)
      if(!sps || sps.length<4 || !required.every(kind=>params.has(kind))) throw noVideo
      const codec=key?encode(codecName(sps,hevc)):new Uint8Array()
      const header=new Uint8Array(9)
      header[0]=codec.length
      new DataView(header.buffer).setBigInt64(1,BigInt(Math.round(elapsed*100/9)),true)
      const prefix=key?required.flatMap(kind=>[start,params.get(kind)]):[]
      result=concatBytes(header,codec,...prefix,...parts).buffer
      ready=true
    }
    parts=[]
    size=0
    key=video=false
    return result
  }
}
