<script setup lang="ts">
import MacGestureAccess from "./MacGestureAccess.vue";
import FeaturePanel from "./FeaturePanel.vue";
import { MousePointer2, Laptop, RotateCcw, ArrowRight, Keyboard, Clipboard } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from "vue";
import { invoke } from "./diagnostics";
import { beginTrace, reasonFor, record, type Step } from "./operationLog";

import { crossing, returnPoint, type Sample, type Display } from "./mouseEdge";

import { useSharedInput, type InputPreference, type InputPreferences } from "./sharedInput";
import WindowsAdmin from "./WindowsAdmin.vue";

type Peer = { name: string; link: string };
const props = withDefaults(defineProps<{ peers: Peer[]; activeLink?: string; visible?: boolean; keyboardRequest?: string | null; preferences?: InputPreferences }>(), {visible:true});
const emit = defineEmits<{ pick: [link: string]; inputState:[status:string] }>();
const panel = ref<HTMLElement>();
const platform = ref("");
const platformError = ref(false);
async function detectPlatform() {
  platformError.value = false;
  try {
    platform.value = await invoke<string>("screen_platform");
    platformError.value = !platform.value;
  } catch {
    platformError.value = true;
  }
}
const selected = ref(props.activeLink || "");
const peer = computed(() => props.peers.find(item => item.link === selected.value));
type Point = { x: number; y: number };
const layout = ref<Record<string, Point>>({});
const radius = computed(() => Math.max(2, Math.ceil((Math.sqrt(props.peers.length + 1) - 1) / 2)));
const columns = computed(() => radius.value * 2 + 1);
const storageKey = "autobackup.device-layout.v1";
function identity(p: Peer) {
  let host = "";
  try { host = new URL(p.link).hostname; } catch { /* no address */ }
  return JSON.stringify([p.name, host]);
}
function arrange(reset = false) {
  let saved: Record<string, Point> = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || "{}") ?? {}; } catch { /* defaults */ }
  const free: Point[] = [];
  for (let d = 1; d <= radius.value; d++) {
    free.push({x:d,y:0},{x:-d,y:0},{x:0,y:-d},{x:0,y:d});
    for (let x = -d; x <= d; x++) for (let y = -d; y <= d; y++)
      if (x && y && Math.max(Math.abs(x),Math.abs(y)) === d) free.push({x,y});
  }
  const next: Record<string,Point> = Object.create(null);
  if (!reset) for (const p of props.peers) {
    const wanted = layout.value[p.link] ?? saved[identity(p)];
    const i = free.findIndex(q => q.x === wanted?.x && q.y === wanted?.y);
    if (i >= 0) next[p.link] = free.splice(i,1)[0];
  }
  for (const p of props.peers) next[p.link] ??= free.shift()!;
  layout.value = next;
  if (reset) persist();
}
function persist() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "{}") ?? {};
    for (const p of props.peers) saved[identity(p)] = layout.value[p.link];
    localStorage.setItem(storageKey, JSON.stringify(saved));
  } catch { /* Layout still works without local storage. */ }
}
const side = computed(() => {
  const q = layout.value[selected.value] ?? {x:1,y:0};
  return Math.abs(q.x) >= Math.abs(q.y) ? (q.x > 0 ? "right" : "left") : (q.y > 0 ? "bottom" : "top");
});
const names = { left:"左", right:"右", top:"上", bottom:"下" };
const opposite = { left:"右", right:"左", top:"下", bottom:"上" };
function move(link: string, point: Point) {
  const old = layout.value[link];
  if (!old || (!point.x && !point.y) || Math.max(Math.abs(point.x), Math.abs(point.y)) > radius.value) return;
  const other = props.peers.find(p => layout.value[p.link].x === point.x && layout.value[p.link].y === point.y);
  if (other) layout.value[other.link] = old;
  layout.value[link] = point;
  selected.value = link;
  persist();
}
function place(direction: string) {
  move(selected.value, { x: Number(direction === "right") - Number(direction === "left"),
    y: Number(direction === "bottom") - Number(direction === "top") });
}
const drag = ref<{link:string; id:number; startX:number; startY:number; dx:number; dy:number}>();
function begin(e: PointerEvent, link: string) {
  if (e.button !== 0 || drag.value) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  selected.value = link;
  drag.value = {link,id:e.pointerId,startX:e.clientX,startY:e.clientY,dx:0,dy:0};
}
function track(e: PointerEvent, finish = false) {
  const d = drag.value;
  if (!d || d.id !== e.pointerId) return;
  d.dx = e.clientX - d.startX;
  d.dy = e.clientY - d.startY;
  if (!finish) return;
  drag.value = undefined;
  const box = (e.currentTarget as HTMLElement).parentElement!.getBoundingClientRect();
  const q = layout.value[d.link];
  if (q && box.width && box.height) move(d.link, {
    x:q.x + Math.round(d.dx * columns.value / box.width),
    y:q.y + Math.round(d.dy * columns.value / box.height)
  });
}
function nudge(e: KeyboardEvent, link:string) {
  const q = layout.value[link];
  if (!e.key.startsWith("Arrow")) return;
  e.preventDefault();
  const x = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
  const y = Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp");
  const step = q.x + x === 0 && q.y + y === 0 ? 2 : 1;
  move(link,{x:q.x+x*step,y:q.y+y*step});
}
function cell(link:string) {
  const q = layout.value[link];
  const d = drag.value;
  return { gridColumn:q.x+radius.value+1, gridRow:q.y+radius.value+1,
    transform:d?.link === link ? `translate(${d.dx}px,${d.dy}px)` : undefined };
}
const mode = ref<"idle" | "receive" | "armed" | "checking" | "control" | "typing">("idle");
const enterRequested = ref(false);
const onlyKeys = ref(false);
const connected = ref(false);
const error = ref("");
let generation = 0;
let timer: ReturnType<typeof setTimeout>;
let buttons = 0;
let wheel = 0, horizontal = 0;
// Some WebViews report trackpad pinch as Ctrl + pixel wheel.
// Keep one accumulated delta while the previous packet awaits its reply.
let zoomDelta = 0;
let zoomStarted = false;
let zoomIdle: ReturnType<typeof setTimeout> | undefined;
function resetZoom() {
  clearTimeout(zoomIdle);
  zoomIdle = undefined;
  zoomStarted = false;
  zoomDelta = 0;
}
function takeZoom(back: boolean) {
  if (back) {
    const cancel = zoomStarted;
    resetZoom();
    return cancel ? {kind:"zoom", phase:"cancel", delta:0} : undefined;
  }
  if (zoomDelta && !zoomStarted) {
    zoomStarted = true;
    return {kind:"zoom", phase:"begin", delta:0};
  }
  if (zoomDelta) {
    const delta = zoomDelta;
    zoomDelta = 0;
    return {kind:"zoom", phase:"change", delta};
  }
  if (zoomStarted && zoomIdle === undefined) {
    zoomStarted = false;
    return {kind:"zoom", phase:"end", delta:0};
  }
}
function scroll(event: WheelEvent) {
  if (mode.value !== "control" || background.value || document.hidden) return;
  if (event.ctrlKey && event.deltaMode === 0 && event.deltaY) {
    zoomDelta = Math.max(-1, Math.min(1, zoomDelta - event.deltaY / 100));
    clearTimeout(zoomIdle);
    zoomIdle = setTimeout(() => { zoomIdle = undefined; }, 120);
    return;
  }
  // Accumulate trackpad fractions instead of turning each tiny delta into a line.
  const lines = (delta: number) => event.deltaMode === 0
    ? Math.max(-1, Math.min(1, delta / 40))
    : delta * (event.deltaMode === 1 ? 1 : 8);
  const limit = (n: number) => Math.max(-8, Math.min(8, n));
  horizontal = limit(horizontal + lines(event.deltaX));
  wheel = limit(wheel + lines(event.deltaY));
}

