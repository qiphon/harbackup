<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import { SlidersHorizontal, PanelsTopLeft, ArrowRight, Download, Globe, BookmarkPlus, BookMarked, Pencil, Trash2, Search } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import TorrentDownloads from "./TorrentDownloads.vue";
const torrents = ref<InstanceType<typeof TorrentDownloads>>();
import { invoke } from "./diagnostics";
import { defaultHomepage, savedHomepage, saveHomepage } from "./homepage";
import { defaults, savedPreferences, storePreferences } from "./browserPreferences";
import CloudRestore from "./CloudRestore.vue";
import { type Bookmark, updateBookmarks, parseBookmarks, validateUrl } from "./bookmarks";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

type DownloadRecord = { id: string; name: string; status: "downloading" | "saving" | "cancelled" | "saved" | "failed" | "expired"; detail: string; received: number; total: number | null };
function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}
function label(d: DownloadRecord) {
  if (d.status === "expired") return "已清理";
  if (d.status === "cancelled") return "已中断";
  if (d.status === "saving") return "正在保存";
  if (d.status === "saved") return "已保存";
  if (d.status === "failed") return "下载失败";
  if (d.total == null) return "正在下载";
  return d.received >= d.total ? "正在保存" : Math.floor(d.received * 100 / d.total) + "%";
}
const agents = {
  system: "",
  mobile: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
  desktop: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
};
type Mode = keyof typeof agents | "custom";
const mode = ref<Mode>("system");
const custom = ref("");
const color = ref(defaults.color);
const diameter = ref(defaults.size);
const currentPage = ref("");
const panel = ref<HTMLElement>();
const addressPanel = ref<InstanceType<typeof FeaturePanel>>();
const preferencesPanel = ref<InstanceType<typeof FeaturePanel>>();
function reloadPreferences() {
  try {
    const prefs = savedPreferences() ?? defaults;
    mode.value = prefs.mode;
    custom.value = prefs.custom;
    color.value = prefs.color;
    diameter.value = prefs.size;
  } catch { /* Ignore invalid legacy settings. */ }
}
reloadPreferences();
const foreground = computed(() => {
  const rgb = parseInt(color.value.slice(1), 16);
  return (rgb >> 16) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114 > 145000 ? "black" : "white";
});
const uaError = computed(() => mode.value === "custom" &&
  (!custom.value.trim() || !/^[ -~]{1,512}$/.test(custom.value))
  ? "请输入 1–512 个可打印的英文字符，不能包含换行。" : "");
watch([mode, custom, color, diameter], () => {
  if (uaError.value) return;
  try {
    storePreferences({ mode: mode.value, custom: /^[ -~]{0,512}$/.test(custom.value) ? custom.value : "", color: color.value, size: diameter.value });
  } catch { error.value = "无法保存浏览器设置，仅本次生效。"; }
});
const address = ref("");
const homepage = ref(savedHomepage() ?? defaultHomepage);
const homeSaved = ref(false);
const homeError = ref("");
const emit = defineEmits<{ homepageSaved: []; preferencesSaved: [] }>();
function clearHomeFeedback() {
  homeSaved.value = false;
  homeError.value = "";
}
watch(address, clearHomeFeedback, { flush: "sync" });
function loadHomepage() {
  homepage.value = savedHomepage() ?? defaultHomepage;
  address.value = homepage.value;
  clearHomeFeedback();
}
function setHome(value: string) {
  try {
    saveHomepage(value);
    homeSaved.value = true;
    emit("homepageSaved");
  } catch {
    homeSaved.value = false;
    homeError.value = "无法保存首页，请检查网址和本机存储。仅支持不含账号密码的 HTTP 或 HTTPS 网址。";
  }
}

const opening = ref(false);
const error = ref("");
const downloads = ref<DownloadRecord[]>([]);
let refreshVersion = 0;
let polling = false;
const downloadNote = computed(() => {
  const active = downloads.value.filter(item => item.status === "downloading" || item.status === "saving").length;
  return active ? active + " 项进行中" : downloads.value.length + " 项";
});
let timer: ReturnType<typeof setInterval> | undefined;

