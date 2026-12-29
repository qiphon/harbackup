<script setup lang="ts">
import { Cctv, Maximize, Play, Search, Square } from "@lucide/vue";
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { invoke } from "./diagnostics";

const props = defineProps<{ localIp?: string }>();
type Camera = { name: string; address: string };
const devices = ref<Camera[]>();
const searching = ref(false);
const address = ref("");
const username = ref("");
const password = ref("");
const error = ref("");
const active = ref(false);
const ready = ref(false);
const canvas = ref<HTMLCanvasElement>();
const canExpand = document.fullscreenEnabled;
const decodeError = "当前设备无法解码此视频，请尝试摄像头的 H.264 子码流。";
let revision = 0;
let session: string | undefined;
let decoder: VideoDecoder | undefined;

function clearAccount() {
  username.value = password.value = error.value = "";
}
function choose(target: string) {
  clearAccount();
  address.value = target;
}
async function search() {
  if (searching.value || active.value) return;
  const request = ++revision;
  searching.value = true;
  devices.value = undefined;
  error.value = "";
  try {
    const results = await invoke<Camera[]>("camera_discover", {localIp: props.localIp || null});
    if (request === revision) devices.value = results;
  } catch (reason) {
    if (request === revision) error.value = typeof reason === "string" ? reason : "搜索失败，请检查局域网权限。";
  } finally {
    if (request === revision) searching.value = false;
  }
}
function close(id: string) {
  void invoke("camera_stop", { id }).catch(() => {});
}
function stop(message = "") {
  ++revision;
  if (session) close(session);
  session = undefined;
  if (decoder && decoder.state !== "closed") decoder.close();
  decoder = undefined;
  active.value = ready.value = searching.value = false;
  password.value = "";
  error.value = message;
}

async function play() {
  if (active.value || searching.value || !address.value.trim()) return;
  if (typeof VideoDecoder === "undefined") {
    password.value = "";
    error.value = "当前系统 WebView 不支持 WebCodecs，无法播放摄像头视频。";
    return;
  }
  const request = ++revision;
  error.value = "";
  active.value = true;
  try {
    const opening = invoke<string>("camera_open", {
      address: address.value.trim(), username: username.value.trim(), password: password.value,
    });
    password.value = "";
    const id = await opening;
    if (request !== revision) return close(id);
    session = id;
    await nextTick();
    if (request !== revision) return;
    const screen = canvas.value!;
    const context = screen.getContext("2d");
    if (!context) return stop(decodeError);

    decoder = new VideoDecoder({
      output(frame) {
        try {
          if (request !== revision) return;
          if (screen.width !== frame.displayWidth) screen.width = frame.displayWidth;
          if (screen.height !== frame.displayHeight) screen.height = frame.displayHeight;
          context.drawImage(frame, 0, 0);
          ready.value = true;
        } finally {
          frame.close();
        }
      },
      error() { if (request === revision) stop(decodeError); },
    });

    let codec = "";
    while (request === revision) {
      const packet = await invoke<ArrayBuffer>("camera_frame", { id });
      if (request !== revision) return;
      const bytes = new Uint8Array(packet);
      // Match camera::next_frame. A codec name marks a self-contained keyframe.
      const size = bytes[0];
      if (bytes.length <= 9 + size) return stop(decodeError);
      if (decoder.decodeQueueSize > 8) {
        decoder.reset();
        codec = "";
      }
      if (size) {
        const next = new TextDecoder().decode(bytes.subarray(9, 9 + size));
        if (next !== codec) {
          codec = next;
          decoder.configure({codec, optimizeForLatency: true});
        }
      }
      if (!codec) continue;
      const timestamp = Number(new DataView(bytes.buffer).getBigInt64(1, true));
      decoder.decode(new EncodedVideoChunk({
        timestamp, type: size ? "key" : "delta", data: bytes.subarray(9 + size),
      }));
    }
  } catch (reason) {
    if (request === revision) stop(typeof reason === "string" ? reason : decodeError);
  }
}

function hide() {
  if (document.hidden) stop();
}
watch(() => props.localIp, () => {
  stop();
  devices.value = undefined;
  choose("");
});
onMounted(() => document.addEventListener("visibilitychange", hide));
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", hide);
  stop();
});
</script>

<template>
  <div v-if="!active" class="camera">
    <div class="actions">
      <button type="button" :disabled="searching" @click="search">
        <Search :size="16" aria-hidden="true" />{{ searching ? "正在搜索…" : "搜索摄像头" }}
      </button>
      <small role="status">{{ devices ? '找到 ' + devices.length + ' 台摄像头' : '搜索同一网段开启 ONVIF 的设备' }}</small>
    </div>
    <small v-if="devices && !devices.length">请确认摄像头已开启 ONVIF。跨网段时，可手动输入能直连的内网地址。</small>
    <div v-if="devices?.length" class="devices">
      <button v-for="item in devices" :key="item.address" type="button"
        :aria-pressed="address === item.address" @click="choose(item.address)">
        <Cctv :size="20" aria-hidden="true" />
        <span>{{ item.name }}<small>{{ item.address.split('/')[2] }}</small></span>
      </button>
    </div>
    <form autocomplete="off" @submit.prevent="play">
      <label>ONVIF 服务地址或 RTSP 视频流
        <input v-model="address" maxlength="2048" required type="url" spellcheck="false" autocapitalize="off"
          placeholder="rtsp://192.168.1.20:554/stream" @input="clearAccount" />
      </label>
      <div class="account">
        <label>摄像头账号<input v-model="username" maxlength="256" autocapitalize="off" placeholder="按设备要求填写" /></label>
        <label>密码<input v-model="password" type="password" maxlength="1024" autocomplete="new-password" placeholder="仅本次使用" /></label>
      </div>
      <div class="actions">
        <button type="submit" class="primary" :disabled="searching || !address.trim()">
          <Play :size="16" aria-hidden="true" />播放
        </button>
        <small>请核对设备 IP，仅在可信网络查看已获授权的画面。RTSP 视频未加密。</small>
      </div>
    </form>
  </div>
  <template v-else>
    <div class="preview">
      <canvas ref="canvas" aria-label="摄像头实时画面"></canvas>
      <span v-if="!ready" role="status">正在连接摄像头，等待首帧…</span>
    </div>
    <div class="actions">
      <button type="button" @click="stop()"><Square :size="16" aria-hidden="true" />停止播放</button>
      <button v-if="canExpand && ready" type="button" @click="canvas?.requestFullscreen().catch(() => error = '当前设备无法全屏。')">
        <Maximize :size="16" aria-hidden="true" />全屏
      </button>
    </div>
  </template>
  <p v-if="error" role="alert" class="error">{{ error }}</p>
</template>

<style scoped>
.camera, form, label, .account, .devices { display: grid; min-width: 0; gap: 12px; }
.account, .devices { grid-template-columns: repeat(auto-fit,minmax(min(100%, 200px),1fr)); }
label { gap: 6px; }
.actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.actions small { flex: 1 1 180px; }
.devices button { justify-content: flex-start; gap: 10px; text-align: left; overflow-wrap: anywhere; }
.devices svg { flex: none; }
.devices small { display: block; font-weight: 400; color: inherit; }
.preview { position: relative; aspect-ratio: 16 / 9; display: grid; place-items: center;
  background: #09090b; color: white; border-radius: var(--radius); overflow: hidden; }
canvas { position: absolute; width: 100%; height: 100%; object-fit: contain; }
</style>
