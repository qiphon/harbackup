import { MediaRanges } from './MediaRanges';
import { pasteboard } from '@kit.BasicServicesKit';
import { Torrent } from './Torrent';
import { TorrentFiles } from './TorrentFiles';
import { cloudRequest, CloudArgs } from './Cloud';
import { Lan } from './Lan';
import { BackupSources } from './BackupSources';
import { Updates } from './Updates';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { asset } from '@kit.AssetStoreKit';
import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { Downloads } from './Downloads';
import { http, connection } from '@kit.NetworkKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util, buffer } from '@kit.ArkTS';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

const CHUNK = 4 * 1024 * 1024;
interface Args extends CloudArgs {
  checksum?: string;
  includeFolder?: boolean;
  includeMedia?: boolean;
  id: string;
  color?: string;
  url: string;
  userAgent?: string;
  mode: string;
  name: string;
  index: number;
  size: number;
  append: boolean;
  body?: string;
  text?: string;
  part?: number;
}
interface Hashes { hashes: string[]; size: number; digest: string }

function utf8(text: string): Uint8Array {
  return new util.TextEncoder().encodeInto(text);
}

class Bridge {
  private torrent: Torrent = new Torrent();
  private torrentFiles: TorrentFiles;
  private backups: BackupSources;
  private updates: Updates;
  private lan: Lan;
  downloads: Downloads;
  media: MediaRanges = new MediaRanges();

  private controller: webview.WebviewController;
  private context: common.UIAbilityContext;
  private openPage: (url: string, ua: string, color: string, size: number) => void;
  constructor(controller: webview.WebviewController, context: common.UIAbilityContext, openPage: (url: string, ua: string, color: string, size: number) => void) {
    this.backups = new BackupSources(context);
    this.lan = new Lan(controller, context);
    this.updates = new Updates(context);
    this.downloads = new Downloads(context);
    this.torrentFiles = new TorrentFiles(context, this.downloads);
    this.openPage = openPage;
    this.controller = controller;
    this.context = context;
  }

  call(id: number, action: string, payload: string): void {
    this.perform(action, JSON.parse(payload) as Args).then((value: Object) => {
      this.reply(id, true, value);
    }).catch(() => this.reply(id, false, '操作未完成，请检查网络、文件权限或重新选择文件'));
  }

  private reply(id: number, ok: boolean, data: Object): void {
    this.controller.runJavaScript('globalThis.completeNative(' + JSON.stringify(id) + ',' +
      JSON.stringify(ok) + ',' + JSON.stringify(data) + ')').catch(() => {});
  }

  private source(index: number): string {
    return this.backups.source(index);
  }

