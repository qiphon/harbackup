// Exercise the actual single-file payload used by ArkWeb, including Vite aliases.
// Keep external URLs disconnected, with only the app's native bridge simulated.
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { createContext, SourceTextModule } from 'node:vm'
import { JSDOM } from 'jsdom'

const html=readFileSync('harmony/entry/src/main/resources/rawfile/index.html','utf8')
const dom=new JSDOM(html,{url:'https://harbackup.invalid/index.html',runScripts:'outside-only',pretendToBeVisual:true})
const {window}=dom
const errors=[]
const native=[]
window.addEventListener('error',e=>errors.push(e.message))
window.matchMedia=()=>({ matches:false, addEventListener(){}, removeEventListener(){} })
window.HTMLElement.prototype.scrollIntoView=()=>{}
Object.assign(window,{TextEncoder,TextDecoder,ResizeObserver:class {observe(){} disconnect(){} unobserve(){}}})
window.AutoBackup={call(id,action,json){
  native.push(action)
  let result=true
  if(action==='credentials') result=JSON.stringify({access_token:'offline'})
  if(action==='updateVersion') result={version:'1.0.0',number:1}
  if(action==='updateQuery') result={status:404,body:''}
  if(action==='lan') result=[]
  if(action==='downloads') result=[{id:'sample',name:'sample.zip',status:'downloading',received:42,total:100}]
  if(action==='request') result=JSON.stringify({list:[]})
  queueMicrotask(()=>window.completeNative(id,true,result))
}}
const tick=()=>new Promise(r=>setTimeout(r,60))
try {
  const scripts=window.document.querySelectorAll('script')
  assert.equal(scripts.length,1)
  const code=new SourceTextModule(scripts[0].textContent,{
    context:dom.getInternalVMContext(),initializeImportMeta(meta){meta.url=window.location.href}
  })
  await code.link(()=>{throw Error('the app bundle may not depend on remote modules')})
  await code.evaluate()
  await tick()
  const doc=window.document
  function has(selector) { assert.ok(doc.querySelector(selector),'missing '+selector) }
  const tabs=[...doc.querySelectorAll('.app-navigation button')]
  assert.equal(tabs.length,5)
  assert.equal(tabs[0].textContent.trim(),'文件备份')
  assert.ok(native.includes('credentials'))
  has('[data-panel="targets"]')
  const permissions=doc.querySelector('[data-panel="permissions"]')
  permissions.querySelector('button').click()
  await tick()
  const automatic=doc.querySelector('[data-panel="automatic"]')
  for (const [label,value] of [['管理相册','media'],['管理文件夹','tree']]) {
    const link=[...permissions.querySelectorAll('button')].find(button=>button.textContent===label)
    link.click()
    await tick()
    assert.equal(automatic.querySelector('button').getAttribute('aria-expanded'),'true')
    assert.equal(doc.activeElement,automatic.querySelector('input[value="'+value+'"]'))
  }
  assert.ok(!native.includes('autoFolder') && !native.includes('autoMedia'))
  const transferButton=doc.querySelector('[data-panel="transfers"] button')
  transferButton.focus()
  assert.equal(doc.activeElement,transferButton)
  transferButton.click()
  await tick()
  has('[data-panel="transfers"] progress')
  assert.equal(transferButton.getAttribute('aria-expanded'),'true')
  transferButton.click()
  tabs[2].click()
  await tick()
  has('[data-panel="lan-settings"]')
  has('[data-panel="lan-receive"]')
  has('[data-panel="lan-history"]')
  const camera=doc.querySelector('[data-panel="lan-camera"]')
  camera.querySelector('button').click()
  await tick()
  has('[data-panel="lan-camera"] input[type="password"]')
  assert.ok(!native.includes('camera'),'opening the panel must not discover or connect to devices')
  camera.querySelector('button').click()
  await tick()
  assert.ok(!camera.querySelector('input[type="password"]'))
  tabs[3].click()
  await tick()
  has('[data-panel="torrents"]')
  has('[data-panel="downloads"]')
  tabs[4].click()
  await tick()
  has('[data-panel="updates"]')
  assert.deepEqual(errors,[])
  console.log('ArkWeb offline payload mounted with cloud targets, LAN, BT, downloads and updates')
} finally {window.close()}

// Exercise the exact module shipped with BackupExtension in a fresh runtime
// without DOM, storage, Node helpers or a foreground controller.
const job = new SourceTextModule(readFileSync('harmony/entry/src/main/ets/pages/BackgroundJob.js','utf8'),
  {context:createContext({})})
await job.link(()=>{throw Error('scheduled backups must run without external imports')})
await job.evaluate()
const sent=[], queue=new Map(), hash='a'.repeat(32)
const summary=await job.namespace.runScheduledBackup(
  JSON.stringify({folder:'测试/相册',libraryId:'private',mode:'both'}),false,async(action,payload)=>{
    const a=JSON.parse(payload)
    switch(action) {
      case 'credentials': return JSON.stringify({access_token:'offline'})
      case 'restoreLibrary': return 'both'
      case 'wifi': case 'workActive': case 'workEnter': case 'workLeave': case 'workProgress': return true
      case 'scanFolder': return [{name:'样本.mp4',index:-1,key:'c'.repeat(64)}]
      case 'hash': return {size:3,hashes:[hash],digest:'b'.repeat(64)}
      case 'uploadCheckpoint': return ''
      case 'backupQueue':
        if (a.text===undefined) return queue.get(a.id) || ''
        if (a.text) queue.set(a.id,a.text)
        else queue.delete(a.id)
        return ''
      case 'request': {
        const method=new URL(a.url).searchParams.get('method')
        sent.push(method)
        if (method==='list') return '{"list":[]}'
        if (method==='precreate') return '{"uploadid":"id","block_list":[0]}'
        if (method==='upload') return JSON.stringify({md5:a.checksum})
        if (method==='create') return '{"errno":0,"size":3}'
      }
    }
    throw Error('Unexpected background action '+action)
  })
assert.deepEqual(sent,['list','precreate','upload','create'])
assert.ok(summary.lastUpload && summary.lastCheck)
assert.equal(summary.pending,0)
assert.equal(queue.size,0)
console.log('Verified scheduled album scan and multipart upload without ArkWeb (simulated storage and network)')
