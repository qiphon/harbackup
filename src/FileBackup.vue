<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import { CloudDownload, CloudUpload, RefreshCw, Folder, FileText } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import Drive from "./Drive.vue";
import DriveThumbnail from "./DriveThumbnail.vue";
import { isPhoto } from "./photo";
import { previewKind } from "./drivePreview";
import CloudTargets from "./CloudTargets.vue";
import { invoke } from "./diagnostics";
import MacFolderBackup from "./MacFolderBackup.vue";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";

import { readScopes, saveScopes, type Scope } from "./profileSettings";
const emit = defineEmits<{ working: [busy:boolean] }>();
type Source = { selection?: string; index: number; name: string; storedName?: string };
let nativeBatch = false;
type Selection = { nativeBatch?: boolean; items?: Source[]; cancelled?: boolean };
type Backup = { id: string; name: string; size: number; modified?: number };
const gallery = ref<{directory:string; files:Backup[]; id:string}>();
const galleryView = ref<InstanceType<typeof Drive>>();
type BackupPage = { files: Backup[]; names?: string[]; has_more: boolean };

const props = defineProps<{ folder: string; macFolders?: boolean }>();
const macBusy = ref(false);
const android = ref(false);
type Schedule = { notifications?: boolean; registration?: string; pending?: number; mediaCount?: number; allowMobile?: boolean; mode: string; message: string; warning?: string; running?: boolean; treeName?: string; lastCheck?: number; lastUpload?: number };
const schedule = ref<Schedule>({ mode: "off", message: "" });
const automaticPanel = ref<InstanceType<typeof FeaturePanel>>();
const mediaChoice = ref<HTMLInputElement>();
const folderChoice = ref<HTMLInputElement>();
async function manageAccess(source: "media" | "folder") {
  automaticPanel.value?.reveal();
  await nextTick();
  const field = source === "media" ? mediaChoice.value : folderChoice.value;
  field?.focus();
  field?.scrollIntoView?.({ block: "center" });
}
defineExpose({ back: () => galleryView.value?.back() ?? false, schedule, manageAccess });
const manualUpload = ref(Number(localStorage.getItem("backup.lastUpload") || 0));
function timestamp(value?: number) {
  return value ? new Date(value).toLocaleString("zh-CN", {hour12:false}) : "暂无";
}
const changing = ref(false);
const scheduleError = ref("");
const pendingMode = ref(localStorage.getItem("autobackup.pending-mode"));
const albumNames: Record<string, string> = { images: "所有图片", videos: "所有视频", both: "所有图片和视频" };
const pendingAlbum = computed(() => harmony && pendingMode.value && Object.prototype.hasOwnProperty.call(albumNames, pendingMode.value)
  ? albumNames[pendingMode.value] : "");
