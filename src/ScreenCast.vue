<script setup lang="ts">
import FeaturePanel from "./FeaturePanel.vue";
import { invoke } from "./diagnostics";
import { record, reasonFor } from "./operationLog";
import { ExternalLink, Monitor, ScreenShare, X } from "@lucide/vue";
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";

type Peer = { name: string; link: string };
type View = { name: string; image: string; state: string; timer?: ReturnType<typeof setTimeout> };
const props = defineProps<{ peers: Peer[]; standalone?: boolean }>();
const connected = ref<Peer[]>([]);
const devices = computed(() => props.standalone ? connected.value : props.peers);
const opening = ref(false);
let disposed = false;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
const quality = ref(1440);
try {
  const saved = Number(localStorage.getItem("cast.edge"));
  if ([960, 1440, 1920, 2560].includes(saved)) quality.value = saved;
} catch { /* Storage may be disabled. */ }
watch(quality, edge => {
  try { localStorage.setItem("cast.edge", String(edge)); } catch { /* Session only. */ }
});
const platform = ref("");
const views = reactive(new Map<string, View>());
const frames = computed(() => [...views.entries()].filter(([, view]) => view.image));
const sending = ref<Peer>();
const pending = ref(false);
const problem = ref("");
let stream: MediaStream | undefined;
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const detached = ref<string[]>([]);
let revision = 0;

async function syncViewer() {
  const id = revision;
  try {
    const [, links] = await invoke<[Peer[], string[]]>("cast_window_peers");
    if (disposed || id !== revision || !Array.isArray(links)) return;
    const previous = detached.value;
    detached.value = links;
    for (const peer of devices.value) {
      if (links.includes(peer.link)) closeView(peer.link);
      else if (previous.includes(peer.link)) watchPeer(peer);
    }
  } catch {
    // Keep ownership unchanged while the window state is unavailable.
  }
  if (!disposed && id === revision && detached.value.length)
    refreshTimer = setTimeout(syncViewer, 1000);
}

function toggleViewer(peer: Peer) {
  if (detached.value.includes(peer.link)) return setViewer(peer.link, true);
  if (views.has(peer.link)) closeView(peer.link);
  else watchPeer(peer);
}

const desktop = computed(() => ["windows", "macos", "linux"].includes(platform.value));

async function setViewer(link: string, close = false) {
  if (opening.value) return;
  revision++;
  clearTimeout(refreshTimer);
  opening.value = true;
  problem.value = "";
  try {
    await invoke("open_cast_window", { link, close });
    if (close) detached.value = detached.value.filter(item => item !== link);
    else {
      if (!detached.value.includes(link)) detached.value.push(link);
      closeView(link);
    }
  } catch {
    problem.value = close ? "无法关闭独立窗口，请重试。" : "无法打开独立窗口，请重试。";
  } finally {
    opening.value = false;
    if (!disposed && detached.value.length) refreshTimer = setTimeout(syncViewer, 1000);
  }
}

async function refreshViewer() {
  try {
    const [peers, requested] = await invoke<[Peer[], string[]]>("cast_window_peers");
    if (disposed) return;
    connected.value = peers;
    problem.value = "";
    if (requested.length) {
      for (const link of views.keys()) if (!requested.includes(link)) closeView(link);
    }
    for (const peer of peers) if (requested.includes(peer.link)) watchPeer(peer);
  } catch {
    connected.value = [];
    problem.value = "连接状态读取失败，正在重试…";
  }
  if (!disposed) refreshTimer = setTimeout(refreshViewer, 1000);
}

function closeView(link: string) {
  clearTimeout(views.get(link)?.timer);
  views.delete(link);
}

// Include IPC, encoding and network time in the frame budget. Never queue reads.
function frameDelay(start: number, count = 1) {
  const budget = Math.max(67, 33 * count);
  return Math.max(5, budget - (performance.now() - start));
}

