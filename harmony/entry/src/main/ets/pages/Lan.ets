import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { socket, connection, mdns } from '@kit.NetworkKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util, buffer } from '@kit.ArkTS';
import { asset } from '@kit.AssetStoreKit';
import worker, { MessageEvents } from '@ohos.worker';
import { LanLibrary } from './LanLibrary';
import { LanArgs, LanEvent, LanJob, LanReply, privateIp } from './LanProtocol';

interface Pending {
  resolve: (value: number) => void;
  reject: (error: Error) => void;
}
interface Adapter {
  ip: string;
  name: string;
  prefix: number;
}
interface LocalAddress {
  port: number;
  discovery: boolean;
  bonjour: boolean;
  direct: boolean;
}
interface NearbyDevice {
  name: string;
  ip: string;
  port: number;
}

const b64 = new util.Base64Helper();
const limit = 262144;
const serviceType = '_autobackup._tcp';

// The ArkWeb bridge uses opaque ids only. Network paths and file names never
// select a local file. Session credentials stay in the system asset store.
export class Lan {
  private context: common.UIAbilityContext;
  private controller: webview.WebviewController;
  private ip: string = '';
  private server?: worker.ThreadWorker;
  private receiving: Set<string> = new Set();
  private jobs: Map<number, Pending> = new Map();
  private seq: number = 0;
  private udp?: socket.UDPSocket;
  private browser?: mdns.DiscoveryService;
  private advertised?: mdns.LocalServiceInfo;
  private services: Map<string, mdns.LocalServiceInfo> = new Map();
  private sockets: Map<string, socket.TCPSocket> = new Map();
  private idle: Map<string, number> = new Map();
  private pending: number = 0;
  private epoch: number = 0;
  private library?: LanLibrary;
  private cleanup: Promise<void>;

  constructor(controller: webview.WebviewController, context: common.UIAbilityContext) {
    this.context = context;
    this.controller = controller;
    this.cleanup = this.removeOrphans().catch(() => {});
  }

  // Staged shares are bound to the previous process and cannot be resumed.
  // Completed receipts live in filesDir, outside this cache.
  private async removeOrphans(): Promise<void> {
    const files = await fs.listFile(this.context.cacheDir);
    for (const name of files) {
      if (/^lan-[a-f0-9]{32}$/.test(name)) {
        await fs.unlink(this.context.cacheDir + '/' + name).catch(() => {});
      }
    }
  }

  private emit(kind: string, id: string, ip: string, data: string): void {
    const e: LanEvent = { kind: kind, id: id, ip: ip, data: data };
    this.pending += data.length;
    this.controller.runJavaScript('globalThis.harmonyLanEvent?.(' + JSON.stringify(e) + ')')
      .catch(() => { this.drop(id); })
      .finally(() => { this.pending -= data.length; });
  }

  private drop(id: string): void {
    if (id.startsWith('rx-')) {
      this.dispatch('close', id).catch(() => {});
      return;
    }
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

  private watch(peer: socket.TCPSocket, id: string): void {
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
        this.emit('reply', id, ip,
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

  private dispatch(op: string, id: string = '', ip: string = '', data: string = '', until: number = 0): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = this.server;
      if (!server) {
        reject(new Error('stopped'));
        return;
      }
      const seq = ++this.seq;
      const job: LanJob = { seq, op, id, ip, data, until };
      this.jobs.set(seq, { resolve, reject });
      try { server.postMessage(job); }
      catch {
        this.jobs.delete(seq);
        reject(new Error('server'));
      }
    });
  }

  private release(server: worker.ThreadWorker, exited: boolean = false): void {
    if (this.server !== server) return;
    this.server = undefined;
    // A crashed worker cannot emit its final socket close events. Release
    // only its in-progress receive tasks, leaving other backup owners alone.
    this.receiving.forEach((id: string) => this.emit('closed', id, this.ip, ''));
    this.receiving.clear();
    this.jobs.forEach((job: Pending) => job.reject(new Error('stopped')));
    this.jobs.clear();
    if (!exited) {
      try { server.terminate(); } catch {}
    }
  }

  // Match the desktop and iOS DNS-SD records. Only a display name and TCP
  // endpoint are public. Pairing still requires a separate authenticated grant.
  private async advertise(service: mdns.LocalServiceInfo, epoch: number): Promise<void> {
    const registered = await mdns.addLocalService(this.context, service);
    if (epoch === this.epoch) this.advertised = registered;
    else await mdns.removeLocalService(this.context, registered);
  }

  private discover(name: string, port: number): void {
    const serviceName = 'autobackup-' + util.generateRandomUUID().replace(/-/g, '').toLowerCase();
    const attr: mdns.ServiceAttribute = { key: 'name', value: Array.from(new util.TextEncoder().encodeInto(name)) };
    const service: mdns.LocalServiceInfo = {
      serviceType, serviceName, port, host: { address: this.ip }, serviceAttribute: [attr]
    };
    this.advertise(service, this.epoch).catch(() => {});
    try {
      const browser = mdns.createDiscoveryService(this.context, serviceType);
      this.browser = browser;
      browser.on('serviceFound', (found: mdns.LocalServiceInfo) => {
        const key = found.serviceName;
        if (browser !== this.browser || !key || key === serviceName ||
          this.services.size >= 128 || this.services.has(key)) return;
        // A lost service or a stopped listener must not be revived by a late resolve.
        const query: mdns.LocalServiceInfo = { serviceType, serviceName: key };
        this.services.set(key, query);
        this.resolveService(query).catch(() => {
          if (this.services.get(key) === query) this.services.delete(key);
        });
      });
      browser.on('serviceLost', (lost: mdns.LocalServiceInfo) => {
        if (browser === this.browser) this.services.delete(lost.serviceName);
      });
      browser.startSearchingMDNS();
    } catch {
      this.stopBrowsing();
    }
  }

