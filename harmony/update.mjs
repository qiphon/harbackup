const repository = 1498044710 // qiphon/harbackup
const artifactName = 'AutoBackup-HarmonyOS-unsigned'
const workflow = '.github/workflows/harmony.yml'
const integer = value => Number.isSafeInteger(value) && value > 0
const validPackage = (size, digest) => integer(size) && size >= 4 && size <= 512 * 1024 * 1024 &&
  /^sha256:[a-f0-9]{64}$/i.test(digest)

function releaseChoice(data, installed) {
  if (!data || data.draft || data.prerelease) return
  const tag = data.tag_name
  if (!/^v?\d+\.\d+\.\d+$/.test(tag)) return
  if (!['main', 'release-' + tag.replace(/^v/, '')].includes(data.target_commitish)) return
  const current = installed.split('.').map(Number)
  const available = tag.replace(/^v/, '').split('.').map(Number)
  const index = available.findIndex((n, i) => n !== current[i])
  if (index < 0 || available[index] <= current[index]) return
  const assets = data.assets.filter(item => /^(AutoBackup-HarmonyOS|entry-default)(-signed|-unsigned)?\.hap$/i.test(item.name)
    && item.state === 'uploaded' && validPackage(item.size, item.digest))
  const asset = assets.find(x => /-signed\.hap$/i.test(x.name)) || assets[0]
  if (!asset) return
  const url = 'https://github.com/qiphon/harbackup/releases/download/' + tag + '/' + asset.name
  if (url !== asset.browser_download_url) return
  return { tag, build: 'release-' + tag, name: asset.name, size: asset.size, url, digest: asset.digest.slice(7).toLowerCase() }
}

function actionsChoice(runs, artifacts, installed) {
  const choices = []
  for (const item of artifacts) {
    const origin = item.workflow_run
    if (!integer(item.id) || item.expired !== false || item.name !== artifactName ||
        !validPackage(item.size_in_bytes, item.digest) || origin?.repository_id !== repository ||
        origin.head_repository_id !== repository || !/^[a-f0-9]{40}$/.test(origin.head_sha)) continue
    const run = runs.find(r => r.id === origin.id && integer(r.id) && integer(r.run_number) &&
      r.run_number > Number(installed.number) && r.path === workflow && r.head_branch === installed.actionsBranch &&
      (!origin.head_branch || origin.head_branch === r.head_branch) &&
      r.head_sha === origin.head_sha && ['push', 'workflow_dispatch'].includes(r.event) &&
      r.status === 'completed' && r.conclusion === 'success')
    if (run) choices.push({ number: run.run_number, id: item.id, digest: item.digest.slice(7).toLowerCase(),
      name: artifactName + '.zip', size: item.size_in_bytes, tag: 'Actions #' + run.run_number,
      url: 'https://nightly.link/qiphon/harbackup/actions/artifacts/' + item.id + '.zip',
      build: 'actions-' + item.id })
  }
  return choices.sort((a, b) => b.number - a.number || b.id - a.id)[0]
}

export function createUpdates(native) {
  let choice, checking = false, busy = false
  async function info() {
    const { version, number } = await native('updateVersion')
    if (!/^\d+\.\d+\.\d+$/.test(version) || !integer(number)) throw '无法读取当前版本。'
    return { version, number: String(number), supported: true, actionsChannel: true, actionsBranch: 'release-' + version, downloadOnly: true }
  }
  async function query(mode) {
    const { status, body } = await native('updateQuery', { mode })
    if (status === 404 && mode === 'release') return null
    if (status === 403 || status === 429) throw 'GitHub 请求受限，请稍后重试。'
    if (status !== 200) throw '无法读取 GitHub 更新信息。'
    return JSON.parse(body)
  }
  async function check(actions) {
    if (checking || busy) throw '更新任务进行中。'
    checking = true
    choice = undefined
    try {
      const installed = await info()
      if (actions) {
        const [runs, files] = await Promise.all([query('runs'), query('artifacts')])
        choice = actionsChoice(runs.workflow_runs, files.artifacts, installed)
      } else choice = releaseChoice(await query('release'), installed.version)
      if (!choice) return null
      const { name, tag, build, size } = choice
      return { name, tag, build, size, downloadOnly: true }
    } finally { checking = false }
  }
  async function save(build) {
    if (!choice || choice.build !== build || checking || busy) throw '请重新检查升级。'
    busy = true
    try {
      const { name, url, size, digest } = choice
      const saved = await native('saveUpdate', { name, url, size, checksum: digest })
      return saved ? '已通过 SHA-256 校验并保存，未执行安装。' : '已取消保存。'
    } catch {
      const status = await native('updateProgress').catch(() => null)
      if (status?.phase === 'failed' && status.message) throw status.message
      throw '下载、校验或保存失败，请检查网络与存储空间后重试。'
    } finally { busy = false }
  }
  return { info, check, save }
}
