import { backupFolderName, backupFolderHint } from '../src/backupFolder.ts'

export const fileApi = 'https://pan.baidu.com/rest/2.0/xpan/file'
export const form = fields => ({body:new URLSearchParams(fields).toString()})

export function directory(folder) {
  const name = backupFolderName(folder)
  if (!name) throw backupFolderHint
  return '/apps/' + name
}

export class NetdiskError extends Error {
  constructor(code) {
    super('百度网盘请求失败 ' + code)
    this.code = code
  }
}

const missing = e => e instanceof NetdiskError && [-9,31066].includes(e.code)
async function exists(send,dir) {
  try {
    const result = await send(fileApi,{method:'list',dir,start:0,limit:1})
    if (!Array.isArray(result.list)) throw '无法确认网盘备份目录。'
    return true
  } catch (e) {
    if (missing(e)) return false
    throw e
  }
}

// The caller supplies requests bound to one account and its cancellation guard.
// Probe from the leaf up, never listing /apps or unrelated directories.
async function createParents(send,dir) {
  if (!dir.startsWith('/apps/') || directory(dir.slice(6)) !== dir) throw backupFolderHint
  const paths = [dir]
  let parent = dir.slice(0,dir.lastIndexOf('/'))
  while (parent !== '/apps' && !await exists(send,parent)) {
    paths.push(parent)
    parent = parent.slice(0,parent.lastIndexOf('/'))
  }
  for (const path of paths.reverse()) {
    try {
      const created = await send(fileApi,{method:'create'},form({path,size:0,isdir:1,rtype:0,block_list:'[]'}))
      if (created.path !== path || created.isdir !== 1) throw '网盘返回的目录不匹配。'
    } catch (e) {
      // A concurrent uploader may have won the race. A file with the same
      // name is not a valid destination, so verify before proceeding.
      if (!(e instanceof NetdiskError) || ![-8,31061].includes(e.code)) throw e
      if (!await exists(send,path)) throw e
    }
  }
}

export async function ensureDirectory(send,dir) {
  if (!await exists(send,dir)) await createParents(send,dir)
}

export async function withDirectory(send,dir,operation) {
  try { return await operation() }
  catch (e) {
    if (!missing(e)) throw e
    await createParents(send,dir)
    return operation()
  }
}