function watchPeer(peer: Peer) {
  if (views.has(peer.link)) return;
  const view = reactive<View>({ name: peer.name, image: "", state: "正在连接…" });
  views.set(peer.link, view);
  let misses = 0;
  async function read() {
    const started = performance.now();
    try {
      const frame = await invoke<string>("screen_read", { link: peer.link });
      if (!frame) throw "等待对方投屏…";
      misses = 0;
      view.image = "data:image/jpeg;base64," + frame;
      view.state = "";
    } catch (e) {
      if (++misses >= 3) view.image = "";
      view.state = typeof e === "string" ? e : "暂时无法接收画面";
    }
    if (views.get(peer.link) === view)
      view.timer = setTimeout(read, misses ? Math.min(1100, 150 * misses) : frameDelay(started, views.size));
  }
  void read();
}

async function stop() {
  generation++;
  clearTimeout(timer);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  if (!sending.value) return;
  sending.value = undefined;
  pending.value = true;
  try { await invoke("screen_stop"); }
  catch { problem.value = "请通过系统录屏控件停止投屏。"; }
  finally { pending.value = false; }
}

async function start(peer: Peer) {
  if (pending.value || sending.value) return;
  const id = ++generation;
  pending.value = true;
  sending.value = peer;
  problem.value = "";
  try {
    record("screen_capture", "start", { step:"capture" });
    let video: HTMLVideoElement | undefined;
    const canvas = document.createElement("canvas");
    if (platform.value !== "android" && platform.value !== "ios") {
      if (!navigator.mediaDevices?.getDisplayMedia) throw "当前系统不支持屏幕采集，仍可观看其他设备。";
      const source = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (id !== generation) { source.getTracks().forEach(track => track.stop()); return; }
      stream = source;
      source.getVideoTracks()[0].onended = () => { if (id === generation) void stop(); };
      video = document.createElement("video");
      video.muted = true;
      video.srcObject = source;
      await video.play();
    }
    if (id !== generation) return;
    await invoke("screen_start", { link: peer.link, edge: quality.value });
    if (id !== generation) return;
    pending.value = false;
    record("screen_capture", "ok", { step:"stream" });
    async function tick() {
      const started = performance.now();
      if (id !== generation) return;
      try {
        if (video && video.videoWidth) {
          const scale = Math.min(1, quality.value / Math.max(video.videoWidth, video.videoHeight));
          const width = Math.round(video.videoWidth * scale);
          const height = Math.round(video.videoHeight * scale);
          if (canvas.width !== width) canvas.width = width;
          if (canvas.height !== height) canvas.height = height;
          canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
          const encode = (q: number) => canvas.toDataURL("image/jpeg", q).split(",")[1];
          let frame = encode(quality.value === 960 ? 0.65 : quality.value === 1440 ? 0.8 : 0.9);
          if (frame.length > 1500000) frame = encode(0.45);
          if (frame.length > 1500000) frame = encode(0.2);
          if (frame.length > 1500000) frame = encode(0.09);
          if (frame.length <= 1500000) await invoke("screen_frame", { frame });
        } else if (!await invoke<boolean>("screen_active")) throw "投屏已结束。";
        if (id === generation) timer = setTimeout(tick, video ? frameDelay(started) : 1000);
      } catch (e) {
        if (id === generation) {
          record("screen_capture", "error", { step:"stream", reason:reasonFor(e) });
          problem.value = typeof e === "string" ? e : "投屏已中断。";
          await stop();
        }
      }
    }
    void tick();
  } catch (e) {
    if (id !== generation) return;
    record("screen_capture", "error", { step:"capture", reason:reasonFor(e) });
    problem.value = typeof e === "string" ? e : "屏幕采集已取消或不可用。";
    await stop();
  }
}

watch(devices, peers => {
  const links = new Set(peers.map(p => p.link));
  for (const link of views.keys()) if (!links.has(link)) closeView(link);
  if (sending.value && !links.has(sending.value.link)) void stop();
});
onMounted(async () => {
  if (props.standalone) return refreshViewer();
  try { platform.value = await invoke<string>("screen_platform"); }
  catch { problem.value = "当前版本不支持发起投屏。"; }
  if (!disposed && ["windows", "macos", "linux"].includes(platform.value)) void syncViewer();
});
onUnmounted(() => {
  disposed = true;
  clearTimeout(refreshTimer);
  for (const link of views.keys()) closeView(link);
  void stop();
});
</script>

