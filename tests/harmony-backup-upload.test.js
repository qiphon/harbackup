import { expect, it, vi } from 'vitest'
import { createUploader } from '../harmony/backupUpload.mjs'

function setup() {
  const hashes = ['aa','bb','cc','dd','ee']
  const checkpoints = new Map()
  const calls = []
  const request = vi.fn(async (api, params, opts) => {
    calls.push({...params,...Object.fromEntries(new URLSearchParams(opts.body))})
    if (params.method === 'precreate') return {uploadid:'session',block_list:calls.at(-1).uploadid ? [4] : [0,1,2,3,4]}
    if (params.method === 'upload') return {md5:hashes[params.partseq].toUpperCase()}
    return {errno:0}
  })
  const native = vi.fn(async (name,args) => {
    if (name === 'hash') return {size:17,hashes}
    if (name === 'uploadCheckpoint') {
      if (args.text === undefined) return checkpoints.get(args.id) || ''
      if (args.text) checkpoints.set(args.id,args.text)
      else checkpoints.delete(args.id)
    }
  })
  let generation = 0
  const fresh = () => createUploader(native,request,()=>({access_token:'secret'}),()=>generation)
  const path = n => '/apps/Backup/autobackup-file-00000000-0000-0000-0000-00000000000'+n+'-private.jpg'
  return {calls,request,checkpoints,native,hashes,fresh,path,reset:()=>{generation++}}
}

it('resumes a verified file on restart with the same UUID and rechecks the server block list',async()=>{
  const {path,fresh,request,checkpoints,calls} = setup()
  const original = request.getMockImplementation()
  request.mockImplementation(async (api,params,opts)=>{
    if (params.partseq === 4) throw 'offline'
    return original(api,params,opts)
  })
  await expect(fresh()(path(1),{index:1})).rejects.toBe('offline')
  expect(checkpoints.size).toBe(1)
  expect(JSON.stringify([...checkpoints])).not.toMatch(/secret|private/)
  expect(calls.map(c=>c.partseq)).toEqual([undefined,0,1,2,3])
  calls.length=0
  request.mockImplementation(original)
  expect(await fresh()(path(2),{index:3})).toBe(path(1))
  expect(calls.map(c=>c.method)).toEqual(['precreate','upload','create'])
  expect(calls[0]).toMatchObject({path:path(1),uploadid:'session'})
  expect(calls[1]).toMatchObject({partseq:4,path:path(1)})
  expect(checkpoints.size).toBe(0)
})
it('uses four parallel requests at most, drains pending workers before retry and never finalizes a bad hash',async()=>{
  const {request,fresh,path,calls} = setup()
  const original = request.getMockImplementation()
  const release = []
  request.mockImplementation((api,params,opts) => {
    if (params.method === 'upload') return new Promise(resolve=>release.push(resolve))
    return original(api,params,opts)
  })
  let returned = false
  const pending = fresh()(path(1),{index:0}).catch(e=>{ returned=true; return e })
  await vi.waitFor(()=>expect(release).toHaveLength(4))
  release[0]({md5:'wrong'})
  await new Promise(resolve=>setTimeout(resolve,5))
  expect(returned).toBe(false)
  release.slice(1).forEach(fn=>fn({md5:'bad'}))
  expect(await pending).toBe('分片校验失败')
  expect(release).toHaveLength(4)
  expect(calls.some(c=>c.method==='create')).toBe(false)
})
it('does not reuse a checkpoint across account tokens, file contents or directories',async()=>{
  const {request,fresh,path,calls,hashes} = setup()
  const original = request.getMockImplementation()
  request.mockImplementation((api,params,opts)=> {
    if (params.method === 'upload') throw 'offline'
    return original(api,params,opts)
  })
  await expect(fresh()(path(1),{index:1})).rejects.toBe('offline')
  await expect(fresh()(path(2),{index:1},undefined,'other')).rejects.toBe('offline')
  await expect(fresh()(path(3).replace('/Backup/','/B/'),{index:1})).rejects.toBe('offline')
  hashes[0] = 'ff'
  await expect(fresh()(path(4),{index:1})).rejects.toBe('offline')
  expect(calls.map(c=>c.access_token)).toEqual(['secret','other','secret','secret'])
  expect(calls.every(c=>!c.uploadid)).toBe(true)
})
it('safely restarts one expired session and checks final path and size',async()=>{
  const {request,fresh,path,calls} = setup()
  const original = request.getMockImplementation()
  request.mockImplementation(async (api,params,opts)=>{
    if (params.method==='upload') throw 'offline'
    return original(api,params,opts)
  })
  await expect(fresh()(path(1),{index:1})).rejects.toBe('offline')
  request.mockImplementation(original).mockRejectedValueOnce('上传会话已过期')
  expect(await fresh()(path(2),{index:1})).toBe(path(1))
  expect(calls[1].uploadid).toBeUndefined()
  request.mockResolvedValueOnce({return_type:2,size:1,path:path(3)})
  await expect(fresh()(path(3),{index:1})).rejects.toBe('网盘文件校验失败')
})
it.each([[[-1]],[[0,0]],[[6]],[[1.1]],[['0']]])('rejects invalid server indexes %j',async block_list=>{
  const {request,fresh,path} = setup()
  request.mockResolvedValueOnce({uploadid:'session',block_list})
  await expect(fresh()(path(1),{index:0})).rejects.toBe('预上传失败')
  expect(request).toHaveBeenCalledTimes(1)
})
it('checks the account and network policy between requests',async()=>{
  const {fresh,path,request,reset} = setup()
  await expect(fresh()(path(1),{index:0},reset)).rejects.toBe('账号已切换')
  expect(request).not.toHaveBeenCalled()
  const guard = vi.fn().mockResolvedValueOnce().mockResolvedValueOnce().mockRejectedValue('wifi')
  await expect(fresh()(path(1),{index:0},guard)).rejects.toBe('wifi')
  expect(request).toHaveBeenCalledTimes(1)
})

