// Foreground sender only. Receiving always requires an explicit desktop grant.
// Match src-tauri/src/pointer.rs, including its independent session key and
// one-use receiver challenge. Never retry a packet, even on a lost response.
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { encode, decode } from './lan-http.mjs'
import { sealFrame } from './lan-pair.mjs'

const sessions = new WeakMap()
const challenge = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const named = /^(Enter|Tab|Delete|Backspace|Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|F([1-9]|1[0-2]))$/
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max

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
  const valid = () => peer && session.enabled && session.alive &&
    session.peers.get(args.link) === peer && !globalThis.document?.hidden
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
