import { socket, connection } from '@kit.NetworkKit';
import { buffer } from '@kit.ArkTS';
import { rcp } from '@kit.RemoteCommunicationKit';
import { privateIp } from './LanProtocol';
import { TcpPeer } from './Torrent';

interface CameraArgs {
  op: string;
  id: string;
  ip: string;
  port: number;
  url: string;
  data: string;
  body: string;
  authorization?: string;
  action: string;
}
interface Announcement { ip: string; text: string }
interface CameraReply { status: number; text: string; challenge?: string }

function allowed(ip: string): boolean {
  return privateIp(ip) && !ip.startsWith('169.254.') && !ip.endsWith('.255');
}

function ipv4(ip: string): number {
  let result = 0;
  for (const value of ip.split('.')) result = result * 256 + Number(value);
  return result;
}

// Single standard ONVIF WS-Discovery multicast on the selected interface.
// Replies are hints only. No device is contacted until the user selects Play.
async function discover(a: CameraArgs): Promise<Announcement[]> {
  if (!/^urn:uuid:[0-9a-f-]{36}$/i.test(a.id)) throw new Error('id');
  let local = '';
  let prefix = 0;
  for (const network of await connection.getAllNets()) {
    try {
      const props = await connection.getConnectionProperties(network);
      for (const item of props.linkAddresses) {
        const ip = item.address.address;
        if (!local && allowed(ip) && (!a.ip || ip === a.ip) && item.prefixLength > 0 && item.prefixLength <= 32) {
          local = ip;
          prefix = item.prefixLength;
        }
      }
    } catch {}
  }
  if (!local) throw new Error('network');
  const data = '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" ' +
    'xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><s:Header><a:MessageID>' + a.id + '</a:MessageID>' +
    '<a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>' +
    '<a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>' +
    '<a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action></s:Header>' +
    '<s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body></s:Envelope>';
  const channel = socket.constructUDPSocketInstance();
  const replies: Announcement[] = [];
  let total = 0;
  try {
    await channel.bind({ address: local, port: 0 });
    channel.on('message', (msg: socket.SocketMessageInfo) => {
      const ip = msg.remoteInfo.address;
      if (!allowed(ip) || ip === local || ((ipv4(ip) ^ ipv4(local)) >>> (32 - prefix)) !== 0) return;
      if (replies.length >= 64 || msg.message.byteLength > 32768 || total + msg.message.byteLength > 524288) return;
      total += msg.message.byteLength;
      replies.push({ ip, text: buffer.from(msg.message).toString('utf8') });
    });
    await channel.send({ address: { address: '239.255.255.250', port: 3702 }, data });
    await new Promise<void>((resolve) => { setTimeout(() => resolve(), 3000); });
    return replies;
  } finally { await channel.close().catch(() => {}); }
}

export class Camera {
  private id: string = '';
  private ip: string = '';
  private peer?: TcpPeer;
  private session?: rcp.Session;
  private timer: number = -1;
  private searching: boolean = false;

  stop(): void {
    clearTimeout(this.timer);
    this.id = this.ip = '';
    this.peer?.close();
    this.peer = undefined;
    this.session?.cancel();
    this.session = undefined;
  }

  private async soap(a: CameraArgs): Promise<CameraReply> {
    const parsed = /^https?:\/\/([\d.]+)(?::([1-9]\d{0,4}))?(?:\/|\?|$)/.exec(a.url);
    if (this.session || !parsed || parsed[1] !== this.ip || Number(parsed[2]) > 65535 || /[\s\\#\x00-\x1f\x7f]/.test(a.url) ||
      a.url.length > 2048 || a.body.length > 32768 || /[\r\n]/.test(a.authorization ?? '') ||
      !/^http:\/\/www\.onvif\.org\/ver10\/(device|media)\/wsdl\/(GetCapabilities|GetProfiles|GetStreamUri)$/.test(a.action)) {
      throw new Error('soap');
    }
    const headers: rcp.RequestHeaders = { 'content-type': 'application/soap+xml; charset=utf-8; action="' + a.action + '"' };
    if (a.authorization) headers.authorization = a.authorization;
    const req = new rcp.Request(a.url, 'POST', headers, a.body);
    req.configuration = {
      proxy: 'no-proxy',
      transfer: { autoRedirect: false, timeout: { connectMs: 5000, transferMs: 5000 } }
    };
    const bytes = new Uint8Array(1048576);
    let length = 0;
    req.destination = (part: ArrayBuffer) => {
      if (length + part.byteLength > bytes.byteLength) throw new Error('size');
      bytes.set(new Uint8Array(part), length);
      length += part.byteLength;
    };
    const session = rcp.createSession();
    this.session = session;
    try {
      const reply = await session.fetch(req);
      const auth = reply.headers['www-authenticate'];
      const challenge = Array.isArray(auth) ? auth.find((entry: string) => /^Digest /i.test(entry)) : auth;
      return { status: reply.statusCode, text: buffer.from(bytes.subarray(0, length)).toString('utf8'),
        challenge: challenge };
    } finally {
      if (this.session === session) this.session = undefined;
      session.close();
    }
  }

  async perform(input: Object): Promise<Object> {
    const a = input as CameraArgs;
    if (a.op === 'discover') {
      if (this.searching || this.id) throw new Error('busy');
      this.searching = true;
      try { return await discover(a); }
      finally { this.searching = false; }
    }
    if (!/^[0-9a-f]{32}$/.test(a.id)) throw new Error('id');
    if (a.op === 'stop') {
      if (this.id === a.id) this.stop();
      return true;
    }
    if (a.op === 'begin') {
      if (!allowed(a.ip)) throw new Error('address');
      this.stop();
      this.ip = a.ip;
      this.id = a.id;
    }
    if (a.id !== this.id) throw new Error('closed');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), 16000);
    try {
      if (a.op === 'begin') return true;
      if (a.op === 'soap' && !this.peer) return await this.soap(a);
      if (a.op === 'connect' && !this.peer && !this.session && this.ip === a.ip &&
        Number.isInteger(a.port) && a.port > 0 && a.port <= 65535) {
        const peer = new TcpPeer();
        this.peer = peer;
        await peer.connect(a.ip, a.port);
        return true;
      }
      if (a.op === 'send' && this.peer) {
        await this.peer.send(a.data);
        return true;
      }
      if (a.op === 'read' && this.peer) return await this.peer.read();
      throw new Error('invalid');
    } catch {
      if (a.id === this.id) this.stop();
      throw new Error('camera');
    }
  }
}
