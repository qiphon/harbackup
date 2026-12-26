import { browserAddress, editLocalBookmarks } from '../src/bookmarkStore.ts'

// Called synchronously by the native browser menu in the packaged ArkWeb only.
// The external page never receives a proxy, bookmark list, or callback.
export function browserTools(action, value = '', title = '', category = '') {
  if (action === 'navigate') return JSON.stringify({url:browserAddress(value)})
  if (action === 'list') return JSON.stringify({items:editLocalBookmarks()})
  if (!['add','rename','remove'].includes(action) || !/^https?:\/\//i.test(value)) throw Error()
  const url = browserAddress(value)
  const items = editLocalBookmarks(action, value, title.trim().slice(0,120) || new URL(url).host, [], category)
  window.dispatchEvent(new Event('harmony-bookmarks-changed'))
  return JSON.stringify({items})
}

export async function bookmarkTitle(native, address) {
  const url = browserAddress(address)
  try {
    const head = await native('bookmarkTitle', {url})
    const title = head.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1]
    // Treat the response as text. Parsing it as a document could load third-party resources.
    return title?.trim().replace(/\s+/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
      .replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&').slice(0,120) || ''
  } catch { return '' }
}
