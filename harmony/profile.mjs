const encode = bytes => btoa(Array.from(bytes, n=>String.fromCharCode(n)).join(''))
const decode = text => Uint8Array.from(atob(text), c=>c.charCodeAt(0))
const utf8 = new TextEncoder()
async function key(password,salt) {
  if (password.length < 10) throw '配置密码至少 10 位'
  const base = await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveKey'])
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},
    base,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
}
export async function seal(data,password) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = await crypto.subtle.encrypt({name:'AES-GCM',iv},await key(password,salt),utf8.encode(JSON.stringify(data)))
  return JSON.stringify({version:1,salt:encode(salt),iv:encode(iv),data:encode(new Uint8Array(bytes))})
}
export async function unseal(text,password) {
  try {
    const p=JSON.parse(text)
    if (p.version!==1) throw Error()
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(p.iv)},await key(password,decode(p.salt)),decode(p.data))
    return JSON.parse(new TextDecoder().decode(plain))
  } catch { throw '配置密码错误、格式不兼容或文件损坏' }
}
