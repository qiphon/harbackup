<script setup lang="ts">
import FeaturePanel from "./FeaturePanel.vue";
import { RefreshCw } from "@lucide/vue";
import { invoke, record } from "./diagnostics";
import { sampleTransfers, formatBytes, type Transfer } from "./transferRates";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

type Progress = { route?: string; active?: number; networkBytes?: number; reused?: number; phase?: string; downloaded?: number; message?: string };
type Update = Progress & { name?: string; tag: string; build: string; size: number; downloadOnly?: boolean };
const update = ref<Update>();
const macUpdate = computed(() => update.value?.name?.endsWith(".app.zip"));
const archive = computed(() => update.value?.name?.endsWith(".zip"));
const canCancel = ref(false);
const downloading = ref(false);
const message = ref("");
const received = ref(0);
const reused = ref(0);
const route = ref("");
const active = ref<number>();
const samples = ref<Transfer[]>([]);
const rate = computed(() => samples.value[0]?.rate ?? 0);
const eta = computed(() => samples.value[0]?.eta);

function measure(status: Progress) {
  route.value = status.route ?? "";
  active.value = status.active;
  const bytes = status.networkBytes ?? status.downloaded;
  if (bytes == null || !update.value || status.phase !== "running") {
    samples.value = [];
    return;
  }
  // Keep retry traffic in the throughput counter, and cached bytes out of it.
  const remaining = Math.max(0, update.value.size - (status.downloaded ?? bytes));
  const job = { id: update.value.build, kind: "升级", name: update.value.tag,
    state: "进行中", done: bytes, total: bytes + remaining };
  samples.value = sampleTransfers([job], samples.value, performance.now());
}
const background = ref(false);
const percent = computed(() => update.value?.size
  ? Math.min(100, Math.floor(received.value * 100 / update.value.size)) : 0);
const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
let timer: ReturnType<typeof setInterval> | undefined;
const resetting = ref(false);
const finishing = ref(false);
const resetNeeded = ref(false);
const checkFailed = ref(false);
let polling: number | undefined;
let session = 0;

function stop() {
  canCancel.value = false;
  session++;
  clearInterval(timer);
  downloading.value = false;
  background.value = false;
}

function watchProgress() {
  measure({});
  downloading.value = true;
  timer = setInterval(poll, 750);
}

async function poll() {
  if (!downloading.value || polling === session || document.visibilityState === "hidden") return;
  const current = session;
  polling = current;
  try {
    const status = await invoke<Progress>("update_progress");
    if (current !== session || !update.value) return;
    if (!status?.phase || status.phase === "failed") {
      message.value = status?.message || "下载任务已结束，请重新检查升级。";
      stop();
      return;
    }
    measure(status);
    reused.value = status.reused ?? 0;
    received.value = Math.max(0, Math.min(update.value.size, status.downloaded ?? 0));
    if (update.value.downloadOnly) {
      canCancel.value = status.phase === "running";
      message.value = status.phase === "verifying" ? "正在校验 SHA-256…"
        : status.phase === "saving" ? "请选择保存位置。" : status.message ?? "";
      return;
    }
    message.value = status.phase === "paused" ? "系统已暂停，等待网络恢复或重试…"
      : status.phase === "pending" ? "等待系统开始下载…" : "";
    if (status.phase === "ready" && !document.hidden) {
      if (status.reused != null) record("update_progress", status.reused > 0 ? "reuse" : "full");
      received.value = update.value.size;
      message.value = "正在校验安装包…";
      finishing.value = true;
      const result = await invoke<string>("finish_update");
      finishing.value = false;
      if (result === "deferred") {
        message.value = "已下载，等待返回应用安装。";
        return;
      }
      message.value = result;
      stop();
    }
  } catch (error) {
    if (current !== session) return;
    finishing.value = false;
    resetNeeded.value = background.value;
    message.value = String(error);
    if (background.value) stop();
  } finally {
    if (polling === current) polling = undefined;
  }
}

onMounted(() => document.addEventListener("visibilitychange", poll));
onUnmounted(() => {
  stop();
  document.removeEventListener("visibilitychange", poll);
});

const props = defineProps<{ expanded?: boolean }>();
const emit = defineEmits<{ close: [] }>();
type UpdateInfo = {
  version: string;
  number?: string;
  supported: boolean;
  canReset?: boolean;
  actionsChannel?: boolean;
  downloadOnly?: boolean;
  actionsBranch?: string | null;
};
type Channel = "release" | "actions";
const channelKey = "autobackup.update-channel";
function savedChannel(): Channel {
  try {
    const value = localStorage.getItem(channelKey) ?? localStorage.getItem("autobackup.android.update-channel");
    return value === "actions" ? "actions" : "release";
  } catch { return "release"; }
}
const channel = ref(savedChannel());
const channelNotice = ref("");
const info = ref<UpdateInfo>();
const checking = ref(false);
const dismissed = ref(false);
const busy = computed(() => checking.value || downloading.value || resetting.value || finishing.value);
const actionsDownload = computed(() => update.value?.tag?.startsWith("Actions #"));
let infoRequest: Promise<UpdateInfo> | undefined;

