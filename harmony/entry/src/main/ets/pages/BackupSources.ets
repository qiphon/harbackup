import { common, wantAgent } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileShare, picker, fileUri, fileIo as fs } from '@kit.CoreFileKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { util, buffer } from '@kit.ArkTS';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { AlbumPage, albumGranted, albumPage, requestAlbum } from './Album';
import { deviceInfo } from '@kit.BasicServicesKit';

interface Selection { index: number; name: string; key?: string }
interface Picked { items: Selection[]; cancelled: boolean }
interface Granted { name: string; id: string }
interface BackupEntry { path: string; name: string }

function label(path: string): string {
  return decodeURIComponent(path.substring(path.lastIndexOf('/') + 1));
}

// The shared backup list is flat. Escape the separator so nested files with
// identical basenames remain distinct and keep their original extensions.
interface Listing { stamp: string; children: string[]; expires: number }

// Cache only names of directory entries. Re-stat each child and hash each
// file even on hits. A file edit need not change its parent directory.
async function directoryStamp(path: string): Promise<string> {
  if (deviceInfo.sdkApiVersion < 15) return '';
  const stat = await fs.lstat(path);
  if (!stat.isDirectory()) throw new Error('folder changed');
  if (!stat.mtimeNs || !stat.ctimeNs || !stat.ino) return '';
  return stat.ino.toString() + ':' + stat.mtimeNs.toString() + ':' + stat.ctimeNs.toString();
}
async function collect(root: string, cache?: Map<string, Listing>, active: () => boolean = () => true): Promise<BackupEntry[]> {
  const entries: BackupEntry[] = [];
  const base = new fileUri.FileUri(root).path;
  const pending: string[] = [''];
  while (pending.length > 0) {
    if (!active()) throw new Error('stopped');
    const directory = pending.pop() as string;
    const current = base + directory;
    const stamp = cache ? await directoryStamp(current) : '';
    const cached = cache?.get(current);
    let names: string[];
    if (cached && stamp && cached.stamp === stamp && cached.expires > Date.now()) {
      names = cached.children;
    } else {
      names = await fs.listFile(current);
      if (cache && stamp && names.length <= 2048 && (await directoryStamp(current)) === stamp) {
        if (cache.size >= 128) cache.clear();
        cache.set(current, { stamp: stamp, children: names, expires: Date.now() + 21600000 });
      }
    }
    for (const child of names) {
      if (!child || child === '.' || child === '..' || /[\\/]/.test(child)) continue;
      const relative = directory + '/' + child;
      const path = base + relative;
      const info = await fs.lstat(path);
      if (info.isDirectory()) pending.push(relative);
      if (info.isFile()) {
        const name = relative.substring(1).replace(/~/g, '~~').replace(/\//g, '~s');
        entries.push({ path: path, name: name });
      }
    }
  }
  return entries;
}

// Explicit item selection is independent of the optional live album grant.
async function gallery(mode: string): Promise<string[]> {
  const options = new photoAccessHelper.PhotoSelectOptions();
  options.MIMEType = mode === 'images' ? photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE :
    mode === 'videos' ? photoAccessHelper.PhotoViewMIMETypes.VIDEO_TYPE :
    photoAccessHelper.PhotoViewMIMETypes.IMAGE_VIDEO_TYPE;
  options.maxSelectNumber = 100;
  return (await new photoAccessHelper.PhotoViewPicker().select(options)).photoUris;
}

function policy(uri: string): fileShare.PolicyInfo[] {
  return [{ uri: uri, operationMode: fileShare.OperationMode.READ_MODE }];
}

interface SharedFolder { uri: string }
function sharedFolder(context: common.Context, uri: string): boolean {
  const store = preferences.getPreferencesSync(context, { name: 'lanLibrary' });
  for (const key of Object.keys(store.getAllSync())) {
    const value = store.getSync(key, '') as string;
    if (value && (JSON.parse(value) as SharedFolder).uri === uri) return true;
  }
  return false;
}

// The queue must survive a restart without storing paths or the short-lived
// negative file indices. A match only prioritizes work, never skips hashing.
function queueKey(path: string): string {
  const hash = cryptoFramework.createMd('SHA256');
  hash.updateSync({ data: new util.TextEncoder().encodeInto(path) });
  return buffer.from(hash.digestSync().data).toString('hex');
}

export class BackupSources {
  private context: common.Context;
  private manual: Map<number, string> = new Map();
  private automatic: Map<number, string> = new Map();
  private listings: Map<string, Listing> = new Map();
  private sequence: number = 0;
  private tree: string = '';
  private media: string[] = [];
  private libraryMode: string = 'off';
  private running: boolean = false;
  private cancelled: () => void = () => { this.running = false; };
  private canScan: () => boolean;
  constructor(context: common.Context, active: () => boolean = () => true) {
    this.canScan = active;
    this.context = context;
  }

  private settings(): preferences.Preferences {
    return preferences.getPreferencesSync(this.context, { name: 'backupSources' });
  }

  async pick(mode: string, append: boolean): Promise<Picked> {
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = mode === 'single' || mode === 'folder' ? 1 : 100;
    if (mode === 'folder') options.selectMode = picker.DocumentSelectMode.FOLDER;
    const paths = mode === 'images' || mode === 'videos' ? await gallery(mode) :
      await new picker.DocumentViewPicker(this.context as common.UIAbilityContext).select(options);
    const entries: BackupEntry[] = mode === 'folder' && paths.length ? await collect(paths[0]) :
      paths.map((path: string): BackupEntry => { return { path: path, name: label(path) }; });
    const items: Selection[] = [];
    if (entries.length && !append) this.manual.clear();
    for (const entry of entries) {
      const index = ++this.sequence;
      this.manual.set(index, entry.path);
      items.push({ index: index, name: entry.name });
    }
    return { items: items, cancelled: !items.length };
  }

  source(index: number): string {
    const path = index < 0 ? this.automatic.get(index) : this.manual.get(index);
    if (!path) throw new Error('selection');
    return path;
  }

  async forget(): Promise<boolean> {
    const store = this.settings();
    const root = store.getSync('uri', '') as string;
    this.tree = '';
    this.listings = new Map();
    this.automatic.clear();
    store.deleteSync('id');
    store.deleteSync('uri');
    await store.flush();
    if (root && !sharedFolder(this.context, root)) {
      try { await fileShare.deactivatePermission(policy(root)); } catch {}
      try { await fileShare.revokePermission(policy(root)); } catch {}
    }
    return true;
  }

  async folder(): Promise<Granted> {
    const options = new picker.DocumentSelectOptions();
    options.selectMode = picker.DocumentSelectMode.FOLDER;
    options.maxSelectNumber = 1;
    const paths = await new picker.DocumentViewPicker(this.context as common.UIAbilityContext).select(options);
    if (!paths.length) return { name: '', id: '' };
    const root = paths[0];
    const store = this.settings();
    const name = label(root) || '已授权目录';
    if (root !== store.getSync('uri', '')) await this.forget();
    this.tree = root;
    this.listings = new Map();
    this.automatic.clear();
    try {
      await fileShare.persistPermission(policy(root));
      const id = util.generateRandomUUID();
      store.putSync('uri', root);
      store.putSync('id', id);
      await store.flush();
      return { name: name, id: id };
    } catch {
      // FolderAuthorization is optional. A temporary picker grant is enough
      // to keep backing up this selection for the current app session.
      return { name: name, id: '' };
    }
  }

  async restore(id: string): Promise<string> {
    const store = this.settings();
    const uri = store.getSync('uri', '') as string;
    if (!id || !uri || id !== store.getSync('id', '')) return '';
    await fileShare.activatePermission(policy(uri));
    this.tree = uri;
    return label(uri) || '已授权目录';
  }

  async mediaPicker(): Promise<Granted> {
    const paths = await gallery('both');
    if (!paths.length) return { name: '', id: '' };
    const store = this.settings();
    const id = util.generateRandomUUID();
    store.putSync('media', paths);
    store.putSync('mediaId', id);
    await store.flush();
    this.media = paths;
    this.automatic.clear();
    return { name: paths.length.toString(), id: id };
  }

  restoreMedia(id: string): string {
    const store = this.settings();
    if (!id || id !== store.getSync('mediaId', '')) return '';
    this.media = store.getSync('media', []) as string[];
    return this.media.length ? this.media.length.toString() : '';
  }

  async forgetMedia(): Promise<boolean> {
    this.media = [];
    this.automatic.clear();
    const store = this.settings();
    store.deleteSync('mediaId');
    store.deleteSync('media');
    await store.flush();
    return true;
  }

  async library(mode: string): Promise<Granted> {
    if (!['images', 'videos', 'both'].includes(mode)) throw new Error('mode');
    if (!await requestAlbum(this.context as common.UIAbilityContext)) throw new Error('permission');
    const id = util.generateRandomUUID();
    const store = this.settings();
    store.putSync('libraryId', id);
    store.putSync('libraryMode', mode);
    await store.flush();
    this.libraryMode = mode;
    this.automatic.clear();
    return { name: mode, id: id };
  }

  restoreLibrary(id: string): string {
    const store = this.settings();
    if (!id || id !== store.getSync('libraryId', '') || !albumGranted(this.context)) return '';
    const mode = store.getSync('libraryMode', '') as string;
    if (!['images', 'videos', 'both'].includes(mode)) return '';
    this.libraryMode = mode;
    return mode;
  }

  async forgetLibrary(): Promise<boolean> {
    this.libraryMode = 'off';
    this.automatic.clear();
    const store = this.settings();
    store.deleteSync('libraryId');
    store.deleteSync('libraryMode');
    await store.flush();
    return true;
  }

  async scan(includeFolder: boolean, includeMedia: boolean, includeLibrary: boolean = false): Promise<Selection[]> {
    const root = this.tree;
    const media = this.media;
    if ((includeFolder && !root) || (includeMedia && !media.length)) throw new Error('source');
    const entries: BackupEntry[] = includeFolder ? await collect(root, this.listings, this.canScan) : [];
    if (includeMedia) {
      for (const uri of media) entries.push({ path: uri, name: label(uri) });
    }
    const mode = this.libraryMode;
    if (includeLibrary) {
      let offset: number | null = 0;
      while (offset !== null) {
        if (!this.canScan()) throw new Error('stopped');
        const page: AlbumPage = await albumPage(this.context, mode, offset, 250);
        if (mode !== this.libraryMode) throw new Error('changed');
        for (const entry of page.items) entries.push({ path: entry.path, name: entry.name });
        offset = page.next;
      }
    }
    if (this.tree !== root || this.media !== media) throw new Error('changed');
    const items: Selection[] = [];
    const seen: Set<string> = new Set();
    this.automatic.clear();
    for (const entry of entries) {
      if (items.length % 100 === 0 && !this.canScan()) throw new Error('stopped');
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      const index = -(++this.sequence);
      this.automatic.set(index, entry.path);
      items.push({ index: index, name: entry.name, key: queueKey(entry.path) });
    }
    return items;
  }

  // Retain a bounded set of opaque resumable upload IDs. Neither file names
  // nor account credentials belong in the preference store.
  async checkpoint(id: string, text?: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('id');
    const store = this.settings();
    if (text === undefined) return store.getSync(id, '') as string;
    if (text.length > 2048) throw new Error('size');
    const keys = (store.getSync('uploads', '') as string).split(',')
      .filter((key: string) => key.length > 0 && key !== id);
    if (text) {
      keys.push(id);
      store.putSync(id, text);
    } else {
      store.deleteSync(id);
    }
    if (keys.length > 32) store.deleteSync(keys[0]);
    store.putSync('uploads', keys.slice(-32).join(','));
    await store.flush();
    return '';
  }

  async begin(): Promise<boolean> {
    if (this.running) return true;
    const context = this.context as common.UIAbilityContext;
    const agent = await wantAgent.getWantAgent({
      wants: [{ bundleName: context.abilityInfo.bundleName, abilityName: context.abilityInfo.name }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 1, actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    });
    await backgroundTaskManager.startBackgroundRunning(context,
      backgroundTaskManager.BackgroundMode.DATA_TRANSFER, agent);
    this.running = true;
    if (deviceInfo.sdkApiVersion >= 15) {
      try { backgroundTaskManager.on('continuousTaskCancel', this.cancelled); } catch {}
    }
    return true;
  }

  active(): boolean { return this.running; }

  async end(): Promise<boolean> {
    if (deviceInfo.sdkApiVersion >= 15) {
      try { backgroundTaskManager.off('continuousTaskCancel', this.cancelled); } catch {}
    }
    if (this.running) {
      this.running = false;
      await backgroundTaskManager.stopBackgroundRunning(this.context as common.UIAbilityContext);
    }
    return true;
  }
}