let changes: number[] = [];
let flushKeys: (() => void) | undefined;

const {keyboard, starting, clips, clipError, strokes, toggleClips, reset, forwardKey, insertText, inputFallback, composed} =
  useSharedInput(selected, platform, stop, () => flushKeys?.());

// Keep the user's choice for the next crossing, but never capture keys or
// enable gesture shortcuts before this crossing's keyboard probe succeeds.
const keyboardActive = ref(false);
const keyboardDeferred = ref(false);
const grantPending = ref(false);
const keyboardHint = "请在对方电脑上点「允许对方同时控制键盘」，下次跨屏时自动重试。若没有此选项，请更新对方客户端。";
const keyboardRequested = computed(() => mode.value === "receive" && !keyboard.value &&
  !grantPending.value && props.keyboardRequest === selected.value);

const inUse = computed(() => mode.value !== "idle" || clips.value);
defineExpose({ panel, inUse });
const summary = computed(() => {
  if (!inUse.value) return "";
  const parts = [];
  if (grantPending.value) parts.push("正在确认授权");
  else if (keyboardRequested.value) parts.push("请求键盘授权");
  else if (mode.value === "receive") parts.push(onlyKeys.value ? "接收键盘" : keyboard.value ? "接收键鼠" : "接收鼠标");
  else if (mode.value !== "idle") parts.push(mode.value === "typing" ? "共享键盘" : "跨屏已开启");
  if (clips.value) parts.push("剪贴板同步中");
  return [peer.value?.name, ...parts].join(" · ");
});
watch(summary, text => emit("inputState", text));
onBeforeUnmount(() => emit("inputState", ""));

const canResume = computed(() => platform.value === "windows" || platform.value === "macos");
function isTrusted(link: string) {
  return canResume.value && Object.prototype.hasOwnProperty.call(props.preferences ?? {}, link);
}
const trusted = computed(() => isTrusted(selected.value));
const remembered = ref(false);
const preferenceError = ref("");
const attempted = new Set<string>();
let saving = Promise.resolve();
let preferenceRevision = 0;
function preference(): InputPreference | null {
  const clipboard = clips.value;
  if (mode.value === "receive" && onlyKeys.value) return {mode:"typing", clipboard};
  if (mode.value !== "idle" && mode.value !== "typing")
    return {mode:mode.value === "receive" ? "receive" : "send", keyboard:keyboard.value, clipboard};
  return clipboard ? {mode:"clipboard"} : null;
}
function remember(enabled: boolean, link = selected.value) {
  if (!isTrusted(link) || (enabled && link !== selected.value)) return;
  const input = enabled ? preference() : null;
  const revision = ++preferenceRevision;
  remembered.value = !!input;
  preferenceError.value = "";
  // Serialize quick changes, especially a stop immediately after opting in.
  saving = saving.then(async () => {
    try { await invoke("remember_lan_input", {link, input}); }
    catch {
      if (link !== selected.value || revision !== preferenceRevision) return;
      preferenceError.value = "共享偏好保存失败，请重试或取消该设备的自动配对。";
      remembered.value = !!props.preferences?.[link];
    }
  });
}
function stopByUser() {
  if (remembered.value) remember(false);
  stop();
}
async function changeClipboard() {
  const link = selected.value;
  await toggleClips();
  if (link === selected.value && remembered.value) remember(true);
}
function startSharing(direction: "receive" | "typing" | "send") {
  if (direction === "send") arm();
  else void allow(direction === "typing");
  if (remembered.value) remember(true);
}
// Restore once per newly authenticated link. Polls must not re-enable an
// explicit stop. Never synthesize key presses or resume a focused text field.
watch([selected, trusted, () => props.preferences], ([link, allowed], [previous]) => {
  if (link !== previous) {
    preferenceError.value = "";
    remembered.value = false;
  }
  if (!allowed) {
    if (remembered.value) stop();
    remembered.value = false;
    return;
  }
  if (attempted.has(link)) return;
  attempted.add(link);
  const saved = props.preferences?.[link];
  if (!saved || inUse.value || !peer.value) return;
  remembered.value = true;
  if (saved.mode === "receive" || saved.mode === "send") keyboard.value = saved.keyboard;
  if (saved.mode === "receive" || saved.mode === "typing") void allow(saved.mode === "typing");
  else if (saved.mode === "send") arm();
  if (saved.mode === "clipboard" || saved.clipboard) void toggleClips();
}, {flush:"post"});

