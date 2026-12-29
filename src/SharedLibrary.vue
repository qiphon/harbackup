<script setup lang="ts">
import { Download, File, FileText, FolderOpen, Images, RefreshCw, X } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { invoke } from "./diagnostics";
import { lanFileSize } from "./lanFileSize";
import type { Catalog, Item, Kind } from "./lanLibrary";
import LanPhoto from "./LanPhoto.vue";

const props = defineProps<{ link:string; name:string }>();
const sections = [
  { kind:"photos", title:"相册", icon:Images },
  { kind:"files", title:"文件", icon:FolderOpen },
] as const;
const catalog = ref<Catalog>();
const selected = ref<Kind>();
const limit = ref(12);
const items = computed(() => selected.value ? catalog.value?.[selected.value] ?? [] : []);
const working = ref("");
const problem = ref("");
const status = ref("");
const offline = ref("");
const preview = ref<{id:string; text:string}>();
const loading = ref(false);
let timer: ReturnType<typeof setInterval>;
let disposed = false;

function select(kind?:Kind) {
  selected.value = kind;
  limit.value = 12;
  preview.value = undefined;
  status.value = problem.value = "";
}
async function refresh() {
  if (loading.value || disposed) return;
  loading.value = true;
  try {
    const data = await invoke<Catalog | null>("lan_library_remote", {
      link:props.link, revision:catalog.value?.revision ?? null,
    });
    if (disposed) return;
    offline.value = "";
    if (data) {
      catalog.value = data;
      if (selected.value && !data[selected.value]) select();
      if (!items.value.some(f => f.id === preview.value?.id)) preview.value = undefined;
    }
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
});
onBeforeUnmount(() => {
  disposed = true;
  clearInterval(timer);
  document.removeEventListener("visibilitychange", visibility);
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
      <button type="button" aria-label="刷新对方的共享内容" :disabled="loading" @click="refresh">
        <RefreshCw :size="16" :class="{spin:loading}" />
      </button>
    </header>
    <small v-if="offline">{{ offline }}</small>
    <small v-else-if="!catalog?.photos && !catalog?.files">{{ !catalog && loading ? "正在读取…" : "对方暂未开启同步。" }}</small>
    <div v-else class="tabs">
      <template v-for="section in sections" :key="section.kind">
        <button v-if="catalog[section.kind]" type="button" :aria-pressed="selected === section.kind"
          @click="select(selected === section.kind ? undefined : section.kind)">
          <component :is="section.icon" :size="16" />{{ section.title }} · {{ catalog[section.kind]?.length }}
        </button>
      </template>
    </div>
    <small v-if="selected && !items.length">对方还没有添加内容。</small>
    <ul v-else-if="selected" :class="{gallery:selected==='photos'}">
      <li v-for="item in items.slice(0,limit)" :key="item.id">
        <LanPhoto :source="item.id" :link="link" :name="item.name" :bytes="item.bytes" :compact="selected==='files'">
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
      </li>
    </ul>
    <button v-if="items.length > limit" type="button" @click="limit+=12">显示更多</button>
    <small v-if="working || status" role="status">{{ working ? "正在读取文件…" : status }}</small>
    <small v-if="problem" class="error" role="alert">{{ problem }}</small>
  </div>
</template>

<style scoped>
.remote { display:grid; grid-template-columns:minmax(0,1fr); gap:7px; border-top:1px solid var(--border); padding-top:6px; }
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
