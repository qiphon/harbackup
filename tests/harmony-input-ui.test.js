// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { invoke } from '../src/diagnostics'
import HarmonyInput from '../src/HarmonyInput.vue'

vi.mock('../src/diagnostics', () => ({ invoke: vi.fn() }))
const peers = [{ name: 'Mac', link: 'mac' }, { name: 'PC', link: 'pc' }]
let view
const calls = () => invoke.mock.calls.filter(([name]) => name === 'mouse_send').map(([,args]) => args)
async function click(label) {
  await view.findAll('button').find(btn => btn.text() === label).trigger('click')
  await flushPromises()
}
beforeEach(async () => {
  localStorage.removeItem('autobackup.panel.lan-input')
  invoke.mockReset().mockResolvedValue('approved')
  view = mount(HarmonyInput, { props: { peers, activeLink: 'mac' }, attachTo: document.body })
  await view.get('.panel-heading').trigger('click')
})
afterEach(() => { view.unmount(); vi.useRealTimers() })

it('sends nothing until explicit authorization and forwards keyboard input only in the focused field', async () => {
  expect(invoke).not.toHaveBeenCalled()
  await click('仅共享键盘')
  expect(calls()).toEqual([{ link: 'mac', challenge: '', keyboard: true, typing: true, packet: null }])
  const field = view.get('textarea')
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' }))
  expect(calls()).toHaveLength(1)
  field.element.focus()
  await field.trigger('keydown', { key: 'a', code: 'KeyA' })
  await flushPromises()
  expect(calls()[1]).toMatchObject({ challenge: 'approved', packet: { x: 0, y: 0, stroke: { key: 'a' } } })
  field.element.blur()
  await flushPromises()
  expect(invoke).toHaveBeenLastCalledWith('mouse_cancel', { link: 'mac' })
  expect(view.find('textarea').exists()).toBe(false)
})

it('keeps click and scroll packets ordered and stops on peer change', async () => {
  await click('触控板')
  expect(view.find('textarea').exists()).toBe(false)
  await click('左键')
  await click('下滚')
  expect(calls().slice(1).map(a => [a.packet.buttons, a.packet.wheel])).toEqual([[1, 0], [0, 0], [0, 3]])
  await view.setProps({ activeLink: 'pc' })
  expect(invoke).toHaveBeenLastCalledWith('mouse_cancel', { link: 'mac' })
  expect(view.find('.pad').exists()).toBe(false)
})

