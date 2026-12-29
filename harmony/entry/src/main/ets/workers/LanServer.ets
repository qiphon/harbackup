// Each sharing session owns its listener, including on API 12–19 where the
// server has no close(). Only control messages and completed upload headers
// cross ArkWeb. Keep disk I/O in this worker, in socket callback order.
import worker, { MessageEvents } from '@ohos.worker';
import { util, buffer } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { socket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { LanEvent, LanJob, LanReply, privateIp } from '../pages/LanProtocol';

const port = worker.workerPort;
const b64 = new util.Base64Helper();
const clients = new Map<string, Client>();
const grants = new Map<string, LanJob>();
let server: socket.TCPSocketServer | undefined = undefined;
let root: string = '';
let host: string = '';
let roomCode: string = '';

function notify(kind: string, id: string, ip: string, bytes?: Uint8Array): void {
  const event: LanEvent = { kind, id, ip, data: bytes ? b64.encodeToStringSync(bytes) : '' };
  const reply: LanReply = { seq: 0, result: 0, event };
  port.postMessage(reply);
}

class Client {
  id: string = 'rx-' + util.generateRandomUUID().replace(/-/g, '').toLowerCase();
  peer: socket.TCPSocketConnection;
  grant: string = '';
  private ip: string = '';
  private timer: number = 0;
  private prefix: Uint8Array = new Uint8Array(16384);
  private count: number = 0;
  private left: number = -1;
  private file?: fs.File;
  private path: string = '';

  constructor(peer: socket.TCPSocketConnection) {
    this.peer = peer;
    clients.set(this.id, this);
    this.touch();
    peer.on('close', () => this.close());
    peer.on('error', () => this.close());
    peer.on('message', (msg: socket.SocketMessageInfo) => {
      if (!clients.has(this.id)) return;
      try {
        this.touch();
        const ip = msg.remoteInfo.address;
        if (!privateIp(ip) || (this.ip && this.ip !== ip)) throw new Error('address');
        this.ip = ip;
        this.read(new Uint8Array(msg.message));
      } catch { this.close(); }
    });
  }

  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 65000);
  }

  close(): void {
    if (!clients.delete(this.id)) return;
    clearTimeout(this.timer);
    this.peer.close().catch(() => {});
    if (this.file) {
      try { fs.closeSync(this.file); } catch {}
      this.file = undefined;
    }
    // Commit renames a completed file out of the cache. On every other
    // shutdown (including revoke, timeout and failed writes), remove it.
    if (this.path) {
      try { fs.unlinkSync(this.path); } catch {}
    }
    notify('closed', this.id, this.ip);
  }

  private authorize(): void {
    if (this.grant === 'room') return;
    const rule = grants.get(this.grant);
    if (!rule || (rule.ip && this.ip !== rule.ip) || (rule.until && Date.now() >= rule.until)) {
      throw new Error('expired');
    }
  }

  private begin(): void {
    const lines = buffer.from(this.prefix.subarray(0, this.count - 4)).toString('utf8').split('\r\n');
    const match = /^(GET|POST|PUT|DELETE) (\/[\x21-\x7e]*) HTTP\/1\.[01]$/.exec(lines[0]);
    if (!match) throw new Error('method');
    const headers = new Map<string, string>();
    for (let i = 1; i < lines.length; i++) {
      const at = lines[i].indexOf(':');
      const key = lines[i].slice(0, at).toLowerCase();
      if (at < 1 || !/^[a-z0-9_-]+$/.test(key) || headers.has(key)) throw new Error('header');
      headers.set(key, lines[i].slice(at + 1).trim());
    }
    const origin = headers.get('origin');
    const length = headers.get('content-length');
    if (headers.get('host') !== host || (origin && origin !== 'http://' + host) ||
      headers.has('transfer-encoding') || (length !== undefined && !/^\d+$/.test(length))) throw new Error('header');
    this.left = Number(length ?? '0');
    const file = /^\/([a-f0-9]{32}\/files|room\/upload)\/([^/?#]+)$/.exec(match[2]);
    if (match[1] !== 'PUT' || !file) {
      const maxBody = match[2] === '/room/cast' ? 1500028 :
        /^\/[a-f0-9]{32}\/messages$/.test(match[2]) ? 394240 : 65536;
      if (this.left > maxBody) throw new Error('body');
      notify('incoming', this.id, this.ip, this.prefix.subarray(0, this.count));
      return;
    }
    if (!length || this.left > 10737418240) throw new Error('length');
    const name = decodeURIComponent(file[2]).trim();
    if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(name) ||
      new util.TextEncoder().encodeInto(name).length > 255) throw new Error('name');
    this.grant = file[1].split('/')[0];
    if (this.grant === 'room' && (!roomCode || headers.get('x-room-code') !== roomCode)) throw new Error('room');
    this.authorize();
    this.path = root + '/lan-' + this.id.slice(3);
    this.file = fs.openSync(this.path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    // Signal only validated, nonempty transfers. close() balances this event
    // even on cancellation, revocation or a partial write.
    if (this.left > 0) notify('receiving', this.id, this.ip);
  }

  private read(bytes: Uint8Array): void {
    if (this.left < 0) {
      const p = this.prefix;
      for (let i = 0; i < bytes.length; i++) {
        const n = this.count++;
        if (n >= p.length) throw new Error('header');
        p[n] = bytes[i];
        if (n < 3 || p[n-3] !== 13 || p[n-2] !== 10 || p[n-1] !== 13 || p[n] !== 10) continue;
        this.begin();
        bytes = bytes.subarray(i + 1);
        break;
      }
      if (this.left < 0) return;
    }
    if (bytes.length > this.left) throw new Error('length');
    this.left -= bytes.length;
    if (!this.grant) {
      for (let i = 0; i < bytes.length; i += 262144) {
        notify('incoming', this.id, this.ip, bytes.subarray(i, i + 262144));
      }
      return;
    }
    this.authorize();
    const file = this.file;
    if (!file) throw new Error('complete');
    // Finish writing this receive buffer before consuming the next event.
    // Avoid retaining chunks in a JS promise queue or reopening per chunk.
    let offset = bytes.byteOffset;
    const end = offset + bytes.length;
    while (offset < end) {
      const data = offset === 0 && end === bytes.buffer.byteLength ? bytes.buffer : bytes.buffer.slice(offset, end);
      const written = fs.writeSync(file.fd, data);
      if (written <= 0 || written > end - offset) throw new Error('write');
      offset += written;
    }
    if (this.left === 0) {
      fs.closeSync(file);
      this.file = undefined;
      notify('receipt', this.id, this.ip, this.prefix.subarray(0, this.count));
    }
  }
}

async function handle(job: LanJob): Promise<number> {
  switch (job.op) {
    case 'start': {
      const listener = socket.constructTCPSocketServerInstance();
      server = listener;
      root = job.id;
      roomCode = job.data;
      listener.on('connect', (peer: socket.TCPSocketConnection) => {
        if (server !== listener || !host || clients.size >= 48) peer.close().catch(() => {});
        else new Client(peer);
      });
      // One-off links are unadvertised. A sharing session prefers the standard
      // port, but can use a system-assigned port if another listener owns it.
      try {
        await listener.listen({ address: job.ip, port: roomCode ? 45873 : 0 });
      } catch (error) {
        if (!roomCode || (error as BusinessError).code !== 2303198 || server !== listener) throw new Error('listen');
        await listener.listen({ address: job.ip, port: 0 });
      }
      // Coalesce small network fragments without staging whole uploads.
      await listener.setExtraOptions({ receiveBufferSize: 65536 }).catch(() => {});
      const local = await listener.getLocalAddress();
      if (!local.port || server !== listener) throw new Error('stopped');
      host = job.ip + ':' + local.port;
      return local.port;
    }
    case 'stop': {
      const listener = server;
      server = undefined;
      host = '';
      grants.clear();
      clients.forEach((c: Client) => c.close());
      if (listener && typeof listener.close === 'function') await listener.close();
      return 0;
    }
    case 'grant':
      if (!server || !/^[a-f0-9]{32}$/.test(job.id) ||
        !(job.ip ? privateIp(job.ip) && job.until === 0 : job.until > Date.now())) throw new Error('grant');
      grants.set(job.id, job);
      return 0;
    case 'revoke':
      grants.delete(job.id);
      clients.forEach((c: Client) => {
        if (c.grant === job.id) c.close();
      });
      return 0;
    case 'close':
      clients.get(job.id)?.close();
      return 0;
    case 'send': {
      const c = clients.get(job.id);
      if (!c) throw new Error('closed');
      c.touch();
      await c.peer.send({ data: b64.decodeSync(job.data).buffer });
      return 0;
    }
    default: throw new Error('command');
  }
}

port.onmessage = async (msg: MessageEvents) => {
  const job = msg.data as LanJob;
  const reply: LanReply = { seq: job.seq, result: -1 };
  try { reply.result = await handle(job); } catch {}
  port.postMessage(reply);
};
