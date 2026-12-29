import { rcp } from '@kit.RemoteCommunicationKit';
import { buffer } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';

// Only used for explicit manual additions. No cookies, redirects or page execution.
export async function bookmarkHead(url: string): Promise<string> {
  if (!/^https?:\/\/[^\s\\/@?#]+(?:[/?#][^\s\\]*)?$/.test(url) || url.length > 8192) return '';
  const session = rcp.createSession();
  try {
    const request = new rcp.Request(url, 'GET', { range: 'bytes=0-131071' });
    request.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 5000, transferMs: 5000 } } };
    const head = new Uint8Array(128 * 1024);
    let length = 0;
    request.destination = async (bytes: ArrayBuffer): Promise<void> => {
      if (length + bytes.byteLength > head.byteLength) {
        session.cancel();
        return;
      }
      head.set(new Uint8Array(bytes), length);
      length += bytes.byteLength;
    };
    const response = await session.fetch(request);
    if (response.statusCode !== 200 && response.statusCode !== 206) return '';
    return buffer.from(head.subarray(0, length)).toString('utf8');
  } finally { session.close(); }
}

export interface Bookmark {
  url: string;
  title: string;
  category?: string;
}
interface MenuReply {
  url?: string;
  items?: Bookmark[];
}

// The caller supplies the packaged app's controller. Never evaluate these
// commands in the external Browser Web, which must not learn other bookmarks.
export async function menuRequest(local: webview.WebviewController, action: string,
  value: string = '', title: string = '', category: string = ''): Promise<MenuReply> {
  const args = JSON.stringify([action, value, title, category]);
  const result = await local.runJavaScript('globalThis.harmonyBrowserTools(...' + args + ')');
  if (!result || result === 'null') throw new Error('menu');
  const json = result.startsWith('"') ? JSON.parse(result) as string : result;
  return JSON.parse(json) as MenuReply;
}

// Only fixed actions are evaluated in the private browser. No local data is sent.
export async function videoControl(browser: webview.WebviewController, toggle: boolean): Promise<boolean> {
  try {
    const script = toggle ?
      'Boolean(window.__autoBackupVideo?.exit() || window.__autoBackupVideo?.enter())' :
      'Boolean(window.__autoBackupVideo?.exit())';
    return await browser.runJavaScript(script) === 'true';
  } catch { return false; }
}

export function dotForeground(color: string): string {
  const rgb = Number.parseInt(color.slice(1), 16);
  return (rgb >> 16) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114 > 145000 ? '#000000' : '#FFFFFF';
}
