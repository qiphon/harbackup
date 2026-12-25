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
