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
