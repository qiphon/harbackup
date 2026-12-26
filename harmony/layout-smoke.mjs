// Run the packaged UI in a 320px frame with an isolated Chrome profile.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { strict as assert } from 'node:assert'

const page=readFileSync('harmony/entry/src/main/resources/rawfile/index.html','utf8')
function offline() {
  localStorage.setItem('autobackup.panel.transfers','open')
  localStorage.setItem('autobackup.panel.permissions','open')
  window.AutoBackup={call(id,action){
    let value=true
    if (action==='credentials') value=JSON.stringify({access_token:'fixture'})
    if (action==='request') value='{"list":[]}'
    if (action==='lan') value=[]
    if (action==='downloads') value=[{id:'1',name:'long'.repeat(50)+'.zip',status:'downloading',received:50,total:100}]
    if (action==='updateVersion') value={version:'1.0.0',number:1}
    if (action==='updateQuery') value={status:404,body:''}
    queueMicrotask(()=>window.completeNative(id,true,value))
  }}
  window.addEventListener('load',()=>setTimeout(async()=>{
    const panel=document.querySelector('[data-panel="transfers"]')
    const button=panel.querySelector('button')
    button.focus()
    const job=panel.querySelector('li')
    const dark=getComputedStyle(document.documentElement).colorScheme==='dark'
    const permissions=document.querySelector('[data-panel="permissions"]')
    const fits=el=>el.clientWidth>0 && el.clientWidth<=320 && el.scrollWidth<=el.clientWidth+1
    if (innerWidth!==320 || button!==document.activeElement || !job?.querySelector('progress') ||
        ![job,panel,permissions].every(fits)) return
    for(const [label,value] of [['管理相册','media'],['管理文件夹','tree']]) {
      const control=[...permissions.querySelectorAll('button')].find(el=>el.textContent===label)
      control.click()
      await new Promise(resolve=>setTimeout(resolve,20))
      if (document.activeElement!==document.querySelector('[data-panel="automatic"] input[value="'+value+'"]')) return
    }
    parent.postMessage(dark?'dark':'light','*')
  },700))
}
const dir=mkdtempSync(join(tmpdir(),'harbackup-ui-'))
try {
  writeFileSync(join(dir,'app.html'),page.replace('</head>','<script>('+offline.toString()+')()</script></head>'))
  const entry=join(dir,'frame.html')
  writeFileSync(entry,'<title>pending</title><script>onmessage=e=>document.title=e.data</script><iframe width="320" height="800" src="app.html"></iframe>')
  for (const mode of ['light','dark']) {
    const flags=['--headless','--no-first-run','--disable-gpu','--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND','--user-data-dir='+join(dir,mode),
      '--virtual-time-budget=2500','--dump-dom']
    if(mode==='dark') flags.push('--force-dark-mode')
    const html=execFileSync(process.env.CHROME || 'google-chrome',[...flags,pathToFileURL(entry).href],
      {encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']})
    assert.ok(html.includes('<title>'+mode+'</title>'),'320px layout, focus or theme check failed in '+mode)
    console.log('Verified 320px transfer center, permissions and focus in '+mode+' mode')
  }
} finally {rmSync(dir,{recursive:true,force:true})}
