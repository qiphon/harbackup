// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import FileBackup from '../src/FileBackup.vue'
import { invoke } from '../src/diagnostics'

vi.mock('../src/diagnostics',()=>({invoke:vi.fn()}))
enableAutoUnmount(afterEach)
afterEach(()=>localStorage.clear())

it('retries a single upload after a listing error without losing a pending batch selection',async()=>{
  let lists=0
  invoke.mockImplementation(async (action,args)=>{
    if(action==='supports_file_backup') return true
    if(action==='select_backup_sources') return {items:args.mode==='single'
      ? [{index:2,name:'single.txt'}] : [{index:1,name:'batch.txt'}]}
    if(action==='list_file_backups') {
      if (!lists++) throw 'offline'
      return {files:[],has_more:false}
    }
  })
  const view=mount(FileBackup,{props:{folder:'AutoBackup'}})
  await flushPromises()
  const click=async label=>{
    await view.findAll('button').find(button=>button.text()===label).trigger('click')
    await flushPromises()
  }
  await click('选择文件')
  await click('上传单个文件')
  expect(view.get('.failed-file').text()).toContain('single.txt')
  expect(invoke).not.toHaveBeenCalledWith('upload_backup_file',expect.anything())
  await click('重新上传')
  expect(view.find('.failed-file').exists()).toBe(false)
  expect(invoke).toHaveBeenCalledWith('upload_backup_file',expect.objectContaining({index:2}))
  expect(view.get('.pick-list').text()).toContain('batch.txt')
  await click('备份 1 个文件')
  expect(invoke).toHaveBeenCalledWith('upload_backup_file',expect.objectContaining({index:1}))
})

it('rolls the folder checkbox back when a picker is cancelled or denied',async()=>{
  let cancelled=true
  invoke.mockImplementation(async (action,args)=>{
    if(action==='supports_file_backup') return true
    if(action==='media_backup') {
      if (args.mode==='pickFolder' && !cancelled) throw '未授权'
      return {mode:'off',message:'尚未选择文件夹'}
    }
  })
  const view=mount(FileBackup,{props:{folder:'AutoBackup'}})
  await flushPromises()
  const folder=view.get('.automatic input[value="tree"]')
  await folder.setValue(true)
  await flushPromises()
  expect(folder.element.checked).toBe(false)
  cancelled=false
  await folder.setValue(true)
  await flushPromises()
  expect(folder.element.checked).toBe(false)
  expect(view.text()).toContain('未授权')
})
