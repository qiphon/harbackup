import { afterEach, expect, it, vi } from 'vitest'
import { transferActivity } from '../harmony/lan-activity.mjs'
import { backgroundTasks } from '../harmony/manualBackup.mjs'

afterEach(()=>vi.unstubAllGlobals())

it('joins a concurrent backup without stopping it and balances late permission grants',async()=>{
  const native=vi.fn(async()=>true)
  const background=backgroundTasks(native)
  const active=transferActivity(background)
  await background.acquire()
  active.begin('upload')
  active.begin('upload')
  active.begin('download')
  await active.end('upload')
  await active.stop()
  expect(native.mock.calls).toEqual([['backupBegin']])
  await background.release()
  expect(native.mock.calls).toEqual([['backupBegin'],['backupEnd']])
  const hold=Promise.withResolvers()
  native.mockClear().mockReturnValueOnce(hold.promise)
  const another=transferActivity(background)
  another.begin('x')
  const stopped=another.stop()
  hold.resolve(true)
  await stopped
  another.begin('after session ended')
  await another.end('x')
  expect(native.mock.calls).toEqual([['backupBegin'],['backupEnd']])
})

it('does not request time from the background or release an ungranted task',async()=>{
  const native=vi.fn(async()=>false)
  const active=transferActivity(backgroundTasks(native))
  vi.stubGlobal('document',{hidden:true})
  active.begin('hidden')
  expect(native).not.toHaveBeenCalled()
  document.hidden=false
  active.begin('denied')
  await active.end('denied')
  await active.stop()
  expect(native.mock.calls).toEqual([['backupBegin']])
})
