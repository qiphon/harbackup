// Wire-compatible with crates/lan-transfer/src/sharing.rs and sharing/trust.rs.
// A nearby name/IP is a hint only. The session proof binds both callback links.
import { x25519 } from '@noble/curves/ed25519'
import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { sha256 } from '@noble/hashes/sha2'
import { hmac } from '@noble/hashes/hmac'
import { bytesToHex, concatBytes, equalBytes } from '@noble/ciphers/utils'
import { encode, decode, token, endpoint } from './lan-http.mjs'

const idPattern=/^[0-9a-f]{32}$/
const trustPattern=/^[0-9a-f]{64}$/
const randomKey=()=>crypto.getRandomValues(new Uint8Array(32))
const mac=(key,role,nonce='',link='',suffix=new Uint8Array())=>
  hmac(sha256,encode(key),concatBytes(encode(role+'\0'+nonce+'\0'+link+'\0'),suffix))
const secret=(key,remote,nonce)=>bytesToHex(sha256(concatBytes(encode('autobackup-pair-v1'),
  x25519.getSharedSecret(key,bytes32(remote)),encode(nonce))))
function bytes32(value){
  if(!Array.isArray(value)||value.length!==32||value.some(x=>!Number.isInteger(x)||x<0||x>255)) throw 403
  return Uint8Array.from(value)
}
export function validName(name){
  return typeof name==='string' && name.trim().length>0 && !/[\x00-\x1f\x7f]/.test(name) && encode(name).length<=96
}
function validate(pair,ip,port) {
  const match=/^http:\/\/([\d.]+):([1-9]\d{0,4})\/([a-f0-9]{32})$/.exec(pair.link)
  if(!match||match[1]!==ip||port&&Number(match[2])!==port||!validName(pair.name)) throw 403
  return {...endpoint(ip,Number(match[2])),name:pair.name}
}

