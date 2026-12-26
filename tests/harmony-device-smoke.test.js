import { it, expect, vi } from 'vitest'
import { deviceSmoke } from '../harmony/device-smoke.mjs'

const device = '192.0.2.1:5000'
const args = ['--device', device]
const targets = 'other USB Connected localhost hdc\r\n' + device + '\tTCP\tConnected\tlocalhost\thdc\r\n'
const success = 'start ability successfully.\r\n'
const foreground = `
 User ID #100
   Mission ID #2
     AbilityRecord ID #34
       main name [EntryAbility]
       bundle name [com.qiphon.autobackup]
       ability type [PAGE]
       state #FOREGROUND  start time [3000]
       app state #FOREGROUND
       ready #1  window attached #0  launcher #0
`
const background = foreground.replace('state #FOREGROUND', 'state #BACKGROUND')
const other = foreground.replace('com.qiphon.autobackup', 'com.qiphon.autobackup.beta').replace('#34', '#35')
const wait = async () => {}
function mock(...outputs) {
  return vi.fn(() => outputs.length > 1 ? outputs.shift() : outputs[0])
}

it('targets just the requested connected device, starts the installed app and requires stable PAGE foreground', async () => {
  const run = mock(targets, success, background, foreground, foreground)
  await deviceSmoke(args, run, wait)
  const shell = ['-t', device, 'shell']
  const dump = [[...shell, 'hidumper -s AbilityManagerService -a "-a"']]
  expect(run.mock.calls).toEqual([
    [['list', 'targets', '-v']],
    [[...shell, 'aa start -b com.qiphon.autobackup -a EntryAbility']],
    dump, dump, dump
  ])
})

it('rejects absent, ambiguous, offline, unauthorized or invalid targets before starting anything', async () => {
  for (const argv of [[],['--device','-t'],['--device','abc;rm'],[...args,'--other']]) {
    const run = mock(targets)
    await expect(deviceSmoke(argv,run,wait)).rejects.toThrow('用法')
    expect(run).not.toHaveBeenCalled()
  }
  for (const list of ['[Empty]', targets+targets, targets.replace(device,device+'1'),
    device+' Unauthorized', device+' USB Unauthorized', device+' TCP Offline', device+' USB Ready']) {
    const run = mock(list)
    await expect(deviceSmoke(args,run,wait)).rejects.toThrow('指定设备')
    expect(run).toHaveBeenCalledOnce()
  }
})

it('never accepts a successful command alone or combines fields from unrelated records', async () => {
  for (const output of [background+other, foreground.replace('PAGE','SERVICE'), foreground.replace('ready #1','ready #0'),
    foreground.replace('EntryAbility','OtherAbility'), foreground.replace('app state #FOREGROUND','app state #BACKGROUND')]) {
    await expect(deviceSmoke(args,mock(targets,success,foreground,output),wait)).rejects.toThrow('前台')
  }
  const fail = mock(targets,'error: failed to start ability.',foreground)
  await expect(deviceSmoke(args,fail,wait)).rejects.toThrow('启动')
  expect(fail).toHaveBeenCalledTimes(2)
})

it('supports mission-list diagnostics, fails closed on blocked or unknown dumps and keeps raw output private', async () => {
  const run = mock(targets,success,'Unknown option',foreground)
  await deviceSmoke(args,run,wait)
  expect(run.mock.calls.at(-1)[0]).toEqual(['-t',device,'shell','aa dump -l'])
  await expect(deviceSmoke(args,mock(targets,success,'unknown private data'),wait)).rejects.toThrow('无法验证')
  await expect(deviceSmoke(args,mock(targets,success,'Permission denied',foreground),wait)).rejects.toThrow('拒绝')
  await expect(deviceSmoke(args,()=>{throw Error('secret')},wait)).rejects.toThrow(/^无法执行 HDC 命令[^a-z]+HDC[^a-z]+$/)
})
