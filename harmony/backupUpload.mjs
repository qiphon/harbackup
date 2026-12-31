import { sha256 } from '@noble/hashes/sha2'
import { fileApi, form, withDirectory, ensureDirectory } from './backupDirectory.mjs'
const uploadApi = 'https://d.pcs.baidu.com/rest/2.0/pcs/superfile2'
const prefix = /^(.*\/autobackup-file-)([\da-f-]{36})(-.+)$/i

// Only the opaque upload ID and generated UUID are persisted, in native private
// storage. A fresh hash binds the resume key to account, name and every block.
async function checkpointKey(token, path, size, hashes) {
  const bytes = new TextEncoder().encode(JSON.stringify([token,path,size,hashes]))
  const key = sha256(bytes)
  return Array.from(new Uint8Array(key), n => n.toString(16).padStart(2,'0')).join('')
}

export function createUploader(native, json, getAccount, revision) {
  const pending = new Set()
  return async function upload(path, source, guard, token = getAccount().access_token, prepared, progress) {
    const rev = revision()
    if (!token) throw '请先登录'
    function current() {
      if (revision() !== rev) throw '账号已切换'
    }
    async function send(api, args, opts) {
      await guard?.()
      current()
      const value = await json(api, {...args,access_token:token}, opts)
      current()
      return value
    }
    await guard?.()
    current()
    const {size,hashes,contentMd5} = prepared ?? await native('hash',source)
    const dir = path.slice(0,path.lastIndexOf('/'))
    // Configuration backup skips the batch listing, so provision nested
    // directories up front even if precreate returns a generic error.
    if (source.text !== undefined && dir.slice(6).includes('/')) await ensureDirectory(send,dir)
    const parts = path.match(prefix)
    const logical = parts ? parts[1] + parts[3] : path
    const id = source.text === undefined ? await checkpointKey(token,logical,size,hashes) : ''
    current()
    if (id && pending.has(id)) throw '该文件正在上传'
    if (id) pending.add(id)
    try {
      let prior
      if (id) {
        try {
          const record = JSON.parse(await native('uploadCheckpoint',{id}))
          if (typeof record?.uploadid === 'string' && record.uploadid &&
              (!parts || /^[\da-f-]{36}$/i.test(record.uuid))) prior = record
        } catch { /* Missing or corrupt checkpoint, request a new session. */ }
      }
      if (prepared && parts && prior?.uuid !== parts[2]) prior = undefined
      if (prior && parts) path = parts[1] + prior.uuid + parts[3]
      const fields = {path,size,isdir:0,rtype:0,block_list:JSON.stringify(hashes)}
      const prepare = (extra={}) => send(fileApi,{method:'precreate'},form({...fields,autoinit:1,...extra}))
      const save = async text => {
        if (id) await native('uploadCheckpoint',{id,text}).catch(()=>{})
      }
      const verify = async result => {
        if ((result.path != null && result.path !== path) ||
            (result.fs_id != null && !/^[1-9]\d*$/.test(String(result.fs_id))) ||
            (result.size != null && Number(result.size) !== size)) throw '网盘文件校验失败'
        await save('')
        return path
      }
      // A dropped create response can leave a completed file at the target.
      // Never re-send or acknowledge an unverified file at that path.
      if (prior?.finalizing) {
        for (let start=0; ; start+=100) {
          const page = () => send(fileApi,{method:'list',dir,start,limit:100})
          const {list} = start ? await page() : await withDirectory(send,dir,page)
          if (!Array.isArray(list)) throw '无法核对网盘目录，请重试。'
          const entry = list.find(item => item.path === path)
          if (entry) {
            if (entry.isdir !== 0 || !/^[1-9]\d*$/.test(String(entry.fs_id)) ||
                entry.size !== size || !/^[\da-f]{32}$/i.test(contentMd5) ||
                typeof entry.md5 !== 'string' || entry.md5.toLowerCase() !== contentMd5.toLowerCase()) throw '无法核验网盘已有文件，请检查备份目录。'
            return await verify(entry)
          }
          if (list.length < 100) break
        }
      }
      const uuid = prior?.uuid ?? parts?.[2]
      const pre = await withDirectory(send,dir,async () => {
        try { return await prepare(prior ? {uploadid:prior.uploadid} : {}) }
        catch (error) {
          if (!prior || error !== '上传会话已过期') throw error
          await save('')
          prior = undefined
          return prepare()
        }
      })
      if (pre.return_type === 2 && !pre.uploadid) return await verify(pre)
      const {block_list:needed,uploadid} = pre
      if (!uploadid || typeof uploadid !== 'string' || !Array.isArray(needed) ||
          new Set(needed).size !== needed.length ||
          needed.some(i => !Number.isInteger(i) || i < 0 || i >= hashes.length)) throw '预上传失败'
      const checkpoint = {uploadid,uuid}
      await save(JSON.stringify(checkpoint))

      const length = i => Math.min(4194304,size-i*4194304)
      let sent = size-needed.reduce((sum,i)=>sum+length(i),0)
      progress?.(sent)
      // Re-query precreate on every retry. The server decides what is missing.
      // Drain all in-flight requests before reporting failure or reusing the ID.
      for (let start=0; start<needed.length; start+=4) {
        const results = await Promise.allSettled(needed.slice(start,start+4).map(async part => {
          // Only temporary, idempotent blocks are safe to repeat. Each
          // attempt re-checks cancellation, network policy and source MD5.
          const put = () => send(uploadApi,
            {method:'upload',type:'tmpfile',path,uploadid,partseq:part},{...source,part,checksum:hashes[part]})
          const result = await put().catch(error => {
            if (error !== '分片传输暂时中断') throw error
            return put()
          })
          if (typeof result.md5 !== 'string' || result.md5.toLowerCase() !== hashes[part].toLowerCase())
            throw '分片校验失败'
          sent += length(part)
          progress?.(sent)
        }))
        const failed = results.find(r => r.status === 'rejected')
        if (failed) throw failed.reason
      }
      await save(JSON.stringify({...checkpoint,finalizing:true}))
      const create = () => send(fileApi,{method:'create'},form({...fields,uploadid}))
      return await verify(await withDirectory(send,dir,create))
    } finally {
      pending.delete(id)
    }
  }
}