const pendingActions = ref(new Set<string>());
const actionError = ref("");
async function changeDownload(id: string, retry = false) {
  if (pendingActions.value.has(id)) return;
  pendingActions.value.add(id);
  actionError.value = "";
  try {
    await invoke(retry ? "retry_browser_download" : "cancel_browser_download", { id });
    await refresh();
  } catch (problem) {
    actionError.value = retry ? String(problem) : "无法中断下载，请重试。";
  } finally {
    pendingActions.value.delete(id);
  }
}

async function refresh() {
  const version = ++refreshVersion;
  polling = true;
  try {
    const items = await invoke<DownloadRecord[]>("browser_downloads");
    if (version !== refreshVersion || !Array.isArray(items)) return;
    downloads.value = items;
  } catch {
    if (version === refreshVersion) error.value = "无法读取下载记录。";
  } finally {
    if (version === refreshVersion) polling = false;
  }
}
const bookmarks = ref<Bookmark[]>([]);
const query = ref("");
const selected = ref<string | null>(null);
const categories = computed(() => [...new Set(bookmarks.value.map(b => b.category || ""))].sort());
const newCategory = ref("");
const draftCategory = ref("");
const removing = ref("");
const editing = ref("");
const draft = ref("");
const saving = ref(false);
const notice = ref("");
const filtered = computed(() => bookmarks.value.filter(b =>
  (selected.value === null || (b.category || "") === selected.value) &&
  (b.title + " " + b.url + " " + (b.category || "未分类")).toLowerCase().includes(query.value.trim().toLowerCase())));
function host(url: string) { return new URL(url).host; }
let revision = 0;
async function edit(action = "list", value = "", imported: Bookmark[] = []) {
  if (saving.value) return;
  const current = ++revision;
  if (action !== "list") { saving.value = true; notice.value = ""; error.value = ""; }
  try {
    let title = "";
    if (action === "add") {
      value = value.trim();
      value = validateUrl(value.includes("://") ? value : "https://" + value).href;
      if (!bookmarks.value.some(b => b.url === value)) {
        try { title = (await invoke<string>("bookmark_title", {address:value}) || "").trim().slice(0,120); }
        catch { /* Keep the URL usable even offline. */ }
      }
    }
    if (action === "rename") {
      title = draft.value.trim();
      if (!title) { error.value = "请输入书签名称。"; return; }
    }
    const category = action === "rename" ? draftCategory.value : newCategory.value;
    const result = await updateBookmarks(action,value,title,imported,category);
    if (current !== revision) return;
    if (action === "merge") notice.value = "已导入 " + (result.length - bookmarks.value.length) + " 条新书签，已有书签保留。";
    bookmarks.value = result;
    if (action !== "list") {
      editing.value = removing.value = "";
      if (action === "add" || action === "rename" || action === "merge") {
        selected.value = null;
        query.value = "";
      }
      if (action === "remove") notice.value = "书签已删除。";
      if (action === "add") newCategory.value = "";
    }
    if (selected.value !== null && !categories.value.includes(selected.value)) selected.value = null;
  } catch { error.value = "无法保存或读取书签，请检查网址。"; }
  finally { if (current === revision) saving.value = false; }
}
defineProps<{ folder?: string; connected?: boolean; syncStatus?: string }>();
async function importBookmarks(items: Bookmark[]) {
  try {
    await edit("merge", "", parseBookmarks(items));
  } catch {
    error.value = "网盘配置中的书签格式不正确。";
  }
}
function loadBookmarks() { void edit(); }
function refreshHomeBookmarks() {
  query.value = "";
  selected.value = null;
  editing.value = removing.value = "";
  loadBookmarks();
}
const folderBusy = ref(false);
const autoSave = ref(false);
async function configureDownloads(mode: "choose" | "clear" | "status") {
  if (folderBusy.value) return;
  folderBusy.value = true;
  actionError.value = "";
  try {
    autoSave.value = !!await invoke<boolean>("browser_download_folder", { mode });
  } catch {
    if (mode !== "status") actionError.value = "无法设置下载目录，请检查文件授权。";
  } finally { folderBusy.value = false; }
}
onMounted(() => {
  if (harmony) void configureDownloads("status");
  window.addEventListener("harmony-bookmarks-changed", refreshHomeBookmarks);
  window.addEventListener("bookmarks-restored", reloadPreferences);
  window.addEventListener("homepage-changed", loadHomepage);
  loadBookmarks();
  window.addEventListener("focus", loadBookmarks);
  window.addEventListener("bookmarks-restored", loadBookmarks);
  void refresh();
  timer = setInterval(() => { if (!polling && !document.hidden) void refresh(); }, 1000);
});
onUnmounted(() => {
  refreshVersion++;
  clearInterval(timer);
  window.removeEventListener("harmony-bookmarks-changed", refreshHomeBookmarks);
  window.removeEventListener("bookmarks-restored", reloadPreferences);
  window.removeEventListener("homepage-changed", loadHomepage);
  window.removeEventListener("focus", loadBookmarks);
  window.removeEventListener("bookmarks-restored", loadBookmarks);
});

