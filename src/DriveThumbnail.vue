<script lang="ts">
import { invoke } from "./diagnostics";

// Share requests between the list and preview strip only while a thumbnail is visible.
const active = new Map<string, { users: number; result: Promise<string> }>();
const waiting: (() => void)[] = [];
let running = 0;

async function loadThumbnail(directory: string, id: string, key: string) {
  if (running >= 3) await new Promise<void>(resolve => waiting.push(resolve));
  running++;
  try {
    if (!active.has(key)) return "";
    const bytes = await invoke<ArrayBuffer | number[]>("drive_thumbnail", { directory, id });
    // Mobile bridges may return a JSON byte array instead of an ArrayBuffer.
    if (!bytes) return "";
    const data = new Uint8Array(bytes);
    if (!data.length) return "";
    const type = ({255:"jpeg",137:"png",71:"gif",82:"webp"} as Record<number,string>)[data[0]];
    if (!type) return "";
    return await new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve("");
      reader.readAsDataURL(new Blob([data], { type: "image/" + type }));
    });
  } catch { return ""; }
  finally { running--; waiting.shift()?.(); }
}
</script>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { Image } from "@lucide/vue";
const props = defineProps<{ directory: string; id: string; fallback?: boolean }>();
const box = ref<HTMLElement>();
const visible = ref(false);
const src = ref("");
let observer: IntersectionObserver | undefined;
onMounted(() => {
  if (!("IntersectionObserver" in window)) { visible.value = true; return; }
  observer = new IntersectionObserver(entries => {
    visible.value = entries[entries.length - 1].isIntersecting;
  }, { rootMargin: "120px" });
  observer.observe(box.value!);
});
onUnmounted(() => observer?.disconnect());
watch(() => [props.directory, props.id, visible.value] as const, ([directory, id, shown], _, cleanup) => {
  src.value = "";
  if (!shown) return;
  const key = JSON.stringify([directory, id]);
  let task = active.get(key);
  if (!task) {
    task = { users: 0, result: Promise.resolve().then(() => loadThumbnail(directory, id, key)) };
    active.set(key, task);
  }
  task.users++;
  let disposed = false;
  task.result.then(value => { if (!disposed) src.value = value; });
  cleanup(() => {
    disposed = true;
    if (--task.users === 0) active.delete(key);
  });
});
</script>
<template>
  <span ref="box" class="thumbnail" :class="{ fallback }" :aria-hidden="!fallback">
    <img v-if="src" :src="src" alt="" decoding="async" @error="src = ''" />
    <Image v-else-if="!fallback" :size="21" />
    <small v-if="fallback && src">网盘缩略图</small>
  </span>
</template>
<style scoped>
.thumbnail {
  display: grid; place-items: center; width: 44px; height: 44px; flex: none;
  overflow: hidden; border-radius: 8px; background: var(--muted); color: var(--primary);
}
img { width: 100%; height: 100%; object-fit: cover; min-height: 0; }
.fallback { width: 100%; height: auto; background: transparent; }
.fallback img { object-fit: contain; height: min(34vh, 320px); }
</style>
