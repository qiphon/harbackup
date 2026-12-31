// Foreground sender only. Both protocols require a receiver-side grant.
// Never retry an input packet, even on a lost response.
import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { concatBytes, equalBytes } from '@noble/ciphers/utils'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { encode, decode } from './lan-http.mjs'
import { sealFrame } from './lan-pair.mjs'

const sessions = new WeakMap()
const challenge = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const named = /^(Enter|Tab|Delete|Backspace|Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|F([1-9]|1[0-2]))$/
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max
const connected = (session, peer, link) => peer && session.enabled && session.alive &&
  !peer.missed && session.peers.get(link) === peer && peer.link === link

function packetFor(channel, packet) {
  const { x, y, buttons, wheel, horizontal = 0, stroke, gesture } = packet
  if (!integer(x, 0, 65535) || !integer(y, 0, 65535) || !integer(buttons, 0, 7) ||
      !integer(wheel, -8, 8) || !integer(horizontal, -8, 8) ||
      (channel === 'typing' && (!stroke || x || y || buttons || wheel || horizontal))) throw '输入数据无效'
  const output = { x, y, buttons, wheel, horizontal }
  if (gesture) {
    const { kind, phase, delta } = gesture
    if (channel === 'typing' || stroke || kind !== 'zoom' || !['begin', 'change', 'end'].includes(phase) ||
        !Number.isFinite(delta) || Math.abs(delta) > 1 || (phase !== 'change' && delta !== 0)) throw '手势无效'
    output.gesture = { kind, phase, delta }
    // The desktop may emulate zoom using shortcuts only with a keyboard grant.
    if (channel === 'keyboard') output.gesture_keys = true
  }
  if (stroke) {
    const { key, primary, ctrl, alt, shift, physical } = stroke
    if (channel === 'pointer' || typeof key !== 'string' ||
        (!named.test(key) && (Array.from(key).length !== 1 || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(key))) ||
        ![primary, ctrl, alt, shift, physical].every(flag => typeof flag === 'boolean')) throw '按键无效'
    output.stroke = { key, primary, ctrl, alt, shift, physical }
  }
  return output
}

export function cancelInput(peer) {
  const subscription = sessions.get(peer)
  if (subscription) {
    sessions.delete(peer)
    subscription.abort.abort()
    subscription.key.fill(0)
  }
}

export async function sendInput(session, peer, args) {
  const valid = () => connected(session, peer, args.link) && !globalThis.document?.hidden
  if (!valid() || (args.typing && !args.keyboard)) throw '设备已断开或不在前台'
  const channel = args.typing ? 'typing' : args.keyboard ? 'keyboard' : 'pointer'
  const probe = args.packet === null && args.challenge === ''
  if (probe) {
    cancelInput(peer)
    sessions.set(peer, {
      channel, key: hmac(sha256, peer.key, encode('AutoBackup/mouse/v1')),
      current: '', busy: false, abort: new AbortController()
    })
  }
  const state = sessions.get(peer)
  if (!state || state.busy || state.channel !== channel || state.current !== args.challenge ||
      (!probe && (!args.packet || !challenge.test(args.challenge)))) throw '请先在电脑上授权并重新连接'
  state.busy = true
  try {
    const body = probe ? new Uint8Array() :
      sealFrame(state, JSON.stringify([state.current, packetFor(channel, args.packet)]))
    const timeout = probe && channel !== 'typing' ? 2000 : 450
    const response = await session.transport.request(peer.link + '/' + channel, 'POST', body, timeout, state.abort.signal)
    if (!valid() || sessions.get(peer) !== state || response.status !== 200 || response.body.length !== 36) {
      throw Error('input grant')
    }
    const next = decode(response.body)
    if (!challenge.test(next) || next === state.current) throw Error('invalid response')
    state.current = next
    return next
  } catch {
    if (sessions.get(peer) === state) cancelInput(peer)
    throw channel === 'typing' ? '共享已停止，请在电脑上选择「仅允许键盘输入」后重试。' :
      channel === 'keyboard' ? '共享已停止，请在电脑上允许控制鼠标和键盘后重试。' :
      '共享已停止，请在电脑上允许控制鼠标后重试。'
  } finally { state.busy = false }
}

