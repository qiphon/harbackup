import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { fileShare, fileUri, fileIo as fs, picker } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { AlbumEntry, albumGranted, albumPage, albumThumbnail, checkAlbumItem, requestAlbum } from './Album';

const pageSize = 60;
const chunk = 256 * 1024;
const album = 'album';
const base64 = new util.Base64Helper();
const video = /\.(mp4|mov|m4v|webm|3gpp?|mkv|avi|wmv|flv|mpeg|mpg|ts|m2ts)$/i;
const photo = /\.(jpe?g|png|webp|gif|heif|heic|bmp|avif)$/i;

interface Request {
  op: string;
  kind: string;
  persistent: boolean;
  root: string;
  key: string;
  offset: number;
  bytes: number;
}
interface Grant { key: string; name: string; persistent: boolean }
interface Root { uri: string; path: string; inode: string }
interface Entry extends AlbumEntry { folder: boolean; inode: string; stamp?: string }
interface Row {
  key: string;
  name: string;
  bytes: number;
  folder: boolean;
  video: boolean;
  thumbnail: boolean;
}
interface Page { items: Row[]; next: number | null }
interface DirectoryPage { entries: Entry[]; next: number | null }
interface CachedPage { root: string; parent: string; offset: number; entries: Map<string, Entry> }

function policy(uri: string): fileShare.PolicyInfo[] {
  return [{ uri: uri, operationMode: fileShare.OperationMode.READ_MODE }];
}

function display(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/g, '_').trim();
}

function token(): string {
  return util.generateRandomUUID().replace(/-/g, '').toLowerCase();
}

// Recheck each ancestor before touching a listed item. A parent directory may
// have become a symbolic link while a peer had the old page open.
async function checkDirectory(root: Root, path: string): Promise<fs.Stat> {
  let current = root.path;
  let stat = await fs.lstat(current);
  if (!stat.isDirectory() || stat.ino.toString() !== root.inode) throw new Error('changed');
  if (path === current) return stat;
  if (!path.startsWith(current + '/')) throw new Error('outside');
  for (const name of path.substring(current.length + 1).split('/')) {
    if (!name || name === '.' || name === '..') throw new Error('path');
    current += '/' + name;
    stat = await fs.lstat(current);
    if (!stat.isDirectory()) throw new Error('changed');
  }
  return stat;
}

function checkStamp(entry: Entry, stat: fs.Stat): void {
  const stamp = [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.mtime, stat.ctime, stat.size].join(':');
  if (entry.stamp && entry.stamp !== stamp) throw new Error('changed');
  entry.stamp = stamp;
}

async function openFile(root: Root, entry: Entry): Promise<fs.File> {
  if (root.uri !== album) {
    await checkDirectory(root, entry.path.substring(0, entry.path.lastIndexOf('/')));
  }
  const file = await fs.open(entry.path,
    root.uri === album ? fs.OpenMode.READ_ONLY : fs.OpenMode.READ_ONLY | fs.OpenMode.NOFOLLOW);
  try {
    const stat = await fs.stat(file.fd);
    if (!stat.isFile() || stat.size !== entry.bytes) throw new Error('size');
    checkStamp(entry, stat);
    if (root.uri !== album && (stat.ino.toString() !== entry.inode || stat.mtime !== entry.modified ||
      file.path !== entry.path)) throw new Error('changed');
    return file;
  } catch {
    await fs.close(file);
    throw new Error('file changed');
  }
}

async function directoryPage(root: Root, parent: Entry | undefined, offset: number): Promise<DirectoryPage> {
  const path = parent ? parent.path : root.path;
  const parentStat = await checkDirectory(root, path);
  if (parent && (!parent.folder || parentStat.ino.toString() !== parent.inode)) throw new Error('changed');
  const names = (await fs.listFile(path)).sort();
  const entries: Entry[] = [];
  for (const name of names.slice(offset, offset + pageSize)) {
    if (!name || name === '.' || name === '..' || /[\\/\x00]/.test(name)) continue;
    const child = path + '/' + name;
    try {
      const stat = await fs.lstat(child);
      if (!stat.isDirectory() && !stat.isFile()) continue;
      entries.push({ path: child, name: name, inode: stat.ino.toString(), folder: stat.isDirectory(),
        bytes: stat.isFile() ? stat.size : 0, video: stat.isFile() && video.test(name), modified: stat.mtime });
    } catch { /* A child may have been moved since the directory was listed. */ }
  }
  return { entries: entries, next: names.length > offset + pageSize ? offset + pageSize : null };
}

