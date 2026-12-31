import { socket, connection } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';

interface TorrentInput {
  op: string;
  id: string;
  ip: string;
  port: number;
  host: string;
  url: string;
  data: string;
  announce: string;
  node: string;
  transaction: string;
}

const base64 = new util.Base64Helper();
const maxTracker = 256 * 1024;
const maxQueue = 2 * 1024 * 1024;
const maxChunk = 128 * 1024;

function portAllowed(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

// Accept canonical public IPv4 only, including addresses supplied by DNS.
// Reject non-canonical numeric hosts rather than letting another parser
// interpret octal, hex, IPv4-mapped IPv6, or integer addresses differently.
function publicV4(ip: string): boolean {
  if (typeof ip !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const fields = ip.split('.');
  if (fields.some((n: string) => Number(n) > 255 || String(Number(n)) !== n)) return false;
  const a = Number(fields[0]);
  const b = Number(fields[1]);
  const c = Number(fields[2]);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

function deadline<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    task.then((value: T) => {
      clearTimeout(timer);
      resolve(value);
    }).catch(() => {
      clearTimeout(timer);
      reject(new Error('network'));
    });
  });
}

async function resolveTracker(host: string, port: number): Promise<string> {
  if (!portAllowed(port) || typeof host !== 'string' || host.length > 253) throw new Error('endpoint');
  if (publicV4(host)) return host;
  if (!/^[a-z0-9.-]+\.[a-z]{2,63}$/i.test(host) || /\.(local|localhost|internal|lan|home|arpa)$/i.test(host) ||
    host.split('.').some((label: string) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('host');
  }
  const addresses = await deadline(connection.getAddressesByName(host), 5000);
  let selected = '';
  for (const result of addresses) {
    if (result.address.includes(':')) continue;
    if (!publicV4(result.address)) throw new Error('local tracker');
    if (!selected) selected = result.address;
  }
  if (!selected) throw new Error('no ipv4');
  return selected;
}

function decode(data: string, max: number): Uint8Array {
  if (typeof data !== 'string' || !data || data.length > 4 * Math.ceil(max / 3)) throw new Error('size');
  const bytes = base64.decodeSync(data);
  if (bytes.byteLength === 0 || bytes.byteLength > max) throw new Error('size');
  return bytes;
}

async function tracker(value: string): Promise<string> {
  if (typeof value !== 'string' || value.length > 16384 || /[\s\\#\x00-\x1f\x7f]/.test(value)) {
    throw new Error('url');
  }
  const parsed = /^(https?):\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?(?:\/|\?|$)/i.exec(value);
  if (!parsed) throw new Error('tracker');
  const host = parsed[2].toLowerCase();
  const port = parsed[3] ? Number(parsed[3]) : (parsed[1].toLowerCase() === 'https' ? 443 : 80);
  const ip = await resolveTracker(host, port);
  const req = new rcp.Request(value, 'GET');
  req.configuration = {
    dns: { dnsRules: [{ host: host, port: port, ipAddresses: [ip] }] },
    proxy: 'no-proxy',
    transfer: { autoRedirect: false, timeout: { connectMs: 6000, transferMs: 12000 } }
  };
  const payload = new Uint8Array(maxTracker);
  let count = 0;
  let overflow = false;
  req.destination = (data: ArrayBuffer) => {
    if (overflow || data.byteLength > maxTracker - count) {
      overflow = true;
      throw new Error('tracker size');
    }
    payload.set(new Uint8Array(data), count);
    count += data.byteLength;
  };
  const session = rcp.createSession();
  try {
    const response = await session.fetch(req);
    if (response.statusCode !== 200 || !count || overflow) throw new Error('tracker response');
    return base64.encodeToStringSync(payload.subarray(0, count));
  } finally { session.close(); }
}

// BEP 15: authenticate each response by endpoint, action and transaction ID.
// The connect and announce requests must use the same UDP source port.
async function udpTracker(a: TorrentInput): Promise<string> {
  const start = decode(a.data, 16);
  const announce = decode(a.announce, 90);
  if (start.length !== 16 || announce.length !== 90) throw new Error('packet');
  const initial = new DataView(start.buffer, start.byteOffset, start.length);
  const fields = new DataView(announce.buffer, announce.byteOffset, announce.length);
  if (initial.getUint32(0) !== 0x417 || initial.getUint32(4) !== 0x27101980 ||
    initial.getUint32(8) !== 0 || fields.getUint32(0) !== 1) throw new Error('protocol');
  const ip = await resolveTracker(a.host, a.port);
  const channel = socket.constructUDPSocketInstance();
  const address: connection.NetAddress = { address: ip, port: a.port };
  try {
    await deadline(channel.bind({address:'0.0.0.0',port:0}), 5000);
    const result = new Promise<string>((resolve, reject) => {
      let connected = false;
      channel.on('error', () => reject(new Error('udp')));
      channel.on('message', (event: socket.SocketMessageInfo) => {
        if (event.remoteInfo.address !== ip || event.remoteInfo.port !== a.port) return;
        const data = event.message;
        if (data.byteLength < 8 || data.byteLength > 65535) return;
        const view = new DataView(data);
        const action = view.getUint32(0);
        const transaction = view.getUint32(4);
        if (transaction !== (connected ? fields.getUint32(4) : initial.getUint32(12))) return;
        if (action === 3) {
          reject(new Error('tracker rejected'));
          return;
        }
        if (!connected && action === 0 && data.byteLength === 16) {
          const packet = new Uint8Array(98);
          packet.set(new Uint8Array(data, 8, 8));
          packet.set(announce, 8);
          connected = true;
          channel.send({ address: address, data: packet.buffer }).catch(() => reject(new Error('announce')));
        } else if (connected && action === 1 && data.byteLength >= 20 && (data.byteLength - 20) % 6 === 0) {
          resolve(base64.encodeToStringSync(new Uint8Array(data)));
        }
      });
      channel.send({ address: address, data: start.slice().buffer }).catch(() => reject(new Error('connect')));
    });
    return await deadline(result, 12000);
  } finally { await channel.close().catch(() => {}); }
}

// BEP 5/43: construct just a read-only get_peers request, never arbitrary UDP
// payloads. The public bootstrap list must match the one in btProtocol.mjs.
function dhtPacket(a: TorrentInput): Uint8Array {
  const routers = ['router.bittorrent.com', 'router.utorrent.com', 'dht.transmissionbt.com'];
  if (!publicV4(a.host) && !(routers.includes(a.host) && a.port === 6881)) throw new Error('endpoint');
  const node = decode(a.node, 20);
  const tx = decode(a.transaction, 4);
  if (node.length !== 20 || tx.length !== 4) throw new Error('transaction');
  const hash = new Uint8Array(20);
  for (let i = 0; i < hash.length; i++) hash[i] = Number.parseInt(a.id.slice(i * 2, i * 2 + 2), 16);
  const encoder = new util.TextEncoder();
  const parts: Uint8Array[] = [
    encoder.encodeInto('d1:ad2:id20:'), node, encoder.encodeInto('9:info_hash20:'), hash,
    encoder.encodeInto('e1:q9:get_peers2:roi1e1:t4:'), tx, encoder.encodeInto('1:y1:qe')
  ];
  let size = 0;
  for (const part of parts) size += part.length;
  const packet = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    packet.set(part, offset);
    offset += part.length;
  }
  return packet;
}

class DhtQuery {
  private channel?: socket.UDPSocket;
  private cancelled: boolean = false;
  private abort?: () => void;

  cancel(): void {
    this.cancelled = true;
    this.abort?.();
  }

  private async send(a: TorrentInput, packet: Uint8Array, reply: (data: string) => void): Promise<void> {
    const ip = await resolveTracker(a.host, a.port);
    if (this.cancelled) return;
    const channel = socket.constructUDPSocketInstance();
    this.channel = channel;
    await channel.bind({address:'0.0.0.0',port:0});
    if (this.cancelled) return;
    channel.on('error', () => this.cancel());
    channel.on('message', (event: socket.SocketMessageInfo) => {
      if (this.cancelled || event.remoteInfo.address !== ip || event.remoteInfo.port !== a.port) return;
      if (event.message.byteLength < 30 || event.message.byteLength > 4096) return;
      // The bencode decoder also matches the transaction before using any address.
      reply(base64.encodeToStringSync(new Uint8Array(event.message)));
    });
    await channel.send({ address: { address: ip, port: a.port }, data: packet.buffer });
  }

  async run(a: TorrentInput): Promise<string> {
    const packet = dhtPacket(a);
    const result = new Promise<string>((resolve, reject) => {
      this.abort = () => reject(new Error('cancelled'));
      this.send(a, packet, (data: string) => resolve(data)).catch(() => reject(new Error('udp')));
    });
    try {
      return await deadline(result, 2500);
    } finally {
      this.cancelled = true;
      this.abort = undefined;
      this.channel?.close().catch(() => {});
    }
  }
}

// Shared bounded byte queue. Torrent and camera callers independently enforce
// their public and private destination policies before opening a socket.
export class TcpPeer {
  private channel: socket.TCPSocket = socket.constructTCPSocketInstance();
  private queue: Uint8Array[] = [];
  private buffered: number = 0;
  private closed: boolean = false;
  private wake?: () => void;

  async connect(ip: string, port: number): Promise<void> {
    this.channel.on('message', (event: socket.SocketMessageInfo) => {
      if (this.closed || !event.message.byteLength) return;
      if (this.buffered + event.message.byteLength > maxQueue || this.queue.length >= 512) {
        this.close();
        return;
      }
      const packet = new Uint8Array(event.message);
      for (let start = 0; start < packet.length; start += maxChunk) {
        this.queue.push(packet.slice(start, start + maxChunk));
      }
      this.buffered += packet.byteLength;
      this.wake?.();
    });
    this.channel.on('error', () => this.close());
    this.channel.on('close', () => {
      this.closed = true;
      this.wake?.();
    });
    await this.channel.bind({address:'0.0.0.0',port:0});
    if (this.closed) throw new Error('closed');
    await this.channel.connect({address:{address:ip,port:port},timeout:6000});
    if (this.closed) throw new Error('closed');
  }

  async send(data: string): Promise<void> {
    if (this.closed) throw new Error('closed');
    const bytes = decode(data, maxChunk);
    await deadline(this.channel.send({data:bytes.slice().buffer}), 10000);
  }

  async read(): Promise<string> {
    if (this.wake) throw new Error('already reading');
    if (!this.queue.length && !this.closed) {
      try {
        await deadline(new Promise<void>((resolve) => { this.wake = () => resolve(); }), 15000);
      } finally { this.wake = undefined; }
    }
    const data = this.queue.shift();
    if (!data) throw new Error('peer closed');
    this.buffered -= data.byteLength;
    return base64.encodeToStringSync(data);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.channel.close().catch(() => {});
    }
    this.queue = [];
    this.buffered = 0;
    this.wake?.();
  }
}

