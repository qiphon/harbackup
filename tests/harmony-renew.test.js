import { it, expect, vi } from 'vitest'
import { createCommands } from '../harmony/commands.mjs'

function client() {
  const values=new Map()
  const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}
  let login={appKey:'app',secretKey:'secret',access_token:'old',refresh_token:'refresh',expires:1}
  const native=vi.fn(async(action,a)=>{
    if(action==='credentials') {
      if(a.text) login=JSON.parse(a.text)
      return JSON.stringify(login)
    }
    if(action==='request') {
      const url=new URL(a.url)
      if(url.pathname.endsWith('/device/code')) return '{"device_code":"private","user_code":"display"}'
      if(url.pathname.endsWith('/token')) {
        expect(url.searchParams.get('grant_type')).toBe('refresh_token')
        return JSON.stringify({access_token:'new',refresh_token:'rotated',expires_in:3600})
      }
      expect(url.searchParams.get('access_token')).toBe('new')
      return '{"list":[]}'
    }
  })
  return { invoke:createCommands(native,storage), native, account:()=>login, values }
}
it('shares one refresh across simultaneous requests and saves rotation only in the asset store',async()=>{
  const {invoke,native,account,values}=client()
  await invoke('baidu_auth_status')
  await Promise.all([invoke('drive_list',{directory:'/'}),invoke('drive_list',{directory:'/videos'})])
  expect(native.mock.calls.filter(([action,a])=>action==='request' && a.url.includes('/token?'))).toHaveLength(1)
  expect(account().refresh_token).toBe('rotated')
  expect(JSON.stringify([...values])).not.toMatch(/rotated|secret|refresh_token/)
})
it('validates the scanned private endpoint without opening a paired URL as a webpage',async()=>{
  const {invoke,native}=client()
  const code='autobackup://pair/v1/192.168.0.1:45873/abc123456789'
  native.mockResolvedValueOnce(code)
  expect(await invoke('lan_scan_pair')).toBe(code)
  native.mockResolvedValueOnce(code.replace('192.168.0.1','8.8.8.8'))
  await expect(invoke('lan_scan_pair')).rejects.toBeTruthy()
  expect(native.mock.calls.map(([action])=>action)).toEqual(['scanRoom','scanRoom'])
})

it('renews on startup before a file request, sharing the refresh with the first listing', async()=>{
  const {invoke,account,native}=client()
  const [snapshot]=await Promise.all([invoke('baidu_auth_status'),invoke('drive_list',{directory:'/'})])
  expect(snapshot).toMatchObject({status:'connected',saved_app_key:null,error:null})
  expect(native.mock.calls.filter(([action,a])=>action==='request' && a.url.includes('/token?'))).toHaveLength(1)
  expect(account().access_token).toBe('new')
})

it.each(['invalid_grant','invalid_client','expired_token','invalid_refresh_token',null])(
  'drops unusable login tokens but keeps the app key for reauthorization (%s)',async error=>{
    const {native,account,invoke}=client()
    if (error) native.mockImplementationOnce(async()=>JSON.stringify(account())).mockResolvedValueOnce(JSON.stringify({error}))
    else account().refresh_token=''
    expect(await invoke('baidu_auth_status')).toMatchObject({status:'idle',saved_app_key:'app',error:expect.stringContaining('重新授权')})
    expect(account()).toEqual({appKey:'app',secretKey:'secret'})
    await expect(invoke('drive_list',{directory:'/'})).rejects.toBe('请先登录')
    await invoke('baidu_start_device_auth',{appKey:' app ',secretKey:' '})
    expect(await invoke('baidu_auth_status')).toMatchObject({status:'pending',user_code:'display',saved_app_key:null,error:null})
  })

it('retains authorization after a temporary outage and retries on the next status check',async()=>{
  const {invoke,native,account}=client()
  native.mockResolvedValueOnce(JSON.stringify(account())).mockRejectedValueOnce(Error('temporary'))
  expect(await invoke('baidu_auth_status')).toMatchObject({status:'connected',error:expect.stringContaining('保留')})
  expect(account().refresh_token).toBe('refresh')
  expect(await invoke('baidu_auth_status')).toMatchObject({status:'connected',error:null})
  expect(account().refresh_token).toBe('rotated')
})

it('does not revoke or restore credentials when an old refresh finishes after logout', async()=>{
  const {invoke,native,account}=client()
  const wait=Promise.withResolvers()
  const started=Promise.withResolvers()
  native.mockResolvedValueOnce(JSON.stringify(account())).mockImplementationOnce(()=>{started.resolve();return wait.promise})
  const snapshot=invoke('baidu_auth_status')
  await started.promise
  await invoke('baidu_reset_auth')
  wait.resolve('{"access_token":"stale"}')
  expect(await snapshot).toMatchObject({status:'idle',saved_app_key:null,error:null})
  expect(account()).toEqual({})
})

it('adopts a fresh rotation made by the scheduler instead of revoking an expired UI session',async()=>{
  const {invoke,account,native}=client()
  native.mockResolvedValueOnce(JSON.stringify(account())).mockImplementationOnce(async()=>{
    Object.assign(account(),{expires:Date.now()+3600000,access_token:'new',refresh_token:'other'})
    return '{"error":"invalid_grant"}'
  })
  expect(await invoke('baidu_auth_status')).toMatchObject({status:'connected',error:null})
  await invoke('drive_list',{directory:'/'})
  expect(native.mock.calls.some(([op,a])=>op==='credentials'&&a.text)).toBe(false)
})

it.each(['invalid_grant','success'])('never replaces a logged out user from a delayed worker refresh (%s)',async outcome=>{
  const original={access_token:'prior',refresh_token:'expired',expires:1}
  let stored=JSON.stringify(original)
  const native=vi.fn(async (op,a)=>{
    if(op==='credentials'){
      if(a.text===undefined) return stored
      if(a.expected!==stored) return false
      stored=a.text
      return true
    }
    if(op==='request'){
      stored='{}'
      return JSON.stringify(outcome==='success'?{access_token:'stale',expires_in:600}:{error:outcome})
    }
  })
  const work=createCommands(native,{getItem:()=>null},true)
  expect((await work('baidu_auth_status')).error).toBeTruthy()
  expect(stored).toBe('{}')
  expect(native.mock.calls.some(([op])=>op==='forgetLibrary'||op==='scheduleWork')).toBe(false)
})

it('leaves even invalid background grants for the user to resolve in the application',async()=>{
  const {native,account}=client()
  native.mockResolvedValueOnce(JSON.stringify(account())).mockResolvedValueOnce('{"error":"invalid_grant"}')
  const work=createCommands(native,{getItem:()=>null},true)
  expect((await work('baidu_auth_status')).error).toBeTruthy()
  expect(account().refresh_token).toBe('refresh')
  expect(native.mock.calls.some(([op,a])=>op==='credentials'&&a.text)).toBe(false)
})
