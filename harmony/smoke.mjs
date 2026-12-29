// Exercise the actual single-file payload used by ArkWeb, including Vite aliases.
// Keep external URLs disconnected, with only the app's native bridge simulated.
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { SourceTextModule } from 'node:vm'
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
