<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import { reasonFor } from "./operationLog";
import { HardDrive, Folder, Image, Film, Music, File, FileText, ArrowLeft, RefreshCw, Download, Trash2, Ellipsis, FolderPlus } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import { Channel } from "@tauri-apps/api/core";
import { invoke, record, convertFileSrc } from "./diagnostics";
import ErikaVideo from "./ErikaVideo.vue";
import type Hls from "hls.js";
import DriveQuality from "./DriveQuality.vue";
import { preference, previewKind, rendition, savePreference } from "./drivePreview";
import { acquireThumbnail } from "./driveThumbnail";
import { decodeText } from "./driveText";
import DriveText from "./DriveText.vue";
import DriveManager from "./DriveManager.vue";
import { applyChange, child, parent, readPage, type Entry, type DriveChange } from "./driveFiles";
import PhotoPreview from "./PhotoPreview.vue";
import DriveThumbnail from "./DriveThumbnail.vue";
import MediaLoading from "./MediaLoading.vue";
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";

const props = defineProps<{ gallery?: { directory: string; files: Omit<Entry, "folder">[]; id: string } }>();
const emit = defineEmits<{ dismiss: [] }>();
function dismiss() {
  close();
  if (props.gallery) emit("dismiss");
}
type Stream = { ticket: string; url: string; native_video?: boolean; hls?: boolean; segmented?: boolean };
const items = ref<Entry[]>([]);
const directory = ref("/");
const more = ref(false);
const loading = ref(false);
const message = ref("");
const saving = ref("");
const manager = ref<InstanceType<typeof DriveManager>>();
type Action = "menu" | "delete" | "mkdir" | "rename";
const operation = ref<{ initial: Action; file?: Entry }>();
const destination = ref("");

function manage(initial: Action, file?: Entry) {
  if (saving.value || loading.value || operation.value || props.gallery) return;
  operation.value = { initial, file };
}

function cancelManagement(refresh: boolean) {
  operation.value = undefined;
  if (refresh) void load(directory.value);
}

async function restore(file: Entry) {
  if (!file.archivedName || loading.value || saving.value || operation.value) return;
  const change: DriveChange = {action:"restore", file};
  loading.value = true;
  try {
    await applyChange(directory.value, change);
  } catch (err) {
    message.value = String(err);
    return;
  } finally { loading.value = false; }
  if (!disposed) await changed(change);
}

