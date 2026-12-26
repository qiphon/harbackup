import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
const output = 'harmony/entry/src/main/resources/rawfile'
mkdirSync(output, { recursive:true })
let html = readFileSync('dist/index.html','utf8')
for (const tag of ['script','link']) {
  const pattern = tag === 'script' ? /<script [^>]*src="\.\/([^"]+)"[^>]*><\/script>/ : /<link [^>]*href="\.\/([^"]+)"[^>]*>/
  const [, path] = html.match(pattern)
  const source = readFileSync('dist/'+path,'utf8')
  html = html.replace(pattern, () => tag === 'script'
    ? '<script type="module">'+source.replace(/<\/script/gi,'<\\/script')+'</script>'
    : '<style>'+source+'</style>')
}
html = html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; media-src blob: https:; frame-src 'none'; base-uri 'none'; form-action 'none'">`)
writeFileSync(output+'/index.html',html)
for (const name of ['desktop-viewport.js', 'browser-video.js', 'github-artifacts.js']) {
  writeFileSync(output+'/'+name,readFileSync('src-tauri/src/'+name))
}
