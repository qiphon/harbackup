import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { picker, fileIo as fs, hash } from '@kit.CoreFileKit';
import { rcp } from '@kit.RemoteCommunicationKit';

interface RemoteFile {
  url: string;
  name: string;
  size: number;
  checksum?: string;
  config?: boolean;
}

const BAIDU = /^https:\/\/(?:[a-z0-9-]+\.)*(?:baidu|baidupcs)\.com\/[^\s\\#\x00-\x1f\x7f]+$/i;

const PART = 1024 * 1024;
const LANES = 4;

interface DownloadPart {
  start: number;
  bytes: ArrayBuffer;
}

// Resolve redirects explicitly. An error page or a partial download must never
// replace a user-selected document, even if its HTTP headers look plausible.
async function receive(session: rcp.Session, file: RemoteFile,
  write: (bytes: ArrayBuffer, offset: number) => Promise<void>, part?: DownloadPart): Promise<void> {
  const length = part ? part.bytes.byteLength : file.size;
  const range = part ? part.start + '-' + (part.start + length - 1) : '';
  const outgoing: rcp.RequestHeaders = { 'user-agent': 'pan.baidu.com', 'accept-encoding': 'identity' };
  if (range) outgoing.range = 'bytes=' + range;
  let url = file.url;
  for (let hop = 0; hop < 6; hop++) {
    if (!BAIDU.test(url)) throw new Error('redirect');
    const request = new rcp.Request(url, 'GET', outgoing);
    let headers: rcp.ResponseHeaders = {};
    request.configuration = {
      transfer: { autoRedirect: false, timeout: { connectMs: 15000, transferMs: 3600000 } },
      tracing: { httpEventsHandler: { onHeaderReceive: (h: rcp.ResponseHeaders) => { headers = h; } } }
    };
    let count = 0;
    let failed = false;
    request.destination = async (bytes: ArrayBuffer): Promise<void> => {
      if (failed || headers.location) return;
      try {
        if (bytes.byteLength > length - count) throw new Error('size');
        if (part) new Uint8Array(part.bytes).set(new Uint8Array(bytes), count);
        else await write(bytes, count);
        count += bytes.byteLength;
      } catch {
        failed = true;
        session.cancel(request);
      }
    };
    const response = await session.fetch(request);
    if (failed) throw new Error('write');
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      url = response.headers.location ?? '';
      continue;
    }
    if (count !== length || response.statusCode !== (part ? 206 : 200)) throw new Error('download');
    if (part && response.headers['content-range'] !== 'bytes ' + range + '/' + file.size) throw new Error('range');
    return;
  }
  throw new Error('redirect limit');
}

async function transfer(file: RemoteFile, fd: number, progress: (count: number) => void): Promise<void> {
  const session = rcp.createSession();
  let notified = 0;
  const write = async (bytes: ArrayBuffer, offset: number): Promise<void> => {
    if (await fs.write(fd, bytes, { offset }) !== bytes.byteLength) throw new Error('write');
    const now = Date.now();
    if (now - notified >= 500 || offset + bytes.byteLength === file.size) {
      notified = now;
      progress(offset + bytes.byteLength);
    }
  };
  try {
    if (!file.config && file.size >= PART * LANES && /^[a-f0-9]{32}$/i.test(file.checksum ?? '')) {
      let start = 0;
      while (start < file.size) {
        const parts: DownloadPart[] = [];
        const jobs: Promise<boolean>[] = [];
        while (start < file.size && parts.length < LANES) {
          const part: DownloadPart = { start, bytes: new ArrayBuffer(Math.min(PART, file.size - start)) };
          parts.push(part);
          jobs.push(receive(session, file, write, part).then(() => true).catch(() => false));
          start += part.bytes.byteLength;
        }
        // Drain the entire batch before retrying. Only verified batches enter the private cache.
        if ((await Promise.all(jobs)).includes(false)) {
          await fs.truncate(fd, 0);
          progress(0);
          return await receive(session, file, write);
        }
        for (const part of parts) await write(part.bytes, part.start);
      }
    } else {
      await receive(session, file, write);
    }
  } finally { session.close(); }
}

export async function downloadDriveFile(context: common.UIAbilityContext, file: RemoteFile,
  progress: (count: number) => void): Promise<boolean | string> {
  if (!Number.isSafeInteger(file.size) || file.size < 0 || (file.config && file.size > 4194304)) throw new Error('size');
  const path = context.cacheDir + '/drive-' + util.generateRandomUUID() + '.part';
  const pending = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
  try {
    try { await transfer(file, pending.fd, progress); }
    finally { await fs.close(pending); }
    if (file.checksum && (await hash.hash(path, 'md5')).toLowerCase() !== file.checksum.toLowerCase()) throw new Error('checksum');
    if (file.config) return await fs.readText(path);

    const options = new picker.DocumentSaveOptions();
    options.newFileNames = [file.name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^[ .]+|[ .]+$/g, '') || 'download'];
    const paths = await new picker.DocumentViewPicker(context).save(options);
    if (!paths.length) return false;
    const output = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      await fs.copyFile(path, output.fd);
      if ((await fs.stat(output.fd)).size !== file.size) throw new Error('save');
      return true;
    } catch {
      fs.truncateSync(output.fd, 0);
      throw new Error('save');
    } finally { await fs.close(output); }
  } finally { await fs.unlink(path).catch(() => {}); }
}
