<script setup lang="ts">
import { onUnmounted, ref } from "vue";
import { invoke } from "./diagnostics";
defineProps<{ source: string }>();
const image = ref("");
const watching = ref(false);
const error = ref("");
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
function pause() {
  generation++;
  clearTimeout(timer);
  watching.value = false;
  image.value = "";
}
async function watchCast() {
  const id = ++generation;
  watching.value = true;
  error.value = "";
  async function read() {
    try {
      const jpeg = await invoke<string | null>("browser_cast_frame", { stop: false });
      if (generation !== id) return;
      if (!jpeg) return pause();
      image.value = "data:image/jpeg;base64," + jpeg;
      timer = setTimeout(read, 90);
    } catch {
      if (generation === id) { pause(); error.value = "无法读取画面，请重试。"; }
    }
  }
  await read();
}
async function stop() {
  pause();
  try { await invoke("browser_cast_frame", { stop: true }); }
  catch { error.value = "停止失败，请重试。"; }
}
onUnmounted(pause);
</script>
<template>
  <section aria-label="浏览器投屏">
    <strong>浏览器投屏 · {{ source }}</strong>
    <button @click="watching ? pause() : watchCast()">{{ watching ? "暂停观看" : "观看投屏" }}</button>
    <button @click="stop">结束投屏</button>
    <img v-if="image" :src="image" alt="浏览器共享画面" />
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
section { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }
strong { margin-right:auto; overflow-wrap:anywhere; }
img { width:100%; max-height:65vh; object-fit:contain; background:black; border-radius:var(--radius); }
</style>
