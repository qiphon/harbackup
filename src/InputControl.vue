<script setup lang="ts">
import { MousePointer2, X } from "@lucide/vue";
import { nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { invoke } from "./diagnostics";
import { inputChannel, textChunks } from "./inputChannel";
import { trackpad } from "./trackpad";
import AirMouse from "./AirMouse.vue";

const props = defineProps<{ peer: { name: string; link: string } }>();
const emit = defineEmits<{ stop: [message?: string] }>();
const speed = ref(1), reverse = ref(false), tap = ref(true), swap = ref(false);
const side = ref("");
const pad = ref<HTMLElement>();
const local = ref<HTMLElement>();
const editor = ref<HTMLInputElement>();
const screen = ref("");
const watching = ref(false);
const status = ref("");
const modifiers = ref(new Set<string>());
const channel = inputChannel(props.peer.link, fail);
const send = channel.send;
const pointer = trackpad(send, () => speed.value, () => reverse.value, () => tap.value);
const modKeys = { ControlLeft: "Ctrl", ShiftLeft: "Shift", AltLeft: "Alt", MetaLeft: "Meta" };
const keys = {
  Escape: "Esc", Tab: "Tab", Enter: "Enter", Backspace: "退格", Delete: "Del",
  ArrowLeft: "←", ArrowUp: "↑", ArrowDown: "↓", ArrowRight: "→",
  Home: "Home", End: "End", PageUp: "PgUp", PageDown: "PgDn", F5: "F5",
  MediaTrackPrevious: "上一首", MediaPlayPause: "播放 / 暂停", MediaTrackNext: "下一首",
  AudioVolumeDown: "音量 −", AudioVolumeUp: "音量 +", AudioVolumeMute: "静音",
};
const actions = {
  back: "返回", home: "桌面", recents: "最近任务",
  prevApp: "上个应用", notifications: "通知", quickSettings: "快捷设置",
};
let composing = false;
let disposed = false;
let screenTimer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;

function fail(message: string) {
  if (!disposed) emit("stop", message);
}

function reset() {
  pointer.clear();
  modifiers.value.clear();
  composing = false;
  send({ type: "reset" });
}

function focusOut(e: FocusEvent) {
  if (e.target === pad.value || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null))
    reset();
}
function blur() { emit("stop"); }
function hidden() { if (document.hidden) blur(); }
function back(event: Event) { event.preventDefault(); blur(); }
function focus() { (side.value ? local.value : pad.value)?.focus({ preventScroll: true }); }

watch(side, async () => {
  reset();
  await nextTick();
  focus();
});
onMounted(() => {
  focus();
  window.addEventListener("blur", blur);
  window.addEventListener("autobackup-back", back);
  document.addEventListener("visibilitychange", hidden);
});
onUnmounted(() => {
  disposed = true;
  revision++;
  clearTimeout(screenTimer);
  window.removeEventListener("blur", blur);
  window.removeEventListener("autobackup-back", back);
  document.removeEventListener("visibilitychange", hidden);
  pointer.clear();
  channel.stop();
});

function toggleScreen() {
  const request = ++revision;
  clearTimeout(screenTimer);
  watching.value = !watching.value;
  screen.value = status.value = "";
  if (!watching.value) return;
  async function read() {
    let frame = "", error = "";
    try { frame = await invoke<string>("screen_read", { link: props.peer.link }); }
    catch (e) { error = typeof e === "string" ? e : "暂时无法接收画面。"; }
    if (request !== revision) return;
    screen.value = frame ? "data:image/jpeg;base64," + frame : "";
    status.value = frame ? "" : error || "等待对方投屏…";
    screenTimer = setTimeout(read, frame ? 150 : 1100);
  }
  void read();
}

