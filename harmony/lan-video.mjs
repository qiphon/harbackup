import {base64} from './lan-http.mjs'

// Only the local ArkWeb page receives these requests. Keep the peer and its
// session credentials here. The player only receives a short-lived media URL.
let current
export async function openLanVideo(native, name, size, read) {
  if (!Number.isSafeInteger(size) || size <= 0) throw '共享视频大小无效'
  const player = {native, size, read}
  current = player
  const ticket = await native('lanMediaOpen', {name, size})
  if (player !== current || !ticket) {
    if (ticket) await native('lanMediaClose', {id:ticket})
    throw '共享视频无法播放'
  }
  player.ticket = ticket
  return ticket
}

export async function closeLanVideo(ticket) {
  const player = current
  if (!ticket || player?.ticket !== ticket) return
  current = undefined
  await player.native('lanMediaClose', {id:ticket}).catch(()=>{})
}

globalThis.harmonyReadVideo = async (id, part, offset) => {
  const player = current
  const block = 1024 * 1024
  if (!id || id !== player?.ticket || !Number.isSafeInteger(offset) ||
      offset < 0 || offset % block || offset >= player.size) return
  let text = ''
  try {
    const bytes = await player.read(offset)
    if (bytes?.length === Math.min(block, player.size-offset)) text = base64(bytes)
  } catch { /* A missing or revoked item terminates the range. */ }
  if (current === player) await player.native('lanMediaReply', {id, part, text}).catch(()=>{})
}
