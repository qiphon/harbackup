<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Keyboard, MousePointer2 } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import InputControl from "./InputControl.vue";
import { invoke } from "./diagnostics";
import { useSharedInput } from "./sharedInput";

type Mode = "typing" | "pointer" | "keyboard" | "remote";
type Peer = { link: string; name: string };
const props = withDefaults(defineProps<{
  peers: Peer[]; activeLink?: string; visible?: boolean; reconnecting?: string[]
}>(), { visible: true });
const emit = defineEmits<{ pick: [link: string]; inputState: [status: string] }>();
const panel = ref<HTMLElement>();
const field = ref<HTMLTextAreaElement>();
const selected = ref(props.activeLink || props.peers[0]?.link || "");
const peer = computed(() => props.peers.find(p => p.link === selected.value));
const available = computed(() => props.visible && !!peer.value && !props.reconnecting?.includes(selected.value));
const mode = ref<Mode>();
const inUse = computed(() => !!mode.value);
defineExpose({ panel, inUse });
const connected = ref(false);
const message = ref("");
const x = ref(32768);
const y = ref(32768);
const dragging = ref(false);
let generation = 0;
let challenge = "";
let sending = false;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let zoomIdle: ReturnType<typeof setTimeout> | undefined;
let wheel = 0, horizontal = 0;

const { keyboard, reset, strokes, forwardKey, insertText, composed, inputFallback } =
  useSharedInput(selected, ref("harmonyos"), stop, () => {
    const stroke = strokes.shift();
    if (stroke && field.value && document.activeElement === field.value) enqueue({ stroke });
  });

type Zoom = { kind: "zoom"; phase: "begin" | "change" | "end"; delta: number };
type Packet = { x: number; y: number; buttons: number; wheel: number; horizontal: number;
  gesture?: Zoom; stroke?: typeof strokes[number] };
const pending: Packet[] = [];
function stop(reason = "") {
  if (mode.value) {
    void invoke(mode.value === "remote" ? "input_cancel" : "mouse_cancel", { link: selected.value }).catch(() => {});
    emit("inputState", "");
  }
  generation++;
  clearInterval(heartbeat);
  clearTimeout(zoomIdle);
  zoomIdle = undefined;
  wheel = horizontal = 0;
  pending.length = 0;
  sending = connected.value = dragging.value = false;
  reset();
  mode.value = undefined;
  challenge = "";
  message.value = reason;
}
function foreground() {
  return available.value && !document.hidden;
}
function send(packet: Packet | null) {
  return invoke<string>("mouse_send", {
    link: selected.value, challenge, packet, keyboard: mode.value !== "pointer", typing: mode.value === "typing"
  });
}
function fail(id: number, error: unknown) {
  if (id === generation) stop(typeof error === "string" ? error : "连接失败，请检查电脑端授权。");
}
async function start(target: Mode) {
  if (!foreground() || mode.value) return;
  const id = ++generation;
  mode.value = target;
  message.value = "";
  x.value = y.value = target === "typing" ? 0 : 32768;
  try {
    // Confirm the receiving device's temporary grant before mounting its
    // controller. The empty batch also starts the input heartbeat chain.
    let next = "";
    if (target === "remote") await invoke<void>("input_send", { link: selected.value, events: [] });
    else next = await send(null);
    if (id !== generation) return;
    if (!foreground()) return stop();
    challenge = next;
    connected.value = true;
    keyboard.value = target === "keyboard" || target === "typing";
    emit("inputState", "正在控制 " + peer.value?.name);
  } catch (error) { fail(id, error); }
}

async function pump() {
  if (sending) return;
  const id = generation;
  sending = true;
  try {
    while (pending.length) {
      if (!foreground()) return stop();
      const next = await send(pending.shift()!);
      if (id !== generation) return;
      challenge = next;
    }
  } catch (error) { fail(id, error); }
  finally { if (id === generation) sending = false; }
}