async function picture(root: Root, entry: Entry): Promise<image.PixelMap> {
  if (!photo.test(entry.name)) throw new Error('format');
  const file = await openFile(root, entry);
  try {
    const source = image.createImageSource(file.fd);
    try {
      const size = (await source.getImageInfo()).size;
      const scale = Math.min(1, 384 / Math.max(size.width, size.height));
      return await source.createPixelMap({ desiredSize: {
        width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale))
      } });
    } finally { await source.release(); }
  } finally { await fs.close(file); }
}

async function jpeg(pixels: image.PixelMap): Promise<string> {
  try {
    const packer = image.createImagePacker();
    try {
      const data = await packer.packToData(pixels, { format: 'image/jpeg', quality: 82, bufferSize: 1048576 });
      if (!data.byteLength || data.byteLength > 1048576) throw new Error('thumbnail');
      return base64.encodeToStringSync(new Uint8Array(data));
    } finally { await packer.release(); }
  } finally { await pixels.release(); }
}

export class LanLibrary {
  private context: common.UIAbilityContext;
  private store: preferences.Preferences;
  private roots: Map<string, Root> = new Map();
  private pages: CachedPage[] = [];

  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.store = preferences.getPreferencesSync(context, { name: 'lanLibrary' });
  }

  private async choose(a: Request): Promise<Grant | boolean> {
    const key = token();
    const root: Root = { uri: album, path: '', inode: '' };
    let name = '已授权的照片和视频';
    let persistent = a.persistent === true;
    if (a.kind === 'photos') {
      if (!await requestAlbum(this.context)) throw new Error('album');
    } else if (a.kind === 'files') {
      const options = new picker.DocumentSelectOptions();
      options.selectMode = picker.DocumentSelectMode.FOLDER;
      options.maxSelectNumber = 1;
      const paths = await new picker.DocumentViewPicker(this.context).select(options);
      if (!paths.length) return false;
      root.uri = paths[0];
      root.path = new fileUri.FileUri(root.uri).path.replace(/\/+$/, '');
      if (!root.path.startsWith('/')) throw new Error('folder');
      const stat = await fs.lstat(root.path);
      if (!stat.isDirectory()) throw new Error('folder');
      root.inode = stat.ino.toString();
      name = display(root.path.substring(root.path.lastIndexOf('/') + 1)) || '共享文件夹';
      if (persistent) {
        try { await fileShare.persistPermission(policy(root.uri)); }
        catch { persistent = false; }
      }
    } else throw new Error('kind');
    if (persistent) {
      this.store.putSync(key, JSON.stringify(root));
      await this.store.flush();
    }
    this.roots.set(key, root);
    return { key: key, name: name, persistent: persistent };
  }

  private async restore(key: string): Promise<boolean> {
    const saved = this.store.getSync(key, '') as string;
    if (!saved) return false;
    const root = JSON.parse(saved) as Root;
    try {
      if (root.uri === album) {
        if (!albumGranted(this.context)) return false;
      } else {
        await fileShare.activatePermission(policy(root.uri));
        await checkDirectory(root, root.path);
      }
      if (this.store.getSync(key, '') !== saved) return false;
      this.roots.set(key, root);
      return true;
    } catch { return false; }
  }

  private async release(key: string): Promise<boolean> {
    this.roots.delete(key);
    this.pages = this.pages.filter((page: CachedPage) => page.root !== key);
    const saved = this.store.getSync(key, '') as string;
    if (!saved) return true;
    this.store.deleteSync(key);
    await this.store.flush();
    // Persisted policies belong to the app. Do not revoke another paired
    // device's grant or the user's automatic backup of the same folder.
    const uri = (JSON.parse(saved) as Root).uri;
    if (uri === album) return true;
    if (preferences.getPreferencesSync(this.context, { name: 'backupSources' }).getSync('uri', '') === uri) return true;
    for (const other of Object.keys(this.store.getAllSync())) {
      const value = this.store.getSync(other, '') as string;
      if (value && (JSON.parse(value) as Root).uri === uri) return true;
    }
    try { await fileShare.deactivatePermission(policy(uri)); } catch {}
    try { await fileShare.revokePermission(policy(uri)); } catch {}
    return true;
  }

  private find(root: string, key: string): Entry {
    for (const page of this.pages) {
      if (page.root === root) {
        const entry = page.entries.get(key);
        if (entry) return entry;
      }
    }
    throw new Error('revoked');
  }

  private async page(root: Root, a: Request): Promise<Page> {
    const rows: Entry[] = [];
    let next: number | null = null;
    if (root.uri === album) {
      if (a.key) throw new Error('directory');
      const list = await albumPage(this.context, 'both', a.offset, pageSize);
      next = list.next;
      for (const item of list.items) {
        rows.push({ path: item.path, name: item.name, bytes: item.bytes, folder: false, inode: '',
          video: item.video, modified: item.modified });
      }
    } else {
      const parent = a.key ? this.find(a.root, a.key) : undefined;
      const list = await directoryPage(root, parent, a.offset);
      next = list.next;
      for (const item of list.entries) rows.push(item);
    }
    if (this.roots.get(a.root) !== root) throw new Error('revoked');
    const previous = this.pages.findIndex((page: CachedPage) =>
      page.root === a.root && page.parent === a.key && page.offset === a.offset);
    const old = previous < 0 ? undefined : this.pages.splice(previous, 1)[0];
    const page: CachedPage = { root: a.root, parent: a.key, offset: a.offset, entries: new Map() };
    const items: Row[] = [];
    for (const entry of rows) {
      const name = display(entry.name);
      if (!name || name === '.' || name === '..' || !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < 0) continue;
      let key = '';
      old?.entries.forEach((item: Entry, id: string) => {
        if (item.path === entry.path && item.bytes === entry.bytes && item.modified === entry.modified &&
          item.inode === entry.inode && item.folder === entry.folder) key = id;
      });
      if (!key) key = token();
      page.entries.set(key, entry);
      items.push({ key: key, name: name, bytes: entry.bytes, folder: entry.folder, video: entry.video,
        thumbnail: !entry.folder && (root.uri === album || photo.test(name)) });
    }
    if (this.pages.length >= 128) this.pages.shift();
    this.pages.push(page);
    return { items: items, next: next };
  }

  private async data(root: Root, a: Request): Promise<string> {
    const entry = this.find(a.root, a.key);
    if (entry.folder) throw new Error('directory');
    if (a.op === 'libraryThumbnail') {
      const pixels = root.uri === album ? await albumThumbnail(this.context, entry) : await picture(root, entry);
      return jpeg(pixels);
    }
    if (a.op !== 'libraryRead' || entry.bytes !== a.bytes || a.offset > entry.bytes) throw new Error('range');
    if (root.uri === album && !entry.stamp) await checkAlbumItem(this.context, entry);
    const file = await openFile(root, entry);
    try {
      const bytes = new ArrayBuffer(Math.min(chunk, entry.bytes - a.offset));
      if (bytes.byteLength && await fs.read(file.fd, bytes, { offset: a.offset }) !== bytes.byteLength) {
        throw new Error('incomplete');
      }
      checkStamp(entry, await fs.stat(file.fd));
      return base64.encodeToStringSync(new Uint8Array(bytes));
    } finally { await fs.close(file); }
  }

  async perform(input: Object): Promise<Object> {
    const a = input as Request;
    if (a.op === 'libraryChoose') return this.choose(a);
    if (!/^[a-f0-9]{32}$/.test(a.root)) throw new Error('root');
    if (a.op === 'libraryRestore') return this.restore(a.root);
    if (a.op === 'libraryRelease') return this.release(a.root);
    const root = this.roots.get(a.root);
    if (!root || (root.uri === album && !albumGranted(this.context))) throw new Error('revoked');
    if (a.op !== 'libraryThumbnail' && (!Number.isSafeInteger(a.offset) || a.offset < 0)) throw new Error('offset');
    if (a.op === 'libraryPage') return this.page(root, a);
    const data = await this.data(root, a);
    if (this.roots.get(a.root) !== root || (root.uri === album && !albumGranted(this.context))) throw new Error('revoked');
    return data;
  }
}