<template>
  <div v-if="standalone" class="viewer"
    :style="{ '--columns': Math.max(1, Math.ceil(Math.sqrt(frames.length))) }">
    <img v-for="[link, view] in frames" :key="link" :src="view.image" :alt="view.name + ' 的屏幕'" />
  </div>
  <FeaturePanel v-else name="lan-cast" label="屏幕投送" :icon="ScreenShare" data-lan-section="屏幕投送"
    :pinned="!!sending || views.size > 0" hint="发送画质与多设备观看">
    <div class="casting" role="region" aria-label="局域网投屏">
      <label>发送画质（长边上限）
        <select v-model.number="quality" :disabled="pending || (!!sending && ['android', 'ios'].includes(platform))">
          <option value="960">流畅 · 960 px</option><option value="1440">高清 · 1440 px</option><option value="1920">超清 · 1920 px</option><option value="2560">2K · 2560 px</option>
        </select>
      </label>
      <small v-if="sending && ['android', 'ios'].includes(platform)">停止投屏后可更改画质。</small>
      <small>只传画面，不含声音。可同时观看多个设备，离开此页停止投屏。</small>
      <small v-if="platform === 'ios'">iOS 仅共享当前应用画面。</small>
      <div v-if="sending" class="live" role="status">
        <span>{{ pending ? "等待授权" : "正在投屏" }} · {{ sending.name }}</span>
        <button @click="stop">停止投屏</button>
      </div>
      <div v-for="peer in devices" :key="peer.link" class="controls">
        <strong>{{ peer.name }}</strong>
        <button :disabled="!platform || pending || !!sending" @click="start(peer)">向对方投屏</button>
        <button v-if="desktop && !views.has(peer.link)" :disabled="opening" @click="setViewer(peer.link)">
          <ExternalLink :size="16" />{{ detached.includes(peer.link) ? "显示独立窗口" : "独立窗口打开" }}
        </button>
        <button :disabled="opening" :aria-pressed="views.has(peer.link) || detached.includes(peer.link)" @click="toggleViewer(peer)">
          <Monitor :size="16" />{{ views.has(peer.link) || detached.includes(peer.link) ? "停止观看" : "观看投屏" }}
        </button>
      </div>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <div v-if="views.size" class="screens">
        <figure v-for="[link, view] in views" :key="link">
          <figcaption><span>{{ view.name }}</span>
            <button v-if="desktop" :disabled="opening" @click="setViewer(link)">
              <ExternalLink :size="16" />独立窗口打开
            </button>
            <button :aria-label="'关闭 ' + view.name + ' 的投屏'" @click="closeView(link)"><X :size="16" /></button></figcaption>
          <img v-if="view.image" :src="view.image" :alt="view.name + ' 的屏幕'" />
          <p v-else role="status">{{ view.state }}</p>
        </figure>
      </div>
    </div>
  </FeaturePanel>
</template>

<style scoped>
.casting { display: grid; min-width: 0; gap: 10px; }
.controls, .live, figcaption { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
strong, .live span { margin-right: auto; overflow-wrap: anywhere; }
small { color: var(--muted-foreground); }
.live, [role=alert] { color: var(--destructive); }
.live { padding: 10px; border-radius: var(--radius); background: var(--danger-muted); }
.screens { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
figure { min-width: 0; margin: 0; background: var(--muted); border-radius: var(--radius); overflow: hidden; }
figcaption { justify-content: space-between; padding: 6px 10px; overflow-wrap: anywhere; }
figure p { padding: 20px; text-align: center; }
img { display: block; width: 100%; max-height: 55vh; object-fit: contain; background: black; }
figcaption span { margin-right: auto; }
.viewer {
  position: fixed;
  inset: 0;
  display: grid;
  grid-template-columns: repeat(var(--columns), minmax(0, 1fr));
  grid-auto-rows: minmax(0, 1fr);
  background: black;
  overflow: hidden;
}
.viewer img { min-width: 0; min-height: 0; height: 100%; max-height: none; object-fit: contain; }
</style>
