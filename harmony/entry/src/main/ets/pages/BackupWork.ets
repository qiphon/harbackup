import { common, Want, wantAgent } from '@kit.AbilityKit';
import { workScheduler } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BackupResult } from './BackgroundJob';

const JOB = 4101;
const HOUR = 3600000;
const PLAN = '/backup-schedule.json';
const RUN = '/backup-active.json';
const STOP = '/backup-stop';
const PAUSE = '/backup-pause.json';
const RESULT = '/backup-result.json';

interface Sources {
  id?: string;
  mediaId?: string;
  libraryId?: string;
  folder: string;
  mode?: string;
}
export interface BackupPlan {
  text: string;
  allowMobile: boolean;
  revision: string;
}
interface Activity {
  token: string;
  revision: string;
  background: boolean;
  time: number;
}
interface Pause {
  revision: string;
  resumeAfter: number;
}
interface Summary extends BackupResult {
  revision: string;
  updatedAt: number;
  inProgress: boolean;
}
interface WorkStatus {
  running: boolean;
  notifications: boolean;
  message: string;
  lastCheck: number;
  lastUpload: number;
  pending?: number;
  updatedAt: number;
  resumeAfter: number;
}

// The extension may run after process death, with no ArkWeb instance. Publish
// small private state files by atomic replacement to avoid stale cached grants.
function load(context: common.Context, key: string): string {
  try { return fs.readTextSync(context.filesDir + key); } catch { return ''; }
}
function save(context: common.Context, key: string, text: string): void {
  const path = context.filesDir + key;
  const temp = path + '.new';
  const file = fs.openSync(temp, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
  try {
    const bytes = new util.TextEncoder().encodeInto(text);
    if (fs.writeSync(file.fd, bytes.buffer as ArrayBuffer) !== bytes.byteLength) throw new Error('write');
  } finally { fs.closeSync(file); }
  fs.renameSync(temp, path);
}
function plan(context: common.Context): BackupPlan | undefined {
  try { return JSON.parse(load(context, PLAN)) as BackupPlan; } catch { return undefined; }
}
function activity(context: common.Context): Activity | undefined {
  try { return JSON.parse(load(context, RUN)) as Activity; } catch { return undefined; }
}
function resumeAfter(context: common.Context, revision: string): number {
  try {
    const pause = JSON.parse(load(context, PAUSE)) as Pause;
    if (revision && revision === pause.revision && pause.resumeAfter > Date.now()) return pause.resumeAfter;
  } catch { /* No user pause for this schedule. */ }
  return 0;
}
function pauseOnce(context: common.Context, revision: string): void {
  if (!revision || revision !== plan(context)?.revision) return;
  const pause: Pause = { revision, resumeAfter: Date.now() + HOUR };
  save(context, PAUSE, JSON.stringify(pause));
}
function sameScope(a: Sources, b: Sources): boolean {
  return a.id === b.id && a.mediaId === b.mediaId && a.libraryId === b.libraryId &&
    a.mode === b.mode && a.folder === b.folder;
}

export function workRevision(work: workScheduler.WorkInfo): string {
  const parameters = work.parameters;
  if (!parameters) return '';
  const value = parameters['revision'];
  return typeof value === 'string' ? value : '';
}

export function scheduledPlan(context: common.Context, work: workScheduler.WorkInfo): BackupPlan | undefined {
  const value = plan(context);
  if (work.workId === JOB && value?.revision && value.revision === workRevision(work)) return value;
  return undefined;
}

// EntryAbility is exported. Ignore untrusted launch parameters and stale actions.
// A notification can only stop the run whose unpredictable token it carries.
export function stopFromNotification(context: common.Context, want: Want): void {
  if (!want.parameters) return;
  const token = want.parameters['backupStop'];
  const state = activity(context);
  if (typeof token !== 'string' || !token || !state || state.token !== token) return;
  // Persist before waking ArkWeb. A pending queue must not immediately restart
  // this scan on a cold launch, even after the extension releases its lock.
  try { pauseOnce(context, state.revision); } catch { /* Still cancel the active token. */ }
  try { save(context, STOP, token); } catch { /* Private storage unavailable. */ }
}

function notifications(): boolean {
  try { return notificationManager.isNotificationEnabledSync(); } catch { return false; }
}

export class BackupWork {
  private context: common.Context;
  private lock?: fs.File;
  private token: string = '';
  private revision: string = '';
  private lastNotice: number = 0;
  private notice = Promise.resolve();
  private change: number = 0;

  constructor(context: common.Context) {
    this.context = context;
  }

  async schedule(text: string, allowMobile: boolean): Promise<boolean> {
    const generation = ++this.change;
    const previous = plan(this.context);
    let saved = false;
    try {
      let revision = '';
      if (text) {
        const selection = JSON.parse(text) as Sources;
        if (!selection.folder || !(selection.id || selection.mediaId || selection.libraryId) ||
          text.length > 16384) throw new Error('schedule');
        const keep = previous && previous.allowMobile === allowMobile &&
          sameScope(JSON.parse(previous.text) as Sources, selection);
        revision = keep && previous ? previous.revision : util.generateRandomUUID();
      }
      // Invalidate stale callbacks before contacting the system service.
      if (previous && revision !== previous.revision) this.stopOnce();
      const next: BackupPlan = { text, allowMobile, revision };
      save(this.context, PLAN, text ? JSON.stringify(next) : '');
      saved = true;
      let registered: workScheduler.WorkInfo | undefined;
      try { registered = await workScheduler.getWorkStatus(JOB); } catch { /* No active job. */ }
      if (this.change !== generation) return false;
      if (registered) {
        if (text && workRevision(registered) === revision) return true;
        workScheduler.stopWork(registered, true);
      }
      if (!text) return true;
      // WorkInfo persists across reboots. Only a random revision is sent to
      // WorkScheduler; the selected sources stay in app-private storage.
      const job: workScheduler.WorkInfo = {
        workId: JOB, abilityName: 'BackupExtension', bundleName: this.context.applicationInfo.name,
        isPersisted: true, isRepeat: true, repeatCycleTime: HOUR,
        networkType: allowMobile ? workScheduler.NetworkType.NETWORK_TYPE_ANY :
          workScheduler.NetworkType.NETWORK_TYPE_WIFI,
        parameters: { 'revision': revision }
      };
      workScheduler.startWork(job);
      return true;
    } catch {
      // Keep the current foreground revision (including its user pause) if
      // the OS rejects a valid job. Old jobs still fail the revision check.
      if (!saved && this.change === generation) {
        try { save(this.context, PLAN, ''); } catch { /* Storage unavailable. */ }
      }
      return false;
    }
  }

  // Exclusive descriptor ownership covers both JS/ArkTS contexts. The OS
  // releases it if either the application or the extension is terminated.
  enter(revision: string = '', manual: boolean = false): boolean {
    if (this.lock) return false;
    try {
      const file = fs.openSync(this.context.filesDir + '/backup.lock', fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE);
      try {
        file.tryLock(true);
        const current = plan(this.context)?.revision ?? '';
        if (revision && current !== revision) throw new Error('changed');
        if (resumeAfter(this.context, current)) {
          if (revision || !manual) throw new Error('paused');
          save(this.context, PAUSE, '');
        }
        const state: Activity = {
          token: util.generateRandomUUID(), revision: current, background: !!revision, time: Date.now()
        };
        save(this.context, RUN, JSON.stringify(state));
        this.lock = file;
        this.token = state.token;
        this.revision = revision;
        this.lastNotice = 0;
        return true;
      } catch { fs.closeSync(file); }
    } catch { /* The owner of the other scan retains the lock. */ }
    return false;
  }

  active(): boolean {
    return !!this.lock && load(this.context, STOP) !== this.token &&
      (!this.revision || this.revision === plan(this.context)?.revision);
  }

  stopOnce(pause: boolean = false): boolean {
    const state = activity(this.context);
    if (pause) pauseOnce(this.context, plan(this.context)?.revision ?? '');
    if (state && (state.background || pause)) save(this.context, STOP, state.token);
    return true;
  }

  async enableNotifications(): Promise<boolean> {
    if (!notifications()) {
      try { await notificationManager.requestEnableNotification(this.context as common.UIAbilityContext); }
      catch { return false; }
    }
    return notifications();
  }

  private async notify(token: string, text: string): Promise<void> {
    if (!this.active() || this.token !== token || !notifications()) return;
    const action = await wantAgent.getWantAgent({
      wants: [{ bundleName: this.context.applicationInfo.name, abilityName: 'EntryAbility',
        parameters: { 'backupStop': token } }],
      requestCode: JOB, actionType: wantAgent.OperationType.START_ABILITY,
      actionFlags: [wantAgent.WantAgentFlags.CANCEL_PRESENT_FLAG, wantAgent.WantAgentFlags.CONSTANT_FLAG]
    });
    if (!this.active() || this.token !== token) return;
    const request: notificationManager.NotificationRequest = {
      id: JOB, isAlertOnce: true, isOngoing: true, distributedOption: { isDistributed: false }, tapDismissed: false,
      autoDeletedTime: Date.now() + (this.revision ? 120000 : HOUR),
      content: { notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: { title: 'AutoBackup 自动备份', text } },
      actionButtons: [{ title: '停止本次', wantAgent: action }]
    };
    await notificationManager.publish(request);
  }

  progress(done: number, total: number, pending?: number, lastUpload?: number): boolean {
    if (!this.active()) return false;
    if (this.lastNotice && Date.now() - this.lastNotice < 1000) return true;
    this.lastNotice = Date.now();
    const text = total > 0 ? '已处理 ' + done + ' / ' + total + ' 项' : '正在检查备份范围…';
    if (this.revision) this.record({ message: text, pending, lastUpload }, true);
    const token = this.token;
    this.notice = this.notice.then(() => this.notify(token, text)).catch(() => {});
    return true;
  }

  private previous(revision: string): Summary | undefined {
    try {
      const summary = JSON.parse(load(this.context, RESULT)) as Summary;
      if (revision && summary.revision === revision) return summary;
    } catch { /* No previous task. */ }
    return undefined;
  }

  record(result: BackupResult, inProgress: boolean = false): void {
    const previous = this.previous(this.revision);
    const summary: Summary = {
      revision: this.revision, message: result.message, updatedAt: Date.now(), inProgress,
      lastCheck: Math.max(previous?.lastCheck ?? 0, result.lastCheck ?? 0),
      lastUpload: Math.max(previous?.lastUpload ?? 0, result.lastUpload ?? 0),
      pending: result.pending ?? previous?.pending
    };
    try { save(this.context, RESULT, JSON.stringify(summary)); } catch { /* Best-effort status. */ }
  }

  status(): WorkStatus {
    const state = activity(this.context);
    const revision = plan(this.context)?.revision ?? '';
    const result: WorkStatus = {
      running: !!state?.background && Date.now() - state.time < 120000,
      notifications: notifications(), lastCheck: 0, lastUpload: 0, message: '',
      updatedAt: 0, resumeAfter: resumeAfter(this.context, revision)
    };
    const summary = this.previous(revision);
    if (summary) {
      result.message = summary.message;
      result.lastCheck = summary.lastCheck ?? 0;
      result.lastUpload = summary.lastUpload ?? 0;
      result.pending = summary.pending;
      result.updatedAt = summary.updatedAt ?? result.lastCheck;
      if (!result.running && summary.inProgress) result.message = '后台任务已中断，等待下次检查。';
    }
    if (result.resumeAfter) result.message = '已停止本次自动备份，下次检查将继续。';
    return result;
  }

  async leave(): Promise<boolean> {
    const lock = this.lock;
    if (!lock) return true;
    this.lock = undefined;
    try {
      await this.notice;
      await notificationManager.cancel(JOB).catch(() => {});
    } finally {
      try { fs.unlinkSync(this.context.filesDir + RUN); } catch {}
      fs.closeSync(lock);
    }
    return true;
  }
}