let crossingTrace: ReturnType<typeof beginTrace> | undefined;
const background = ref(false);
const gestureTapUnavailable = ref(false);
let nativeSession: number | undefined;
let padSession: number | undefined;
type Swipe = {kind:"swipe"; action:"nextApp" | "previousApp" | "spaceLeft" | "spaceRight" | "overview" | "desktop"};
type ControlSample = Sample & {
  background?: boolean;
  session?: number;
  gestureTap?: boolean;
  swipe?: Swipe;
};
function releaseInput(session: number) {
  void invoke("mouse_position", { mode:"release", target:null, session }).catch(() => {});
}
function endCapture() {
  if (padSession !== undefined) releaseInput(padSession);
  padSession = undefined;
  if (nativeSession !== undefined) releaseInput(nativeSession);
  nativeSession = undefined;
  background.value = false;
}
const errorNotice = ref<HTMLElement>();
async function revealError() {
  if (platform.value !== "macos") return;
  const id = generation;
  // The native command only restores a minimized main window.
  await invoke("mouse_show_error").catch(() => {});
  await nextTick();
  if (id === generation && error.value) errorNotice.value?.scrollIntoView?.({block:"nearest"});
}
function stop(message = "", keepClipboard = false) {
  const showError = message && ["armed","checking","control","receive"].includes(mode.value) && !onlyKeys.value &&
    (background.value || reasonFor(message) !== "focus");
  if (mode.value !== "idle") {
    const state = message ? "error" : "stop";
    const reason = message ? reasonFor(message) : undefined;
    if (crossingTrace) crossingTrace(state, mode.value, reason);
    else record(mode.value === "typing" || onlyKeys.value ? "keyboard_session" : "cross_screen",
      state, { step: mode.value, reason });
    crossingTrace = undefined;
  }
  generation++;
  endCapture();
  flushKeys = undefined;
  keyboardActive.value = keyboardDeferred.value = grantPending.value = false;
  reset(keepClipboard);
  clearTimeout(timer);
  if (mode.value === "receive") void invoke("mouse_lease", { stop: true }).catch(() => {});
  mode.value = "idle";
  enterRequested.value = false;
  onlyKeys.value = connected.value = false;
  error.value = message;
  if (showError) void revealError();
  resetZoom();
  buttons = wheel = horizontal = 0;
  changes = [];
}
function endTyping() {
  // A focused sender is temporary. Its blur must not revoke a separate
  // clipboard session when the LAN tab is hidden.
  if (mode.value === "typing") stop("", canResume.value);
}
function escape(event: KeyboardEvent) {
  if (!props.visible && mode.value !== "control" && mode.value !== "checking" && !enterRequested.value) return;
  if (event.key === "Escape" && (mode.value !== "idle" || clips.value)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (mode.value === "typing") endTyping();
    else stopByUser();
  }
}
function captureKey(event: KeyboardEvent) {
  if (mode.value !== "control" || background.value || !keyboardActive.value || document.hidden) return;
  // A click or webview activation can leave focus on the document. Never
  // forward keys from other fields, dialogs or the local settings page.
  const target = event.target;
  if (target === window || target === document || target === document.body ||
      target === document.documentElement || target === input.value) forwardKey(event);
}
const input = ref<HTMLTextAreaElement>();
const captureSurface = ref<HTMLElement>();
let entryBlurred = false;
let activationUntil = 0;
function hasInput() {
  return Boolean(buttons || changes.length || strokes.length || wheel || horizontal || zoomDelta || zoomStarted);
}
function activating() {
  return performance.now() < activationUntil && !hasInput();
}
function restoreFocus() {
  if (mode.value !== "control" || background.value || document.hidden) return;
  if (keyboardActive.value) input.value?.focus({preventScroll:true});
  else if (!props.visible) captureSurface.value?.focus({preventScroll:true});
}
function focused() {
  entryBlurred = false;
  restoreFocus();
}
function blur() {
  if (background.value) return; // AppKit checks the session's own focus.
  if ((mode.value === "armed" && enterRequested.value) || mode.value === "checking") entryBlurred = true;
  if (mode.value === "control" && activating()) {
    // WebKit can deliver the activation blur after the first packet. Suspend
    // capture immediately, including keyboard input, until both focus checks pass.
    entryBlurred = true;
    mode.value = "checking";
    return;
  }
  if (mode.value === "control") stop("控制窗口已失去焦点，跨屏已停止。");
  else endTyping();
}
function button(event: MouseEvent) {
  restoreFocus();
  if (changes.length >= 32) return stop("网络延迟过高，已停止控制。");
  changes.push(event.buttons & 7);
}
function fail(id: number, reason: unknown) {
  if (generation === id) stop(typeof reason === "string" ? reason : "鼠标共享已中断。");
}
async function allow(typing = false, upgrade = false) {
  if (!peer.value || mode.value !== "idle") return;
  const id = ++generation;
  onlyKeys.value = typing;
  if (typing) keyboard.value = true;
  mode.value = "receive";
  error.value = "";
  try {
    grantPending.value = true;
    await invoke("mouse_allow", {
      link: selected.value, ...(keyboard.value ? { keyboard: true } : {}),
      ...(typing ? { typing:true } : {}), ...(upgrade ? { upgrade:true } : {}),
    });
    if (generation !== id) {
      if (mode.value !== "receive") void invoke("mouse_lease", { stop:true }).catch(() => {});
      return;
    }
    grantPending.value = false;
    if (upgrade && remembered.value) remember(true);
    async function renew() {
      if (generation !== id) return;
      try {
        if (!await invoke("mouse_lease", { stop: false })) throw "无法接收鼠标，请检查辅助功能权限或重新授权。";
        if (generation !== id) return;
        // macOS paces the reply in Rust, so the WebView can stay minimized.
        if (platform.value === "macos" && "__TAURI_INTERNALS__" in window) void renew();
        else timer = setTimeout(renew, 400);
      } catch (e) { fail(id, e); }
    }
    await renew();
  } catch (e) { fail(id, e); }
}

