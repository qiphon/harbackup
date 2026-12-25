import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { socket, connection } from '@kit.NetworkKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util, buffer } from '@kit.ArkTS';
import { asset } from '@kit.AssetStoreKit';

interface LanArgs {
  op: string;
  id: string;
  ip: string;
  port: number;
  data: string;
  name: string;
  offset: number;
  temporary: boolean;
}
interface LanEvent {
  kind: string;
  id: string;
  ip: string;
  data: string;
}
interface Adapter {
  ip: string;
  name: string;
  prefix: number;
}
interface LocalAddress {
  port: number;
  discovery: boolean;
}

function privateIp(ip: string): boolean {
  if (!/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(ip)) return false;
  const parts = ip.split('.');
  return parts.length === 4 && parts.every((part: string) =>
    /^\d{1,3}$/.test(part) && Number(part).toString() === part && Number(part) < 256);
}

const b64 = new util.Base64Helper();
const limit = 262144;

// The ArkWeb bridge uses opaque ids only. Network paths and file names never
// select a local file. Session credentials stay in the system asset store.
export class Lan {
  private context: common.UIAbilityContext;
  private controller: webview.WebviewController;
  private ip: string = '';
  private server?: socket.TCPSocketServer;
  private bound: string = '';
  private udp?: socket.UDPSocket;
  private sockets: Map<string, socket.TCPSocketConnection | socket.TCPSocket> = new Map();
  private idle: Map<string, number> = new Map();
  private pending: number = 0;
  private epoch: number = 0;

  constructor(controller: webview.WebviewController, context: common.UIAbilityContext) {
    this.context = context;
    this.controller = controller;
  }

  private emit(kind: string, id: string, ip: string, data: string): void {
    const e: LanEvent = { kind: kind, id: id, ip: ip, data: data };
    this.pending += data.length;
    this.controller.runJavaScript('globalThis.harmonyLanEvent?.(' + JSON.stringify(e) + ')')
      .catch(() => { this.drop(id); })
      .finally(() => { this.pending -= data.length; });
  }

  private drop(id: string): void {
    const peer = this.sockets.get(id);
    if (peer === undefined) return;
    this.sockets.delete(id);
    clearTimeout(this.idle.get(id));
    this.idle.delete(id);
    peer.close().catch(() => {});
  }

  private touch(id: string): void {
    clearTimeout(this.idle.get(id));
    this.idle.set(id, setTimeout(() => this.drop(id), 65000));
  }

  private watch(peer: socket.TCPSocketConnection | socket.TCPSocket, id: string, incoming: boolean): void {
    if (!this.ip || this.sockets.size >= 48 || this.sockets.has(id)) {
      peer.close().catch(() => {});
      return;
    }
    this.sockets.set(id, peer);
    this.touch(id);
    const end = (): void => {
      if (!this.sockets.has(id)) return;
      this.drop(id);
      this.emit('closed', id, '', '');
    };
    peer.on('error', end);
    peer.on('close', end);
    peer.on('message', (msg: socket.SocketMessageInfo) => {
      if (!this.sockets.has(id)) return;
      const ip = msg.remoteInfo.address;
      if (!privateIp(ip) || this.pending > 16777216) {
        end();
        return;
      }
      this.touch(id);
      const bytes = new Uint8Array(msg.message);
      for (let i = 0; i < bytes.length; i += limit) {
        this.emit(incoming ? 'incoming' : 'reply', id, ip,
          b64.encodeToStringSync(bytes.slice(i, i + limit)));
      }
    });
  }

  private async adapters(): Promise<Adapter[]> {
    const list: Adapter[] = [];
    for (const net of await connection.getAllNets()) {
      try {
        const cfg = await connection.getConnectionProperties(net);
        for (const item of cfg.linkAddresses) {
          const ip = item.address.address;
          if (privateIp(ip) && !ip.endsWith('.255') && !list.some((entry: Adapter) => entry.ip === ip)) {
            list.push({ ip: ip, name: cfg.interfaceName, prefix: item.prefixLength });
          }
        }
      } catch {}
    }
    return list;
  }

  private async start(ip: string): Promise<LocalAddress> {
    if (this.ip || !(await this.adapters()).some((a: Adapter) => a.ip === ip)) throw new Error('network');
    const epoch = ++this.epoch;
    if (this.server !== undefined && this.bound !== ip) throw new Error('restart');
    if (this.server === undefined) {
      const server = socket.constructTCPSocketServerInstance();
      server.on('connect', (peer: socket.TCPSocketConnection) => {
        if (server !== this.server) {
          peer.close().catch(() => {});
          return;
        }
        this.watch(peer, util.generateRandomUUID(), true);
      });
      await server.listen({ address: ip, port: 45873 });
      this.server = server;
      this.bound = ip;
    }
    const address = await this.server.getLocalAddress();
    if (epoch !== this.epoch || !address.port) throw new Error('stopped');
    this.ip = ip;
    const udp = socket.constructUDPSocketInstance();
    try {
      await udp.bind({ address: '0.0.0.0', port: 45873 });
      await udp.setExtraOptions({ broadcast: true });
      if (epoch !== this.epoch) throw new Error('stopped');
      this.udp = udp;
      udp.on('message', (msg: socket.SocketMessageInfo) => {
        if (this.udp === udp && msg.message.byteLength <= 512 &&
          privateIp(msg.remoteInfo.address) && msg.remoteInfo.address !== ip && this.pending < 131072) {
          this.emit('udp', '', msg.remoteInfo.address, b64.encodeToStringSync(new Uint8Array(msg.message)));
        }
      });
    } catch {
      await udp.close().catch(() => {});
    }
    const result: LocalAddress = { port: address.port, discovery: this.udp !== undefined };
    return result;
  }

