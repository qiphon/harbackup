// Prepended to the packaged liberika module worker. ArkWeb may only intercept
// subresource requests made by the page. Forward *ranges*, never URLs, there.
(() => {
  const localFetch = self.fetch.bind(self)
  self.fetch = async (input, options) => {
    const url = String(input)
    if (url.startsWith('blob:')) return localFetch(input, options)
    if (!url.startsWith('https://harbackup.invalid/media/')) throw Error('Unexpected media source')
    const {signal, headers} = options
    if (signal.aborted) throw Error('Cancelled')
    const {port1,port2} = new MessageChannel()
    return new Promise((resolve, reject) => {
      const cancel = () => {
        port1.close()
        reject(Error('Cancelled media range'))
      }
      signal.addEventListener('abort', cancel, {once:true})
      port1.onmessage = ({data}) => {
        signal.removeEventListener('abort', cancel)
        port1.close()
        if (!data) return reject(Error('Media range unavailable'))
        resolve(new Response(data.buffer, {status:206, headers:{'Content-Range':data.range}}))
      }
      self.postMessage({type:'decoder-range', range:headers.Range}, [port2])
    })
  }
})()
