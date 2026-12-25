import { bundleManager, common } from '@kit.AbilityKit';
import { rcp } from '@kit.RemoteCommunicationKit';
import { picker, fileIo as fs, hash } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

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
}

export class Updates {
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
      case 'runs': path = 'actions/workflows/harmony.yml/runs?branch=main&status=success&per_page=20'; break;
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

  private async fetch(session: rcp.Session, app: PackageInfo, path: string): Promise<void> {
    let url = app.url;
    for (let hop = 0; hop < 5; hop++) {
      if (hop && !CDN.test(url)) throw new Error('redirect');
      if (this.progress.phase !== 'running') throw new Error('cancelled');
      this.progress.downloaded = 0;
      const request = new rcp.Request(url, 'GET', { 'user-agent': 'HarBackup', 'accept-encoding': 'identity' });
      request.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 15000, transferMs: 300000 } } };
      const output = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      let failed = false;
      try {
        request.destination = (bytes: ArrayBuffer): void => {
          if (failed) return;
          try {
            if (this.progress.downloaded + bytes.byteLength > app.size || this.progress.phase !== 'running') throw new Error('size');
            const count = fs.writeSync(output.fd, bytes);
            if (count !== bytes.byteLength) throw new Error('write');
            this.progress.downloaded += count;
          } catch {
            failed = true;
            session.cancel();
          }
        };
        const result = await session.fetch(request);
        if (failed || this.progress.phase !== 'running') throw new Error('download');
        if (result.statusCode === 200 && this.progress.downloaded === app.size) return;
        if (![301, 302, 303, 307, 308].includes(result.statusCode)) throw new Error('status');
        url = result.headers['location'] ?? '';
      } finally { await fs.close(output); }
    }
    throw new Error('redirect limit');
  }

  // A development HAP may be unsigned. Export the verified artifact without
  // unpacking it, executing it, or starting a package installer.
  async save(app: PackageInfo): Promise<boolean> {
    const archive = ARTIFACT.test(app.url);
    if (this.session || !(archive || RELEASE.test(app.url)) || !app.checksum || !/^[\da-f]{64}$/.test(app.checksum) ||
        !Number.isSafeInteger(app.size) || app.size < 4 || app.size > 536870912) throw new Error('package');
    const path = this.context.cacheDir + '/update-' + util.generateRandomUUID();
    const session = rcp.createSession();
    this.session = session;
    this.progress = new Progress();
    if (archive) this.progress.route = 'nightly.link';
    try {
      await this.fetch(session, app, path);
      this.progress.phase = 'verifying';
      if ((await hash.hash(path, 'sha256')).toLowerCase() !== app.checksum) throw new Error('digest');
      this.progress.phase = 'saving';
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [archive ? 'AutoBackup-HarmonyOS-unsigned.zip' : app.url.substring(app.url.lastIndexOf('/') + 1)];
      const paths = await new picker.DocumentViewPicker(this.context).save(options);
      if (!paths.length) return false;
      const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        await fs.copyFile(path, file.fd);
        if ((await fs.stat(file.fd)).size !== app.size) throw new Error('size');
      } catch {
        fs.truncateSync(file.fd, 0);
        throw new Error('save');
      } finally { await fs.close(file); }
      return true;
    } finally {
      this.session = undefined;
      session.close();
      await fs.unlink(path).catch(() => {});
    }
  }
}
