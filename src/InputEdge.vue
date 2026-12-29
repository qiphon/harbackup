<script setup lang="ts">
import { onUnmounted, reactive, ref } from "vue";
import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "./diagnostics";
import { directions, type EdgeConfig, type EdgeMessage } from "./edge";
import MacGestureAccess from "./MacGestureAccess.vue";
import { inputChannel } from "./inputChannel";

const props = defineProps<{ mac?: boolean; peer: { name: string; link: string } }>();
const emit = defineEmits<{ stop: [message?: string] }>();
const settings = reactive<EdgeConfig>({ side: "right", hold: "", name: props.peer.name, swap: false, reverse: false });
const running = ref(false);
let channel: ReturnType<typeof inputChannel> | undefined;
let unlisten: UnlistenFn | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = false;

function stop(message = "") {
  if (stopped) return;
  stopped = true;
  channel?.stop();
  clearTimeout(timer);
  unlisten?.();
  if (running.value) void invoke("edge_close").catch(() => {});
  emit("stop", message);
}

function watchdog(ms: number) {
  clearTimeout(timer);
  timer = setTimeout(() => stop("穿屏窗口没有响应，已停止控制。"), ms);
}

function handle(payload: EdgeMessage) {
  if (stopped) return;
  if (payload === "closed" || payload === "stop") return stop();
  if (payload === "ready") {
    void emitTo("input-edge", "edge-config", { ...settings }).catch(() => stop("穿屏设置失败。"));
  } else if (payload === "enter") {
    channel ??= inputChannel(props.peer.link, stop);
    watchdog(2500);
  } else if (payload === "alive") {
    watchdog(channel ? 2500 : 8000);
  } else if (payload.type === "reset") {
    channel?.stop();
    channel = undefined;
    watchdog(8000);
  } else {
    channel?.send(payload);
  }
}

async function open() {
  running.value = true;
  try {
    const off = await listen<EdgeMessage>("edge-input", e => handle(e.payload));
    if (stopped) return off();
    unlisten = off;
    watchdog(8000);
    await invoke("edge_open", { side: settings.side });
    if (stopped) await invoke("edge_close");
  } catch (error) {
    stop(typeof error === "string" ? error : "无法启用屏幕边缘，请使用触控板。");
  }
}
onUnmounted(() => stop());
</script>

<template>
  <div class="edge-options">
    <template v-if="!running">
      <MacGestureAccess v-if="mac" />
      <label>对方屏幕位置
        <select v-model="settings.side">
          <option v-for="(label, side) in directions" :key="side" :value="side">{{ label }}</option>
        </select>
      </label>
      <label>穿屏时需按住
        <select v-model="settings.hold">
          <option value="">无需按键</option><option value="ctrlKey">Ctrl</option>
          <option value="metaKey">⌘ / Win</option><option value="shiftKey">Shift</option><option value="altKey">Alt</option>
        </select>
      </label>
      <label><input type="checkbox" v-model="settings.swap">对调 Ctrl 和 Meta</label>
      <label><input type="checkbox" v-model="settings.reverse">反向滚动</label>
      <button type="button" class="primary" @click="open">开启桌面穿屏</button>
    </template>
    <small v-else role="status">将鼠标移到本机屏幕{{ directions[settings.side] }}的色条即可控制 {{ peer.name }}。从相邻边缘返回，按 Esc 或右击色条停止。</small>
    <button type="button" @click="stop()">{{ running ? "停止穿屏" : "取消" }}</button>
  </div>
</template>

<style scoped>
.edge-options, label { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
</style>