async function openFolder() {
  error.value = "";
  try {
    const opened = await invoke<boolean>("open_download_folder");
    if (opened === false) actionError.value = "系统无法预览该文件，请在文件管理中打开。";
  } catch (problem) {
    error.value = String(problem);
  }
}

async function open(resume = false) {
  if (opening.value || uaError.value || !address.value.trim()) return;
  if (/^magnet:\?/i.test(address.value.trim())) {
    torrents.value?.prepare(address.value.trim());
    return;
  }
  opening.value = true;
  error.value = "";
  try {
    const userAgent = mode.value === "custom" ? custom.value.trim() : agents[mode.value];
    await invoke("open_browser", {
      address: address.value,
      ...(resume ? { resume: true } : {}),
      ...(color.value !== defaults.color || diameter.value !== defaults.size ? { dotColor: color.value, dotSize: diameter.value } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(mode.value === "desktop" ? { desktopMode: true } : {}),
    });
    currentPage.value = "";
  } catch (problem) {
    error.value = String(problem);
  } finally {
    opening.value = false;
  }
}

async function openWindow() {
  if (!address.value.trim()) address.value = homepage.value;
  await open();
}

function showTools(url: string) {
  if (/^magnet:\?/i.test(url)) {
    torrents.value?.prepare(url);
    return;
  }
  addressPanel.value?.reveal();
  preferencesPanel.value?.reveal();
  currentPage.value = address.value = url;
  refreshHomeBookmarks();
  void refresh();
  panel.value?.scrollIntoView?.({block: "start"});
}
defineExpose({ openWindow, showTools, refreshHomeBookmarks });
</script>

<template>
  <main ref="panel" class="browser-panel">
    <h1><Globe :size="23" aria-hidden="true" />浏览器</h1>
    <button v-if="currentPage" class="primary" :disabled="opening || !!uaError" @click="address = currentPage; open(true)">应用设置并返回网页</button>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="browser-column">
      <FeaturePanel ref="addressPanel" name="address" label="网址与首页" :icon="PanelsTopLeft" hint="打开网址或更改首页">
        <form class="auth-form" @submit.prevent="open()">
          <label for="browser-address">网址</label>
          <div class="address-bar">
            <div class="field">
              <input id="browser-address" v-model="address" placeholder="https://example.com"
                inputmode="url" autocomplete="url" autocapitalize="none" spellcheck="false" required />
            </div>
            <button class="primary" type="submit" :disabled="opening || !!uaError">
              {{ opening ? "正在打开" : "打开" }} <ArrowRight :size="18" aria-hidden="true" />
            </button>
          </div>
          <div class="home-actions">
            <button type="button" class="secondary" :disabled="!address.trim() || opening" @click="setHome(address)">设为首页</button>
            <button type="button" class="secondary" :disabled="opening || !!uaError" @click="address = homepage; open()">打开首页</button>
            <button v-if="homepage !== defaultHomepage" type="button" class="secondary" :disabled="opening" @click="setHome(defaultHomepage)">恢复默认</button>
          </div>
          <small class="home-url">首页：{{ homepage }}</small>
          <small>完整首页网址会随配置备份到百度网盘，请勿保存含私密信息的链接。</small>
          <small v-if="homeError" role="alert">{{ homeError }}</small>
          <small v-if="homeSaved" role="status">已保存到本机。{{ connected ? syncStatus : "" }}</small>
        </form>
      </FeaturePanel>
      <FeaturePanel ref="preferencesPanel" name="browser-options" label="浏览器偏好" :icon="SlidersHorizontal"
        :pinned="!!uaError" hint="自定义 UA 和小圆点外观" collapsed>
        <div class="browser-ua">
          <label for="ua-mode">浏览器 UA</label>
          <select id="ua-mode" v-model="mode">
            <option value="system">系统默认</option>
            <option value="mobile">手机端 · Android</option>
            <option value="desktop">电脑端 · Windows 桌面布局</option>
            <option value="custom">自定义</option>
          </select>
        </div>
        <textarea v-if="mode === 'custom'" v-model="custom" aria-label="自定义 User-Agent"
          :aria-invalid="!!uaError" rows="3" maxlength="512" placeholder="输入完整的 User-Agent"
          autocapitalize="none" autocomplete="off" spellcheck="false" />
        <small v-if="uaError" role="alert">{{ uaError }}</small>
        <fieldset class="dot-settings">
          <legend>浏览器小圆点</legend>
          <label>颜色 <input type="color" v-model="color" /></label>
          <label>大小 {{ diameter }} px <input type="range" min="44" max="88" v-model.number="diameter" /></label>
          <span aria-hidden="true" :style="{ backgroundColor: color, color: foreground, width: diameter + 'px', height: diameter + 'px' }">•••</span>
          <button type="button" @click="color = defaults.color; diameter = defaults.size">恢复默认外观</button>
        </fieldset>
        <small>更改自动保存在本机。自定义 UA 会明文写入网盘配置，请勿填写私密信息。</small>
        <button v-if="connected" type="button" :disabled="!!uaError" @click="emit('preferencesSaved')">备份浏览器设置及全部配置</button>
      </FeaturePanel>
    </div>
    <div class="browser-column">
      <FeaturePanel name="bookmarks" label="我的书签" class="download-section shelf"
        :icon="BookMarked" :note="bookmarks.length + ' 个'" hint="按分类查找、添加和管理书签">
        <button type="button" class="secondary" :disabled="saving || !address.trim()" @click="edit('add', address)">
          <BookmarkPlus :size="17" />添加书签
        </button>
        <div class="category-entry">
          <input v-model="newCategory" maxlength="32" aria-label="新书签分类" placeholder="新书签分类（选填）" />
          <select v-if="categories.some(Boolean)" aria-label="选择新书签分类" :value="newCategory"
            @change="newCategory = ($event.target as HTMLSelectElement).value">
            <option value="">未分类</option>
            <option v-for="group in categories.filter(Boolean)" :key="group">{{ group }}</option>
            <option v-if="newCategory && !categories.includes(newCategory)" :value="newCategory">新分类</option>
          </select>
        </div>
        <div v-if="categories.some(Boolean) || bookmarks.length > 4" class="groups" aria-label="按分类筛选">
          <button :aria-pressed="selected === null" @click="selected = null">全部</button>
          <button v-for="group in categories" :key="group" :aria-pressed="selected === group"
            @click="selected = group">{{ group || "未分类" }}</button>
        </div>
        <label v-if="bookmarks.length" class="filter"><Search :size="17" />
          <input v-model="query" type="search" placeholder="搜索名称、网址或分类" aria-label="搜索书签" />
        </label>
        <p v-if="!bookmarks.length" class="empty">收藏常用网站，下次一点就能打开。<br>也可在手机悬浮菜单中收藏当前页。</p>
        <p v-else-if="!filtered.length" class="empty">没有匹配的书签</p>
        <div class="bookmark" v-for="b in filtered" :key="b.url">
          <template v-if="removing === b.url">
            <strong>删除「{{ b.title || host(b.url) }}」？</strong>
            <button :disabled="saving" @click="removing = ''">取消</button>
            <button class="remove" :disabled="saving" @click="edit('remove', b.url)">确认删除</button>
          </template>
          <template v-else-if="editing === b.url">
            <div class="edit-fields">
            <input class="rename" aria-label="书签名称" v-model="draft" maxlength="120" @keydown.enter.prevent="edit('rename', b.url)" @keydown.esc="editing = ''" />
            <select v-if="categories.some(Boolean)" aria-label="选择已有分类" :value="draftCategory"
              @change="draftCategory = ($event.target as HTMLSelectElement).value">
              <option value="">未分类</option>
              <option v-for="group in categories.filter(Boolean)" :key="group">{{ group }}</option>
              <option v-if="draftCategory && !categories.includes(draftCategory)" :value="draftCategory">新分类</option>
            </select>
            <input aria-label="书签分类" v-model="draftCategory" maxlength="32"
              placeholder="输入分类，留空为未分类" @keydown.enter.prevent="edit('rename', b.url)" />
            </div>
            <button class="save" :disabled="saving || !draft.trim()" @click="edit('rename', b.url)">保存修改</button>
            <button @click="editing = ''">取消</button>
          </template>
          <template v-else>
            <button class="visit" :title="b.url" @click="address = b.url; open()">
              <span class="avatar" :data-letter="host(b.url).replace(/^www\./,'').charAt(0).toUpperCase()" aria-hidden="true"></span>
              <span class="meta"><strong>{{ b.title || b.url }}</strong><small v-if="b.title || b.category">{{ [b.category, b.title && host(b.url)].filter(Boolean).join(" · ") }}</small></span>
            </button>
            <button aria-label="编辑书签" :disabled="saving" @click="removing = ''; editing = b.url; draftCategory = b.category || ''; draft = b.title || host(b.url)"><Pencil :size="17" /><span class="sr">编辑书签</span></button>
            <button class="remove" aria-label="删除书签" :disabled="saving" @click="editing = ''; removing = b.url"><Trash2 :size="16" />删除</button>
          </template>
        </div>
        <p v-if="notice" role="status">{{ notice }}</p>
        <CloudRestore bookmarks-only :folder="folder || 'AutoBackup'" :connected="connected"
          :disabled="saving" @import-bookmarks="importBookmarks" />
      </FeaturePanel>
      <FeaturePanel class="download-section" name="downloads" label="网页下载" :icon="Download"
        :note="downloadNote" hint="查看下载进度、中断、重试和打开目录" collapsed>
        <div class="home-actions">
          <button type="button" class="secondary" @click="openFolder">打开下载目录</button>
          <button v-if="harmony" type="button" class="secondary" :disabled="folderBusy"
            @click="configureDownloads(autoSave ? 'clear' : 'choose')">{{ autoSave ? "改为每次询问" : "授权自动保存" }}</button>
        </div>
        <small v-if="harmony" role="status">{{ autoSave ? "自动保存到系统授权的下载目录。同名文件会重命名，授权失效时会询问保存位置。" : "下载完成后选择保存位置。关闭网页会结束浏览会话。" }}</small>
        <p v-if="actionError" class="error" role="alert">{{ actionError }}</p>
        <p v-if="!downloads.length && !harmony" class="section-description">网页下载会自动保存到设备的下载目录。</p>
        <ul v-if="downloads.length">
          <li v-for="download in downloads" :key="download.id">
            <strong>{{ download.name }}</strong>
            <span :class="download.status">{{ label(download) }}</span>
            <template v-if="download.status === 'downloading'">
              <progress :aria-label="download.name" :value="download.total ? download.received : undefined" :max="download.total || 1"></progress>
              <small>{{ size(download.received) }}{{ download.total ? " / " + size(download.total) : "" }}</small>
              <button type="button" class="secondary cancel-download" :disabled="pendingActions.has(download.id)"
                @click="changeDownload(download.id)">{{ pendingActions.has(download.id) ? "中断中…" : "中断下载" }}</button>
            </template>
            <button v-if="download.status === 'saved' && /\.torrent$/i.test(download.name)" type="button" class="secondary"
              @click="torrents?.prepare('', download.id, download.name)">创建 BT 任务</button>
            <small v-if="download.detail">{{ download.detail }}</small>
            <button v-if="download.status === 'failed' || download.status === 'cancelled'"
              type="button" class="secondary retry-download" :disabled="pendingActions.has(download.id)"
              @click="changeDownload(download.id, true)">{{ pendingActions.has(download.id) ? "重试中…" : "重试下载" }}</button>
          </li>
        </ul>
      </FeaturePanel>
      <TorrentDownloads ref="torrents" />
    </div>
  </main>
</template>

<style scoped>
.dot-settings { display:flex; align-items:center; flex-wrap:wrap; gap:12px; min-width:0; border:1px solid var(--border); border-radius:var(--radius); padding:12px; }
.dot-settings input { width:100%; max-width:150px; min-height:36px; padding:2px; }
.dot-settings span { display:grid; place-items:center; border-radius:50%; box-shadow:0 1px 3px #0003; }
h1, .address-bar, .visit { display: flex; align-items: center; gap: 8px; }
h1 svg { color: var(--primary); }
.browser-ua { display: flex; align-items: center; gap: 12px; }
.browser-ua select { flex: 1; min-height: 44px; }
.browser-panel textarea { width: 100%; box-sizing: border-box; resize: vertical; padding: 10px; background: var(--background); border: 1px solid var(--border); border-radius: var(--radius); }
.auth-form [role=alert] { color: var(--destructive); }
.home-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.home-url { overflow-wrap: anywhere; }
.address-bar .field { flex: 1; }
.address-bar button { min-height: 46px; }
li span { font-size: 12px; border-radius: 99px; padding: 3px 8px; color: var(--accent-foreground); background: var(--accent); }
.empty { text-align: center; padding-block: 12px; }
.bookmark { display: grid; grid-template-columns: minmax(0,1fr) auto auto; align-items: center; padding-block: 8px; border-bottom: 1px solid var(--border); }
.bookmark button { background: transparent; border: 0; box-shadow: none; padding: 8px; min-width: 44px; color: var(--muted-foreground); }
.bookmark button:hover { background: var(--muted); }
.category-entry { display: flex; gap: 8px; flex-wrap: wrap; }
.category-entry input { flex: 1; min-width: 0; }
select { max-width: 100%; min-width: 0; background: var(--background); color: var(--foreground); border: 1px solid var(--border); border-radius: var(--radius); padding: 8px; }
.category-entry select { max-width: 40%; }
.groups { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 12px; }
.groups button { padding: 6px 12px; border-radius: 99px; background: var(--muted); color: var(--foreground); overflow-wrap: anywhere; }
.groups [aria-pressed=true] { background: var(--primary); color: var(--primary-foreground); }
.edit-fields { display: grid; gap: 6px; min-width: 0; }
.edit-fields input { min-width: 0; width: 100%; }
.bookmark strong { overflow-wrap: anywhere; }
.bookmark .remove { color: var(--destructive); }
.bookmark .visit { text-align: left; justify-content: flex-start; padding-left: 0; color: var(--foreground); gap: 12px; }
.avatar { flex: none; display: grid; place-items: center; width: 40px; height: 40px; border-radius: 12px; background: var(--accent); color: var(--accent-foreground); font-size: 17px; }
.avatar::before { content: attr(data-letter); }
.meta { display: grid; min-width: 0; gap: 3px; }
.meta strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.meta small { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-weight: 400; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
li { display: grid; align-items: center; grid-template-columns: minmax(0,1fr) auto; gap: 8px; padding-block: 12px; }
li + li { border-top: 1px solid var(--border); }
li span, li button { justify-self: end; }
li .failed { color: var(--destructive); background: var(--danger-muted); }
li .cancelled, li .expired { color: var(--muted-foreground); background: var(--muted); }
li .cancel-download { color: var(--destructive); }
li button { grid-column: 2; }
progress { grid-column: 1/-1; }
.browser-column { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
@media (min-width: 830px) {
  .browser-panel { display: grid; grid-template-columns: minmax(0,1.2fr) minmax(0,1fr); align-items: start; }
  h1, .browser-panel > button, .browser-panel > .error { grid-column: 1/-1; }
}
</style>
