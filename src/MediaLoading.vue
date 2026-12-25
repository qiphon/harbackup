<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { LoaderCircle } from "@lucide/vue";

defineProps<{ title: string; detail?: string }>();
const elapsed = ref(0);
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  const started = Date.now();
  timer = setInterval(() => { elapsed.value = Math.max(0, Math.floor((Date.now() - started) / 1000)); }, 1000);
});
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
  <div class="media-loading">
    <div class="media-loading-status" role="status">
      <span class="media-spinner" aria-hidden="true"><LoaderCircle :size="32" /></span>
      <strong>{{ title }}</strong>
      <small v-if="detail">{{ detail }}</small>
    </div>
    <small class="media-elapsed" aria-label="已等待时间">已等待 {{ Math.floor(elapsed / 60) }}:{{ String(elapsed % 60).padStart(2, "0") }}</small>
  </div>
</template>

<style scoped>
.media-loading {
  display: grid; place-content: center; justify-items: center; text-align: center;
  gap: 14px; min-height: 132px; padding: 22px 16px; color: var(--foreground);
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
}
.media-loading-status { display: grid; justify-items: center; gap: 10px; }
.media-spinner { display: grid; place-items: center; width: 56px; height: 56px;
  border-radius: 50%; background: var(--accent); color: var(--primary); }
.media-spinner svg { animation: media-spin 1s linear infinite; }
.media-loading-status strong { font-size: 16px; }
.media-loading-status small { max-width: 38ch; line-height: 1.65; }
.media-elapsed { font-variant-numeric: tabular-nums; }
@keyframes media-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .media-spinner svg { animation: none; } }
</style>
