import { rcp } from '@kit.RemoteCommunicationKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util, buffer } from '@kit.ArkTS';

export interface CloudArgs {
  url: string;
  index: number;
  size: number;
  body?: string;
  operation?: string;
  authorization?: string;
  awsDate?: string;
  startByte?: number;
  stamp?: string;
}

interface SourceInfo {
  size: number;
  stamp: string;
  version?: string;
}

interface Reply {
  status: number;
  body: string;
}

// Only use the URI from the native selection map. Return a fingerprint, not
// the file path or unbounded file data, to the local WebView.
async function info(path: string, fd: number, fingerprint: boolean): Promise<SourceInfo> {
  const stat = await fs.stat(fd);
  if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 1) throw new Error('size');
  // A cheap guard for every fragment. It is never used for deduplication.
  const metadata = cryptoFramework.createMd('SHA256');
  const value = JSON.stringify([path, stat.size.toString(), stat.mtime.toString()]);
  await metadata.update({ data: new util.TextEncoder().encodeInto(value) });
  const stamp = buffer.from((await metadata.digest()).data).toString('hex');
  if (!fingerprint) return { size: stat.size, stamp: stamp };

  // Hash the source identity and bytes, even when an editor preserves mtime.
  const md = cryptoFramework.createMd('SHA256');
  const identity = JSON.stringify([path, stat.size.toString()]);
  await md.update({ data: new util.TextEncoder().encodeInto(identity) });
  const block = new ArrayBuffer(Math.min(stat.size, 4 * 1024 * 1024));
  let offset = 0;
  while (offset < stat.size) {
    const count = Math.min(block.byteLength, stat.size - offset);
    const read = await fs.read(fd, block, { offset: offset, length: count });
    if (read < 1 || read > count) throw new Error('read');
    await md.update({ data: new Uint8Array(block, 0, read) });
    offset += read;
  }
  const after = await fs.stat(fd);
  if (after.size !== stat.size || after.mtime !== stat.mtime) throw new Error('source changed');
  return { size: stat.size, stamp: stamp, version: buffer.from((await md.digest()).data).toString('hex') };
}

async function send(req: rcp.Request): Promise<Reply> {
  req.configuration = { transfer: { autoRedirect: false, timeout: { connectMs: 20000, transferMs: 480000 } } };
  const session = rcp.createSession();
  try {
    const response = await session.fetch(req);
    const status = response.statusCode;
    if (status < 200 || status >= 300) return { status: status, body: '' };
    if (req.method === 'PUT') return { status: status, body: '' };
    if (!response.body || response.body.byteLength > 262144) throw new Error('cloud reply');
    return { status: status, body: response.toString() ?? '' };
  } catch {
    // Preserve a transport failure separately from a local file error.
    return { status: 0, body: '' };
  } finally {
    session.close();
  }
}

export async function cloudRequest(a: CloudArgs, path: string): Promise<Object> {
  if (a.operation !== 'stat' && (!/^https:\/\/[^\s\\/@?#]+\/[^\s\\#]*$/.test(a.url) || /[\r\n]/.test(a.authorization ?? ''))) {
    throw new Error('origin');
  }
  const headers: rcp.RequestHeaders = {};
  if (a.authorization) headers['authorization'] = a.authorization;
  if (a.operation === 'oauth') {
    if (!/^https:\/\/(login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/(devicecode|token)|openapi\.baidu\.com\/oauth\/2\.0\/token)$/.test(a.url)) {
      throw new Error('oauth');
    }
    headers['content-type'] = 'application/x-www-form-urlencoded';
    return send(new rcp.Request(a.url, 'POST', headers, a.body));
  }
  if (a.operation === 'session') {
    if (!a.url.startsWith('https://graph.microsoft.com/v1.0/me/drive/root:/')) throw new Error('graph');
    headers['content-type'] = 'application/json';
    return send(new rcp.Request(a.url, 'POST', headers, a.body));
  }
  if ((a.operation !== 'put' && a.operation !== 'stat') || !path || a.index >= 0) throw new Error('source');
  const file = await fs.open(path, fs.OpenMode.READ_ONLY);
  try {
    const current = await info(path, file.fd, a.operation === 'stat');
    if (a.operation === 'stat') return current;
    if (current.stamp !== a.stamp || current.size !== a.size) throw new Error('source changed');
    headers['content-type'] = 'application/octet-stream';
    if (a.startByte !== undefined) {
      // Pre-authorized Graph upload URLs must not receive the bearer token.
      const offset = a.startByte;
      if (a.authorization || !Number.isSafeInteger(offset) || offset < 0 || offset >= a.size) {
        throw new Error('fragment');
      }
      const count = Math.min(5 * 1024 * 1024, a.size - offset);
      const bytes = new ArrayBuffer(count);
      if (await fs.read(file.fd, bytes, { offset: offset, length: count }) !== count) throw new Error('read');
      headers['content-range'] = 'bytes ' + offset + '-' + (offset + count - 1) + '/' + a.size;
      return await send(new rcp.Request(a.url, 'PUT', headers, bytes));
    }
    if (a.awsDate) {
      if (!/^\d{8}T\d{6}Z$/.test(a.awsDate)) throw new Error('date');
      headers['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD';
      headers['x-amz-date'] = a.awsDate;
    }
    headers['content-length'] = String(a.size);
    return await send(new rcp.Request(a.url, 'PUT', headers, new rcp.UploadFromFile(file)));
  } finally {
    await fs.close(file);
  }
}
