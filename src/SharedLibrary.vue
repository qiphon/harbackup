<script setup lang="ts">
import { ArrowLeft, Download, File, FileText, FolderOpen, Images, RefreshCw, X } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { invoke } from "./diagnostics";
import { lanFileSize } from "./lanFileSize";
import type { Catalog, Item, Kind, Page } from "./lanLibrary";
import LanVideo from "./LanVideo.vue";
import LanPhoto from "./LanPhoto.vue";

const props = defineProps<{ link:string; name:string }>();
const sections = [
  { kind:"photos", title:"相册", icon:Images },
  { kind:"files", title:"文件夹", icon:FolderOpen },
] as const;
const catalog = ref<Catalog>();
const selected = ref<Kind>();
const limit = ref(12);
const roots = computed(() => selected.value ? catalog.value?.[selected.value] ?? [] : []);
const trail = ref<Item[]>([]);
const folder = computed(() => trail.value[trail.value.length-1]);
const page = ref<Page>();
const paging = ref(false);
const items = computed(() => folder.value ? page.value?.items ?? [] : roots.value);
let generation = 0;
let lastPageLoad = 0;
function video(item:Item) {
  return item.video || /\.(mp4|m4v|mov|webm|mkv|3gpp?|avi|mpeg|mpg|ts|m2ts|flv|wmv)$/i.test(item.name);
}
const working = ref("");
const problem = ref("");
const status = ref("");
const offline = ref("");
const preview = ref<{id:string; text:string}>();
const loading = ref(false);
let timer: ReturnType<typeof setInterval>;
let disposed = false;

function navigate(path: Item[]) {
  generation++;
  trail.value = path;
  page.value = undefined;
  paging.value = false;
  limit.value = 12;
  preview.value = undefined;
  status.value = problem.value = "";
  if (path.length) void loadPage();
}
function select(kind?:Kind) {
  selected.value = kind;
  const rows = roots.value;
  navigate(kind === "photos" && rows.length === 1 && rows[0].folder ? [rows[0]] : []);
}
function back(event: Event) {
  // The active media or consent dialog gets first refusal on system back.
  if (!selected.value || document.querySelector("dialog[open]") || document.fullscreenElement) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (preview.value) preview.value = undefined;
  else if (trail.value.length > 1 || (folder.value && (selected.value !== "photos" || roots.value.length > 1)))
    navigate(trail.value.slice(0, -1));
  else select();
}
async function loadPage(offset = 0) {
  if (!folder.value || paging.value || disposed) return;
  const id = folder.value.id;
  const seq = generation;
  paging.value = true;
  lastPageLoad = Date.now();
  try {
    const data = await invoke<Page>("lan_library_page", {link:props.link,id,offset});
    if (disposed || seq !== generation) return;
    const previous = offset ? page.value?.items ?? [] : [];
    const existing = new Set(previous.map(row => row.id));
    page.value = {items:[...previous,...data.items.filter(row => !existing.has(row.id))],next:data.next};
    if (offset) limit.value += 12;
    problem.value = "";
    if (!items.value.some(f => f.id === preview.value?.id)) preview.value = undefined;
  } catch {
    if (seq === generation) {
      page.value = undefined;
      problem.value = "无法打开共享目录，请检查对方的访问权限并刷新。";
    }
  } finally { if (seq === generation) paging.value = false; }
}
async function refresh(force = false) {
  if (loading.value || disposed) return;
  loading.value = true;
  try {
    const data = await invoke<Catalog | null>("lan_library_remote", {
      link:props.link, revision:catalog.value?.revision ?? null,
    });
    if (disposed) return;
    offline.value = "";
    if (data) {
      const showAlbum = !selected.value && !catalog.value?.photos && data.photos?.length === 1 && data.photos[0].folder;
      catalog.value = data;
      if (showAlbum) select("photos");
      else if (trail.value.length && !roots.value.some(r => r.id === trail.value[0].id)) select(selected.value);
      if (selected.value && !data[selected.value]) select();
      if (!items.value.some(f => f.id === preview.value?.id)) preview.value = undefined;
    }
    if (folder.value && !paging.value && (force || (!working.value && !document.querySelector("dialog[open]") && Date.now() - lastPageLoad > 12000 &&
        limit.value <= 12))) await loadPage();
  } catch (e) {
    offline.value = typeof e === "string" ? e : "暂时无法读取对方的共享内容。";
    catalog.value = undefined;
    select();
  } finally { loading.value = false; }
}
function visibility() {
  if (!document.hidden) void refresh();
}
onMounted(() => {
  void refresh();
  timer = setInterval(visibility, 3000);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("autobackup-back", back, true);
});
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  clearInterval(timer);
  document.removeEventListener("visibilitychange", visibility);
  window.removeEventListener("autobackup-back", back, true);
});
function textFile(item:Item) {
  return item.bytes <= 1024 * 1024 && /\.(txt|md|csv|log|json|xml|ini|yaml|yml)$/i.test(item.name);
}
async function read(item:Item, save:boolean) {
  if (working.value) return;
  working.value = item.id;
  status.value = problem.value = "";
  try {
    const args = { link:props.link, id:item.id };
    if (save) {
      status.value = "已保存到 " + await invoke<string>("lan_library_save", args);
    } else {
      const data = await invoke<ArrayBuffer>("lan_library_preview", args);
      if (!items.value.some(f => f.id === item.id)) return;
      preview.value = {id:item.id, text:new TextDecoder().decode(data)};
    }
  } catch (e) {
    problem.value = typeof e === "string" ? e : "读取失败，请刷新后重试。";
  } finally { working.value = ""; }
}
</script>

