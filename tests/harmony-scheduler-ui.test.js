// @vitest-environment jsdom
import { afterEach, it, expect, vi } from 'vitest'
import { mount, enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { invoke } from '../src/diagnostics'
import Permissions from '../src/BackupPermissions.vue'
import FileBackup from '../src/FileBackup.vue'

vi.mock('../src/diagnostics', () => ({ invoke:vi.fn(), record:vi.fn() }))
enableAutoUnmount(afterEach)
afterEach(() => { invoke.mockReset(); localStorage.clear() })

it('displays independent picker and live grants without requesting access on navigation', async()=>{
  const view=mount(Permissions,{props:{pickerAccess:true,selection:{treeName:'DCIM',mode:'both',mediaCount:5}}})
  expect(view.text()).toContain('已选 5 项 · 所有图片和视频')
  expect(view.text()).toContain('DCIM')
  await view.findAll('button').find(b=>b.text()==='管理相册').trigger('click')
  expect(view.emitted('manage')).toEqual([['media']])
  await view.setProps({selection:{mode:'off',mediaCount:5}})
  expect(view.text()).toContain('已选 5 项')
  expect(view.text()).not.toContain('所有图片和视频')
  expect(invoke).not.toHaveBeenCalled()
})

it('keeps the chosen album scope checked after a denial and allows an explicit retry',async()=>{
  let denied=true
  invoke.mockImplementation(async (command,request)=>{
    if(command==='supports_file_backup') return true
    if(command==='media_backup'){
      if(request.mode==='both' && denied) throw '需要相册授权'
      return {mode:request.mode||'images',message:'已保存',treeName:'DCIM',mediaCount:5}
    }
    return {items:[]}
  })
  const view=mount(FileBackup,{props:{folder:'家庭'}})
  await flushPromises()
  const selection=()=>view.get('.automatic input[value=videos]')
  await selection().setValue(true)
  await flushPromises()
  expect(view.text()).toContain('需要相册授权')
  expect(selection().element.checked).toBe(false)
  expect(view.get('.automatic input[value=images]').element.checked).toBe(true)
  denied=false
  await selection().setValue(true)
  await flushPromises()
  expect(selection().element.checked).toBe(true)
  expect(view.get('.automatic input[value=tree]').element.checked).toBe(true)
  expect(invoke).toHaveBeenCalledWith('media_backup',expect.objectContaining({folder:'家庭',mode:'both'}))
})

it('gates a migrated live album preference on explicit confirmation in the Harmony build',async()=>{
  localStorage.setItem('autobackup.pending-mode','both')
  invoke.mockImplementation(async(command,args)=>{
    if(command==='supports_file_backup') return true
    if(command==='media_backup') return {mode:args.mode||'off',message:'已保存'}
    return {items:[]}
  })
  const view=mount(FileBackup,{props:{folder:'家庭'}})
  await flushPromises()
  const commands=()=>invoke.mock.calls.filter(([cmd])=>cmd==='media_backup').map(([,args])=>args.mode)
  if (String(import.meta.env.HARMONY)==='true') {
    expect(commands()).toEqual([undefined])
    expect(localStorage.getItem('autobackup.pending-mode')).toBe('both')
    await view.findAll('button').find(b=>b.text()==='确认并开启相册备份').trigger('click')
    await flushPromises()
    expect(commands()).toEqual([undefined,'both'])
  } else {
    expect(commands()).toEqual(['both'])
  }
  expect(localStorage.getItem('autobackup.pending-mode')).toBeNull()
})