function clearPending() {
  pendingMode.value = null;
  localStorage.removeItem("autobackup.pending-mode");
}
let timer: ReturnType<typeof setInterval> | undefined;
let request = 0;
async function configure(mode?: string) {
  if (!android.value || !mounted) return;
  const id = ++request;
  changing.value = mode !== undefined;
  try {
    const result = await invoke<Schedule>("media_backup", {folder:props.folder, mode, ...(harmony ? {defer:true} : {})});
    if (id === request && result) {
      schedule.value = result;
      if (mode !== undefined) {
        scheduleError.value = "";
        if (harmony ? Object.prototype.hasOwnProperty.call(albumNames, mode) || mode === "off" || mode === "mediaOff" :
          !["allowMobile", "wifiOnly", "stopOnce", "destination"].includes(mode)) clearPending();
      }
    }
  } catch (e) {
    if (id === request) scheduleError.value = String(e);
  } finally {
    if (id === request) changing.value = false;
  }
}
async function changeNetwork(event: Event) {
  const input = event.target as HTMLInputElement;
  await configure(input.checked ? "allowMobile" : "wifiOnly");
  input.checked = !!schedule.value.allowMobile;
}
async function changeSource(event: Event, media: boolean) {
  const input = event.target as HTMLInputElement;
  const source = media ? "Media" : "Folder";
  await configure((input.checked ? "pick" : "remove") + source);
  // Cancelling the system picker leaves the grant unchanged.
  input.checked = media ? !!schedule.value.mediaCount : !!schedule.value.treeName;
}
void invoke<boolean>("supports_file_backup").then(value => {
  if (!mounted || !value) return;
  android.value = true;
  const pending = pendingMode.value;
  void configure(!harmony && pending && ["images","videos","both"].includes(pending) ? pending : undefined);
  timer = setInterval(() => {
    if (!changing.value && !document.hidden && (schedule.value.mode !== "off" || schedule.value.treeName || schedule.value.mediaCount || schedule.value.running)) void configure();
  }, 4000);
});
const scopes = ref<Scope[]>(readScopes() ?? ["files"]);
const choices = [
  ["files", "任意文件"], ["folder", "文件夹内所有文件"], ["images", harmony ? "选择相册图片" : "所有图片"], ["videos", harmony ? "选择相册视频" : "所有视频"],
] as const;
const excluded = ref(new Set<number>());
const chosen = computed(() => selected.value.filter(item => !excluded.value.has(item.index)));
const limit = ref(50);
async function toggleAuto(mode: string, event: Event) {
  const input = event.target as HTMLInputElement;
  const checked = input.checked;
  const other = mode === "images" ? "videos" : "images";
  const keep = schedule.value.mode === "both" || schedule.value.mode === other;
  const next = checked ? (keep ? "both" : mode) : (keep ? other : "off");
  await configure(next === "off" && (harmony || schedule.value.treeName) ? "mediaOff" : next);
  input.checked = schedule.value.mode === mode || schedule.value.mode === "both";
}
const selected = ref<Source[]>([]);
const files = ref<Backup[]>([]);
const problems = ref<{ source: Source; message: string }[]>([]);
const queued = ref(new Set<number>());
const retrying = ref<number>();
const runningJob = ref<number>();
async function stopManual() {
  if (runningJob.value == null) return;
  try {
    await invoke("stop_manual_backup", {id:runningJob.value});
    if (runningJob.value != null) progress.value = "正在停止备份…";
  } catch { error.value = harmony ? "停止失败，请稍后重试。" : "停止失败，请从传输通知重试。"; }
}
const batch = ref<{ done: number; total: number; name: string }>();
let generation = 0;
const active = ref("");
const progress = ref("");
const error = ref("");
const hasMore = ref(false);
const listingLoaded = ref(false);
let offset = 0;
let mounted = true;

watch([active, changing, macBusy], () => emit("working", !!active.value || changing.value || macBusy.value));
onUnmounted(() => { emit("working", false); mounted = false; clearInterval(timer); });

const category = ref("");
function kind(name: string) {
  if (name.startsWith("autobackup-config-") && name.endsWith(".json")) return "配置";
  if (/\.(jpg|jpeg|png|gif|webp|heic|heif|avif|bmp|dng|tiff?)$/i.test(name)) return "图片";
  const preview = previewKind(name);
  if (preview === "video" || /\.(avi|flv|wmv|mpeg)$/i.test(name)) return "视频";
  if (preview === "audio") return "音频";
  if (preview === "text" || /\.(pdf|docx?|xlsx?|pptx?)$/i.test(name)) return "文档";
  return "其他";
}
const historyName = ref("");
const versionCounts = computed(() => {
  const counts = new Map<string,number>();
  for (const file of files.value) counts.set(file.name,(counts.get(file.name) ?? 0) + 1);
  return counts;
});
watch(category, () => historyName.value = "");
const visibleFiles = computed(() => {
  const entries = category.value ? files.value.filter(f => kind(f.name) === category.value) : files.value;
  if (!harmony) return entries;
  if (historyName.value) return entries.filter(f => f.name === historyName.value);
  const latest = new Map<string,Backup>();
  for (const file of entries) if (!latest.has(file.name)) latest.set(file.name,file);
  return [...latest.values()];
});
const folders = computed(() => ["图片","视频","音频","文档","其他","配置"].map(name =>
  ({name, count: files.value.filter(f => kind(f.name) === name).length})).filter(f => f.count));
function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const n = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / 1024 ** n).toFixed(1) + " " + ["B","KB","MB","GB"][n];
}

