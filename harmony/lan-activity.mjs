// Only data transfers that begin in the foreground may ask the system to
// continue. The listener, discovery, control messages and idle peers never do.
export function transferActivity(background){
  const active=new Map()
  let closed=false
  function begin(id){
    if(!background||closed||globalThis.document?.hidden||active.has(id)) return
    // The transfer can finish before the system answers. Do not block socket
    // events on the request, and return exactly the grants we received.
    active.set(id,background.acquire().catch(()=>false))
  }
  async function end(id){
    const grant=active.get(id)
    if(!grant) return
    active.delete(id)
    if(await grant) await background.release().catch(()=>{})
  }
  function stop(){
    closed=true
    return Promise.all([...active.keys()].map(end))
  }
  return {begin,end,stop}
}