async function changed(event: DriveChange) {
  operation.value = undefined;
  const { action } = event;
  // Keep confirmed changes visible even if the subsequent directory read fails.
  if (action === "delete" || action === "move" || action === "archive" || action === "restore") {
    items.value = items.value.filter(item => item.id !== event.file.id);
    offset = Math.max(0, offset - 1);
  } else if (action === "rename") {
    event.file.name = event.newName;
    delete event.file.archivedName;
  }
  await load(directory.value);
  if (disposed) return;
  const notice = { mkdir: "已新建文件夹", rename: "已重命名", copy: "已复制", move: "已移动", delete: "已删除",
    archive: "已在原目录标记为已回收，可随时还原", restore: "已还原" };
  const name = action === "mkdir" ? event.name : action === "copy" || action === "rename" ? event.newName : event.file.archivedName ?? event.file.name;
  if ((action === "copy" || action === "move") && event.destination !== directory.value) {
    destination.value = event.destination;
  }
  message.value = notice[action] + " " + name + (message.value ? "。刷新失败，请重新加载目录。" : "");
}
const cache = ref<{ done: number; total: number }>();
const preview = ref<Stream & { file: Entry; text?: ReturnType<typeof decodeText> }>();
const videoMode = ref(preference(true));
const photoMode = ref(preference(false));
const qualityNotice = ref("");
const erikaPlayer = ref<InstanceType<typeof ErikaVideo>>();
let hls: Hls | undefined;
let thumbnail: ReturnType<typeof acquireThumbnail> | undefined;
const nativePlaying = ref(false);
const media = ref<HTMLMediaElement>();
const dialog = ref<HTMLDivElement>();
const speed = ref(1);
const erika = ref(false);
const software = ref(false);
const playbackNotice = ref("");
const hasCanvas = "OffscreenCanvas" in window;
let tryErikaOnError = false;
function supportsInlineMp4(file: Entry) {
  // Prefer incremental playback without starting a WASM worker when supported.
  return /\.(mp4|m4v)$/i.test(file.name.trimEnd()) &&
    document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"') === "probably";
}
function erikaFailed(position: number, reason: string, streamError: boolean) {
  if (!erika.value) return;
  resumeAt = position;
  if ((preview.value?.native_video || preview.value?.segmented) && !software.value && !streamError) {
    // OffscreenCanvas can only be transferred once. Remount with a fresh canvas.
    software.value = true;
    return;
  }
  if (preview.value?.segmented && !refreshed) {
    retryDirect(preview.value.file);
    return;
  }
  playbackNotice.value = "liberika " + reason + "，已切换到应用内兼容播放。";
  void useCompatibilityPlayer(position);
}
async function useCompatibilityPlayer(position: number) {
  if (!erika.value) return;
  const current = attempt;
  resumeAt = position;
  erika.value = false;
  await nextTick();
  if (current === attempt) await playMedia();
}
const failure = ref("");
const buffering = ref(false);
const manualPlay = ref(false);
const pending = ref<Entry>();
const currentFile = computed(() => preview.value?.file ?? pending.value);
let timer: ReturnType<typeof setTimeout> | undefined;
let bufferedUntil = 0;
let attempt = 0;
let resumeAt = 0;
let refreshed = false;
let offset = 0;
let disposed = false;

function kind(file: Entry) {
  return file.folder ? "folder" : previewKind(file.name);
}
const hasVideo = computed(() => items.value.some(file => kind(file) === "video"));
const photos = computed(() => items.value.filter(file => kind(file) === "photo"));
const photoIndex = computed(() => photos.value.findIndex(file => file.id === currentFile.value?.id));
const nearbyPhotos = computed(() => {
  const start = Math.max(0, Math.min(photoIndex.value - 2, photos.value.length - 5));
  return photos.value.slice(start, start + 5);
});
function stepPhoto(delta: number) {
  if (photoIndex.value < 0) return;
  const target = photos.value[photoIndex.value + delta];
  if (target) void open(target);
}
function photoKey(event: KeyboardEvent) {
  if (event.target instanceof HTMLSelectElement || photoIndex.value < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    stepPhoto(event.key === "ArrowLeft" ? -1 : 1);
  }
}
function playable(file: Entry) {
  return kind(file) === "audio" || kind(file) === "video";
}
function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const power = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / 1024 ** power).toFixed(1) + ["", " KiB", " MiB", " GiB"][power];
}
async function load(path: string, append = false) {
  if (loading.value) return;
  loading.value = true;
  message.value = "";
  try {
    destination.value = "";
    const page = await readPage(path, append ? { items: items.value, offset, more: more.value } : undefined);
    items.value = page.items;
    directory.value = path;
    offset = page.offset;
    more.value = page.more;
  } catch (error) { message.value = String(error); }
  finally { loading.value = false; }
}
async function download(file: Entry) {
  if (saving.value) return;
  destination.value = "";
  saving.value = file.name;
  message.value = "";
  try { message.value = await invoke<string>("drive_download", { id: file.id, directory: directory.value }); }
  catch (error) { message.value = String(error); }
  finally { saving.value = ""; }
}
function release(ticket: string) {
  void invoke("drive_close", { ticket }).catch(() => {});
}
function ready() {
  clearTimeout(timer);
  buffering.value = false;
}
async function playMedia() {
  const player = media.value;
  if (!player || !preview.value || nativePlaying.value) return;
  manualPlay.value = false;
  buffer();
  try {
    await player.play();
  } catch (error) {
    if (media.value !== player || !preview.value || nativePlaying.value || erika.value) return;
    if (error instanceof DOMException && error.name === "NotSupportedError") {
      mediaError(player, 4);
      return;
    }
    ready();
    manualPlay.value = true;
  }
}
async function playNative() {
  const current = preview.value;
  if (!current?.native_video || nativePlaying.value) return;
  const player = media.value;
  if (player?.currentTime) resumeAt = player.currentTime;
  const position = Math.min(2147483647, Math.round(resumeAt * 1000));
  ready();
  nativePlaying.value = true;
  manualPlay.value = false;
  // Stop the WebView's network request before handing the ticket to Android.
  await nextTick();
  if (preview.value !== current) return;
  player?.removeAttribute("src");
  player?.load();
  try {
    await invoke("drive_native_video", { ticket: current.ticket, position });
    if (preview.value === current) close();
  } catch (error) {
    if (preview.value === current) fail(String(error));
  }
}
function imageError(event: Event) {
  const image = preview.value;
  if (!image || (event.target as HTMLImageElement).getAttribute("src") !== image.url) return;
  if (image.url.startsWith("data:")) {
    void open(image.file, { retry: true, original: true });
    return;
  }
  if (image.url.startsWith("http://127.0.0.1:")) {
    record("drive_image", "retry", { step:"loopback" });
    image.url = convertFileSrc(image.ticket, "drive");
    return;
  }
  record("drive_image", "error", { step:"protocol" });
  fail("图片预览失败，请重试或下载原文件。");
}

