import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import ts from 'typescript'

const BLOCK = 1024 * 1024
const source = readFileSync('harmony/entry/src/main/ets/pages/MediaRanges.ets', 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
})
const direct = 'https://pan.baidu.com/file/one?access_token=mock'
const length = 13 * BLOCK + 9

function setup(size = length) {
  vi.useFakeTimers()
  const exports = {}
  let sequence = 0
  const complete = async request => {
    const [start, end] = request.headers.range.slice(6).split('-').map(Number)
    const bytes = new Uint8Array(end - start + 1).fill(start / BLOCK)
    request.destination(bytes.buffer.slice(0, 5))
    request.destination(bytes.buffer.slice(5))
    return { statusCode: 206, headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + size } }
  }
  const session = { cancel: vi.fn(), close: vi.fn(), fetch: vi.fn(complete) }
  const modules = {
    '@kit.ArkTS': { util: { generateRandomUUID: () => 'random-' + ++sequence } },
    '@kit.RemoteCommunicationKit': { rcp: {
      createSession: () => session,
      Request: class {
        constructor(url, method, headers) { Object.assign(this, { url, method, headers }) }
      }
    } }
  }
  class Response {
    constructor() {
      this.done = new Promise(resolve => { this.finish = resolve })
    }
    setResponseIsReady(value) { this.ready = value; if (value) this.finish() }
    setResponseCode(code) { this.status = code }
    setResponseHeader(headers) {
      this.headers = Object.fromEntries(headers.map(h => [h.headerKey, h.headerValue]))
    }
    setResponseMimeType(mime) { this.mime = mime }
    setResponseData(data) { this.data = new Uint8Array(data) }
    setReasonMessage(reason) { this.reason = reason }
  }
  runInNewContext(outputText, { exports, require: n => modules[n], setTimeout, clearTimeout,
    WebResourceResponse: Response })
  const media = new exports.MediaRanges()
  const ticket = media.open(direct, size, 'sample.MP4')
  const get = (range, options = {}) => media.intercept({
    getRequestUrl: () => options.url ?? ticket,
    getRequestMethod: () => options.method ?? 'GET',
    isMainFrame: () => !!options.main,
    getRequestHeader: () => [
      ...(range ? [{ headerKey: 'rAnGe', headerValue: range }] : []), ...options.headers ?? []
    ]
  })
  return { media, session, complete, ticket, get }
}

afterEach(() => vi.useRealTimers())

it.each([['mp3','audio/mpeg'],['m4a','audio/mp4'],['opus','audio/ogg'],['flac','audio/flac'],
  ['mkv','video/x-matroska'],['3gp','video/3gpp'],['ogv','video/ogg']])(
  'opens a segmented %s stream with the correct MIME type', (ext,mime) => {
    const {media,get}=setup()
    const url=media.open('https://cdn.baidupcs.com/file',length,'sample.'+ext)
    expect(get('',{method:'HEAD',url}).mime).toBe(mime)
    media.clear()
  })

it('scopes opaque playback tickets to the local subresource and expires idle sessions', () => {
  const { media, session, ticket, get } = setup()
  expect(ticket).toMatch(/^https:\/\/harbackup\.invalid\/media\/random-/)
  expect(ticket).not.toContain('mock')
  expect(get('bytes=0-', { url: ticket + '?extra' })).toBeNull()
  expect(get('bytes=0-', { main: true })).toBeNull()
  expect(get('bytes=0-', { method: 'POST' })).toBeNull()
  expect(get('bytes=0-', { headers: [{ headerKey: 'Referer', headerValue: 'https://example.com' }] })).toBeNull()
  const head = get('', { method: 'HEAD' })
  expect(head.status).toBe(200)
  expect(head.headers['Content-Length']).toBe(String(length))
  expect(session.fetch).not.toHaveBeenCalled()
  vi.advanceTimersByTime(601000)
  expect(get('bytes=0-')).toBeNull()
  expect(session.cancel).toHaveBeenCalledOnce()
  for (const url of ['http://pan.baidu.com/x', 'https://pan.baidu.com@other.test/x',
    'https://evilbaidu.com/x', 'https://pan.baidu.com.invalid/x']) {
    expect(media.open(url, 4, 'f.mp4')).toBe('')
  }
  expect(media.open(direct, 4, 'f.jpg')).toBe('')
  expect(media.open(direct, -1, 'f.mp4')).toBe('')
  const second = media.open(direct, 4, 'f.mov')
  expect(second).not.toBe(ticket)
  media.close(ticket)
  expect(get('', { method: 'HEAD', url: second }).mime).toBe('video/quicktime')
  media.clear()
})

