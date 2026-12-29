import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const release = /^release-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function latestBranch(branches) {
  let latest, version
  for (const branch of branches) {
    const match = release.exec(branch)
    if (!match) continue
    const parts = match.slice(1).map(BigInt)
    const i = parts.findIndex((n, i) => n !== version?.[i])
    if (!version || (i >= 0 && parts[i] > version[i])) {
      latest = branch
      version = parts
    }
  }
  if (!latest) throw new Error('未找到 release-X.Y.Z 开发分支')
  return latest
}

export function checkVersion(branch) {
  const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
  const versions = [
    read('package.json').version, read('package-lock.json').packages[''].version,
    read('harmony/AppScope/app.json5').app.versionName,
    read('harmony/oh-package.json5').version, read('harmony/entry/oh-package.json5').version
  ]
  if (!release.test(branch) || versions.some(v => 'release-' + v !== branch)) {
    throw new Error('分支和应用版本不一致 ' + [branch, ...versions].join(' / '))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check') {
    checkVersion(process.argv[3])
  } else {
    const remote = execFileSync('git', ['ls-remote', '--heads', 'origin', 'refs/heads/release-*'], {encoding:'utf8'})
    console.log(latestBranch(remote.split('\n').map(line => line.split('\trefs/heads/')[1])))
  }
}
