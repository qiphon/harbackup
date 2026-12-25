import { it, expect, vi } from 'vitest'
import { unseal, seal } from '../harmony/profile.mjs'
import { createCommands } from '../harmony/commands.mjs'
import { readFileSync } from 'node:fs'

it('preserves encrypted profiles when ArkWeb has no subtle API',async()=>{
  const original=globalThis.crypto
  const password='test credential only'
  const data={folder:'相册'}
  const normal=await seal(data,password)
  let packed
  vi.stubGlobal('crypto',{getRandomValues:original.getRandomValues.bind(original)})
  try {
    expect(await unseal(normal,password)).toEqual(data)
    packed=await seal(data,password)
  } finally { vi.unstubAllGlobals() }
  expect(await unseal(packed,password)).toEqual(data)
},20000)
it('keeps screen sharing consent and clipboard access on the local page only',async()=>{
  const pages=readFileSync('harmony/entry/src/main/ets/pages/Index.ets','utf8')
  const [local,remote]=pages.split('// Remote content never gets the local AutoBackup JS proxy.')
  expect(local).toContain('.onScreenCaptureRequest(')
  expect(local).toContain('handler.deny()')
  expect(local).toContain('允许本次投屏')
  expect(remote).not.toMatch(/javaScriptProxy|\.onScreenCaptureRequest\(/)
  const native=vi.fn(async()=>true)
  const invoke=createCommands(native)
  await invoke('copy_lan_text',{text:'selected'})
  expect(native).toHaveBeenCalledWith('copyText',{text:'selected'})
})