// crates/lan-transfer/src/sharing/input.rs. Each encrypted batch uses the
// destination link as part of the key derivation and a binary challenge as AAD.
const actions = new Set(['back', 'home', 'recents', 'notifications', 'quickSettings', 'prevApp',
  'spaceLeft', 'spaceRight', 'overview', 'appWindows', 'desktop', 'launcher'])
function validEvent(event) {
  if (!event || typeof event !== 'object') return false
  const only = (...fields) => Object.keys(event).every(key => key === 'type' || fields.includes(key))
  switch (event.type) {
    case 'move': case 'scroll': {
      const limit = event.type === 'move' ? 8192 : 100
      return only('dx','dy') && integer(event.dx, -limit, limit) && integer(event.dy, -limit, limit)
    }
    case 'point': return only('x','y') && integer(event.x, 0, 65535) && integer(event.y, 0, 65535)
    case 'button': return only('button','down') && integer(event.button, 0, 4) && typeof event.down === 'boolean'
    case 'key': return only('code','down','mods','swap') && typeof event.code === 'string' &&
      /^[a-zA-Z0-9]{1,32}$/.test(event.code) && typeof event.down === 'boolean' &&
      (event.mods == null || integer(event.mods, 0, 15)) && (event.swap === undefined || typeof event.swap === 'boolean')
    case 'text': return only('text') && typeof event.text === 'string' && event.text.length > 0 &&
      !/[\0\ud800-\udfff]/u.test(event.text) && encode(event.text).length <= 1024
    case 'action': return only('name') && actions.has(event.name)
    case 'reset': return only()
    default: return false
  }
}
function encryptBatch(key, challenge, plain) {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  return concatBytes(chacha20poly1305(key, nonce, challenge).encrypt(plain), nonce)
}

export async function sendRemoteInput(session, peer, { link, events }) {
  const active = () => connected(session, peer, link) && !globalThis.document?.hidden
  if (!active()) throw '设备已断开或不在前台'
  if (!Array.isArray(events) || events.length > 64 || !events.every(validEvent)) throw '无效的键鼠事件。'
  const plain = encode(JSON.stringify(events))
  if (plain.length + 28 > 16384) throw '键鼠数据过大。'
  let state = sessions.get(peer)
  if (!state) {
    // Only a user-initiated empty probe can start a new session. In
    // particular the component's final reset must never reopen a channel.
    if (events.length === 1 && events[0].type === 'reset') return
    if (events.length) throw '请先确认对方已允许临时遥控。'
    state = {
      channel: 'remote', abort: new AbortController(), busy: false,
      key: hmac(sha256, peer.key, encode('autobackup/input/v1/' + link))
    }
    sessions.set(peer, state)
  }
  if (state.channel !== 'remote' || state.busy) throw '请先停止当前控制。'
  state.busy = true
  async function exchange(method, body) {
    const reply = await session.transport.request(link + '/input', method, body, 1500, state.abort.signal)
    if (!active() || sessions.get(peer) !== state) throw '临时遥控已停止。'
    if (reply.status !== 200) throw '请确认对方已升级并允许本机控制键鼠。'
    if (!(reply.body instanceof Uint8Array) || reply.body.length !== 16) throw '键鼠响应无效。'
    return reply.body
  }
  try {
    const challenge = state.next && performance.now() - state.received < 1000 ? state.next : await exchange('GET')
    if (!active() || sessions.get(peer) !== state) throw '临时遥控已停止。'
    state.next = undefined
    const next = await exchange('PUT', encryptBatch(state.key, challenge, plain))
    if (equalBytes(next, challenge)) throw '键鼠响应无效。'
    state.next = next
    state.received = performance.now()
  } catch (error) {
    if (sessions.get(peer) === state) cancelInput(peer)
    throw typeof error === 'string' ? error : '键鼠连接中断，请重新连接。'
  } finally { state.busy = false }
}

// Drop queued input immediately. Release any held buttons/keys using only an
// outstanding challenge. If a packet is in flight the receiver has a watchdog.
export function stopRemoteInput(session, peer) {
  const state = sessions.get(peer)
  if (state?.channel !== 'remote') return
  try {
    if (!state.busy && state.next && performance.now() - state.received < 1000 &&
        connected(session, peer, peer.link)) {
      const body = encryptBatch(state.key, state.next, encode('[{"type":"reset"}]'))
      void session.transport.request(peer.link + '/input', 'PUT', body, 1500).catch(() => {})
    }
  } finally { cancelInput(peer) }
}
