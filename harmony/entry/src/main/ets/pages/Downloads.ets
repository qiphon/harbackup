import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

const MAX_HISTORY = 48;
const MAX_RETRIES = 8;
const MAX_CACHE = 512 * 1024 * 1024;
const RETRY_TTL = 24 * 60 * 60 * 1000;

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
  complete: boolean = false;
  deferred: number = 0;
  constructor(item: webview.WebDownloadItem, root: string) {
    this.item = item;
    this.progress.id = item.getGuid();
    this.progress.name = item.getSuggestedFileName().replace(/[\\/]/g, '_').slice(0, 180) || 'download';
    this.path = root + '/web-' + util.generateRandomUUID();
  }
}

// Keep ArkWeb download objects and authenticated URLs inside the native process.
export class Downloads {
  delegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private jobs: Map<string, Job> = new Map();
  private saving: Promise<void> = Promise.resolve();
  private context: common.UIAbilityContext;
  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.removeOrphans().catch(() => {});
    this.delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      const job = new Job(item, this.context.cacheDir);
      this.jobs.set(job.progress.id, job);
      try { item.start(job.path); }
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

  list(): Progress[] {
    this.trim();
    const records: Progress[] = [];
    this.jobs.forEach((job: Job) => { records.push(job.progress); });
    return records.reverse();
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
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
      try { webview.WebDownloadManager.resumeDownload(job.item); }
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