it('coalesces demand, preloads one block, slices unaligned reads and serves a suffix', async () => {
  const { get, session, media } = setup()
  const first = get('bytes=0-')
  const duplicate = get('bytes=17-21')
  expect(first.ready).toBe(false)
  await Promise.all([first.done, duplicate.done])
  expect(first.status).toBe(206)
  expect(first.mime).toBe('video/mp4')
  expect(first.headers['Content-Range']).toBe('bytes 0-1048575/' + length)
  expect(first.headers['Content-Length']).toBe(String(BLOCK))
  expect(duplicate.data.length).toBe(5)
  const requests = session.fetch.mock.calls.map(([req]) => req.headers.range)
  expect(requests).toEqual(['bytes=0-1048575', 'bytes=1048576-2097151'])
  const middle = get('bytes=' + (BLOCK - 2) + '-' + (BLOCK + 1))
  await middle.done
  expect([...middle.data]).toEqual([0, 0, 1, 1])
  expect(session.fetch).toHaveBeenCalledTimes(3)
  const suffix = get('bytes=-5')
  await suffix.done
  expect(suffix.headers['Content-Range']).toBe('bytes ' + (length - 5) + '-' + (length - 1) + '/' + length)
  expect([...suffix.data]).toEqual([13, 13, 13, 13, 13])
  media.clear()
})

it('rejects malformed, multi-part and unsatisfiable ranges without starting a download', () => {
  const { get, session } = setup()
  for (const value of ['', 'bytes=-', 'bytes=5-4', 'bytes=-0', 'bytes=0-1,3-4', 'bytes=' + length + '-',
    'bytes=9007199254740993-', 'bytes=1.1-', 'items=0-3']) {
    const out = get(value)
    expect(out.status).toBe(416)
    expect(out.headers['Content-Range']).toBe('bytes */' + length)
  }
  expect(session.fetch).not.toHaveBeenCalled()
})

it('rejects unsupported Range, incorrect offsets, wrong lengths and off-site redirects', async () => {
  const { get, session, complete } = setup(32)
  session.fetch
    .mockImplementationOnce(async req => ({ ...await complete(req), statusCode: 200 }))
    .mockImplementationOnce(async req => ({ ...await complete(req), headers: { 'content-range': 'bytes 1-32/32' } }))
    .mockResolvedValueOnce({ statusCode: 206, headers: { 'content-range': 'bytes 0-31/32' } })
    .mockImplementationOnce(async req => {
      const result = await complete(req)
      req.destination(new ArrayBuffer(1))
      return result
    })
    .mockResolvedValueOnce({ statusCode: 302, headers: { location: 'https://elsewhere.invalid/video' } })
    .mockResolvedValueOnce({ statusCode: 302, headers: { location: 'https://cdn.baidupcs.com/video' } })
  for (let i = 0; i < 5; i++) {
    const out = get('bytes=0-')
    await out.done
    expect(out.status).toBe(502)
    expect(out.data.byteLength).toBe(0)
  }
  const ok = get('bytes=0-')
  await ok.done
  expect(ok.status).toBe(206)
  expect(session.cancel).toHaveBeenCalledExactlyOnceWith(session.fetch.mock.calls[3][0])
  expect(session.fetch.mock.calls.at(-1)[0].url).toBe('https://cdn.baidupcs.com/video')
  expect(session.fetch.mock.calls.every(([req]) => !req.configuration.transfer.autoRedirect)).toBe(true)
})

