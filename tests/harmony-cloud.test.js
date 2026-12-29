import { afterEach, expect, it, vi } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { createCloudTargets } from '../harmony/cloud.mjs'
import { targetSettings, transfer } from '../harmony/cloudTransport.mjs'

const add = { action: 'add', provider: 'webdav', label: '主机', directory: '/照片 1',
  endpoint: 'https://nas.example/dav/', user: 'sample', secret: 'app-password' }
const source = [{ index: -1, name: 'a #1.jpg' }]
const guard = async () => {}
const json = data => ({ status: 200, body: JSON.stringify(data) })
const grant = { user_code: 'DISPLAY', device_code: 'internal-code', expires_in: 900 }
const token = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }

function setup() {
  const map = new Map(), replies = [], sent = []
  const storage = {
    getItem: k => map.get(k), setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k),
    get length() { return map.size }, key: i => [...map.keys()][i]
  }
  let key = '{}', sequence = 0
  const file = { size: 12, version: 'a'.repeat(64) }
  const native = vi.fn(async (action, args) => {
    if (action === 'cloudKey') return args.text ? (key = args.text) : key
    if (action === 'uuid') return 'id-' + (++sequence)
    if (action === 'request') return JSON.stringify(grant)
    if (action !== 'cloudRequest') throw Error('unexpected action')
    if (args.operation === 'stat') return args.index === -1 ? file
      : { ...file, version: (-args.index).toString(16).padStart(64, '0') }
    sent.push(args)
    return replies.shift() ?? { status: 201 }
  })
  const upload = vi.fn()
  const restart = () => createCloudTargets(native, storage, () => ({ appKey: 'app', secretKey: 'client-key' }), upload)
  return { map, storage, restart, file, replies, sent, native, upload, ...restart() }
}

afterEach(() => vi.useRealTimers())

it('signs out the primary account without needing a readable secondary vault', async () => {
  const { createCommands } = await import('../harmony/commands.mjs')
  const { manage, native, storage, restart, sent } = setup()
  await manage(add)
  await manage({ ...add, label: 'second' })
  const encrypted = storage.getItem('backup.targets.v1')
  let primary = JSON.stringify(token)
  const invoke = createCommands(async (action, args) => {
    if (action === 'credentials') return args.text ? (primary = args.text) : primary
    if (action === 'forgetFolder' || action === 'forgetMedia') return true
    if (action === 'cloudKey') return '{}'
    return native(action, args)
  }, storage)
  expect((await invoke('baidu_auth_status')).status).toBe('connected')
  await invoke('baidu_reset_auth', { forget: true })
  expect((await invoke('baidu_auth_status')).status).toBe('idle')
  expect(JSON.parse(primary)).toEqual({})
  expect(storage.getItem('backup.targets.v1')).toBe(encrypted)
  const restored = restart()
  expect(await restored.sync(source, guard)).toEqual({ uploaded: 0, skipped: 0, failed: 0 })
  expect(sent).toEqual([])
  expect((await restored.manage({ action: 'list' })).items.map(t => t.enabled)).toEqual([false, false])
  await restored.manage({ action: 'toggle', id: 'id-2', enabled: true })
  expect((await restart().sync(source, guard)).uploaded).toBe(1)
  expect(sent[0].url).toContain('autobackup-id-2-')
})

it('keeps an unreadable vault suspended across restart and later recovery', async () => {
  const { manage, storage, restart, sent } = setup()
  await manage(add)
  const encrypted = storage.getItem('backup.targets.v1')
  storage.setItem('backup.targets.v1', 'corrupt')
  const damaged = restart()
  await expect(damaged.manage({ action: 'list' })).rejects.toBeTruthy()
  await damaged.pauseAll()
  expect((await restart().sync(source, guard)).failed).toBe(0)
  storage.setItem('backup.targets.v1', encrypted)
  expect((await restart().sync(source, guard)).uploaded).toBe(0)
  expect(sent).toHaveLength(0)
})

it('can persist a pause even when the WebView quota has no spare bytes', async () => {
  const { manage, pauseAll, storage, restart, sent } = setup()
  await manage(add)
  const write = storage.setItem
  storage.setItem = (key, text) => {
    if (text.length > (storage.getItem(key)?.length ?? 0)) throw Error('quota')
    write(key, text)
  }
  await pauseAll()
  expect((await restart().sync(source, guard)).uploaded).toBe(0)
  expect(sent).toHaveLength(0)
})

