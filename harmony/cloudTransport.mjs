import { backupFolderName } from '../src/backupFolder.ts'
import { sha256 } from '@noble/hashes/sha2'
import { hmac } from '@noble/hashes/hmac'
const baidu = 'https://openapi.baidu.com/oauth/2.0/'
const microsoft = 'https://login.microsoftonline.com/common/oauth2/v2.0/'
const graph = 'https://graph.microsoft.com/v1.0/me/drive/root:/'
const fragment = 5 * 1024 * 1024
const bytes = text => new TextEncoder().encode(text)
const hex = data => Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('')
const encode = part => encodeURIComponent(part).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
const form = fields => new URLSearchParams(fields).toString()

export function requireField(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw Error('invalid field')
  return value
}

function https(value) {
  const url = new URL(requireField(value))
  if (url.protocol !== 'https:' || url.username || url.password || value.includes('#') || value.includes('\\')) {
    throw Error('invalid endpoint')
  }
  return url
}

export function targetSettings(request) {
  const { provider, label, directory, user, secret, endpoint, bucket, region } = request
  if (requireField(label).length > 48 || !requireField(directory).startsWith('/') || directory.includes('\\') ||
      directory.split('/').some(part => part === '.' || part === '..')) throw Error('invalid directory')
  const target = { provider, label, directory }
  if (provider === 'baidu') {
    if (!directory.startsWith('/apps/') || backupFolderName(directory.slice(6)) !== directory.slice(6))
      throw Error('invalid app directory')
    return target
  }
  target.user = requireField(user)
  if (provider === 'onedrive') return target
  const url = https(endpoint)
  if (endpoint.includes('?')) throw Error('unexpected query')
  target.endpoint = url.href.replace(/\/+$/, '')
  target.secret = requireField(secret)
  if (provider === 'webdav' && !user.includes(':')) return target
  if (provider !== 's3' || url.pathname !== '/' || !/^[\w.-]+$/.test(requireField(bucket)) ||
      /^\.+$/.test(bucket) || !/^[\w-]+$/.test(requireField(region)) || !/^[\w.-]+$/.test(user)) {
    throw Error('invalid target')
  }
  return { ...target, bucket, region }
}

// An account rejection or an unavailable service affects the entire target.
// Keep response bodies, signed upload URLs and credentials out of the message.
export class TargetFailure extends Error {}
export class BearerRejected extends TargetFailure {}

function checkStatus(status, bearer) {
  if (status === 401 && bearer) throw new BearerRejected('访问被拒绝，请检查权限或重新授权')
  if (status === 401 || status === 403) throw new TargetFailure('访问被拒绝，请检查权限或重新授权')
  if (status === 429) throw new TargetFailure('请求过于频繁，下次扫描重试')
  if (status === 0 || status === 408 || status >= 500) throw new TargetFailure('服务暂不可用，下次扫描重试')
}

async function post(native, url, fields, bearer) {
  const args = bearer
    ? { operation: 'session', url, body: JSON.stringify(fields), authorization: 'Bearer ' + bearer }
    : { operation: 'oauth', url, body: form(fields) }
  const reply = await native('cloudRequest', args)
  checkStatus(reply.status, bearer)
  if (reply.status !== 200) throw Error('rejected')
  const data = JSON.parse(reply.body)
  if (data.error || data.error_code) throw Error('authorization required')
  return data
}

export async function deviceAuthorization(native, provider, user, account) {
  const microsoftLogin = provider === 'onedrive'
  if (!microsoftLogin && provider !== 'baidu') throw Error('unsupported device')
  const client = requireField(microsoftLogin ? user : account.appKey)
  if (!microsoftLogin) requireField(account.secretKey)
  const data = microsoftLogin
    ? await post(native, microsoft + 'devicecode', { client_id: client, scope: 'offline_access Files.ReadWrite' })
    : JSON.parse(await native('request', { url: baidu + 'device/code?' + form({
        client_id: client, response_type: 'device_code', scope: 'basic,netdisk'
      }) }))
  if (!(Number(data.expires_in) > 0)) throw Error('expired')
  return {
    provider, client, code: await native('uuid'), pin: requireField(data.user_code),
    device: requireField(data.device_code), expires: Date.now() + Number(data.expires_in) * 1000
  }
}

