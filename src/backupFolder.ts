// Keep this in sync with baidu_netdisk::backup_directory. Each segment is
// relative to /apps, including the name of the Netdisk application itself.
export function backupFolderName(value: string): string | undefined {
  if (typeof value !== "string") return;
  const folder = value.trim();
  if (folder.split("/").some(part => !part || part === "." || part === ".." || part !== part.trim()
    || /[\\:*?"<>|\u0000-\u001f\u007f-\u009f]/.test(part))) return;
  return folder;
}

export const backupFolderHint = "请输入有效的网盘备份目录，例如 autobackup/aaa，无需填写 /apps/。";
