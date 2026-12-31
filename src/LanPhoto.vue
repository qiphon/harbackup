<script setup lang="ts">
import { Image as ImageIcon, X } from "@lucide/vue";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { previewable, receivedPhoto } from "./lanPhoto";
import PhotoPreview from "./PhotoPreview.vue";

const props = defineProps<{ name: string; bytes: number; source?: string | File; compact?: boolean; link?: string; thumbnail?:boolean }>();
const button = ref<HTMLButtonElement>();
const dialog = ref<HTMLDialogElement>();
const url = ref("");
const visible = ref(false);
const failed = ref(false);
const opened = ref(false);
const available = computed(() => !!props.source && (props.thumbnail || previewable(props.name, props.bytes)));

function close() {
  window.removeEventListener("autobackup-back", back, true);
  dialog.value?.close?.();
  opened.value = false;
}
function back(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  close();
}
async function open() {
  if (!url.value || opened.value) return;
  opened.value = true;
  await nextTick();
  if (!dialog.value) return;
  if (dialog.value.showModal) dialog.value.showModal();
  else dialog.value.open = true;
  window.addEventListener("autobackup-back", back, true);
}
onUnmounted(close);
watch([() => props.source, () => props.link], () => { close(); failed.value = false; });

// A history may contain 100 messages and several hidden peer conversations.
// Load only visible rows and release decoded images once they scroll away.
watch(button, (el, _, cleanup) => {
  visible.value = false;
  if (!el) return;
  if (typeof IntersectionObserver === "undefined") { visible.value = true; return; }
  const observer = new IntersectionObserver(entries => { visible.value = entries[entries.length - 1].isIntersecting; });
  observer.observe(el);
  cleanup(() => observer.disconnect());
});
const needed = computed(() => available.value && !failed.value && (visible.value || opened.value));
watch([needed, () => props.source, () => props.name, () => props.link], async ([load, source, name, link], _, cleanup) => {
  if (!load || !source) return;
  let stale = false;
  cleanup(() => {
    stale = true;
    if (url.value) URL.revokeObjectURL(url.value);
    url.value = "";
  });
  try {
    const ext = name.trimEnd().split(".").pop()!.toLowerCase();
    const type = "image/" + (ext === "jpg" ? "jpeg" : ext);
    let image: Blob;
    if (typeof source === "string") {
      let jpeg = props.thumbnail;
      const data = await receivedPhoto(source, () => !stale, link, jpeg).catch(() => {
        if (stale || !jpeg || !previewable(name,props.bytes)) return;
        jpeg = false;
        return receivedPhoto(source, () => !stale, link);
      });
      if (stale) return;
      if (!data || (!jpeg && data.byteLength !== props.bytes)) throw new Error("Incomplete image");
      image = new Blob([data], { type:jpeg ? "image/jpeg" : type });
    } else {
      image = source.slice(0, source.size, type);
    }
    url.value = URL.createObjectURL(image);
  } catch {
    if (!stale) failed.value = true;
  }
});
function fail() { close(); failed.value = true; }
</script>

<template>
  <button v-if="available && !failed" ref="button" type="button" class="thumbnail" :class="{ compact }"
    :aria-label="'预览 ' + name" :disabled="!url" aria-haspopup="dialog" @click="open">
    <img v-if="url" :key="url" :src="url" alt="" decoding="async" @error="fail" />
    <ImageIcon v-else :size="20" aria-hidden="true" />
  </button>
  <slot v-else />
  <dialog v-if="opened && url" ref="dialog" :aria-label="'预览 ' + name" @cancel.prevent="close" @click.self="close">
    <header>
      <strong class="file-name" :title="name">{{ name }}</strong>
      <button type="button" autofocus aria-label="关闭图片预览" @click="close"><X :size="20" /></button>
    </header>
    <PhotoPreview :name="name" :url="url" @error="fail" />
  </dialog>
</template>

<style scoped>
.thumbnail {
  display:flex; width:152px; max-width:100%; height:108px; overflow:hidden; padding:0;
  background:var(--muted); border:1px solid var(--border); border-radius:var(--radius);
}
.thumbnail.compact { flex:none; width:48px; height:48px; }
.thumbnail img { width:100%; height:100%; object-fit:cover; }
dialog {
  box-sizing:border-box; width:min(94vw,960px); height:88vh; height:88dvh;
  padding:12px; border:1px solid var(--border); border-radius:var(--radius);
  background:var(--card); color:var(--foreground);
}
dialog[open] { display:flex; flex-direction:column; gap:10px; }
dialog::backdrop { background:#000a; }
header { display:flex; align-items:center; justify-content:space-between; gap:12px; }
header button { flex:none; width:44px; height:44px; padding:0; }
</style>