function enableKeyboard() {
  if (!peer.value || keyboard.value || grantPending.value || enterRequested.value || (mode.value !== "receive" && mode.value !== "armed")) return;
  const receive = mode.value === "receive";
  // Switch the local lease timer, keeping an active receiver and drag intact.
  generation++;
  clearTimeout(timer);
  mode.value = "idle";
  keyboard.value = true;
  if (receive) void allow(false, true);
  else {
    arm();
    if (remembered.value) remember(true);
  }
}

// Focus is the boundary for keyboard-only sharing. No global key hooks or
// cursor polling, and no fallback to a mouse channel on older receivers.
async function typeRemote() {
  if (!peer.value || mode.value !== "idle") return;
  const id = ++generation;
  const link = selected.value;
  keyboard.value = true;
  mode.value = "typing";
  record("keyboard_session", "start", { step:"handshake" });
  error.value = "";
  let challenge = "";
  const send = (stroke?: typeof strokes[number]) => invoke<string>("mouse_send", {
    link, challenge, keyboard:true, typing:true,
    packet: stroke ? {x:0, y:0, buttons:0, wheel:0, stroke} : null
  });
  let sending = false;
  async function pump() {
    if (sending || generation !== id) return;
    sending = true;
    try {
      while (generation === id && strokes.length) {
        if (document.hidden || document.activeElement !== input.value) return endTyping();
        challenge = await send(strokes.shift());
      }
    } catch (e) { fail(id, e); }
    finally { sending = false; }
  }
  await nextTick();
  if (id !== generation) return;
  input.value?.focus({preventScroll:true});
  try {
    challenge = await send();
    if (id !== generation) return;
    if (document.hidden || document.activeElement !== input.value) return endTyping();
    connected.value = true;
    record("keyboard_session", "ok", { step:"handshake" });
    flushKeys = pump;
    void pump();
  } catch (e) { fail(id, e); }
}