  private async stop(): Promise<boolean> {
    this.epoch++;
    this.ip = '';
    this.sockets.forEach((_peer: socket.TCPSocketConnection | socket.TCPSocket, id: string) => this.drop(id));
    const udp = this.udp;
    this.udp = undefined;
    if (udp) await udp.close().catch(() => {});
    // API 12–19 keep a dormant listener, rejecting all connections until restarted.
    if (this.server && typeof this.server.close === 'function') {
      await this.server.close();
      this.server = undefined;
      this.bound = '';
    }
    return true;
  }

  private async secret(a: LanArgs): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(a.id)) throw new Error('key');
    const attrs: asset.AssetMap = new Map();
    attrs.set(asset.Tag.ALIAS, new util.TextEncoder().encodeInto('autobackup.lan.' + a.id));
    if (a.op === 'forget') {
      await asset.remove(attrs);
      return '';
    }
    if (a.op === 'trust') {
      if (!/^[0-9a-f]{64}$/.test(a.data)) throw new Error('key');
      attrs.set(asset.Tag.SECRET, new util.TextEncoder().encodeInto(a.data));
      attrs.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
      await asset.add(attrs);
      return '';
    }
    attrs.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    const records = await asset.query(attrs);
    return buffer.from(records[0].get(asset.Tag.SECRET) as Uint8Array).toString('utf8');
  }

  private async file(a: LanArgs): Promise<Object> {
    if (!/^[0-9a-f]{32}$/.test(a.id)) throw new Error('id');
    const partial = this.context.cacheDir + '/lan-' + a.id;
    const saved = this.context.filesDir + '/lan-' + a.id;
    if (a.op === 'discard') {
      await fs.unlink(partial).catch(() => {});
      return true;
    }
    if (a.op === 'save') {
      if (!a.name || /[\\/\x00-\x1f]/.test(a.name)) throw new Error('name');
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [a.name];
      const paths = await new picker.DocumentViewPicker(this.context).save(options);
      if (!paths.length) return false;
      const out = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        await fs.copyFile(saved, out.fd);
      } finally { await fs.close(out); }
      return true;
    }
    if (!Number.isSafeInteger(a.offset) || a.offset < 0 || a.offset > 10737418240) throw new Error('offset');
    if (a.op === 'commit') {
      if ((await fs.stat(partial)).size !== a.offset) throw new Error('size');
      await fs.rename(partial, saved);
      return true;
    }
    if (a.op === 'write') {
      const data = a.data ? b64.decodeSync(a.data) : new Uint8Array(0);
      if (data.length > limit || a.offset + data.length > 10737418240) throw new Error('size');
      const file = await fs.open(partial, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.APPEND);
      try {
        if ((await fs.stat(file.fd)).size !== a.offset ||
          (data.length && (await fs.write(file.fd, data.buffer)) !== data.length)) throw new Error('size');
      } finally { await fs.close(file); }
      return true;
    }
    if (a.op === 'read') {
      const file = await fs.open(a.temporary ? partial : saved, fs.OpenMode.READ_ONLY);
      try {
        const data = new ArrayBuffer(limit);
        const length = await fs.read(file.fd, data, { offset: a.offset });
        return length ? b64.encodeToStringSync(new Uint8Array(data.slice(0, length))) : '';
      } finally { await fs.close(file); }
    }
    throw new Error('invalid');
  }

  async perform(input: Object): Promise<Object> {
    const a = input as LanArgs;
    switch (a.op) {
      case 'interfaces': return this.adapters();
      case 'start': return this.start(a.ip);
      case 'stop': return this.stop();
      case 'trust': case 'forget': case 'key': return this.secret(a);
      case 'close': this.drop(a.id); return true;
      case 'connect': {
        if (!this.ip || !privateIp(a.ip) || a.ip === this.ip || a.ip.endsWith('.255') ||
          !Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error('address');
        const peer = socket.constructTCPSocketInstance();
        this.watch(peer, a.id, false);
        if (!this.sockets.has(a.id)) throw new Error('busy');
        try {
          await peer.bind({ address: this.ip, port: 0 });
          await peer.connect({ address: { address: a.ip, port: a.port }, timeout: 4500 });
        } catch {
          this.drop(a.id);
          throw new Error('connect');
        }
        return true;
      }
      case 'send': {
        const peer = this.sockets.get(a.id);
        if (peer === undefined || a.data.length > 349528) throw new Error('peer');
        this.touch(a.id);
        await peer.send({ data: b64.decodeSync(a.data).buffer });
        return true;
      }
      case 'announce':
        if (!this.udp || !privateIp(a.ip) || a.data.length > 684) throw new Error('udp');
        await this.udp.send({ address: { address: a.ip, port: 45873 }, data: b64.decodeSync(a.data).buffer });
        return true;
      default: return this.file(a);
    }
  }
}