const album = Array.from({ length: 100 }, (_, i) => ({ index: -1 - i, name: i + '.jpg' }))

it('stops after one rejected token refresh and retries on the next scan', async () => {
  const { manage, sync, replies, sent } = setup()
  replies.push(json(grant), json({ ...token, expires_in: 20 }), json({ error: 'invalid_grant' }))
  const provider = 'onedrive', user = 'client'
  const { code } = await manage({ action: 'start', provider, user })
  await manage({ action: 'finish', provider, user, code, label: 'disk', directory: '/' })
  expect(await sync(album, guard)).toEqual({ uploaded: 0, skipped: 0, failed: 1 })
  expect(sent).toHaveLength(3)
  expect((await manage({ action: 'list' })).items[0].status).toContain('重新授权')
  replies.push(json(token), { status: 201 })
  expect((await sync(source, guard)).uploaded).toBe(1)
  expect(sent).toHaveLength(5)
})

it('isolates an unavailable target and still completes the other destination', async () => {
  const { manage, sync, replies, sent } = setup()
  await manage(add)
  await manage({ ...add, label: 'other' })
  replies.push({ status: 503 }, { status: 201 })
  expect(await sync(album, guard)).toEqual({ uploaded: 100, skipped: 0, failed: 1 })
  expect(sent).toHaveLength(101)
  expect(sent.filter(r => r.url.includes('autobackup-id-1-'))).toHaveLength(1)
  const { items } = await manage({ action: 'list' })
  expect(items[0].status).toContain('下次扫描重试')
  expect(items[1].status).toBe('已同步')
})

it('bounds repeated unclassified failures without stopping on one bad file', async () => {
  const { manage, sync, replies, sent } = setup()
  await manage(add)
  replies.push({ status: 400 }, { status: 400 }, { status: 400 })
  expect(await sync(album, guard)).toEqual({ uploaded: 0, skipped: 0, failed: 3 })
  expect(sent).toHaveLength(3)
  expect((await manage({ action: 'list' })).items[0].status).toContain('连续上传失败')
})

it('persists encrypted accounts, keeps the asset key separate, and isolates toggles and removal', async () => {
  const { manage, restart, map, sent, native } = setup()
  const { items } = await manage(add)
  expect(items).toEqual([{ id: 'id-1', provider: 'webdav', label: '主机', directory: '/照片 1', enabled: true }])
  expect([...map.values()].join()).not.toMatch(/app-password|sample|nas\.example|主机/)
  expect(native.mock.calls.find(([a, args]) => a === 'cloudKey' && args.text)[1].text).toHaveLength(44)
  const restored = restart()
  expect(await restored.manage({ action: 'list' })).toEqual({ items })
  await restored.manage({ action: 'toggle', id: 'id-1', enabled: false })
  expect(await restored.sync(source, guard)).toMatchObject({ uploaded: 0, failed: 0 })
  expect(sent).toEqual([])
  await restored.manage({ action: 'toggle', id: 'id-1', enabled: true })
  await restored.sync(source, guard)
  expect(sent[0].url).toMatch(/^https:\/\/nas\.example\/dav\/%E7%85%A7%E7%89%87%201\/autobackup-id-1-a+-a%20%231.jpg$/)
  expect(atob(sent[0].authorization.slice(6))).toBe('sample:app-password')
  await restored.manage({ action: 'remove', id: 'id-1' })
  expect(map.size).toBe(0)
})

it('rejects unsafe settings before saving, network requests, or authentication bypass', async () => {
  const { manage, native } = setup()
  for (const bad of [
    { endpoint: 'http://host/' }, { endpoint: 'https://user:pass@host/' }, { endpoint: 'https://host/?a' },
    { endpoint: 'https://host/#hi' }, { directory: '/../backup' }, { directory: 'file' }, { provider: 'lan' },
    { provider: 's3', endpoint: 'https://host', region: 'us-east-1', bucket: '..' },
    { provider: 'baidu', directory: '/apps/test' }, { provider: 'onedrive' }
  ]) await expect(manage({ ...add, ...bad })).rejects.toBeTruthy()
  expect(native).not.toHaveBeenCalled()
})