function arm() {
  if (!peer.value || mode.value !== "idle") return;
  const id = ++generation;
  const link = selected.value;
  const requestKeyboard = keyboard.value;
  const vertical = side.value === "top" || side.value === "bottom";
  const forward = side.value === "right" || side.value === "bottom";
  mode.value = "armed";
  record("cross_screen", "start", { step:"armed" });
  entryBlurred = false;
  error.value = "";
  let ready = false;
  let source: Display;
  let overshoot = 0;
  let lastSent = 0;
  let focusChecks = 0;
  let x = 0, y = 0, challenge = "";
  const position = (mode: string, target?: number[], delay?: number) =>
    invoke<ControlSample>("mouse_position", { mode, target: target ?? null,
      ...(delay ? { delay } : {}),
      ...(mode === "capture" || mode === "touchpad" ? { keyboard: keyboardActive.value } : {}),
      ...(nativeSession !== undefined ? { session: nativeSession } : {}),
      ...(mode === "move" && padSession !== undefined ? {session:padSession} : {}) });
  const clamp = (n: number) => Math.max(0, Math.min(65535, Math.round(n)));
  async function send(gesture?: ReturnType<typeof takeZoom> | Swipe) {
    const packet = { x, y, buttons, wheel: Math.trunc(wheel) || 0, horizontal: Math.trunc(horizontal) || 0,
      ...(gesture ? {gesture} : {}),
      ...(keyboardActive.value && strokes.length && !changes.length ? {stroke:strokes.shift()} : {}) };
    wheel -= packet.wheel;
    horizontal -= packet.horizontal;
    challenge = await invoke<string>("mouse_send", {
      ...(keyboardActive.value ? { keyboard:true } : {}), link, challenge, packet,
    });
    lastSent = performance.now();
  }
  function returned() {
    endCapture();
    entryBlurred = false;
    record("cross_screen", "ok", { step: "return" });
    strokes.length = 0;
    keyboardActive.value = false;
    mode.value = "armed";
    ready = false;
    resetZoom();
    buttons = wheel = horizontal = 0;
    changes = [];
  }
  async function renewPanel(session: number) {
    // Rust paces these heartbeats. They own the lease, never the frame clock.
    while (generation === id && nativeSession === session) {
      const current = await position("renew");
      if (current.session !== session || nativeSession !== session || generation !== id) return;
      if (current.gestureTap !== undefined) gestureTapUnavailable.value = !current.gestureTap;
    }
  }
  async function tick(delay?: number) {
    let edgeAttempt = false;
    let stage: Step = mode.value === "checking" ? "checking" : "edge";
    try {
      if (generation !== id) return;
      if (mode.value === "checking") {
        edgeAttempt = true;
        if (entryBlurred || document.hidden) {
          if (++focusChecks >= 6) throw "控制窗口已失去焦点，请先切回本应用。";
        } else {
          // This read verifies native focus without activating the window.
          // Discard motion while paused, never forward it to the receiver.
          await position("move");
          if (generation !== id) return;
          if (entryBlurred || document.hidden) throw "控制窗口已失去焦点。";
          activationUntil = 0;
          mode.value = "control";
          await nextTick();
          if (generation === id) restoreFocus();
        }
      } else if (mode.value === "armed") {
        const sample = await position("edge", undefined, delay);
        if (id !== generation) return;
        const edge = crossing(sample, vertical, forward);
        if (edge?.interior && !entryBlurred) ready = true;
        // A shared local monitor seam is not an exposed edge. Use the same
        // serialized handshake for explicit entry without faking a crossing.
        const direct = enterRequested.value;
        if (direct || (ready && edge?.hit)) {
          edgeAttempt = !direct;
          crossingTrace = beginTrace("cross_screen", direct ? "direct" : "edge");
          source = edge?.display ?? sample.displays[0];
          if (!source || !source[2] || !source[3]) return stop("无法获取本机屏幕尺寸。");
          error.value = "";
          enterRequested.value = true;
          overshoot = 0;
          stage = "handshake";
          // Only a refused/unsupported empty keyboard probe returns null.
          // A pointer fallback still needs its own explicit grant and challenge.
          const probe = { link, challenge: "", packet: null };
          const keys = requestKeyboard
            ? await invoke<string | null>("mouse_send", { ...probe, keyboard:true })
            : null;
          if (id !== generation) return;
          challenge = keys ?? await invoke<string>("mouse_send", probe);
          if (id !== generation) return;
          keyboardActive.value = keys !== null;
          keyboardDeferred.value = requestKeyboard && !keyboardActive.value;
          const entry = direct ? 32768 : forward ? 512 : 65023;
          const offset = direct ? 32768 : edge?.offset ?? 32768;
          x = vertical ? offset : entry;
          y = vertical ? entry : offset;
          entryBlurred = false;
          stage = "enter";
          const entryResult = await position("enter");
          if (id !== generation) return;
          background.value = platform.value === "macos" && !!entryResult?.background;
          if (!background.value && (entryBlurred || document.hidden)) throw "控制窗口未获得焦点。";
          stage = "ack";
          // Accept no keys, clicks or scrolls until the receiver acknowledges entry.
          await send();
          if (id !== generation) return;
          if (background.value) {
            stage = "backgroundInput";
            const { session, gestureTap } = await position("capture");
            if (!session) throw "无法启动后台跨屏控制。";
            if (id !== generation) return releaseInput(session);
            nativeSession = session;
            gestureTapUnavailable.value = gestureTap === false;
          } else {
            if (platform.value === "windows" && keyboardActive.value) {
              // Only subscribe after an authenticated entry. Missing precision
              // touchpad support must not prevent normal mouse/keyboard use.
              const pad = await position("touchpad").catch(() => undefined);
              if (id !== generation) {
                if (pad?.session !== undefined) releaseInput(pad.session);
                return;
              }
              padSession = pad?.session;
            }
            if (entryBlurred || document.hidden) throw "控制窗口已失去焦点。";
          }
          crossingTrace?.("ok", "control");
          crossingTrace = undefined;
          edgeAttempt = false;
          focusChecks = 0;
          activationUntil = platform.value === "macos" && !direct && !background.value ? performance.now() + 200 : 0;
          mode.value = "control";
          enterRequested.value = false;
          await nextTick();
          if (id !== generation) return;
          if (nativeSession !== undefined) {
            const session = nativeSession;
            stage = "backgroundInput";
            const stream = invoke<boolean>("mouse_stream", {
              session, link, challenge, route:{display:source, vertical, forward, x, y, keyboard:keyboardActive.value},
            });
            void renewPanel(session).catch(error => {
              if (nativeSession === session) fail(id, error);
            });
            const back = await stream;
            if (id !== generation) return;
            nativeSession = undefined; // The native command closed its own panel.
            if (!back) return stopByUser();
            returned();
          } else restoreFocus();
        }
      } else {
        stage = "control";
        edgeAttempt = activating();
        const delta = await position("move", undefined, delay);
        if (id !== generation) return;
        if (mode.value !== "control") {
          timer = setTimeout(tick, 12);
          return;
        }
        edgeAttempt = false;
        const axis = vertical ? y : x;
        const remaining = (forward ? axis : 65535 - axis) * (vertical ? source[3] : source[2]) / 65535;
        x = clamp(x + delta.x * 65535 / source[2]);
        y = clamp(y + delta.y * 65535 / source[3]);
        const atExit = (vertical ? y : x) === (forward ? 0 : 65535);
        const outward = (vertical ? delta.y : delta.x) * (forward ? -1 : 1);
        // Only count motion beyond the edge. Keep ordinary drags remote,
        // but release the button on a deliberate long pull back.
        if (!atExit || changes.length || outward < 0) overshoot = 0;
        else overshoot += Math.max(0, outward - remaining);
        const back = overshoot >= (buttons ? 64 : 6) * source[4];
        if (back) strokes.length = 0;
        const swipe = !back && keyboardActive.value && padSession !== undefined ? delta.swipe : undefined;
        const gesture = swipe ?? takeZoom(back);
        const pending = changes.length || strokes.length || Math.trunc(wheel) || Math.trunc(horizontal) || gesture;
        buttons = back ? 0 : changes.shift() ?? buttons;
        // Keep the receiver lease alive while dragging, without driving the
        // remote pointer at the polling rate when the source is stationary.
        if (back || delta.x || delta.y || pending || (buttons && performance.now() - lastSent >= 200)) {
          activationUntil = 0;
          await send(gesture);
        }
        if (id !== generation) return;
        if (back) {
          stage = "return";
          await position("return", returnPoint(source, vertical, forward, vertical ? x : y));
          if (id !== generation) return;
          returned();
        }
      }
    } catch (e) {
      if (generation !== id) return;
      if (crossingTrace) {
        crossingTrace("error", stage, reasonFor(e));
        crossingTrace = undefined;
      } else if (edgeAttempt) record("cross_screen", "error", { step:stage, reason:reasonFor(e) });
      // A user may minimize right as WebKit is acquiring focus. Never undo
      // the minimize or transfer pending foreground input into a new session.
      const focusLost = platform.value === "macos" && !background.value && reasonFor(e) === "focus";
      if (focusLost && document.hidden) entryBlurred = false;
      if (!edgeAttempt || hasInput()) return fail(id, e);
      // A failed edge is consumed. Require an inward move and another crossing
      // (or explicit entry) before requesting a fresh challenge for this peer.
      ready = false;
      keyboardActive.value = false;
      endCapture();
      mode.value = "armed";
      enterRequested.value = false;
      error.value = typeof e === "string" ? e : "未能进入对方屏幕。";
      if (!focusLost) void revealError();
    }
    if (generation === id) {
      const ms = mode.value === "armed" ? 35 : 12;
      // WebKit can throttle a visible but inactive window as well as a
      // minimized one. Keep a single native edge request in flight on Mac,
      // including when focus changes while we wait for the next sample.
      if (platform.value === "macos" && mode.value === "armed" && "__TAURI_INTERNALS__" in window)
        void tick(16);
      else timer = setTimeout(tick, ms);
    }
  }
  void tick();
}
watch(() => props.visible, visible => {
  if (!visible && mode.value === "typing") endTyping();
  else if (mode.value === "control") void nextTick(restoreFocus);
});
watch(() => props.activeLink, link => {
  if (!link || link === selected.value || !props.peers.some(p => p.link === link)) return;
  if (props.peers.some(p => p.link === selected.value)) stopByUser();
  else stop();
  selected.value = link;
});
watch(selected, (link, previous) => {
  if (link && link !== props.activeLink && props.peers.some(p => p.link === previous)) {
    if (remembered.value) remember(false, previous);
    emit("pick", link);
  }
});
watch(() => props.peers, peers => {
  arrange();
  for (const link of attempted) if (!peers.some(p => p.link === link)) attempted.delete(link);
  if (!peers.some(p => p.link === selected.value)) {
    if (mode.value !== "idle") stop(peers.length ? "原连接已结束，请重新开启键鼠共享。" : "设备已断开。");
    selected.value = peers[0]?.link ?? "";
  }
}, { immediate: true });
onMounted(async () => {
  window.addEventListener("keydown", escape, true);
  window.addEventListener("keydown", captureKey, true);
  window.addEventListener("focus", focused);
  window.addEventListener("blur", blur);
  await detectPlatform();
});
onUnmounted(() => {
  stop();
  window.removeEventListener("keydown", escape, true);
  window.removeEventListener("keydown", captureKey, true);
  window.removeEventListener("focus", focused);
  window.removeEventListener("blur", blur);
});
</script>
<template>
  <FeaturePanel v-if="platformError || ['macos','windows','linux'].includes(platform)" name="lan-input"
    label="键鼠共享" :icon="Keyboard" :pinned="!!platformError || mode !== 'idle' || clips || !!error || !!clipError"
    hint="多设备布局、跨屏控制与剪贴板">
    <section v-if="platformError" ref="panel" tabindex="-1" aria-label="键鼠共享" data-lan-section="键鼠共享">
      <small role="status">暂时无法识别本机系统，请重试。</small>
      <button type="button" @click="detectPlatform">重新检测</button>
    </section>
    <section v-else ref="panel" tabindex="-1"
      aria-label="键鼠共享" data-lan-section="键鼠共享">
      <h3>当前设备 <span class="current">{{ peer?.name }}</span></h3>
      <WindowsAdmin v-if="platform === 'windows'" />
      <div class="setting">
        <label class="sharing-option"><Clipboard :size="17"/>双向同步文字剪贴板
          <input type="checkbox" :checked="clips" :disabled="!peer || starting" @change="changeClipboard" />
        </label>
        <small>双方开启后，新复制的文字（最多 64 KiB，包括密码）会覆盖对方剪贴板。仅与可信设备共享。</small>
      </div>
      <p v-if="clipError" role="alert">{{ clipError }}</p>
      <div v-if="trusted && (remembered || (inUse && mode !== 'typing'))" class="setting">
        <label class="sharing-option">重启或升级后恢复当前共享
          <input type="checkbox" :checked="remembered" @change="remember(!remembered)" />
        </label>
        <small>仅在 {{ peer?.name }} 通过自动配对后恢复当前键鼠或剪贴板授权。手动停止共享会取消恢复。</small>
      </div>
      <small v-if="canResume && !trusted && inUse && mode !== 'typing'">
        如需重启后恢复共享，请在配对时勾选「自动配对」，并让对方同意。
      </small>
      <p v-if="preferenceError" role="alert">{{ preferenceError }}</p>
      <MacGestureAccess v-if="platform === 'macos' && (mode === 'idle' || mode === 'armed')" />
      <template v-if="mode === 'idle'">
        <div class="directions">
          <div>
            <strong>本机 <ArrowRight :size="16"/> <span>{{ peer?.name }}</span></strong>
            <small>鼠标留在本机，输入到对方当前光标位置。</small>
            <button type="button" :disabled="!peer" class="primary" @click="typeRemote"><Keyboard :size="16"/>仅共享键盘</button>
          </div>
          <div>
            <strong><span>{{ peer?.name }}</span> <ArrowRight :size="16"/> 本机</strong>
            <small>先在此允许，再让对方选择「仅共享键盘」。</small>
            <button type="button" :disabled="!peer" @click="startSharing('typing')">仅允许键盘输入</button>
          </div>
        </div>
        <h3><MousePointer2 :size="18"/>鼠标跨屏</h3>
        <div class="layout">
          <header><strong>多设备布局</strong><button @click="arrange(true)"><RotateCcw :size="14"/>重新排列</button></header>
          <div class="scroll">
            <div class="board" :style="{ '--n': columns }">
              <div class="local" :class="side" :style="{gridColumn:radius+1,gridRow:radius+1}"><Laptop :size="24"/>本机</div>
              <button v-for="p in peers" :key="p.link" class="device" :title="p.name"
                :aria-pressed="selected === p.link" :style="cell(p.link)" @click="selected = p.link"
                @pointerdown="begin($event,p.link)" @pointermove="track($event)" @pointerup="track($event,true)"
                @lostpointercapture="drag = undefined" @keydown="nudge($event,p.link)"><span>{{ p.name }}</span></button>
            </div>
          </div>
          <small>拖动设备或用方向键排列，重叠时交换位置。选中设备后开启跨屏。</small>
        </div>
        <label>已配对设备
          <select v-model="selected"><option v-for="p in peers" :key="p.link" :value="p.link">{{ p.name }}</option></select>
        </label>
        <div class="setting">
          <label class="sharing-option"><Keyboard :size="17"/>键盘跟随鼠标跨屏<input type="checkbox" v-model="keyboard" /></label>
          <small>键盘输入和需要快捷键的手势都需双方开启。被控端先允许控制，控制端再开启跨屏，移入对方屏幕后点击输入位置。按 Esc 退出。</small>
        </div>
        <small>允许后，对方可以移动鼠标、点击、滚动和使用触控板手势。仅授权可信设备。</small>
        <button :disabled="!peer" @click="startSharing('receive')">允许对方控制本机鼠标{{ keyboard ? "和键盘" : "" }}</button>
        <div class="row">
          <select :value="side" @change="place(($event.target as HTMLSelectElement).value)" aria-label="对方屏幕位置">
            <option value="left">对方在左侧</option><option value="right">对方在右侧</option>
            <option value="top">对方在上方</option><option value="bottom">对方在下方</option>
          </select>
          <button :disabled="!peer" @click="startSharing('send')">开启跨屏{{ keyboard ? "（鼠标和键盘）" : "（仅鼠标）" }}</button>
        </div>
        <small>请先在对方电脑上允许控制。macOS 需要辅助功能权限，Linux 需要 X11。</small>
      </template>
      <div v-else-if="mode === 'typing'" class="typing">
        <strong role="status">{{ connected ? '键盘已连接至 ' : '正在连接 ' }}{{ peer?.name }}</strong>
        <small>聚焦下方输入区时按键会发给对方。Ctrl 与 ⌘ 自动适配，按 Esc 或移开焦点停止。</small>
        <textarea ref="input" aria-label="仅共享键盘输入" :readonly="!connected" rows="2"
          :placeholder="connected ? '在这里输入，文字将出现在对方设备上' : '正在等待授权…'"
          autocapitalize="off" autocomplete="off" :spellcheck="false" @keydown="connected && forwardKey($event)"
          @compositionend="composed" @beforeinput="insertText" @input="inputFallback" @paste.prevent @blur="endTyping" />
        <button type="button" @mousedown.prevent @click="endTyping">停止共享键盘（Esc）</button>
      </div>
      <p v-else-if="mode === 'checking'" role="status">正在确认控制窗口焦点…</p>
      <template v-else-if="mode === 'control' && background">
        <p role="status">正在控制 {{ peer?.name }}{{ keyboardActive ? " · 键盘共享中" : " · 仅鼠标" }} · 移回{{ opposite[side] }}边缘返回</p>
        <small v-if="keyboardDeferred" role="status">{{ keyboardHint }}</small>
        <small v-if="gestureTapUnavailable" role="status">部分多指手势无法转发。请检查 Mac「隐私与安全性」中的「辅助功能」和「输入监控」，退出并重新打开 AutoBackup。</small>
        <button type="button" @click="stopByUser">停止跨屏（Esc）</button>
      </template>
      <Teleport v-else-if="mode === 'control'" to="body" :disabled="visible">
        <div ref="captureSurface" tabindex="-1" class="capture" role="status" @contextmenu.prevent
          @mousedown.prevent="button" @mouseup.prevent="button" @auxclick.prevent
          @wheel.stop.prevent="scroll">
          <textarea v-if="keyboardActive" class="ime" aria-label="跨屏键盘输入" ref="input" @keydown="forwardKey" @beforeinput="insertText"
            autocapitalize="off" autocomplete="off" :spellcheck="false" @compositionend="composed" @input="inputFallback" @paste.prevent />
          <div>
            正在控制 {{ peer?.name }}{{ keyboardActive ? " · 键盘共享中" : " · 仅鼠标" }}{{ clips ? " · 剪贴板同步中" : "" }} · 移回{{ opposite[side] }}边缘返回，按 Esc 停止
            <p v-if="keyboardDeferred">{{ keyboardHint }}</p>
          </div>
        </div>
      </Teleport>
      <template v-else-if="onlyKeys">
        <p role="status">已允许 {{ peer?.name }} 使用本机键盘。请点击要输入的位置，鼠标仍由本机控制。</p>
        <button type="button" @click="stopByUser">停止接收键盘（Esc）</button>
      </template>
      <template v-else>
        <p v-if="mode === 'receive'" role="status">已允许 {{ peer?.name }} 控制本机鼠标</p>
        <p v-else role="status">
          <template v-if="enterRequested">正在连接 {{ peer?.name }}…</template>
          <template v-else-if="error">跨屏仍在待命。移开鼠标，再触碰{{ names[side] }}侧外边缘重试。</template>
          <template v-else>跨屏待命。移到本机屏幕{{ names[side] }}侧外边缘时，将验证 {{ peer?.name }} 的控制授权。</template>
        </p>
        <button v-if="mode === 'armed'" type="button" class="primary" :disabled="enterRequested" @click="enterRequested = true">
          <MousePointer2 :size="16"/>{{ enterRequested ? '正在连接…' : '直接进入对方屏幕' }}
        </button>
        <small v-if="grantPending">正在确认授权…</small>
        <small v-else-if="keyboard && mode === 'receive'">已允许键盘输入。对方下次跨屏时生效。</small>
        <small v-else-if="keyboardDeferred" role="status">上次仅连接了鼠标。{{ keyboardHint }}</small>
        <small v-else-if="keyboard">已选择键盘跨屏，连接时将验证对方授权。</small>
        <template v-else>
          <small v-if="keyboardRequested" role="status">{{ peer?.name }} 请求同时使用键盘。允许后，对方下次跨屏时可输入文字和快捷键。</small>
          <small v-else>当前仅共享鼠标。两端都需开启键盘共享。</small>
          <button :disabled="enterRequested" @click="enableKeyboard">{{ mode === "receive" ? "允许对方同时控制键盘" : "同时开启键盘跨屏" }}</button>
        </template>
        <button @click="stopByUser">停止共享鼠标（Esc）</button>
      </template>
      <p v-if="error" ref="errorNotice" role="alert">{{ error }}</p>
    </section>
  </FeaturePanel>