it('evicts old blocks instead of retaining a complete playing video', async () => {
  const { get, session, media } = setup()
  for (let i = 0; i < 8; ++i) await get('bytes=' + BLOCK * i + '-').done
  await get('bytes=0-').done
  expect(session.fetch.mock.calls.filter(([req]) => req.headers.range.startsWith('bytes=0-'))).toHaveLength(2)
  media.clear()
})

it('bounds simultaneous fetches and cancels pending replies on close', async () => {
  const { get, session, media, ticket } = setup()
  session.fetch.mockImplementation(() => new Promise(() => {}))
  const pending = [2, 3, 9, 10, 11, 12, 13].map(i => get('bytes=' + BLOCK * i + '-'))
  expect(session.fetch).toHaveBeenCalledTimes(3)
  media.close(ticket)
  await Promise.all(pending.map(out => out.done))
  expect(pending.every(out => out.status === 502)).toBe(true)
  expect(get('bytes=0-')).toBeNull()
  expect(session.cancel).toHaveBeenCalledOnce()
  expect(session.close).toHaveBeenCalledOnce()
})

it.each(['normal','extended','fast-start','oversize'])('prefetches a trailing MP4 index only on a safe %s box layout',async layout=>{
  const {get,session,media}=setup()
  const index=9*BLOCK+777
  const head=new Uint8Array(BLOCK)
  const view=new DataView(head.buffer)
  view.setUint32(0,16)
  head.set(Buffer.from(layout==='fast-start'?'moov':'ftyp'),4)
  head.set(Buffer.from('mdat'),20)
  view.setUint32(16,layout==='extended'?1:layout==='oversize'?length:index-16)
  if(layout==='extended') view.setUint32(28,index-16)
  session.fetch.mockImplementationOnce(async request=>{
    request.destination(head.buffer)
    return {statusCode:206,headers:{'content-range':'bytes 0-'+(BLOCK-1)+'/'+length}}
  })
  await get('bytes=0-127').done
  const requested=()=>session.fetch.mock.calls.filter(([r])=>r.headers.range.startsWith('bytes='+9*BLOCK+'-'))
  const hinted=['normal','extended'].includes(layout)
  expect(requested()).toHaveLength(hinted?1:0)
  if(hinted) {
    const seek=get('bytes='+index+'-'+(index+7))
    await seek.done
    expect(seek.status).toBe(206)
    expect(requested()).toHaveLength(1)
  }
  media.clear()
})

it('serves remote library video ranges only via the session reader and rejects short blocks', async () => {
  const {media, session, get} = setup()
  const read = vi.fn(async (url,start) => new Uint8Array(start===0 ? BLOCK : 1).fill(17).buffer)
  const url = media.openLibrary(2*BLOCK,'旅行.mp4',read)
  const result = get('bytes=2-3',{url})
  await result.done
  expect([...result.data]).toEqual([17,17])
  expect(read).toHaveBeenCalledWith(url,0)
  expect(session.fetch).not.toHaveBeenCalled()
  const broken = get('bytes='+BLOCK+'-',{url})
  await broken.done
  expect(broken.status).toBe(502)
  media.close(url)
  expect(get('bytes=0-',{url})).toBeNull()
})

it.each([['3gpp','video/3gpp'],['avi','video/x-msvideo'],['mpg','video/mpeg'],
  ['mpeg','video/mpeg'],['ts','video/mp2t'],['m2ts','video/mp2t'],['flv','video/x-flv'],['wmv','video/x-ms-wmv']])(
  'offers a matching library playback ticket for %s', (ext,mime) => {
    const {media,get} = setup()
    const url = media.openLibrary(16,'clip.'+ext,vi.fn())
    expect(get('', {method:'HEAD',url}).mime).toBe(mime)
    media.close(url)
  })
