import { promptAction } from '@kit.ArkUI';
import { DownloadFolder } from './DownloadFolder';
import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { archiveLink, ArchiveDownload } from './ActionArchive';

const MAX_HISTORY = 48;
const MAX_RETRIES = 8;
const MAX_CACHE = 512 * 1024 * 1024;
const RETRY_TTL = 24 * 60 * 60 * 1000;

interface Activity {
  badge: string;
  detail: string;
}

function readable(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1048576).toFixed(1) + ' MiB';
}

class Progress {
  id: string = '';
  name: string = '';
  status: string = 'downloading';
  received: number = 0;
  total: number | null = null;
  detail: string = '';
}

class Job {
  progress: Progress = new Progress();
  path: string;
  item?: webview.WebDownloadItem;
  archive?: ArchiveDownload;
  complete: boolean = false;
  deferred: number = 0;
  constructor(item: webview.WebDownloadItem | undefined, root: string) {
    this.item = item;
    this.progress.id = item?.getGuid() ?? util.generateRandomUUID();
    this.progress.name = item?.getSuggestedFileName().replace(/[\\/]/g, '_').slice(0, 180) || 'download';
    this.path = root + '/web-' + util.generateRandomUUID();
  }
}

// Keep ArkWeb download objects and authenticated URLs inside the native process.
export class Downloads {
  delegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private jobs: Map<string, Job> = new Map();
  private saving: Promise<void> = Promise.resolve();
  private context: common.UIAbilityContext;
  private folder?: DownloadFolder;

  private started(): void {
    try { promptAction.showToast({ message: '下载中', duration: 2000 }); } catch { /* Page closed. */ }
  }