watch(scopes, () => { saveScopes(scopes.value); excluded.value.clear(); selected.value = []; problems.value = []; progress.value = ""; });
watch(() => props.folder, () => {
  generation++;
  category.value = "";
  if (mounted) void configure("destination");
  queued.value.clear();
  batch.value = undefined;
  selected.value = [];
  problems.value = [];
  files.value = [];
  hasMore.value = false;
  listingLoaded.value = false;
  progress.value = "";
  offset = 0;
});

async function task(action: string, run: () => Promise<void>) {
  if (active.value) return;
  active.value = action;
  progress.value = "";
  error.value = "";
  try {
    await run();
  } catch (problem) {
    error.value = String(problem);
  } finally {
    active.value = "";
  }
}

function select() {
  void task("正在读取文件…", async () => {
    const current = generation;
    const combined = new Map<number, Source>();
    for (const mode of scopes.value) {
      const args = combined.size ? { mode, append:true } : { mode };
      const result = await invoke<Selection>("select_backup_sources", args);
      if (!mounted || generation !== current) return;
      if (result.cancelled) continue;
      nativeBatch = !!result.nativeBatch;
      if (!combined.size) {
        problems.value = [];
        excluded.value.clear();
        limit.value = 50;
      }
      for (const item of result.items ?? []) combined.set(item.index, item);
      selected.value = [...combined.values()];
    }
    progress.value = selected.value.length ? "" : "没有找到可备份的文件。";
  });
}

async function fetchPage(folder: string, more = false) {
  const start = more ? offset : 0;
  const result = await invoke<BackupPage>("list_file_backups", { folder, offset: start });
  if (!mounted || folder !== props.folder) return;
  files.value = more
    ? [...files.value, ...result.files.filter(file => !files.value.some(existing => existing.id === file.id))]
    : result.files;
  if (!more) category.value = "";
  listingLoaded.value = true;
  hasMore.value = result.has_more;
  offset = start + 100;
}

function retry(sources: Source[]) {
  for (const source of sources) {
    if (retrying.value !== source.index) queued.value.add(source.index);
  }
  if (!active.value) upload([]);
}

async function single() {
  if (active.value) return;
  let picked: Source | undefined;
  const current = generation;
  await task("请选择要上传的文件…", async () => {
    const result = await invoke<Selection>("select_backup_sources", {mode:"single", append:true});
    if (!result.cancelled && result.items?.length === 1) {
      nativeBatch = !!result.nativeBatch;
      picked = result.items[0];
    }
  });
  if (picked && mounted && generation === current) upload([picked], true);
}

