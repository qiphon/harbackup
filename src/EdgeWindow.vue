<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { type EdgeConfig, type EdgeMessage } from "./edge";
import { invoke } from "./diagnostics";
import { trackpad } from "./trackpad";

const surface = ref<HTMLElement>();
const config = ref<EdgeConfig>();
const active = ref(false);
const locked = ref(false);
const pointer = trackpad(send, () => 1, () => !!config.value?.reverse, () => false);
let crossing = false;
let done = false;
let off: UnlistenFn | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

function send(message: EdgeMessage) {
  if (!done) void emitTo("main", "edge-input", message).catch(close);
}

function close() {
  if (done) return;
  done = true;
  void invoke("edge_close").catch(() => {});
}

function stop() {
  send("stop");
  close();
}

function blur() { if (active.value && !crossing) stop(); }

onMounted(async () => {
  window.addEventListener("blur", blur);
  off = await listen<EdgeConfig>("edge-config", e => { config.value = e.payload; });
  send("ready");
  timer = setInterval(() => send("alive"), 700);
});
onUnmounted(() => {
  window.removeEventListener("blur", blur);
  clearInterval(timer);
  off?.();
});

function position(e: PointerEvent) {
  const rect = surface.value!.getBoundingClientRect();
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const u = clamp(x / rect.width), v = clamp(y / rect.height);
  const side = config.value!.side;
  const offset = side === "left" || side === "right" ? v : u;
  const home = { left: x >= rect.width - 1, right: x <= 0, top: y >= rect.height - 1, bottom: y <= 0 };
  return { u, v, offset, home: home[side] };
}

function point(u: number, v: number) {
  if (Number.isFinite(u + v)) send({ type: "point", x: Math.round(u * 65535), y: Math.round(v * 65535) });
}

async function cross(enter: boolean, offset: number) {
  if (crossing || done || !Number.isFinite(offset)) return;
  crossing = true;
  if (!enter) {
    send({ type: "reset" });
    pointer.clear();
  }
  try {
    await invoke("edge_cross", { enter, offset });
    active.value = enter;
    if (enter) {
      surface.value?.focus({ preventScroll: true });
      send("enter");
      const side = config.value!.side;
      point(side === "left" ? 1 : side === "right" ? 0 : offset,
        side === "top" ? 1 : side === "bottom" ? 0 : offset);
    }
  } catch { stop(); }
  finally { crossing = false; }
}

function pointerEvent(e: PointerEvent) {
  if (!config.value || crossing || done) return;
  const { hold } = config.value;
  const { u, v, offset, home } = position(e);
  if (!active.value) {
    if (e.type === "pointerdown" && e.button === 2) return stop();
    if ((e.type === "pointerenter" || e.type === "pointermove") && !e.buttons && (!hold || e[hold]))
      void cross(true, offset);
    return;
  }
  if (home && !locked.value && e.type === "pointermove") return void cross(false, offset);
  point(u, v);
  if ((e.type === "pointerdown" || e.type === "pointerup") && e.button >= 0 && e.button <= 4)
    send({ type: "button", button: e.button, down: e.type === "pointerdown" });
}

function key(e: KeyboardEvent) {
  if (e.code === "Escape") return stop();
  if (!active.value || crossing || !e.code || e.isComposing) return;
  const down = e.type === "keydown";
  if (e.code === "ScrollLock" || e.code === "F14") {
    if (down && !e.repeat) locked.value = !locked.value;
    return;
  }
  const mods = +e.shiftKey | (+e.ctrlKey << 1) | (+e.altKey << 2) | (+e.metaKey << 3);
  send({ type: "key", code: e.code, mods, down, swap: !!config.value?.swap });
}

function wheel(e: WheelEvent) {
  if (!active.value || crossing) return;
  const scale = e.deltaMode === 0 ? 1 / 80 : e.deltaMode === 1 ? 1 : 10;
  pointer.scroll(e.deltaX * scale, e.deltaY * scale);
}
</script>

<template>
  <main ref="surface" tabindex="0" role="application" aria-label="桌面穿屏" :class="{ active }"
    @pointerenter="pointerEvent" @pointermove="pointerEvent" @pointerdown.prevent="pointerEvent"
    @pointerup.prevent="pointerEvent" @pointercancel="stop" @wheel.prevent="wheel"
    @keydown.prevent="key" @keyup.prevent="key" @contextmenu.prevent @auxclick.prevent>
    <template v-if="active">
      <h1>正在控制 {{ config?.name }}</h1>
      <p>{{ locked ? "指针已锁定" : "从相邻边缘移回本机" }} · Scroll Lock / F14 切换锁定</p>
      <strong>按 Esc 停止穿屏</strong>
    </template>
  </main>
</template>

<style scoped>
main { position: fixed; inset: 0; background: var(--primary); user-select: none; outline: none; }
main.active { display: grid; place-content: center; gap: 12px; background: var(--background); text-align: center; cursor: none; }
</style>