function key(code: string, down: boolean, mods?: number) {
  send({ type: "key", code, down, mods, swap: swap.value });
}
function toggleModifier(code: string) {
  if (modifiers.value.has(code)) modifiers.value.delete(code);
  else modifiers.value.add(code);
  key(code, modifiers.value.has(code));
}
function dropModifiers() {
  for (const code of modifiers.value) key(code, false);
  modifiers.value.clear();
}
function press(code: string) {
  key(code, true);
  key(code, false);
  dropModifiers();
}
function physical(e: KeyboardEvent) {
  if (e.isComposing || !e.code || e.code === "Unidentified") return;
  e.preventDefault();
  if (e.code === "Escape") return blur();
  let mods = +e.shiftKey | (+e.ctrlKey << 1) | (+e.altKey << 2) | (+e.metaKey << 3);
  if (modifiers.value.has("ShiftLeft")) mods |= 1;
  if (modifiers.value.has("ControlLeft")) mods |= 2;
  if (modifiers.value.has("AltLeft")) mods |= 4;
  if (modifiers.value.has("MetaLeft")) mods |= 8;
  key(e.code, e.type === "keydown", mods);
  if (e.type === "keyup") dropModifiers();
}

function typeText(event: Event) {
  if (composing || !editor.value) return;
  const value = editor.value.value;
  editor.value.value = "";
  if (!value && (event as InputEvent).inputType === "deleteContentBackward") return press("Backspace");
  if (!value) return;
  if (modifiers.value.size) {
    if (/^[a-z]$/i.test(value)) return press("Key" + value.toUpperCase());
    if (/^\d$/.test(value)) return press("Digit" + value);
    if (value === " ") return press("Space");
    dropModifiers();
  }
  for (const text of textChunks(value)) send({ type: "text", text });
}

function button(e: PointerEvent, button: number) {
  if (button < 0 || button > 4) return;
  if (e.type === "pointerdown") (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  send({ type: "button", button, down: e.type === "pointerdown" });
}

function wheel(e: WheelEvent) {
  const scale = e.deltaMode === 0 ? 1 / 80 : e.deltaMode === 1 ? 1 : 10;
  pointer.scroll(e.deltaX * scale, e.deltaY * scale);
}

function returnHome() {
  if (document.activeElement === pad.value) local.value?.focus({ preventScroll: true });
}

function handlePointer(e: PointerEvent) {
  const area = pad.value!;
  const down = e.type === "pointerdown";
  if (down || (side.value && document.activeElement === local.value))
    area.focus({ preventScroll: true });
  if (document.activeElement !== area) return;
  if (e.type === "pointercancel" && (side.value || e.pointerType === "mouse")) return reset();

  if (side.value) {
    // Both surfaces share a border. The remote surface maps to the entire
    // peer display, including the starting offset when crossing that border.
    const rect = area.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const axis = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 65535);
    send({ type: "point", x: axis((e.clientX - rect.left) / rect.width), y: axis((e.clientY - rect.top) / rect.height) });
  } else if (e.pointerType !== "mouse") {
    if (down) area.setPointerCapture?.(e.pointerId);
    pointer.touch(e);
    return;
  } else if (e.type === "pointermove") {
    pointer.move(e.movementX, e.movementY);
  }
  if (e.type !== "pointermove") button(e, e.button);
}
</script>