  private async thumbnail(url: string): Promise<string> {
    if (!/^https:\/\/([a-z0-9-]+\.)*(baidu|baidupcs)\.com\//.test(url)) throw new Error('origin');
    const client = http.createHttp();
    try {
      const result = await client.request(url, {
        header: { 'User-Agent': 'pan.baidu.com' }, usingCache: false,
        expectDataType: http.HttpDataType.ARRAY_BUFFER, maxLimit: 524288, readTimeout: 12000
      });
      if (result.responseCode !== 200) throw new Error('thumbnail');
      const bytes = new Uint8Array(result.result as ArrayBuffer);
      if (bytes.byteLength > 524288) throw new Error('size');
      return new util.Base64Helper().encodeToStringSync(bytes);
    } finally { client.destroy(); }
  }

  private async block(a: Args, part: number): Promise<Uint8Array> {
    if (a.text !== undefined) return utf8(a.text).slice(part * CHUNK, (part + 1) * CHUNK);
    const file = await fs.open(this.source(a.index), fs.OpenMode.READ_ONLY);
    try {
      const offset = part * CHUNK;
      const length = Math.min(CHUNK, (await fs.stat(file.fd)).size - offset);
      const bytes = new ArrayBuffer(length);
      if (await fs.read(file.fd, bytes, { offset: offset, length: length }) !== length) throw new Error('read');
      return new Uint8Array(bytes);
    } finally { await fs.close(file); }
  }

  private async hash(a: Args): Promise<Hashes> {
    const hashes: string[] = [];
    const content = cryptoFramework.createMd('SHA256');
    const text = a.text !== undefined ? utf8(a.text) : undefined;
    const file = text ? undefined : await fs.open(this.source(a.index), fs.OpenMode.READ_ONLY);
    try {
      const info = file ? await fs.stat(file.fd) : undefined;
      const size = info ? info.size : text ? text.byteLength : 0;
      if (size < 1 || size > CHUNK * 1024) throw new Error('size');
      for (let offset = 0; offset < size; offset += CHUNK) {
        const length = Math.min(CHUNK, size - offset);
        const bytes = text ? text.slice(offset, offset + length) : new Uint8Array(length);
        if (file && await fs.read(file.fd, bytes.buffer, { offset: offset, length: length }) !== length) {
          throw new Error('read');
        }
        await content.update({ data: bytes });
        const md = cryptoFramework.createMd('MD5');
        await md.update({ data: bytes });
        hashes.push(buffer.from((await md.digest()).data).toString('hex'));
      }
      if (file && info) {
        const last = await fs.stat(file.fd);
        if (last.size !== size || last.mtime !== info.mtime || last.ctime !== info.ctime) throw new Error('changed');
      }
      return { size: size, hashes: hashes, digest: buffer.from((await content.digest()).data).toString('hex') };
    } finally {
      if (file) await fs.close(file);
    }
  }

  private async request(a: Args, save: boolean): Promise<Object> {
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
        expectDataType: save ? http.HttpDataType.ARRAY_BUFFER : http.HttpDataType.STRING,
        usingCache: false, readTimeout: 60000
      };
      if (body !== '') options.extraData = body;
      if (save) return await this.save(client, a, options);
      const result = await client.request(a.url, options);
      if (a.url.startsWith('https://openapi.baidu.com/oauth/2.0/token?')) {
        if (result.responseCode === 429) return JSON.stringify({ error: 'slow_down' });
        if (result.responseCode === 400) return result.result;
      }
      if (result.responseCode !== 200) throw new Error('http');
      return result.result;
    } finally { client.destroy(); }
  }

  private async save(client: http.HttpRequest, a: Args, options: http.HttpRequestOptions): Promise<boolean> {
    const config = new picker.DocumentSaveOptions();
    config.newFileNames = [a.name.replace(/[\\/]/g, '_')];
    const paths = await new picker.DocumentViewPicker(this.context).save(config);
    if (!paths.length) return false;
    const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    let count = 0;
    let notified = 0;
    let failed = false;
    try {
      client.on('dataReceive', (bytes: ArrayBuffer) => {
        if (failed) return;
        try {
          const n = fs.writeSync(file.fd, bytes);
          count += n;
          failed = n !== bytes.byteLength;
          const now = Date.now();
          if (!failed && now - notified >= 500) {
            notified = now;
            this.controller.runJavaScript('globalThis.harmonyTransferProgress?.(' +
              JSON.stringify(a.id) + ',' + count.toString() + ')').catch(() => {});
          }
        } catch { failed = true; }
      });
      const status = await client.requestInStream(a.url, options);
      if (status !== 200 || failed || count !== a.size) throw new Error('download');
      return true;
    } catch {
      fs.truncateSync(file.fd, 0);
      throw new Error('download');
    } finally { await fs.close(file); }
  }

  private async perform(action: string, a: Args): Promise<Object> {
    switch (action) {
      case 'mediaOpen': return this.media.open(a.url, a.size, a.name);
      case 'mediaClose': this.media.close(a.id); return true;
      case 'mediaClear': this.media.clear(); return true;
      case 'updateVersion': return this.updates.version();
      case 'updateQuery': return this.updates.query(a.mode);
      case 'saveUpdate': return this.updates.save({ name: a.name, url: a.url, size: a.size, checksum: a.checksum });
      case 'updateProgress': return this.updates.progress;
      case 'cancelUpdate': return this.updates.cancel();
      case 'torrent': return this.torrent.perform(a);
      case 'btFile': return this.torrentFiles.perform(a);
      case 'lan': return this.lan.perform(a);
      case 'cloudRequest': return cloudRequest(a, a.index < 0 ? this.source(a.index) : '');
      case 'cloudKey':
      case 'credentials': {
        const attrs: asset.AssetMap = new Map();
        attrs.set(asset.Tag.ALIAS, utf8(action === 'cloudKey' ? 'autobackup.cloud-key' : 'autobackup.baidu'));
        if (a.text !== undefined) {
          attrs.set(asset.Tag.SECRET, utf8(a.text));
          attrs.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
          await asset.add(attrs);
          return true;
        }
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
      case 'writeProfile': {
        const config = new picker.DocumentSaveOptions();
        config.newFileNames = ['HarmonyBackup.abprofile'];
        const paths = await new picker.DocumentViewPicker(this.context).save(config);
        if (paths.length === 0 || !a.text) return false;
        if (!a.text.startsWith('AB1:')) throw new Error('profile');
        const bytes = new util.Base64Helper().decodeSync(a.text.slice(4));
        if (bytes.length > 262144 || bytes.length < 54) throw new Error('size');
        const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
        try {
          if (await fs.write(file.fd, bytes.slice().buffer) !== bytes.length) throw new Error('write');
          return true;
        }
        finally { await fs.close(file); }
      }
      case 'readProfile': {
        const options = new picker.DocumentSelectOptions();
        options.maxSelectNumber = 1;
        const paths = await new picker.DocumentViewPicker(this.context).select(options);
        if (!paths.length) return '';
        const file = await fs.open(paths[0], fs.OpenMode.READ_ONLY);
        try {
          const size = (await fs.stat(file.fd)).size;
          if (size <= 0 || size > 1048576) throw new Error('size');
          const data = new ArrayBuffer(size);
          if (await fs.read(file.fd, data) !== size) throw new Error('read');
          const bytes = new Uint8Array(data);
          if (bytes[0] === 123) return buffer.from(bytes).toString('utf8');
          if (size > 262144) throw new Error('size');
          return 'AB1:' + new util.Base64Helper().encodeToStringSync(bytes);
        } finally { await fs.close(file); }
      }
      case 'copyText': {
        if (!a.text || utf8(a.text).length > 65536) throw new Error('text');
        await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, a.text));
        return true;
      }
      case 'scanRoom': {
        const result = await scanBarcode.startScanForResult(this.context, {
          scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true
        });
        return result.originalValue;
      }
      case 'thumbnail': return this.thumbnail(a.url);
      case 'autoFolder': return this.backups.folder();
      case 'restoreFolder': return this.backups.restore(a.id);
      case 'forgetFolder': return this.backups.forget();
      case 'uploadCheckpoint': return this.backups.checkpoint(a.id, a.text);
      case 'backupBegin': return this.backups.begin();
      case 'backupActive': return this.backups.active();
      case 'backupEnd': return this.backups.end();
      case 'autoMedia': return this.backups.mediaPicker();
      case 'restoreMedia': return this.backups.restoreMedia(a.id);
      case 'forgetMedia': return this.backups.forgetMedia();
      case 'scanFolder': return this.backups.scan(a.includeFolder === true, a.includeMedia === true);
      case 'wifi': {
        const caps = await connection.getNetCapabilities(await connection.getDefaultNet());
        return caps.bearerTypes.includes(connection.NetBearType.BEARER_WIFI);
      }
      case 'downloads': return this.downloads.list();
      case 'cancelDownload': return this.downloads.cancel(a.id);
      case 'retryDownload': return this.downloads.retry(a.id);
      case 'uuid': return util.generateRandomUUID();
      case 'pick': return this.backups.pick(a.mode, a.append);
      case 'hash': return this.hash(a);
      case 'request': return this.request(a, false);
      case 'save': return this.request(a, true);
      case 'open':
        if (!/^https?:\/\//.test(a.url)) throw new Error('scheme');
        this.openPage(a.url, a.userAgent ?? '', a.color ?? '#105442', a.size || 58);
        return true;
      case 'exit': await this.context.terminateSelf(); return true;
      default: throw new Error('action');
    }
  }
}

