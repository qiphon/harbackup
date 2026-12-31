import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { preferences, uniformTypeDescriptor } from '@kit.ArkData';
import { filePreview } from '@kit.PreviewKit';
import { picker, fileUri, fileIo as fs, Environment } from '@kit.CoreFileKit';

// The browser never sees the granted URI and cannot choose the parent directory.
export class DownloadFolder {
  private context: common.UIAbilityContext;
  private settings: preferences.Preferences;
  constructor(context: common.UIAbilityContext) {
    this.context = context;
    this.settings = preferences.getPreferencesSync(context, { name: 'browserDownloads' });
  }

  private uri(): string {
    return this.settings.getSync('root', '') as string;
  }

  async configure(mode: string): Promise<boolean> {
    if (mode === 'choose') {
      const options = new picker.DocumentSaveOptions();
      options.pickerMode = picker.DocumentPickerMode.DOWNLOAD;
      const roots = await new picker.DocumentViewPicker(this.context).save(options);
      if (!roots.length) return false;
      if (!roots[0].startsWith('file://')) throw new Error('download folder');
      this.settings.putSync('root', roots[0]);
    } else if (mode === 'clear') {
      this.settings.deleteSync('root');
    } else return this.uri() !== '';
    await this.settings.flush();
    return this.uri() !== '';
  }

  async open(): Promise<boolean> {
    const options = new picker.DocumentSelectOptions();
    let root = this.uri();
    if (!root) {
      try { root = fileUri.getUriFromPath(Environment.getUserDownloadDir()); } catch { /* Phone picker default. */ }
    }
    if (root) {
      try {
        await this.context.startAbility({ action: 'ohos.want.action.viewData', uri: root,
          type: 'inode/directory', bundleName: 'com.huawei.hmos.filemanager' });
        return true;
      } catch { options.defaultFilePathUri = root; }
    }
    options.maxSelectNumber = 1;
    const files = await new picker.DocumentViewPicker(this.context).select(options);
    if (!files.length) return true;
    const uri = files[0];
    if (!await filePreview.canPreview(this.context, uri)) return false;
    let mime = 'application/octet-stream';
    try {
      const ext = new fileUri.FileUri(uri).name.split('.').pop();
      const type = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension('.' + ext);
      mime = uniformTypeDescriptor.getTypeDescriptor(type).mimeTypes[0] || mime;
    } catch { /* Let the system previewer determine the format. */ }
    await filePreview.openPreview(this.context, { uri: uri, mimeType: mime });
    return true;
  }

  // Called serially. Never truncate a conflicting file, including a symlink.
  async save(path: string, name: string): Promise<string> {
    const root = this.uri();
    if (!root) return '';
    const base = new fileUri.FileUri(root).path.replace(/\/+$/, '');
    if (!base || !base.startsWith('/')) return '';
    const safe = name.replace(/[\\/%:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_')
      .trim().replace(/^\.+/, '').replace(/[. ]+$/, '') || 'download';
    const dot = safe.lastIndexOf('.');
    const ext = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : '';
    const stem = Array.from(safe.slice(0, safe.length - ext.length)).slice(0, 42).join('');
    const temp = base + '/.' + util.generateRandomUUID() + '.part';
    const out = await fs.open(temp, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.NOFOLLOW);
    let published = false;
    try {
      try { await fs.copyFile(path, out.fd); }
      finally { await fs.close(out); }
      for (let attempt = 0; attempt < 100; attempt++) {
        if (root !== this.uri()) return '';
        const file = stem + (attempt ? ' (' + attempt + ')' : '') + ext;
        try {
          await fs.moveFile(temp, base + '/' + file, 1);
          published = true;
          return file;
        } catch (error) {
          if ((error as BusinessError).code !== 13900015) throw new Error('publish');
        }
      }
      return '';
    } finally {
      if (!published) await fs.unlink(temp).catch(() => {});
    }
  }
}