function upload(queue: Source[], preserve = false) {
  void task("正在上传文件…", async () => {
    const folder = props.folder;
    const current = generation;
    const valid = () => mounted && current === generation;
    const nextRetries = () => problems.value
      .filter(item => queued.value.has(item.source.index)).map(item => item.source);
    let retryBatch = queue.length === 0;
    if (retryBatch) queue = nextRetries();
    const known = new Set<string>();
    try {
      while (queue.length && valid()) {
        batch.value = undefined;
        if (harmony || nativeBatch) {
          type Update = { id:number; done:number; name:string };
          const updates = harmony ? {onmessage: (_event: Update) => {}}
            : new (await import("@tauri-apps/api/core")).Channel<Update>();
          const total = queue.length;
          const previous = new Set(queue.map(item => item.index));
          batch.value = {total, name:"", done:0};
          const currentBatch = batch.value;
          progress.value = harmony ? "正在核对备份版本…" : "正在核对网盘文件名…";
          updates.onmessage = ({ id, done, name }: Update) => {
            if (!valid() || batch.value !== currentBatch) return;
            runningJob.value = id;
            if (!name) return;
            batch.value.done = done;
            batch.value.name = name;
            progress.value = "正在备份 " + (done + 1) + "/" + total;
          };
          for (const index of previous) queued.value.delete(index);
          type Result = {saved:number; skipped:number; failed:{index:number; message:string}[]; stopped:boolean};
          const result = await invoke<Result>("upload_backup_batch", {folder, items:queue, updates});
          if (!valid()) return;
          runningJob.value = undefined;
          if (!preserve && !result.stopped) selected.value = [];
          if (result.saved) {
            manualUpload.value = Date.now();
            try { localStorage.setItem("backup.lastUpload", String(manualUpload.value)); } catch { /* session only */ }
          }
          const byIndex = new Map(queue.map(source => [source.index, source]));
          if (!result.stopped) problems.value = problems.value.filter(item => !previous.has(item.source.index));
          for (const {index, message} of result.failed) {
            const source = byIndex.get(index);
            if (source && !problems.value.some(p => p.source.index === index)) problems.value.push({source, message});
          }
          progress.value = (result.stopped ? "已停止。" : "") + "已备份 " + result.saved +
            " 个文件，已跳过 " + result.skipped + (harmony ? " 个相同版本，失败 " : " 个同名文件，失败 ") + result.failed.length + " 个。";
          if (result.stopped) { queued.value.clear(); return; }
          queue = nextRetries();
          continue;
        }
        try {
          for (let start = 0; ; start += 100) {
            progress.value = "正在核对网盘文件名 · 第 " + (start / 100 + 1) + " 页";
            const page = await invoke<BackupPage>("list_file_backups", { folder, offset: start, forUpload: true });
            if (!valid()) return;
            const keys = page.names ?? page.files.map(file => file.name);
            for (const key of keys) known.add(key);
            if (!page.has_more) break;
          }
        } catch (problem) {
          if (!valid()) return;
          queued.value.clear();
          progress.value = "";
          if (preserve && !retryBatch) {
            problems.value.push({ source: queue[0], message: "无法核对网盘备份，请重试。" });
          }
          throw new Error("无法核对网盘文件名，已暂停本批上传。请重试。" + String(problem));
        }
        if (!preserve && !retryBatch) selected.value = [];
        let skipped = 0;
        batch.value = { done: 0, total: queue.length, name: "" };
        let failed = 0;
        for (const [index, source] of queue.entries()) {
          const id = source.index;
          if (retryBatch) {
            queued.value.delete(id);
            retrying.value = id;
          }
          batch.value.name = source.name;
          progress.value = (retryBatch ? "正在重传 " : "正在上传 ") + (index + 1) + "/" + queue.length;
          try {
            const name = source.storedName ?? source.name;
            if (known.has(name)) {
              skipped++;
            } else {
              await invoke("upload_backup_file", { folder, index: id, name: source.name });
              known.add(name);
              manualUpload.value = Date.now();
              try { localStorage.setItem("backup.lastUpload", String(manualUpload.value)); } catch { /* session only */ }
            }
            if (!valid()) return;
            if (retryBatch) problems.value = problems.value.filter(item => item.source.index !== id);
          } catch (problem) {
            if (!valid()) return;
            failed++;
            const message = String(problem).includes("could not verify the existing destination file")
              ? "无法核验网盘已有文件。重试时会先按文件名检查。"
              : String(problem);
            const existing = retryBatch && problems.value.find(item => item.source.index === id);
            if (existing) existing.message = message;
            else problems.value.push({ source, message });
          }
          retrying.value = undefined;
          batch.value.done++;
        }
        progress.value = (retryBatch ? "本次重传成功 " : "已备份 ") + (queue.length - failed - skipped)
          + " 个文件，已跳过 " + skipped + " 个同名文件，失败 " + failed + " 个。";
        queue = nextRetries();
        retryBatch = true;
      }
    } finally {
      runningJob.value = undefined;
      batch.value = undefined;
      retrying.value = undefined;
    }
    if (valid()) await fetchPage(folder);
  });
}

function download(file: Backup) {
  void task("正在下载文件…", async () => {
    const saved = await invoke<boolean>("download_backup_file", { folder: props.folder, id: file.id });
    progress.value = saved ? `已保存 ${file.name}` : "已取消保存。";
  });
}
</script>

