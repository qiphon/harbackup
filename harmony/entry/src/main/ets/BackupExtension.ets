import { workScheduler, WorkSchedulerExtensionAbility } from '@kit.BackgroundTasksKit';
import { BackupWork, scheduledPlan, workRevision } from './pages/BackupWork';
import { BackupResult } from './pages/BackgroundJob';
import { runBackup } from './pages/BackgroundRunner';

// A periodic work window is short. Stop starting new operations before the
// system deadline and let resumable transfers continue on the next wake.
const WINDOW = 105000;

export default class BackupExtension extends WorkSchedulerExtensionAbility {
  private activeRevision: string = '';
  private interrupted: boolean = false;

  onWorkStart(work: workScheduler.WorkInfo): void {
    if (this.activeRevision) return;
    const plan = scheduledPlan(this.context, work);
    if (!plan) return;
    this.activeRevision = plan.revision;
    this.interrupted = false;
    this.run(work, plan.revision, plan.text, plan.allowMobile).catch(() => {});
  }

  onWorkStop(work: workScheduler.WorkInfo): void {
    if (this.activeRevision && this.activeRevision === workRevision(work)) this.interrupted = true;
  }

  private async run(work: workScheduler.WorkInfo, revision: string, text: string, allowMobile: boolean): Promise<void> {
    const task = new BackupWork(this.context);
    const deadline = Date.now() + WINDOW;
    const active = (): boolean => !this.interrupted && Date.now() < deadline && task.active();
    try {
      if (!task.enter(revision)) return;
      let result: BackupResult = { message: '后台自动备份中断，请检查网络、授权和备份范围。' };
      try {
        task.progress(0, 0);
        result = await runBackup(this.context, text, allowMobile, active,
          (done: number, total: number, pending?: number, lastUpload?: number) => {
            if (active()) task.progress(done, total, pending, lastUpload);
          });
      } finally {
        if (!active()) {
          result.message = task.status().resumeAfter ? '已停止本次自动备份，下次检查将继续。' :
            '后台运行已中断，未完成项目将在下次检查时继续。';
          result.lastCheck = undefined;
        }
        task.record(result);
      }
    } finally {
      await task.leave();
      this.activeRevision = '';
      if (!this.interrupted && scheduledPlan(this.context, work)) {
        try { workScheduler.stopWork(work, false); } catch { /* Already stopped by the scheduler. */ }
      }
    }
  }
}