<template>
  <div class="remote">
    <header>
      <strong>{{ name }} 分享给我</strong>
      <button type="button" aria-label="刷新对方的共享内容" :disabled="loading" @click="refresh(true)">
        <RefreshCw :size="16" :class="{spin:loading}" />
      </button>
    </header>
    <small v-if="offline">{{ offline }}</small>
    <small v-else-if="!catalog?.photos && !catalog?.files">{{ !catalog && loading ? "正在读取…" : "对方暂未开启共享。" }}</small>
    <div v-else class="tabs">
      <template v-for="section in sections" :key="section.kind">
        <button v-if="catalog[section.kind]" type="button" :aria-pressed="selected === section.kind"
          @click="select(selected === section.kind ? undefined : section.kind)">
          <component :is="section.icon" :size="16" />{{ section.title }}<template v-if="section.kind === 'photos' && catalog.photos?.some(row => row.folder)">与视频</template><template v-else> · {{ catalog[section.kind]?.length }}</template>
        </button>
      </template>
    </div>
    <div v-if="folder" class="location">
      <button v-if="trail.length > 1 || selected !== 'photos' || roots.length > 1" type="button"
        aria-label="返回上级目录" @click="navigate(trail.slice(0,-1))"><ArrowLeft :size="16" /></button>
      <strong class="file-name">{{ folder.name }}</strong>
    </div>
    <small v-if="paging" role="status">正在读取目录…</small>
    <small v-if="selected && !items.length && !paging && !problem">暂无共享内容。</small>
    <ul v-else-if="selected" :class="{gallery:selected==='photos'}">
      <li v-for="item in items.slice(0,limit)" :key="item.id">
        <button v-if="item.folder" class="folder" type="button" @click="navigate([...trail,item])">
          <FolderOpen :size="22"/><span class="file-name">{{ item.name }}</span>
        </button>
        <template v-else>
        <LanVideo v-if="video(item)" :link="link" :item="item" :compact="selected==='files'" />
        <LanPhoto v-else :thumbnail="item.thumbnail" :source="item.id" :link="link" :name="item.name" :bytes="item.bytes" :compact="selected==='files'">
          <File :size="24" />
        </LanPhoto>
        <div class="meta">
          <span class="file-name" :title="item.name">{{ item.name }}</span>
          <small>{{ lanFileSize(item.bytes) }}</small>
        </div>
        <button v-if="textFile(item)" type="button" :disabled="!!working"
          :aria-label="'查看文本 ' + item.name" @click="read(item,false)"><FileText :size="17" /></button>
        <button type="button" :aria-label="'保存 ' + item.name" :disabled="!!working" @click="read(item,true)">
          <Download :size="17" />
        </button>
        <div v-if="preview?.id === item.id" class="text-preview">
          <button type="button" aria-label="关闭文本预览" @click="preview=undefined"><X :size="16" /></button>
          <pre>{{ preview.text || "空文件" }}</pre>
        </div>
        </template>
      </li>
    </ul>
    <button v-if="items.length > limit" type="button" @click="limit+=12">显示更多</button>
    <button v-else-if="page?.next != null" type="button" :disabled="paging" @click="loadPage(page.next)">显示更多</button>
    <small v-if="working || status" role="status">{{ working ? "正在读取文件…" : status }}</small>
    <small v-if="problem" class="error" role="alert">{{ problem }}</small>
  </div>
</template>

<style scoped>
.remote { display:grid; grid-template-columns:minmax(0,1fr); gap:7px; border-top:1px solid var(--border); padding-top:6px; }
.location, .folder { display:flex; gap:8px; align-items:center; min-width:0; font-size:14px; }
.folder { grid-column:1/-1; flex:1; justify-content:flex-start; min-height:46px; }
.folder svg { color:var(--primary); flex:none; }
header, .tabs { display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; }
header strong { font-size:14px; min-width:0; flex:1; }
button { padding:7px; min-height:36px; min-width:36px; }
header button, li > button { border:0; background:transparent; box-shadow:none; }
.tabs button { flex:1; }
ul { display:grid; grid-template-columns:minmax(0,1fr); max-height:min(55vh,520px); overflow:auto; padding:0; margin:0; gap:8px; }
li { display:flex; align-items:center; flex-wrap:wrap; gap:5px; border-bottom:1px solid var(--border); padding-block:5px; }
.meta { flex:1; min-width:0; font-size:14px; }
.meta .file-name { display:block; }
.gallery { grid-template-columns:repeat(auto-fill,minmax(min(116px,100%),1fr)); }
.gallery li { display:grid; grid-template-columns:minmax(0,1fr) auto; border:0; }
.gallery li :deep(.thumbnail), .gallery li > svg { grid-column:1/-1; width:100%; height:110px; background:var(--muted); }
.text-preview { flex-basis:100%; background:var(--muted); padding:8px; border-radius:var(--radius); min-width:0; }
.text-preview button { float:right; }
pre { max-height:32vh; overflow:auto; margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
</style>
