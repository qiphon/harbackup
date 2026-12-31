import { updateManager } from '@kit.AppGalleryKit';
import { bundleManager, common } from '@kit.AbilityKit';
import { rcp } from '@kit.RemoteCommunicationKit';
import { picker, fileIo as fs, hash } from '@kit.CoreFileKit';

const API = 'https://api.github.com/repos/qiphon/harbackup/';
const RELEASE = /^https:\/\/github\.com\/qiphon\/harbackup\/releases\/download\/v?\d+\.\d+\.\d+\/(AutoBackup-HarmonyOS|entry-default)(-signed|-unsigned)?\.hap$/i;
const ARTIFACT = /^https:\/\/nightly\.link\/qiphon\/harbackup\/actions\/artifacts\/\d+\.zip$/;
const CDN = /^https:\/\/(release-assets\.githubusercontent\.com|objects\.githubusercontent\.com|[a-z0-9-]+\.blob\.core\.windows\.net|[a-z0-9-]+\.actions\.githubusercontent\.com)\//i;

interface PackageInfo {
  name: string;
  url: string;
  size: number;
  checksum?: string;
}
interface Installed {
  version: string;
  number: number;
}
interface Metadata {
  status: number;
  body: string;
}
class Progress {
  phase: string = 'running';
  downloaded: number = 0;
  route: string = 'GitHub';
  reused: number = 0;
  networkBytes: number = 0;
  message: string = '';
}

export class Updates {
  async storeUpdate(): Promise<string> {
    try {
      const info = await updateManager.checkAppUpdate(this.context);
      if (info.updateAvailable !== updateManager.UpdateAvailableCode.LATER_VERSION_EXIST) {
        return '应用市场暂无可用更新。';
      }
      const result = await updateManager.showUpdateDialog(this.context);
      if (result === updateManager.ShowUpdateResultCode.SHOW_DIALOG_SUCCESS) {
        return '请在系统升级窗口中确认更新。';
      }
    } catch { /* Sideloaded builds may not have an AppGallery listing. */ }
    return '无法从应用市场升级，请检查应用是否已上架、签名和网络。';
  }

  progress: Progress = new Progress();
  private session?: rcp.Session;
  private context: common.UIAbilityContext;
  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  version(): Installed {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    return { version: info.versionName, number: info.versionCode };
  }

