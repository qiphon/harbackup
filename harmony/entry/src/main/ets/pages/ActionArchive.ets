import { webview } from '@kit.ArkWeb';
import { fileIo as fs, hash } from '@kit.CoreFileKit';
import { rcp } from '@kit.RemoteCommunicationKit';

const RUN = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:[/?#]|$)/;
const DIRECT = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/artifacts\/[1-9]\d*$/;
const PUBLIC = /^https:\/\/nightly\.link\/([\w.-]+\/[\w.-]+)\/actions\/artifacts\/[1-9]\d*\.zip$/;
const CDN = /^https:\/\/(?:[a-z0-9-]+\.blob\.core\.windows\.net|(?:release-assets|objects)\.githubusercontent\.com)\/[^\s\\]+$/i;

export interface Archive {
  url: string;
  digest: string;
  name: string;
}

// Only accept links from the matching GitHub Actions run. The shared page
// script adds the public mirror only for signed-out public repositories.
export function archiveLink(page: string, address: string): Archive | undefined {
  const run = RUN.exec(page);
  const marker = /#ab-sha256=([a-f0-9]{64})&name=([^#]+)$/i.exec(address);
  if (!run || !marker) return undefined;
  const url = address.slice(0, marker.index);
  const direct = DIRECT.exec(url);
  const mirror = PUBLIC.exec(url);
  if (direct ? direct[1] !== run[1] || direct[2] !== run[2] : mirror?.[1] !== run[1]) return undefined;
  const name = decodeURIComponent(marker[2]);
  if (!/^[^\\/:*?"<>|\x00-\x1f\x7f]{1,176}\.zip$/i.test(name)) throw new Error('name');
  return {url, name, digest: marker[1].toLowerCase()};
}

export class ArchiveDownload {
  private session: rcp.Session = rcp.createSession();
  private cancelled: boolean = false;

  cancel(): void {
    this.cancelled = true;
    this.session.cancel();
  }

  async receive(archive: Archive, path: string, progress: (count: number, total: number | null) => void): Promise<void> {
    try {
      const file = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
      try {
        await this.fetch(archive.url, file.fd, progress);
        const header = new ArrayBuffer(4);
        if (await fs.read(file.fd, header, {offset:0}) !== 4) throw new Error('zip');
        const signature = new DataView(header).getUint32(0);
        if (signature !== 0x504b0304 && signature !== 0x504b0506) throw new Error('zip');
      } finally { await fs.close(file); }
      if ((await hash.hash(path, 'sha256')).toLowerCase() !== archive.digest || this.cancelled) {
        throw new Error('digest');
      }
    } finally { this.session.close(); }
  }

  private async fetch(url: string, fd: number, progress: (count: number, total: number | null) => void): Promise<void> {
    for (let hop = 0; hop < 5; hop++) {
      if (this.cancelled || (hop ? !CDN.test(url) : !(PUBLIC.test(url) || DIRECT.test(url)))) throw new Error('url');
      const headers: rcp.RequestHeaders = { 'accept-encoding': 'identity' };
      // Never send GitHub authentication to mirrors or signed CDN redirects.
      if (hop === 0 && DIRECT.test(url)) {
        const cookie = webview.WebCookieManager.fetchCookieSync(url, true);
        if (cookie) headers.cookie = cookie;
      }
      const request = new rcp.Request(url, 'GET', headers);
      let incoming: rcp.ResponseHeaders = {};
      request.configuration = {
        transfer: { autoRedirect: false, timeout: { connectMs: 15000, transferMs: 300000 } },
        tracing: { httpEventsHandler: { onHeaderReceive: (h: rcp.ResponseHeaders) => { incoming = h; } } }
      };
      let count = 0;
      let failed = false;
      request.destination = async (bytes: ArrayBuffer): Promise<void> => {
        if (incoming.location || this.cancelled || failed) return;
        try {
          if (count + bytes.byteLength > 2147483648 || await fs.write(fd, bytes, {offset:count}) !== bytes.byteLength) {
            throw new Error('size');
          }
          count += bytes.byteLength;
          const total = Number(incoming['content-length']);
          progress(count, Number.isSafeInteger(total) && total > 0 ? total : null);
        } catch {
          failed = true;
          this.session.cancel();
        }
      };
      const result = await this.session.fetch(request);
      if (this.cancelled || failed) throw new Error('download');
      if (result.statusCode === 200 && count >= 4) return;
      if (![301,302,303,307,308].includes(result.statusCode) || count) throw new Error('status');
      url = result.headers.location ?? '';
    }
    throw new Error('redirect');
  }
}