export function trusts(storage) {
  return JSON.parse(storage.getItem('lan.trust')||'[]').filter(row=>{
    try{
      endpoint(row.ip,row.port)
      return trustPattern.test(row.id)&&validName(row.name)
    }catch{return false}
  }).slice(0,32)
}
export async function forget(call,storage,device) {
  const rows=trusts(storage)
  const rest=rows.filter(row=>row.ip!==device.ip||row.name!==device.name)
  storage.setItem('lan.trust',JSON.stringify(rest))
  for(const row of rows) if(!rest.includes(row)) await call('forget',{id:row.id}).catch(()=>{})
}
export function pairing(call,storage,session,request,remember) {
  const pending=new Map()
  const limits=new Map()
  const local=grant=>({name:session.name,link:'http://'+session.address+'/'+grant})
  const active=()=>{ if(!session.alive) throw 410 }
  const allowed=id=>!session.paused.has(id)&&trusts(storage).some(r=>r.id===id)
  async function keyFor(id) {
    const key=await call('key',{id})
    if(!allowed(id)||!trustPattern.test(key)||bytesToHex(mac(key,'auto-id-v1'))!==id) throw 403
    return key
  }
  async function finish(pair,grant,device,credentials,dial,first,second) {
    active()
    const {pin,enroll,resume}=credentials
    let trustId=resume
    if(enroll || resume){
      if(enroll){
        const key=bytesToHex(mac(pin,'auto-pair-v1'))
        trustId=bytesToHex(mac(key,'auto-id-v1'))
        await call('trust',{id:trustId,data:key})
      }
      active()
      if(resume && !allowed(resume)) throw 403
      const old=trusts(storage)
      const rows=[{...device,id:trustId,dial},...old.filter(r=>r.id!==trustId&&
        (r.ip!==device.ip||r.name!==device.name))].slice(0,32)
      storage.setItem('lan.trust',JSON.stringify(rows))
      for(const row of old) if(!rows.some(r=>r.id===row.id)) void call('forget',{id:row.id}).catch(()=>{})
    }
    await remember({...device,link:pair.link,grant,trustId,key:mac(pin,'screen-key',first,second),
      sent:0n,received:0n,history:[],missed:0})
  }
  async function connect({device,pin,autoPair},resume) {
    active()
    endpoint(device.ip,device.port)
    if(device.ip===session.ip || !validName(device.name)) throw '设备信息无效'
    const address='http://'+device.ip+':'+device.port
    const nonce=token()
    let response,privateKey,saved
    if(pin!==null && pin!==undefined) {
      if(!/^[0-9a-f]{12}$/i.test(pin)) throw '请输入 12 位配对码'
      pin=pin.toLowerCase()
      response=await request(address+'/pair','POST',{nonce,proof:[...mac(pin,'client',nonce)]})
    }else{
      privateKey=randomKey()
      const proposal={name:session.name,nonce,public:[...x25519.getPublicKey(privateKey)],auto_pair:!resume&&autoPair===true}
      if(resume) {
        saved=await keyFor(resume)
        active()
        const signature=[...mac(saved,'auto-client-v1',nonce,proposal.name,bytes32(proposal.public))]
        response=await request(address+'/pair/resume','POST',{id:resume,signature,proposal})
      } else response=await request(address+'/pair/request','POST',proposal)
    }
    active()
    if(response.status!==200) throw ({403:'配对请求被拒绝或配对码已失效',408:'对方未及时确认',409:'对方正在处理其他请求',429:'配对过于频繁，请稍后重试'})[response.status]||'连接失败，请确认对方已开启共享'
    const data=JSON.parse(decode(response.body))
    const paired=privateKey?data.paired:data
    const enroll=!!privateKey&&!resume&&autoPair===true&&data.auto_pair===true
    if(privateKey) {
      pin=secret(privateKey,data.public,nonce)
      if(saved) pin=bytesToHex(mac(saved,'auto-session-v1',nonce,pin))
    }
    const pair=paired.device
    const target=validate(pair,device.ip,device.port)
    if(!equalBytes(mac(pin,enroll?'server-auto':'server',nonce,pair.link),bytes32(paired.proof))) throw '对方身份校验失败'
    const grant=token(), own=local(grant)
    const registered=await request(pair.link+'/peer','POST',{...own,sessions:true,
      screen_proof:[...mac(pin,enroll?'register-auto':'screen-register',own.link,pair.link)]})
    if(registered.status!==204) throw '双向连接失败，请检查网络或重新配对'
    await finish(pair,grant,target,{pin,enroll,resume},true,own.link,pair.link)
    return enroll
  }
  function rateLimit(path){
    const now=Date.now(), resume=path==='/pair/resume'
    const list=(limits.get(path)||[]).filter(t=>t>now-(resume?10000:60000))
    if(list.length>=(resume?64:10)) throw 429
    list.push(now)
    limits.set(path,list)
  }
  function answer({id,accept,autoPair}){
    if(!session.invitation || session.invitation.id!==id) throw '邀请已失效'
    session.decide(accept===true,autoPair===true)
  }
  async function proposal({path,body,ip}) {
    active()
    rateLimit(path)
    const a=JSON.parse(decode(body))
    const resume=path==='/pair/resume'?a.id:undefined
    const manual=path==='/pair'
    const p=path==='/pair/resume'?a.proposal:a
    if(!idPattern.test(p.nonce)) throw 400
    let pin,enroll=false,pub
    if(manual){
      pin=session.pin
      if(!equalBytes(mac(pin,'client',p.nonce),bytes32(p.proof))) throw 403
      for(const [id,entry] of pending) if(entry.manual) pending.delete(id)
    }else{
      if(!validName(p.name)) throw 400
      const privateKey=randomKey()
      pub=[...x25519.getPublicKey(privateKey)]
      pin=secret(privateKey,p.public,p.nonce)
      if(path==='/pair/resume'){
        if(!trustPattern.test(resume)||!trusts(storage).some(t=>t.id===resume&&!t.dial)) throw 403
        const saved=await keyFor(resume)
        if(!equalBytes(mac(saved,'auto-client-v1',p.nonce,p.name,bytes32(p.public)),bytes32(a.signature))) throw 403
        pin=bytesToHex(mac(saved,'auto-session-v1',p.nonce,pin))
      }else{
        if(session.invitation) throw 409
        session.invitation={id:token(),name:p.name,ip,auto_pair:p.auto_pair===true}
        enroll=await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>session.decide(false,false,408),45000)
          session.decide=(accept,auto,reason=403)=>{
            clearTimeout(timer)
            session.invitation=session.decide=undefined
            if(accept) resolve(auto&&p.auto_pair===true)
            else reject(reason)
          }
        })
      }
    }
    active()
    for(const [id,entry] of pending) if(entry.until<=Date.now()||resume&&entry.resume===resume) pending.delete(id)
    if(pending.size>=32) throw 429
    const grant=token(),device=local(grant)
    pending.set(grant,{pin,enroll,resume,ip,manual,name:p.name,until:Date.now()+(manual?30000:15000)})
    const paired={device,sessions:true,proof:[...mac(pin,enroll?'server-auto':'server',p.nonce,device.link)]}
    return {type:'application/json',body:JSON.stringify(manual?paired:{paired,auto_pair:enroll,public:pub})}
  }
  async function register({ip,body},grant){
    const credential=pending.get(grant),pair=JSON.parse(decode(body))
    if(!credential||Date.now()>=credential.until||credential.ip!==ip||
        (!credential.manual&&credential.name!==pair.name)) throw 403
    const device=validate(pair,ip)
    const {pin,enroll,resume}=credential,own=local(grant)
    const expected=mac(pin,enroll?'register-auto':'screen-register',pair.link,own.link)
    if(!equalBytes(expected,bytes32(pair.screen_proof))) throw 403
    pending.delete(grant)
    await finish(pair,grant,device,credential,false,pair.link,own.link)
    if(!resume){
      session.pin=token().slice(0,12)
      for(const [id,entry] of pending) if(entry.manual) pending.delete(id)
    }
    return {status:204}
  }
  return {answer,connect,proposal,register}
}

