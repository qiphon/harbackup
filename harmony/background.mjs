import { createCommands } from './commands.mjs'

// The extension has no DOM, UI picker or localStorage. The only sources it
// can use are already-authorized IDs restored by the native provider. Extra
// cloud vaults remain in ArkWeb and are synchronized by the foreground scan.
export async function runScheduledBackup(text, allowMobile, perform) {
  const { folder } = JSON.parse(text)
  const values = new Map([['backup.schedule.v1', text], ['backup.allowMobile', String(allowMobile)]])
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key, String(value)),
    removeItem: key => values.delete(key)
  }
  const invoke = createCommands(async (action, args = {}) => perform(action, JSON.stringify(args)), storage, true)
  const status = await invoke('baidu_auth_status')
  if (status.status !== 'connected' || status.error) return {message:'请打开应用检查百度网盘授权。'}
  const {message,lastCheck,lastUpload,pending} = await invoke('media_backup', {folder, mode:'check', worker:true, defer:false})
  return {message,lastCheck,lastUpload,pending}
}