async function loadInfo() {
  if (info.value) return info.value;
  infoRequest ??= invoke<UpdateInfo>("update_info");
  try {
    info.value = await infoRequest;
    return info.value;
  } finally { infoRequest = undefined; }
}

watch(() => props.expanded, async expanded => {
  if (!expanded) return;
  try { await loadInfo(); }
  catch { message.value = "无法读取当前版本。"; }
}, { immediate: true });

function changeChannel(event: Event) {
  const selected = (event.target as HTMLSelectElement).value;
  if (busy.value || (selected !== "actions" && selected !== "release") || selected === channel.value) return;
  channel.value = selected;
  channelNotice.value = "";
  try { localStorage.setItem(channelKey, selected); }
  catch { channelNotice.value = "无法保存升级通道，选择仅本次生效。"; }
  void check();
}

async function resetUpdate() {
  if (resetting.value || finishing.value || checking.value) return;
  resetting.value = true;
  if (update.value?.downloadOnly) {
    try {
      if (await invoke<boolean>("reset_update")) {
        stop();
        message.value = "已取消下载。";
      }
    } catch { message.value = "无法取消，请稍后重试。"; }
    finally { resetting.value = false; }
    return;
  }
  stop();
  try {
    await invoke("reset_update");
    update.value = undefined;
    received.value = reused.value = 0;
    resetNeeded.value = false;
    checkFailed.value = false;
    message.value = "升级已重置，请重新检查升级。";
  } catch (error) {
    resetNeeded.value = true;
    message.value = String(error);
  } finally {
    resetting.value = false;
  }
}

async function storeUpdate() {
  if (busy.value) return;
  checking.value = true;
  message.value = "正在检查应用市场…";
  try {
    message.value = await invoke<string>("store_update");
  } catch {
    message.value = "暂时无法访问应用市场，请稍后重试。";
  } finally { checking.value = false; }
}

async function check() {
  if (busy.value) return;
  checking.value = true;
  update.value = undefined;
  message.value = "正在检查更新…";
  try {
    if (channel.value === "actions") {
      const platform = await loadInfo();
      if (!platform.supported || !platform.actionsChannel) channel.value = "release";
    }
    update.value = channel.value === "actions"
      ? await invoke<Update | undefined>("check_update", { actions: true })
      : await invoke<Update | undefined>("check_update");
    resetNeeded.value = false;
    checkFailed.value = false;
    dismissed.value = false;
    if (update.value?.phase) {
      background.value = true;
      reused.value = update.value.reused ?? 0;
      received.value = Math.max(0, update.value.downloaded ?? 0);
      if (update.value.phase === "failed") {
        message.value = update.value.message || "下载失败，请重新检查升级。";
        resetNeeded.value = true;
        update.value = undefined;
        background.value = false;
        return;
      }
      watchProgress();
    }
    message.value = update.value ? "" : "未发现可用更新。";
  } catch (error) {
    checkFailed.value = true;
    message.value = typeof error === "string" ? error : "检查失败，请稍后重试。";
  } finally {
    checking.value = false;
  }
}

onMounted(check);

function later() {
  dismissed.value = true;
  emit("close");
}

async function install() {
  if (update.value?.phase) { await check(); return; }
  if (!update.value || downloading.value || checking.value) return;
  received.value = reused.value = 0;
  const current = session;
  canCancel.value = !!update.value.downloadOnly;
  watchProgress();
  message.value = "";
  try {
    const result = await invoke<string>("install_update", { build: update.value.build });
    if (current !== session) return;
    if (result === "queued") {
      background.value = true;
      return;
    }
    message.value = result;
  } catch (error) {
    if (current !== session) return;
    message.value = String(error);
  }
  stop();
}
</script>