export class Torrent {
  private peers: Map<string, TcpPeer> = new Map();
  private trackers: number = 0;
  private queries: Map<string, Set<DhtQuery>> = new Map();

  async perform(input: Object): Promise<Object> {
    const a = input as TorrentInput;
    if (a.op === 'tracker' || a.op === 'udp') {
      if (this.trackers >= 8) throw new Error('busy');
      this.trackers++;
      try {
        if (a.op === 'tracker') return await tracker(a.url);
        return await udpTracker(a);
      } finally { this.trackers--; }
    }
    if (typeof a.id !== 'string' || !/^[0-9a-f]{40}$/.test(a.id)) throw new Error('id');
    const existing = this.peers.get(a.id);
    if (a.op === 'close') {
      this.queries.get(a.id)?.forEach((query: DhtQuery) => query.cancel());
      this.peers.delete(a.id);
      existing?.close();
      return true;
    }
    if (a.op === 'dht') {
      const pending = this.queries.get(a.id) ?? new Set<DhtQuery>();
      if (existing || pending.size >= 3 || (!pending.size && this.queries.size >= 3)) throw new Error('busy');
      const query = new DhtQuery();
      pending.add(query);
      this.queries.set(a.id, pending);
      try {
        return await query.run(a);
      } finally {
        pending.delete(query);
        if (!pending.size) this.queries.delete(a.id);
      }
    }
    if (a.op === 'connect') {
      if (!publicV4(a.ip) || !portAllowed(a.port) || this.peers.size >= 16 || existing) throw new Error('endpoint');
      const peer = new TcpPeer();
      this.peers.set(a.id, peer);
      try {
        await deadline(peer.connect(a.ip, a.port), 6000);
        return true;
      } catch {
        if (this.peers.get(a.id) === peer) this.peers.delete(a.id);
        peer.close();
        throw new Error('connect');
      }
    }
    if (!existing) throw new Error('unknown peer');
    if (a.op === 'read') return await existing.read();
    if (a.op === 'send') {
      await existing.send(a.data);
      return true;
    }
    throw new Error('unsupported');
  }
}
