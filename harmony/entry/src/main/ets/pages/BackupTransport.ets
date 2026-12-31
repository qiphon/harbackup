import { common } from '@kit.AbilityKit';
import { util, buffer } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { asset } from '@kit.AssetStoreKit';
import { preferences } from '@kit.ArkData';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { http } from '@kit.NetworkKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { CloudArgs } from './Cloud';
import { BackupSources } from './BackupSources';

const CHUNK = 4 * 1024 * 1024;
interface DirectoryError { errno?: number; error_code?: number }
export interface Args extends CloudArgs {
  manual?: boolean;
  pause?: boolean;
  expected?: string;
  checksum?: string;
  config?: boolean;
  includeFolder?: boolean;
  includeMedia?: boolean;
  includeLibrary?: boolean;
  allowMobile?: boolean;
  done?: number;
  total?: number;
  id: string;
  color?: string;
  url: string;
  userAgent?: string;
  desktop?: boolean;
  mode: string;
  name: string;
  index: number;
  size: number;
  append: boolean;
  body?: string;
  text?: string;
  part?: number;
}
interface Hashes { hashes: string[]; size: number; digest: string; contentMd5: string }

export function utf8(text: string): Uint8Array {
  return new util.TextEncoder().encodeInto(text);
}

// Shared by the foreground bridge and the system scheduling extension.
export class BackupTransport {
  backups: BackupSources;
  private lockPath: string;
  private queueStore: preferences.Preferences;
  private active: () => boolean;
  constructor(context: common.Context, active: () => boolean = () => true) {
    this.backups = new BackupSources(context, active);
    this.lockPath = context.filesDir + '/credentials.lock';
    this.queueStore = preferences.getPreferencesSync(context, { name: 'backupQueue' });
    this.active = active;
  }

  async queue(id: string, text?: string): Promise<string> {
    if (!/^(pending|block-\d{1,8})$/.test(id)) throw new Error('queue key');
    if (text === undefined) return this.queueStore.getSync(id, '') as string;
    if (utf8(text).length > 7300 || !this.active()) throw new Error('queue block');
    if (text) this.queueStore.putSync(id, text);
    else this.queueStore.deleteSync(id);
    await this.queueStore.flush();
    return '';
  }

  async credentials(action: string, a: Args): Promise<Object> {
    const attrs: asset.AssetMap = new Map();
    attrs.set(asset.Tag.ALIAS, utf8(action === 'cloudKey' ? 'autobackup.cloud-key' : 'autobackup.baidu'));
    if (a.text === undefined) return this.readSecret(attrs);
    // A scheduled refresh and a UI logout can overlap. Test the exact version
    // under the same short-lived file lock used for every asset replacement.
    const lock = await fs.open(this.lockPath, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE);
    try {
      await lock.lock(true);
      if (a.expected !== undefined && (await this.readSecret(new Map(attrs))) !== a.expected) return false;
      if (!this.active()) throw new Error('stopped');
      attrs.set(asset.Tag.SECRET, utf8(a.text));
      attrs.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
      await asset.add(attrs);
      return true;
    } finally { await fs.close(lock); }
  }

  private async readSecret(attrs: asset.AssetMap): Promise<string> {
    attrs.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    try {
      const records = await asset.query(attrs);
      if (!records.length) return '{}';
      return buffer.from(records[0].get(asset.Tag.SECRET) as Uint8Array).toString('utf8');
    } catch (error) {
      if ((error as BusinessError).code === asset.ErrorCode.NOT_FOUND) return '{}';
      throw new Error('asset');
    }
  }

  private async block(a: Args, part: number): Promise<Uint8Array> {
    if (a.text !== undefined) return utf8(a.text).slice(part * CHUNK, (part + 1) * CHUNK);
    const file = await fs.open(this.backups.source(a.index), fs.OpenMode.READ_ONLY);
    try {
      const offset = part * CHUNK;
      const length = Math.min(CHUNK, (await fs.stat(file.fd)).size - offset);
      const bytes = new ArrayBuffer(length);
      if (await fs.read(file.fd, bytes, { offset: offset, length: length }) !== length) throw new Error('read');
      return new Uint8Array(bytes);
    } finally { await fs.close(file); }
  }