<template>
  <aside v-if="expanded || (update && !dismissed)" id="update-settings" class="update" aria-live="polite">
    <FeaturePanel name="updates" label="软件更新" :icon="RefreshCw" :bare="!expanded"
      :pinned="!!update && !dismissed || downloading || resetting || finishing"
      :note="info ? 'v' + info.version : ''" hint="升级通道与版本检查" collapsed>
      <template v-if="expanded">
        <p v-if="info">当前版本 v{{ info.version }}{{ info.number ? ' · 构建 #' + info.number : '' }}</p>
        <p v-if="info?.supported === false">当前平台暂不支持应用内升级。</p>
        <template v-if="info?.actionsChannel && info.supported">
          <label for="update-channel">升级通道</label>
          <select id="update-channel" :value="channel" :disabled="busy" aria-describedby="channel-hint" @change="changeChannel">
            <option value="release">Release（默认）</option>
            <option value="actions">Actions（最新构建）</option>
          </select>
          <small v-if="info.downloadOnly" id="channel-hint">{{ channel === "actions"
            ? "检查 harbackup 的 " + info.actionsBranch + " 分支成功构建，通过 nightly.link 下载含未签名 HAP 的 ZIP。"
            : "从 harbackup 的 GitHub Release 查找新版 HAP。" }} 下载后校验并保存，应用不会自动安装。</small>
          <small v-else-if="channel === 'actions'" id="channel-hint">
            通过 nightly.link 下载{{ info.actionsBranch ? ' ' + info.actionsBranch + ' 分支' : '当前分支' }}的完整构建包。其他平台可能尚未通过测试。
          </small>
          <small v-else id="channel-hint">从 GitHub Releases 获取已发布的安装包，包含预览版。</small>
          <small v-if="channelNotice" role="status">{{ channelNotice }}</small>
        </template>
        <button class="primary check-upgrade" :disabled="busy || info?.supported === false" @click="check">检查升级</button>
        <button v-if="info?.downloadOnly" class="secondary" :disabled="busy" @click="storeUpdate">通过应用市场升级</button>
      </template>
      <template v-if="update">
        <strong>发现新版 {{ update.tag }}</strong>
        <section v-if="downloading" class="download-progress">
          <small v-if="reused && update.downloadOnly">已复用 {{ mb(reused) }} MB 的下载缓存</small>
          <small v-else-if="reused && !actionsDownload">增量更新 · 复用 {{ mb(reused) }} MB，本次需下载 {{ mb(update.size - reused) }} MB</small>
          <div><strong>{{ percent }}%</strong><span>{{ mb(received) }} / {{ mb(update.size) }} MB</span></div>
          <small v-if="route">下载线路 · {{ route }}</small>
          <small v-if="active != null || rate">
            {{ formatBytes(rate) }}/s
            <template v-if="!update.downloadOnly">· {{ active == null ? '系统下载' : active + ' 路并发' }}</template>
            <template v-if="eta">· 约剩 {{ eta < 60 ? eta + ' 秒' : Math.ceil(eta / 60) + ' 分钟' }}</template>
            <template v-if="!update.downloadOnly && !actionsDownload">· 复用率 {{ (100 * reused / update.size).toFixed(1) }}%</template>
          </small>
          <progress :value="received" :max="update.size" aria-label="升级包下载进度" />
          <small v-if="background">系统可在后台继续下载，返回应用后确认安装。</small>
        </section>
        <p v-else-if="update.downloadOnly">{{ mb(update.size) }} MB · {{ archive ? "ZIP 内含未签名 HAP，需要解压并签名。" : "保存 HAP 前会校验 SHA-256。未签名的 HAP 需先签名。" }} 不会自动安装。</p>
        <p v-else>{{ mb(update.size) }} MB · {{ macUpdate ? "校验通过后将自动安装并重启 AutoBackup，请先保存工作。" : "下载并校验后将打开安装包。" }}</p>
      </template>
      <p role="status" style="overflow-wrap: anywhere" v-if="message && info?.supported !== false">{{ message }}</p>
      <button v-if="canCancel && downloading" class="secondary" :disabled="resetting" @click="resetUpdate">取消下载</button>
      <button v-if="background || resetNeeded || resetting || (expanded && info?.canReset && checkFailed)"
        class="secondary" :disabled="checking || resetting || finishing" @click="resetUpdate">
        {{ resetting ? "正在重置…" : "重置升级" }}
      </button>
      <div v-if="update && !downloading && !resetting">
        <button class="secondary" :disabled="downloading || checking" @click="later">稍后</button>
        <button class="primary" :disabled="downloading || checking" @click="install">
          {{ update.phase ? "重新检查升级" : update.downloadOnly ? (archive ? "下载 ZIP" : "下载 HAP") : macUpdate ? "升级并重启" : "下载并升级" }}
        </button>
      </div>
    </FeaturePanel>
  </aside>
</template>

<style scoped>
.update { margin-bottom: 14px; }
.update div { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 10px; }
.update .download-progress div { justify-content: space-between; font-variant-numeric: tabular-nums; }
progress { margin-block: 10px; }
</style>