function chat(peer,grant,counter) {
  const key=hmac(sha256,peer.key,encode('autobackup/chat/v1:'+grant))
  const nonce=new Uint8Array(12)
  nonce.set(counter,4)
  return chacha20poly1305(key,nonce)
}
export function outgoing(peer,text) {
  const bytes=encode(text)
  if(!text.trim()||bytes.length>4096) throw '消息不能为空或超过 4096 字节'
  const counter=new Uint8Array(8)
  new DataView(counter.buffer).setBigUint64(0,++peer.sent)
  const cipher=chat(peer,peer.link.split('/').pop(),counter)
  return concatBytes(cipher.encrypt(bytes),counter)
}
export function incoming(peer,bytes){
  if(bytes.length<25||bytes.length>4120) throw 403
  const counter=bytes.slice(-8), seq=new DataView(counter.buffer).getBigUint64(0)
  if(seq<=peer.received) throw 403
  const message=decode(chat(peer,peer.grant,counter).decrypt(bytes.subarray(0,-8)))
  if(!message.trim()) throw 403
  peer.received=seq
  return message
}
export function sealFrame(peer,frame){
  const nonce=crypto.getRandomValues(new Uint8Array(12))
  return concatBytes(chacha20poly1305(peer.key,nonce).encrypt(encode(frame)),nonce)
}
export function openFrame(peer,bytes){
  if(bytes.length<29||bytes.length>1500028) throw '画面无效'
  return decode(chacha20poly1305(peer.key,bytes.slice(-12)).decrypt(bytes.subarray(0,-12)))
}
