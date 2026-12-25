import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { picker, fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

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
  item: webview.WebDownloadItem;
  complete: boolean = false;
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
  private context: common.UIAbilityContext;
  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      const job = new Job(item, this.context.cacheDir);
      this.jobs.set(job.progress.id, job);
      try { item.start(job.path); }
      catch { job.progress.status = 'failed'; }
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
      if (!job || job.complete) return;
      job.item = item;
      if (job.progress.status !== 'cancelled') {
        job.progress.status = 'failed';
        job.progress.detail = '下载错误 ' + item.getLastErrorCode().toString();
      }
    });
    this.delegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      const job = this.jobs.get(item.getGuid());
      if (!job || job.progress.status !== 'downloading') return;
      job.progress.received = item.getReceivedBytes();
      job.complete = true;
      this.save(job);
    });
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
    const records: Progress[] = [];
    this.jobs.forEach((job: Job) => { records.push(job.progress); });
    return records.reverse();
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.progress.status !== 'downloading') throw new Error('inactive');
    job.item.cancel();
    job.progress.status = 'cancelled';
    return true;
  }

  retry(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || !['cancelled','failed'].includes(job.progress.status)) throw new Error('inactive');
    job.progress.detail = '';
    if (job.complete) {
      this.save(job);
    } else {
      job.progress.status = 'downloading';
      try { webview.WebDownloadManager.resumeDownload(job.item); }
      catch {
        job.progress.status = 'failed';
        job.progress.detail = '网页会话已失效，请回到原网页重新下载。';
      }
    }
    return true;
  }

  private async save(job: Job): Promise<void> {
    job.progress.status = 'saving';
    try {
      const config = new picker.DocumentSaveOptions();
      config.newFileNames = [job.progress.name];
      const paths = await new picker.DocumentViewPicker(this.context).save(config);
      if (!paths.length) {
        job.progress.status = 'cancelled';
        job.progress.detail = '已取消保存，可重试选择位置。';
        return;
      }
      const output = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try { await fs.copyFile(job.path, output.fd); }
      finally { await fs.close(output); }
      job.progress.status = 'saved';
      if (!this.isSeed(job)) fs.unlink(job.path).catch(() => {});
      else {
        const seeds: Job[] = [];
        this.jobs.forEach((item: Job) => {
          if (item.progress.status === 'saved' && this.isSeed(item)) seeds.push(item);
        });
        for (const old of seeds.slice(0, -8)) {
          this.jobs.delete(old.progress.id);
          fs.unlink(old.path).catch(() => {});
        }
      }
    } catch {
      job.progress.status = 'failed';
      job.progress.detail = '保存文件失败，请重试。';
    }
  }
}
