<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue";
import { acquireThumbnail } from "./driveThumbnail";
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
  const task = acquireThumbnail(directory, id);
  let disposed = false;
  task.result.then(value => { if (!disposed) src.value = value; });
  cleanup(() => {
    disposed = true;
    task.release();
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
