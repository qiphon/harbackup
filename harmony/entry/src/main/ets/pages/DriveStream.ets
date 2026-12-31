import { url, util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';

const MIB = 1024 * 1024;
const ORIGIN = 'https://harbackup.invalid/hls/';
const BAIDU = /^https:\/\/(?:[a-z0-9-]+\.)*(?:baidu|baidupcs)\.com\/[^\s\\#\x00-\x1f\x7f]+$/i;
const PCS = 'https://pcs.baidu.com/rest/2.0/pcs/file?';
const IDLE = 10 * 60 * 1000;

interface Resource {
  address: string;
  bytes: ArrayBuffer;
}
interface Playlist {
  index: ArrayBuffer;
  parts: string[];
}

function checked(base: string, link: string): string {
  if (!link || link.length > 16384 || /[\s\\#\x00-\x1f\x7f]/.test(link)) throw new Error('link');
  // PCS may return legacy HTTP links. Never issue a cleartext request.
  const address = url.URL.parseURL(link, base).href.replace(/^http:/i, 'https:');
  if (!BAIDU.test(address)) throw new Error('host');
  return address;
}

// Stream into a bounded buffer. Never forward an access token to an arbitrary
// redirect target or leave the default RCP redirect behaviour enabled.
async function receive(session: rcp.Session, address: string, limit: number, size: number = 0): Promise<Resource> {
  const headers: rcp.RequestHeaders = {
    'user-agent': 'pan.baidu.com', 'referer': 'https://pan.baidu.com/', 'accept-encoding': 'identity'
  };
  if (size > limit) headers.range = 'bytes=0-' + (limit - 1);
  const end = Date.now() + (size ? 25000 : 45000);
  for (let hop = 0; hop < 5; hop++) {
    const remaining = end - Date.now();
    if (!BAIDU.test(address) || remaining <= 0) throw new Error('address');
    const request = new rcp.Request(address, 'GET', headers);
    let incoming: rcp.ResponseHeaders = {};
    request.configuration = {
      transfer: { autoRedirect: false, timeout: { connectMs: Math.min(8000, remaining), transferMs: remaining } },
      tracing: { httpEventsHandler: { onHeaderReceive: (h: rcp.ResponseHeaders) => { incoming = h; } } }
    };
    let count = 0;
    let overflow = false;
    const chunks: ArrayBuffer[] = [];
    request.destination = (chunk: ArrayBuffer) => {
      if (incoming.location || overflow || !chunk.byteLength) return;
      if (chunk.byteLength > limit - count || chunks.length >= 32768) {
        overflow = true;
        session.cancel(request);
        return;
      }
      chunks.push(chunk.slice(0));
      count += chunk.byteLength;
    };
    const result = await session.fetch(request);
    if (overflow) throw new Error('length');
    if ([301,302,303,307,308].includes(result.statusCode)) {
      address = checked(address, result.headers.location ?? '');
      continue;
    }
    if (result.statusCode === 206 && size) {
      const range = 'bytes 0-' + (limit - 1) + '/' + size;
      if (result.headers['content-range'] !== range) throw new Error('range');
    } else if (result.statusCode !== 200) throw new Error('status');
    const expected = result.headers['content-length'];
    if (!count || (size && count !== limit) || (expected && Number(expected) !== count)) throw new Error('short');
    const bytes = new ArrayBuffer(count);
    const output = new Uint8Array(bytes);
    let offset = 0;
    for (const part of chunks) {
      output.set(new Uint8Array(part), offset);
      offset += part.byteLength;
    }
    return { address, bytes };
  }
  throw new Error('redirect');
}

// The shared decoder uses one extra byte to detect a truncated final character.
export async function driveText(address: string, size: number): Promise<string> {
  if (!Number.isSafeInteger(size) || size < 0 || !BAIDU.test(address)) throw new Error('text');
  if (!size) return '';
  const session = rcp.createSession();
  try {
    const file = await receive(session, address, Math.min(size, MIB + 1), size);
    return new util.Base64Helper().encodeToStringSync(new Uint8Array(file.bytes));
  } finally { session.close(); }
}

// Rebuild a VOD index from durations and numbered TS files. No titles,
// signed CDN URLs or remote URI-bearing tags reach the WebView.
function parsePlaylist(resource: Resource): Playlist {
  const decoder = util.TextDecoder.create('utf-8', { fatal: true });
  const lines = decoder.decodeToString(new Uint8Array(resource.bytes)).trim().split('\n');
  if (lines[0].trim() !== '#EXTM3U') throw new Error('index');
  const parts: string[] = [];
  const index: string[] = [];
  let seconds = 0;
  let longest = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXTINF:')) {
      const field = line.slice(8).split(',')[0];
      if (seconds || !/^\d+(\.\d+)?$/.test(field)) throw new Error('timing');
      seconds = Number(field);
      if (!(seconds > 0 && seconds <= 600)) throw new Error('duration');
    } else if (line === '#EXT-X-DISCONTINUITY') {
      index.push(line);
    } else if (/^#EXT-X-(KEY|MAP|BYTERANGE|STREAM-INF|SESSION-KEY|I-FRAME-STREAM-INF):/.test(line)) {
      throw new Error('unsupported');
    } else if (line && !line.startsWith('#')) {
      if (!seconds || parts.length >= 32768) throw new Error('parts');
      longest = Math.max(longest, seconds);
      index.push('#EXTINF:' + seconds + ',', parts.length + '.ts');
      parts.push(checked(resource.address, line));
      seconds = 0;
    }
  }
  if (seconds || !parts.length) throw new Error('playlist');
  const text = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:' + Math.ceil(longest) +
    '\n#EXT-X-PLAYLIST-TYPE:VOD\n' + index.join('\n') + '\n#EXT-X-ENDLIST\n';
  const data = new util.TextEncoder().encodeInto(text);
  const bytes = new ArrayBuffer(data.length);
  new Uint8Array(bytes).set(data);
  return { index: bytes, parts };
}

function respond(out: WebResourceResponse, code: number, mime: string,
  bytes: ArrayBuffer = new ArrayBuffer(0)): void {
  const headers: Header[] = [
    { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    { headerKey: 'Cache-Control', headerValue: 'no-store' },
    { headerKey: 'Content-Length', headerValue: String(bytes.byteLength) },
    { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
  ];
  out.setResponseCode(code);
  out.setReasonMessage(code === 200 ? 'OK' : 'Bad Gateway');
  out.setResponseMimeType(code === 200 ? mime : 'text/plain');
  out.setResponseHeader(headers);
  out.setResponseData(bytes);
  out.setResponseIsReady(true);
}

class Stream {
  base: string = ORIGIN + util.generateRandomUUID() + '/';
  session: rcp.Session = rcp.createSession();
  outputs: Set<WebResourceResponse> = new Set();
  timer: number = 0;
  list?: Playlist;
}

// Installed only on the local application page, never the browser window.
export class DriveStream {
  private current?: Stream;

  async open(address: string): Promise<string> {
    if (!address.startsWith(PCS) || !/[?&]method=streaming(&|$)/.test(address)) throw new Error('PCS');
    this.clear();
    const stream = new Stream();
    this.current = stream;
    try {
      const resource = await receive(stream.session, address, 4 * MIB);
      if (this.current !== stream) throw new Error('closed');
      stream.list = parsePlaylist(resource);
      this.touch(stream);
      return stream.base + 'index.m3u8';
    } catch {
      if (this.current === stream) this.clear();
      throw new Error('stream');
    }
  }

  private touch(stream: Stream): void {
    clearTimeout(stream.timer);
    stream.timer = setTimeout(() => this.close(stream.base + 'index.m3u8'), IDLE);
  }

  close(ticket: string): void {
    if (this.current && this.current.base + 'index.m3u8' === ticket) this.clear();
  }

  clear(): void {
    const stream = this.current;
    this.current = undefined;
    if (!stream) return;
    clearTimeout(stream.timer);
    stream.outputs.forEach((out: WebResourceResponse) => respond(out, 502, ''));
    stream.outputs.clear();
    try { stream.session.cancel(); } catch { /* Already completed. */ }
    stream.session.close();
  }

  intercept(request: WebResourceRequest): WebResourceResponse | null {
    const stream = this.current;
    const address = request.getRequestUrl();
    if (!stream || !stream.list || !address.startsWith(stream.base) || request.isMainFrame()) return null;
    const method = request.getRequestMethod();
    if (method !== 'GET' && method !== 'HEAD') return null;
    for (const header of request.getRequestHeader()) {
      const name = header.headerKey.toLowerCase();
      if ((name === 'origin' || name === 'referer') && header.headerValue !== 'null' &&
        !/^(resource|file):\/\//i.test(header.headerValue)) return null;
    }
    const path = address.slice(stream.base.length);
    const index = path === 'index.m3u8';
    const position = /^(0|[1-9]\d{0,4})\.ts$/.exec(path);
    if (!index && (!position || Number(position[1]) >= stream.list.parts.length)) return null;
    this.touch(stream);
    const out = new WebResourceResponse();
    out.setResponseIsReady(false);
    const mime = index ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
    if (method === 'HEAD') respond(out, 200, mime);
    else if (index) respond(out, 200, mime, stream.list.index);
    else if (!position || stream.outputs.size >= 3) respond(out, 502, '');
    else {
      stream.outputs.add(out);
      const link = stream.list.parts[Number(position[1])];
      receive(stream.session, link, 16 * MIB).then((part: Resource) => {
        if (stream.outputs.delete(out)) respond(out, 200, mime, part.bytes);
      }).catch(() => {
        if (stream.outputs.delete(out)) respond(out, 502, '');
      });
    }
    return out;
  }
}