PersistentStorage.persistProp('browserX', -12);
PersistentStorage.persistProp('browserY', -130);

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  @State private pageUrl: string = '';
  private pageUA: string = '';
  @State private dotColor: string = '#105442';
  @State private dotSize: number = 58;
  @State private loading: boolean = false;
  @State private menu: boolean = false;
  @State private x: number = -12;
  @State private y: number = -130;
  private dragX: number = 0;
  private dragY: number = 0;
  private pageWidth: number = 360;
  private pageHeight: number = 600;

  private closePage(tools: boolean = false, magnet: string = ''): void {
    const address = magnet || (tools ? this.browser.getUrl() : '');
    // Only clear the external, private session. The local app owns the normal profile.
    let cookies: string = 'unconfirmed';
    let storage: string = 'unconfirmed';
    try { this.browser.stop(); } catch {}
    try {
      webview.WebCookieManager.clearAllCookiesSync(true);
      if (!webview.WebCookieManager.existCookie(true)) cookies = 'verified';
    } catch {}
    try {
      webview.WebStorage.deleteAllData(true);
      storage = 'requested';
    } catch {}
    this.pageUrl = '';
    this.menu = false;
    this.controller.runJavaScript("window.dispatchEvent(new CustomEvent('harmony-browser-cleanup',{detail:" +
      JSON.stringify([cookies, storage]) + "}))").catch(() => {});
    if (magnet || /^https?:\/\//i.test(address)) {
      this.controller.runJavaScript("window.dispatchEvent(new CustomEvent('harmony-browser-tools',{detail:" +
        JSON.stringify(address) + "}))").catch(() => {});
    }
  }

  // Only the packaged, top-level app may ask for capture, never an external page.
  private requestCapture(handler: ScreenCaptureHandler): void {
    if (this.pageUrl || !/^(resource|file):\/\/[^?#]*\/index\.html$/.test(this.controller.getUrl())) {
      handler.deny();
      return;
    }
    AlertDialog.show({
      title: '共享整个屏幕？',
      message: '已选的配对设备将看到屏幕上的内容，包括切换应用和通知。仅向可信设备投屏，可随时停止。',
      primaryButton: { value: '取消', action: () => handler.deny() },
      secondaryButton: { value: '允许本次投屏', action: () => {
        if (this.pageUrl) handler.deny();
        else handler.grant({ captureMode: WebCaptureMode.HOME_SCREEN });
      } },
      cancel: () => handler.deny()
    });
  }

  private async scanAddress(): Promise<void> {
    this.menu = false;
    try {
      const result = await scanBarcode.startScanForResult(getContext(this) as common.UIAbilityContext, {
        scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true
      });
      const url = result.originalValue.trim();
      if (!/^https?:\/\/[^\s\\/@?#]+(?:[/?#][^\s\\]*)?$/i.test(url) || url.length > 8192) {
        this.getUIContext().getPromptAction().showToast({ message: '请选择有效的 HTTP 或 HTTPS 网址二维码' });
        return;
      }
      this.browser.loadUrl(url);
    } catch { /* Cancelled or no active browser. */ }
  }

  private selectWebFiles(event: OnShowFileSelectorEvent): boolean {
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode ? 100 : 1;
    new picker.DocumentViewPicker(getContext(this) as common.UIAbilityContext).select(options)
      .then((files: string[]) => event.result.handleFileList(files))
      .catch(() => event.result.handleFileList([]));
    return true;
  }

  private moveDot(x: number, y: number): void {
    this.x = Math.min(0, Math.max(this.dotSize - this.pageWidth, x));
    this.y = Math.min(0, Math.max(this.dotSize - this.pageHeight, y));
  }

  private browser: webview.WebviewController = new webview.WebviewController();
  private bridge: Bridge = new Bridge(this.controller, getContext(this) as common.UIAbilityContext,
    (url: string, ua: string, color: string, size: number) => {
      this.browser = new webview.WebviewController();
      this.pageUA = ua;
      this.dotColor = color;
      this.dotSize = size;
      this.loading = true;
      this.menu = false;
      this.x = AppStorage.get<number>('browserX') ?? -12;
      this.y = AppStorage.get<number>('browserY') ?? -130;
      this.pageUrl = url;
    });

  onBackPress(): boolean {
    if (this.pageUrl.length > 0) {
      if (this.menu) this.menu = false;
      else if (this.browser.accessBackward()) this.browser.backward();
      else this.closePage();
      return true;
    }
    this.controller.runJavaScript("if(window.dispatchEvent(new Event('autobackup-back',{cancelable:true}))) window.dispatchEvent(new Event('autobackup-exit'))");
    return true;
  }

  build() {
    Stack() {
      Web({ src: $rawfile('index.html'), controller: this.controller })
        .width('100%').height('100%')
        .javaScriptAccess(true).domStorageAccess(true)
        .onShowFileSelector((event) => event ? this.selectWebFiles(event) : false)
        .onInterceptRequest((event) => {
          if (!event) return null;
          return this.bridge.media.intercept(event.request);
        })
        .onScreenCaptureRequest((event) => {
          if (event) this.requestCapture(event.handler);
        })
        .visibility(this.pageUrl.length > 0 ? Visibility.Hidden : Visibility.Visible)
        .javaScriptProxy({ object: this.bridge, name: 'AutoBackup', methodList: ['call'], controller: this.controller })
        .onLoadIntercept((event) => {
          if (!event || !event.data.isMainFrame()) return false;
          const url = event.data.getRequestUrl();
          return !/^(resource|file):\/\/[^?#]*\/index\.html$/.test(url);
        })
      // Remote content never gets the local AutoBackup JS proxy.
      if (this.pageUrl.length > 0) {
        Stack({ alignContent: Alignment.BottomEnd }) {
          Web({ src: this.pageUrl, controller: this.browser, incognitoMode: true })
            .width('100%').height('100%')
            .onPageBegin(() => { this.loading = true; })
            .onPageEnd(() => { this.loading = false; })
            .onShowFileSelector((event) => event ? this.selectWebFiles(event) : false)
            .javaScriptAccess(true).domStorageAccess(true).fileAccess(false)
            .onControllerAttached(() => {
              this.browser.setDownloadDelegate(this.bridge.downloads.delegate);
              if (this.pageUA.length > 0) this.browser.setCustomUserAgent(this.pageUA);
            })
            .onLoadIntercept((event) => {
              if (!event || !event.data.isMainFrame()) return false;
              const url = event.data.getRequestUrl();
              if (/^magnet:\?/i.test(url) && url.length <= 8192) {
                this.closePage(false, url);
                return true;
              }
              return !/^https?:\/\//i.test(url);
            })
          Button(this.loading ? '加载' : '•••', { type: ButtonType.Circle })
            .width(this.dotSize).height(this.dotSize).fontSize(13).backgroundColor(this.dotColor)
            .offset({ x: this.x, y: this.y }).accessibilityText('浏览器菜单')
            .onClick(() => { this.menu = !this.menu; })
            .gesture(PanGesture().onActionStart(() => {
              this.dragX = this.x;
              this.dragY = this.y;
            }).onActionUpdate((e) => {
              this.moveDot(this.dragX + e.offsetX, this.dragY + e.offsetY);
            }).onActionEnd(() => {
              AppStorage.setOrCreate('browserX', this.x);
              AppStorage.setOrCreate('browserY', this.y);
            }))
          if (this.menu) {
            Column({ space: 10 }) {
              Button('扫码打开网址').onClick(() => { this.scanAddress(); })
              Button('刷新').onClick(() => { this.menu = false; this.browser.refresh(); })
              Button('书签与下载').onClick(() => this.closePage(true))
              Button('关闭浏览器').onClick(() => this.closePage())
              Button('收起').onClick(() => { this.menu = false; })
            }.padding(16).backgroundColor(Color.White).borderRadius(16).margin(12)
          }
        }.width('100%').height('100%').onAreaChange((oldArea, area) => {
          this.pageWidth = Number(area.width);
          this.pageHeight = Number(area.height);
          this.moveDot(this.x, this.y);
        })
      }
    }
  }
}
