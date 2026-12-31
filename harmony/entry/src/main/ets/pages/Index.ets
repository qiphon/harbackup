import { AirMotion } from './AirMotion';
import { DownloadFolder } from './DownloadFolder';
import { downloadDriveFile } from './DriveDownload';
import { LibraryPlayback } from './LibraryPlayback';
import { DriveStream, driveText } from './DriveStream';
import { MediaRanges } from './MediaRanges';
import { pasteboard } from '@kit.BasicServicesKit';
import { Torrent } from './Torrent';
import { Camera } from './Camera';
import { TorrentFiles } from './TorrentFiles';
import { cloudRequest } from './Cloud';
import { Lan } from './Lan';
import { BackupSources } from './BackupSources';
import { Updates } from './Updates';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { BackupTransport, Args, utf8 } from './BackupTransport';
import { BackupWork } from './BackupWork';
import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { Downloads } from './Downloads';
import { BrowserMenu } from './BrowserMenu';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { bookmarkHead, dotForeground, menuRequest, videoControl } from './BrowserTools';
import { http, connection } from '@kit.NetworkKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util, buffer } from '@kit.ArkTS';
import { decoderResource } from './Decoder';

class Bridge {
  camera: Camera = new Camera();
  private torrent: Torrent = new Torrent();
  private torrentFiles: TorrentFiles;
  private backups: BackupSources;
  private transport: BackupTransport;
  private work: BackupWork;
  private updates: Updates;
  private lan: Lan;
  downloads: Downloads;
  private downloadFolder: DownloadFolder;
  motion: AirMotion;
  media: MediaRanges = new MediaRanges();
  stream: DriveStream = new DriveStream();
  library: LibraryPlayback;

