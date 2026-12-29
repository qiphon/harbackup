<script setup lang="ts">
import { onUnmounted, ref } from "vue";

const emit = defineEmits<{ move: [dx: number, dy: number]; click: [] }>();
const active = ref(false);
const error = ref("");
let pointer: number | undefined;
let allowed = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let last = 0;

function motion(event: DeviceMotionEvent) {
  const rate = event.rotationRate;
  if (!rate || rate.alpha == null || rate.beta == null) return;
  clearTimeout(timer);
  error.value = "";
  const elapsed = event.interval || event.timeStamp - last;
  last = event.timeStamp;
  if (elapsed <= 0 || elapsed > 100) return;

  // Project rotation onto gravity for horizontal movement and the screen's
  // right axis for vertical movement. DeviceMotion reports degrees/second.
  const { x, y, z } = event.accelerationIncludingGravity ?? {};
  const tilt = Math.hypot(x ?? 0, y ?? 0, z ?? 0);
  const yaw = tilt > 1
    ? (rate.beta * (x ?? 0) + (rate.gamma ?? 0) * (y ?? 0) + rate.alpha * (z ?? 0)) / tilt
    : rate.alpha;
  const angle = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
  const pitch = rate.beta * Math.cos(angle) - (rate.gamma ?? 0) * Math.sin(angle);
  if (Math.hypot(yaw, pitch) < 1.2) return;
  const scale = -20 * elapsed / 1000;
  emit("move", yaw * scale, pitch * scale);
}

async function start(e: PointerEvent) {
  if (pointer != null) return;
  pointer = e.pointerId;
  (e.currentTarget as HTMLElement).setPointerCapture?.(pointer);
  error.value = "";
  const sensor = window.DeviceMotionEvent as typeof DeviceMotionEvent & { requestPermission?: () => Promise<string> };
  try {
    if (!sensor || (!allowed && sensor.requestPermission && (await sensor.requestPermission()) !== "granted"))
      throw new Error();
    allowed = true;
  } catch {
    error.value = "无法使用运动传感器，请检查授权或使用触控板。";
    return;
  }
  if (pointer !== e.pointerId) return;
  timer = setTimeout(() => {
    active.value = true;
    last = performance.now();
    window.addEventListener("devicemotion", motion);
    timer = setTimeout(() => { error.value = "未收到运动传感器数据，请使用触控板。"; }, 1000);
  }, 180);
}

function stop(e?: PointerEvent) {
  if (e && e.pointerId !== pointer) return;
  if (e?.type === "pointerup" && !active.value && allowed && !error.value) emit("click");
  clearTimeout(timer);
  window.removeEventListener("devicemotion", motion);
  pointer = undefined;
  active.value = false;
}
onUnmounted(stop);
</script>

<template>
  <details @toggle="stop()">
    <summary>空中鼠标</summary>
    <button type="button" :aria-pressed="active" @pointerdown.prevent="start" @pointerup="stop"
      @pointercancel="stop" @lostpointercapture="stop" @contextmenu.prevent @click="!$event.detail && emit('click')">
      按住转动手机
    </button>
    <p v-if="error" role="status">{{ error }}</p>
    <small v-else>按住时读取手机陀螺仪并移动指针，松开停止。轻点左击，配合左键可拖动。</small>
  </details>
</template>

<style scoped>
summary { min-height: 40px; cursor: pointer; }
button { width: 100%; min-height: 96px; touch-action: none; user-select: none; -webkit-touch-callout: none; }
</style>
