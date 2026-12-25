<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";
import { ZoomIn, ZoomOut } from "@lucide/vue";
import MediaLoading from "./MediaLoading.vue";

defineProps<{ name: string; url: string }>();
const emit = defineEmits<{ error: [event: Event]; step: [delta: number] }>();
const image = ref<HTMLImageElement>();
const loaded = ref(false);
const scale = ref(1);
const x = ref(0);
const y = ref(0);
let timeout: ReturnType<typeof setTimeout>;
function failed(e: Event) {
  clearTimeout(timeout);
  emit("error", e);
}
function finish() {
  clearTimeout(timeout);
  loaded.value = true;
}
onMounted(() => {
  if (!loaded.value) timeout = setTimeout(() => image.value?.dispatchEvent(new Event("error")), 60000);
});
onUnmounted(() => clearTimeout(timeout));

function move(dx: number, dy: number) {
  const box = image.value;
  if (!box) return;
  const fit = Math.min(box.clientWidth / (box.naturalWidth || 1), box.clientHeight / (box.naturalHeight || 1));
  const limitX = Math.max(0, (box.naturalWidth * fit * scale.value - box.clientWidth) / 2);
  const limitY = Math.max(0, (box.naturalHeight * fit * scale.value - box.clientHeight) / 2);
  x.value = Math.max(-limitX, Math.min(limitX, x.value + dx));
  y.value = Math.max(-limitY, Math.min(limitY, y.value + dy));
}
function zoom(value: number) {
  scale.value = Math.max(1, Math.min(4, value));
  move(0, 0);
}

const points = new Map<number, {x:number; y:number}>();
let swipe: {x:number; y:number} | undefined;
function distance() {
  const [a,b] = [...points.values()];
  return Math.hypot(a.x-b.x, a.y-b.y);
}
function down(e: PointerEvent) {
  if (e.button !== 0 || points.size >= 2) return;
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  const point = {x:e.clientX, y:e.clientY};
  points.set(e.pointerId, point);
  swipe = points.size === 1 && scale.value === 1 ? point : undefined;
}
function drag(e: PointerEvent) {
  const old = points.get(e.pointerId);
  if (!old) return;
  const before = points.size === 2 ? distance() : 0;
  points.set(e.pointerId, {x:e.clientX, y:e.clientY});
  if (before) zoom(scale.value * distance() / before);
  else if (scale.value > 1) move(e.clientX-old.x, e.clientY-old.y);
}
function end(e: PointerEvent) {
  if (!points.delete(e.pointerId)) return;
  const start = swipe;
  swipe = undefined;
  if (!start || e.type !== "pointerup" || scale.value !== 1) return;
  const dx = e.clientX-start.x;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(e.clientY-start.y)*1.5) emit("step",dx < 0 ? 1 : -1);
}
</script>

<template>
  <div class="photo-stage" :aria-busy="!loaded" @pointerdown="down" @pointermove="drag"
    @pointerup="end" @pointercancel="end" @lostpointercapture="end" @dblclick="zoom(scale > 1 ? 1 : 2)">
    <img ref="image" :alt="name" :src="url" draggable="false" @load="finish"
      @error="failed"
      :style="{ transform: 'translate('+x+'px,'+y+'px) scale('+scale+')', opacity: loaded ? 1 : 0 }" />
    <MediaLoading v-if="!loaded" title="正在加载图片…" />
  </div>
  <div v-if="loaded" class="zoom" role="group" aria-label="缩放图片">
    <button aria-label="缩小" :disabled="scale <= 1" @click="zoom(scale - 0.5)"><ZoomOut :size="18" /></button>
    <button aria-label="还原图片" @click="zoom(1)">{{ Math.round(scale * 100) }}%</button>
    <button aria-label="放大" :disabled="scale >= 4" @click="zoom(scale + 0.5)"><ZoomIn :size="18" /></button>
  </div>
</template>

<style scoped>
.photo-stage { position: relative; flex: 1; min-height: 120px; overflow: hidden; touch-action: none; user-select: none; display: grid; border-radius: var(--radius); background: #09090b; }
img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
.zoom { display: flex; justify-content: center; gap: 8px; }
.zoom button { min-width: 44px; min-height: 44px; }
</style>