<template>
  <Drive v-if="gallery" ref="galleryView" :gallery="gallery" @dismiss="gallery = undefined" />
  <section :inert="!!gallery" class="file-backup" aria-labelledby="file-backup-heading" :aria-busy="Boolean(active)">
    <h1 id="file-backup-heading">文件备份与下载</h1>
    <template v-if="android">
      <FeaturePanel name="manual" label="手动备份" :icon="CloudUpload" hint="选择文件或扫描相册"
        :note="selected.length ? '已选 ' + chosen.length : ''">
        <button type="button" class="secondary" :disabled="!!active" @click="single">上传单个文件</button>
        <small>{{ harmony ? "自动核对内容，同名文件有变化时保留新旧版本。" : "选择后直接上传，已有同名文件将跳过。" }}</small>
        <div class="auth-form">
          <fieldset class="choices" :disabled="Boolean(active)">
            <legend>备份范围 · 可多选</legend>
            <label v-for="[mode, title] in choices" :key="mode">
              <input type="checkbox" v-model="scopes" :value="mode" />{{ title }}
            </label>
          </fieldset>
          <button class="secondary" type="button" :disabled="Boolean(active) || !scopes.length" @click="select">
            {{ scopes.includes("files") ? "选择文件" : scopes.includes("folder") ? "选择文件夹" : "扫描文件" }}
          </button>
          <template v-if="selected.length">
            <label class="all"><input type="checkbox" :checked="chosen.length === selected.length"
              :indeterminate="chosen.length > 0 && chosen.length < selected.length" :disabled="!!active"
              @change="excluded = ($event.target as HTMLInputElement).checked ? new Set() : new Set(selected.map(f => f.index))" />
              全选 · 已选 {{ chosen.length }} / {{ selected.length }}</label>
            <ul class="backup-files pick-list">
              <li v-for="file in selected.slice(0, limit)" :key="file.index">
                <label class="file-choice"><input type="checkbox" :disabled="!!active" :checked="!excluded.has(file.index)"
                  @change="excluded.has(file.index) ? excluded.delete(file.index) : excluded.add(file.index)" />
                  <span class="file-name" :title="file.name">{{ file.name }}</span></label>
              </li>
            </ul>
            <button v-if="limit < selected.length" class="secondary" @click="limit += 50">显示更多文件</button>
            <small v-if="harmony">仅跳过同名且内容相同的版本。旧备份没有内容指纹时，首次会重新备份。</small>
            <small v-else>自动跳过当前网盘目录中的同名文件，即使文件内容不同。</small>
            <button class="primary" type="button" :disabled="!!active || !chosen.length" @click="upload(chosen)">
              备份 {{ chosen.length }} 个文件
            </button>
          </template>
        </div>
      </FeaturePanel>
      <FeaturePanel ref="automaticPanel" name="automatic" label="自动备份" :icon="RefreshCw" hint="备份范围、上传网络与检查记录"
        :note="schedule.mode !== 'off' || schedule.treeName || schedule.mediaCount ? '已开启' : '未开启'" :pinned="!!scheduleError || !!pendingAlbum" collapsed>
        <div class="automatic">
          <template v-if="pendingAlbum && pendingMode">
            <p role="status">导入的配置包含{{ pendingAlbum }}。确认后将自动备份系统允许访问的现有和新增内容。</p>
            <button type="button" class="primary" :disabled="changing" @click="configure(pendingMode)">确认并开启相册备份</button>
            <button type="button" class="secondary" :disabled="changing" @click="clearPending">不恢复相册备份</button>
          </template>
          <fieldset class="choices" :disabled="changing">
            <legend>{{ harmony ? "自动备份范围" : "后台自动备份 · 每小时检查" }}</legend>
            <small v-if="harmony">开启后立即检查。系统约每小时调度一次，省电策略和网络状态可能推迟检查。无法保留授权的文件夹需在重启后重新选择。</small>
            <label v-if="harmony">
              <input ref="mediaChoice" type="checkbox" value="media" :checked="!!schedule.mediaCount"
                @change="changeSource($event, true)" />
              相册中选定的照片和视频
            </label>
            <small v-if="harmony">手选项目只包含本次选择。开启所有图片或视频后，还会自动备份授权范围内现有和新增的相册内容。</small>
            <label v-for="[mode] in choices.slice(2)" :key="mode">
              <input type="checkbox" :value="mode" :checked="schedule.mode === mode || schedule.mode === 'both'"
                @change="toggleAuto(mode, $event)" />{{ albumNames[mode] }}
            </label>
            <label>
              <input ref="folderChoice" type="checkbox" value="tree" :checked="!!schedule.treeName"
                @change="changeSource($event, false)" />
              指定文件夹内所有文件
            </label>
          </fieldset>
          <button v-if="harmony && schedule.mediaCount" type="button" class="secondary" :disabled="changing"
            @click="configure('pickMedia')">重新选择相册项目 · 已选 {{ schedule.mediaCount }} 项</button>
          <button v-if="schedule.treeName" type="button" class="secondary" :disabled="changing"
            @click="configure('pickFolder')">更换文件夹 · {{ schedule.treeName }}</button>
          <small>包含子目录中的文档、音频、压缩包等所有类型。{{ harmony ? "内容变化会创建新版本。" : "同名文件只上传一次。" }}</small>
          <label class="all">
            <input type="checkbox" role="switch" :checked="!!schedule.allowMobile" :disabled="changing"
              @change="changeNetwork" />
            允许使用移动网络自动上传
          </label>
          <small>{{ schedule.allowMobile ? "自动备份可能消耗移动流量。" : "仅在 Wi-Fi 下自动备份，手动上传不受限制。" }}</small>
          <small v-if="schedule.registration" role="alert">{{ schedule.registration }}</small>
          <button v-if="harmony && schedule.notifications === false" type="button" class="secondary"
            :disabled="changing" @click="configure('notifications')">开启自动备份进度通知</button>
          <small v-if="harmony && schedule.pending">待处理 {{ schedule.pending }} 项，重新启动后优先继续。</small>
          <button v-if="harmony && (schedule.treeName || schedule.mediaCount || schedule.mode !== 'off')" type="button" class="secondary"
            :disabled="changing || schedule.running" @click="configure('check')">立即检查</button>
          <button v-if="!harmony && pendingMode && scheduleError" class="secondary" type="button"
            :disabled="changing" @click="configure(pendingMode)">重试恢复后台备份</button>
          <button v-if="schedule.running" type="button" class="secondary" :disabled="changing"
            @click="configure('stopOnce')">停止本次自动备份</button>
          <div class="sync-times">
            <div>上次检查完成：{{ timestamp(schedule.lastCheck) }}</div>
            <div>上次上传完成：{{ timestamp(Math.max(manualUpload, schedule.lastUpload || 0)) }}</div>
          </div>
          <small role="status">{{ scheduleError || schedule.message || "勾选上方选项开启自动备份。" }}</small>
          <small v-if="schedule.warning" role="alert">{{ schedule.warning }}</small>
        </div>
      </FeaturePanel>
      <CloudTargets :folder="folder" />
    </template>
    <MacFolderBackup v-else-if="macFolders" :folder="folder" @working="macBusy = $event" />
    <p v-else>选择手机文件和保存下载目前支持 Android。</p>
    <div v-if="active || progress" class="transfer-status" role="status">
      <strong>{{ progress || active }}</strong>
      <template v-if="batch">
        <progress :value="batch.done" :max="batch.total" aria-label="已处理文件数" />
        <span class="file-name" :title="batch.name">{{ batch.name }}</span>
        <button v-if="runningJob != null" class="secondary" type="button" @click="stopManual">停止本次备份</button>
      </template>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section v-if="problems.length" class="failures" aria-label="上传失败">
      <div class="failure-header">
        <strong>{{ problems.length }} 个文件上传失败</strong>
        <button type="button" :disabled="(!!active && !batch) || problems.every(item =>
          queued.has(item.source.index) || retrying === item.source.index)"
          @click="retry(problems.map(item => item.source))">重试失败的文件</button>
      </div>
      <p v-if="queued.size">本批结束后重传 {{ queued.size }} 个文件</p>
      <ul>
        <li v-for="{ source, message } in problems" :key="source.index" class="failed-file">
          <div>
            <strong class="file-name" :title="source.name">{{ source.name }}</strong>
            <p>{{ message }}</p>
          </div>
          <button type="button" :aria-label="'重新上传 ' + source.name"
            :disabled="(!!active && !batch) || queued.has(source.index) || retrying === source.index"
            @click="retry([source])">
            {{ retrying === source.index ? "重传中…" : queued.has(source.index) ? "已排队" : "重新上传" }}
          </button>
        </li>
      </ul>
    </section>
    <FeaturePanel name="cloud-files" label="网盘备份" :icon="CloudDownload" hint="浏览备份目录、预览和下载"
      :note="files.length ? files.length + ' 项' : ''" :collapsed="android || macFolders">
      <button class="secondary" type="button" :disabled="Boolean(active)"
        @click="task('正在读取网盘备份…', () => fetchPage(folder))">查看网盘备份</button>
      <p v-if="listingLoaded && !files.length && !hasMore">该目录中暂无备份文件。</p>
      <section v-if="files.length" class="cloud">
        <div v-if="!category" class="folders">
          <button v-for="group in folders" :key="group.name" class="folder-card"
            :aria-label="'打开' + group.name + '文件夹'" @click="category = group.name">
            <Folder :size="32" fill="#bfe5ce" aria-hidden="true" />
            <strong>{{ group.name }}</strong><small>{{ group.count }} 个文件</small>
          </button>
        </div>
        <div v-else class="crumb"><button type="button" @click="category = ''">返回文件夹</button> / {{ category }}</div>
        <button v-if="historyName" class="secondary" type="button" @click="historyName = ''">返回{{ category }} · 正在查看历史版本</button>
        <small v-if="hasMore">仅统计已加载的文件，加载更多可查看其他备份。</small>
        <ul class="backup-files" v-show="category">
          <li v-for="file in visibleFiles" :key="file.id" class="cloud-file">
            <DriveThumbnail v-if="isPhoto(file.name)" :directory="'/apps/' + folder.trim()" :id="file.id" />
            <FileText v-else :size="21" aria-hidden="true" />
            <div class="cloud-info">
              <span class="file-name" :title="file.name">{{ file.name }}</span>
              <small>{{ size(file.size) }}<template v-if="harmony && file.modified"> · {{ timestamp(file.modified) }}</template></small>
              <button v-if="harmony && !historyName && (versionCounts.get(file.name) ?? 0) > 1" class="secondary" type="button"
                @click="historyName = file.name">历史版本 · {{ versionCounts.get(file.name) }}</button>
            </div>
            <button v-if="android" class="secondary" type="button" :disabled="Boolean(active)"
              :aria-label="`下载 ${file.name}`" @click="download(file)">下载</button>
            <button v-if="previewKind(file.name) !== 'file'" type="button" class="secondary" :disabled="!!active"
              :aria-label="`预览 ${file.name}`" @click="gallery = {directory:'/apps/' + folder.trim(), files:visibleFiles, id:file.id}">预览</button>
          </li>
        </ul>
      </section>
      <button v-if="hasMore" class="secondary" type="button" :disabled="Boolean(active)"
        @click="task('正在读取网盘备份…', () => fetchPage(folder, true))">加载更多</button>
    </FeaturePanel>
  </section>