function retryDirect(file: Entry) {
  refreshed = true;
  if (media.value?.currentTime) resumeAt = media.value.currentTime;
  void open(file, { retry:true, automatic:true, original:true });
}
function mediaError(player: HTMLMediaElement | null, fallbackCode?: number) {
  const current = preview.value;
  if (!current || !player || media.value !== player || disposed || nativePlaying.value || erika.value) return;
  const code = player.error?.code ?? fallbackCode;
  if (code === 1) return; // User abort or a superseded resource.
  if (current.hls) return fallbackToOriginal();
  if (tryErikaOnError && (code === 3 || code === 4)) {
    tryErikaOnError = false;
    if (player.currentTime > 0) resumeAt = player.currentTime;
    ready();
    manualPlay.value = false;
    erika.value = true;
    return;
  }
  const reason = code === 2 ? "network" : code === 3 ? "decode" : code === 4 ? "unsupported" : "unknown";
  if (!refreshed && (code !== 3 || current.segmented)) {
    record("media_player", "retry", { step:"load", reason });
    retryDirect(current.file);
    return;
  }
  if (current.native_video) {
    record("media_player", "error", { step:"decode", reason });
    ready();
    playbackNotice.value = "兼容播放失败，请重试或手动选择系统播放器。";
    return;
  }
  fail(code === 3 ? "设备无法解码此文件，请下载原文件后尝试其他播放器。"
    : code === 2 ? "网盘数据传输中断，请检查网络后重试。"
    : "已重新获取播放链接，仍无法加载。请重试或下载原文件。");
}
function close() {
  software.value = false;
  playbackNotice.value = "";
  erika.value = false;
  nativePlaying.value = false;
  manualPlay.value = false;
  attempt++;
  hls?.destroy();
  hls = undefined;
  thumbnail?.release();
  thumbnail = undefined;
  qualityNotice.value = "";
  ready();
  tryErikaOnError = false;
  cache.value = undefined;
  if (preview.value?.ticket) release(preview.value.ticket);
  preview.value = pending.value = undefined;
  loading.value = false;
  failure.value = "";
}
function fail(reason: string) {
  const file = currentFile.value;
  if (failure.value || !file) return;
  if (playable(file)) record("media_player", "error", {
    step: buffering.value ? "buffer" : preview.value ? "decode" : "load", reason: reasonFor(reason)
  });
  if (media.value?.currentTime) resumeAt = media.value.currentTime;
  close();
  pending.value = file;
  failure.value = reason;
  void nextTick(() => dialog.value?.focus());
}
function watchBuffer() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (preview.value?.hls) return fallbackToOriginal();
    if (preview.value?.segmented && !refreshed) return retryDirect(preview.value.file);
    if (preview.value?.native_video) {
      record("media_player", "paused", { step:"buffer", reason:"timeout" });
      ready();
      manualPlay.value = true;
      playbackNotice.value = "视频缓冲较慢，可继续等待或手动选择系统播放器。";
    }
    else fail("缓冲超时，请检查网络后重试。");
  }, preview.value?.hls ? 20_000 : preview.value?.segmented ? 18_000 : preview.value && kind(preview.value.file) === "video" ? 300_000 : 30_000);
}
function bufferedEnd() {
  const ranges = media.value?.buffered;
  return ranges?.length ? ranges.end(ranges.length - 1) : 0;
}
function progress() {
  if (!buffering.value) return;
  const end = bufferedEnd();
  if (end > bufferedUntil) {
    bufferedUntil = end;
    watchBuffer();
  }
}
function buffer() {
  if (!preview.value || buffering.value || nativePlaying.value || manualPlay.value) return;
  buffering.value = true;
  bufferedUntil = bufferedEnd();
  watchBuffer();
}
function metadata() {
  if (buffering.value) watchBuffer();
  setSpeed();
  if (media.value && resumeAt > 0 && resumeAt < media.value.duration) {
    media.value.currentTime = resumeAt;
    resumeAt = 0;
  }
}
function changeQuality(video: boolean, mode: string) {
  if (video) videoMode.value = mode;
  else photoMode.value = mode;
  savePreference(video, mode);
  const file = currentFile.value;
  if (!file) return;
  if (video) resumeAt = media.value?.currentTime ?? erikaPlayer.value?.currentTime ?? resumeAt;
  void open(file, { retry: true });
}