export async function tokens(native, target, device) {
  const fields = target.provider === 'baidu'
    ? { client_id: target.user, client_secret: target.secret, grant_type: 'device_token', code: device }
    : { client_id: target.user, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device }
  const params = device ? fields : {
    client_id: target.user, grant_type: 'refresh_token', refresh_token: requireField(target.refresh),
    ...(target.provider === 'baidu' ? { client_secret: target.secret } : {})
  }
  const result = await post(native, (target.provider === 'baidu' ? baidu : microsoft) + 'token', params)
  const refresh = result.refresh_token || target.refresh
  if (target.provider === 'onedrive') requireField(refresh)
  if (!(Number(result.expires_in) > 0)) throw Error('expired')
  return { access: requireField(result.access_token), refresh, expires: Date.now() + Number(result.expires_in) * 1000 }
}

// HTTPS S3 SigV4, path-style bucket. Use an Authorization header to keep
// credentials and signed query parameters out of addresses and history.
async function s3Headers(target, url) {
  const awsDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
  const date = awsDate.slice(0, 8)
  const scope = [date, target.region, 's3', 'aws4_request']
  const signed = 'host;x-amz-content-sha256;x-amz-date'
  const canonical = ['PUT', url.pathname, '', 'host:' + url.host,
    'x-amz-content-sha256:UNSIGNED-PAYLOAD', 'x-amz-date:' + awsDate, '', signed, 'UNSIGNED-PAYLOAD'].join('\n')
  const hash = hex(sha256(bytes(canonical)))
  const sign = ['AWS4-HMAC-SHA256', awsDate, scope.join('/'), hash].join('\n')
  let key = bytes('AWS4' + target.secret)
  for (const value of [...scope, sign]) {
    key = hmac(sha256, key, bytes(value))
  }
  const authorization = 'AWS4-HMAC-SHA256 Credential=' + target.user + '/' + scope.join('/') +
    ', SignedHeaders=' + signed + ', Signature=' + hex(key)
  return { authorization, awsDate }
}

export async function transfer(native, upload, target, file, name, guard) {
  const path = [...target.directory.split('/').filter(Boolean), name]
  if (target.provider === 'baidu') {
    await guard()
    return upload('/' + path.join('/'), { index: file.index }, guard, target.access)
  }
  const key = path.map(encode).join('/')
  async function put(url, options) {
    await guard()
    const result = await native('cloudRequest', { operation: 'put', ...file, url, ...options })
    checkStatus(result.status, options.authorization?.startsWith('Bearer '))
    const accepted = options.startByte !== undefined
      ? (options.startByte + fragment < file.size ? [202] : [200, 201])
      : [200, 201, 204]
    if (!accepted.includes(result.status)) throw Error('upload rejected')
  }
  if (target.provider === 'webdav') {
    const credentials = Array.from(bytes(target.user + ':' + target.secret), b => String.fromCharCode(b)).join('')
    return put(target.endpoint + '/' + key, { authorization: 'Basic ' + btoa(credentials) })
  }
  if (target.provider === 's3') {
    const url = new URL(target.endpoint + '/' + encode(target.bucket) + '/' + key)
    return put(url.href, await s3Headers(target, url))
  }
  if (target.provider !== 'onedrive') throw Error('invalid target')
  if (file.size <= 10 * 1024 * 1024) {
    return put(graph + key + ':/content', { authorization: 'Bearer ' + target.access })
  }
  await guard()
  const session = await post(native, graph + key + ':/createUploadSession', {
    item: { '@microsoft.graph.conflictBehavior': 'replace' }
  }, target.access)
  const url = https(session.uploadUrl).href
  for (let startByte = 0; startByte < file.size; startByte += fragment) {
    await put(url, { startByte })
  }
}
