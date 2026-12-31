import { webview } from '@kit.ArkWeb';
import { util } from '@kit.ArkTS';
import { MediaRanges } from './MediaRanges';

interface PendingRead {
  timer: number;
  resolve: (bytes: ArrayBuffer) => void;
  reject: (error: Error) => void;
}

// ArkWeb asks for bounded ranges via the same opaque, local-only URL scheme
// as drive playback. No temporary copy or listening HTTP port is needed.
export class LibraryPlayback {
  media: MediaRanges = new MediaRanges();
  private controller: webview.WebviewController;
  private pending: Map<number, PendingRead> = new Map();
  private ticket: string = '';
  private next: number = 0;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  open(name: string, size: number): string {
    this.close(this.ticket);
    this.ticket = this.media.openLibrary(size, name, (id: string, offset: number) => this.read(id, offset));
    return this.ticket;
  }

  close(id: string): void {
    if (this.ticket !== id) return;
    this.ticket = '';
    this.media.close(id);
    this.pending.forEach((job: PendingRead) => {
      clearTimeout(job.timer);
      job.reject(new Error('closed'));
    });
    this.pending.clear();
  }

  private read(id: string, offset: number): Promise<ArrayBuffer> {
    if (id !== this.ticket) return Promise.reject(new Error('closed'));
    const part = ++this.next;
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const timer = setTimeout(() => this.reply(id, part, ''), 20000);
      this.pending.set(part, { timer, resolve, reject });
      this.controller.runJavaScript('globalThis.harmonyReadVideo(' + JSON.stringify(id) + ',' +
        part + ',' + offset + ')').catch(() => this.reply(id, part, ''));
    });
  }

  reply(id: string, part: number, text: string): void {
    const job = this.pending.get(part);
    if (this.ticket !== id || !job) return;
    this.pending.delete(part);
    clearTimeout(job.timer);
    try {
      if (!text || text.length > 1398104) throw new Error('block');
      job.resolve(new util.Base64Helper().decodeSync(text).buffer as ArrayBuffer);
    } catch {
      job.reject(new Error('missing video block'));
    }
  }
}