<template>
  <div class="controller" @focusout="focusOut">
    <div class="row">
      <button type="button" :aria-pressed="watching" @click="toggleScreen">{{ watching ? "隐藏对方画面" : "显示对方画面" }}</button>
      <button type="button" @click="blur"><X :size="16" aria-hidden="true" />停止控制</button>
    </div>
    <label>对方位置
      <select v-model="side" aria-label="对方位置">
        <option value="">触控板 · 相对移动</option>
        <option value="left">左侧穿屏</option>
        <option value="right">右侧穿屏</option>
        <option value="top">上方穿屏</option>
        <option value="bottom">下方穿屏</option>
      </select>
    </label>
    <small v-if="side">在下方从本机移入对方区域即可控制，移回即释放。点按画面直接定位。</small>
    <small v-else>滑动移动，轻点左击，长按或双指轻点右击，三指轻点中击。双指滚动，按住左键滑动可拖拽。</small>
    <p v-if="status" role="status">{{ status }}</p>
    <div class="surfaces" :class="side">
      <div v-if="side" ref="local" tabindex="0" aria-label="本机区域" class="local" @pointermove="returnHome">本机</div>
      <div ref="pad" role="application" :aria-label="side ? '对方区域' : '远程触控板'"
        tabindex="0" class="pad" @keydown="physical" @keyup="physical"
        @pointerdown.prevent="handlePointer" @pointermove="handlePointer" @pointerup="handlePointer"
        @pointercancel="handlePointer" @wheel.prevent="wheel" @contextmenu.prevent @auxclick.prevent>
        <img v-if="screen" :src="screen" :alt="peer.name + ' 的屏幕'" draggable="false" />
        <template v-else><MousePointer2 :size="24" aria-hidden="true" />{{ side ? peer.name : "触控板" }}</template>
      </div>
    </div>
    <small>聚焦控制区后可使用实体键盘，按 Esc 退出。</small>
    <div class="mouse">
      <button v-for="(label, index) in ['左键', '中键', '右键']" :key="label" type="button"
        @pointerdown.prevent="button($event, index)" @pointerup="button($event, index)" @pointercancel="button($event, index)"
        @contextmenu.prevent @click="!$event.detail && pointer.click(index)">{{ label }}</button>
    </div>
    <AirMouse @move="pointer.move" @click="pointer.click(0)" />
    <input ref="editor" aria-label="远程输入" placeholder="输入文字，实时发送" autocomplete="off"
      spellcheck="false" autocorrect="off" autocapitalize="off" @input="typeText"
      @compositionstart="composing = true" @compositionend="composing = false; typeText($event)"
      @keydown.enter.prevent="!$event.isComposing && press('Enter')" @keydown.esc="blur"
      @keydown.backspace="!$event.isComposing && press('Backspace')" />
    <div class="strip" aria-label="快捷键">
      <button v-for="(label, code) in modKeys" :key="code" type="button" @pointerdown.prevent
        :aria-pressed="modifiers.has(code)" @click="toggleModifier(code)">{{ label }}</button>
      <button v-for="(label, code) in keys" :key="code" type="button" @pointerdown.prevent @click="press(code)">{{ label }}</button>
    </div>
    <details>
      <summary>键鼠设置</summary>
      <label>指针速度 {{ speed }}× <input type="range" min="0.4" max="3" step="0.1" v-model.number="speed" /></label>
      <label><input v-model="tap" type="checkbox" aria-label="轻点左击" />轻点左击</label>
      <label><input v-model="reverse" type="checkbox" aria-label="反向滚动" />反向滚动</label>
      <label><input v-model="swap" type="checkbox" aria-label="对调 Ctrl 和 Meta" />对调 Ctrl 和 Meta（⌘ / Win）</label>
    </details>
    <details>
      <summary>Android 导航</summary>
      <div class="row">
        <button v-for="(label, name) in actions" :key="name" type="button" @click="send({ type: 'action', name })">{{ label }}</button>
      </div>
    </details>
  </div>
</template>

<style scoped>
.controller { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.row, label, .mouse, .strip { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
select, .mouse button, input[type=range] { flex: 1; }
.mouse button, .surfaces { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.strip { flex-wrap: nowrap; overflow-x: auto; padding: 5px; margin: -5px; }
.strip button { flex: none; min-width: 44px; }
.surfaces { display: flex; background: var(--muted); border-radius: var(--radius); }
.left { flex-direction: row-reverse; }
.top { flex-direction: column-reverse; }
.bottom { flex-direction: column; }
.pad, .local { display: flex; align-items: center; justify-content: center; min-width: 0; border-radius: var(--radius); }
.local { padding: 12px; }
.pad { flex: 1; gap: 8px; flex-direction: column; color: var(--accent-foreground); background: var(--accent); }
.pad:not(:has(img)) { min-height: 180px; }
.pad:focus { box-shadow: inset 0 0 0 2px var(--ring); }
.pad img { display: block; width: 100%; border-radius: inherit; }
summary, label { min-height: 40px; cursor: pointer; }
</style>