</template>

<style scoped>
.choices, .folders { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(126px,100%),1fr)); gap: 8px; }
.choices legend { padding: 0 0 10px; }
.automatic .choices small { grid-column: 1 / -1; }
.choices label, .file-choice, .all { display: flex; align-items: center; min-height: 46px; gap: 8px; cursor: pointer; }
.choices label { border: 1px solid var(--input); padding: 8px 10px; border-radius: var(--radius); background: var(--card); }
.choices label:has(:checked) { background: var(--accent); color: var(--accent-foreground); border-color: var(--primary); }
.automatic, .cloud, .transfer-status { display: flex; flex-direction: column; gap: 12px; }
.automatic select { width: 100%; }
.sync-times, .transfer-status span { font-variant-numeric: tabular-nums; font-size: 13px; }
.sync-times { border-top: 1px solid var(--input); padding-top: 10px; line-height: 1.9; }
.folder-card { flex-direction: column; align-items: flex-start; padding: 16px; }
.folder-card svg, .cloud-file svg { color: var(--primary); }
.pick-list, .failures ul { max-height: 36vh; overflow: auto; }
.backup-files li, .failure-header, .failed-file { display: flex; gap: 8px; align-items: center; justify-content: space-between; padding-block: 10px; }
.backup-files li + li, .failed-file { border-top: 1px solid var(--border); }
.pick-list li { padding: 0; }
.file-choice, .cloud-info, .failed-file div { flex: 1; min-width: 0; }
.cloud-file button { flex: none; }
.backup-files small { display: block; }
.failure-header, .failed-file { flex-wrap: wrap; }
.failed-file div { flex-basis: 150px; }
.failed-file p { font-size: 13px; }
.failures button { color: var(--destructive); }
.crumb button { color: var(--primary); }
</style>