  private controller: webview.WebviewController;
  private context: common.UIAbilityContext;
  private openPage: (url: string, ua: string, color: string, size: number, desktop: boolean) => void;
  constructor(controller: webview.WebviewController, context: common.UIAbilityContext, openPage: (url: string, ua: string, color: string, size: number, desktop: boolean) => void) {
    this.motion = new AirMotion(controller);
    this.transport = new BackupTransport(context);
    this.backups = this.transport.backups;
    this.work = new BackupWork(context);
    this.lan = new Lan(controller, context);
    this.library = new LibraryPlayback(controller);
    this.updates = new Updates(context);
    this.downloadFolder = new DownloadFolder(context);
    this.downloads = new Downloads(context, this.downloadFolder);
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

  private async perform(action: string, a: Args): Promise<Object> {
    switch (action) {
      case 'lanMediaOpen': return this.library.open(a.name, a.size);
      case 'lanMediaClose': this.library.close(a.id); return true;
      case 'lanMediaReply': this.library.reply(a.id, a.part ?? -1, a.text ?? ''); return true;
      case 'mediaOpen': return this.media.open(a.url, a.size, a.name);
      case 'streamOpen': return this.stream.open(a.url);
      case 'driveText': return driveText(a.url, a.size);
      case 'mediaClose': this.stream.close(a.id); this.media.close(a.id); return true;
      case 'mediaClear': this.stream.clear(); this.media.clear(); return true;
      case 'downloadFolder': return this.downloadFolder.configure(a.mode);
      case 'openDownloadFolder': return this.downloadFolder.open();
      case 'storeUpdate': return this.updates.storeUpdate();
      case 'updateVersion': return this.updates.version();
      case 'updateQuery': return this.updates.query(a.mode);
      case 'saveUpdate': return this.updates.save({ name: a.name, url: a.url, size: a.size, checksum: a.checksum });
      case 'updateProgress': return this.updates.progress;
      case 'cancelUpdate': return this.updates.cancel();
      case 'airMouse': return a.mode === 'start' ? this.motion.start() : this.motion.stop();
      case 'camera': return this.camera.perform(a);
      case 'torrent': return this.torrent.perform(a);
      case 'btFile': return this.torrentFiles.perform(a);
      case 'lan': return this.lan.perform(a);
      case 'cloudRequest': return cloudRequest(a, a.index < 0 ? this.source(a.index) : '');
      case 'cloudKey':
      case 'credentials': {
        return this.transport.credentials(action, a);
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
      case 'backupQueue': return this.transport.queue(a.id, a.text);
      case 'autoLibrary': return this.backups.library(a.mode);
      case 'restoreLibrary': return this.backups.restoreLibrary(a.id);
      case 'forgetLibrary': return this.backups.forgetLibrary();
      case 'scheduleWork': return this.work.schedule(a.text ?? '', a.allowMobile === true);
      case 'workStatus': return this.work.status();
      case 'stopWorkOnce': return this.work.stopOnce(a.pause === true);
      case 'workEnter': return this.work.enter('', a.manual === true);
      case 'workLeave': return this.work.leave();
      case 'workNotify': return this.work.enableNotifications();
      case 'workProgress': return this.work.progress(a.done ?? 0, a.total ?? 0);
      case 'workActive': return this.work.active();
      case 'autoMedia': return this.backups.mediaPicker();
      case 'restoreMedia': return this.backups.restoreMedia(a.id);
      case 'forgetMedia': return this.backups.forgetMedia();
      case 'scanFolder': return this.backups.scan(a.includeFolder === true, a.includeMedia === true, a.includeLibrary === true);
      case 'wifi': {
        const caps = await connection.getNetCapabilities(await connection.getDefaultNet());
        return caps.bearerTypes.includes(connection.NetBearType.BEARER_WIFI) &&
          !caps.bearerTypes.includes(connection.NetBearType.BEARER_CELLULAR);
      }
      case 'downloads': return this.downloads.list();
      case 'cancelDownload': return this.downloads.cancel(a.id);
      case 'retryDownload': return this.downloads.retry(a.id);
      case 'uuid': return util.generateRandomUUID();
      case 'pick': return this.backups.pick(a.mode, a.append);
      case 'hash': return this.transport.hash(a);
      case 'request':
        if (a.config) return downloadDriveFile(this.context, {
          url: a.url, name: a.name, size: a.size, checksum: a.checksum, config: true
        }, () => {});
        return this.transport.request(a);
      case 'save':
        return downloadDriveFile(this.context, { url: a.url, name: a.name, size: a.size, checksum: a.checksum }, (count: number) => {
          this.controller.runJavaScript('globalThis.harmonyTransferProgress?.(' +
            JSON.stringify(a.id) + ',' + count.toString() + ')').catch(() => {});
        });
      case 'bookmarkTitle': return bookmarkHead(a.url);
      case 'open':
        if (!/^https?:\/\//.test(a.url)) throw new Error('scheme');
        this.openPage(a.url, a.userAgent ?? '', a.color ?? '#105442', a.size || 58, a.desktop === true);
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
  private pageScripts: ScriptItem[] = [];
  private progressTimer: number = -1;
  @State private downloadBadge: string = '';
  @State private downloadDetail: string = '';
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
    clearInterval(this.progressTimer);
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
    const target = this.browser;
    try {
      const result = await scanBarcode.startScanForResult(getContext(this) as common.UIAbilityContext, {
        scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true
      });
      const url = result.originalValue.trim();
      if (!/^https?:\/\/[^\s\\/@?#]+(?:[/?#][^\s\\]*)?$/i.test(url) || url.length > 8192) {
        this.getUIContext().getPromptAction().showToast({ message: '请选择有效的 HTTP 或 HTTPS 网址二维码' });
        return;
      }
      const checked = await menuRequest(this.controller, 'navigate', url);
      if (checked.url && this.pageUrl && target === this.browser) target.loadUrl(checked.url);
    } catch { /* Cancelled or no active browser. */ }
  }

  private selectWebFiles(event: OnShowFileSelectorEvent, local: boolean = false): boolean {
    if (local && event.fileSelector.getAcceptType().includes('image/*')) {
      const photos = new photoAccessHelper.PhotoSelectOptions();
      photos.MIMEType = event.fileSelector.getAcceptType().includes('video/*') ?
        photoAccessHelper.PhotoViewMIMETypes.IMAGE_VIDEO_TYPE : photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      photos.maxSelectNumber = event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode ? 100 : 1;
      new photoAccessHelper.PhotoViewPicker().select(photos)
        .then((result: photoAccessHelper.PhotoSelectResult) => event.result.handleFileList(result.photoUris))
        .catch(() => event.result.handleFileList([]));
      return true;
    }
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

  private suspendInput(): void {
    this.bridge.motion.stop();
    this.controller.runJavaScript("window.dispatchEvent(new Event('harmony-input-stop'))").catch(() => {});
  }

  onPageHide(): void {
    this.suspendInput();
  }

  aboutToDisappear(): void {
    this.bridge.motion.stop();
    this.bridge.camera.stop();
    clearInterval(this.progressTimer);
  }

  private updateProgress(): void {
    const status = this.bridge.downloads.activity();
    this.downloadBadge = status.badge;
    this.downloadDetail = status.detail;
  }

  private browser: webview.WebviewController = new webview.WebviewController();
  private bridge: Bridge = new Bridge(this.controller, getContext(this) as common.UIAbilityContext,
    (url: string, ua: string, color: string, size: number, desktop: boolean) => {
      this.browser = new webview.WebviewController();
      this.pageUA = ua;
      this.pageScripts = [];
      const scripts = ['browser-video.js', 'github-artifacts.js'];
      if (desktop) scripts.push('desktop-viewport.js');
      for (const name of scripts) {
        const bytes = getContext(this).resourceManager.getRawFileContentSync(name);
        this.pageScripts.push({ script: buffer.from(bytes).toString('utf8'), scriptRules: ['*'] });
      }
      clearInterval(this.progressTimer);
      this.updateProgress();
      this.progressTimer = setInterval(() => this.updateProgress(), 750);
      this.dotColor = color;
      this.dotSize = size;
      this.loading = true;
      this.menu = false;
      this.x = AppStorage.get<number>('browserX') ?? -12;
      this.y = AppStorage.get<number>('browserY') ?? -130;
      this.suspendInput();
      this.pageUrl = url;
    });

  private async browserBack(): Promise<void> {
    const target = this.browser;
    const handled = await videoControl(target, false);
    if (handled || !this.pageUrl || target !== this.browser) return;
    if (target.accessBackward()) target.backward();
    else this.closePage();
  }

  onBackPress(): boolean {
    if (this.pageUrl.length > 0) {
      if (this.menu) this.menu = false;
      else this.browserBack();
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
        .onShowFileSelector((event) => event ? this.selectWebFiles(event, true) : false)
        .onInterceptRequest((event) => {
          if (!event) return null;
          return this.bridge.media.intercept(event.request) ?? this.bridge.library.media.intercept(event.request) ??
            this.bridge.stream.intercept(event.request) ?? decoderResource(event.request, getContext(this));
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
            .javaScriptOnDocumentStart(this.pageScripts)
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
              if (url.includes('#ab-sha256=')) {
                try {
                  if (event.data.isRequestGesture() && event.data.getRequestMethod() === 'GET' &&
                    this.bridge.downloads.archive(this.browser.getUrl(), url)) return true;
                } catch {}
                this.getUIContext().getPromptAction().showToast({ message: '无法开始校验下载，请从对应的 Actions 页面重新选择。' });
                return true;
              }
              return !/^https?:\/\//i.test(url);
            })
          Button(this.downloadBadge || (this.loading ? '加载' : '•••'), { type: ButtonType.Circle })
            .width(this.dotSize).height(this.dotSize).fontSize(13).fontColor(dotForeground(this.dotColor)).backgroundColor(this.dotColor)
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
            BrowserMenu({
              local: this.controller,
              browser: this.browser,
              progress: this.downloadDetail,
              dismiss: () => { this.menu = false; },
              close: (tools: boolean, magnet: string) => this.closePage(tools, magnet),
              scan: () => { this.scanAddress(); }
            })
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
