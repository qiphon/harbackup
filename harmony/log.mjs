import labels from '../src/diagnosticEvents.json' with {type:'json'}

const key = 'harmony.diagnostics.v1'
const lookup = (group, id) => typeof id === 'string' && Object.hasOwn(group,id) ? group[id] : undefined
function rows(storage) {
  const value = JSON.parse(storage.getItem(key) || '[]')
  return Array.isArray(value) ? value : []
}

// Rebuild each line from the shared vocabulary. Never store raw command arguments.
export function writeLog(storage,{event,state,details={}}) {
  try {
    const title = lookup(labels.commands,event) || lookup(labels.events,event) || lookup(labels.monitors,event)
    const result = lookup(labels.states,state)
    if (!title || !result) return
    const subject = event==='browser_cleanup' ? lookup(labels.browserCleanup,details.subject) : undefined
    const parts = [Date.now(),title,subject,result,lookup(labels.steps,details.step),lookup(labels.reasons,details.reason)]
    for (const field of ['trace','elapsedMs','line','column']) {
      const n=details[field]
      if (Number.isInteger(n) && n>=0 && n<=0xffffffff) parts.push(field+'='+n)
    }
    const history = rows(storage).slice(-999)
    history.push(parts.filter(Boolean).join(' '))
    while (history.length) {
      try { storage.setItem(key, JSON.stringify(history)); break }
      catch { history.splice(0,Math.ceil(history.length/2)) }
    }
  } catch { /* Logging must not interrupt transfers. */ }
}
export function clearLog(storage) {
  storage.removeItem(key)
}
export function readLog(storage,offset=0) {
  const history=rows(storage)
  const end=Math.max(0,history.length-offset)
  return [history.slice(Math.max(0,end-100),end).join('\n'),end>100?offset+100:null]
}
