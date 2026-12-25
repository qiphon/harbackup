import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { Downloads } from './Downloads';

interface FileArgs {
  id: string;
  kind: string;
  op: string;
  data: string;
  offset: number;
  size: number;
  name: string;
}

const limit = 131072;
const codec = new util.Base64Helper();

// No tracker, torrent title or path component is used as a sandbox path.
export class TorrentFiles {
  private context: common.UIAbilityContext;
  private downloads: Downloads;

  constructor(context: common.UIAbilityContext, downloads: Downloads) {
    this.context = context;
    this.downloads = downloads;
  }

  private async save(path: string, a: FileArgs): Promise<boolean> {
    const config = new picker.DocumentSaveOptions();
    config.newFileNames = [a.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-120)];
    const paths = await new picker.DocumentViewPicker(this.context).save(config);
    if (paths.length === 0) return false;
    const input = await fs.open(path, fs.OpenMode.READ_ONLY);
    try {
      if (a.offset + a.size > (await fs.stat(input.fd)).size) throw new Error('range');
      const output = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        for (let pos = 0; pos < a.size; pos += limit) {
          const n = Math.min(limit, a.size - pos);
          const bytes = new ArrayBuffer(n);
          if (await fs.read(input.fd, bytes, { offset: a.offset + pos }) !== n ||
            await fs.write(output.fd, bytes) !== n) throw new Error('content');
        }
        return true;
      } catch {
        fs.truncateSync(output.fd, 0);
        throw new Error('save');
      } finally { await fs.close(output); }
    } finally { await fs.close(input); }
  }

  async perform(input: Object): Promise<Object> {
    const a = input as FileArgs;
    const browser = a.kind === 'browser';
    if (browser) {
      if (a.op !== 'read') throw new Error('seed');
    } else if (!/^[0-9a-f]{40}$/.test(a.id) || !['data','seed','info'].includes(a.kind)) {
      throw new Error('invalid');
    }
    const prefix = this.context.filesDir + '/bt-' + a.id + '-';
    const path = browser ? this.downloads.seed(a.id) : prefix + a.kind;
    if (a.op === 'delete') {
      for (const kind of ['data', 'info', 'seed']) {
        if (await fs.access(prefix + kind)) await fs.unlink(prefix + kind);
      }
      return true;
    }
    const max = a.kind === 'data' ? 8796093022208 : 4194304;
    if (!Number.isSafeInteger(a.offset) || a.offset < 0 || a.offset > max) throw new Error('offset');
    if (a.op === 'write') {
      if (a.data.length > 174764) throw new Error('content');
      const bytes = codec.decodeSync(a.data);
      if (bytes.length > limit || a.offset + bytes.length > max) throw new Error('content');
      const file = await fs.open(path, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE |
        (a.offset === 0 ? fs.OpenMode.TRUNC : 0));
      try {
        if (await fs.write(file.fd, bytes.buffer, { offset: a.offset }) !== bytes.length) throw new Error('size');
        return true;
      } finally { await fs.close(file); }
    }
    if (!Number.isSafeInteger(a.size) || a.size < 0 || a.offset + a.size > max) throw new Error('length');
    if (a.op === 'export' && a.kind === 'data') return this.save(path, a);
    if (a.op !== 'read' || a.size > limit) throw new Error('operation');
    const file = await fs.open(path, fs.OpenMode.READ_ONLY);
    try {
      const bytes = new ArrayBuffer(a.size);
      const n = await fs.read(file.fd, bytes, { offset: a.offset });
      return n ? codec.encodeToStringSync(new Uint8Array(bytes.slice(0, n))) : '';
    } finally { await fs.close(file); }
  }
}
