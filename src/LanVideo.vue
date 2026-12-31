<script setup lang="ts">
import { Play, X } from "@lucide/vue";
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { invoke } from "./diagnostics";
import { receivedPhoto } from "./lanPhoto";
import type { Item } from "./lanLibrary";

const props = defineProps<{item:Item; link:string; compact:boolean}>();
const poster = ref("");
const button = ref<HTMLButtonElement>();
let disposed = false;
let observer: IntersectionObserver | undefined;
async function loadPoster() {
  observer?.disconnect();
  try {
    const data = await receivedPhoto(props.item.id, () => !disposed, props.link, true);
    if (data && !disposed) poster.value = URL.createObjectURL(new Blob([data], {type:"image/jpeg"}));
  } catch { /* Playing the original is independent of the cover image. */ }
}
onMounted(() => {
  if (!props.item.thumbnail || !button.value) return;
  if (typeof IntersectionObserver === "undefined") return void loadPoster();
  observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) void loadPoster();
  });
  observer.observe(button.value);
});
const dialog = ref<HTMLDialogElement>();
const visible = ref(false);
const url = ref("");
const error = ref("");
let generation = 0;
function release(close:string) {
  void invoke("lan_library_video", {link:props.link, close}).catch(() => {});
}
function close() {
  generation++;
  window.removeEventListener("autobackup-back", back, true);
  dialog.value?.close?.();
  visible.value = false;
  if (url.value) release(url.value);
  url.value = "";
}
function back(e:Event) {
  e.preventDefault();
  e.stopImmediatePropagation();
  close();
}
async function play() {
  const id = ++generation;
  visible.value = true;
  error.value = "";
  await nextTick();
  if (!dialog.value || id !== generation) return;
  if (dialog.value.showModal) dialog.value.showModal();
  else dialog.value.open = true;
  window.addEventListener("autobackup-back",back,true);
  try {
    const source = await invoke<string>("lan_library_video", {link:props.link,id:props.item.id});
    if (id !== generation) return release(source);
    url.value = source;
  } catch {
    error.value = "视频不可用，请检查连接和共享权限。";
  }
}
onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  if (poster.value) URL.revokeObjectURL(poster.value);
  close();
});
</script>

<template>
  <button ref="button" type="button" class="thumbnail" :class="{compact}" :aria-label="'播放 ' + item.name" aria-haspopup="dialog" @click="play">
    <img v-if="poster" :src="poster" alt="" />
    <span><Play :size="18" /><template v-if="!compact">视频</template></span>
  </button>
  <dialog v-if="visible" ref="dialog" :aria-label="item.name" @cancel.prevent="close" @click.self="close">
    <header>
      <strong class="file-name">{{ item.name }}</strong>
      <button type="button" aria-label="关闭视频" autofocus @click="close"><X :size="18" /></button>
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <video v-else-if="url" :src="url" controls playsinline autoplay
      @error="error='播放中断或格式不支持，请刷新重试或保存后播放。'" />
    <p v-else role="status">正在连接视频…</p>
  </dialog>
</template>

<style scoped>
.thumbnail img { position:absolute; inset:0; object-fit:cover; width:100%; height:100%; }
.thumbnail span { position:relative; display:flex; align-items:center; gap:4px; padding:5px; border-radius:var(--radius); }
.thumbnail img + span { background:#000a; color:white; }
.thumbnail { position:relative; overflow:hidden; display:flex; gap:6px; align-items:center; justify-content:center; color:var(--primary); }
.compact { flex:none; width:48px; height:48px; }
dialog { width:min(92vw,960px); padding:12px; background:var(--card); color:var(--foreground); border:1px solid var(--border); border-radius:var(--radius); }
dialog::backdrop { background:#000a; }
header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
video { width:100%; max-height:75dvh; display:block; margin-top:8px; }
</style>
