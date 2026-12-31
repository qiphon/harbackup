// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import Browser from '../src/BrowserTab.vue'
import Update from '../src/UpdatePrompt.vue'
import { invoke } from '../src/diagnostics'

vi.mock('../src/diagnostics',()=>({invoke:vi.fn(),record:vi.fn()}))
enableAutoUnmount(afterEach)
afterEach(()=>{
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('hides retries for evicted downloads and displays recoverable BT storage errors',async()=>{
  invoke.mockImplementation(async key=>{
    if(key==='browser_downloads') return [{id:'1',name:'web.zip',status:'expired',detail:'临时文件已清理'}]
    if(key==='bt_tasks') return [{id:1,name:'bt.zip',state:'error',done:15,total:60,mobile:true,detail:'请检查设备剩余空间'}]
    return []
  })
  const view=mount(Browser)
  await flushPromises()
  expect(view.get('[data-panel="downloads"]').text()).toContain('临时文件已清理')
  expect(view.find('.retry-download').exists()).toBe(false)
  expect(view.get('.bt article').text()).toContain('请检查设备剩余空间')
  expect(view.get('.bt article button').text()).toBe('继续下载')
})

it('shows only actual network throughput and excludes cached bytes from remaining time',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval']})
  const now=vi.spyOn(performance,'now').mockReturnValue(0)
  const mb=1048576
  let status={phase:'running',networkBytes:0,downloaded:0,reused:0}
  invoke.mockImplementation(async key=>{
    if(key==='check_update') return {tag:'v2',size:10*mb,name:'app.hap',build:'2',downloadOnly:true}
    if(key==='update_progress') return status
    if(key==='install_update') return new Promise(()=>{})
    if(key==='reset_update') return true
    return null
  })
  const view=mount(Update)
  await flushPromises()
  await view.get('button.primary').trigger('click')
  await vi.advanceTimersByTimeAsync(750)
  now.mockReturnValue(1000)
  status={phase:'running',networkBytes:mb,downloaded:8*mb,reused:7*mb}
  await vi.advanceTimersByTimeAsync(750)
  expect(view.text()).toContain('已复用 7.0 MB')
  expect(view.text()).toContain('1.0 MiB/s')
  expect(view.text()).toContain('约剩 2 秒')
  expect(view.text()).not.toContain('增量更新')
  status={...status,phase:'verifying'}
  await vi.advanceTimersByTimeAsync(750)
  expect(view.text()).not.toContain('MiB/s')
  expect(view.text()).toContain('正在校验 SHA-256')
})

it('opens AppGallery only after the user requests a system update and keeps both GitHub channels',async()=>{
  const store=vi.fn(async()=> '请在系统升级窗口中确认更新。')
  invoke.mockImplementation(async key=>{
    if(key==='update_info') return {version:'1',downloadOnly:true,supported:true,actionsChannel:true}
    if(key==='store_update') return store()
  })
  const view=mount(Update,{props:{expanded:true}})
  await flushPromises()
  expect(store).not.toHaveBeenCalled()
  expect(view.findAll('option')).toHaveLength(2)
  await view.findAll('button').find(button=>button.text().includes('应用市场')).trigger('click')
  await flushPromises()
  expect(store).toHaveBeenCalledOnce()
  expect(view.text()).toContain('系统升级窗口')
})
