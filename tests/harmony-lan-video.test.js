import {it, expect, vi} from 'vitest'
import {openLanVideo,closeLanVideo} from '../harmony/lan-video.mjs'

it('answers only aligned, in-bounds reads on the active local ticket, drops late replies',async()=>{
  const ticket='https://harbackup.invalid/media/test'
  const native=vi.fn(async()=>ticket)
  const pending=Promise.withResolvers()
  const read=vi.fn().mockResolvedValueOnce(Uint8Array.of(1,2)).mockReturnValueOnce(pending.promise)
  const block=1024*1024
  expect(await openLanVideo(native,'movie.mp4',block+2,read)).toBe(ticket)
  const request=globalThis.harmonyReadVideo
  await request(ticket,1,4)
  await request(ticket,2,block*2)
  await request(ticket+'!',3,0)
  expect(read).not.toHaveBeenCalled()
  await request(ticket,4,block)
  expect(native).toHaveBeenLastCalledWith('lanMediaReply',{id:ticket,part:4,text:'AQI='})
  const outstanding=request(ticket,5,0)
  await closeLanVideo(ticket)
  pending.resolve(new Uint8Array(block))
  await outstanding
  expect(native).toHaveBeenCalledTimes(3)
  expect(native).toHaveBeenLastCalledWith('lanMediaClose',{id:ticket})
})