it('retries only failed destinations with stable names, then backs up the new version separately', async () => {
  const { manage, sync, replies, sent, file, pauseAll } = setup()
  await manage(add)
  await manage({ ...add, label: 'two', directory: '/other' })
  replies.push({ status: 307 }, { status: 204 })
  expect(await sync(source, guard)).toEqual({ uploaded: 1, skipped: 0, failed: 1 })
  expect(await sync(source, guard)).toEqual({ uploaded: 1, skipped: 1, failed: 0 })
  expect(sent[2].url).toBe(sent[0].url)
  file.version = 'b'.repeat(64)
  expect(await sync(source, guard)).toEqual({ uploaded: 2, skipped: 0, failed: 0 })
  expect(sent[3].url).not.toBe(sent[0].url)
  await pauseAll()
  expect((await manage({ action: 'list' })).items.every(t => !t.enabled)).toBe(true)
})

it('signs the encoded S3 path and port with a verified SigV4 request and keeps the secret out of URLs', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-15T17:46:08Z'))
  const target = targetSettings({ ...add, provider: 's3', endpoint: 'https://s3.example:9443',
    region: 'eu-west-1', bucket: 'my-bucket' })
  const native = vi.fn(async () => ({ status: 200 }))
  await transfer(native, null, target, { index: -1, size: 7 }, "x+'({.jpg", guard)
  const request = native.mock.calls[0][1]
  expect(request.url).toBe('https://s3.example:9443/my-bucket/%E7%85%A7%E7%89%87%201/x%2B%27%28%7B.jpg')
  const text = 'PUT\n' + new URL(request.url).pathname + '\n\nhost:s3.example:9443\n' +
    'x-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:20260115T174608Z\n\n' +
    'host;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD'
  const scope = '20260115/eu-west-1/s3/aws4_request'
  const signingKey = scope.split('/').reduce((key, part) => createHmac('sha256', key).update(part).digest(), 'AWS4app-password')
  const message = 'AWS4-HMAC-SHA256\n20260115T174608Z\n' + scope + '\n' + createHash('sha256').update(text).digest('hex')
  expect(request.authorization).toContain('Credential=sample/' + scope + ',')
  expect(request.authorization).toContain('Signature=' + createHmac('sha256', signingKey).update(message).digest('hex'))
})

it('binds a private device code to the account, retries authorization, and uploads with the secondary Baidu token', async () => {
  const { manage, sync, replies, sent, upload } = setup()
  const session = await manage({ action: 'start', provider: 'baidu' })
  expect(session).toEqual({ code: 'id-1', pin: 'DISPLAY' })
  const finish = { action: 'finish', provider: 'baidu', directory: '/apps/backup', label: '第二账号', code: session.code }
  await expect(manage({ ...finish, code: 'internal-code' })).rejects.toThrow()
  await expect(manage({ ...finish, provider: 'onedrive', user: 'app' })).rejects.toThrow()
  replies.push(json({ error: 'authorization_pending' }), json(token))
  await expect(manage(finish)).rejects.toThrow()
  const items = await manage(finish)
  expect(JSON.stringify(items)).not.toMatch(/access-1|internal-code|client-key/)
  expect(sent[0].url).toBe('https://openapi.baidu.com/oauth/2.0/token')
  expect(new URLSearchParams(sent[0].body).get('code')).toBe('internal-code')
  await expect(manage(finish)).rejects.toThrow()
  await sync(source, guard)
  expect(upload).toHaveBeenCalledWith(expect.stringMatching(/^\/apps\/backup\/autobackup-/),
    { index: -1 }, expect.any(Function), 'access-1')
})

