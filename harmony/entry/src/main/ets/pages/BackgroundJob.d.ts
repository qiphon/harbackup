export interface BackupResult {
  message: string;
  lastCheck?: number;
  lastUpload?: number;
  pending?: number;
}

export function runScheduledBackup(text: string, allowMobile: boolean,
  perform: (action: string, payload: string) => Promise<Object>): Promise<BackupResult>;
