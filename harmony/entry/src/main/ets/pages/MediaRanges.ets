import { util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';

const BLOCK = 1024 * 1024;
const MAX_BLOCKS = 6;
const MAX_FETCH = 3;
const MAX_PENDING = 8;
const IDLE = 10 * 60 * 1000;
const ORIGIN = 'https://harbackup.invalid/media/';
const BAIDU = /^https:\/\/([a-z0-9-]+\.)+(baidu|baidupcs)\.com\/[^\s\\#\x00-\x1f\x7f]+$/i;

interface Span {
  first: number;
  last: number;
}

function mimeType(name: string): string {
  switch (name.trimEnd().toLowerCase().split('.').pop()) {
    case 'm4v':
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'mov': return 'video/quicktime';
    case 'ogv': return 'video/ogg';
    case 'mkv': return 'video/x-matroska';
    case '3gp':
    case '3gpp': return 'video/3gpp';
    case 'avi': return 'video/x-msvideo';
    case 'mpg':
    case 'mpeg': return 'video/mpeg';
    case 'ts':
    case 'm2ts': return 'video/mp2t';
    case 'flv': return 'video/x-flv';
    case 'wmv': return 'video/x-ms-wmv';
    case 'mp3': return 'audio/mpeg';
    case 'm4a': return 'audio/mp4';
    case 'aac': return 'audio/aac';
    case 'wav': return 'audio/wav';
    case 'flac': return 'audio/flac';
    case 'ogg':
    case 'oga':
    case 'opus': return 'audio/ogg';
    case 'weba': return 'audio/webm';
    default: return '';
  }
}

// Walk complete top-level ISO BMFF headers only. An mdat box can span
// gigabytes, with the index immediately after its payload.
function indexBlock(head: ArrayBuffer, size: number): number {
  const view = new DataView(head);
  let at = 0;
  while (at + 8 <= head.byteLength) {
    const type = view.getUint32(at + 4);
    let length = view.getUint32(at);
    if (length === 1) {
      if (at + 16 > head.byteLength) return -1;
      length = view.getUint32(at + 8) * 4294967296 + view.getUint32(at + 12);
      if (length < 16) return -1;
    }
    if (length < 8 || length > size - at) return -1;
    at += length;
    if (type === 0x6d646174) { // mdat
      return at >= BLOCK && size - at >= 8 ? Math.floor(at / BLOCK) * BLOCK : -1;
    }
    // ftyp, wide, free, skip and uuid may precede mdat. Stop at moov or moof.
    if (![0x66747970, 0x77696465, 0x66726565, 0x736b6970, 0x75756964].includes(type)) return -1;
  }
  return -1;
}

function parseRange(value: string, size: number): Span | null {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!parts || (!parts[1] && !parts[2])) return null;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  const first = parts[1] ? a : Math.max(0, size - b);
  const last = parts[1] && parts[2] ? Math.min(size - 1, b) : size - 1;
  if (first > last) return null;
  return { first: first, last: first + Math.min(BLOCK - 1, last - first) };
}

function reply(out: WebResourceResponse, code: number, mime: string, size: number,
  data: ArrayBuffer = new ArrayBuffer(0), start: number = 0): void {
  const headers: Header[] = [
    { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    { headerKey: 'Access-Control-Expose-Headers', headerValue: 'Content-Range, Content-Length' },
    { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
    { headerKey: 'Cache-Control', headerValue: 'no-store' },
    { headerKey: 'Content-Length', headerValue: String(code === 200 ? size : data.byteLength) }
  ];
  if (code === 206 || code === 416) {
    const range = code === 416 ? '*' : start + '-' + (start + data.byteLength - 1);
    headers.push({ headerKey: 'Content-Range', headerValue: 'bytes ' + range + '/' + size });
  }
  out.setResponseCode(code);
  out.setReasonMessage(code === 206 ? 'Partial Content' : code === 200 ? 'OK' :
    code === 416 ? 'Range Not Satisfiable' : 'Bad Gateway');
  out.setResponseMimeType(code >= 400 ? 'text/plain' : mime);
  out.setResponseHeader(headers);
  out.setResponseData(data);
  out.setResponseIsReady(true);
}

// A player owns one native session. The local page only sees the opaque ticket.
type LocalRead = (ticket: string, offset: number) => Promise<ArrayBuffer>;

class Playback {
  private localRead?: LocalRead;
  ticket: string = ORIGIN + util.generateRandomUUID();
  url: string;
  size: number;
  mime: string;
  timer: number = 0;
  private closed: boolean = false;
  private session: rcp.Session = rcp.createSession();
  private cache: Map<number, ArrayBuffer> = new Map();
  private lru: number[] = [];
  private pending: Map<number, Promise<ArrayBuffer>> = new Map();
  private outputs: Set<WebResourceResponse> = new Set();
  private waiting: (() => void)[] = [];
  private active: number = 0;

  constructor(url: string, size: number, mime: string, localRead?: LocalRead) {
    this.localRead = localRead;
    this.url = url;
    this.size = size;
    this.mime = mime;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.cache.clear();
    this.pending.clear();
    this.waiting.splice(0).forEach((wake: () => void) => wake());
    this.outputs.forEach((out: WebResourceResponse) => reply(out, 502, '', this.size));
    this.outputs.clear();
    try { this.session.cancel(); } catch { /* Already finished. */ }
    this.session.close();
  }

  // API 12 http.request follows redirects automatically. RCP lets us check
  // every host and cap the body even if the server ignores Range.
  private async fetch(start: number): Promise<ArrayBuffer> {
    while (!this.closed && this.active >= MAX_FETCH) {
      await new Promise<void>(resolve => { this.waiting.push(() => resolve()); });
    }
    if (this.closed) throw new Error('closed');
    this.active++;
    try {
      const end = start + Math.min(BLOCK, this.size - start) - 1;
      if (this.localRead) {
        const bytes = await this.localRead(this.ticket, start);
        if (this.closed || bytes.byteLength !== end - start + 1) throw new Error('incomplete video block');
        return bytes;
      }
      const range = start + '-' + end;
      const headers: rcp.RequestHeaders = {
        'user-agent': 'pan.baidu.com', 'accept-encoding': 'identity', 'range': 'bytes=' + range
      };
      let url = this.url;
      const bytes = new ArrayBuffer(end - start + 1);
      const output = new Uint8Array(bytes);
      for (let hop = 0; hop < 5; hop++) {
        if (this.closed || !BAIDU.test(url)) throw new Error('redirect');
        const request = new rcp.Request(url, 'GET', headers);
        request.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 8000, transferMs: 25000 } } };
        let written = 0;
        let overflow = false;
        request.destination = (part: ArrayBuffer) => {
          if (this.closed || overflow) return;
          if (part.byteLength > output.length - written) {
            overflow = true;
            try { this.session.cancel(request); } catch { /* Already finished. */ }
            return;
          }
          output.set(new Uint8Array(part), written);
          written += part.byteLength;
        };
        const result = await this.session.fetch(request);
        if (overflow) throw new Error('size');
        if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
          url = result.headers.location ?? '';
          continue;
        }
        if (this.closed || result.statusCode !== 206 || written !== bytes.byteLength ||
          result.headers['content-range'] !== 'bytes ' + range + '/' + this.size) throw new Error('range');
        return bytes;
      }
      throw new Error('redirect limit');
    } finally {
      this.active--;
      const next = this.waiting.shift();
      if (next) next();
    }
  }

  private touch(start: number): void {
    const index = this.lru.indexOf(start);
    if (index >= 0) this.lru.splice(index, 1);
    this.lru.push(start);
    if (this.lru.length > MAX_BLOCKS) this.cache.delete(this.lru.splice(0, 1)[0]);
  }

  private block(start: number): Promise<ArrayBuffer> {
    const cached = this.cache.get(start);
    if (cached) {
      this.touch(start);
      return Promise.resolve(cached);
    }
    const existing = this.pending.get(start);
    if (existing) return existing;
    const job = this.fetch(start).then((data: ArrayBuffer) => {
      if (this.closed) throw new Error('closed');
      this.cache.set(start, data);
      if (start === 0 && this.size > BLOCK * 2 && this.active < MAX_FETCH && !this.waiting.length &&
        ['video/mp4', 'video/quicktime', 'audio/mp4'].includes(this.mime)) {
        const hint = indexBlock(data, this.size);
        if (hint > BLOCK) this.block(hint).catch(() => { /* Optional, retry on a seek. */ });
      }
      this.touch(start);
      return data;
    }).finally(() => { this.pending.delete(start); });
    this.pending.set(start, job);
    return job;
  }

  private async read(span: Span): Promise<ArrayBuffer> {
    const start = Math.floor(span.first / BLOCK) * BLOCK;
    const offset = span.first - start;
    const count = span.last - span.first + 1;
    const first = await this.block(start);
    const head = Math.min(first.byteLength - offset, count);
    const result = new ArrayBuffer(count);
    const bytes = new Uint8Array(result);
    bytes.set(new Uint8Array(first, offset, head));
    let next = start + BLOCK;
    if (head < count) {
      const second = await this.block(next);
      bytes.set(new Uint8Array(second, 0, count - head), head);
      next += BLOCK;
    }
    if (!this.closed && next < this.size && this.active < MAX_FETCH && !this.waiting.length) {
      this.block(next).catch(() => { /* Retry a speculative miss on demand. */ });
    }
    return result;
  }

  serve(out: WebResourceResponse, span: Span): void {
    if (this.outputs.size >= MAX_PENDING) return reply(out, 502, '', this.size);
    this.outputs.add(out);
    this.read(span).then((bytes: ArrayBuffer) => {
      if (this.outputs.delete(out)) reply(out, 206, this.mime, this.size, bytes, span.first);
    }).catch(() => {
      if (this.outputs.delete(out)) reply(out, 502, '', this.size);
    });
  }
}

