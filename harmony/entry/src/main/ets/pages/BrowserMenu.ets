import { webview } from '@kit.ArkWeb';
import { Bookmark, menuRequest, videoControl } from './BrowserTools';

@Component
export struct BrowserMenu {
  local!: webview.WebviewController;
  browser!: webview.WebviewController;
  dismiss!: () => void;
  close!: (tools: boolean, magnet: string) => void;
  scan!: () => void;
  @Prop progress: string;
  @State private address: string = '';
  @State private current: string = '';
  @State private items: Bookmark[] = [];
  @State private mode: string = 'navigation';
  @State private name: string = '';
  @State private category: string = '';
  @State private message: string = '';
  @State private busy: boolean = false;
  private editing: string = '';
  private active: boolean = true;

  aboutToAppear(): void {
    this.current = this.browser.getUrl();
    this.address = this.current;
    this.update('list');
  }

  aboutToDisappear(): void {
    this.active = false;
  }

  private async update(action: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const result = await menuRequest(this.local, action, this.editing, this.name, this.category);
      if (!this.active) return;
      if (!result.items) throw new Error('bookmarks');
      this.items = result.items;
      if (action !== 'list') {
        this.mode = 'navigation';
        this.message = action === 'remove' ? '书签已删除' : '书签已保存';
      }
    } catch {
      this.message = '无法读取或保存书签，请检查网址和本机存储。';
    } finally {
      this.busy = false;
    }
  }

  private async go(input: string): Promise<void> {
    const address = input.trim();
    if (/^magnet:\?/i.test(address) && address.length <= 8192) {
      this.close(false, address);
      return;
    }
    try {
      const result = await menuRequest(this.local, 'navigate', address);
      if (!this.active) return;
      if (!result.url || !/^https?:\/\//.test(result.url)) throw new Error('url');
      this.browser.loadUrl(result.url);
      this.dismiss();
    } catch { this.message = '请输入有效的 HTTP 或 HTTPS 网址。'; }
  }

  private has(url: string): boolean {
    return this.items.some((item: Bookmark) => item.url === url);
  }

  private edit(url: string): void {
    const item = this.items.find((entry: Bookmark) => entry.url === url);
    this.editing = url;
    this.name = (item?.title || (url === this.browser.getUrl() ? this.browser.getTitle() : '') || url).slice(0,120);
    this.category = item?.category ?? '';
    this.message = '';
    this.mode = 'edit';
  }

  private async toggleVideo(): Promise<void> {
    const changed = await videoControl(this.browser, true);
    if (!this.active) return;
    if (changed) this.dismiss();
    else this.message = '当前页面没有可全屏播放的视频。';
  }

  private remove(): void {
    AlertDialog.show({
      title: '删除书签？',
      message: this.name || this.editing,
      primaryButton: { value: '取消', action: () => {} },
      secondaryButton: { value: '删除', action: () => {
        if (this.active) this.update('remove');
      } }
    });
  }

  build() {
    Scroll() {
      Column({ space: 10 }) {
        if (this.mode === 'navigation') {
          Row({ space: 6 }) {
            TextInput({ text: this.address, placeholder: '输入网址' }).layoutWeight(1)
              .accessibilityText('网址').maxLength(8192).enterKeyType(EnterKeyType.Go)
              .onChange((v: string) => { this.address = v; }).onSubmit(() => this.go(this.address))
            Button('前往').onClick(() => this.go(this.address))
          }
          Row({ space: 6 }) {
            Button('后退').layoutWeight(1).enabled(this.browser.accessBackward())
              .onClick(() => { this.dismiss(); this.browser.backward(); })
            Button('前进').layoutWeight(1).enabled(this.browser.accessForward())
              .onClick(() => { this.dismiss(); this.browser.forward(); })
            Button('刷新').layoutWeight(1).onClick(() => { this.dismiss(); this.browser.refresh(); })
          }
          if (this.progress) {
            Text(this.progress).fontSize(14).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          Row({ space: 6 }) {
            Button(this.has(this.current) ? '编辑书签' : '收藏当前页').layoutWeight(1)
              .enabled(!this.busy && /^https?:\/\//i.test(this.current)).onClick(() => this.edit(this.current))
            Button('我的书签').layoutWeight(1).onClick(() => { this.mode = 'list'; })
          }
          Button('切换视频全屏').width('100%').onClick(() => this.toggleVideo())
          Button('扫码打开网址').width('100%').onClick(() => this.scan())
          Button('书签、下载与设置').width('100%').onClick(() => this.close(true, ''))
          Row({ space: 6 }) {
            Button('关闭浏览器').layoutWeight(1).onClick(() => this.close(false, ''))
            Button('收起').layoutWeight(1).onClick(() => this.dismiss())
          }
        } else if (this.mode === 'edit') {
          Text(this.editing).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
          TextInput({ text: this.name, placeholder: '书签名称' }).accessibilityText('书签名称')
            .maxLength(120).onChange((v: string) => { this.name = v; })
          TextInput({ text: this.category, placeholder: '书签分类（选填）' }).accessibilityText('书签分类')
            .maxLength(32).onChange((v: string) => { this.category = v; })
          Row({ space: 6 }) {
            Button('取消').layoutWeight(1).onClick(() => { this.mode = 'navigation'; })
            if (this.has(this.editing)) {
              Button('删除').layoutWeight(1).onClick(() => this.remove())
            }
            Button('保存').layoutWeight(1).onClick(() => this.update(this.has(this.editing) ? 'rename' : 'add'))
          }.enabled(!this.busy)
        } else {
          Button('返回菜单').width('100%').onClick(() => { this.mode = 'navigation'; })
          if (this.items.length === 0) {
            Text('暂无书签，可在菜单收藏当前页。')
          }
          ForEach(this.items, (item: Bookmark) => {
            Row({ space: 6 }) {
              Button((item.category || '未分类') + ' · ' + (item.title || item.url)).layoutWeight(1)
                .onClick(() => this.go(item.url))
              Button('编辑').onClick(() => this.edit(item.url))
            }
          }, (item: Bookmark) => item.url)
        }
        if (this.message) {
          Text(this.message).fontSize(14)
        }
      }.padding(12)
    }.width('100%').constraintSize({ maxHeight: '90%', maxWidth: 420 })
      .backgroundColor($r('sys.color.ohos_id_color_background')).borderRadius(16)
  }
}