  private async resolveService(query: mdns.LocalServiceInfo): Promise<void> {
    const resolved = await mdns.resolveLocalService(this.context, query);
    if (this.services.get(query.serviceName) === query) this.services.set(query.serviceName, resolved);
  }

  private nearby(): NearbyDevice[] {
    const devices: NearbyDevice[] = [];
    this.services.forEach((service: mdns.LocalServiceInfo) => {
      const ip = service.host?.address;
      const port = service.port;
      const text = service.serviceAttribute?.find((attr: mdns.ServiceAttribute) => attr.key === 'name')?.value;
      if (!ip || ip === this.ip || !privateIp(ip) || !port || !text || text.length > 96) return;
      devices.push({ name: buffer.from(new Uint8Array(text)).toString('utf8'), ip, port });
    });
    return devices;
  }

  private stopBrowsing(): void {
    const browser = this.browser;
    this.browser = undefined;
    this.services.clear();
    if (browser) {
      try { browser.stopSearchingMDNS(); } catch {}
      try { browser.off('serviceFound'); } catch {}
      try { browser.off('serviceLost'); } catch {}
    }
  }

  private async start(ip: string, code: string, name: string): Promise<LocalAddress> {
    const epoch = this.epoch;
    await this.cleanup;
    if (!(await this.adapters()).some((a: Adapter) => a.ip === ip) ||
      this.ip || this.server || epoch !== this.epoch) throw new Error('network');
    const server = new worker.ThreadWorker('entry/ets/workers/LanServer.ets');
    this.server = server;
    server.onmessage = (msg: MessageEvents) => {
      if (this.server !== server) return;
      const reply = msg.data as LanReply;
      const e = reply.event;
      if (e) {
        if (e.kind === 'receiving') this.receiving.add(e.id);
        if (e.kind === 'closed') this.receiving.delete(e.id);
        if (!this.ip || (e.kind === 'incoming' && this.pending + e.data.length > 16777216)) this.drop(e.id);
        else this.emit(e.kind, e.id, e.ip, e.data);
        return;
      }
      const job = this.jobs.get(reply.seq);
      this.jobs.delete(reply.seq);
      if (!job) return;
      if (reply.result < 0) job.reject(new Error('server'));
      else job.resolve(reply.result);
    };
    server.onerror = () => this.release(server);
    server.onexit = () => this.release(server, true);
    const port = await this.dispatch('start', this.context.cacheDir, ip, code);
    if (epoch !== this.epoch || !port) throw new Error('stopped');
    this.ip = ip;
    if (!code) return { port, discovery: false, bonjour: false, direct: true };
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
    if (epoch !== this.epoch) throw new Error('stopped');
    if (name) this.discover(name, port);
    const result: LocalAddress = { port, discovery: this.udp !== undefined, bonjour: !!this.browser, direct: true };
    return result;
  }

  private async stop(): Promise<boolean> {
    this.epoch++;
    this.stopBrowsing();
    const advertised = this.advertised;
    this.advertised = undefined;
    if (advertised) {
      try { mdns.removeLocalService(this.context, advertised).catch(() => {}); } catch {}
    }
    this.ip = '';
    this.sockets.forEach((_peer: socket.TCPSocket, id: string) => this.drop(id));
    const udp = this.udp;
    this.udp = undefined;
    const server = this.server;
    if (server) {
      await this.dispatch('stop').catch(() => {});
      this.release(server);
    }
    if (udp) await udp.close().catch(() => {});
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
    if (a.op.startsWith('library')) {
      if (!this.library) this.library = new LanLibrary(this.context);
      return this.library.perform(input);
    }
    switch (a.op) {
      case 'interfaces': return this.adapters();
      case 'start': return this.start(a.ip, a.data, a.name);
      case 'nearby': return this.nearby();
      case 'grant': case 'revoke': return this.dispatch(a.op, a.id, a.ip, '', a.until);
      case 'stop': return this.stop();
      case 'trust': case 'forget': case 'key': return this.secret(a);
      case 'close': this.drop(a.id); return true;
      case 'connect': {
        if (!this.ip || !privateIp(a.ip) || a.ip === this.ip || a.ip.endsWith('.255') ||
          !Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error('address');
        const peer = socket.constructTCPSocketInstance();
        this.watch(peer, a.id);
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
        if (a.data.length > 349528) throw new Error('size');
        if (a.id.startsWith('rx-')) return this.dispatch('send', a.id, '', a.data);
        const peer = this.sockets.get(a.id);
        if (peer === undefined) throw new Error('peer');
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
