import { it, expect, vi } from 'vitest'
import { createDecipheriv, createHmac } from 'node:crypto'
import { cancelInput, sendInput, sendRemoteInput, stopRemoteInput } from '../harmony/lan-input.mjs'

const first = '0ed4589d-e850-4369-a982-4713334993e9'
const next = '67bc5610-3f29-4a19-950c-5ee37de1ce58'
const response = token => ({ status: 200, body: new TextEncoder().encode(token) })
const link = 'http://192.168.1.2:45873/' + 'f'.repeat(32)
const probe = { link, challenge: '', packet: null }
const packet = { x: 0, y: 0, buttons: 0, wheel: 0, horizontal: 0 }
const stroke = { key: '家', primary: false, ctrl: false, alt: false, shift: false, physical: false }
const gesture = { kind: 'zoom', phase: 'change', delta: 0.25 }

function setup() {
  const peer = { link, key: new Uint8Array(32).fill(19) }
  const request = vi.fn().mockResolvedValueOnce(response(first)).mockResolvedValue(response(next))
  const session = { enabled: true, alive: true, peers: new Map([[link, peer]]), transport: { request } }
  return { peer, session, request, send: args => sendInput(session, peer, args) }
}

it.each([
  ['typing', { typing: true, keyboard: true }, { ...packet, stroke }],
  ['keyboard', { typing: false, keyboard: true }, { ...packet, x: 65535, y: 490, stroke }],
  ['keyboard', { keyboard: true }, { ...packet, gesture, gesture_keys: true }],
  ['pointer', {}, { ...packet, gesture }],
  ['pointer', {}, { ...packet, horizontal: -3, wheel: 2, buttons: 4 }],
  ['pointer', {}, { ...packet, buttons: 1, wheel: -3 }]
])('matches the paired desktop %s wire format and rotates challenges exactly once', async (channel, flags, data) => {
  const { send, peer, request } = setup()
  const challenge = await send({ ...probe, ...flags })
  expect(challenge).toBe(first)
  const args = { link, ...flags, packet: data.gesture ? { ...data, gesture_keys: channel === 'pointer' } : data, challenge }
  expect(await send(args)).toBe(next)
  expect(request.mock.calls[0].slice(0, 4)).toEqual([
    link + '/' + channel, 'POST', new Uint8Array(), channel === 'typing' ? 450 : 2000
  ])
  const [url, method, body, timeout] = request.mock.calls[1]
  expect([url, method, timeout]).toEqual([link + '/' + channel, 'POST', 450])
  const key = createHmac('sha256', peer.key).update('AutoBackup/mouse/v1').digest()
  const decipher = createDecipheriv('chacha20-poly1305', key, body.slice(-12), { authTagLength: 16 })
  decipher.setAuthTag(body.slice(-28, -12))
  const plain = Buffer.concat([decipher.update(body.slice(0, -28)), decipher.final()])
  expect(JSON.parse(plain.toString())).toEqual([first, data])
  await expect(send(args)).rejects.toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('rejects gestures outside the zoom protocol or without pointer permission', async () => {
  for(const change of [{kind:'back'},{phase:'invalid'},{delta:Infinity},{delta:1.1},{phase:'begin'}]){
    const {send,request}=setup()
    const challenge=await send(probe)
    await expect(send({link,challenge,packet:{...packet,gesture:{...gesture,...change}}})).rejects.toBeTruthy()
    expect(request).toHaveBeenCalledOnce()
  }
  const typing=setup(),flags={keyboard:true,typing:true}
  const challenge=await typing.send({...probe,...flags})
  await expect(typing.send({link,challenge,...flags,packet:{...packet,gesture,stroke}})).rejects.toBeTruthy()
  expect(typing.request).toHaveBeenCalledOnce()
})

it('does not let a pointer-only grant authorize a keystroke, switch channels or address another device', async () => {
  const { send, request, session } = setup()
  const challenge = await send(probe)
  const args = { link, packet: { ...packet, stroke }, challenge }
  await expect(send({ ...args, link: 'http://example.org' })).rejects.toBeTruthy()
  await expect(send({ ...args, keyboard: true })).rejects.toBeTruthy()
  await expect(send(args)).rejects.toBeTruthy()
  session.peers.clear()
  await expect(send(probe)).rejects.toBeTruthy()
  expect(request).toHaveBeenCalledTimes(1)
})

it('aborts in-flight input, ignores a late success and rejects a duplicate send while waiting', async () => {
  const { send, request, peer } = setup()
  const challenge = await send(probe)
  let complete
  request.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const args = { link, packet, challenge }
  const inflight = send(args)
  await expect(send(args)).rejects.toBeTruthy()
  cancelInput(peer)
  expect(request.mock.calls[1][4].aborted).toBe(true)
  complete(response(next))
  await expect(inflight).rejects.toBeTruthy()
  await expect(send(args)).rejects.toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('does not retry rejected, timed out or malformed responses', async () => {
  for (const reply of [{ status: 403 }, { status: 503 }, response('not-uuid'), response(first), null]) {
    const { send, request } = setup()
    const challenge = await send(probe)
    if (reply) request.mockResolvedValueOnce(reply)
    else request.mockRejectedValueOnce(Error('timeout'))
    await expect(send({ link, challenge, packet })).rejects.toBeTruthy()
    await expect(send({ link, challenge, packet })).rejects.toBeTruthy()
    expect(request).toHaveBeenCalledTimes(2)
  }
})

function remote() {
  const { peer, session, request } = setup()
  const grants = Array.from({length: 12}, (_, i) => new Uint8Array(16).fill(128 + i))
  request.mockReset().mockImplementation(async () => ({ status: 200, body: grants[request.mock.calls.length - 1] }))
  const send = events => sendRemoteInput(session, peer, { link, events })
  const read = (index, grant) => {
    const [url, method, body, timeout] = request.mock.calls[index]
    expect([url, method, timeout]).toEqual([link + '/input', 'PUT', 1500])
    const key = createHmac('sha256', peer.key).update('autobackup/input/v1/' + link).digest()
    const decipher = createDecipheriv('chacha20-poly1305', key, body.slice(-12), { authTagLength: 16 })
    decipher.setAAD(grants[grant], { plaintextLength: body.length - 28 })
    decipher.setAuthTag(body.slice(-28, -12))
    return JSON.parse(Buffer.concat([decipher.update(body.slice(0, -28)), decipher.final()]).toString())
  }
  return { peer, session, request, send, read, grants }
}

it('sends ordered encrypted /input batches, consumes one binary challenge per batch and refreshes stale challenges', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  try {
    const { peer, session, request, send, read } = remote()
    const events = [{ type:'move', dx:-8192, dy:1 }, { type:'scroll', dx:2, dy:-100 },
      { type:'point', x:0, y:65535 }, { type:'button', button:4, down:true },
      { type:'key', code:'KeyK', down:true, mods:2, swap:true }, { type:'text', text:'测试😀' },
      { type:'action', name:'quickSettings' }]
    await send([])
    expect(request.mock.calls[0].slice(0, 4)).toEqual([link + '/input','GET',undefined,1500])
    expect(read(1, 0)).toEqual([])
    await send(events)
    expect(read(2, 1)).toEqual(events)
    vi.advanceTimersByTime(700)
    await send([])
    expect(read(3, 2)).toEqual([])
    vi.advanceTimersByTime(1000)
    await send(events)
    expect(request.mock.calls[4][1]).toBe('GET')
    expect(read(5, 4)).toEqual(events)
    stopRemoteInput(session, peer)
    expect(read(6, 5)).toEqual([{type:'reset'}])
    await send([{type:'reset'}])
    await expect(send(events)).rejects.toBeTruthy()
    expect(request).toHaveBeenCalledTimes(7)
  } finally { vi.useRealTimers() }
})

it('validates the exact event schema and encrypted size before sending', async () => {
  const { send, request } = remote()
  await send([])
  for (const events of [
    [{type:'move',dx:1.2,dy:0}], [{type:'scroll',dx:0,dy:101}], [{type:'point',x:1,y:65536}],
    [{type:'button',button:5,down:true}], [{type:'key',code:'Enter',down:true,mods:16}],
    [{type:'key',code:'Ctrl+V',down:true}], [{type:'action',name:'unknown'}],
    [{type:'reset',text:'unexpected'}], [{type:'text',text:'\u0000'}], [{type:'text',text:'测'.repeat(342)}],
    Array(65).fill({type:'reset'}), Array(16).fill({type:'text',text:'a'.repeat(1024)})
  ]) await expect(send(events)).rejects.toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('never replays input after a rejected grant, malformed reply, lost acknowledgement or reused challenge', async () => {
  for (const bad of [null, { status:403 }, { status:409 }, { status:200,body:new Uint8Array(15) },
    {status:200,body:new Uint8Array(16).fill(129)}]) {
    const { send, request } = remote()
    await send([])
    if (bad) request.mockResolvedValueOnce(bad)
    else request.mockRejectedValueOnce(new Error('timeout'))
    const events = [{type:'text', text:'private'}]
    await expect(send(events)).rejects.toBeTruthy()
    await expect(send(events)).rejects.toBeTruthy()
    expect(request).toHaveBeenCalledTimes(3)
  }
})

it('requires a live foreground pairing and drops pending challenges on stop or replacement', async () => {
  const { send, session, peer, request, grants } = remote()
  vi.stubGlobal('document', { hidden: true })
  try { await expect(send([])).rejects.toBeTruthy() } finally { vi.unstubAllGlobals() }
  peer.missed = 1
  await expect(send([])).rejects.toBeTruthy()
  peer.missed = 0
  expect(request).not.toHaveBeenCalled()
  for (const stop of [() => stopRemoteInput(session, peer), () => session.peers.set(link, { ...peer })]) {
    let complete
    request.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    const probe = send([])
    await expect(send([])).rejects.toBeTruthy()
    stop()
    complete({status:200,body:grants[0]})
    await expect(probe).rejects.toBeTruthy()
    expect(request.mock.calls.at(-1)[4].aborted).toBe(true)
  }
  expect(request.mock.calls.map(call => call[1])).toEqual(['GET','GET'])
})
