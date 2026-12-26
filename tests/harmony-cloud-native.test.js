import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import { createCloudTargets } from '../harmony/cloud.mjs'

const source = readFileSync('harmony/entry/src/main/ets/pages/Cloud.ets', 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
})

function setup(size = 4) {
  const contents = Buffer.alloc(size, 65)
  const read = vi.fn(async (_, bytes, { offset, length }) => {
    new Uint8Array(bytes).set(contents.subarray(offset, offset + length))
    return length
  })
  const close = vi.fn()
  const fetch = vi.fn(async () => ({ statusCode: 201 }))
  const modules = {
    '@kit.CoreFileKit': { fileIo: {
      OpenMode: { READ_ONLY: 1 }, open: async () => ({ fd: 7 }), close, read,
      stat: async () => ({ size: contents.length, mtime: 42, isFile: () => true })
    } },
    '@kit.RemoteCommunicationKit': { rcp: {
      createSession: () => ({ fetch, close() {} }),
      Request: class {
        constructor(url, method, headers) { Object.assign(this, { url, method, headers }) }
      },
      UploadFromFile: class {}
    } },
    '@kit.CryptoArchitectureKit': { cryptoFramework: {
      createMd(name) {
        const hash = createHash(name)
        return { update: ({ data }) => hash.update(data), digest: () => ({ data: hash.digest() }) }
      }
    } },
    '@kit.ArkTS': {
      buffer: Buffer,
      util: { TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text) } } }
    }
  }
  const exports = {}
  runInNewContext(outputText, { exports, require: name => modules[name] })
  const path = 'file:///mock/selected.jpg'
  const request = args => exports.cloudRequest(args, path)
  let key = '{}', id = 0
  const records = new Map()
  const storage = { getItem: k => records.get(k), setItem: (k, v) => records.set(k, v) }
  const cloud = createCloudTargets(async (command, args) => {
    if (command === 'cloudKey') return args.text ? (key = args.text) : key
    if (command === 'uuid') return 'id-' + ++id
    if (command === 'cloudRequest') return request(args)
    throw Error('unexpected command')
  }, storage)
  return {
    contents, read, fetch, request, close,
    add: () => cloud.manage({ action: 'add', provider: 'webdav', endpoint: 'https://nas.example',
      user: 'user', secret: 'mock', directory: '/', label: 'disk' }),
    sync: () => cloud.sync([{ index: -1, name: 'selected.jpg' }], async () => {})
  }
}

it('detects same-size, same-mtime byte changes and shares fingerprints across targets', async () => {
  const { add, sync, contents, read, fetch } = setup(4 * 1024 * 1024 + 7)
  await add()
  await add()
  expect((await sync()).uploaded).toBe(2)
  expect(read.mock.calls.map(([, , { length }]) => length)).toEqual([4194304, 7, 4194304, 7])
  expect((await sync()).skipped).toBe(2)
  expect(read).toHaveBeenCalledTimes(6)
  contents[contents.length - 1] = 66
  expect((await sync()).uploaded).toBe(2)
  expect(read).toHaveBeenCalledTimes(10)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(fetch.mock.calls[2][0].url).not.toBe(fetch.mock.calls[0][0].url)
})

it('never records a successful transfer if bytes changed while sending', async () => {
  const { add, sync, contents, fetch } = setup()
  await add()
  fetch.mockImplementationOnce(async () => {
    contents.fill(66)
    return { statusCode: 201 }
  })
  expect(await sync()).toEqual({ uploaded: 0, skipped: 0, failed: 1 })
  contents.fill(65)
  expect((await sync()).uploaded).toBe(1)
  expect((await sync()).skipped).toBe(1)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('closes on short input, checks the stamp, and reads only the requested Graph fragment', async () => {
  const { request, close, fetch, read } = setup()
  read.mockResolvedValueOnce(0)
  const stat = { operation: 'stat', index: -1 }
  await expect(request(stat)).rejects.toThrow('read')
  expect(close).toHaveBeenCalledTimes(1)
  const file = await request(stat)
  const put = { ...file, operation: 'put', index: -1, url: 'https://upload.example/one', startByte: 2 }
  await expect(request({ ...put, stamp: 'stale' })).rejects.toThrow('source changed')
  expect(fetch).not.toHaveBeenCalled()
  read.mockClear()
  fetch.mockResolvedValueOnce({ statusCode: 429 })
  expect(await request(put)).toEqual({ status: 429, body: '' })
  expect(read).toHaveBeenCalledExactlyOnceWith(7, expect.anything(), { offset: 2, length: 2 })
  expect(fetch.mock.calls[0][0].headers['content-range']).toBe('bytes 2-3/4')
  fetch.mockRejectedValueOnce(Error('offline'))
  expect(await request(put)).toEqual({ status: 0, body: '' })
})
