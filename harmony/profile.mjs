import { pbkdf2Async } from '@noble/hashes/pbkdf2'
import { sha256 } from '@noble/hashes/sha2'
import { gcm } from '@noble/ciphers/aes'
const encode = bytes => btoa(Array.from(bytes, n=>String.fromCharCode(n)).join(''))
const decode = text => Uint8Array.from(atob(text), c=>c.charCodeAt(0))
const utf8 = new TextEncoder()
async function key(password,salt) {
  if (password.length < 10) throw '配置密码至少 10 位'
  if (!crypto.subtle) return pbkdf2Async(sha256,utf8.encode(password),salt,{c:600000,dkLen:32})
  const base = await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveKey'])
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},
    base,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
}
export async function seal(data,password) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const secret=await key(password,salt)
  const plain=utf8.encode(JSON.stringify(data))
  const bytes=secret instanceof Uint8Array ? gcm(secret,iv).encrypt(plain)
    : await crypto.subtle.encrypt({name:'AES-GCM',iv},secret,plain)
  return JSON.stringify({version:1,salt:encode(salt),iv:encode(iv),data:encode(new Uint8Array(bytes))})
}
export async function unseal(text,password) {
  try {
    const p=JSON.parse(text)
    if (p.version!==1) throw Error()
    const iv=decode(p.iv), salt=decode(p.salt), encrypted=decode(p.data)
    if (iv.length!==12 || salt.length!==16 || encrypted.length<16) throw Error()
    const secret=await key(password,salt)
    const plain=secret instanceof Uint8Array ? gcm(secret,iv).decrypt(encrypted)
      : await crypto.subtle.decrypt({name:'AES-GCM',iv},secret,encrypted)
    return JSON.parse(new TextDecoder().decode(plain))
  } catch { throw '配置密码错误、格式不兼容或文件损坏' }
}
