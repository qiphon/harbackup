import { it, expect, vi } from 'vitest'
import { createDecipheriv, createHmac } from 'node:crypto'
import { cancelInput, sendInput } from '../harmony/lan-input.mjs'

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
