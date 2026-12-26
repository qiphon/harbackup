// Launch only an already-installed app. Do not install, stop, clear data, capture
// the screen or interact with the UI. A foreground PAGE does not prove DOM readiness.
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const bundle = 'com.qiphon.autobackup'
const ability = 'EntryAbility'
const dump = 'hidumper -s AbilityManagerService -a "-a"'
const legacyDump = 'aa dump -l'

function hdc(args) {
  return execFileSync(process.env.HDC || 'hdc', args, {
    encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  })
}

// Match all properties within one ability record. A foreground app can also
// contain background pages, so "app state" alone is insufficient.
function foregroundId(output) {
  const records = output.split(/(?=^(?:AbilityRecord|Mission|User) ID #)/m)
  for (const record of records) {
    const id = /^AbilityRecord ID #(\d+)\b/.exec(record)?.[1]
    if (!id) continue
    const lines = record.split('\n')
    if (lines.includes('bundle name [' + bundle + ']') &&
        lines.includes('main name [' + ability + ']') &&
        lines.includes('ability type [PAGE]') &&
        /^state #FOREGROUND(?: |$)/m.test(record) &&
        /^app state #FOREGROUND(?: |$)/m.test(record) &&
        /^ready #1(?: |$)/m.test(record)) return id
  }
}

export async function deviceSmoke(argv, run = hdc, wait = sleep) {
  const [option, device] = argv
  if (argv.length !== 2 || option !== '--device' || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(device)) {
    throw Error('用法：node harmony/device-smoke.mjs --device <设备ID>')
  }
  function query(args) {
    let result
    try { result = run(args) }
    catch {
      // Never print the raw command error, device list or other apps' state.
      throw Error('无法执行 HDC 命令，请检查 HDC 路径、设备连接和调试权限。')
    }
    const text = result.split(/\r?\n/).map(line => line.trim()).join('\n').trim()
    if (/^\[Fail\]|permission denied|permission verification failed/i.test(text))
      throw Error('HDC 命令被拒绝，请检查设备连接和权限。')
    return text
  }
  const matches = query(['list', 'targets', '-v']).split('\n')
    .map(line => line.split(/\s+/)).filter(row => row[0] === device)
  if (matches.length !== 1 || matches[0][2] !== 'Connected')
    throw Error('指定设备未连接、未授权或设备 ID 不唯一。')
  const shell = command => query(['-t', device, 'shell', command])
  const result = shell('aa start -b ' + bundle + ' -a ' + ability)
  if (!/^start ability successfully\.?$/i.test(result))
    throw Error('无法确认启动成功，请确认已安装签名应用且允许启动。')

  let previous
  let command = dump
  for (let i = 0; i < 12; i++) {
    await wait(750)
    let output = shell(command)
    if (command === dump && !/^AbilityRecord ID #\d+/m.test(output)) {
      command = legacyDump
      output = shell(command)
    }
    if (!/^AbilityRecord ID #\d+/m.test(output))
      throw Error('设备未返回可识别的 AbilityRecord，无法验证前台状态。')
    const id = foregroundId(output)
    if (id && id === previous) return
    previous = id
  }
  throw Error('未能连续两次确认 AutoBackup 入口页面在前台且已就绪。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await deviceSmoke(process.argv.slice(2))
    console.log('AutoBackup EntryAbility 已启动，连续两次确认页面处于前台。')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