  async hash(a: Args): Promise<Hashes> {
    const hashes: string[] = [];
    const content = cryptoFramework.createMd('SHA256');
    const md5 = cryptoFramework.createMd('MD5');
    const text = a.text !== undefined ? utf8(a.text) : undefined;
    const file = text ? undefined : await fs.open(this.backups.source(a.index), fs.OpenMode.READ_ONLY);
    try {
      const info = file ? await fs.stat(file.fd) : undefined;
      const size = info ? info.size : text ? text.byteLength : 0;
      if (size < 1 || !Number.isSafeInteger(size)) throw new Error('size');
      for (let offset = 0; offset < size; offset += CHUNK) {
        if (!this.active()) throw new Error('stopped');
        const length = Math.min(CHUNK, size - offset);
        const bytes = text ? text.slice(offset, offset + length) : new Uint8Array(length);
        if (file && await fs.read(file.fd, bytes.buffer, { offset: offset, length: length }) !== length) {
          throw new Error('read');
        }
        await content.update({ data: bytes });
        await md5.update({ data: bytes });
        const md = cryptoFramework.createMd('MD5');
        await md.update({ data: bytes });
        hashes.push(buffer.from((await md.digest()).data).toString('hex'));
      }
      if (file && info) {
        const last = await fs.stat(file.fd);
        if (last.size !== size || last.mtime !== info.mtime || last.ctime !== info.ctime) throw new Error('changed');
      }
      return { size: size, hashes: hashes, contentMd5: buffer.from((await md5.digest()).data).toString('hex'),
        digest: buffer.from((await content.digest()).data).toString('hex') };
    } finally {
      if (file) await fs.close(file);
    }
  }

  async request(a: Args): Promise<Object> {
    if (!/^https:\/\/(openapi|pan|d\.pcs)\.baidu\.com\//.test(a.url)) throw new Error('origin');
    let body: string | ArrayBuffer = a.body ?? '';
    let type = 'application/x-www-form-urlencoded';
    if (a.part !== undefined) {
      const boundary = util.generateRandomUUID();
      type = 'multipart/form-data; boundary=' + boundary;
      const head = utf8('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="part"\r\nContent-Type: application/octet-stream\r\n\r\n');
      const tail = utf8('\r\n--' + boundary + '--\r\n');
      const data = await this.block(a, a.part);
      const md = cryptoFramework.createMd('MD5');
      await md.update({ data: data });
      if (buffer.from((await md.digest()).data).toString('hex') !== a.checksum) throw new Error('changed');
      const bytes = new Uint8Array(head.length + data.length + tail.length);
      bytes.set(head); bytes.set(data, head.length); bytes.set(tail, head.length + data.length);
      body = bytes.buffer;
    }
    const client = http.createHttp();
    try {
      const options: http.HttpRequestOptions = {
        method: body === '' ? http.RequestMethod.GET : http.RequestMethod.POST,
        header: { 'User-Agent': 'pan.baidu.com', 'Content-Type': type },
        expectDataType: http.HttpDataType.STRING,
        usingCache: false, readTimeout: 60000
      };
      if (body !== '') options.extraData = body;
      if (!this.active()) throw new Error('stopped');
      let result: http.HttpResponse;
      try { result = await client.request(a.url, options); }
      catch (error) {
        const code = (error as BusinessError).code;
        if (a.part !== undefined && [2300006, 2300007, 2300018, 2300028, 2300052, 2300055, 2300056].includes(code)) {
          return 'retry-part';
        }
        throw new Error('request');
      }
      if (a.part !== undefined && [408, 502, 503, 504].includes(result.responseCode)) return 'retry-part';
      if (a.url.startsWith('https://openapi.baidu.com/oauth/2.0/token?')) {
        if (result.responseCode === 429) return JSON.stringify({ error: 'slow_down' });
        if (result.responseCode === 400) return result.result;
      }
      // Let the guarded uploader decide whether to create a missing parent.
      // A bare HTTP 404, permission denial or unexpected body is never enough.
      if (a.url.startsWith('https://pan.baidu.com/rest/2.0/xpan/file?') &&
        [400, 404, 409].includes(result.responseCode) && typeof result.result === 'string') {
        const error = JSON.parse(result.result) as DirectoryError;
        const code = error.errno || error.error_code || 0;
        if ([-9, -8, 31066, 31061].includes(code)) return result.result;
      }
      if (result.responseCode !== 200) throw new Error('http');
      return result.result;
    } finally { client.destroy(); }
  }

}