function fallbackToOriginal() {
  if (!preview.value?.hls) return;
  resumeAt = media.value?.currentTime || resumeAt;
  void open(preview.value.file, { retry: true, original: true });
}

async function playHls(current: number) {
  const player = media.value;
  if (current !== attempt || !player || !preview.value?.hls) return;
  const url = preview.value.url;
  try {
    if (player.canPlayType("application/vnd.apple.mpegurl")) {
      player.src = url;
      await playMedia();
      return;
    }
    const { default: Hls } = await import("hls.js/light");
    if (current !== attempt) return;
    if (!Hls.isSupported()) return fallbackToOriginal();
    hls = new Hls({ enableWorker:false, maxBufferLength: 12, maxMaxBufferLength: 24, backBufferLength: 12,
      startPosition: resumeAt > 0 ? resumeAt : -1 });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (current === attempt && data.fatal) fallbackToOriginal();
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (current === attempt) void playMedia();
    });
    hls.attachMedia(player as HTMLVideoElement);
    hls.loadSource(url);
  } catch {
    if (current === attempt) fallbackToOriginal();
  }
}

async function open(file: Entry, options: { retry?: boolean; automatic?: boolean; original?: boolean } = {}) {
  const { retry, automatic, original } = options;
  if (file.folder) return load(child(directory.value, file.name));
  if (kind(file) === "file") return;
  close();
  const current = attempt;
  pending.value = file;
  void nextTick(() => dialog.value?.focus());
  loading.value = true;
  if (!automatic) refreshed = false;
  if (!retry) { speed.value = 1; resumeAt = 0; }
  message.value = "";
  try {
    const video = kind(file) === "video";
    const photo = kind(file) === "photo";
    if (kind(file) === "text") {
      timer = setTimeout(() => fail("文本读取超时，请重试。"), 30_000);
      const bytes = file.size === 0 ? [] : await invoke<ArrayBuffer | number[]>("drive_text", {directory:directory.value, id:file.id});
      if (disposed || current !== attempt) return;
      clearTimeout(timer);
      preview.value = {file, text:decodeText(bytes), ticket:"", url:""};
      pending.value = undefined;
      return;
    }
    const mode = rendition(video, video ? videoMode.value : photoMode.value, file.size);
    if (photo && mode === "thumbnail" && !original) {
      thumbnail = acquireThumbnail(directory.value, file.id, true);
      timer = setTimeout(() => {
        if (current === attempt) void open(file, { retry: true, original: true });
      }, 5000);
      const url = await thumbnail.result;
      if (disposed || current !== attempt) return;
      clearTimeout(timer);
      if (url) {
        preview.value = {file, ticket:"", url};
        pending.value = undefined;
        qualityNotice.value = "缩略图 · 可切换原图查看细节";
        return;
      }
    }
    timer = setTimeout(() => fail("获取网盘链接超时，请重试。"), 310_000);
    const quality = video && !original && mode !== "original" ? mode : undefined;
    const progress = !harmony && video ? new Channel<[number, number] | null>() : undefined;
    if (progress) {
      progress.onmessage = status => {
        if (disposed || current !== attempt) return;
        if (!status || status[0] === status[1]) {
          cache.value = undefined;
          record("drive_cache_video", status ? "ok" : "error");
        } else {
          if (status[0] === 0) record("drive_cache_video", "start");
          cache.value = { done: status[0], total: status[1] };
        }
      };
    }
    const result = await invoke<string | Stream>("drive_preview", { directory: directory.value, id: file.id, progress,
      ...(quality ? {quality} : {}), ...(harmony && automatic ? {direct:true} : {}) });
    const ticket = typeof result === "string" ? result : result.ticket;
    if (disposed || current !== attempt) return release(ticket);
    clearTimeout(timer);
    let stream: Stream;
    try { stream = typeof result === "string" ? { ticket, url: convertFileSrc(ticket, "drive") } : result; }
    catch (error) { release(ticket); throw error; }
    preview.value = { ...stream, file };
    pending.value = undefined;
    if (stream.hls) {
      qualityNotice.value = "当前画质 · " + quality + "p";
      buffer();
      await nextTick();
      await playHls(current);
      return;
    }
    if (mode !== "original") {
      if (video) qualityNotice.value = "转码流不可用，已切换原画";
      if (photo) qualityNotice.value = "缩略图不可用，已切换原图";
    }
    // Only the local range bridge can feed a decoder worker on HarmonyOS.
    // Native playback is tried first, and a credentialed direct URL never leaves it.
    const canUseErika = video && hasCanvas && (harmony
      ? stream.segmented && stream.url.startsWith("https://harbackup.invalid/media/")
      : "VideoDecoder" in window || !!stream.native_video);
    tryErikaOnError = !!canUseErika && !automatic && (harmony || supportsInlineMp4(file));
    erika.value = !!canUseErika && !automatic && !tryErikaOnError;
    if (playable(file) && !erika.value) {
      buffer();
      void nextTick(() => { if (current === attempt) void playMedia(); });
    }
  } catch (error) {
    if (current === attempt) fail(String(error));
  } finally {
    if (current === attempt) loading.value = false;
  }
}
function back() {
  if (operation.value) { manager.value?.cancel(); return true; }
  if (currentFile.value) dismiss();
  else if (directory.value !== "/") {
    if (!loading.value) void load(parent(directory.value));
  } else return false;
  return true;
}
defineExpose({ back });
function setSpeed() {
  if (media.value) media.value.playbackRate = speed.value;
}
onMounted(() => {
  if (!props.gallery) return void load("/");
  directory.value = props.gallery.directory;
  items.value = props.gallery.files.map(file => ({ ...file, folder: false }));
  const first = items.value.find(file => file.id === props.gallery?.id && kind(file) !== "file");
  if (first) void open(first);
  else emit("dismiss");
});
onUnmounted(() => { disposed = true; close(); });
</script>

