<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { ArrowRight } from "@lucide/vue";
import { invoke } from "./diagnostics";

const missing = ref<"accessibility" | "monitoring">();
const error = ref(false);
let revision = 0;

async function refresh(request = false) {
  const id = ++revision;
  try {
    const status = await invoke<string>("mouse_gesture_access", { request });
    if (id !== revision) return;
    error.value = false;
    missing.value = status === "accessibility" || status === "monitoring" ? status : undefined;
  } catch {
    if (id === revision && request) error.value = true;
  }
}
function check() { void refresh(); }
onMounted(() => {
  window.addEventListener("focus", check);
  check();
});
onUnmounted(() => {
  revision++;
  window.removeEventListener("focus", check);
});
</script>

<template>
  <div v-if="missing" class="gesture-access">
    <small role="status">三指、四指手势可能仍在本机执行。请在 Mac「隐私与安全性」中允许 AutoBackup 使用{{ missing === "accessibility" ? "辅助功能" : "输入监控" }}，按系统提示重启应用后重新跨屏。</small>
    <button type="button" @click="refresh(true)">
      {{ missing === "accessibility" ? "打开辅助功能" : "打开输入监控" }}<ArrowRight :size="16" aria-hidden="true" />
    </button>
    <small v-if="error" role="alert">未能打开系统设置，请手动检查权限。</small>
  </div>
</template>

<style scoped>
.gesture-access { display: grid; gap: 8px; justify-items: start; }
</style>
