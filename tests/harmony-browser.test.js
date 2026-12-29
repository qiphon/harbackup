// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, enableAutoUnmount } from '@vue/test-utils'
import ts from 'typescript'
import Browser from '../src/BrowserTab.vue'
import { updateBookmarks } from '../src/bookmarks'
import { browserTools } from '../harmony/browser.mjs'
import { createCommands } from '../harmony/commands.mjs'

vi.mock('@tauri-apps/api/core', () => ({invoke:vi.fn(async key => key==='browser_bookmarks' ? null : [])}))
enableAutoUnmount(afterEach)
afterEach(()=>localStorage.clear())

const path = 'harmony/entry/src/main/ets/pages/'
const { outputText } = ts.transpileModule(readFileSync(path+'BrowserTools.ets','utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
})
function tools(session={}) {
  const exports={}
  const modules={
    '@kit.RemoteCommunicationKit': {rcp:{createSession:()=>session,Request:class {
      constructor(url,method,headers){ Object.assign(this,{url,method,headers}) }
    }}},
    '@kit.ArkTS': {buffer:Buffer}
  }
  runInNewContext(outputText,{exports,require:name=>modules[name]})
  return exports
}

it('normalizes bare addresses consistently in both menus and forwards desktop layout only on request',async()=>{
  const native=vi.fn(async()=>true)
  const invoke=createCommands(native)
  const {menuRequest}=tools()
  const local={runJavaScript:async code=>runInNewContext(code,{harmonyBrowserTools:browserTools})}
  for(const input of ['example.org', 'https://example.org/', ' example.org ']) {
    expect(await menuRequest(local,'navigate',input)).toEqual({url:'https://example.org/'})
    await invoke('open_browser',{address:input})
    expect(native).toHaveBeenLastCalledWith('open',{url:'https://example.org/',userAgent:''})
  }
  await invoke('open_browser',{address:'example.org',desktopMode:true,userAgent:'Desktop/1'})
  expect(native).toHaveBeenLastCalledWith('open',{url:'https://example.org/',userAgent:'Desktop/1',desktop:true})
  for(const address of ['javascript:alert(1)','file:///etc','ftp://host','https://user:secret@host','http://localhost:1420','ipc.localhost','https://bad host']) {
    await expect(invoke('open_browser',{address})).rejects.toBeTruthy()
    await expect(menuRequest(local,'navigate',address)).rejects.toBeTruthy()
  }
  await expect(invoke('open_browser',{address:'example.org',userAgent:'x'.repeat(513)})).rejects.toBeTruthy()
  expect(native).toHaveBeenCalledTimes(4)
})

it('shares categorized bookmarks with the local Vue list, even with untrusted titles',async()=>{
  const {menuRequest}=tools()
  const app={harmonyBrowserTools:browserTools}
  const local={runJavaScript:async code=>JSON.stringify(runInNewContext(code,app))}
  const url='https://example.org/page'
  const title='"); globalThis.injection = true; //'
  const view=mount(Browser)
  await flushPromises()
  await menuRequest(local,'add',url,title,' 文档 ')
  await flushPromises()
  expect(view.get('.visit').text()).toContain(title)
  expect(app.injection).toBeUndefined()
  expect(await updateBookmarks()).toEqual([{url,title,category:'文档'}])
  await updateBookmarks('rename',url,'重命名',[],'常用')
  expect((await menuRequest(local,'list')).items).toEqual([{url,title:'重命名',category:'常用'}])
  await menuRequest(local,'rename',url,'新标题','')
  await flushPromises()
  expect(view.get('.visit').text()).toBe('新标题example.org')
  await expect(menuRequest(local,'add','javascript:alert(1)','无效')).rejects.toBeTruthy()
  await menuRequest(local,'remove',url)
  await flushPromises()
  expect(view.find('.visit').exists()).toBe(false)
  expect(await updateBookmarks()).toEqual([])
})

it('loads manual bookmark titles without browser credentials or redirects, bounding response bytes',async()=>{
  let body='<TITLE lang="zh">  文档  &amp; 资料 </TITLE>'
  const session={cancel:vi.fn(),close:vi.fn(),fetch:vi.fn(async request=>{
    expect(request.configuration.transfer.autoRedirect).toBe(false)
    expect(request.headers).toEqual({range:'bytes=0-131071'})
    await request.destination(new TextEncoder().encode(body).buffer)
    return {statusCode:206}
  })}
  const {bookmarkHead}=tools(session)
  const invoke=createCommands((op,args)=>{
    expect(op).toBe('bookmarkTitle')
    return bookmarkHead(args.url)
  })
  const address='https://example.org/path'
  expect(await invoke('bookmark_title',{address})).toBe('文档 & 资料')
  body='<title>missing'
  expect(await invoke('bookmark_title',{address})).toBe('')
  body='x'.repeat(131073)
  expect(await invoke('bookmark_title',{address})).toBe('')
  expect(session.cancel).toHaveBeenCalledOnce()
  session.fetch.mockRejectedValueOnce(new Error('unavailable'))
  expect(await invoke('bookmark_title',{address})).toBe('')
  expect(session.close).toHaveBeenCalledTimes(4)
  await expect(invoke('bookmark_title',{address:'https://user:secret@example.org/'})).rejects.toBeTruthy()
  expect(session.fetch).toHaveBeenCalledTimes(4)
})

it('uses a readable floating button and exits full-screen before navigating back',async()=>{
  const {dotForeground,videoControl}=tools()
  expect(dotForeground('#ffffff')).toBe('#000000')
  expect(dotForeground('#105442')).toBe('#FFFFFF')
  let full=false
  const player={enter:vi.fn(()=>full=true),exit:vi.fn(()=>{const result=full; full=false; return result})}
  const browser={runJavaScript:async script=>String(runInNewContext(script,{window:{__autoBackupVideo:player}}))}
  expect(await videoControl(browser,false)).toBe(false)
  expect(await videoControl(browser,true)).toBe(true)
  expect(full).toBe(true)
  expect(await videoControl(browser,false)).toBe(true)
  expect(full).toBe(false)
  expect(player.enter).toHaveBeenCalledOnce()
  expect(await videoControl({runJavaScript:async()=>{throw Error()}},false)).toBe(false)
})