<template>
  <section class="drive">
    <FeaturePanel v-if="!gallery" :inert="!!currentFile" name="drive" label="百度网盘"
      :icon="HardDrive" :note="items.length ? items.length + (more ? '+ 项' : ' 项') : ''"
      :hint="directory === '/' ? '全部文件' : directory">
      <div class="listing">
        <header>
          <button v-if="directory !== '/'" aria-label="上一级" :disabled="loading"
            @click="back"><ArrowLeft :size="18"/></button>
          <strong class="file-name" :title="directory">{{ directory === "/" ? "全部文件" : directory }}</strong>
          <button aria-label="新建文件夹" title="新建文件夹" :disabled="loading || !!saving" @click="manage('mkdir')">
            <FolderPlus :size="18" aria-hidden="true" /><span class="create-label">新建文件夹</span>
          </button>
          <button aria-label="刷新目录" :disabled="loading" @click="load(directory)"><RefreshCw :size="17"/></button>
        </header>
        <p role="status" :class="{ 'file-name': saving }" :title="saving || undefined">{{ saving ? "正在下载 · " + saving : loading ? "正在读取…" : message || (items.length ? "仅显示百度授权可访问的内容" : "此目录暂无可见文件") }}</p>
        <button v-if="destination" class="open-destination" @click="load(destination)"><Folder :size="16"/>打开目标文件夹</button>
        <div v-if="photos.length || hasVideo" class="quality-settings">
          <DriveQuality v-if="hasVideo" video :mode="videoMode" @change="changeQuality(true, $event)" />
          <DriveQuality v-if="photos.length" :video="false" :mode="photoMode" @change="changeQuality(false, $event)" />
        </div>
        <button v-if="photos.length" class="secondary gallery" :disabled="loading" @click="open(photos[0])">
          <Image :size="17" aria-hidden="true" />浏览图片 · {{ photos.length }} 张{{ more ? "（已加载）" : "" }}
        </button>
        <article v-for="file in items" :key="file.id" @contextmenu.prevent="manage('menu', file)"
          @keydown.f2.prevent="manage('rename', file)">
          <button class="entry" data-entry :disabled="loading || kind(file) === 'file'" @click="open(file)">
            <DriveThumbnail v-if="kind(file) === 'photo'" :directory="directory" :id="file.id" />
            <component v-else :is="{folder: Folder, photo: Image, video: Film, audio: Music, text: FileText, file: File}[kind(file)]" :size="23"/>
            <span class="entry-info"><span class="file-name" :title="file.name">{{ file.archivedName ? "已回收 · " + file.archivedName : file.name }}</span><small>{{ file.folder ? "文件夹" : size(file.size) }}
              {{ playable(file) ? " · 播放" : ["photo", "text"].includes(kind(file)) ? " · 预览" : "" }}</small></span>
          </button>
          <button v-if="!file.folder" class="file-action" :disabled="!!saving"
            :aria-label="'下载 ' + file.name" title="下载" @click="download(file)"><Download :size="14" aria-hidden="true"/></button>
          <button v-if="harmony && file.archivedName" class="secondary" :disabled="!!saving || loading"
            :aria-label="'还原 ' + file.archivedName" @click="restore(file)">还原</button>
          <button class="file-action" :disabled="loading || !!saving" aria-haspopup="dialog"
            :aria-label="'更多操作 ' + file.name" title="更多操作" @click="manage('menu', file)"><Ellipsis :size="18" aria-hidden="true"/></button>
          <button class="file-action remove" :disabled="loading || !!saving"
            :aria-label="'删除 ' + file.name" title="删除" @click="manage('delete', file)"><Trash2 :size="14" aria-hidden="true"/></button>
        </article>
        <button v-if="more" class="more" :disabled="loading" @click="load(directory, true)">加载更多</button>
      </div>
    </FeaturePanel>
    <div v-if="currentFile" ref="dialog" role="dialog" aria-modal="true" aria-label="文件预览" tabindex="-1" @keydown.esc="dismiss" @keydown="photoKey">
      <header><strong class="file-name" :title="currentFile.name">{{ currentFile.name }}</strong><button @click="dismiss">关闭预览</button></header>
      <div v-if="!nativePlaying && (kind(currentFile) === 'video' || kind(currentFile) === 'photo')" class="quality-settings">
        <DriveQuality :video="kind(currentFile) === 'video'" :mode="kind(currentFile) === 'video' ? videoMode : photoMode"
          @change="changeQuality(kind(currentFile!) === 'video', $event)" />
        <small v-if="qualityNotice" role="status">{{ qualityNotice }}</small>
      </div>
      <div v-if="failure && pending" class="preview-error">
        <DriveThumbnail v-if="kind(pending) === 'photo'" :directory="directory" :id="pending.id" fallback />
        <p role="alert" class="error">{{ failure }}</p>
        <button class="primary" @click="open(pending, { retry: true })">{{ playable(pending) ? "重试播放" : "重试预览" }}</button>
      </div>
      <MediaLoading v-else-if="!preview" class="preview-loading" :title="kind(currentFile) === 'text' ? '正在读取文本…' : '正在获取网盘链接…'" detail="正在准备预览，可随时关闭。" />
      <DriveText v-else-if="preview.text" :name="preview.file.name" :content="preview.text" />
      <PhotoPreview v-else-if="kind(preview.file) === 'photo'" :key="preview.url"
        :name="preview.file.name" :url="preview.url" @error="imageError" @step="stepPhoto" />
      <MediaLoading v-else-if="nativePlaying" class="preview-loading" title="正在使用系统播放器…" />
      <ErikaVideo ref="erikaPlayer" v-else-if="erika" :key="preview.ticket + software" :software="software" @failed="erikaFailed" :url="preview.url" :rate="speed"
        :start="resumeAt" @fallback="useCompatibilityPlayer" />
      <template v-else>
        <p v-if="playbackNotice" role="status">{{ playbackNotice }}</p>
        <component :is="kind(preview.file) === 'audio' ? 'audio' : 'video'" :key="preview.ticket" ref="media"
          controls playsinline preload="auto" :src="preview.hls ? undefined : preview.url" @progress="progress"
          @play="manualPlay = false; buffer()" @pause="ready"
          @loadedmetadata="metadata" @waiting="buffer" @seeking="buffer" @canplay="ready" @playing="ready(); manualPlay = false; playbackNotice = ''"
          @error="mediaError($event.target as HTMLMediaElement)" />
        <button v-if="manualPlay" class="primary" @click="playMedia">{{ kind(preview.file) === "audio" ? "播放音频" : "播放视频" }}</button>
        <MediaLoading v-else-if="buffering" :title="kind(preview.file) === 'audio' ? '正在缓冲音频…' : '正在缓冲视频…'" :detail="kind(preview.file) === 'audio' ? '收到足够数据后即可播放。' : '收到足够数据后即可播放，网络较慢时请耐心等待。'" />
        <button v-if="preview.native_video && playbackNotice && hasCanvas" @click="open(preview.file, { retry: true })">重试播放</button>
        <button v-if="preview.native_video" @click="playNative">使用系统播放器</button>
      </template>
      <small v-if="cache && preview && !nativePlaying">后台缓存 {{ size(cache.done) }} / {{ size(cache.total) }}</small>
      <div v-if="photoIndex >= 0 && photos.length > 1" class="photo-strip" role="group" aria-label="图片缩略图">
        <button v-for="photo in nearbyPhotos" :key="photo.id" type="button" :aria-label="photo.name"
          :aria-current="currentFile.id === photo.id ? 'true' : undefined"
          @click="currentFile?.id !== photo.id && open(photo)">
          <DriveThumbnail :directory="directory" :id="photo.id" />
        </button>
      </div>
      <nav v-if="photoIndex >= 0 && photos.length > 1" class="photo-nav" aria-label="切换图片">
        <button :disabled="photoIndex === 0" @click="stepPhoto(-1)">上一张</button>
        <span aria-live="polite">{{ photoIndex + 1 }} / {{ photos.length }}</span>
        <button :disabled="photoIndex === photos.length - 1" @click="stepPhoto(1)">下一张</button>
      </nav>
      <footer v-if="!nativePlaying">
        <label v-if="preview && playable(preview.file)">倍速
          <select v-model.number="speed" aria-label="播放速度" @change="setSpeed">
            <option v-for="rate in [0.5,0.75,1,1.25,1.5,1.75,2,2.5,3]" :key="rate" :value="rate">{{ rate }}×</option>
          </select>
        </label>
        <small v-if="gallery && message" role="status">{{ message }}</small>
        <button :disabled="!!saving" @click="download(currentFile); if (!gallery) close()">下载原文件</button>
      </footer>
    </div>
    <DriveManager v-if="operation" ref="manager" :recoverable="harmony" v-bind="operation" :directory="directory" :listing="{ items, more, offset }"
      @cancel="cancelManagement" @changed="changed" @failed="operation = undefined; message = $event" />
  </section>
