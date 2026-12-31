import { cpSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
const output = 'harmony/entry/src/main/resources/rawfile'
mkdirSync(output + '/decoder', { recursive:true })

// A resource:// page cannot resolve Vite's relative module worker URL. Embed
// its code, but keep the large decoder binaries out of startup memory.
const assets = readdirSync('dist/assets')
function find(prefix, suffix) {
  const files = assets.filter(name => name.startsWith(prefix+'-') && name.endsWith(suffix))
  if (files.length !== 1) throw Error('Expected one decoder asset for ' + prefix)
  return files[0]
}
let worker = readFileSync('dist/assets/'+find('worker','.js'),'utf8')
for (const [prefix,target] of [['erika_core_bg','core'],['media','media']]) {
  const file = find(prefix,'.wasm')
  if (worker.split(file).length !== 2) throw Error('Unexpected decoder reference to '+file)
  worker = worker.replace(file, '__HAR_' + target.toUpperCase() + '_WASM__')
  cpSync('dist/assets/'+file, output+'/decoder/'+target+'.wasm')
}
cpSync('dist/licenses', output+'/licenses', { recursive:true })
let html = readFileSync('dist/index.html','utf8')
for (const tag of ['script','link']) {
  const pattern = tag === 'script' ? /<script [^>]*src="\.\/([^"]+)"[^>]*><\/script>/ : /<link [^>]*href="\.\/([^"]+)"[^>]*>/
  const [, path] = html.match(pattern)
  const source = readFileSync('dist/'+path,'utf8')
  const module = 'Object.defineProperty(globalThis,"harDecoder",{value:'+JSON.stringify(worker)+'});\n'+source
  html = html.replace(pattern, () => tag === 'script'
    ? '<script type="module">'+module.replace(/<\/script/gi,'<\\/script')+'</script>'
    : '<style>'+source+'</style>')
}
html = html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src blob:; connect-src https://harbackup.invalid blob:; style-src 'unsafe-inline'; img-src data: blob: https:; media-src blob: https:; frame-src 'none'; base-uri 'none'; form-action 'none'">`)
writeFileSync(output+'/index.html',html)
for (const name of ['desktop-viewport.js', 'browser-video.js', 'github-artifacts.js']) {
  writeFileSync(output+'/'+name,readFileSync('src-tauri/src/'+name))
}