function enqueue(fields: Partial<Packet> = {}) {
  if (!connected.value || !foreground()) return;
  if (pending.length >= 128) return stop("输入积压，已停止共享。");
  const packet = { x: x.value, y: y.value, buttons: dragging.value ? 1 : 0, wheel: 0, horizontal: 0, ...fields };
  // Merge adjacent samples while awaiting a reply. Preserve button changes,
  // keystrokes and both boundaries of each pinch.
  const last = pending[pending.length - 1];
  if (last && !last.stroke && !packet.stroke && last.buttons === packet.buttons) {
    if (last.gesture?.phase === "change" && packet.gesture?.phase === "change") {
      last.gesture.delta = Math.max(-1, Math.min(1, last.gesture.delta + packet.gesture.delta));
      return;
    }
    if (!last.gesture && !packet.gesture) {
      packet.horizontal = Math.max(-8, Math.min(8, packet.horizontal + last.horizontal));
      packet.wheel = Math.max(-8, Math.min(8, packet.wheel + last.wheel));
      pending.pop();
    }
  }
  pending.push(packet);
  void pump();
}
function scroll(event: WheelEvent) {
  if (!connected.value || mode.value === "typing" || !foreground()) return;
  // Trackpads can deliver pinches as Ctrl + pixel deltas, including on ArkWeb.
  if (event.ctrlKey && event.deltaMode === 0 && event.deltaY) {
    if (zoomIdle === undefined) enqueue({ gesture: { kind: "zoom", phase: "begin", delta: 0 } });
    const delta = Math.max(-1, Math.min(1, -event.deltaY / 100));
    enqueue({ gesture: { kind: "zoom", phase: "change", delta } });
    clearTimeout(zoomIdle);
    zoomIdle = setTimeout(() => {
      zoomIdle = undefined;
      enqueue({ gesture: { kind: "zoom", phase: "end", delta: 0 } });
    }, 120);
    return;
  }
  const lines = (n: number) => event.deltaMode === 0
    ? Math.max(-1, Math.min(1, n / 40))
    : Math.max(-8, Math.min(8, n * (event.deltaMode === 1 ? 1 : 8)));
  horizontal += lines(event.deltaX);
  wheel += lines(event.deltaY);
  const dx = Math.trunc(horizontal), dy = Math.trunc(wheel);
  horizontal -= dx;
  wheel -= dy;
  if (dx || dy) enqueue({ horizontal: dx || 0, wheel: dy || 0 });
}
const axis = (n: number) => Math.max(0, Math.min(65535, Math.round(n)));
function position(event: PointerEvent) {
  if (!event.isPrimary || !connected.value) return;
  const pad = event.currentTarget as HTMLElement;
  if (event.type === "pointerdown") pad.setPointerCapture(event.pointerId);
  else if (!pad.hasPointerCapture(event.pointerId)) return;
  const rect = pad.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  x.value = axis((event.clientX - rect.left) * 65535 / rect.width);
  y.value = axis((event.clientY - rect.top) * 65535 / rect.height);
  enqueue();
}
function nudge(dx: number, dy: number) {
  x.value = axis(x.value + dx * 800);
  y.value = axis(y.value + dy * 800);
  enqueue();
}
function click(buttons: number) {
  if (dragging.value) return;
  enqueue({ buttons });
  enqueue({ buttons: 0 });
}
function drag() {
  dragging.value = !dragging.value;
  clearInterval(heartbeat);
  enqueue();
  // Desktop releases stalled drags after 600 ms.
  if (dragging.value) heartbeat = setInterval(() => { if (!sending && !pending.length) enqueue(); }, 180);
}
function blur() { if (inUse.value) stop(); }
function visibility() { if (document.hidden) blur(); }
function escape(event: KeyboardEvent) {
  if (inUse.value && event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    stop();
  }
}
function choose(link: string) {
  if (selected.value !== link) stop();
  selected.value = link;
}
watch(available, ready => { if (!ready) blur(); });
watch(() => props.activeLink, link => choose(link ?? props.peers[0]?.link ?? ""));
watch(() => props.peers, peers => { if (!peer.value) choose(peers[0]?.link ?? ""); });
onMounted(() => {
  window.addEventListener("blur", blur);
  window.addEventListener("harmony-input-stop", blur);
  window.addEventListener("autobackup-exit", blur);
  window.addEventListener("keydown", escape, true);
  document.addEventListener("visibilitychange", visibility);
});
onBeforeUnmount(() => {
  stop();
  window.removeEventListener("blur", blur);
  window.removeEventListener("harmony-input-stop", blur);
  window.removeEventListener("autobackup-exit", blur);
  window.removeEventListener("keydown", escape, true);
  document.removeEventListener("visibilitychange", visibility);
});
</script>

