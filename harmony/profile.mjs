import { pbkdf2Async } from '@noble/hashes/pbkdf2'
import { sha256 } from '@noble/hashes/sha2'
import { gcm } from '@noble/ciphers/aes'
const encode = bytes => btoa(Array.from(bytes, n=>String.fromCharCode(n)).join(''))
const decode = text => Uint8Array.from(atob(text), c=>c.charCodeAt(0))
const utf8 = new TextEncoder()
// ProfileFile.kt writes magic + salt + nonce + GCM ciphertext and tag.
// Base64 is used only between JavaScript, ArkTS and local history.
const magic = utf8.encode('ABPROFILE1')
const limit = 256 * 1024
async function key(password,salt) {
  if (password.length < 10) throw '配置密码至少 10 位'
  if (!crypto.subtle) return pbkdf2Async(sha256,utf8.encode(password),salt,{c:600000,dkLen:32})
  const base = await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveKey'])
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},
    base,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
}
export async function seal(data,password,portable=false) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plain=utf8.encode(JSON.stringify(data))
  const aad=portable ? magic : undefined
  if (portable && plain.length+magic.length+44>limit) throw '配置文件超过 256 KiB，请减少书签后重试'
  const secret=await key(password,salt)
  try {
    const bytes=secret instanceof Uint8Array ? gcm(secret,iv,aad).encrypt(plain)
      : new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},secret,plain))
    if (!portable) return JSON.stringify({version:1,salt:encode(salt),iv:encode(iv),data:encode(bytes)})
    const out=new Uint8Array(magic.length+28+bytes.length)
    out.set(magic)
    out.set(salt,magic.length)
    out.set(iv,magic.length+16)
    out.set(bytes,magic.length+28)
    return 'AB1:'+encode(out)
  } finally { if (secret instanceof Uint8Array) secret.fill(0) }
}
export async function unseal(text,password) {
  let secret
  try {
    let iv,salt,encrypted,aad
    if (text.startsWith('AB1:')) {
      const raw=decode(text.slice(4))
      if (raw.length>limit || raw.length<magic.length+44 || !magic.every((b,i)=>b===raw[i])) throw Error()
      aad=magic
      salt=raw.slice(magic.length,magic.length+16)
      iv=raw.slice(magic.length+16,magic.length+28)
      encrypted=raw.slice(magic.length+28)
    } else {
      // Legacy HarmonyOS JSON profiles remain readable.
      const p=JSON.parse(text)
      if (p.version!==1) throw Error()
      iv=decode(p.iv)
      salt=decode(p.salt)
      encrypted=decode(p.data)
      if (iv.length!==12 || salt.length!==16 || encrypted.length<16) throw Error()
    }
    secret=await key(password,salt)
    const plain=secret instanceof Uint8Array ? gcm(secret,iv,aad).decrypt(encrypted)
      : await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad},secret,encrypted)
    return JSON.parse(new TextDecoder().decode(plain))
  } catch { throw '配置密码错误、格式不兼容或文件损坏' }
  finally { if (secret instanceof Uint8Array) secret.fill(0) }
}
