import { it,expect,vi } from 'vitest'
import { webConversation } from '../harmony/lan-web.mjs'

it('publishes only completed app files, limits the feed and revokes active downloads',async()=>{
  const call=vi.fn(async()=>true)
  const web=webConversation(call,()=>true)
  const begin=bytes=>web.command('lan_web_begin',{name:'照片.jpg',bytes})
  const id=begin(4)
  const download=()=>web.route('/downloads/'+id,'GET')
  await web.command('lan_web_append',{id,offset:0,data:'YWJj'})
  expect(download).toThrow()
  expect(web.command('lan_web_messages',{after:0}).messages).toEqual([])
  await web.command('lan_web_append',{id,offset:3,data:'ZA=='})
  const {file,attachment}=download()
  expect(file).toMatchObject({id,temporary:true,bytes:4})
  expect(attachment).toBe('照片.jpg')
  expect(file.active()).toBe(true)
  for(let i=0;i<100;i++) web.command('lan_web_send',{kind:'chat',text:'测试'})
  expect(file.active()).toBe(false)
  expect(download).toThrow()
  expect(call).toHaveBeenCalledWith('discard',{id})
  const empty=begin(0)
  await web.command('lan_web_append',{id:empty,offset:0,data:''})
  const feed=web.command('lan_web_messages',{after:0}).messages
  expect(feed).toHaveLength(100)
  expect(feed.at(-1)).toMatchObject({bytes:0,from:'app',kind:'file',seq:102})
  const partial=begin(8)
  web.close()
  for(const task of [empty,partial]) expect(call).toHaveBeenCalledWith('discard',{id:task})
})

it('rejects invalid input, stale appends and uploads that race a closed share',async()=>{
  const write=Promise.withResolvers()
  const call=vi.fn(async action=>action==='write'?write.promise:true)
  let live=true
  const web=webConversation(call,()=>live)
  const id=web.command('lan_web_begin',{name:'file',bytes:3})
  expect(()=>web.command('lan_web_send',{kind:'file',text:'pretend'})).toThrow()
  expect(()=>web.command('lan_web_send',{kind:'chat',text:'大'.repeat(22000)})).toThrow()
  await expect(web.command('lan_web_append',{id:'stale',offset:0,data:'YWJj'})).rejects.toBeTruthy()
  const task=web.command('lan_web_append',{id,offset:0,data:'YWJj'})
  live=false
  write.resolve()
  await expect(task).rejects.toBeTruthy()
  expect(call).toHaveBeenCalledWith('discard',{id})
})