<template>
  <FeaturePanel name="lan-input" label="键鼠共享" :icon="Keyboard" :pinned="inUse" collapsed
    hint="临时遥控或共享本机键盘与触控板">
    <section ref="panel" tabindex="-1" aria-label="键鼠共享" data-lan-section="键鼠共享">
      <template v-if="!mode">
        <label>已配对设备
          <select :value="selected" @change="emit('pick', ($event.target as HTMLSelectElement).value)">
            <option v-for="(item,index) in peers" :key="item.link" :value="item.link">{{ index + 1 }} · {{ item.name }}</option>
          </select>
        </label>
        <small>本机只发送当前面板的输入，切出应用后会停止。</small>
        <p v-if="!available" role="status">请在网络恢复、设备重新连接后再开始控制。</p>
        <div class="actions">
          <strong>远程触控板</strong>
          <button type="button" class="primary" :disabled="!available" @click="start('remote')">
            <MousePointer2 :size="16" aria-hidden="true"/>控制对方
          </button>
        </div>
        <small>请对方先在「远程触控板」中临时授权。可用手势或空中鼠标操作，也可查看对方投屏并定位。</small>
        <strong>电脑键鼠共享</strong>
        <small>请选择电脑端已授权的模式。</small>
        <div class="actions">
          <button type="button" :disabled="!available" @click="start('typing')"><Keyboard :size="16"/>仅共享键盘</button>
          <button type="button" :disabled="!available" @click="start('pointer')"><MousePointer2 :size="16"/>触控板</button>
          <button type="button" :disabled="!available" @click="start('keyboard')">触控板和键盘</button>
        </div>
        <p v-if="message" role="alert">{{ message }}</p>
      </template>
      <template v-else-if="mode === 'remote' && connected && peer">
        <strong role="status">正在临时遥控 · {{ peer.name }}</strong>
        <InputControl :key="peer.link" :peer="peer" @stop="stop" />
      </template>
      <template v-else>
        <div class="actions">
          <strong role="status">{{ connected ? '已连接' : '正在确认授权' }} · {{ peer?.name }}</strong>
          <button type="button" @click="stop()">停止共享</button>
        </div>
        <template v-if="connected && mode !== 'typing'">
          <button type="button" class="pad" aria-label="触控板，按住滑动或按方向键移动光标"
            @pointerdown.prevent="position" @pointermove.prevent="position" @contextmenu.prevent @wheel.stop.prevent="scroll"
            @keydown.left.prevent="nudge(-1,0)" @keydown.right.prevent="nudge(1,0)"
            @keydown.up.prevent="nudge(0,-1)" @keydown.down.prevent="nudge(0,1)">
            按住滑动，移动电脑光标
            <span :style="{left: x / 65535 * 100 + '%', top: y / 65535 * 100 + '%'}"></span>
          </button>
          <div class="actions">
            <button type="button" :disabled="dragging" @click="click(1)">左键</button>
            <button type="button" :disabled="dragging" @click="click(2)">右键</button>
            <button type="button" :disabled="dragging" @click="click(4)">中键</button>
            <button type="button" :aria-pressed="dragging" @click="drag">{{ dragging ? '松开左键' : '按住拖动' }}</button>
            <button type="button" @click="enqueue({wheel:-3})">上滚</button>
            <button type="button" @click="enqueue({wheel:3})">下滚</button>
            <button type="button" @click="enqueue({horizontal:-3})">左滚</button>
            <button type="button" @click="enqueue({horizontal:3})">右滚</button>
          </div>
        </template>
        <template v-if="connected && mode !== 'pointer'">
          <small>只有在下方输入框内输入的内容会发送给电脑。按 Esc 停止共享。</small>
          <textarea ref="field" rows="2" aria-label="共享键盘输入" placeholder="点此输入到对方电脑"
            autocomplete="off" autocapitalize="off" :spellcheck="false" @paste.prevent @keydown="forwardKey"
            @compositionend="composed" @beforeinput="insertText" @input="inputFallback"
            @blur="mode === 'typing' && stop()" />
        </template>
      </template>
    </section>
  </FeaturePanel>
</template>

<style scoped>
section, label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
strong { flex: 1; min-width: 0; overflow-wrap: anywhere; }
small { color: var(--muted-foreground); }
.pad { position: relative; min-height: 156px; touch-action: none; user-select: none;
  background: var(--muted); color: var(--muted-foreground); border: 1px solid var(--border); }
.pad span { position: absolute; pointer-events: none; width: 14px; height: 14px; transform: translate(-50%, -50%);
  background: var(--primary); border-radius: 50%; border: 2px solid var(--card); }
</style>