</template>
<style scoped>
.sharing-option { display:flex; align-items:center; gap:8px; }
.sharing-option input[type=checkbox] { appearance:none; width:38px; height:23px; margin-left:auto; padding:3px;
  background:var(--muted-foreground); border-radius:22px; cursor:pointer; }
.sharing-option input::before { content:""; display:block; width:17px; height:17px; border-radius:50%; background:var(--card); }
.sharing-option input:checked { background:var(--primary); }
.sharing-option input:checked::before { transform:translateX(15px); }
.sharing-option input:disabled { opacity:.55; }
.current { margin-left:auto; color:var(--primary); font-size:14px; }
.directions { display:grid; gap:10px; grid-template-columns:repeat(auto-fit,minmax(min(204px,100%),1fr)); }
.setting, .directions > div, .typing { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; background:var(--muted); border-radius:14px; padding:14px; }
.typing { background:var(--accent); }
.directions > div { grid-template-rows:auto 1fr auto; }
.directions strong { display:flex; align-items:center; gap:8px; font-size:14px; }
.directions strong span { min-width:0; color:var(--primary); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
h3 svg, label svg { color:var(--primary); }
.ime { position:absolute; width:1px; height:1px; min-height:0; opacity:0; pointer-events:none; }
section[tabindex] { display: grid; gap: 10px; min-width: 0; }
.row, h3 { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row > * { flex: 1 1 120px; }
small { color: var(--muted-foreground); }
[role=alert] { color: var(--destructive); }
.capture { position: fixed; inset: 0; z-index: 9999; background: var(--background); color: var(--foreground); display: grid; place-items: center; cursor: none; text-align: center; padding: 20px; user-select: none; overflow: hidden; overscroll-behavior: none; touch-action: none; }
.layout { min-width:0; padding:12px; border-radius:16px; border:1px solid var(--border); background:linear-gradient(135deg, color-mix(in srgb,#669eff 14%,var(--background)),var(--muted)); }
header { display:flex; align-items:center; justify-content:space-between; }
.scroll { overflow:auto; }
.board { display:grid; grid-template-columns:repeat(var(--n),1fr); grid-template-rows:repeat(var(--n),58px); min-width:calc(var(--n) * 54px); max-width:760px; margin:10px auto; }
.local,.device { margin:2px; border-radius:7px; font-size:13px; padding:3px; }
.local { display:grid; justify-items:center; align-content:center; background:#458eff26; border:2px solid #428afa; }
.local.left { border-left-color:#f45b52; }
.local.right { border-right-color:#f45b52; }
.local.top { border-top-color:#f45b52; }
.local.bottom { border-bottom-color:#f45b52; }
.device { touch-action:none; user-select:none; cursor:grab; border:1px dashed var(--muted-foreground); background:var(--background); }
.device[aria-pressed=true] { border:2px solid #428afa; background:color-mix(in srgb,#428afa 16%,var(--background)); color:var(--foreground); }
.device:active { cursor:grabbing; z-index:2; }
.device span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
</style>