it('forwards middle clicks, two-axis scrolling and trackpad pinches while preserving pointer-only consent', async () => {
  await click('触控板')
  await click('中键')
  await click('右滚')
  expect(calls().slice(1).map(a=>[a.packet.buttons,a.packet.horizontal])).toEqual([[4,0],[0,0],[0,3]])
  const pad=view.get('.pad')
  const wheel=options=>{
    const event=new WheelEvent('wheel',{bubbles:true,cancelable:true,...options})
    pad.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  wheel({deltaY:20,deltaX:-20})
  expect(calls()).toHaveLength(4)
  wheel({deltaY:20,deltaX:-20})
  await flushPromises()
  expect(calls().at(-1).packet).toMatchObject({horizontal:-1,wheel:1})
  vi.useFakeTimers()
  wheel({ctrlKey:true,deltaY:-15})
  wheel({ctrlKey:true,deltaY:-10})
  await vi.advanceTimersByTimeAsync(125)
  expect(calls().slice(-3).map(a=>a.packet.gesture)).toEqual([
    {kind:'zoom',phase:'begin',delta:0},
    {kind:'zoom',phase:'change',delta:0.25},
    {kind:'zoom',phase:'end',delta:0}
  ])
  expect(calls().every(a=>!a.keyboard)).toBe(true)
  wheel({ctrlKey:true,deltaY:15})
  window.dispatchEvent(new Event('blur'))
  const count=calls().length
  await vi.advanceTimersByTimeAsync(200)
  expect(calls()).toHaveLength(count)
})

it('cancels a pending probe when leaving the tab and ignores a late success', async () => {
  let done
  invoke.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await click('触控板和键盘')
  expect(view.find('.pad').exists()).toBe(false)
  await view.setProps({ visible: false })
  done('late')
  await flushPromises()
  expect(view.find('textarea').exists()).toBe(false)
  expect(view.find('.pad').exists()).toBe(false)
  expect(invoke).toHaveBeenLastCalledWith('mouse_cancel', { link: 'mac' })
})

const remoteEvents = () => invoke.mock.calls.filter(([name]) => name === 'input_send').flatMap(([,args]) => args.events)

it('requires temporary control consent before mounting the remote pad and ignores a late grant', async () => {
  expect(invoke).not.toHaveBeenCalled()
  invoke.mockRejectedValueOnce('请先授权')
  await click('控制对方')
  expect(invoke).toHaveBeenCalledWith('input_send', {link:'mac',events:[]})
  expect(view.get('[role="alert"]').text()).toBe('请先授权')
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(false)
  let grant
  invoke.mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
  await click('控制对方')
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(false)
  await view.setProps({ activeLink:'pc' })
  grant()
  await flushPromises()
  expect(invoke).toHaveBeenLastCalledWith('input_cancel', {link:'mac'})
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(false)
  expect(invoke.mock.calls.some(([cmd]) => cmd === 'input_allow')).toBe(false)
})

it('uses the shared pad, settings, Android actions and direct screen coordinates for a single paired device', async () => {
  await click('控制对方')
  expect(view.text()).toContain('空中鼠标')
  const pad = view.get('[aria-label="远程触控板"]')
  await view.get('input[type="range"]').setValue('2')
  await pad.trigger('pointermove', { pointerType:'mouse', movementX:2, movementY:-4 })
  await view.get('[aria-label="反向滚动"]').setValue(true)
  await pad.trigger('wheel', {deltaX:0,deltaY:80})
  await view.get('[aria-label="对调 Ctrl 和 Meta"]').setValue(true)
  await pad.trigger('keydown', {code:'KeyC',ctrlKey:true})
  await click('最近任务')
  await click('显示对方画面')
  expect(invoke).toHaveBeenCalledWith('screen_read',{ link:'mac' })
  await view.get('[aria-label="对方位置"]').setValue('right')
  pad.element.getBoundingClientRect = () => ({ left:10, top:30, width:240, height:120 })
  await pad.trigger('pointermove', {pointerType:'mouse',clientX:130,clientY:60})
  await flushPromises()
  expect(remoteEvents()).toEqual(expect.arrayContaining([
    {type:'move',dx:4,dy:-8}, {type:'scroll',dx:0,dy:-1},
    {type:'key',code:'KeyC',mods:2,swap:true,down:true}, {type:'action',name:'recents'},
    {type:'point',x:32768,y:16384}
  ]))
  expect(calls()).toHaveLength(0)
  await click('停止控制')
  expect(invoke).toHaveBeenCalledWith('input_cancel', { link:'mac' })
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(false)
})

it.each(['hidden','reconnecting','change','blur','exit','escape'])('stops temporary control on %s without auto-resuming', async reason => {
  vi.useFakeTimers({ toFake:['setTimeout','clearTimeout','setInterval','clearInterval'] })
  await click('控制对方')
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(true)
  if (reason === 'hidden') await view.setProps({visible:false})
  if (reason === 'reconnecting') await view.setProps({reconnecting:['mac']})
  if (reason === 'change') await view.setProps({activeLink:'pc'})
  if (reason === 'blur') window.dispatchEvent(new Event('blur'))
  if (reason === 'exit') window.dispatchEvent(new Event('autobackup-exit'))
  if (reason === 'escape') window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('input_cancel', {link:'mac'})
  await view.setProps({visible:true,reconnecting:[],activeLink:'mac'})
  const count = invoke.mock.calls.length
  await vi.advanceTimersByTimeAsync(2100)
  expect(invoke.mock.calls).toHaveLength(count)
  expect(view.find('[aria-label="远程触控板"]').exists()).toBe(false)
})

it('releases the remote device when ArkUI hides the local page even without a DOM blur', async () => {
  await click('触控板')
  window.dispatchEvent(new Event('harmony-input-stop'))
  await flushPromises()
  expect(invoke).toHaveBeenLastCalledWith('mouse_cancel',{link:'mac'})
  expect(view.find('.pad').exists()).toBe(false)
})
