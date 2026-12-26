import { seal, unseal } from './profile.mjs'
import { BearerRejected, deviceAuthorization, requireField, targetSettings, TargetFailure, tokens, transfer } from './cloudTransport.mjs'

const vault = 'backup.targets.v1'
const pausedKey = 'backup.targets.paused'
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
  let records, key, pending, generation = 0, paused = false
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
  function enqueue(action) {
    const job = queue.then(action)
    queue = job.catch(() => {})
    return job
  }
  function update(edit, scanning = false) {
    return enqueue(async () => {
      if (!records) {
        paused = paused || storage?.getItem(pausedKey) === '1'
        if (paused && scanning) return []
        const text = storage?.getItem(vault)
        const opened = text ? await unseal(text, await getKey()) : []
        records = paused ? opened.map(t => ({ ...t, enabled: false, status: '' })) : opened
      }
      if (edit) {
        const next = edit(records)
        if (next !== records) {
          if (next.length) {
            const encrypted = await seal(next, await getKey(true))
            // Reserve a byte so logout still works at the WebView quota.
            if (!paused && !storage.getItem(pausedKey)) storage.setItem(pausedKey, '0')
            storage.setItem(vault, encrypted)
            if (paused) storage.setItem(pausedKey, '0')
          } else {
            storage.removeItem(vault)
            storage.removeItem(pausedKey)
          }
          paused = false
          records = next
        }
      }
      return records
    })
  }
  async function pauseAll() {
    generation++
    pending = undefined
    // Signing out must work even if the secondary vault is unreadable.
    // Keep its ciphertext intact. A recovered vault stays disabled until an
    // explicit edit saves a new list, including the disabled state of peers.
    await enqueue(() => {
      paused = true
      records = key = undefined
      if (!storage?.getItem(vault)) return
      try { storage.setItem(pausedKey, '1') }
      catch {
        // Legacy vaults had no reserved flag. Free one disposable marker.
        for (let i = storage.length - 1; i >= 0; --i) {
          const marker = storage.key(i)
          if (marker?.startsWith('backup.sent.')) {
            storage.removeItem(marker)
            break
          }
        }
        storage.setItem(pausedKey, '1')
      }
    }).catch(() => { /* Keep the in-memory lock when storage is unavailable. */ })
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
    const rev = generation
    let active
    try { active = (await update(undefined, true)).filter(t => t.enabled) }
    catch { return { ...totals, failed: 1 } }

    const targets = active.map(target => ({
      target, errors: 0, consecutive: 0, refreshed: false, stopped: false, reason: ''
    }))
    async function check(state) {
      await guard()
      const list = await update(undefined, true)
      if (rev !== generation || !list.some(t => t.id === state.target.id && t.enabled)) throw stopped
    }
    async function renew(state) {
      const { id } = state.target
      await check(state)
      try {
        const renewed = await tokens(native, state.target)
        const list = await update(rows => {
          if (rev !== generation || !rows.some(t => t.id === id)) throw stopped
          return rows.map(t => t.id === id ? { ...t, ...renewed } : t)
        })
        state.target = list.find(t => t.id === id)
        if (!state.target?.enabled) throw stopped
        state.refreshed = true
      } catch (error) {
        if (error === stopped) throw error
        throw new TargetFailure('授权刷新失败，请检查网络或重新授权')
      }
    }
    function fail(state, error) {
      if (error === 'wifi' || error === 'paused') throw error
      if (error === stopped) { state.stopped = true; return }
      state.errors++
      totals.failed++
      if (error instanceof TargetFailure) state.reason = error.message
      if (state.reason) state.stopped = true
    }

    // Share each bounded native read across all destinations. Do not cache
    // between scans, even if path, size and modification time are unchanged.
    for (const { index, name } of items) {
      const live = targets.filter(s => !s.stopped)
      if (!live.length || rev !== generation) break
      await guard()
      const fingerprint = () => native('cloudRequest', { operation: 'stat', index })
      let file
      try {
        if (!Number.isSafeInteger(index) || index >= 0 || /[\\/]/.test(requireField(name))) throw Error('source')
        const { size, version, stamp } = await fingerprint()
        if (!(size > 0) || !/^[a-f0-9]{64}$/.test(version)) throw Error('source')
        file = { index, size, version, stamp }
      } catch (error) {
        for (const state of live) fail(state, error)
        continue
      }

      const uploaded = []
      for (const state of live) {
        const { id } = state.target
        const verify = () => check(state)
        try {
          await verify()
          const marker = completed(id) + file.version
          if (storage.getItem(marker)) { totals.skipped++; continue }
          const { expires } = state.target
          if (expires && Date.now() + (state.refreshed ? 0 : 60000) >= expires) await renew(state)
          const filename = 'autobackup-' + id + '-' + file.version.slice(0, 24) + '-' + storedName(name)
          const send = () => transfer(native, upload, state.target, file, filename, verify)
          try { await send() }
          catch (error) {
            // Graph may revoke access before the advertised expiry. Only retry
            // bearer requests, never a pre-authorized part URL or a 403.
            if (!(error instanceof BearerRejected) || state.refreshed) throw error
            await renew(state)
            await send()
          }
          state.consecutive = 0
          uploaded.push({ state, marker })
        } catch (error) {
          if (error !== stopped && ++state.consecutive >= 3) state.reason = '连续上传失败，下次扫描重试'
          fail(state, error)
        }
      }
      // Only acknowledge successful destinations after verifying that the
      // bytes still match the source used to construct their remote names.
      if (!uploaded.length) continue
      await guard()
      let stable = false
      try {
        const current = await fingerprint()
        stable = current.version === file.version && current.size === file.size
      } catch { /* A removed or unreadable source must not be acknowledged. */ }
      for (const { state, marker } of uploaded) {
        try {
          await check(state)
          if (!stable) throw Error('source changed')
          storage.setItem(marker, '1')
          totals.uploaded++
        } catch (error) { fail(state, error) }
      }
    }
    for (const { target, errors, reason, stopped: inactive } of targets) {
      if (!target || (inactive && !reason) || rev !== generation) continue
      const status = reason || (errors ? '有 ' + errors + ' 个文件失败，下次扫描重试' : '已同步')
      try {
        await update(list => list.some(t => t.id === target.id && t.enabled && t.status !== status)
          ? list.map(t => t.id === target.id ? { ...t, status } : t) : list)
      } catch { totals.failed++ }
    }
    return totals
  }
  return { manage, sync, pauseAll }
}
