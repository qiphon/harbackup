import { seal, unseal } from './profile.mjs'
import { deviceAuthorization, requireField, targetSettings, tokens, transfer } from './cloudTransport.mjs'

const vault = 'backup.targets.v1'
const completed = id => 'backup.sent.' + id + '.'
const stopped = Symbol('target disabled')

function entry({ id, provider, label, directory, enabled, status }) {
  return { id, provider, label, directory, enabled, status }
}

function storedName(name) {
  const encoder = new TextEncoder()
  let result = '', length = 0
  for (const char of name.replace(/[:*?"<>|]/g, '_')) {
    length += encoder.encode(char).length
    if (length > 180) break
    result += char
  }
  return result.replace(/^[. ]+|[. ]+$/g, '') || 'file'
}

// Only an opaque random key goes into the native asset store to avoid the
// per-asset secret length limit for many accounts and long refresh tokens.
// Serialize all edits, including refresh-token rotation during a scan.
export function createCloudTargets(native, storage, account, upload) {
  let records, key, pending, generation = 0
  let queue = Promise.resolve()

  async function getKey(create = false) {
    if (key) return key
    let value = await native('cloudKey', {})
    if (value === '{}' && create) {
      value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      await native('cloudKey', { text: value })
    }
    if (typeof value !== 'string' || atob(value).length !== 32) throw Error('key unavailable')
    return (key = value)
  }
  function update(edit) {
    const job = queue.then(async () => {
      if (!records) {
        const text = storage?.getItem(vault)
        records = text ? await unseal(text, await getKey()) : []
      }
      if (edit) {
        const next = edit(records)
        if (next !== records) {
          if (next.length) storage.setItem(vault, await seal(next, await getKey(true)))
          else storage.removeItem(vault)
          records = next
        }
      }
      return records
    })
    queue = job.catch(() => {})
    return job
  }
  async function pauseAll() {
    generation++
    pending = undefined
    await update(list => list.some(t => t.enabled)
      ? list.map(t => ({ ...t, enabled: false, status: '' })) : list)
  }
  async function manage(request) {
    const { action, provider, id, enabled } = request
    const rev = generation
    let rows
    if (action === 'start') {
      pending = undefined
      const next = await deviceAuthorization(native, provider, request.user, account())
      if (rev !== generation) throw Error('account changed')
      pending = next
      return { code: next.code, pin: next.pin }
    }
    if (action === 'add' || action === 'finish') {
      const target = targetSettings(request)
      const oauth = provider === 'baidu' || provider === 'onedrive'
      if (oauth !== (action === 'finish')) throw Error('unexpected authorization')
      if (oauth) {
        const login = pending
        const client = provider === 'baidu' ? account().appKey : target.user
        if (!login || login.code !== request.code || login.provider !== provider ||
            login.client !== client || Date.now() >= login.expires) throw Error('expired')
        if (provider === 'baidu') {
          target.user = client
          target.secret = requireField(account().secretKey)
        }
        Object.assign(target, await tokens(native, target, login.device))
        if (login !== pending) throw Error('session changed')
        pending = undefined
      }
      target.id = await native('uuid')
      target.enabled = true
      rows = await update(list => {
        if (rev !== generation || list.some(t => t.id === target.id)) throw Error('stale account')
        return [...list, target]
      })
    } else if (action === 'toggle' || action === 'remove') {
      rows = await update(list => {
        if (!list.some(t => t.id === id) || rev !== generation) throw Error('unknown account')
        if (action === 'remove') return list.filter(t => t.id !== id)
        if (typeof enabled !== 'boolean') throw Error('invalid state')
        return list.map(t => t.id === id ? { ...t, enabled, status: '' } : t)
      })
      if (action === 'remove') {
        for (let i = storage.length - 1; i >= 0; --i) {
          const marker = storage.key(i)
          if (marker?.startsWith(completed(id))) storage.removeItem(marker)
        }
      }
    } else if (action === 'list') rows = await update()
    else throw Error('unknown action')
    return { items: rows.map(entry) }
  }

  async function sync(items, guard) {
    const totals = { uploaded: 0, skipped: 0, failed: 0 }
    let active
    try { active = (await update()).filter(t => t.enabled) }
    catch { return { ...totals, failed: 1 } }
    for (let target of active) {
      const { id } = target
      const check = async () => {
        await guard()
        if (!(await update()).some(t => t.id === id && t.enabled)) throw stopped
      }
      let errors = 0
      for (const { index, name } of items) {
        try {
          await check()
          if (!Number.isSafeInteger(index) || index >= 0 || /[\\/]/.test(requireField(name))) throw Error('source')
          const { size, version } = await native('cloudRequest', { operation: 'stat', index })
          if (!(size > 0) || !/^[a-f0-9]{64}$/.test(version)) throw Error('source')
          const marker = completed(id) + version
          if (storage.getItem(marker)) { totals.skipped++; continue }
          if (target.expires && Date.now() + 60000 >= target.expires) {
            await check()
            const renewed = await tokens(native, target)
            const list = await update(rows => rows.map(t => t.id === id ? { ...t, ...renewed } : t))
            target = list.find(t => t.id === id)
            if (!target?.enabled) throw stopped
          }
          // Stable remote names keep retries independent across accounts.
          const filename = 'autobackup-' + id + '-' + version.slice(0, 24) + '-' + storedName(name)
          await transfer(native, upload, target, { index, size, version }, filename, check)
          await check()
          storage.setItem(marker, '1')
          totals.uploaded++
        } catch (error) {
          if (error === stopped) break
          if (error === 'wifi' || error === 'paused') throw error
          errors++
          totals.failed++
        }
      }
      const status = errors ? '有 ' + errors + ' 个文件失败，下次扫描重试' : '已同步'
      try {
        await update(list => list.some(t => t.id === id && t.enabled && t.status !== status)
          ? list.map(t => t.id === id ? { ...t, status } : t) : list)
      } catch { totals.failed++ }
    }
    return totals
  }
  return { manage, sync, pauseAll }
}