// Install on the bundled page only. Never attach to the remote browser.
export class MediaRanges {
  private current?: Playback;

  open(url: string, size: number, name: string): string {
    this.clear();
    const mime = mimeType(name);
    if (!mime || !Number.isSafeInteger(size) || size < 1 || !BAIDU.test(url)) return '';
    const item = new Playback(url, size, mime);
    this.current = item;
    item.timer = setTimeout(() => this.close(item.ticket), IDLE);
    return item.ticket;
  }

  openLibrary(size: number, name: string, read: LocalRead): string {
    this.clear();
    const mime = mimeType(name);
    if (!mime.startsWith('video/') || !Number.isSafeInteger(size) || size < 1) return '';
    const item = new Playback('', size, mime, read);
    this.current = item;
    item.timer = setTimeout(() => this.close(item.ticket), IDLE);
    return item.ticket;
  }

  close(ticket: string): void {
    if (ticket === this.current?.ticket) this.clear();
  }

  clear(): void {
    const item = this.current;
    this.current = undefined;
    if (item) item.close();
  }

  intercept(request: WebResourceRequest): WebResourceResponse | null {
    const item = this.current;
    if (!item || request.getRequestUrl() !== item.ticket || request.isMainFrame()) return null;
    const method = request.getRequestMethod();
    if (method !== 'GET' && method !== 'HEAD') return null;
    let range = '';
    for (const h of request.getRequestHeader()) {
      const key = h.headerKey.toLowerCase();
      if ((key === 'origin' || key === 'referer') && h.headerValue !== 'null' &&
        !/^(resource|file):\/\//i.test(h.headerValue)) return null;
      if (key === 'range') range += (range ? ',' : '') + h.headerValue;
    }
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.close(item.ticket), IDLE);
    const out = new WebResourceResponse();
    out.setResponseIsReady(false);
    const span = parseRange(range, item.size);
    if (method === 'HEAD') reply(out, 200, item.mime, item.size);
    else if (span) item.serve(out, span);
    else reply(out, 416, '', item.size);
    return out;
  }
}
