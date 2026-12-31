<script setup lang="ts">
import MediaLoading from "./MediaLoading.vue";
import { localDecoder, serveDecoder } from "./decoder";
import { record } from "./diagnostics";
import { onMounted, onBeforeUnmount, ref, watch } from "vue";
import type { Player } from "@aimessoft/liberika-web";

const props = defineProps<{ url: string; rate: number; start: number; software: boolean }>();
const emit = defineEmits<{ fallback: [position: number]; failed: [position: number, reason: string, streamError: boolean] }>();
const canvas = ref<HTMLCanvasElement>();
const playing = ref(false);
const ready = ref(false);
const firstFrame = ref(false);
const phase = ref("正在初始化 liberika…");
const duration = ref(0);
const time = ref(props.start);
defineExpose({ currentTime: time });
const scrubbing = ref<number>();
let player: Player | undefined;
let stopped = false;
const harmony = String(import.meta.env.HARMONY) === "true";
const decoder = new AbortController();

let failed = false;
function reportFailure(error: unknown) {
  if (stopped || failed) return;
  failed = true;
  const cause = error instanceof CustomEvent ? error.detail : error;
  const message = String(cause);
  const timeout = /timeout/i.test(message);
  const streamError = timeout || /fetch|network|range|HTTP/i.test(message);
  const reason = timeout ? "加载超时"
    : streamError ? "无法读取视频流"
    : /audio|音频/i.test(message) ? "音频解码失败"
    : /decode|codec/i.test(message) ? "视频解码失败"
    : player ? "打开视频失败" : "渲染器初始化失败";
  record(props.software ? "erika_software" : "erika", reason);
  emit("failed", time.value, reason, streamError);
}
function fallback() {
  if (!stopped) emit("fallback", time.value);
}
function clock(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}
function toggle() {
  if (!player) return;
  void (playing.value ? player.pause() : player.play()).catch(reportFailure);
}
function scrub(event: Event) {
  // Keep playback time updates from moving the thumb under the pointer.
  scrubbing.value = (event.target as HTMLInputElement).valueAsNumber;
}
function seek(event: Event) {
  const target = (event.target as HTMLInputElement).valueAsNumber;
  scrubbing.value = undefined;
  void player?.seek(target).catch(reportFailure);
}
watch(() => props.rate, rate => {
  if (ready.value) void player?.setRate(rate).catch(reportFailure);
});
onMounted(async () => {
  record(props.software ? "erika_software" : "erika", "start");
  // Slow initialization or media reads must not force a decoder switch.
  // Network requests have their own timeouts and the user can close the preview.
  try {
    const { Player } = await import("@aimessoft/liberika-web");
    if (!canvas.value || stopped || failed) return;
    const resources = harmony ? await localDecoder(decoder.signal) : undefined;
    let instance: Player;
    try {
      if (stopped || !canvas.value) return;
      instance = await Player.create({ canvas: canvas.value, renderer: props.software ? "webgl2" : "auto",
        ...(resources ? {workerURL:resources.workerURL} : {}) });
    } finally { resources?.release(); }
    if (stopped || failed) return void instance.destroy().catch(() => {});
    player = instance;
    if (harmony) serveDecoder(instance, props.url, decoder.signal);
    phase.value = "正在读取视频信息…";
    record(props.software ? "erika_software" : "erika", "内核初始化完成");
    player.addEventListener("stats", () => {
      if (!stopped && !failed && !firstFrame.value && instance.stats?.hasVideo) {
        firstFrame.value = true;
        record(props.software ? "erika_software" : "erika", "已显示首帧");
      }
    });
    player.addEventListener("error", reportFailure);
    player.addEventListener("timeupdate", () => { time.value = instance.currentTime; });
    player.addEventListener("play", () => { playing.value = true; });
    for (const event of ["pause", "ended"]) {
      player.addEventListener(event, () => { playing.value = false; });
    }
    const info = props.software ? await player.open(props.url, { hardwareDecode: false }) : await player.open(props.url);
    if (stopped || failed) return;
    phase.value = "正在准备播放…";
    record(props.software ? "erika_software" : "erika", "视频信息读取完成");
    duration.value = info.duration;
    if (props.start > 0 && props.start < info.duration) await instance.seek(props.start);
    if (stopped || failed) return;
    // The default rate is already 1. Setting it again seeks and re-reads remote data.
    if (props.rate !== 1) await instance.setRate(props.rate);
    if (stopped || failed) return;
    ready.value = true;
    record(props.software ? "erika_software" : "erika");
    phase.value = "正在缓冲首帧…";
    await instance.play();
  } catch (error) { reportFailure(error); }
});
onBeforeUnmount(() => {
  stopped = true;
  decoder.abort();
  void player?.destroy().catch(() => {});
});
</script>

<template>
  <div class="video-stage">
    <canvas ref="canvas" aria-label="liberika 视频画面" />
    <MediaLoading v-if="!firstFrame" class="video-loading"
      :title="phase"
      :detail="(software ? '软件解码' : '默认解码') + ' · ' + (ready && !playing ? '可点击播放，等待视频首帧。' : '慢速网络下请耐心等待，可随时关闭或切换播放方式。')" />
  </div>
  <input v-if="ready && duration > 0" type="range" min="0" :max="duration" :value="scrubbing ?? time"
    step="0.1" aria-label="播放进度" @input="scrub" @change="seek" @blur="scrubbing = undefined" @pointercancel="scrubbing = undefined" />
  <div class="controls">
    <button v-if="ready" @click="toggle">{{ playing ? "暂停" : "播放" }}</button>
    <small v-if="ready">{{ clock(time) }} / {{ clock(duration) }}</small>
    <button @click="fallback">切换兼容播放</button>
  </div>
</template>

<style scoped>
/* Keep the canvas measurable while WASM initializes the rendering surface. */
.video-stage { flex: 1; min-height: 220px; position: relative; display: grid;
  overflow: hidden; border-radius: var(--radius); background: #09090b; }
canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.video-loading { position: relative; align-self: center; justify-self: center;
  width: min(calc(100% - 24px), 360px); margin: 12px; box-shadow: var(--shadow); }
@media (max-height: 500px) { .video-stage { min-height: 180px; } }
.controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
input { width: 100%; margin: 0; accent-color: var(--primary); }
</style>
