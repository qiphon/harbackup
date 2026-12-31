import { common } from '@kit.AbilityKit';
import { connection } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { Args, BackupTransport } from './BackupTransport';
import { BackupResult, runScheduledBackup } from './BackgroundJob';

interface WorkerArgs extends Args {
  pending?: number;
  lastUpload?: number;
}

// The system extension has a deliberately narrow interface. No new grants,
// picker activity, desktop calls or user-visible WebView are possible here.
export async function runBackup(context: common.Context, text: string, allowMobile: boolean,
  active: () => boolean,
  progress: (done: number, total: number, pending?: number, lastUpload?: number) => void): Promise<BackupResult> {
  const transport = new BackupTransport(context, active);
  const sources = transport.backups;
  return runScheduledBackup(text, allowMobile, async (action: string, payload: string): Promise<Object> => {
    if (!active()) throw new Error('stopped');
    const a = JSON.parse(payload) as WorkerArgs;
    switch (action) {
      case 'credentials': return transport.credentials(action, a);
      case 'wifi': {
        const caps = await connection.getNetCapabilities(await connection.getDefaultNet());
        return caps.bearerTypes.includes(connection.NetBearType.BEARER_WIFI) &&
          !caps.bearerTypes.includes(connection.NetBearType.BEARER_CELLULAR);
      }
      case 'workActive': return active();
      case 'workProgress': progress(a.done ?? 0, a.total ?? 0, a.pending, a.lastUpload); return true;
      case 'workEnter': case 'workLeave': case 'scheduleWork':
      case 'backupBegin': case 'backupActive': case 'backupEnd': return true;
      case 'restoreFolder': return sources.restore(a.id);
      case 'restoreMedia': return sources.restoreMedia(a.id);
      case 'restoreLibrary': return sources.restoreLibrary(a.id);
      // A temporary background permission failure must not erase a grant.
      case 'forgetFolder': case 'forgetMedia': case 'forgetLibrary': return false;
      case 'scanFolder': return sources.scan(a.includeFolder === true, a.includeMedia === true, a.includeLibrary === true);
      case 'backupQueue': return transport.queue(a.id, a.text);
      case 'uploadCheckpoint': return sources.checkpoint(a.id, a.text);
      case 'hash': return transport.hash(a);
      case 'request': return transport.request(a);
      case 'uuid': return util.generateRandomUUID();
      default: throw new Error('unsupported work action');
    }
  });
}