  async query(mode: string): Promise<Metadata> {
    let path = '';
    switch (mode) {
      case 'release': path = 'releases/latest'; break;
      case 'runs':
        const version = this.version().version;
        if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('version');
        path = 'actions/workflows/harmony.yml/runs?branch=release-' + version + '&status=success&per_page=20';
        break;
      case 'artifacts': path = 'actions/artifacts?name=AutoBackup-HarmonyOS-unsigned&per_page=50'; break;
      default: throw new Error('mode');
    }
    const session = rcp.createSession();
    try {
      const request = new rcp.Request(API + path, 'GET', { 'user-agent': 'HarBackup', 'accept': 'application/vnd.github+json' });
      request.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 8000, transferMs: 20000 } } };
      const result = await session.fetch(request);
      if ((result.body?.byteLength ?? 0) > 2097152) throw new Error('metadata size');
      return { status: result.statusCode, body: result.toString() ?? '' };
    } finally { session.close(); }
  }

  cancel(): boolean {
    if (this.session && this.progress.phase === 'running') {
      this.progress.phase = 'cancelled';
      this.session.cancel();
      return true;
    }
    return false;
  }

  private checkRunning(): void {
    if (this.progress.phase !== 'running') throw new Error('cancelled');
  }

  private async prepare(path: string, size: number): Promise<void> {
    // Keep only the current digest. Never persist signed redirect URLs or tokens.
    const names = await fs.listFile(this.context.cacheDir);
    for (const name of names) {
      if (!/^update-([a-f0-9]{64}\.part|[a-f0-9-]{36})$/i.test(name)) continue;
      const old = this.context.cacheDir + '/' + name;
      if (old !== path) await fs.unlink(old).catch(() => {});
    }
    if (await fs.access(path)) {
      const stat = await fs.stat(path);
      if (stat.size > size || Date.now() - stat.mtime * 1000 > 86400000) await fs.unlink(path);
      else this.progress.downloaded = stat.size;
    }
  }

  private async fetch(session: rcp.Session, app: PackageInfo, fd: number): Promise<boolean> {
    let url = app.url;
    const offset = this.progress.downloaded;
    this.progress.reused = offset;
    const range = 'bytes ' + offset + '-' + (app.size - 1) + '/' + app.size;
    for (let hop = 0; hop < 5; hop++) {
      if (hop && !CDN.test(url)) throw new Error('redirect');
      this.checkRunning();
      const headers: rcp.RequestHeaders = { 'user-agent': 'HarBackup', 'accept-encoding': 'identity' };
      if (offset) headers.range = 'bytes=' + offset + '-';
      const request = new rcp.Request(url, 'GET', headers);
      let incoming: rcp.ResponseHeaders = {};
      request.configuration = {
        transfer: { autoRedirect: false, timeout: { connectMs: 15000, transferMs: 300000 } },
        tracing: { httpEventsHandler: { onHeaderReceive: (h: rcp.ResponseHeaders) => { incoming = h; } } }
      };
      // API 12 supplies headers before data, but the status code only after fetch.
      // Never append an error page, a redirect body or an unconfirmed range.
      let restarted = false;
      let writeFailed = false;
      request.destination = async (bytes: ArrayBuffer): Promise<void> => {
        if (writeFailed || this.progress.phase !== 'running' || incoming.location) return;
        const advertised = incoming['content-range'];
        if (advertised !== undefined && advertised !== range) return;
        try {
          if (offset && !advertised && !restarted) {
            // A server ignoring Range can still send the entire file as a 200.
            if (incoming['content-length'] !== String(app.size)) return;
            await fs.truncate(fd, 0);
            this.progress.downloaded = this.progress.reused = 0;
            restarted = true;
          }
          if (this.progress.downloaded + bytes.byteLength > app.size) throw new Error('size');
          const count = await fs.write(fd, bytes, { offset: this.progress.downloaded });
          if (count !== bytes.byteLength) throw new Error('write');
          this.progress.downloaded += count;
          this.progress.networkBytes += count;
          this.progress.message = '';
        } catch {
          writeFailed = true;
          session.cancel();
        }
      };
      let result: rcp.Response;
      try {
        result = await session.fetch(request);
      } catch {
        this.checkRunning();
        if (writeFailed) throw new Error('write');
        // Only bytes confirmed written are usable after a transport interruption.
        await fs.truncate(fd, this.progress.downloaded);
        return false;
      }
      this.checkRunning();
      if (writeFailed) throw new Error('write');
      const code = result.statusCode;
      if ((code === 200 && (!offset || restarted)) ||
          (code === 206 && !restarted && result.headers['content-range'] === range)) {
        return this.progress.downloaded === app.size;
      }
      if (code === 416 || code === 206 || code === 200) {
        await fs.truncate(fd, 0);
        this.progress.downloaded = this.progress.reused = 0;
        return false;
      }
      this.progress.downloaded = restarted ? 0 : offset;
      await fs.truncate(fd, this.progress.downloaded);
      if (code >= 500 || code === 408) return false;
      if (![301, 302, 303, 307, 308].includes(code)) throw new Error('status');
      url = result.headers.location ?? '';
    }
    throw new Error('redirect limit');
  }

  private async download(session: rcp.Session, app: PackageInfo, path: string): Promise<void> {
    await this.prepare(path, app.size);
    this.progress.reused = this.progress.downloaded;
    let badDigest = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.checkRunning();
      if (this.progress.downloaded < app.size) {
        const output = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
        try {
          if (!await this.fetch(session, app, output.fd)) {
            this.progress.message = '下载中断，正在重试…';
            if (attempt < 2) await new Promise<void>(resolve => setTimeout(resolve, 500 * (attempt + 1)));
            continue;
          }
        } finally { await fs.close(output); }
      }
      this.checkRunning();
      this.progress.phase = 'verifying';
      if ((await hash.hash(path, 'sha256')).toLowerCase() === app.checksum) return;
      await fs.unlink(path);
      this.progress.downloaded = this.progress.reused = 0;
      if (badDigest || attempt === 2) throw new Error('digest');
      badDigest = true;
      this.progress.phase = 'running';
      this.progress.message = '校验失败，正在重新下载…';
    }
    throw new Error('download');
  }

  // A development HAP may be unsigned. Export the verified artifact without
  // unpacking it, executing it, or starting a package installer.
  async save(app: PackageInfo): Promise<boolean> {
    const archive = ARTIFACT.test(app.url);
    if (this.session || !(archive || RELEASE.test(app.url)) || !app.checksum || !/^[\da-f]{64}$/.test(app.checksum) ||
        !Number.isSafeInteger(app.size) || app.size < 4 || app.size > 536870912) throw new Error('package');
    const path = this.context.cacheDir + '/update-' + app.checksum + '.part';
    const session = rcp.createSession();
    this.session = session;
    this.progress = new Progress();
    if (archive) this.progress.route = 'nightly.link';
    let discard = false;
    try {
      await this.download(session, app, path);
      this.progress.phase = 'saving';
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [archive ? 'AutoBackup-HarmonyOS-unsigned.zip' : app.url.substring(app.url.lastIndexOf('/') + 1)];
      const paths = await new picker.DocumentViewPicker(this.context).save(options);
      if (!paths.length) { discard = true; return false; }
      const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        await fs.copyFile(path, file.fd);
        if ((await fs.stat(file.fd)).size !== app.size) throw new Error('size');
      } catch {
        fs.truncateSync(file.fd, 0);
        throw new Error('save');
      } finally { await fs.close(file); }
      discard = true;
      return true;
    } catch {
      if (this.progress.phase === 'cancelled') {
        discard = true;
        return false;
      }
      this.progress.message = this.progress.phase === 'verifying' ? '升级包校验失败，请重新下载。'
        : this.progress.phase === 'saving' ? '保存失败，请检查存储空间后重试。'
        : '下载未完成，请检查网络和存储空间，重试时将尝试续传。';
      this.progress.phase = 'failed';
      throw new Error(this.progress.message);
    } finally {
      session.close();
      if (discard) await fs.unlink(path).catch(() => {});
      this.session = undefined;
    }
  }
}