it('reconciles a lost create response against all pages before sending to another Baidu target again',async()=>{
  const {fresh,request,checkpoints,native}=setup()
  const path='/apps/Backup/autobackup-secondary-catalog-item.jpg'
  const file={index:-1}, contentMd5='a'.repeat(32)
  const original=native.getMockImplementation()
  native.mockImplementation((name,args)=>name==='hash' ? {size:4,hashes:[contentMd5],contentMd5}:original(name,args))
  request.mockResolvedValueOnce({uploadid:'session',block_list:[]}).mockRejectedValueOnce('offline')
  await expect(fresh()(path,file,undefined,'secondary')).rejects.toBe('offline')
  expect(JSON.parse([...checkpoints.values()][0])).toEqual({uploadid:'session',finalizing:true})
  const remote={path,size:4,fs_id:'9044228833677889912',md5:contentMd5.toUpperCase(),isdir:0}
  for (const bad of [{md5:undefined},{md5:'b'.repeat(32)},{size:7},{isdir:1},{fs_id:'0'}]) {
    request.mockResolvedValueOnce({list:[{...remote,...bad}]})
    await expect(fresh()(path,file,undefined,'secondary')).rejects.toContain('无法核验')
    expect(checkpoints.size).toBe(1)
  }
  request.mockResolvedValueOnce({list:Array.from({length:100},()=>({...remote,path:'/apps/Backup/other'}))})
    .mockResolvedValueOnce({list:[remote]})
  expect(await fresh()(path,file,undefined,'secondary')).toBe(path)
  expect(request.mock.calls.at(-1)[1]).toMatchObject({method:'list',dir:'/apps/Backup',start:100,access_token:'secondary'})
  expect(request.mock.calls.slice(2).every(([,args])=>args.method==='list')).toBe(true)
  expect(checkpoints.size).toBe(0)
})

it('resumes a pending merge only after checking that the file does not already exist',async()=>{
  const {fresh,path,request,checkpoints}=setup()
  request.mockResolvedValueOnce({uploadid:'session',block_list:[]}).mockRejectedValueOnce('offline')
  await expect(fresh()(path(1),{index:1})).rejects.toBe('offline')
  request.mockResolvedValueOnce({list:[]}).mockResolvedValueOnce({uploadid:'session',block_list:[]})
    .mockResolvedValueOnce({fs_id:'18',path:path(1),size:17})
  expect(await fresh()(path(2),{index:2})).toBe(path(1))
  expect(request.mock.calls.slice(2).map(([,args])=>args.method)).toEqual(['list','precreate','create'])
  expect(checkpoints.size).toBe(0)
})

it('resumes above 4 GiB and only retries the missing temporary block, once',async()=>{
  const {native,fresh,path,request}=setup()
  const hashes=Array(1025).fill('ab'), size=2**32+123
  const progress=vi.fn(), guard=vi.fn()
  native.mockResolvedValueOnce({size,hashes})
  request.mockResolvedValueOnce({uploadid:'session',block_list:[1024]})
    .mockRejectedValueOnce('分片传输暂时中断').mockResolvedValueOnce({md5:'ab'})
    .mockResolvedValueOnce({path:path(1),size})
  await fresh()(path(1),{index:1},guard,undefined,undefined,progress)
  expect(request.mock.calls.map(([,p])=>p.method)).toEqual(['precreate','upload','upload','create'])
  expect(request.mock.calls[1][2]).toMatchObject({part:1024,checksum:'ab'})
  expect(request.mock.calls[2]).toEqual(request.mock.calls[1])
  expect(progress.mock.calls.map(([n])=>n)).toEqual([2**32,size])
})

it('leaves the checkpoint after a second interruption and never retries create',async()=>{
  const {fresh,path,request,checkpoints}=setup()
  request.mockResolvedValueOnce({uploadid:'session',block_list:[0]}).mockRejectedValue('分片传输暂时中断')
  await expect(fresh()(path(1),{index:1})).rejects.toBe('分片传输暂时中断')
  expect(request).toHaveBeenCalledTimes(3)
  expect(checkpoints.size).toBe(1)
  request.mockResolvedValueOnce({uploadid:'session',block_list:[]})
  await expect(fresh()(path(1),{index:1})).rejects.toBe('分片传输暂时中断')
  expect(request).toHaveBeenCalledTimes(5)
})