</template>

<style scoped>
.quality-settings { display:flex; align-items:center; gap:8px 18px; flex-wrap:wrap; }
.listing { display: flex; flex-direction: column; gap: 10px; }
.remove { color: var(--destructive); background: var(--danger-muted); }
.open-destination { align-self: flex-start; }
@media (max-width: 520px) {
  .create-label, .file-action.remove { display: none; }
  .listing header { gap: 6px; }
  .listing header button { width: 42px; padding: 0; }
}
.entry-info { flex: 1 1 0%; width: 0; min-width: 0; overflow: hidden; }
.entry-info small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.file-action { flex: none; width: 40px; min-height: 44px; padding: 0; box-shadow: none; }
header, article, footer { display: flex; align-items: center; gap: 10px; }
strong, .entry { flex: 1; min-width: 0; }
header strong { font-size: 18px; }
header button { flex: none; }
article { border-top: 1px solid var(--border); padding-top: 8px; gap: 6px; }
.entry { text-align: left; justify-content: start; background: transparent; box-shadow: none; border: 0; padding: 6px 2px 6px 0; gap: 8px; font-size: 15px; }
.entry:disabled { opacity: 1; cursor: default; }
.entry svg { color: var(--primary); }
small { display: block; font-weight: 400; margin-top: 4px; }
.preview-error { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); }
.preview-loading { flex: 1; }
[role=dialog] {
  position: fixed; inset: 0; z-index: 100; display: flex; flex-direction: column;
  padding: max(18px,env(safe-area-inset-top)) 16px max(20px,env(safe-area-inset-bottom));
  background: var(--background); gap: 16px; overflow: auto;
}
audio { width: 100%; margin-block: auto; }
.gallery { align-self: flex-start; }
.photo-strip { display: flex; justify-content: center; gap: 6px; }
.photo-strip button { flex: none; padding: 1px; border: 2px solid transparent; background: transparent; }
.photo-strip button[aria-current] { border-color: var(--primary); }
@media (max-height: 500px), (max-width: 320px) {
  .photo-strip .thumbnail { width: 34px; height: 34px; }
}
.photo-nav { display: flex; justify-content: space-between; gap: 6px; align-items: center; flex-wrap: wrap; }
video { width: 100%; object-fit: contain; min-height: 0; flex: 1; background: #09090b; border-radius: var(--radius); }
footer { justify-content: space-between; flex-wrap: wrap; margin-top: auto; }
footer button { margin-left: auto; }
</style>