it('rotates OneDrive refresh tokens and uses ordered 5 MiB fragments without bearer headers', async () => {
  const { manage, sync, file, replies, sent, restart } = setup()
  replies.push(json(grant), json({ ...token, expires_in: 20 }), json({ ...token, refresh_token: 'refresh-2', expires_in: 25 }))
  const user = 'client-id', provider = 'onedrive'
  const { code } = await manage({ action: 'start', provider, user })
  const finish = { action: 'finish', provider, user, code, label: '帐号', directory: '/photos' }
  await expect(manage({ ...finish, user: 'another' })).rejects.toThrow()
  await manage(finish)
  file.size = 10 * 1024 * 1024 + 23
  replies.push(json({ uploadUrl: 'https://example.1drv.com/up?id=2' }), { status: 202 }, { status: 202 }, { status: 201 })
  expect((await sync(source, guard)).uploaded).toBe(1)
  expect(sent[3]).toMatchObject({ operation: 'session', authorization: 'Bearer access-1' })
  expect(sent.slice(4).map(r => r.startByte)).toEqual([0, 5242880, 10485760])
  expect(sent.slice(4).every(r => !r.authorization && r.url === 'https://example.1drv.com/up?id=2')).toBe(true)
  file.version = 'b'.repeat(64)
  file.size = 1
  replies.push(json({ ...token, access_token: 'access-2' }))
  await restart().sync(source, guard)
  expect(new URLSearchParams(sent.at(-2).body).get('refresh_token')).toBe('refresh-2')
  expect(sent.at(-1)).toMatchObject({ authorization: 'Bearer access-2', url: expect.stringMatching(/:\/content$/) })
})

it('checks network and revocation before each fragment and refuses insecure session URLs', async () => {
  const target = { provider: 'onedrive', directory: '/', access: 'one' }
  const file = { size: 12 * 1024 * 1024 }
  const native = vi.fn().mockResolvedValueOnce(json({ uploadUrl: 'http://example.org/up' }))
    .mockResolvedValueOnce(json({ uploadUrl: 'https://example.org/up' })).mockResolvedValue({ status: 202 })
  await expect(transfer(native, null, target, file, 'file', guard)).rejects.toThrow()
  let checks = 0
  await expect(transfer(native, null, target, file, 'file', async () => {
    if (++checks > 2) throw 'wifi'
  })).rejects.toBe('wifi')
  expect(native).toHaveBeenCalledTimes(3)
})

it('renews OneDrive once when Graph rejects a still-current token and rotates the stored token', async()=>{
  const {manage,sync,replies,sent,restart,file}=setup()
  const provider='onedrive',user='client'
  replies.push(json(grant),json(token))
  const {code}=await manage({action:'start',provider,user})
  await manage({action:'finish',provider,user,code,label:'disk',directory:'/'})
  replies.push({status:401},json({...token,access_token:'access-2',refresh_token:'refresh-2'}),{status:201})
  expect(await sync(source,guard)).toMatchObject({uploaded:1,failed:0})
  expect(sent[2].authorization).toBe('Bearer access-1')
  expect(new URLSearchParams(sent[3].body).get('refresh_token')).toBe('refresh-1')
  expect(sent[4].authorization).toBe('Bearer access-2')
  expect(sent[4].url).toBe(sent[2].url)
  file.version='b'.repeat(64)
  replies.push({status:401},json(token),{status:401})
  expect(await restart().sync(source,guard)).toMatchObject({uploaded:0,failed:1})
  expect(new URLSearchParams(sent[6].body).get('refresh_token')).toBe('refresh-2')
  expect(sent).toHaveLength(8)
})

it('does not send account credentials to a failed pre-authorized OneDrive fragment',async()=>{
  const {manage,sync,replies,sent,file}=setup()
  const provider='onedrive',user='client'
  replies.push(json(grant),json(token))
  const {code}=await manage({action:'start',provider,user})
  await manage({action:'finish',provider,user,code,label:'disk',directory:'/'})
  file.size=12*1024*1024
  replies.push(json({uploadUrl:'https://example.1drv.com/upload'}),{status:401})
  expect(await sync(source,guard)).toMatchObject({uploaded:0,failed:1})
  expect(sent).toHaveLength(4)
  expect(sent.at(-1)).not.toHaveProperty('authorization')
})

it('checks every segment before authorizing a nested secondary Baidu target',()=>{
  const target={label:'额外备份',provider:'baidu',directory:'/apps/首选/家庭 照片/2026'}
  expect(targetSettings(target)).toEqual(target)
  for (const directory of ['/apps/', '/apps/首选/../家庭', '/apps/首选//子目录','/apps/首选/ 尾','/apps/首选/坏:名']) {
    expect(()=>targetSettings({...target,directory})).toThrow()
  }
})