  constructor(context: common.UIAbilityContext, folder?: DownloadFolder) {
    this.folder = folder;
    this.context = context;
    this.removeOrphans().catch(() => {});
    this.delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      if (this.jobs.has(item.getGuid())) return;
      const job = new Job(item, this.context.cacheDir);
      this.jobs.set(job.progress.id, job);
      try { item.start(job.path); this.started(); }
      catch { job.progress.status = 'failed'; this.defer(job); }
    });
    this.delegate.onDownloadUpdated((item: webview.WebDownloadItem) => {
      const job = this.jobs.get(item.getGuid());
      if (!job || job.progress.status !== 'downloading') return;
      job.item = item;
      job.progress.received = item.getReceivedBytes();
      job.progress.total = item.getTotalBytes() > 0 ? item.getTotalBytes() : null;
    });
    this.delegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      const job = this.jobs.get(item.getGuid());
      if (!job || job.complete || job.progress.status === 'expired') return;
      job.item = item;
      job.progress.received = item.getReceivedBytes();
      if (job.progress.status !== 'cancelled') {
        job.progress.status = 'failed';
        job.progress.detail = '下载错误 ' + item.getLastErrorCode().toString();
      }
      this.defer(job);
    });
    this.delegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      const job = this.jobs.get(item.getGuid());
      if (!job || job.progress.status !== 'downloading') return;
      job.progress.received = item.getReceivedBytes();
      job.complete = true;
      job.item = undefined;
      this.enqueue(job);
    });
  }

  archive(page: string, address: string): boolean {
    const file = archiveLink(page, address);
    if (!file) return false;
    const job = new Job(undefined, this.context.cacheDir);
    const active = Array.from(this.jobs.values()).filter((entry: Job) => entry.archive !== undefined);
    if (active.length >= 2) throw new Error('busy');
    job.progress.name = file.name;
    const transfer = new ArchiveDownload();
    job.archive = transfer;
    this.jobs.set(job.progress.id, job);
    this.started();
    transfer.receive(file, job.path, (count: number, total: number | null) => {
      job.progress.received = count;
      job.progress.total = total;
    }).then(() => {
      job.archive = undefined;
      job.complete = true;
      this.enqueue(job);
    }).catch(() => {
      job.archive = undefined;
      job.progress.status = 'expired';
      job.progress.detail = 'Actions ZIP 下载已中断或校验未通过，请在原网页重试。';
      fs.unlink(job.path).catch(() => {});
      this.trim();
    });
    return true;
  }

  // Retry IDs are process-local. Only remove files named by this component.
  private async removeOrphans(): Promise<void> {
    const names = await fs.listFile(this.context.cacheDir);
    const active = new Set<string>();
    this.jobs.forEach((job: Job) => { active.add(job.path); });
    for (const name of names) {
      if (!/^web-[0-9a-f-]{36}(\.crdownload)?$/i.test(name)) continue;
      const path = this.context.cacheDir + '/' + name;
      if (!active.has(path.replace(/\.crdownload$/, ''))) await fs.unlink(path).catch(() => {});
    }
  }

  private defer(job: Job): void {
    job.deferred = Date.now();
    this.trim();
  }

  private trim(): void {
    const pending: Job[] = [];
    const history: Job[] = [];
    const seeds: Job[] = [];
    this.jobs.forEach((job: Job) => {
      if (job.deferred) pending.push(job);
      else if (job.progress.status === 'saved' && this.isSeed(job)) seeds.push(job);
      else if (job.progress.status === 'saved' || job.progress.status === 'expired') history.push(job);
    });
    pending.sort((a: Job, b: Job) => b.deferred - a.deferred);
    let bytes = 0;
    const cutoff = Date.now() - RETRY_TTL;
    for (let index = 0; index < pending.length; index++) {
      const job = pending[index];
      if (index < MAX_RETRIES && job.deferred > cutoff && bytes + job.progress.received <= MAX_CACHE) {
        bytes += job.progress.received;
        continue;
      }
      job.item = undefined;
      job.deferred = 0;
      job.progress.status = 'expired';
      job.progress.detail = '临时文件已清理，请回到原网页重新下载。';
      fs.unlink(job.path).catch(() => {});
      fs.unlink(job.path + '.crdownload').catch(() => {});
      history.push(job);
    }
    for (const old of seeds.slice(0, -8)) {
      this.jobs.delete(old.progress.id);
      fs.unlink(old.path).catch(() => {});
    }
    for (const old of history.slice(0, -MAX_HISTORY)) this.jobs.delete(old.progress.id);
  }

  seed(id: string): string {
    const job = this.jobs.get(id);
    if (!job || job.progress.status !== 'saved' || !this.isSeed(job))
      throw new Error('seed unavailable');
    return job.path;
  }

  private isSeed(job: Job): boolean {
    return /\.torrent$/i.test(job.progress.name) && job.progress.received > 0 &&
      job.progress.received <= 4194304;
  }

  activity(): Activity {
    const active: Progress[] = [];
    this.jobs.forEach((job: Job) => {
      if (job.progress.status === 'downloading' || job.progress.status === 'saving') active.push(job.progress);
    });
    if (!active.length) return { badge: '', detail: '' };
    const item = active[active.length - 1];
    const total = item.total;
    const badge = item.status === 'saving' ? '保存' :
      total ? Math.min(100, Math.floor(item.received * 100 / total)) + '%' : '下载';
    const detail = (active.length > 1 ? active.length + ' 项进行中 · ' : '') +
      item.name + ' · ' + readable(item.received) + (total ? ' / ' + readable(total) : '');
    return { badge, detail };
  }

  list(): Progress[] {
    this.trim();
    const records: Progress[] = [];
    this.jobs.forEach((job: Job) => { records.push(job.progress); });
    return records.reverse();
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (job?.archive) {
      job.archive.cancel();
      return true;
    }
    if (!job || !job.item || job.progress.status !== 'downloading') throw new Error('inactive');
    job.item.cancel();
    job.progress.status = 'cancelled';
    this.defer(job);
    return true;
  }

  retry(id: string): boolean {
    this.trim();
    const job = this.jobs.get(id);
    if (!job || !['cancelled','failed'].includes(job.progress.status)) throw new Error('inactive');
    job.progress.detail = '';
    job.deferred = 0;
    if (job.complete) {
      this.enqueue(job);
    } else {
      if (!job.item) throw new Error('inactive');
      job.progress.status = 'downloading';
      try {
        webview.WebDownloadManager.setDownloadDelegate(this.delegate);
        webview.WebDownloadManager.resumeDownload(job.item);
        this.started();
      }
      catch {
        job.progress.status = 'failed';
        job.progress.detail = '网页会话已失效，请回到原网页重新下载。';
        this.defer(job);
      }
    }
    return true;
  }

  private enqueue(job: Job): void {
    job.progress.status = 'saving';
    this.saving = this.saving.then(() => this.save(job));
  }

  private async save(job: Job): Promise<void> {
    try {
      const automatic = await this.folder?.save(job.path, job.progress.name).catch(() => '');
      if (automatic) {
        job.progress.name = automatic;
        job.progress.detail = '已保存至下载目录。';
      } else {
        const config = new picker.DocumentSaveOptions();
        config.newFileNames = [job.progress.name];
        const paths = await new picker.DocumentViewPicker(this.context).save(config);
        if (!paths.length) {
          job.progress.status = 'cancelled';
          job.progress.detail = '已取消保存，可重试选择位置。';
          this.defer(job);
          return;
        }
        const output = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
        try { await fs.copyFile(job.path, output.fd); }
        finally { await fs.close(output); }
      }
      job.progress.status = 'saved';
      if (!this.isSeed(job)) fs.unlink(job.path).catch(() => {});
      this.trim();
    } catch {
      job.progress.status = 'failed';
      job.progress.detail = '保存文件失败，请重试。';
      this.defer(job);
    }
  }
}
