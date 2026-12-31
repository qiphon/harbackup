// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createCommands } from '../harmony/commands.mjs'
import { invoke } from '../src/diagnostics'
import AirMouse from '../src/AirMouse.vue'

vi.mock('../src/diagnostics', () => ({ invoke:vi.fn() }))
const harmony = String(import.meta.env.HARMONY) === 'true'
const source = readFileSync('harmony/entry/src/main/ets/pages/AirMotion.ets','utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText

// Run the actual ArkTS subscription callbacks and the script sent to ArkWeb.
// Only the hardware, WebviewController and the native dispatcher are mocked.
function hardware(unavailable) {
  const listeners = new Map()
  const sensor = {
    SensorId:{GYROSCOPE:'gyro',ACCELEROMETER:'gravity'},
    on:vi.fn((kind,callback) => {
      if (kind === unavailable) throw Error('sensor unavailable')
      listeners.set(kind,callback)
    }),
    off:vi.fn((kind,callback) => {
      if (listeners.get(kind) === callback) listeners.delete(kind)
    })
  }
  const exports = {}
  runInNewContext(compiled,{exports,Date,require:name => name === '@kit.SensorServiceKit' ? { sensor } : {}})
  const runJavaScript = vi.fn(async script => runInNewContext(script,{window,CustomEvent}))
  const motion = new exports.AirMotion({runJavaScript})
  const native = vi.fn(async (action,{mode}) => {
    if (action !== 'airMouse') throw Error(action)
    return mode === 'start' ? motion.start() : motion.stop()
  })
  invoke.mockImplementation(createCommands(native))
  return {listeners,sensor,runJavaScript,motion,native}
}

let view
beforeEach(() => {
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout','performance']})
  vi.spyOn(Element.prototype,'setPointerCapture').mockImplementation(() => {})
  vi.stubGlobal('AutoBackup',{})
})
afterEach(() => {
  view?.unmount()
  view = undefined
  invoke.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('samples the gyro even without gravity, throttles ArkWeb and stops on a failed delivery', async () => {
  const {motion,sensor,listeners,runJavaScript} = hardware('gravity')
  expect(motion.start()).toBe(true)
  expect(motion.start()).toBe(true)
  expect(sensor.on).toHaveBeenCalledTimes(2)
  expect(sensor.on).toHaveBeenCalledWith('gyro',expect.any(Function),{interval:20000000})
  expect(listeners.has('gravity')).toBe(false)
  const gyro = listeners.get('gyro')
  const sample = {x:Math.PI / 2,y:0,z:Math.PI}
  gyro(sample)
  expect(runJavaScript).not.toHaveBeenCalled()
  vi.advanceTimersByTime(20)
  gyro(sample)
  vi.advanceTimersByTime(20)
  gyro(sample)
  expect(runJavaScript).toHaveBeenCalledOnce()
  expect(runJavaScript.mock.calls[0][0]).toContain('[180,90,0,0,0,0,20]')
  await flushPromises()
  runJavaScript.mockRejectedValueOnce(Error('webview closed'))
  gyro(sample)
  await flushPromises()
  expect(listeners.size).toBe(0)
  motion.stop()
  vi.advanceTimersByTime(20)
  gyro(sample)
  expect(runJavaScript).toHaveBeenCalledTimes(2)
})

function controller(unavailable) {
  const device = hardware(unavailable)
  const requestPermission = vi.fn(async () => unavailable ? 'denied' : 'granted')
  vi.stubGlobal('DeviceMotionEvent',{requestPermission})
  view = mount(AirMouse)
  const button = view.get('button')
  const press = type => button.trigger('pointer' + type,{pointerId:3,pointerType:'touch'})
  const rotate = () => {
    if (harmony) {
      device.listeners.get('gravity')?.({x:0,y:9.8,z:0})
      device.listeners.get('gyro')?.({x:Math.PI / 6,y:Math.PI / 3,z:0})
    } else {
      window.dispatchEvent(Object.assign(new Event('devicemotion'),{
        rotationRate:{alpha:0,beta:30,gamma:60},
        accelerationIncludingGravity:{x:0,y:9.8,z:0},interval:20
      }))
    }
  }
  return {...device,button,press,rotate,requestPermission}
}

it('taps without starting the gyro and moves only while the same pointer is held', async () => {
  const {button,press,rotate,native,requestPermission,listeners} = controller()
  await press('down')
  await vi.advanceTimersByTimeAsync(100)
  await press('up')
  await vi.advanceTimersByTimeAsync(200)
  expect(view.emitted('click')).toHaveLength(1)
  expect(native).not.toHaveBeenCalled()
  await press('down')
  await vi.advanceTimersByTimeAsync(179)
  expect(button.attributes('aria-pressed')).toBe('false')
  expect(native).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(21)
  expect(button.attributes('aria-pressed')).toBe('true')
  if (harmony) {
    expect(native).toHaveBeenCalledWith('airMouse',{mode:'start'})
    expect(requestPermission).not.toHaveBeenCalled()
    expect(listeners.size).toBe(2)
  } else {
    expect(native).not.toHaveBeenCalled()
    expect(requestPermission).toHaveBeenCalledOnce()
  }
  await button.trigger('pointerup',{pointerId:9})
  rotate()
  const [[dx,dy]] = view.emitted('move')
  expect(dx).toBeCloseTo(-24)
  expect(dy).toBeCloseTo(-12)
  await press('up')
  expect(button.attributes('aria-pressed')).toBe('false')
  if (harmony) expect(native).toHaveBeenLastCalledWith('airMouse',{mode:'stop'})
  expect(listeners.size).toBe(0)
  rotate()
  expect(view.emitted('move')).toHaveLength(1)
  expect(view.emitted('click')).toHaveLength(1)
})

it.each(['visibilitychange','blur','pointercancel','unmount'])('releases sensors on %s and ignores late readings', async reason => {
  const {press,rotate,listeners,native} = controller()
  await press('down')
  await vi.advanceTimersByTimeAsync(200)
  const late = listeners.get('gyro')
  if (reason === 'visibilitychange') {
    vi.spyOn(document,'hidden','get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
  } else if (reason === 'blur') window.dispatchEvent(new Event('blur'))
  else if (reason === 'pointercancel') await press('cancel')
  else view.unmount()
  await vi.advanceTimersByTimeAsync(1200)
  late?.({x:1,y:1,z:1})
  rotate()
  if (harmony) expect(native.mock.calls.map(([,args]) => args.mode)).toEqual(['start','stop'])
  expect(listeners.size).toBe(0)
  expect(view.emitted('move')).toBeUndefined()
  expect(view.emitted('click')).toBeUndefined()
  if (reason !== 'unmount') expect(view.find('[role="status"]').exists()).toBe(false)
})

it('offers the touchpad when the gyro is unavailable or motion permission is denied', async () => {
  const {press,listeners} = controller('gyro')
  await press('down')
  await vi.advanceTimersByTimeAsync(200)
  expect(view.get('[role="status"]').text()).toContain('使用触控板')
  expect(listeners.size).toBe(0)
  await press('up')
  expect(view.emitted('move')).toBeUndefined()
  expect(view.emitted('click')).toBeUndefined()
})

it('shows a touchpad fallback when a sensor reports no data', async () => {
  const {press,listeners} = controller()
  await press('down')
  await vi.advanceTimersByTimeAsync(1200)
  expect(view.get('[role="status"]').text()).toContain('未收到运动传感器数据，请使用触控板')
  await press('up')
  expect(listeners.size).toBe(0)
  expect(view.emitted('click')).toBeUndefined()
})
