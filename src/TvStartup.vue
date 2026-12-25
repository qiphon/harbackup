<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { invoke } from "./diagnostics";

type State = { tv: boolean; boot: boolean; home: boolean; selected: boolean; unsupported: boolean };
const state = ref<State>();
const television = ref(false);
const busy = ref(false);
const warning = ref("");
let refreshPending = false;

async function update(action: string) {
  if (busy.value) {
    if (action === "status") refreshPending = true;
    return;
  }
  busy.value = true;
  try {
    const result = await invoke<State>("tv_startup", { action });
    state.value = result;
    warning.value = result.unsupported ? "系统未提供此入口，请从电视系统设置中查找默认桌面。" : "";
  } catch {
    warning.value = "无法读取或修改启动设置，请重试。";
  } finally {
    busy.value = false;
    if (refreshPending) {
      refreshPending = false;
      refresh();
    }
  }
}

function refresh() {
  if (!document.hidden) void update("status");
}
onMounted(async () => {
  if (!await invoke<boolean>("television_mode").catch(() => false)) return;
  television.value = true;
  refresh();
});
window.addEventListener("focus", onFocus);
document.addEventListener("visibilitychange", onFocus);
function onFocus() {
  if (television.value) refresh();
}
onUnmounted(() => {
  window.removeEventListener("focus", onFocus);
  document.removeEventListener("visibilitychange", onFocus);
});
</script>

<template>
  <section v-if="state?.tv" class="card startup" aria-labelledby="tv-title">
    <h2 id="tv-title">电视启动</h2>
    <p role="status">{{ state.selected ? "当前默认桌面为 AutoBackup，开机或按主页键即可进入。" :
      state.home ? "已启用桌面入口，请在系统中选择 AutoBackup 作为默认桌面。" :
      "设为默认桌面后，开机或按主页键即可进入 AutoBackup。" }}</p>
    <div>
      <button v-if="!state.selected" :aria-disabled="busy" @click="update('choose')">设为默认桌面</button>
      <button v-if="state.home" :aria-disabled="busy" @click="update('remove')">{{ state.selected ? "切换默认桌面" : "关闭桌面入口" }}</button>
      <button :aria-disabled="busy" @click="update('settings')">电视系统设置</button>
    </div>
    <button role="switch" :aria-checked="state.boot" :aria-disabled="busy" @click="update(state.boot ? 'bootOff' : 'bootOn')">
      开机自启 <span>{{ state.boot ? "已开启" : "已关闭" }}</span>
    </button>
    <small>不更换桌面时，可尝试开机自启。部分电视会限制后台启动。已设为默认桌面时不会重复启动，关闭自启也不会更换桌面。</small>
    <p v-if="warning" role="alert">{{ warning }}</p>
  </section>
  <section v-else-if="television && warning" class="card startup">
    <p role="alert">{{ warning }}</p>
    <button @click="refresh">重试读取电视启动设置</button>
  </section>
</template>

<style scoped>
.startup { display: grid; gap: 12px; }
.startup div { display: flex; flex-wrap: wrap; gap: 8px; }
.startup button[role=switch] { display: flex; justify-content: space-between; }
.startup button[aria-checked=true] { background: var(--primary); color: var(--primary-foreground); }
.startup small, .startup p { color: var(--muted-foreground); line-height: 1.6; }
</style>
